import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {GatewayEvent} from '../types.js';
import type {CommandReceipt} from './commandReceipts.js';
import {modelAgent} from './agentProtocol.js';
import {assertSubagentCapability,intersectSubagentPolicies,narrowSubagentPolicy,unknownParentPolicy,defaultDelegationPolicy,canonicalPath,type SubagentPolicy} from './subagentPolicy.js';
import {buildSubagentTaskText} from './subagentPrompt.js';

// Shared task/round/permission shapes for the unified subagent layer. This
// service owns them; adapters and catalogs only read these types.
export type CrossHarnessAccessMode='read'|'write';
export type Task={id:string;parentId:string;projectPath:string;model:string;effort:string|null;execution?:'direct'|'native-schedule';childId:string|null;accessMode:string;writablePaths:string|null;taskPolicy?:string|null;roleContext?:string|null;name?:string|null;createdAt:string;hidden:number};
export type Round={id:string;taskId:string;requestId:string;fingerprint:string;accessMode:string|null;taskPolicy?:string|null;createdAt:string;localError:string|null;localState:string|null;notifyParent:number;parentNotifiedAt:string|null;notificationError:string|null;completion:string|null;resultVersion?:string|null;notificationId?:string|null;parentNotifiedVersion?:string|null;parentConsumedAt?:string|null;parentConsumedVersion?:string|null;deliveredAt?:string|null;deliveredVersion?:string|null;deliveryUncertainAt?:string|null;deliveryUncertainVersion?:string|null};
export type CrossHarnessCompletion={id:string;taskId:string;roundId:string;parentId:string;childId:string|null;model:string;state:string;result:string;error?:string;version:string};
export function completionResultVersion(state:string,result:string,error?:string|null){
  return createHash('sha256').update(JSON.stringify([state,result,error||''])).digest('hex').slice(0,16);
}
export function completionNotificationId(taskId:string,roundId:string,version:string){
  return 'cross-result-'+createHash('sha256').update(`${taskId}\0${roundId}\0${version}`).digest('hex');
}
export type CreateTaskInput={id:string;parentId:string;projectPath:string;model:string;effort?:string;execution?:'direct'|'native-schedule';text:string;accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval'];roleContext?:string;name?:string;intent?:string};
export type FollowupRoundInput={id:string;text:string;accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval']};
type Submit={requestId:string;threadId?:string;projectPath:string;model:string;effort?:string;execution?:'direct'|'native-schedule';text:string;subagentPolicy?:SubagentPolicy};
type DispatchOptions={acceptEarly?:boolean};
type Port={
  submit:(command:Submit)=>Promise<unknown>;
  receipt:(requestId:string)=>Promise<Partial<CommandReceipt>|undefined>;
  requestThread:(requestId:string)=>string|undefined;
  events:(threadId:string)=>Promise<GatewayEvent[]>;
  running:(threadId:string)=>boolean;
  connected?:(threadId:string)=>boolean;
  activity?:(threadId:string)=>Promise<'running'|'idle'|'unknown'>;
  nativeState?:(task:Task,round:Round)=>Promise<{state:string;result:string;error?:string}|undefined>;
  // Approval wiring owned by the approval adapter: >0 pending native approvals
  // surfaces the task as waiting_approval instead of plain running.
  pendingApprovals?:(threadId:string)=>number;
  allowsUnattributedStart:(threadId:string)=>boolean;
  interrupt:(threadId:string,turnId:string)=>Promise<unknown>;
  relate:(parentId:string,childId:string,model:string)=>void;
  policy?:(parentId:string,projectPath:string)=>Promise<SubagentPolicy>;
  notifyParent?:(completion:CrossHarnessCompletion)=>Promise<void>;
  suppressNotification?:(notificationId:string,threadId:string)=>void;
};
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item)).digest('hex');
const orphanedSubmissionTimeoutMs=5*60_000;
const maxNestingDepth=3;
// A round is only "quiet" once its own turn has really started and then produced
// no attributable execution event for this long. This is an observation hint,
// never a lifecycle decision: silence cannot stop or re-dispatch a task.
const activityStaleAfterMs=90_000;
const activityEventTypes=new Set<string>([
  'turn.started','reasoning.summary','message.delta','tool.started','tool.output','tool.completed',
  'plan.updated','context.compaction','file.changed','diff.updated',
]);
type RoundActivity={taskId:string;roundId:string;requestId:string;threadId?:string;turnId?:string;at?:number;done?:boolean};

// Storage, workers and engine discovery are all lazy: ordinary chat never
// opens this database or starts any work for this feature.
export class CrossHarnessTasks {
  private db?:DatabaseSync;
  private hasDatabase:boolean;
  private linksCache?:Map<string,Task>;
  private linksUnavailable=false;
  private readonly dispatching=new Set<string>();
  private readonly watchedRequests=new Set<string>();
  private readonly notifying=new Set<string>();
  // Latest attributable execution time per active round. Memory only: event
  // observation must never query SQLite or a transcript, and losing it on
  // restart is fine because inspect backfills from the history it already reads.
  private readonly activities=new Map<string,RoundActivity>();
  private readonly activeThreadRounds=new Map<string,string>();
  private readonly activeRequestRounds=new Map<string,string>();
  private monitor?:ReturnType<typeof setInterval>;
  private monitoring=false;
  private closed=false;
  constructor(private readonly file:string,private readonly port:Port){this.hasDatabase=existsSync(file);}
  private database(){
    if(this.db)return this.db;
    mkdirSync(path.dirname(this.file),{recursive:true});
    const db=new DatabaseSync(this.file);db.exec('PRAGMA busy_timeout=100');
    db.exec(`CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,childId TEXT UNIQUE,accessMode TEXT NOT NULL DEFAULT 'write',writablePaths TEXT,createdAt TEXT NOT NULL,hidden INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parentId,createdAt);
      CREATE TABLE IF NOT EXISTS rounds(id TEXT PRIMARY KEY,taskId TEXT NOT NULL,requestId TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,accessMode TEXT,createdAt TEXT NOT NULL,localError TEXT,localState TEXT);
      CREATE INDEX IF NOT EXISTS rounds_task ON rounds(taskId,createdAt);
      CREATE TABLE IF NOT EXISTS directory_claims(directory TEXT NOT NULL,taskId TEXT NOT NULL UNIQUE,mode TEXT NOT NULL DEFAULT 'write',PRIMARY KEY(directory,taskId));`);
    const roundColumns=db.prepare('PRAGMA table_info(rounds)').all() as {name:string}[];
    if(!roundColumns.some(column=>column.name==='localState'))db.exec('ALTER TABLE rounds ADD COLUMN localState TEXT');
    if(!roundColumns.some(column=>column.name==='accessMode'))db.exec('ALTER TABLE rounds ADD COLUMN accessMode TEXT');
    if(!roundColumns.some(column=>column.name==='notifyParent'))db.exec('ALTER TABLE rounds ADD COLUMN notifyParent INTEGER NOT NULL DEFAULT 0');
    if(!roundColumns.some(column=>column.name==='parentNotifiedAt'))db.exec('ALTER TABLE rounds ADD COLUMN parentNotifiedAt TEXT');
    if(!roundColumns.some(column=>column.name==='notificationError'))db.exec('ALTER TABLE rounds ADD COLUMN notificationError TEXT');
    if(!roundColumns.some(column=>column.name==='completion'))db.exec('ALTER TABLE rounds ADD COLUMN completion TEXT');
    if(!roundColumns.some(column=>column.name==='resultVersion'))db.exec('ALTER TABLE rounds ADD COLUMN resultVersion TEXT');
    if(!roundColumns.some(column=>column.name==='notificationId'))db.exec('ALTER TABLE rounds ADD COLUMN notificationId TEXT');
    if(!roundColumns.some(column=>column.name==='parentNotifiedVersion'))db.exec('ALTER TABLE rounds ADD COLUMN parentNotifiedVersion TEXT');
    if(!roundColumns.some(column=>column.name==='parentConsumedAt'))db.exec('ALTER TABLE rounds ADD COLUMN parentConsumedAt TEXT');
    if(!roundColumns.some(column=>column.name==='parentConsumedVersion'))db.exec('ALTER TABLE rounds ADD COLUMN parentConsumedVersion TEXT');
    if(!roundColumns.some(column=>column.name==='deliveredAt'))db.exec('ALTER TABLE rounds ADD COLUMN deliveredAt TEXT');
    if(!roundColumns.some(column=>column.name==='deliveredVersion'))db.exec('ALTER TABLE rounds ADD COLUMN deliveredVersion TEXT');
    if(!roundColumns.some(column=>column.name==='deliveryUncertainAt'))db.exec('ALTER TABLE rounds ADD COLUMN deliveryUncertainAt TEXT');
    if(!roundColumns.some(column=>column.name==='deliveryUncertainVersion'))db.exec('ALTER TABLE rounds ADD COLUMN deliveryUncertainVersion TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS rounds_pending_notification ON rounds(notifyParent,parentNotifiedAt)');
    db.exec('CREATE INDEX IF NOT EXISTS rounds_notification_id ON rounds(notificationId)');
    if(!roundColumns.some(column=>column.name==='taskPolicy'))db.exec('ALTER TABLE rounds ADD COLUMN taskPolicy TEXT');
    const taskColumns=db.prepare('PRAGMA table_info(tasks)').all() as {name:string}[];
    if(!taskColumns.some(column=>column.name==='accessMode'))db.exec("ALTER TABLE tasks ADD COLUMN accessMode TEXT NOT NULL DEFAULT 'write'");
    if(!taskColumns.some(column=>column.name==='writablePaths'))db.exec('ALTER TABLE tasks ADD COLUMN writablePaths TEXT');
    if(!taskColumns.some(column=>column.name==='taskPolicy'))db.exec('ALTER TABLE tasks ADD COLUMN taskPolicy TEXT');
    if(!taskColumns.some(column=>column.name==='roleContext'))db.exec('ALTER TABLE tasks ADD COLUMN roleContext TEXT');
    if(!taskColumns.some(column=>column.name==='name'))db.exec('ALTER TABLE tasks ADD COLUMN name TEXT');
    if(!taskColumns.some(column=>column.name==='execution'))db.exec("ALTER TABLE tasks ADD COLUMN execution TEXT NOT NULL DEFAULT 'direct'");
    const claimColumns=db.prepare('PRAGMA table_info(directory_claims)').all() as {name:string}[];
    if(!claimColumns.some(column=>column.name==='mode')){
      // Migrate the original one-claim-per-directory table in place; every
      // legacy claim keeps its directory as a write claim.
      db.exec('BEGIN IMMEDIATE');
      try{
        const rows=db.prepare('SELECT directory,taskId FROM directory_claims').all() as {directory:string;taskId:string}[];
        db.exec('DROP TABLE directory_claims');
        db.exec("CREATE TABLE directory_claims(directory TEXT NOT NULL,taskId TEXT NOT NULL UNIQUE,mode TEXT NOT NULL DEFAULT 'write',PRIMARY KEY(directory,taskId))");
        const insert=db.prepare("INSERT INTO directory_claims(directory,taskId,mode) VALUES(?,?,'write')");
        for(const row of rows)insert.run(row.directory,row.taskId);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    }
    // directory_claims serves as the active-task registry for capacity and
    // recovery; multiple tasks may run in the same or nested directories.
    db.exec('DROP INDEX IF EXISTS directory_claims_single_writer');
    this.hasDatabase=true;return this.db=db;
  }
  close(){this.closed=true;clearInterval(this.monitor);this.monitor=undefined;this.db?.close();this.db=undefined;this.watchedRequests.clear();this.activities.clear();this.activeThreadRounds.clear();this.activeRequestRounds.clear();}
  start(){
    if(!this.hasDatabase||!this.port.notifyParent)return;
    // Adopt only in-flight legacy rounds, never wake years of finished tasks.
    this.database().exec(`UPDATE rounds SET notifyParent=1 WHERE rowid IN
      (SELECT MAX(r.rowid) FROM rounds r JOIN directory_claims c ON c.taskId=r.taskId GROUP BY r.taskId)`);
    this.watchCompletions();
  }
  private watchCompletions(){
    if(this.closed||this.monitor||!this.port.notifyParent)return;
    this.monitor=setInterval(()=>void this.checkCompletions(),5000);this.monitor.unref();
  }
  private async checkCompletions(){
    if(this.closed||this.monitoring)return;
    this.monitoring=true;
    try{
      const rows=this.database().prepare(`
        SELECT * FROM rounds WHERE notifyParent=1
          AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)
          AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion)
          AND (deliveryUncertainAt IS NULL OR deliveryUncertainVersion IS NOT resultVersion)
          AND (parentNotifiedAt IS NULL OR (resultVersion IS NOT NULL AND parentNotifiedVersion IS NOT resultVersion))
      `).all() as Round[];
      if(!rows.length){clearInterval(this.monitor);this.monitor=undefined;return;}
      for(const row of rows){
        if(this.closed)break;
        try{
          this.watchedRequests.add(row.requestId);
          const task=this.task(row.taskId);
          if(!task)continue;
          // Live completions arrive through observe(). Recovery polling must
          // not reread a growing transcript every five seconds while it runs.
          if(task.childId&&this.port.running(task.childId))continue;
          await this.inspect(row.taskId);
        }catch{
          const task=this.task(row.taskId);
          if(task&&row.completion){
            try{const c=JSON.parse(row.completion) as CrossHarnessCompletion;await this.notifyCompletion(task,row,c.state,c.result,c.error,c.version);}catch{}
          }
        }
      }
    }catch{/* Keep pending notifications durable if the database is temporarily busy. */}
    finally{this.monitoring=false;}
  }
  private isRoundSettledForVersion(round:Round,version:string,state?:string){
    if(round.parentConsumedAt&&round.parentConsumedVersion===version)return true;
    // Once the parent has already consumed a terminal result for this round
    // with meaningful content, minor delta reconstruction drifts on re-inspect
    // must not mint a new notification and re-wake the parent thread.
    if(round.parentConsumedAt&&round.completion&&state&&['completed','failed','interrupted'].includes(state)){
      try{
        const prev=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;
        if(prev.roundId===round.id&&prev.state===state&&(prev.result||prev.error))return true;
      }catch{}
    }
    if(round.deliveredAt&&round.deliveredVersion===version)return true;
    if(round.deliveryUncertainAt&&round.deliveryUncertainVersion===version)return true;
    if(round.parentNotifiedAt&&round.parentNotifiedVersion===version)return true;
    if(!round.parentNotifiedVersion&&round.parentNotifiedAt&&round.completion){
      try{
        const prev=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;
        if(prev.version===version)return true;
        if(!prev.version&&typeof prev.state==='string'&&typeof prev.result==='string'&&completionResultVersion(prev.state,prev.result,prev.error)===version)return true;
      }catch{}
    }
    return false;
  }
  private markParentConsumed(task:Task,roundId:string,version:string,state:string,result:string,error?:string){
    const id=completionNotificationId(task.id,roundId,version);
    const completion:CrossHarnessCompletion={id,taskId:task.id,roundId,parentId:task.parentId,childId:task.childId,model:task.model,state,result,error,version};
    const now=new Date().toISOString();
    this.database().prepare('UPDATE rounds SET completion=?,resultVersion=?,notificationId=?,parentConsumedAt=?,parentConsumedVersion=? WHERE id=?')
      .run(JSON.stringify(completion),version,id,now,version,roundId);
    this.port.suppressNotification?.(id,task.parentId);
  }
  private resolveRoundByNotification(notificationId:string,text?:string){
    const direct=this.database().prepare('SELECT * FROM rounds WHERE notificationId=?').get(notificationId) as Round|undefined;
    if(direct)return direct;
    const roundMatch=text?.match(/(?:^|\n)轮次：([^\s\n]+)/);
    if(roundMatch?.[1]){
      const byText=this.round(roundMatch[1]);
      if(byText)return byText;
    }
    if(/^cross-result-[a-f0-9]{64}$/.test(notificationId)){
      const rows=this.database().prepare('SELECT * FROM rounds WHERE notifyParent=1').all() as Round[];
      for(const row of rows){
        if(`cross-result-${createHash('sha256').update(row.id).digest('hex')}`===notificationId)return row;
      }
    }
    return undefined;
  }
  shouldDeliverNotification(notificationId:string,text?:string){
    if(!this.hasDatabase||this.closed)return false;
    const round=this.resolveRoundByNotification(notificationId,text);
    if(!round)return !/^cross-result-[a-f0-9]{64}$/.test(notificationId);
    if(round.notificationId){
      if(round.notificationId!==notificationId)return false;
      const version=round.resultVersion;
      if(!version)return true;
      if(round.parentConsumedAt&&round.parentConsumedVersion===version)return false;
      if(round.deliveredAt&&round.deliveredVersion===version)return false;
      if(round.deliveryUncertainAt&&round.deliveryUncertainVersion===version)return false;
      return true;
    }
    // Legacy round.id key before notificationId/resultVersion migration.
    if(round.parentConsumedAt||round.deliveredAt||round.deliveryUncertainAt||round.parentNotifiedAt)return false;
    return true;
  }
  recordDeliveryOutcome(notificationId:string,outcome:'sent'|'uncertain',error?:string,text?:string){
    if(!this.hasDatabase||this.closed)return;
    const round=this.resolveRoundByNotification(notificationId,text);
    if(!round)return;
    if(round.notificationId&&round.notificationId!==notificationId)return;
    const now=new Date().toISOString();
    let version=round.resultVersion;
    if(!version&&round.completion){
      try{const prev=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;version=prev.version||(typeof prev.state==='string'&&typeof prev.result==='string'?completionResultVersion(prev.state,prev.result,prev.error):null);}catch{}
    }
    version=version||completionResultVersion('completed','');
    if(outcome==='sent'){
      this.database().prepare('UPDATE rounds SET notificationId=COALESCE(notificationId,?),resultVersion=COALESCE(resultVersion,?),deliveredAt=?,deliveredVersion=?,notificationError=NULL WHERE id=?').run(notificationId,version,now,version,round.id);
    }else{
      this.database().prepare('UPDATE rounds SET notificationId=COALESCE(notificationId,?),resultVersion=COALESCE(resultVersion,?),deliveryUncertainAt=?,deliveryUncertainVersion=?,notificationError=? WHERE id=?')
        .run(notificationId,version,now,version,(error||'发送结果待确认').slice(0,500),round.id);
    }
  }
  private async notifyCompletion(task:Task,round:Round,state:string,result:string,error?:string,explicitVersion?:string){
    round=this.round(round.id)!;
    const version=explicitVersion??completionResultVersion(state,result,error);
    if(!this.port.notifyParent||!round.notifyParent||this.notifying.has(round.id)||this.isRoundSettledForVersion(round,version,state))return;
    this.notifying.add(round.id);
    try{
      const id=completionNotificationId(task.id,round.id,version);
      if(round.notificationId&&round.notificationId!==id)this.port.suppressNotification?.(round.notificationId,task.parentId);
      const completion:CrossHarnessCompletion={id,taskId:task.id,roundId:round.id,parentId:task.parentId,childId:task.childId,model:task.model,state,result,error,version};
      this.database().prepare('UPDATE rounds SET completion=?,resultVersion=?,notificationId=? WHERE id=?').run(JSON.stringify(completion),version,id,round.id);
      await this.port.notifyParent(completion);
      if(!this.closed){
        const latest=this.round(round.id);
        if(latest?.parentConsumedAt&&latest.parentConsumedVersion===version){
          this.port.suppressNotification?.(id,task.parentId);
        }else{
          this.database().prepare('UPDATE rounds SET parentNotifiedAt=?,parentNotifiedVersion=?,notificationError=NULL WHERE id=?').run(new Date().toISOString(),version,round.id);
        }
      }
    }catch(error){
      if(!this.closed)this.database().prepare('UPDATE rounds SET notificationError=? WHERE id=?').run(String(error instanceof Error?error.message:error).slice(0,500),round.id);
    }finally{this.notifying.delete(round.id);}
  }
  private links(){
    if(!this.hasDatabase)return new Map<string,Task>();
    if(!this.linksCache){const rows=this.database().prepare('SELECT * FROM tasks WHERE childId IS NOT NULL').all() as Task[];this.linksCache=new Map(rows.map(row=>[row.childId!,row]));}
    return this.linksCache;
  }
  linked(childId:string){
    if(!this.hasDatabase||this.linksUnavailable)return undefined;
    try{return this.links().get(childId);}catch{this.linksUnavailable=true;return undefined;}
  }
  descendants(parentId:string){
    if(!this.hasDatabase||this.linksUnavailable)return [];
    let rows:Task[];try{rows=[...this.links().values()];}catch{this.linksUnavailable=true;return [];}
    const parents=new Set([parentId]),children:Task[]=[];
    for(let size=-1;size!==parents.size;){size=parents.size;for(const row of rows)if(row.childId&&parents.has(row.parentId)&&!parents.has(row.childId)){parents.add(row.childId);children.push(row);}}
    return children;
  }
  private task(id:string){return this.database().prepare('SELECT * FROM tasks WHERE id=?').get(id) as Task|undefined;}
  private round(id:string){return this.database().prepare('SELECT * FROM rounds WHERE id=?').get(id) as Round|undefined;}
  private storedPolicy(task:Task):SubagentPolicy{
    if(task.taskPolicy){try{return JSON.parse(task.taskPolicy) as SubagentPolicy;}catch{throw Error('子任务权限记录损坏，已停止派发');}}
    // Legacy tasks always used ask. Preserve their restrictions on resume.
    const paths=task.writablePaths?JSON.parse(task.writablePaths) as string[]:null;
    return {...unknownParentPolicy('legacy-task'),readOnly:task.accessMode==='read',writablePaths:task.accessMode==='read'?[]:paths?.length?paths:null};
  }
  private async effectivePolicy(parentId:string,project:string,request:{accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval']},previous?:Task){
    let parent=await this.port.policy?.(parentId,project)??defaultDelegationPolicy();
    for(const ancestor of this.ancestorChain(parentId))parent=intersectSubagentPolicies(parent,this.storedPolicy(ancestor));
    if(previous)parent=intersectSubagentPolicies(parent,this.storedPolicy(previous));
    return narrowSubagentPolicy(parent,project,{readOnly:request.accessMode===undefined?undefined:request.accessMode==='read',writablePaths:request.writablePaths,approval:request.approval});
  }
  private rounds(id:string){return this.database().prepare('SELECT * FROM rounds WHERE taskId=? ORDER BY rowid').all(id) as Round[];}
  matches(taskId:string,event:GatewayEvent){
    const task=this.task(taskId),round=this.rounds(taskId).at(-1);
    return Boolean(task&&round&&(event.requestId===round.requestId||('threadId' in event&&event.threadId&&event.threadId===task.childId)));
  }
  private bind(task:Task,childId:string|undefined){
    if(!childId||childId==='unknown')return;
    if(task.childId&&task.childId!==childId)throw Error('子任务会话身份不一致');
    if(!task.childId){this.database().prepare('UPDATE tasks SET childId=? WHERE id=? AND childId IS NULL').run(childId,task.id);task.childId=childId;this.linksCache=undefined;}
    this.port.relate(task.parentId,childId,task.model);
  }
  observe(event:GatewayEvent){
    if(!this.watchedRequests.size)return;
    if(this.hasDatabase&&event.type==='turn.completed'){
      const task=this.linked(event.threadId);if(task)void this.inspect(task.id).catch(()=>{});
    }
    // Activity bookkeeping is pure memory and runs before the binding path so a
    // live delta does not cost a lookup. Replayed events are history being
    // re-sent to a client, not new model work, and the gateway's own heartbeat
    // or status polls are not conversation events at all.
    this.noteActivity(event);
    if(!this.hasDatabase||!event.requestId||!this.watchedRequests.has(event.requestId)||!('threadId' in event)||!event.threadId||!['thread.started','turn.started','command.accepted'].includes(event.type))return;
    const row=this.database().prepare('SELECT taskId FROM rounds WHERE requestId=?').get(event.requestId) as {taskId:string}|undefined;
    if(!row)return;
    const task=this.task(row.taskId);if(task)this.bind(task,event.threadId);
    // thread.started/command.accepted are not activity themselves, but they do
    // bind the round to its session, so later thread-only deltas can be counted.
    const roundId=this.activeRequestRounds.get(event.requestId);
    if(roundId)this.bindActivityThread(roundId,event.threadId);
  }
  private activityRound(requestId?:string,liveThreadId?:string){
    // Live deltas mostly carry only threadId; the thread slot is therefore the
    // primary index and the request id only resolves a round before binding.
    const slot=liveThreadId?this.activeThreadRounds.get(liveThreadId):undefined;
    const attached=slot?this.activities.get(slot):undefined;
    if(attached&&!attached.done&&(!requestId||attached.requestId===requestId))return attached;
    if(!requestId)return undefined;
    const byRequest=this.activeRequestRounds.get(requestId);
    const indexed=byRequest?this.activities.get(byRequest):undefined;
    if(!indexed||indexed.done)return undefined;
    if(liveThreadId&&indexed.threadId&&indexed.threadId!==liveThreadId)return undefined;
    return indexed;
  }
  private noteActivity(event:GatewayEvent){
    if(event.replayed||!activityEventTypes.has(event.type)||!('threadId' in event)||!event.threadId||event.threadId==='unknown')return;
    // requestId missing must not widen attribution to "any event on a watched
    // thread": live deltas carry only threadId, so the thread slot is the
    // authority, and an unobserved thread resolves to nothing.
    const activity=this.activityRound(event.requestId,event.threadId);
    if(!activity)return;
    if(!activity.threadId){activity.threadId=event.threadId;this.activeThreadRounds.set(event.threadId,activity.roundId);}
    const turnId='turnId' in event?event.turnId:undefined;
    if(!activity.turnId){
      // Only the round's own submission names its turn. A turn start on the
      // same session without this request id is the user or another caller
      // starting separate work, and must not be adopted as this round's turn.
      if(event.type!=='turn.started'||event.requestId!==activity.requestId||!turnId)return;
      activity.turnId=turnId;
    }
    else if(turnId&&turnId!==activity.turnId)return;
    if(event.type==='turn.completed'){activity.done=true;return;}
    const at=Date.parse(event.createdAt||'');
    // Some live emitters omit createdAt; the arrival time is then the only
    // evidence, which is still this round's activity rather than a guess.
    const observed=Number.isFinite(at)?Math.min(at,Date.now()+60_000):Date.now();
    if(activity.at===undefined||observed>activity.at)activity.at=observed;
  }
  private trackRound(taskId:string,childId:string|null|undefined,round:Round){
    const existing=this.activities.get(round.id);
    if(existing)return;
    for(const [roundId,activity] of this.activities)if(activity.taskId===taskId&&roundId!==round.id)this.forgetRound(roundId);
    const activity:RoundActivity={taskId,roundId:round.id,requestId:round.requestId,threadId:childId??undefined,done:false};
    this.activities.set(round.id,activity);this.activeRequestRounds.set(round.requestId,round.id);
    if(activity.threadId)this.activeThreadRounds.set(activity.threadId,round.id);
  }
  private bindActivityThread(roundId:string,threadId:string|undefined){
    if(!threadId)return;
    const activity=this.activities.get(roundId);
    if(!activity)return;
    if(activity.threadId&&activity.threadId!==threadId)return;
    if(!activity.threadId){activity.threadId=threadId;this.activeThreadRounds.set(threadId,activity.roundId);}
  }
  private backfillActivity(round:Round,events:GatewayEvent[],turnId:string|undefined,threadId:string|undefined){
    const activity=this.activities.get(round.id);
    if(!activity||activity.done)return;
    this.bindActivityThread(round.id,threadId);
    if(turnId&&!activity.turnId)activity.turnId=turnId;
    if(!activity.turnId)return;
    // Reuse the transcript inspect already read. Only events from the turn that
    // inspect confirmed for this round count; an older round's ids stay out.
    const ceiling=Date.now()+60_000;
    for(const event of events){
      if(!activityEventTypes.has(event.type)||event.type==='turn.completed')continue;
      if(!('turnId' in event)||event.turnId!==activity.turnId)continue;
      // A folded stream keeps its first fragment in createdAt and its last in updatedAt.
      const at=Date.parse(event.updatedAt||event.createdAt||'');
      if(!Number.isFinite(at))continue;
      const observed=Math.min(at,ceiling);
      if(activity.at===undefined||observed>activity.at)activity.at=observed;
    }
  }
  private forgetRound(roundId:string){
    const activity=this.activities.get(roundId);
    this.activities.delete(roundId);
    if(activity?.threadId&&this.activeThreadRounds.get(activity.threadId)===roundId)this.activeThreadRounds.delete(activity.threadId);
    if(activity&&this.activeRequestRounds.get(activity.requestId)===roundId)this.activeRequestRounds.delete(activity.requestId);
  }
  // Nesting = a gateway session that is itself a task's child session spawns
  // another task. The chain walks tasks by childId, not by task id.
  private ancestorChain(parentId:string){
    const chain:Task[]=[],seen=new Set<string>();
    for(let current=parentId,gate=0;chain.length<maxNestingDepth&&gate<=maxNestingDepth*2;gate++){
      const ancestor=this.links().get(current);
      if(!ancestor||seen.has(ancestor.id))break;
      seen.add(ancestor.id);chain.push(ancestor);current=ancestor.parentId;
    }
    return chain;
  }
  async inspect(id:string,options?:{consumeByParentId?:string}){
    const task=this.task(id);if(!task)throw Error('子任务不存在');
    const rounds=this.rounds(id),round=rounds.at(-1);
    if(!round)return {...task,state:'unknown',result:'',turnId:undefined,rounds:[]};
    // Only the current round may contribute activity; a later round replaces it.
    this.trackRound(task.id,task.childId,round);
    const receipt=await this.port.receipt(round.requestId);
    const observedThread=(!task.childId||!receipt?.threadId)?this.port.requestThread(round.requestId):undefined;
    const threadIds=[task.childId,receipt?.threadId,observedThread].filter((value):value is string=>Boolean(value&&value!=='unknown'));
    let bindingError:string|undefined;
    if(new Set(threadIds).size>1)bindingError='子任务会话身份不一致';
    else try{this.bind(task,receipt?.threadId||observedThread);}catch(error){bindingError=String(error instanceof Error?error.message:error);}
    this.bindActivityThread(round.id,task.childId??undefined);
    const createdAt=Date.parse(round.createdAt);
    const receiptUpdatedAt=Date.parse(receipt?.updatedAt||'');
    const stalePendingReceipt=(receipt?.state==='starting'||receipt?.state==='uncertain')&&!this.dispatching.has(round.requestId)&&Number.isFinite(receiptUpdatedAt)&&Date.now()-receiptUpdatedAt>=orphanedSubmissionTimeoutMs;
    const staleMissingReceipt=!receipt&&!this.dispatching.has(round.requestId)&&Number.isFinite(createdAt)&&Date.now()-createdAt>=orphanedSubmissionTimeoutMs;
    if(!round.localError&&!bindingError&&(!task.childId&&staleMissingReceipt||stalePendingReceipt&&!task.childId)){
      round.localError=staleMissingReceipt?'网关未生成提交回执，子任务没有启动':'提交回执长期未确认，且没有关联子会话；已释放目录占用';
      round.localState='failed';
      this.database().prepare("UPDATE rounds SET localError=?,localState='failed' WHERE id=? AND localError IS NULL").run(round.localError,round.id);
      this.database().prepare('DELETE FROM directory_claims WHERE taskId=?').run(id);
    }
    let state='unknown',result='',turnId:string|undefined,turnError:string|undefined;
    const native=!bindingError&&task.execution==='native-schedule'&&!this.port.running(task.childId||'')?await this.port.nativeState?.(task,round):undefined;
    if(round.localError&&task.childId){
      // A recovered round is not final until the native stream confirms it: if
      // the terminal event for this turn has since arrived, clear the recovery
      // verdict and report from the authoritative lifecycle instead.
      const childId=task.childId;
      const events=(await this.port.events(childId)).filter(event=>event.createdAt&&event.createdAt>=round.createdAt);
      const start=events.find((event):event is Extract<GatewayEvent,{type:'turn.started'}>=>event.type==='turn.started'&&(event.requestId===round.requestId||this.port.allowsUnattributedStart(childId)&&!event.requestId));
      const startTurnId=start?.turnId;
      const completed=startTurnId&&events.find((event):event is Extract<GatewayEvent,{type:'turn.completed'}>=>(event.type==='turn.started'||event.type==='turn.completed')&&event.type==='turn.completed'&&event.turnId===startTurnId);
      if(completed){
        this.database().prepare('UPDATE rounds SET localError=NULL,localState=NULL WHERE id=?').run(round.id);
        round.localError=null;round.localState=null;
      }
    }
    if(native){state=native.state;result=native.result;}
    else if(round.localError||receipt?.state==='failed')state=round.localState||'failed';
    else if(bindingError)state='unknown';
    else if(receipt?.state==='starting'&&!task.childId)state=stalePendingReceipt?'unknown':'starting';
    else if(!receipt&&!task.childId&&this.dispatching.has(round.requestId)&&Date.now()-createdAt<orphanedSubmissionTimeoutMs)state='starting';
    else if((receipt?.state==='accepted'||receipt?.state==='starting'||receipt?.state==='uncertain'||!receipt)&&task.childId){
      const events=(await this.port.events(task.childId)).filter(event=>event.createdAt&&event.createdAt>=round.createdAt);
      const starts=events.filter((event):event is Extract<GatewayEvent,{type:'turn.started'}>=>event.type==='turn.started');
      const start=starts.find(event=>event.requestId===round.requestId)||
        (this.port.allowsUnattributedStart(task.childId)?starts.find(event=>!event.requestId):undefined);
      turnId=start?.turnId;
      this.backfillActivity(round,events,turnId,task.childId);
      const latestStart=starts.at(-1);
      const startIndex=start?events.indexOf(start):-1;
      let lifecycle=turnId?events.filter(event=>(event.type==='turn.started'||event.type==='turn.completed')&&event.turnId===turnId).at(-1):undefined;
      if(lifecycle?.type==='turn.started'&&startIndex>=0&&(!latestStart||latestStart.turnId===turnId)){
        // If an adapter crash/restart emitted turn.completed without turnId after
        // this turn started (and before any newer turn), treat it as terminal.
        const unattributed=events.slice(startIndex+1).find(event=>event.type==='turn.completed'&&!event.turnId);
        if(unattributed)lifecycle=unattributed;
      }
      if(lifecycle?.type==='turn.completed'){
        const status=lifecycle.status.toLowerCase();
        state=['interrupted','cancelled','canceled'].includes(status)?'interrupted':['error','failed','failure'].includes(status)?'failed':['ok','completed','complete','success','succeeded'].includes(status)?'completed':'unknown';
        if(state==='failed'||state==='interrupted'){
          // Some adapters publish errors without turnId. Bound them by this
          // turn's lifecycle so an old failure cannot leak into a follow-up.
          const errors=events.slice(events.indexOf(start!),events.indexOf(lifecycle)).filter((event):event is Extract<GatewayEvent,{type:'error'}>=>event.type==='error'&&!event.willRetry);
          turnError=lifecycle.text||errors.at(-1)?.message;
        }
      }
      if(latestStart&&latestStart.turnId!==turnId)state='unknown';
      else if(lifecycle?.type==='turn.started'||lifecycle?.type!=='turn.completed'&&turnId&&this.port.running(task.childId))state='running';
      // An accepted turn whose session left the running set will never receive
      // its native terminal event. Confirm with the harness connection and the
      // idle session before recovering; an offline or uncheckable host keeps
      // the conservative running/unknown verdict and the directory claim.
      if(turnId&&lifecycle?.type==='turn.started'&&(state==='running'||state==='unknown')&&!this.port.running(task.childId)&&!this.dispatching.has(round.requestId)){
        const activity=await this.port.activity?.(task.childId);
        const connected=activity===undefined?this.port.connected?.(task.childId):activity!=='unknown';
        if(activity==='running')state='running';
        else if(connected===false)state='unknown';
        else if(connected===true){
          round.localError='轮次已结束但未记录终态（原生事件缺失）；Host 在线确认后恢复';
          round.localState='interrupted';
          this.database().prepare("UPDATE rounds SET localError=?,localState='interrupted' WHERE id=? AND localError IS NULL").run(round.localError,round.id);
          state='interrupted';
        }
      }
      // Use the most recent assistant message of this round, not tool output or reasoning.
      const messages=events.filter((event):event is Extract<GatewayEvent,{type:'message.delta'}>=>event.type==='message.delta'&&Boolean(turnId)&&event.turnId===turnId);
      const last=messages.at(-1);
      if(last){const same=last.itemId?messages.filter(event=>event.itemId===last.itemId):messages;const complete=[...same].reverse().find(event=>event.textComplete);result=complete?.text??same.map(event=>event.text).join('');}
      if((stalePendingReceipt||staleMissingReceipt)&&task.childId&&(state==='unknown'||state==='running')&&!this.port.running(task.childId)){
        const activity=await this.port.activity?.(task.childId);
        if(activity==='running')state='running';
        else if(activity==='unknown'||activity===undefined&&this.port.connected?.(task.childId)===false)state='unknown';
        else{
          round.localError='提交回执长期未确认，且关联 Harness 当前没有运行任务；已释放目录占用';
          round.localState='interrupted';
          this.database().prepare("UPDATE rounds SET localError=?,localState='interrupted' WHERE id=? AND localError IS NULL").run(round.localError,round.id);
          state='interrupted';
        }
      }
    }
    // A running session holding native approval requests is observable as
    // waiting_approval; it is still running, still owns its directory claim.
    if(state==='running'&&task.childId&&(this.port.pendingApprovals?.(task.childId)??0)>0)state='waiting_approval';
    // Terminal states release only this task's own claims, never other tasks'.
    const error=native?native.error:round.localError||bindingError||receipt?.error||turnError;
    if(['completed','failed','interrupted'].includes(state)){
      this.database().prepare('DELETE FROM directory_claims WHERE taskId=?').run(id);this.watchedRequests.delete(round.requestId);
      const version=completionResultVersion(state,result,error||undefined);
      if(options?.consumeByParentId&&options.consumeByParentId===task.parentId){
        const previousId=this.round(round.id)?.notificationId;
        this.markParentConsumed(task,round.id,version,state,result,error||undefined);
        const currentId=completionNotificationId(task.id,round.id,version);
        if(previousId&&previousId!==currentId)this.port.suppressNotification?.(previousId,task.parentId);
      }else{
        await this.notifyCompletion(task,round,state,result,error||undefined,version);
      }
    }
    else this.watchedRequests.add(round.requestId);
    // Activity is evidence about one round only. Once that round reaches a
    // terminal state, or a newer round exists, its observation is dropped; a
    // quiet round keeps its last timestamp without changing its lifecycle.
    const activity=this.activityReport(round,state,turnId);
    if(['completed','failed','interrupted'].includes(state))this.forgetRound(round.id);
    const notification=this.port.notifyParent?this.round(round.id):undefined;
    const notificationState=notification?.notifyParent?(
      notification.deliveredAt&&notification.deliveredVersion===notification.resultVersion?'delivered'
      :notification.parentConsumedAt&&notification.parentConsumedVersion===notification.resultVersion?'consumed'
      :notification.deliveryUncertainAt&&notification.deliveryUncertainVersion===notification.resultVersion?'uncertain'
      :notification.parentNotifiedAt?'queued'
      :'pending'
    ):undefined;
    return {...task,state,result,turnId,rounds:rounds.map(({id,createdAt,accessMode})=>({id,createdAt,accessMode})),error,...activity,
      ...(notificationState?{parentNotification:{state:notificationState,...(notification?.notificationError?{error:notification.notificationError}:{})}}:{})};
  }
  private activityReport(round:Round,state:string,turnId:string|undefined):{lastActivityAt?:string;activityStale?:true}{
    const activity=this.activities.get(round.id);
    if(!activity||activity.done||!activity.at)return {};
    // Evidence is only reported for the round that is confirmed running right
    // now. waiting_approval (approval pending), starting and unknown rounds
    // keep no activity claim, and the timestamp must belong to the very turn
    // inspect resolved rather than an earlier or replayed turn.
    if(state!=='running')return {};
    if(!turnId||!activity.turnId||activity.turnId!==turnId)return {};
    const quiet=Date.now()-activity.at>=activityStaleAfterMs;
    return {lastActivityAt:new Date(activity.at).toISOString(),...(quiet?{activityStale:true as const}:{})};
  }
  async list(parentId:string,options?:{consumeByParentId?:string}){
    const rows=this.database().prepare('SELECT id FROM tasks WHERE parentId=? AND hidden=0 ORDER BY rowid DESC').all(parentId) as {id:string}[];
    return Promise.all(rows.map(async row=>{
      try{return await this.inspect(row.id,options);}
      catch(error){
        const task=this.task(row.id);
        if(!task)return undefined;
        return {...task,state:'unknown',result:'',turnId:undefined,rounds:[],error:`无法读取子任务状态：${String(error instanceof Error?error.message:error).slice(0,400)}`};
      }
    })).then(tasks=>tasks.filter((task):task is NonNullable<typeof task>=>Boolean(task)));
  }
  async overview(limit=50){
    if(!this.hasDatabase)return [];
    const rows=this.database().prepare('SELECT id FROM tasks WHERE hidden=0 ORDER BY rowid DESC LIMIT ?').all(limit) as {id:string}[];
    const tasks=[];
    // This explicit management view reads only a bounded page, four at a time.
    for(let i=0;i<rows.length;i+=4){
      tasks.push(...await Promise.all(rows.slice(i,i+4).map(async row=>{
        try{return await this.inspect(row.id);}
        catch(error){return {...this.task(row.id)!,state:'unknown',result:'',turnId:undefined,rounds:[],error:String(error instanceof Error?error.message:error).slice(0,400)};}
      })));
    }
    return tasks;
  }
  private assertCapacity(parentId:string,model:string){
    const active=this.database().prepare('SELECT t.parentId,t.model FROM directory_claims c JOIN tasks t ON t.id=c.taskId').all() as {parentId:string;model:string}[];
    if(active.length>=8)throw Error('统一子任务已达并发上限，请等待现有任务完成');
    if(active.filter(task=>task.parentId===parentId).length>=4)throw Error('父会话子任务已达并发上限');
    if(active.filter(task=>modelAgent(task.model)===modelAgent(model)).length>=4)throw Error('该 Harness 子任务已达并发上限');
  }
  private async refreshClaims(excludeTaskId?:string){
    // Re-inspect active registry entries concurrently so finished tasks release capacity quickly.
    const rows=this.database().prepare('SELECT taskId FROM directory_claims').all() as {taskId:string}[];
    await Promise.all(rows.filter(row=>row.taskId!==excludeTaskId).map(row=>this.inspect(row.taskId).catch(()=>undefined)));
  }
  private directoryClaimError(error:unknown){
    const message=String((error as Error)?.message||error);
    return message.includes('UNIQUE constraint failed')&&message.includes('directory_claims')?Error('子任务仍在运行或状态未确认，请先查看当前状态'):error;
  }
  private acceptedRound(round:Round){
    const task=this.task(round.taskId)!;
    const latest=this.rounds(task.id);
    const active=latest.at(-1)!;
    const completion=active.completion?JSON.parse(active.completion) as CrossHarnessCompletion:undefined;
    return {...task,state:completion?.state??active.localState??(this.dispatching.has(active.requestId)?'starting':'unknown'),
      result:completion?.result??'',error:completion?.error??active.localError??undefined,turnId:undefined,
      rounds:latest.map(({id,createdAt,accessMode})=>({id,createdAt,accessMode}))};
  }
  belongsTo(taskId:string,parentId:string){return this.task(taskId)?.parentId===parentId;}
  private async dispatchRound(taskId:string,roundId:string,command:Submit,options:DispatchOptions){
    if(options.acceptEarly){
      // The round and directory claim are already durable. Completion and
      // native binding remain owned by dispatch/observe, even after disconnect.
      this.dispatching.add(command.requestId);
      setImmediate(()=>{if(!this.closed)void this.dispatch(taskId,roundId,command).catch(()=>{});});
      return this.acceptedRound(this.round(roundId)!);
    }
    await this.dispatch(taskId,roundId,command);
    return this.inspect(taskId);
  }
  async create(input:CreateTaskInput,options:DispatchOptions={}){
    // Replay is identified by the caller's intent, not a newly sampled parent
    // policy: a lost response must not create another task after policy changes.
    const digest=fingerprint(input.intent?{id:input.id,parentId:input.parentId,intent:input.intent}:input),existing=this.round(input.id);
    if(existing){if(existing.fingerprint!==digest)throw Error('请求 ID 已用于其他任务');return options.acceptEarly?this.acceptedRound(existing):this.inspect(existing.taskId);}
    const policy=await this.effectivePolicy(input.parentId,input.projectPath,input);
    assertSubagentCapability(modelAgent(input.model),policy);
    if(input.execution==='native-schedule'&&(modelAgent(input.model)!=='zcode'||policy.approval!=='full'||policy.readOnly||policy.writablePaths!==null))throw Error('原生定时通道目前仅支持继承完全访问的 ZCode 子代理；范围受限任务请使用 direct 通道');
    const accessMode:CrossHarnessAccessMode=policy.readOnly?'read':'write';
    const writablePaths=policy.writablePaths;
    // Access mode and writable paths are part of the round identity: the same
    // client request id replayed with different permissions is a new task.
    const ancestors=this.ancestorChain(input.parentId);
    if(ancestors.length>=maxNestingDepth)throw Error(`嵌套子任务已达深度上限（最多 ${maxNestingDepth} 层），请在上层子任务内完成后再派发`);
    await this.refreshClaims();
    const db=this.database(),taskId=randomUUID(),requestId=randomUUID(),createdAt=new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try{
      this.assertCapacity(input.parentId,input.model);
      db.prepare('INSERT INTO directory_claims(directory,taskId,mode) VALUES(?,?,?)').run(this.directoryKey(input.projectPath),taskId,accessMode);
      db.prepare('INSERT INTO tasks(id,parentId,projectPath,model,effort,accessMode,writablePaths,taskPolicy,roleContext,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)').run(taskId,input.parentId,input.projectPath,input.model,input.effort??null,accessMode,writablePaths===null?null:JSON.stringify(writablePaths),JSON.stringify(policy),input.roleContext??null,createdAt);
      db.prepare('UPDATE tasks SET execution=?,name=? WHERE id=?').run(input.execution??'direct',input.name??null,taskId);
      db.prepare('INSERT INTO rounds(id,taskId,requestId,fingerprint,accessMode,taskPolicy,createdAt,notifyParent) VALUES(?,?,?,?,?,?,?,1)').run(input.id,taskId,requestId,digest,accessMode,JSON.stringify(policy),createdAt);
      db.exec('COMMIT');
    }catch(error){
      db.exec('ROLLBACK');
      const duplicate=this.round(input.id);
      if(duplicate){if(duplicate.fingerprint!==digest)throw Error('请求 ID 已用于其他任务');return options.acceptEarly?this.acceptedRound(duplicate):this.inspect(duplicate.taskId);}
      throw this.directoryClaimError(error);
    }
    this.watchCompletions();
    this.linksCache=undefined;
    this.watchedRequests.add(requestId);
    this.trackRound(taskId,null,this.round(input.id)!);
    return this.dispatchRound(taskId,input.id,{requestId,projectPath:input.projectPath,model:input.model,effort:input.effort,execution:input.execution,text:buildSubagentTaskText({round:'create',taskText:input.text,projectPath:input.projectPath,policy,roleContext:input.roleContext}),subagentPolicy:policy},options);
  }
  async followup(taskId:string,input:FollowupRoundInput,options:DispatchOptions={}){
    const task=this.task(taskId);if(!task)throw Error('子任务不存在');
    const digest=fingerprint({taskId,...input}),previous=this.round(input.id);
    if(previous){if(previous.taskId!==taskId||previous.fingerprint!==digest)throw Error('请求 ID 已用于其他任务');return options.acceptEarly?this.acceptedRound(previous):this.inspect(taskId);}
    const policy=await this.effectivePolicy(task.parentId,task.projectPath,input,task);
    assertSubagentCapability(modelAgent(task.model),policy);
    if(task.execution==='native-schedule'&&(policy.approval!=='full'||policy.readOnly||policy.writablePaths!==null))throw Error('原生定时通道不能代表本轮受限权限，请新建 direct 子任务');
    const accessMode:CrossHarnessAccessMode=policy.readOnly?'read':'write';
    const snapshot=await this.inspect(taskId);
    if(!snapshot.childId||!['completed','failed','interrupted'].includes(snapshot.state))throw Error('子任务仍在运行或状态未确认，请先查看当前状态');
    const requestId=randomUUID();
    await this.refreshClaims(taskId);
    const db=this.database();db.exec('BEGIN IMMEDIATE');
    try{
      this.assertCapacity(task.parentId,task.model);
      db.prepare('INSERT INTO directory_claims(directory,taskId,mode) VALUES(?,?,?)').run(this.directoryKey(task.projectPath),taskId,accessMode);
      db.prepare('INSERT INTO rounds(id,taskId,requestId,fingerprint,accessMode,taskPolicy,createdAt,notifyParent) VALUES(?,?,?,?,?,?,?,1)').run(input.id,taskId,requestId,digest,accessMode,JSON.stringify(policy),new Date().toISOString());
      db.prepare('UPDATE tasks SET accessMode=?,writablePaths=?,taskPolicy=? WHERE id=?').run(accessMode,policy.writablePaths===null?null:JSON.stringify(policy.writablePaths),JSON.stringify(policy),taskId);
      db.exec('COMMIT');
    }catch(error){
      db.exec('ROLLBACK');
      const duplicate=this.round(input.id);
      if(duplicate){if(duplicate.fingerprint!==digest||duplicate.taskId!==taskId)throw Error('请求 ID 已用于其他任务');return options.acceptEarly?this.acceptedRound(duplicate):this.inspect(taskId);}
      throw this.directoryClaimError(error);
    }
    this.linksCache=undefined;
    this.watchedRequests.add(requestId);
    this.trackRound(taskId,snapshot.childId,this.round(input.id)!);
    this.watchCompletions();
    // A completed turn already contains the selected role and skills. A failed
    // or interrupted turn may have ended before the worker received them.
    const roleContext=snapshot.state==='completed'?undefined:task.roleContext;
    return this.dispatchRound(taskId,input.id,{requestId,threadId:snapshot.childId,projectPath:task.projectPath,model:task.model,effort:task.effort??undefined,execution:task.execution,text:buildSubagentTaskText({round:'followup',taskText:input.text,projectPath:task.projectPath,policy,roleContext}),subagentPolicy:policy},options);
  }
  private async dispatch(taskId:string,roundId:string,command:Submit){
    this.dispatching.add(command.requestId);
    let submissionFailed=false;
    try{await this.port.submit(command);}
    catch(error){
      submissionFailed=true;
      try{const receipt=await this.port.receipt(command.requestId);if(!this.closed&&!receipt)this.database().prepare("UPDATE rounds SET localError=?,localState='failed' WHERE id=?").run(String(error instanceof Error?error.message:error),roundId);}catch{/* Keep the original submission error. */}
      throw error;
    }finally{
      try{
        if(!this.closed){
          const receipt=await this.port.receipt(command.requestId);
          if(!this.closed){
            const task=this.task(taskId);if(task)this.bind(task,receipt?.threadId);
            await this.inspect(taskId);
          }
        }
      }catch(error){if(!submissionFailed)throw error;}
      finally{this.dispatching.delete(command.requestId);}
    }
  }
  private directoryKey(directory:string){const value=canonicalPath(directory);return process.platform==='win32'?value.toLowerCase():value;}
  async stop(taskId:string){
    const task=this.task(taskId);if(!task)throw Error('子任务不存在');
    const snapshot=await this.inspect(taskId);
    if((snapshot.state!=='running'&&snapshot.state!=='waiting_approval')||!snapshot.childId||!snapshot.turnId)throw Error('子任务未确认运行，无法停止');
    await this.port.interrupt(snapshot.childId,snapshot.turnId);
    return this.inspect(taskId);
  }
  async hide(taskId:string){const task=await this.inspect(taskId);if(!['completed','failed','interrupted'].includes(task.state))throw Error('子任务仍在运行或状态未确认，不能关闭');this.database().prepare('UPDATE tasks SET hidden=1 WHERE id=?').run(taskId);this.linksCache=undefined;}
}
