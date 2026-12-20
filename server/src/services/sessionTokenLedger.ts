import {DatabaseSync,type StatementSync} from 'node:sqlite';
import path from 'node:path';
import {codexHome} from './paths.js';
import {metadataWorkerCall} from './historyWorkers.js';
import {readTokenSnapshot,type TokenSnapshot} from './codexTokenUsage.js';
import {readCodexThreadUsage} from './codexSessions.js';
import {threadAgent} from './agentProtocol.js';
import {hasPendingSqliteWrite,isSqliteBusyError,runSqliteWrite} from './sqliteWriteRetry.js';
import {rustRead,rustUsageNotifications,rustUsageRelations,sidebarWriteRetryAfter} from './rustRead.js';

const fields=['input','cached','output','reasoning','total'] as const;
// Cover a burst of agent metadata + token writes for several hundred children.
// Older hosts still fall back to a full read once they miss their 128-row window.
const usageChangeWindow=1024;
const ledgerReadAttempts=3;
const usageUnavailable=(message='session usage unavailable')=>Object.assign(new Error(message),{statusCode:503});
type Counts=Record<typeof fields[number],number|null>;
type UsageRow=Counts&{thread_id:string;updated_at:string};
type Child={threadId:string;parentThreadId:string;name:string;agent:string};
export type NotificationOp=
  |{kind:'relate';threadId:string;parentId:string;name:string;agent:string}
  |{kind:'snapshot';threadId:string;snapshot:TokenSnapshot};
export type RelationWriteOutcome='ok'|'busy'|'failed'|'unconfirmed';
type FamilyRow={threadId:string;parentThreadId:string;name:string;agent:string}&Counts&{updatedAt:string|null;retiredAt:string|null};
const validFamilyRows=(value:unknown):value is FamilyRow[]=>Array.isArray(value)&&value.every(row=>{
  if(!row||typeof row!=='object')return false;
  const r=row as FamilyRow;
  return typeof r.threadId==='string'
    &&typeof r.parentThreadId==='string'
    &&typeof r.name==='string'
    &&typeof r.agent==='string'
    &&fields.every(key=>r[key]===null||typeof r[key]==='number'&&Number.isFinite(r[key]))
    &&(typeof r.updatedAt==='string'||r.updatedAt===null)
    &&(typeof r.retiredAt==='string'||r.retiredAt===null);
});
type FieldNumbers=Record<typeof fields[number],number>;
type FamilyRetired={ids:string[];count:number;updatedAt:string|null;sums:FieldNumbers;known:FieldNumbers};
type FamilyData={rows:FamilyRow[];retired:FamilyRetired};
const validFieldNumbers=(value:unknown,integer:boolean):value is FieldNumbers=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const record=value as Record<string,unknown>;
  return fields.every(key=>typeof record[key]==='number'&&Number.isFinite(record[key])
    &&(!integer||Number.isInteger(record[key])));
};
const validFamilyRetired=(value:unknown):value is FamilyRetired=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const retired=value as FamilyRetired;
  if(!Array.isArray(retired.ids)||retired.ids.some(id=>typeof id!=='string'))return false;
  if(!Number.isInteger(retired.count)||retired.count<0||retired.count!==retired.ids.length)return false;
  if(!(retired.updatedAt===null||typeof retired.updatedAt==='string'))return false;
  if(!validFieldNumbers(retired.sums,false)||!validFieldNumbers(retired.known,true))return false;
  return fields.every(key=>retired.sums[key]>=0&&retired.known[key]>=0&&retired.known[key]<=retired.count);
};
const validFamilyData=(value:unknown):value is FamilyData=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const {rows,retired}=value as {rows?:unknown;retired?:unknown};
  return validFamilyRows(rows)
    &&rows.every(row=>row.retiredAt===null||row.retiredAt==='')
    &&validFamilyRetired(retired);
};
type SavedTokenRow={threadId:string;input:number|null;cached:number|null;output:number|null;reasoning:number|null;total:number|null;updatedAt:string};
type CombineState={saved:SavedTokenRow|null;family:FamilyData|FamilyRow[]|null;revision:number};
const validSavedTokenRow=(value:unknown):value is SavedTokenRow=>{
  if(!value||typeof value!=='object')return false;
  const row=value as SavedTokenRow;
  return typeof row.threadId==='string'
    &&fields.every(key=>row[key]===null||typeof row[key]==='number'&&Number.isFinite(row[key]))
    &&typeof row.updatedAt==='string';
};
type MemberTokenRow={threadId:string}&Counts&{updatedAt:string|null};
const validMemberTokenRow=(value:unknown):value is MemberTokenRow=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as MemberTokenRow;
  return typeof row.threadId==='string'
    &&fields.every(key=>row[key]===null||typeof row[key]==='number'&&Number.isFinite(row[key]))
    &&(typeof row.updatedAt==='string'||row.updatedAt===null);
};
type FamilyMembersState={saved:SavedTokenRow|null;members:MemberTokenRow[];revision:number};
const familyMembersFromReply=(value:unknown,expected:Set<string>):FamilyMembersState|undefined=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const state=value as {saved?:unknown;members?:unknown;revision?:unknown};
  if(!Number.isInteger(state.revision)||(state.revision as number)<0)return;
  const saved=state.saved;
  if(!(saved===null||validSavedTokenRow(saved)))return;
  const members=state.members;
  if(!Array.isArray(members)||members.length!==expected.size||!members.every(validMemberTokenRow))return;
  const seen=new Set<string>();
  for(const row of members){
    if(seen.has(row.threadId)||!expected.has(row.threadId))return;
    seen.add(row.threadId);
  }
  if(seen.size!==expected.size)return;
  return {saved,members:members as MemberTokenRow[],revision:state.revision as number};
};
const validCombineState=(value:unknown,includeFamily:boolean):CombineState|undefined=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const state=value as {saved?:unknown;family?:unknown;rows?:unknown;revision?:unknown};
  if(!('saved' in state)||!Number.isInteger(state.revision)||(state.revision as number)<0)return;
  const saved=state.saved;
  if(!(saved===null||validSavedTokenRow(saved)))return;
  if(includeFamily){
    if('family' in state){
      const family=state.family;
      if(!validFamilyData(family))return;
      return {saved,family,revision:state.revision as number};
    }
    const rows=state.rows;
    if(!validFamilyRows(rows))return;
    return {saved,family:rows,revision:state.revision as number};
  }
  if('family' in state){
    if(state.family!==null&&state.family!==undefined)return;
  }else if(state.rows!==null&&state.rows!==undefined)return;
  return {saved,family:null,revision:state.revision as number};
};
const combineStateFromReply=(value:unknown,includeFamily:boolean):CombineState|undefined=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const reply=value as {status?:unknown;combine?:unknown};
  if(reply.status!=='ok')return;
  return validCombineState(reply.combine,includeFamily);
};
type FamilySnapshot={family:FamilyData|FamilyRow[];revision:number};
const familySnapshotFromReply=(value:unknown):FamilySnapshot|undefined=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const state=value as {family?:unknown;rows?:unknown;revision?:unknown};
  if(!Number.isInteger(state.revision)||(state.revision as number)<0)return;
  if('family' in state){
    const family=state.family;
    if(!validFamilyData(family))return;
    return {family,revision:state.revision as number};
  }
  const rows=state.rows;
  if(!validFamilyRows(rows))return;
  return {family:rows,revision:state.revision as number};
};
const usageRowFromSaved=(saved:SavedTokenRow):UsageRow=>({thread_id:saved.threadId,input:saved.input,cached:saved.cached,output:saved.output,reasoning:saved.reasoning,total:saved.total,updated_at:saved.updatedAt});
const familyCte=`WITH RECURSIVE family(id) AS(
  SELECT thread_id FROM session_usage_relations WHERE parent_id=?
  UNION SELECT r.thread_id FROM session_usage_relations r JOIN family f ON r.parent_id=f.id)`;
const count=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
export function usageCounts(value:any):Counts{
  const result={input:null,cached:null,output:null,reasoning:null,total:null} as Counts;
  for(const key of fields)result[key]=count(value?.[key]);
  result.total??=result.input!==null&&result.output!==null?result.input+result.output:null;
  return result;
}

// Accounting is independent of sidebar/history retention. Each thread owns one
// cumulative snapshot; descendants are selected once, never summed as subtrees.
export class SessionTokenLedger{
  private readonly readTokens:StatementSync;
  private readonly readRetired:StatementSync;
  private readonly readFamilyTokens:StatementSync;
  private readonly writeTokens:StatementSync;
  private readonly familyClock:StatementSync;
  private readonly recentChanges:StatementSync;
  private revision=0;
  private treeRevision=0;
  private readonly families=new Map<string,ReturnType<SessionTokenLedger['readFamily']>>();
  private readonly familyReads=new Map<string,Promise<ReturnType<SessionTokenLedger['readFamily']>>>();
  private readonly selfTokens=new Map<string,UsageRow|undefined>();
  private readonly usageTails=new Map<string,Promise<void>>();
  private readonly synced=new Map<string,{ids:Set<string>;dirty:Set<string>}>();
  constructor(private db:DatabaseSync,private agentClock?:StatementSync,private readonly file?:string){
    db.exec(`CREATE TABLE IF NOT EXISTS session_usage_relations(
      thread_id TEXT PRIMARY KEY,parent_id TEXT NOT NULL,name TEXT NOT NULL,agent TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_usage_parent ON session_usage_relations(parent_id);
      CREATE TABLE IF NOT EXISTS retired_subagents(thread_id TEXT PRIMARY KEY,retired_at TEXT NOT NULL,pruned INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS retired_subagents_pending ON retired_subagents(pruned) WHERE pruned=0;
      CREATE TABLE IF NOT EXISTS codex_archive_metadata(
        path_key TEXT PRIMARY KEY,identity TEXT NOT NULL,projection TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_usage_tokens(
      thread_id TEXT PRIMARY KEY,input REAL,cached REAL,output REAL,reasoning REAL,total REAL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_family_revision(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO session_family_revision VALUES(1,0);`);
    // Older hosts write this database too. Invalidate in their transaction,
    // but not on unrelated streaming events or the root's own token updates.
    for(const table of ['session_usage_relations','retired_subagents','session_usage_tokens']){
      for(const op of ['INSERT','UPDATE','DELETE']){
        const ids=op==='UPDATE'?'OLD.thread_id,NEW.thread_id':op==='INSERT'?'NEW.thread_id':'OLD.thread_id';
        const when=table==='session_usage_tokens'?`WHEN EXISTS(SELECT 1 FROM session_usage_relations WHERE thread_id IN (${ids}))`:'';
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_family_${op} AFTER ${op} ON ${table} ${when}
          BEGIN UPDATE session_family_revision SET revision=revision+1 WHERE id=1; END;`);
      }
    }
    // A bounded list of IDs lets other processes invalidate a single family
    // without retaining token values or inspecting every session payload.
    db.exec('CREATE TABLE IF NOT EXISTS session_usage_changes(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,thread_id TEXT)');
    const triggers=new Map(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE '%_usage_change_%'").all()
      .map(row=>[row.name as string,row.sql as string]));
    const updates:string[]=[];
    for(const [table,kind] of [['session_usage_tokens','tokens'],['session_usage_relations','tree'],['retired_subagents','tree'],['agent_sessions','agent']]){
      if(kind==='agent'&&!agentClock)continue;
      const key=kind==='agent'?'id':'thread_id';
      for(const op of ['INSERT','UPDATE','DELETE']){
        const id=op==='UPDATE'?`CASE WHEN OLD.${key}=NEW.${key} THEN NEW.${key} END`:`${op==='DELETE'?'OLD':'NEW'}.${key}`;
        const name=`${table}_usage_change_${op}`;
        if(triggers.get(name)?.includes(`MAX(seq) FROM session_usage_changes)-${usageChangeWindow};`))continue;
        updates.push(`DROP TRIGGER IF EXISTS ${name};
          CREATE TRIGGER ${name} AFTER ${op} ON ${table}
          BEGIN
            INSERT INTO session_usage_changes(kind,thread_id) VALUES('${kind}',${id});
            DELETE FROM session_usage_changes WHERE seq=(SELECT MAX(seq) FROM session_usage_changes)-${usageChangeWindow};
          END;`);
      }
    }
    // Replace existing triggers atomically, including when the store already
    // owns a transaction. Other writers must never see a gap in the change log.
    if(updates.length){
      db.exec('SAVEPOINT usage_triggers');
      try{db.exec(updates.join('\n'));db.exec('RELEASE usage_triggers');}
      catch(error){db.exec('ROLLBACK TO usage_triggers; RELEASE usage_triggers');throw error;}
    }
    this.familyClock=db.prepare('SELECT COALESCE(MAX(seq),0) AS revision FROM session_usage_changes');
    this.recentChanges=db.prepare(`SELECT kind,thread_id,CASE WHEN kind='tree' THEN
      (SELECT parent_id FROM session_usage_relations r WHERE r.thread_id=c.thread_id) END AS parent
      FROM session_usage_changes c WHERE seq>? AND seq<=?`);
    this.readTokens=db.prepare('SELECT * FROM session_usage_tokens WHERE thread_id=?');
    this.readRetired=db.prepare('SELECT 1 FROM retired_subagents WHERE thread_id=?');
    // Keep descendants with no usage in the same snapshot as reporting siblings.
    this.readFamilyTokens=db.prepare(`${familyCte}
      SELECT r.thread_id AS threadId,r.parent_id AS parentThreadId,r.name,r.agent,
             t.input,t.cached,t.output,t.reasoning,t.total,t.updated_at AS updatedAt,d.retired_at AS retiredAt
      FROM family f JOIN session_usage_relations r ON r.thread_id=f.id
      LEFT JOIN session_usage_tokens t ON t.thread_id=f.id
      LEFT JOIN retired_subagents d ON d.thread_id=f.id
      WHERE f.id<>? ORDER BY r.thread_id`);
    this.writeTokens=db.prepare(`INSERT INTO session_usage_tokens VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(thread_id) DO UPDATE SET
      input=COALESCE(excluded.input,input),cached=COALESCE(excluded.cached,cached),
      output=COALESCE(excluded.output,output),reasoning=COALESCE(excluded.reasoning,reasoning),
      total=COALESCE(excluded.total,total),updated_at=excluded.updated_at
      WHERE NOT EXISTS(SELECT 1 FROM retired_subagents d WHERE d.thread_id=excluded.thread_id)
      AND excluded.updated_at>=updated_at AND (updated_at<>excluded.updated_at OR
      ${fields.map(key=>`COALESCE(excluded.${key},${key}) IS NOT ${key}`).join(' OR ')})`);
  }
  retired(id:string){return !!this.readRetired.get(id);}
  // File-backed, outside a same-connection transaction: notification writes
  // may batch through Rust. Memory/custom databases and open transactions
  // keep the synchronous paths, which see their own uncommitted rows.
  canBatchNotifications(){return !!this.file&&!this.db.isTransaction;}
  private withUsageOrder<T>(threadIds:string|string[],task:()=>Promise<T>):Promise<T>{
    const ids=typeof threadIds==='string'?[threadIds]:[...new Set(threadIds)];
    if(!ids.length)return task();
    const previous=ids.map(id=>this.usageTails.get(id)).filter((value):value is Promise<void>=>!!value);
    let release!:()=>void;
    const tail=new Promise<void>(resolve=>{release=resolve;});
    for(const id of ids)this.usageTails.set(id,tail);
    return (async()=>{
      try{
        if(previous.length===1)await previous[0];
        else if(previous.length>1)await Promise.all(previous);
        return await task();
      }finally{
        release();
        for(const id of ids)if(this.usageTails.get(id)===tail)this.usageTails.delete(id);
      }
    })();
  }
  private cacheFamily(threadId:string,family:ReturnType<SessionTokenLedger['readFamily']>){
    this.families.set(threadId,family);
    if(this.families.size>16)this.families.delete(this.families.keys().next().value!);
  }
  private cacheSelf(threadId:string,row:UsageRow|undefined){
    this.selfTokens.set(threadId,row);
    if(this.selfTokens.size>128)this.selfTokens.delete(this.selfTokens.keys().next().value!);
  }
  async applyNotificationBatch(ops:NotificationOp[],includeAncestors=true):Promise<Map<string,string[]>|undefined>{
    const file=this.file;
    if(!file||this.db.isTransaction||!ops.length)return;
    const wire=ops.map(op=>op.kind==='relate'
      ?{kind:'relate',threadId:op.threadId,parentId:op.parentId,name:op.name,agent:op.agent}
      :{kind:'record',threadId:op.threadId,counts:this.snapshotCounts(op.snapshot)??{input:null,cached:null,output:null,reasoning:null,total:null},updatedAt:op.snapshot.updatedAt});
    const validAncestors=(raw:unknown):raw is Record<string,string[]>=>!!raw&&typeof raw==='object'&&!Array.isArray(raw)&&
      Object.values(raw).every(row=>Array.isArray(row)&&row.every(id=>typeof id==='string'));
    const validFailedCount=(raw:unknown):raw is number=>typeof raw==='number'&&Number.isInteger(raw)&&raw>=0;
    type Attempt=
      |{state:'ok';ancestors:Map<string,string[]>}
      |{state:'partial';ancestors:Map<string,string[]>;failed:number}
      |{state:'unsent'|'failed'|'busy'|'uncertain'};
    const parseReply=(reply:{status?:string;ancestors?:unknown;failed?:unknown}|undefined,sent:boolean):Attempt=>{
      if(!sent)return {state:'unsent'};
      if(reply?.status==='failed')return {state:'failed'};
      if(reply?.status==='busy')return {state:'busy'};
      if(reply?.status==='ok'||reply?.status==='constraint'){
        const failed=reply.status==='constraint'?(validFailedCount(reply.failed)?reply.failed:null):0;
        if(failed===null)return {state:'uncertain'};
        if(!includeAncestors)return failed?{state:'partial',ancestors:new Map(),failed}:{state:'ok',ancestors:new Map()};
        if(validAncestors(reply.ancestors)){
          const ancestors=new Map(Object.entries(reply.ancestors));
          return failed?{state:'partial',ancestors,failed}:{state:'ok',ancestors};
        }
      }
      return {state:'uncertain'};
    };
    const attempt=async():Promise<Attempt>=>{
      let sent=false;
      const reply=await rustUsageNotifications({file,action:'usageNotifications',...(includeAncestors?{}:{includeAncestors:false}),ops:wire},()=>{sent=true;}).catch(()=>undefined);
      return parseReply(reply,sent);
    };
    // Nested ops keep older writers from treating reconciliation as a new batch.
    const reconcile=async():Promise<{ancestors:Map<string,string[]>;failed:number}>=>{
      const backoff=sidebarWriteRetryAfter()-Date.now();
      if(backoff>0)await new Promise(resolve=>setTimeout(resolve,backoff));
      const reconciled=await rustUsageNotifications({file,action:'usageNotifications',reconcile:{ops:wire,...(includeAncestors?{}:{includeAncestors:false})}}).catch(()=>undefined);
      const outcome=parseReply(reconciled,true);
      if(outcome.state==='ok')return {ancestors:outcome.ancestors,failed:0};
      if(outcome.state==='partial')return {ancestors:outcome.ancestors,failed:outcome.failed};
      throw usageUnavailable('session usage reconcile unconfirmed');
    };
    // Retry once only when no op could have committed. Lost replies require reconciliation.
    let outcome=await attempt();
    if(outcome.state==='unsent'){
      const backoff=sidebarWriteRetryAfter()-Date.now();
      if(backoff>0)await new Promise(resolve=>setTimeout(resolve,backoff));
      outcome=await attempt();
    }else if(outcome.state==='failed'||outcome.state==='busy'){
      outcome=await attempt();
    }
    if(outcome.state==='unsent')throw usageUnavailable('session usage batch unsent');
    if(outcome.state==='failed')throw usageUnavailable('session usage batch failed');
    if(outcome.state==='busy')throw usageUnavailable('session usage batch busy');
    let ancestors:Map<string,string[]>,failed=0;
    if(outcome.state==='ok')ancestors=outcome.ancestors;
    else if(outcome.state==='partial'){ancestors=outcome.ancestors;failed=outcome.failed;}
    else{const reconciled=await reconcile();ancestors=reconciled.ancestors;failed=reconciled.failed;}
    // Landed ops keep their ancestor refresh even when siblings failed:
    // the ancestors ride along on the explicit failure for callers that
    // notify before logging (failed-only ids never enter the map).
    if(failed)throw Object.assign(usageUnavailable(`session usage batch failed (${failed} ops)`),{ancestors});
    return ancestors;
  }
  relate(threadId:string,parentId:string,name='子代理',agent='codex'){
    if(!threadId||!parentId||threadId===parentId)return;
    const current=this.db.prepare('SELECT parent_id,name,agent FROM session_usage_relations WHERE thread_id=?').get(threadId) as {parent_id:string;name:string;agent:string}|undefined;
    if(current&&(current.parent_id!==parentId||current.name===(name||'子代理')&&current.agent===agent))return;
    this.db.prepare(`INSERT INTO session_usage_relations VALUES(?,?,?,?)
      ON CONFLICT(thread_id) DO UPDATE SET name=excluded.name,agent=excluded.agent
      WHERE parent_id=excluded.parent_id AND (name<>excluded.name OR agent<>excluded.agent)`).run(threadId,parentId,name||'子代理',agent);
  }
  relateMany(children:Child[]){
    children=children.filter(child=>child.threadId&&child.parentThreadId&&child.threadId!==child.parentThreadId);
    if(!children.length)return;
    // Drive the lookup from the incoming batch, not the entire historical
    // ledger. Only changed entries cross back into JS or need a writer lock.
    const keys=children.map(child=>[child.threadId,child.parentThreadId,child.name||'子代理',child.agent]);
    const changed=this.db.prepare(`SELECT k.key AS idx FROM json_each(?) k
      LEFT JOIN session_usage_relations r ON r.thread_id=json_extract(k.value,'$[0]')
      WHERE r.thread_id IS NULL OR (r.parent_id=json_extract(k.value,'$[1]')
        AND (r.name<>json_extract(k.value,'$[2]') OR r.agent<>json_extract(k.value,'$[3]')))
      ORDER BY k.key`).all(JSON.stringify(keys)) as {idx:number}[];
    children=changed.map(({idx})=>children[idx]);
    if(!children.length)return;
    const nested=this.db.isTransaction;
    this.db.exec(nested?'SAVEPOINT usage_relations':'BEGIN IMMEDIATE');
    try{
      for(const child of children)this.relate(child.threadId,child.parentThreadId,child.name,child.agent);
      this.db.exec(nested?'RELEASE usage_relations':'COMMIT');
    }catch(error){
      if(this.db.isTransaction)try{this.db.exec(nested?'ROLLBACK TO usage_relations; RELEASE usage_relations':'ROLLBACK');}catch{}
      throw error;
    }
  }
  observeThread(thread:{id:string;title?:string;subagent?:{parentThreadId?:string}}){
    if(thread.subagent?.parentThreadId)this.relate(thread.id,thread.subagent.parentThreadId,thread.title,threadAgent(thread.id));
  }
  // Shared no-write check for record() and the async snapshot fast path.
  // Even a no-op UPDATE acquires SQLite's writer lock. Polling old snapshots
  // must remain a read while the independent agent host is persisting events.
  // A badge poll has no source timestamp. Only advance its clock when
  // the counts change; explicit source timestamps still order later replays.
  private unchanged(values:Counts,updatedAt:string|undefined,current:Counts|undefined,storedAt?:string|null){
    if(!fields.some(key=>values[key]!==null))return true;
    if(!current)return false;
    if(updatedAt&&storedAt&&updatedAt<storedAt)return true;
    return (!updatedAt||updatedAt===storedAt)&&fields.every(key=>values[key]===null||values[key]===current[key]);
  }
  private writeSatisfied(threadId:string,values:Counts,updatedAt:string|undefined,saved:UsageRow|undefined){
    return this.unchanged(values,updatedAt,saved,saved?.updated_at)||this.retired(threadId);
  }
  private snapshotCounts(snapshot:TokenSnapshot):Counts|undefined{
    const total=snapshot.info.total_token_usage;
    return total?usageCounts({input:total.input_tokens,cached:total.cached_input_tokens,output:total.output_tokens,
      reasoning:total.reasoning_output_tokens,total:total.total_tokens}):undefined;
  }
  record(threadId:string,tokens:any,updatedAt?:string){
    const values=usageCounts(tokens);
    if(!fields.some(key=>values[key]!==null))return;
    const current=this.readTokens.get(threadId) as UsageRow|undefined;
    if(this.unchanged(values,updatedAt,current,current?.updated_at))return;
    updatedAt ||= new Date().toISOString();
    // Replayed or older file snapshots cannot roll the ledger back. Missing
    // fields preserve a previously reported value instead of turning it to zero.
    return this.writeTokens.run(threadId,...fields.map(key=>values[key]),updatedAt).changes!==0;
  }
  recordSnapshot(threadId:string,snapshot:TokenSnapshot){
    const values=this.snapshotCounts(snapshot);
    if(values)this.record(threadId,values,snapshot.updatedAt);
  }
  private refresh(){
    if(this.db.isTransaction)return false;
    const revision=this.familyClock.get()!.revision as number;
    if(revision===this.revision)return true;
    const delta=revision-this.revision;
    const changes=delta>0&&delta<=usageChangeWindow?this.recentChanges.all(this.revision,revision):[];
    this.revision=revision;
    if(changes.length!==delta||changes.some(c=>!c.thread_id)){
      this.treeRevision++;
      this.families.clear();
      this.selfTokens.clear();
      this.synced.clear();
      return true;
    }
    if(changes.some(c=>c.kind==='tree'))this.treeRevision++;
    for(const {kind,thread_id,parent} of changes){
      const id=thread_id as string;
      if(kind==='tree'){
        // Old membership covers removals and moves. The new parent covers
        // insertions, including the first child of a cached empty family.
        for(const [root,family] of this.families){
          if(family?.members.has(id)||root===parent||family?.members.has(parent as string))this.families.delete(root);
        }
        for(const [key,entry] of this.synced)if(entry.ids.has(id))this.synced.delete(key);
        continue;
      }
      if(kind==='tokens'){
        this.selfTokens.delete(id);
        for(const [parent,family] of this.families){
          const index=family?.members.get(id);
          if(index===-1)this.families.delete(parent);
          else if(index!==undefined)family!.dirty.add(id);
        }
      }
      for(const entry of this.synced.values())if(entry.ids.has(id))entry.dirty.add(id);
    }
    return true;
  }
  relationRevision(){return this.refresh()?this.treeRevision:undefined;}
  codexDescendantIds(threadId:string):string[]{
    // The same snapshot supplies pendingSnapshots and the final summary.
    // A later token update advances the revision before combine reads it.
    return this.family(threadId)?.codexIds??[];
  }
  async codexDescendantsAsync(threadId:string):Promise<string[]>{
    // Same snapshot as codexDescendantIds, but a first load goes through the
    // Rust family read instead of the synchronous recursive select.
    return (await this.familyAsync(threadId))?.codexIds??[];
  }
  ancestors(threadId:string):string[]{
    return (this.db.prepare(`WITH RECURSIVE parents(id) AS(
      SELECT parent_id FROM session_usage_relations WHERE thread_id=?
      UNION SELECT r.parent_id FROM session_usage_relations r JOIN parents p ON r.thread_id=p.id)
      SELECT id FROM parents WHERE id<>?`).all(threadId,threadId) as {id:string}[]).map(row=>row.id);
  }
  combine(threadId:string,current:any){
    if(current)this.record(threadId,current,current.updatedAt);
    const saved=this.readTokens.get(threadId) as UsageRow|undefined;
    const self=usageCounts(saved??current);
    return this.withFamily(current,saved,self,this.family(threadId));
  }
  private family(threadId:string){
    if(!this.refresh())return this.readFamily(threadId);
    if(this.families.has(threadId)){
      const value=this.families.get(threadId);
      if(value?.dirty.size)this.updateTotals(value);
      return value;
    }
    const value=this.readFamily(threadId);
    this.families.set(threadId,value);
    if(this.families.size>16)this.families.delete(this.families.keys().next().value!);
    return value;
  }
  private async familyAsync(threadId:string){
    const file=this.file;
    // In-memory/custom databases and same-connection transactions keep the
    // synchronous family load: an independent connection could neither open
    // them nor see their uncommitted rows.
    if(!file||this.db.isTransaction)return this.family(threadId);
    this.refresh();
    // has() is the hit test: a cached empty family is stored as undefined.
    const cached=this.families.get(threadId);
    if(this.families.has(threadId)&&!cached?.dirty.size)return cached;
    return this.readFamilyAsync(threadId,file);
  }
  private async readFamilyAsync(threadId:string,file:string){
    if(!file||this.db.isTransaction)return this.family(threadId);
    const pending=this.familyReads.get(threadId);
    if(pending)return pending;
    const task=this.families.has(threadId)&&this.families.get(threadId)?.dirty.size
      ?this.refreshDirtyFamilyFromRust(threadId,file)
      :this.loadFamilyFromRust(threadId,file);
    this.familyReads.set(threadId,task);
    try{return await task;}finally{if(this.familyReads.get(threadId)===task)this.familyReads.delete(threadId);}
  }
  private async refreshDirtyFamilyFromRust(threadId:string,file:string){
    for(let attempt=0;attempt<ledgerReadAttempts;attempt++){
      const cached=this.families.get(threadId);
      if(!this.families.has(threadId)||!cached?.dirty.size){
        if(this.families.has(threadId))return cached;
        return this.loadFamilyFromRust(threadId,file);
      }
      if(this.db.isTransaction)throw usageUnavailable('session family transaction changed during read');
      const dirty=[...cached.dirty];
      const payload=await rustRead<unknown>('ledger_family',{file,threadId,includeState:true,includeFamily:false,memberIds:dirty}).catch(()=>undefined);
      if(this.db.isTransaction)throw usageUnavailable('session family transaction changed during read');
      const state=familyMembersFromReply(payload,new Set(dirty));
      if(!state)throw usageUnavailable('session family unavailable');
      if(!this.refresh())throw usageUnavailable('session family transaction changed during read');
      if(this.revision!==state.revision)continue;
      if(!this.families.has(threadId))return this.loadFamilyFromRust(threadId,file);
      const current=this.families.get(threadId);
      if(!current?.dirty.size)return current;
      if(current!==cached||current.dirty.size!==dirty.length||!dirty.every(id=>current.dirty.has(id)))continue;
      if(!this.applyFamilyMemberRows(current,state.members)){
        this.families.delete(threadId);
        return this.loadFamilyFromRust(threadId,file);
      }
      return current;
    }
    throw usageUnavailable('session family unavailable');
  }
  private applyFamilyMemberRows(family:NonNullable<ReturnType<SessionTokenLedger['readFamily']>>,rows:MemberTokenRow[]){
    const subagents={...family.subagents,threads:family.subagents.threads.slice()};
    for(const row of rows){
      const index=family.members.get(row.threadId);
      if(index===undefined||index<0||!subagents.threads[index])return false;
    }
    for(const row of rows){
      const index=family.members.get(row.threadId)!;
      const old=subagents.threads[index];
      const next={...old,...usageCounts(row),updatedAt:row.updatedAt||null};
      subagents.threads[index]=next;
      if(next.agent==='codex')family.codexRows.set(row.threadId,next);
      for(const key of fields){
        family.subKnown[key]+=Number(next[key]!==null)-Number(old[key]!==null);
        subagents[key]=family.subKnown[key]?(subagents[key]??0)-(old[key]??0)+(next[key]??0):null;
      }
    }
    subagents.knownCount=family.subKnown.total;
    family.subagents=subagents;
    family.dirty.clear();
    return true;
  }
  private async loadFamilyFromRust(threadId:string,file:string){
    // A revision-consistent Rust snapshot is required. A concurrent change
    // makes it stale, so re-read a bounded number of times; never fall back to
    // the synchronous recursive query on the production file database.
    for(let attempt=0;attempt<ledgerReadAttempts;attempt++){
      if(this.db.isTransaction)throw usageUnavailable('session family transaction changed during read');
      const payload=await rustRead<unknown>('ledger_family',{file,threadId,includeState:true,includeFamily:true}).catch(()=>undefined);
      if(this.db.isTransaction)throw usageUnavailable('session family transaction changed during read');
      const state=familySnapshotFromReply(payload);
      if(!state)throw usageUnavailable('session family unavailable');
      if(!this.refresh())throw usageUnavailable('session family transaction changed during read');
      if(this.revision!==state.revision)continue;
      const family=this.familyFrom(state.family,threadId);
      this.cacheFamily(threadId,family);
      return family;
    }
    throw usageUnavailable('session family unavailable');
  }
  // Synchronous only for in-memory/custom databases and open transactions.
  private updateTotals(family:NonNullable<ReturnType<SessionTokenLedger['readFamily']>>){
    // Keep older responses immutable while replacing only the changed counters.
    // A missing row (DELETE) makes that child's fields unknown again.
    const rows=this.db.prepare(`SELECT k.value AS threadId,t.input,t.cached,t.output,t.reasoning,t.total,t.updated_at AS updatedAt FROM json_each(?) k
      LEFT JOIN session_usage_tokens t ON t.thread_id=k.value`).all(JSON.stringify([...family.dirty])) as MemberTokenRow[];
    if(!this.applyFamilyMemberRows(family,rows))throw usageUnavailable('session family member missing');
  }
  private withFamily(current:any,saved:UsageRow|undefined,self:Counts,family:ReturnType<SessionTokenLedger['readFamily']>){
    if(!family)return current?{...current,...self}:saved?{...self,updatedAt:saved.updated_at}:null;
    const {subagents,subKnown}=family;
    const totals={...self};
    for(const key of fields){
      const value=subagents[key];
      if(value!==null)totals[key]=(totals[key]??0)+value;
    }
    const partialFields=fields.filter(key=>{
      const known=subKnown[key]+Number(self[key]!==null);
      return known>0&&known<subagents.count+1;
    });
    return {...current,...totals,self,subagents,
      partial:self.total===null||subagents.knownCount<subagents.count,partialFields};
  }
  private readFamily(threadId:string){
    return this.familyFrom(this.readFamilyTokens.all(threadId,threadId) as FamilyRow[],threadId);
  }
  private familyFrom(data:FamilyData|FamilyRow[],threadId:string){
    let rows:FamilyRow[];
    let retired:FamilyRetired|undefined;
    if(Array.isArray(data))rows=data;
    else{rows=data.rows;retired=data.retired;}
    if(!rows.length&&!retired?.count)return;
    // Partial coverage sums what is known instead of blanking the whole column.
    // A single unreported descendant used to turn input/output/cached into null,
    // which blanked the phone's usage card even though most children reported.
    const threads:(Child&Counts&{updatedAt:string|null})[]=[];
    const deleted={...usageCounts(null),count:retired?.count??0,threadId:'deleted:'+threadId,parentThreadId:threadId,
      name:'已删除子代理',agent:'deleted',updatedAt:(retired?.updatedAt??null) as string|null};
    const subSums:FieldNumbers={input:0,cached:0,output:0,reasoning:0,total:0};
    const subKnown:FieldNumbers={input:0,cached:0,output:0,reasoning:0,total:0};
    const codexIds:string[]=[];
    const codexRows=new Map<string,Counts&{updatedAt:string|null}>();
    const members=new Map<string,number>();
    if(retired?.count){
      for(const id of retired.ids)members.set(id,-1);
      for(const key of fields){
        const known=retired.known[key];
        if(!known)continue;
        const value=retired.sums[key];
        deleted[key]=value;
        subSums[key]+=value;
        subKnown[key]+=known;
      }
    }
    for(const row of rows){
      const isRetired=!retired&&!!row.retiredAt;
      members.set(row.threadId,isRetired?-1:threads.length);
      const thread={threadId:row.threadId,parentThreadId:row.parentThreadId,name:row.name,agent:row.agent,...usageCounts(row),updatedAt:row.updatedAt||null};
      if(isRetired){
        deleted.count++;
        if(row.updatedAt&&(!deleted.updatedAt||row.updatedAt>deleted.updatedAt))deleted.updatedAt=row.updatedAt;
      }else{
        threads.push(thread);
        if(row.agent==='codex'){
          codexIds.push(row.threadId);
          codexRows.set(row.threadId,row);
        }
      }
      for(const key of fields){
        const value=thread[key];
        if(value===null)continue;
        if(isRetired)deleted[key]=(deleted[key]??0)+value;
        subSums[key]+=value;
        subKnown[key]++;
      }
    }
    const subCounts={} as Counts;
    for(const key of fields)subCounts[key]=subKnown[key]?subSums[key]:null;
    if(deleted.count)threads.push(deleted);
    const subagents={...subCounts,count:rows.length+(retired?.count??0),knownCount:subKnown.total,threads,...(deleted.count?{deleted}:{})};
    return {subagents,subKnown,codexIds,codexRows,members,dirty:new Set<string>()};
  }
  async syncDelegated(ids:string[]){
    const file=this.file;
    // In-memory/custom databases and same-connection transactions keep the
    // synchronous path so uncommitted rows remain visible.
    if(!file||this.db.isTransaction)return this.syncDelegatedSync(ids);
    const key=JSON.stringify(ids);
    const cacheable=this.agentClock&&this.refresh();
    const known=cacheable?this.synced.get(key):undefined;
    if(known&&!known.dirty.size)return;
    const probe=known?JSON.stringify([...known.dirty]):key;
    const observedAt=new Date().toISOString();
    const observedRevision=this.revision;
    const reply=await rustUsageNotifications({
      file,action:'usageNotifications',
      sync:{ids:probe,updatedAt:observedAt,expectedRevision:cacheable?observedRevision:null},
    }).catch(()=>undefined);
    const sync=reply?.status==='ok'?reply.sync:undefined;
    if(!sync||!Number.isInteger(sync.changed)||sync.changed<0
      ||!(sync.committedRevision===null||Number.isInteger(sync.committedRevision))
      ||typeof sync.parentsComplete!=='boolean'){
      // Lost, busy, failed or malformed Rust replies stay unconfirmed:
      // never replay the write through the synchronous JS path on a file
      // database (it could re-date an older snapshot over a commit whose
      // acknowledgement was lost), and never clear dirty or memoize the
      // probe. The next call retries the Rust sync with the same dirty set.
      throw usageUnavailable('session usage sync unconfirmed');
    }
    if(sync.changed>0){
      if(sync.committedRevision===null||!this.refresh()||this.revision!==sync.committedRevision)return;
    }else if(cacheable&&(!this.refresh()||this.revision!==observedRevision))return;
    // Do not memoize an in-progress handoff missing its parent relation.
    if(cacheable&&sync.parentsComplete){
      const entry=known??{ids:new Set(ids),dirty:new Set<string>()};
      entry.dirty.clear();
      this.synced.set(key,entry);
      if(this.synced.size>16)this.synced.delete(this.synced.keys().next().value!);
    }
    return;
  }
  private async syncDelegatedSync(ids:string[]){
    const key=JSON.stringify(ids);
    const cacheable=this.agentClock&&this.refresh();
    const known=cacheable?this.synced.get(key):undefined;
    if(known&&!known.dirty.size)return;
    const probe=known?JSON.stringify([...known.dirty]):key;
    const rows=this.db.prepare(`SELECT a.id,json_extract(a.payload,'$.tokens') AS tokens,t.*,r.parent_id
      FROM json_each(?) ids JOIN agent_sessions a ON a.id=ids.value
      LEFT JOIN session_usage_tokens t ON t.thread_id=a.id
      LEFT JOIN session_usage_relations r ON r.thread_id=a.id
      WHERE NOT EXISTS(SELECT 1 FROM retired_subagents d WHERE d.thread_id=a.id)`).all(probe) as (UsageRow&{id:string;tokens:string|null;parent_id:string|null})[];
    const observedAt=new Date().toISOString();
    const changes=rows.flatMap(row=>{
      if(!row.tokens)return [];
      const counts=usageCounts(JSON.parse(row.tokens));
      // ZCode's host metadata can predate the native model_usage ledger.
      // A parent refresh must not re-date an older cumulative snapshot.
      if(row.id.startsWith('zcode-')&&row.total!=null&&(counts.total===null||counts.total<row.total))return [];
      return fields.some(key=>counts[key]!==null&&counts[key]!==row[key])?[{id:row.id,counts}]:[];
    });
    if(changes.length){
      if(this.db.isTransaction){
        // The caller owns this transaction: write inside it only, without
        // BEGIN/COMMIT/ROLLBACK (nesting throws, and rolling back here
        // would destroy the caller's transaction). Return without
        // memoizing below — the outer transaction may still roll back.
        for(const {id,counts} of changes)this.record(id,counts,observedAt);
        return;
      }
      const observedRevision=this.revision;
      const committedRevision=await runSqliteWrite('sessionUsage.record',()=>{
        this.db.exec('BEGIN IMMEDIATE');
        try{
          // Only acknowledge our own writes. A host may have changed the
          // payload or the relation while we were waiting for the writer lock.
          const unchanged=cacheable&&this.familyClock.get()!.revision===observedRevision;
          let written=0;
          for(const {id,counts} of changes)if(this.record(id,counts,observedAt))written++;
          this.db.exec('COMMIT');
          return unchanged&&written===changes.length?observedRevision+written:undefined;
        }catch(error){if(this.db.isTransaction)try{this.db.exec('ROLLBACK');}catch{}throw error;}
      },{db:this.db});
      // Apply token deltas to all cached families before clearing this probe.
      // Concurrent changes after commit must still be observed on the next read.
      if(committedRevision===undefined||!this.refresh()||this.revision!==committedRevision)return;
    }
    // Do not memoize an in-progress handoff missing its parent relation,
    // nor anything read inside a caller-owned transaction (uncommitted).
    if(!this.db.isTransaction&&cacheable&&rows.every(row=>row.parent_id!==null)){
      const entry=known??{ids:new Set(ids),dirty:new Set<string>()};
      entry.dirty.clear();
      this.synced.set(key,entry);
      if(this.synced.size>16)this.synced.delete(this.synced.keys().next().value!);
    }
  }
  // Compare a whole probe with one revision check, without yielding between
  // the check and comparison. Contended or changed rows retain write ordering.
  pendingSnapshots(parent:string,ids:string[],rows:(TokenSnapshot|null|undefined)[]|undefined){
    // Use the snapshot already loaded asynchronously into the family cache.
    const known=this.families.get(parent)?.codexRows;
    const pending:number[]=[];
    ids.forEach((id,i)=>{
      const row=known?.get(id),snapshot=rows?.[i];
      if(row&&snapshot&&!this.usageTails.has(id)&&!hasPendingSqliteWrite(this.db,'usage:'+id)){
        const values=this.snapshotCounts(snapshot);
        if(!values||this.unchanged(values,snapshot.updatedAt,row,row.updatedAt))return;
      }
      pending.push(i);
    });
    return pending;
  }
  async recordSnapshotAsync(threadId:string,snapshot:TokenSnapshot){
    const orderKey='usage:'+threadId;
    // Fast path only when no same-key write is queued: a pending write may
    // change the stored row, so the queued attempt must re-check itself.
    // The file-database native path re-checks inside its writer
    // transaction, so it never reads the row on this thread first.
    const nativeBatch=this.file&&!this.db.isTransaction&&typeof snapshot.updatedAt==='string'&&snapshot.updatedAt;
    if(!nativeBatch&&!this.usageTails.has(threadId)&&!hasPendingSqliteWrite(this.db,orderKey)){
      const values=this.snapshotCounts(snapshot);
      if(!values)return;
      const current=this.readTokens.get(threadId) as UsageRow|undefined;
      if(this.unchanged(values,snapshot.updatedAt,current,current?.updated_at))return;
    }
    await this.withUsageOrder(threadId,async()=>{
      // File databases record single snapshots through the same native
      // batch writer (one op, no ancestors needed) so a lost reply goes
      // through reconcile instead of a synchronous replay. Memory/custom
      // databases, open transactions and timestamp-less snapshots keep
      // the synchronous write below.
      if(this.file&&!this.db.isTransaction&&typeof snapshot.updatedAt==='string'&&snapshot.updatedAt){
        await this.applyNotificationBatch([{kind:'snapshot',threadId,snapshot}],false);
        return;
      }
      await runSqliteWrite('sessionUsage.recordSnapshot',()=>this.recordSnapshot(threadId,snapshot),{db:this.db});
    });
  }
  async recordSnapshotsAsync(entries:{threadId:string;snapshot:TokenSnapshot}[]){
    if(!entries.length)return;
    await this.withUsageOrder(entries.map(entry=>entry.threadId),async()=>{
      const fallback=async()=>{
        for(const {threadId,snapshot} of entries)await runSqliteWrite('sessionUsage.recordSnapshot',()=>this.recordSnapshot(threadId,snapshot),{db:this.db});
      };
      // Rust ops records require an explicit timestamp; retain the original
      // now-fallback path for rare snapshots without one.
      if(!this.file||this.db.isTransaction||entries.some(({snapshot})=>typeof snapshot.updatedAt!=='string'||!snapshot.updatedAt)){
        await fallback();
        return;
      }
      const ops:NotificationOp[]=entries.map(({threadId,snapshot})=>({kind:'snapshot',threadId,snapshot}));
      await this.applyNotificationBatch(ops,false);
    });
  }
  private relationOutcome(reply:unknown):RelationWriteOutcome|undefined{
    if(!reply||typeof reply!=='object')return;
    const status=(reply as {status?:unknown}).status;
    if(status==='ok')return 'ok';
    if(status==='busy')return 'busy';
    if(status==='failed')return 'failed';
  }
  async relateManyAsync(children:Child[]):Promise<RelationWriteOutcome>{
    const file=this.file;
    // In-memory/custom databases and same-connection transactions keep the
    // synchronous batch: an independent connection could neither open them
    // nor see their uncommitted rows.
    if(!file||this.db.isTransaction){await runSqliteWrite('sessionUsage.relateMany',()=>this.relateMany(children),{db:this.db});return 'ok';}
    if(!children.length)return 'ok';
    // The Rust writer compares first and only takes the writer lock when a
    // row actually changes. Never replay the whole batch synchronously on the
    // production file database: confirmed busy/failure stays retryable, while
    // a lost acknowledgement is returned as unconfirmed without replaying or
    // advancing the caller's success cache.
    const rows=children.map(c=>[c.threadId,c.parentThreadId,c.name||'子代理',c.agent]);
    const reply=await rustUsageRelations({file,action:'usageRelations',rows}).catch(()=>undefined);
    return this.relationOutcome(reply)??'unconfirmed';
  }
  // Notification replay path: use the same compare-first Rust writer on file
  // databases instead of falling back to a synchronous JS relation write.
  async relateAsync(threadId:string,parentId:string,name?:string,agent?:string):Promise<RelationWriteOutcome>{
    const file=this.file;
    if(!file||this.db.isTransaction){await runSqliteWrite('sessionUsage.relate(notification)',()=>this.relate(threadId,parentId,name,agent),{db:this.db});return 'ok';}
    if(!threadId||!parentId||threadId===parentId)return 'ok';
    const row=[threadId,parentId,name||'子代理',agent??'codex'];
    const reply=await rustUsageRelations({file,action:'usageRelations',rows:[row]}).catch(()=>undefined);
    return this.relationOutcome(reply)??'unconfirmed';
  }
  async combineAsync(threadId:string,current:any){
    return this.withUsageOrder(threadId,async()=>{
      // In-memory/custom databases and same-connection transactions keep the
      // original synchronous combine: an independent connection could neither
      // open them nor see their uncommitted rows.
      if(!this.file||this.db.isTransaction)return runSqliteWrite('sessionUsage.combine',()=>this.combine(threadId,current),{db:this.db});
      if(!this.refresh())return runSqliteWrite('sessionUsage.combine',()=>this.combine(threadId,current),{db:this.db});
      const file=this.file;
      // Resolve any dirty cached family through the incremental member rows
      // protocol; never run updateTotals' synchronous join on the file DB.
      if(this.families.has(threadId)&&this.families.get(threadId)?.dirty.size){
        await this.readFamilyAsync(threadId,file);
      }
      const values=current?usageCounts(current):undefined;
      const wantsRecord=!!current&&fields.some(key=>values![key]!==null);
      const savedKnown=this.selfTokens.has(threadId);
      const savedCached=this.selfTokens.get(threadId);
      const recordSkipped=!wantsRecord||(savedKnown&&this.unchanged(values!,current.updatedAt,savedCached,savedCached?.updated_at));
      const familyKnown=this.families.has(threadId);
      const cachedFamily=this.families.get(threadId);
      const familyReady=familyKnown&&!cachedFamily?.dirty.size;
      // A clean cache hit must not cross the writer/read workers at all.
      if(recordSkipped&&savedKnown&&familyReady){
        const saved=savedCached;
        return this.withFamily(current,saved,usageCounts(saved??current),cachedFamily);
      }
      const includeFamily=!familyReady;
      const needWrite=wantsRecord&&!recordSkipped;
      const writeUpdatedAt=typeof current?.updatedAt==='string'?current.updatedAt:null;
      let candidate:CombineState|undefined;
      if(needWrite){
        // Write at most once. An uncertain reply or a concurrent revision change
        // is resolved by the read-only consistent snapshot below, never by
        // replaying the write or using the synchronous recursive query.
        const raw=await rustUsageNotifications({
          file,action:'usageNotifications',
          combine:{
            threadId,
            counts:[values!.input,values!.cached,values!.output,values!.reasoning,values!.total],
            updatedAt:writeUpdatedAt,
            fallbackUpdatedAt:new Date().toISOString(),
            includeFamily,
          },
        }).catch(()=>undefined);
        candidate=combineStateFromReply(raw,includeFamily);
      }
      let state=candidate;
      for(let attempt=0;attempt<ledgerReadAttempts;attempt++){
        if(this.db.isTransaction)throw usageUnavailable('session usage transaction changed during combine');
        if(!state){
          const wantFamily=!(this.families.has(threadId)&&!this.families.get(threadId)?.dirty.size);
          const raw=await rustRead<unknown>('ledger_family',{file,threadId,includeState:true,includeFamily:wantFamily}).catch(()=>undefined);
          if(this.db.isTransaction)throw usageUnavailable('session usage transaction changed during combine');
          state=validCombineState(raw,wantFamily);
          // A transport failure is not a version conflict: fail fast instead of
          // retrying every path immediately. Only a stale revision retries.
          if(!state)throw usageUnavailable();
        }
        if(!this.refresh())throw usageUnavailable('session usage transaction changed during combine');
        if(this.revision!==state.revision){state=undefined;continue;}
        const saved=state.saved?usageRowFromSaved(state.saved):undefined;
        // A successful receipt can still race a newer writer. Only accept the
        // snapshot when the persisted row already satisfies this write (or is
        // newer, or retired); otherwise the write did not land.
        if(needWrite&&!this.writeSatisfied(threadId,values!,writeUpdatedAt??undefined,saved))
          throw usageUnavailable('会话用量写入未确认');
        let family:ReturnType<SessionTokenLedger['readFamily']>;
        if(state.family!==null&&state.family!==undefined){
          family=this.familyFrom(state.family,threadId);
          this.cacheFamily(threadId,family);
        }else{
          const cached=this.families.get(threadId);
          if(!this.families.has(threadId)||cached?.dirty.size){state=undefined;continue;}
          family=cached;
        }
        this.cacheSelf(threadId,saved);
        return this.withFamily(current,saved,usageCounts(saved??current),family);
      }
      throw usageUnavailable();
    });
  }
}

type NativeChild=Child&{file?:string|null};
type UsageRelationDiscovery={stamp:string;children?:NativeChild[]};

export class CodexSubagentUsage{
  private paths=new Map<string,string>();
  private discoveryAt=0;
  private applied?:{stamp:string;revision:number};
  private reads=new Map<string,Promise<void>>();
  constructor(private ledger:SessionTokenLedger){}
  private discovery?:Promise<void>;
  private discoveryRetryAt=0;
  private async discoverAsync(force:boolean){
    if(this.discovery)return this.discovery;
    if(Date.now()<this.discoveryRetryAt)return;
    if(!force&&Date.now()-this.discoveryAt<5000)return;
    const revision=this.ledger.relationRevision();
    const known=!force&&this.applied&&this.applied.revision===revision?this.applied.stamp:undefined;
    const file=path.join(codexHome(),'state_5.sqlite');
    this.discovery=rustRead<UsageRelationDiscovery>('desktop_usage_relations',{file,known}).catch(()=>undefined).then(async result=>{
      if(!result)return;
      try{
        if(result.children){
          const outcome=await this.ledger.relateManyAsync(result.children);
          if(outcome==='ok'){
            for(const child of result.children)if(child.file)this.paths.set(child.threadId,child.file);
            // Use the pre-read revision: a concurrent tree edit must invalidate
            // the stamp even if it happened while the worker was reading.
            this.applied=revision===undefined?undefined:{stamp:result.stamp,revision};
            this.discoveryRetryAt=0;
          }else{
            // Keep the stamp unapplied for a later discovery, but throttle both
            // forced and periodic retries instead of hammering the writer.
            this.discoveryRetryAt=Date.now()+(outcome==='busy'?1000:5000);
          }
        }
        this.discoveryAt=Date.now();
      }catch(error){
        if(!isSqliteBusyError(error))throw error;
        this.discoveryAt=Date.now();
      }
    }).finally(()=>{this.discovery=undefined;});
    return this.discovery;
  }
  async capture(threadId:string,force=false,rootSnapshot?:Promise<TokenSnapshot|null>){
    const pending=this.reads.get(threadId);if(pending)return pending;
    const reading=(async()=>{
      await this.discoverAsync(force);
      const descendants=await this.ledger.codexDescendantsAsync(threadId);
      const ids=rootSnapshot?descendants:[threadId,...descendants];
      // Match the native usage_files limit so siblings share one path probe.
      for(let offset=0;offset<ids.length;offset+=64){
        const batch=ids.slice(offset,offset+64);
        const files=batch.map(id=>this.paths.get(id));
        const rows=await metadataWorkerCall<(TokenSnapshot|null|undefined)[]>('readCodexUsageBatch',[batch,files]).catch(()=>undefined);
        // A missing batch is a transport/worker failure, not a per-path miss:
        // skip it instead of re-reading every thread in the batch. A valid
        // array with undefined entries still falls back per missing index so
        // archived rollouts remain discoverable.
        if(!Array.isArray(rows))continue;
        // Refresh the cached family through the same async load before the
        // synchronous comparison reads that cache, so a tree change cannot
        // silently fall back to a full synchronous recursive reload here.
        await this.ledger.codexDescendantsAsync(threadId);
        const pending=this.ledger.pendingSnapshots(threadId,batch,rows);
        const entries:{threadId:string;snapshot:TokenSnapshot}[]=[];
        for(let index=0;index<pending.length;index+=4){
          const resolved=await Promise.all(pending.slice(index,index+4).map(async i=>{
            const id=batch[i],file=files[i];
            let snapshot=rows?.[i];
            if(snapshot===undefined&&file)snapshot=await readTokenSnapshot(file).catch(()=>null);
            if(!snapshot)snapshot=await readCodexThreadUsage(id).catch(()=>null);
            return snapshot?{threadId:id,snapshot}:undefined;
          }));
          for(const entry of resolved)if(entry)entries.push(entry);
        }
        if(entries.length)await this.ledger.recordSnapshotsAsync(entries);
      }
      const root=await rootSnapshot;
      if(root)await this.ledger.recordSnapshotAsync(threadId,root);
    })().finally(()=>this.reads.delete(threadId));
    this.reads.set(threadId,reading);return reading;
  }
}
