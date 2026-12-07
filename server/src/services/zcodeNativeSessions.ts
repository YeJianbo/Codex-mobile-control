import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {isMainThread} from 'node:worker_threads';
import {historyWorkerCall,metadataWorkerCall} from './historyWorkers.js';
import {zcodeHome} from './zcodeAccount.js';
import {appHome} from './paths.js';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';
import {isZcodeRecoveryInput} from './zcodeRecovery.js';
import {zcodeToolText} from './zcodeStream.js';
import {zcodeWorkflowProgressEvent} from './zcodeWorkflowProgress.js';
import {planEntriesText} from './agentProtocol.js';
import {stripSessionInstructionPrefix} from './agentInstructions.js';
import type {CodexGoal} from './codexGoals.js';

export function zcodeGoal(target:any):CodexGoal|undefined{
  if(!target||typeof target.objective!=='string'||target.status==='complete')return;
  return {objective:target.objective,status:target.status,goalId:target.targetId??target.target_id,tokensUsed:target.tokensUsed??target.tokens_used??0,
    tokenBudget:target.tokenBudget??target.token_budget??null,timeUsedSeconds:target.timeUsedSeconds??target.time_used_seconds??0,
    createdAtMs:target.createdAt??target.time_created,updatedAtMs:target.updatedAt??target.time_updated};
}

type NativeRow=Record<string,any>;
export type ZcodeNativeSession={sessionId:string;revision:string;thread:ThreadRecord;model?:string;effort?:string;completedAt:number;tokens?:Record<string,number|null>};
type NativeMetadataSnapshot={revision:string;sessions?:ZcodeNativeSession[]};
/** A page read from the native transcript. Without it the whole session (51MB
 * of parts on a long research thread) is decoded for a ten-turn hydration. */
export type ZcodeReadWindow={turns?:number;count?:number};
const nativeFile=()=>path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite');

export function readZcodeMobileQueueInputs(sessionId:string,requestIds:string[]):Map<string,string>{
  const result=new Map<string,string>();
  if(!requestIds.length)return result;
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(nativeFile(),{readOnly:true});
    const rows=db.prepare(`SELECT id,status FROM session_input
      WHERE session_id=? AND delivery='queue'
        AND id IN (SELECT 'queue_' || value FROM json_each(?))
        AND json_extract(payload,'$.intent.inputOrigin')='mobile'
        AND json_extract(payload,'$.intent.clientId')='codex-mobile-control'
        AND json_extract(payload,'$.intent.sourceCommandId')=substr(id,7)`).all(sessionId,JSON.stringify(requestIds)) as {id:string;status:string}[];
    for(const {id,status} of rows)result.set(id.slice(6),status);
  }catch{/* Older or offline native stores may not have this ledger. */}
  finally{db?.close();}
  return result;
}
const runningWindowMs=120000;
const json=(value:string)=>JSON.parse(value);
const visible=(value:any)=>value.semantics?.uiVisibility!=='hidden'&&value.visibility!=='model-only'&&value.metadata?.visibility!=='model-only'&&!value.synthetic;
const modelKey=(value:any)=>value?.providerId&&value?.modelId?`zcode::${encodeURIComponent(value.providerId)}/${encodeURIComponent(value.modelId)}`:undefined;
const iso=(value:number)=>new Date(value).toISOString();
/** Workflow child session ids are `sess_dwf-<runId>-actor_<actor>_<node>`; extract the runId. */
const nativeWorkflowRunId=(sessionId:string)=>{
  if(!sessionId.startsWith('sess_dwf-'))return undefined;
  const runId=sessionId.slice('sess_dwf-'.length).split('-actor_')[0];
  return runId.startsWith('dwfrun-')?runId:undefined;
};
const discardedAttempt=(message:any)=>typeof message.finish==='string'&&message.finish.endsWith('_discarded');
// A failed turn is written with finish=null but time.completed set and an error
// object attached. Requiring finish dropped those rows entirely, so the chat
// never received a turn.completed and showed nothing at all.
const terminalMessage=(message:any)=>message.time?.completed&&(message.error||message.finish&&message.finish!=='tool-calls')&&!discardedAttempt(message);
// ZCode nests the readable cause at error.data.message (AiSdkModelAdapterError);
// older rows carry error.message or a bare string.
const messageErrorText=(message:any)=>{
  const error=message?.error;
  if(!error)return '';
  const text=typeof error==='string'?error:error.message||error.data?.message||error.data?.error?.message||'';
  return typeof text==='string'?text.trim():'';
};

// ZCode stores prompt images as data-URL artifacts (and desktop drops keep the
// original file path). The phone can only render images that live in its upload
// store, so copy each native image there once and publish it like a phone upload.
// Without this the parts were dropped and desktop images never reached the chat.
const nativeImageId=(seed:string,ext:string)=>{
  const hex=createHash('sha256').update(seed).digest('hex').slice(0,32);
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}.${ext}`;
};
function nativeImageBytes(value:any,sessionId:string):Buffer|undefined{
  const sourcePath=typeof value.source?.path==='string'?value.source.path:typeof value.metadata?.originalUrl==='string'?value.metadata.originalUrl:undefined;
  if(sourcePath){
    try{return fs.readFileSync(sourcePath);}catch{}
  }
  const uri=typeof value.url==='string'?value.url:'';
  const artifactName=uri.startsWith('zcode-artifact://')?uri.slice(uri.lastIndexOf('/')+1):undefined;
  if(artifactName){
    try{
      const dir=path.join(zcodeHome(),'cli','artifacts',sessionId);
      const file=fs.readdirSync(dir).find(name=>name.endsWith(artifactName+'.txt'));
      if(file){
        const raw=fs.readFileSync(path.join(dir,file),'utf8');
        const match=/^data:[^;,]+;base64,([\s\S]*)$/.exec(raw.trim());
        if(match)return Buffer.from(match[1],'base64');
      }
    }catch{}
    return undefined;
  }
  if(uri.startsWith('file:'))try{return fs.readFileSync(decodeURIComponent(new URL(uri).pathname).replace(/^\/([A-Za-z]:)/,'$1'));}catch{}
  return undefined;
}
function nativeImageAttachment(value:any,sessionId:string):{id:string;name:string}|undefined{
  if(value?.type!=='file'||typeof value.mime!=='string')return undefined;
  const format=/^image\/(png|jpe?g|gif|webp)$/i.exec(value.mime)?.[1]?.toLowerCase();
  if(!format)return undefined;
  const ext=format==='jpeg'?'jpg':format;
  const id=nativeImageId(String(value.url||value.source?.path||value.metadata?.originalUrl||''),ext);
  const target=path.join(appHome(),'uploads',id);
  try{
    if(!fs.existsSync(target)){
      const bytes=nativeImageBytes(value,sessionId);
      if(!bytes?.length)return undefined;
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,bytes);
    }
    return {id,name:String(value.filename||value.name||'图片').slice(0,120)};
  }catch{return undefined;}
}

/** History extras: the session's todo rows and its dynamic workflow runs. */
export type ZcodeNativeHistoryExtras={
  todos?:NativeRow[];
  workflow?:{runId:string;name?:string;status?:string;events:{id:number|string;sequence:number;type:string;payloadJson:string;timeCreated:number}[]}[];
};

/** Convert a native snapshot; IDs stay stable while ZCode updates a streaming part. */
export function zcodeEvents(threadId:string,session:NativeRow,messages:NativeRow[],parts:NativeRow[],extras:ZcodeNativeHistoryExtras={}):GatewayEvent[]{
  const result:GatewayEvent[]=[],byMessage=new Map<string,NativeRow[]>();
  for(const part of parts){const group=byMessage.get(part.message_id)||[];group.push(part);byMessage.set(part.message_id,group);}
  const turns=new Set<string>();let currentTurn='',lastAt=session.time_created,lastPlanText='';
  // Text part ids of the turn's last text-bearing step (the answer); every
  // earlier step's text replays as commentary. See the phase pass below.
  const answerParts=new Map<string,Set<string>>();
  let answerStep='';
  const turnAliases=new Map<string,string>();
  let pendingEnd:{key:string;at:number;status:string;text?:string}|undefined;
  // The runtime can silently reroute a turn to another provider/model (account
  // fallback, provider hiccups) without writing a model_change timeline part.
  // Track the executed model across assistant messages so the phone still sees
  // a switch divider instead of the reply quietly changing models.
  let lastRunModel:{providerId:string;modelId:string}|undefined;
  const trackModelChange=(selection:any)=>{
    const providerId=selection?.providerId??selection?.providerID,modelId=selection?.modelId??selection?.modelID;
    if(providerId&&modelId)lastRunModel={providerId,modelId};
  };
  const event=(type:string,key:string,at:number,extra:Record<string,unknown>={})=>{
    result.push({type,threadId,turnId:currentTurn,eventId:`zcode-history:${session.id}:${key}`,createdAt:iso(at),...extra} as GatewayEvent);
  };
  const emitPlan=(todos:unknown,key:string,at:number)=>{
    const text=planEntriesText(todos);
    if(!text||text===lastPlanText)return;
    lastPlanText=text;
    event('plan.updated',key,at,{title:'任务计划',text});
  };
  const flushEnd=()=>{if(pendingEnd)event('turn.completed',pendingEnd.key,pendingEnd.at,{status:pendingEnd.status,...(pendingEnd.text?{text:pendingEnd.text}:{})});pendingEnd=undefined;};
  for(const row of messages){
    const message=json(row.data);
    if(message.semantics?.kind==='compact_summary'){
      event('context.compaction',row.id+':compact',row.time_updated,{status:'ok'});continue;
    }
    const content:Array<NativeRow&{value:any}>=(byMessage.get(row.id)||[]).map(part=>({...part,value:json(part.data)}));
    // Native-generated separator rows (model switches, goal verification,
    // compaction attempts). Map their real fields instead of dropping them;
    // they never mark a turn boundary.
    if(message.semantics?.kind==='timeline_event'){
      for(const part of content){
        const value=part.value,at=part.time_created;
        if(value.type!=='timeline')continue;
        const model=(selection:any)=>{const label=typeof selection?.label==='string'&&selection.label?selection.label:typeof selection?.modelId==='string'?selection.modelId:'';return label.slice(label.lastIndexOf('/')+1);};
        if(value.timelineType==='model_change'){
          const from=model(value.fromModelSelection||value.fromModel),to=model(value.toModelSelection||value.toModel);
          // A model switch is a separator, not part of the reply. Emitting it as
          // message.delta merged it into the assistant's prose and produced one
          // long run-on line; the dedicated event renders as its own divider.
          // Full catalog refs let the phone chip follow a desktop-side switch.
          if(from||to)event('model.changed',part.id+':model',at,{itemId:part.id+':model',fromModel:from,toModel:to,
            ...(modelKey(value.fromModelSelection)?{fromModelRef:modelKey(value.fromModelSelection)}:{}),
            ...(modelKey(value.toModelSelection)?{toModelRef:modelKey(value.toModelSelection)}:{}),
            ...(value.toModelSelection?.options?.reasoningLevel?{toEffort:value.toModelSelection.options.reasoningLevel}:{}),
            text:`模型切换：${from||'未知'} → ${to||'未知'}`});
          trackModelChange(value.toModelSelection||value.toModel||value.fallback);
        }else if(value.timelineType==='goal_verification'){
          const passed=value.verification?.passed;
          event('tool.started',part.id+':goal',at,{itemId:part.id+':goal',title:passed===false?'目标校验未通过':'目标校验',
            detail:typeof value.verification?.reason==='string'?value.verification.reason.slice(0,2000):''});
          event('tool.completed',part.id+':goal:end',part.time_updated,{itemId:part.id+':goal',status:passed===false?'error':'ok'});
        }else if(value.timelineType==='context_compaction'){
          event('context.compaction',part.id+':compact',at,{status:value.status==='completed'?'ok':'cancelled',
            title:value.status==='completed'?'上下文已压缩':value.status==='interrupted'?'上下文压缩中断':'正在压缩上下文'});
        }
      }
      lastAt=Math.max(lastAt,row.time_updated);
      continue;
    }
    if(!visible(message))continue;
    const at=message.time?.created||row.time_created;
    const nativeTurn=message.anchor?.turnId||(message.role==='user'?row.id:currentTurn)||row.id;
    if(isZcodeRecoveryInput(message)&&currentTurn){turnAliases.set(nativeTurn,currentTurn);pendingEnd=undefined;continue;}
    const nextTurn=turnAliases.get(nativeTurn)||nativeTurn;
    if(nextTurn!==currentTurn){flushEnd();currentTurn=nextTurn;}
    if(message.role==='user'){
      const text=stripSessionInstructionPrefix(content.filter(part=>part.value.type==='text'&&!part.value.synthetic&&!part.value.ignored).map(part=>part.value.text||'').join('\n'));
      const images=new Map<string,{id:string;name:string}>(),attachments:{name:string;path:string}[]=[];
      for(const part of content){
        if(part.value.type!=='file')continue;
        const image=nativeImageAttachment(part.value,session.id);
        if(image){images.set(image.id,image);continue;}
        if(!part.value.url?.startsWith('file:'))continue;
        attachments.push({name:part.value.filename||'附件',path:decodeURIComponent(new URL(part.value.url).pathname).replace(/^\/([A-Za-z]:)/,'$1')});
      }
      if(!text&&!attachments.length&&!images.size)continue;
      if(!turns.has(currentTurn)){turns.add(currentTurn);event('turn.started',currentTurn+':start',at);}
      const imageList=[...images.values()];
      // A mid-turn injection is part of the running reply, not a new prompt:
      // ZCode anchors it to the current turn and marks the metadata with the
      // steer delivery. The steer flag keeps the phone from splitting the
      // reply group at it, and the source command id folds the replayed row
      // into the live steer receipt instead of duplicating the bubble.
      const meta=message.metadata||{};
      const sourceCommandId=typeof meta?.inputIntent?.sourceCommandId==='string'?meta.inputIntent.sourceCommandId:undefined;
      const steered=meta?.turnSteerDelivery==='guide'||meta?.inputPresentation==='user_steer';
      event('user.message',row.id,at,{itemId:row.id,text,...(attachments.length?{attachments}:{}),...(imageList.length?{images:imageList}:{}),
        ...(sourceCommandId?{requestId:sourceCommandId}:{}),...(steered?{steer:true}:{})});
    }else if(message.role==='assistant'){
      if(discardedAttempt(message))continue;
      pendingEnd=undefined;
      // A reroute without a model_change part still changed what produced this
      // reply. Emit the divider before the reply's own parts so the phone sees
      // the switch above the text it explains.
      if(message.providerId&&message.modelId){
        if(lastRunModel&&(lastRunModel.providerId!==message.providerId||lastRunModel.modelId!==message.modelId))
          event('model.changed',row.id+':model-run',at,{itemId:row.id+':model-run',fromModel:lastRunModel.modelId,toModel:message.modelId,
            ...(modelKey(lastRunModel)?{fromModelRef:modelKey(lastRunModel)}:{}),
            ...(modelKey(message)?{toModelRef:modelKey(message)}:{}),
            text:`模型切换：${lastRunModel.modelId} → ${message.modelId}`});
        lastRunModel={providerId:message.providerId,modelId:message.modelId};
      }
      for(const part of content){
        const value=part.value,itemId=value.type==='tool'?(value.callID||value.toolCallId||part.id):part.id,partAt=part.time_created;
        if(value.type==='text'&&value.text){
          if(answerStep!==row.id){answerStep=row.id;answerParts.set(currentTurn,new Set());}
          answerParts.get(currentTurn)!.add(part.id);
          event('message.delta',part.id,partAt,{itemId,text:value.text,textComplete:true});
        }
        if(value.type==='reasoning'&&value.text)event('reasoning.summary',part.id,partAt,{itemId,text:value.text});
        if(value.type==='tool'){
          const state=value.state||{},detail=typeof state.input==='string'?state.input:JSON.stringify(state.input??{});
          // TodoWrite snapshots replay as the same plan.updated card the live
          // TodoWrite stream produces (agentProtocol planEntriesText format).
          if(value.tool==='TodoWrite')emitPlan(state.input?.todos,part.id+':plan',partAt);
          event('tool.started',part.id+':start',partAt,{itemId,title:state.title||value.tool||'执行工具',toolName:value.tool,detail});
          if(state.output||state.error)event('tool.output',part.id+':output',part.time_updated,{itemId,text:zcodeToolText(state.output||state.error)});
          if(state.status==='completed'||state.status==='error')event('tool.completed',part.id+':end',state.time?.end||part.time_updated,{itemId,status:state.status==='error'?'error':'ok'});
        }
      }
      if(terminalMessage(message)){
        // Same contract as the DSH projection: a failed turn carries its readable
        // reason on the turn.completed event, or the chat shows nothing at all.
        const reason=messageErrorText(message);
        pendingEnd={key:row.id+':end',at:message.time.completed,status:message.error?'error':'completed',
          ...(message.error&&reason?{text:String(reason).slice(0,2000)}:{})};
      }
    }
    lastAt=Math.max(lastAt,row.time_updated);
  }
  flushEnd();
  // The todo table holds the session's latest plan state (TodoWrite writes
  // here); emit it when it differs from the last replayed snapshot.
  const todoRows=(extras.todos||[]).filter(row=>row&&typeof row.content==='string');
  if(todoRows.length)emitPlan(todoRows,session.id+':todo',todoRows.reduce((max,row)=>Math.max(max,row.time_updated||0),0)||lastAt);
  // Dynamic workflow runs launched from this conversation replay their
  // dwf_event rows with the same workflow.progress shape as the live stream.
  // The enclosing turn id keeps the replay/merge contract of every other
  // native event: owned sessions drop the replay copy instead of the saved
  // live one, so workflow progress never appears twice.
  for(const run of extras.workflow||[]){
    for(const row of run.events){
      let payload:any;try{payload=JSON.parse(row.payloadJson);}catch{continue;}
      if(!payload||typeof payload!=='object')continue;
      const kind=typeof payload.type==='string'?payload.type:row.type;
      result.push(zcodeWorkflowProgressEvent(threadId,{runId:run.runId,runLabel:run.name,kind,payload,seq:row.sequence,timestamp:row.timeCreated,turnId:currentTurn,eventId:`zcode-history:${session.id}:dwf:${row.id}`}));
    }
  }
  if((extras.workflow||[]).some(run=>run.events.length)){
    // Interleave workflow events with the transcript by their native time;
    // Array.sort is stable, so equal timestamps keep their original order.
    const order=(row:GatewayEvent)=>{const at=Date.parse(row.createdAt||'');return Number.isFinite(at)?at:0;};
    result.sort((a,b)=>order(a)-order(b));
  }
  const last=result.at(-1);
  if(currentTurn&&['completed','interrupted','error'].includes(session.status)&&last?.type!=='turn.completed'){
    // The session-level fallback also needs the cause: without it an error that
    // only exists on the session row (or a row the loop skipped) still arrived
    // as a bare status with nothing to show.
    const failure=session.status==='error'?[...messages].reverse().map(message=>messageErrorText(json(message.data))).find(Boolean):'';
    event('turn.completed',currentTurn+':end',Math.max(lastAt,session.time_updated),{status:session.status,...(failure?{text:String(failure).slice(0,2000)}:{})});
  }
  // A ZCode turn is a chain of assistant messages, one per model step: every
  // step's text is commentary until the turn's last text-bearing step, which is
  // the answer. Without a phase the phone classified all of them as final
  // answers, so a long turn's running commentary filled the transcript while
  // the desktop collapsed the same steps into its "已工作" block. Codex marks
  // commentary explicitly; derive it per step — the previous per-delta rule
  // demoted every text block of a multi-part answer except the very last one,
  // and promoted a mid-report when the turn ended on a tool-only step.
  result.forEach(event=>{
    if(event.type!=='message.delta'||!event.turnId||!event.itemId)return;
    if(!answerParts.get(event.turnId)?.has(event.itemId))event.phase='commentary';
  });
  return result;
}

export class ZcodeNativeSessions {
  private db?:DatabaseSync;
  private modelSelections?:{stamp:number;bySession:Map<string,{at:number;sel:any}>};
  private file='';
  private version=-1;
  private rows:NativeRow[]=[];
  private cacheFile='';
  private sourceCreatedAt=0;
  private aliases:()=>Map<string,string>=()=>new Map();
  private aliasedThreads=new Set<string>();
  private decoded?:{rows:NativeRow[];revision:string;sessions:ZcodeNativeSession[];expiresAt:number};
  private received?:{revision:string;aliases:Map<string,string>;raw:ZcodeNativeSession[];mapped:ZcodeNativeSession[]};
  setAliases(aliases:()=>Map<string,string>){
    this.aliases=()=>{const current=aliases();this.aliasedThreads=new Set(current.values());return current;};
    this.aliases();
  }
  // Membership follows the list snapshot; rebuilding the registry per stored
  // thread turns a filtered sidebar read into quadratic database work.
  isAliasedThread(id:string){return this.aliasedThreads.has(id);}
  close(){this.db?.close();this.db=undefined;this.version=-1;this.rows=[];this.decoded=undefined;this.received=undefined;}
  private database(){
    const file=nativeFile();
    if(this.file!==file){this.close();this.file=file;}
    if(!this.db&&fs.existsSync(file)){
      this.db=new DatabaseSync(file,{readOnly:true});this.db.exec('PRAGMA busy_timeout=100');
      this.sourceCreatedAt=fs.statSync(file).birthtimeMs;
      this.cacheFile=path.join(appHome(),'native-metadata','zcode-'+createHash('sha256').update(file).digest('hex').slice(0,16)+'.json');
      // Session revisions remain authoritative. Retain their decoded metadata
      // across worker/gateway restarts so cold startup only reads changed rows.
      try{
        const saved=JSON.parse(fs.readFileSync(this.cacheFile,'utf8'));
        if(saved.version===2&&saved.file===file&&saved.createdAt===this.sourceCreatedAt&&Array.isArray(saved.rows)&&saved.rows.every((row:any)=>
          row&&typeof row.id==='string'&&typeof row.time_created==='number'&&typeof row.time_updated==='number'&&typeof row.last_message==='string'&&typeof row.user_message==='string'))this.rows=saved.rows;
      }catch{/* Missing or incomplete derived metadata is rebuilt from native rows. */}
    }
    return this.db;
  }
  indexRows():NativeRow[]{
    const db=this.database();if(!db)return this.rows;
    const version=(db.prepare('PRAGMA data_version').get() as any).data_version;
    if(version!==this.version){
      const previous=new Map(this.rows.map(row=>[row.id,row]));
      // Native message/part writes also touch session.time_updated. A
      // database-wide data_version change can instead be an
      // account/setting write; it must not decode every conversation again.
      db.exec('BEGIN');
      try{
      const targetColumns=new Set((db.prepare('PRAGMA table_info(session_target)').all() as any[]).map(row=>row.name));
      const goalFields=['target_id','objective','token_budget','tokens_used','time_used_seconds','time_created','time_updated'].filter(key=>targetColumns.has(key)).map(key=>`,t.${key} goal_${key}`).join('');
      const summaries=db.prepare(`SELECT s.id,s.parent_id,s.directory,s.title,s.task_type,s.time_created,s.time_updated,s.last_outcome,
        t.status target_status,t.active_run_last_seen_at ${goalFields} FROM session s LEFT JOIN session_target t ON t.session_id=s.id
        WHERE ((s.parent_id IS NULL AND s.task_type IN ('interactive','fork')) OR (s.parent_id IS NOT NULL AND s.task_type IN ('subagent_child','workflow_child'))) AND s.time_deleted IS NULL AND s.time_archived IS NULL`).all() as NativeRow[];
      const changedIds=summaries.filter(row=>{
        const old=previous.get(row.id);
        return !old||Object.keys(row).some(key=>row[key]!==old[key]);
      }).map(row=>row.id);
      if(!changedIds.length&&summaries.length===previous.size){this.version=version;return this.rows;}
      // Transfer only sidebar metadata. Session summaries and full message bodies
      // can contain megabytes of tool/diagnostic data unrelated to the list.
      const refreshed=changedIds.length?db.prepare(`WITH selected AS MATERIALIZED (
        SELECT s.id,s.parent_id,s.directory,s.title,s.task_type,s.time_created,s.time_updated,s.last_outcome,
          t.status target_status,t.active_run_last_seen_at,
          (SELECT id FROM message WHERE session_id=s.id AND coalesce(json_extract(data,'$.synthetic'),0)=0 AND coalesce(json_extract(data,'$.semantics.uiVisibility'),'visible')<>'hidden' ORDER BY sequence DESC,time_created DESC,id DESC LIMIT 1) last_id,
          (SELECT id FROM message WHERE session_id=s.id AND json_extract(data,'$.role')='user' AND coalesce(json_extract(data,'$.synthetic'),0)=0 AND coalesce(json_extract(data,'$.semantics.uiVisibility'),'visible')<>'hidden' ORDER BY sequence DESC,time_created DESC,id DESC LIMIT 1) user_id,
          (SELECT MAX(time_created) FROM message WHERE session_id=s.id AND (json_extract(data,'$.semantics.source')='interrupt_marker' OR json_extract(data,'$.error') IS NOT NULL)) settle_at
        FROM session s LEFT JOIN session_target t ON t.session_id=s.id
        WHERE s.id IN (SELECT value FROM json_each(?))
      ) SELECT s.*,MAX(l.time_updated,u.time_updated) message_updated,
        (SELECT MAX(time_updated) FROM part WHERE message_id=s.last_id) part_updated,
        json_object('role',json_extract(l.data,'$.role'),'time',json_extract(l.data,'$.time'),'finish',json_extract(l.data,'$.finish'),
          'error',json_extract(l.data,'$.error') IS NOT NULL,'providerId',json_extract(l.data,'$.providerId'),'modelId',json_extract(l.data,'$.modelId'),
          'modelSelection',json_extract(l.data,'$.modelSelection')) last_message,
        json_object('modelSelection',json_extract(u.data,'$.modelSelection'),'agent',json_extract(u.data,'$.agent'),'at',u.time_updated) user_message
      FROM selected s JOIN message l ON l.id=s.last_id JOIN message u ON u.id=s.user_id ORDER BY s.time_updated DESC`).all(JSON.stringify(changedIds)) as NativeRow[]:[];
      // The session's real model comes from runtime/model_selection entries:
      // one row per session, updated in place on every switch or reaffirmed
      // turn. A correlated subquery over timeline parts here cost seconds per
      // scan on large conversations (json_extract over every part with no
      // index) and stalled statistics, thread lists and the queue drain.
      const hasEntryTable=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_entry'").get();
      const entryStamp=hasEntryTable?db.prepare("SELECT coalesce(MAX(time_updated),0) at FROM session_entry WHERE type='runtime/model_selection'").get() as {at:number}:{at:0};
      if(!this.modelSelections||this.modelSelections.stamp!==entryStamp.at){
        const entries=hasEntryTable?db.prepare("SELECT session_id,time_updated,json_extract(data,'$.modelSelection') sel FROM session_entry WHERE type='runtime/model_selection'").all() as {session_id:string;time_updated:number;sel:string}[]:[];
        const bySession=new Map(entries.filter(row=>row.sel).flatMap(row=>{
          try{return [[row.session_id,{at:row.time_updated,sel:JSON.parse(row.sel)}]];}catch{return [];}
        }));
        this.modelSelections={stamp:entryStamp.at,bySession};
      }
      const usage=db.prepare(`SELECT SUM(input_tokens) input,SUM(output_tokens) output,SUM(cache_read_input_tokens) cached,
        SUM(reasoning_tokens) reasoning,SUM(input_tokens+output_tokens) total FROM model_usage WHERE session_id=? HAVING COUNT(*)>0`);
      for(const row of refreshed){
        const entry=this.modelSelections.bySession.get(row.id);
        // json_object in the old query returned a string; keep that shape for
        // the downstream json() decode and the v2 metadata cache.
        if(entry)row.model_change=JSON.stringify({selection:entry.sel,at:entry.at});
        const old=previous.get(row.id);
        // A native streaming write affects one conversation, not the whole usage
        // table. Re-read its cumulative snapshot so updates replace old counters.
        const changed=!old||['time_updated','message_updated','part_updated','last_message','user_message','model_change','last_outcome','target_status','active_run_last_seen_at','settle_at'].some(key=>old[key]!==row[key]);
        row.native_tokens=changed?usage.get(row.id):old.native_tokens;
      }
      const updated=new Map(refreshed.map(row=>[row.id,row]));
      const changed=new Set(changedIds);
      this.rows=summaries.flatMap(row=>{
        const value=changed.has(row.id)?updated.get(row.id):previous.get(row.id);
        return value?[{...value,...Object.fromEntries(Object.entries(row).filter(([key])=>key.startsWith('goal_')))}]:[];
      }).sort((a,b)=>b.time_updated-a.time_updated);
      this.version=version;
      if(changedIds.length||previous.size!==this.rows.length){
        fs.mkdirSync(path.dirname(this.cacheFile),{recursive:true});
        const pending=this.cacheFile+'.'+randomUUID()+'.pending';
        fs.writeFileSync(pending,JSON.stringify({version:2,file:this.file,createdAt:this.sourceCreatedAt,rows:this.rows}));
        fs.renameSync(pending,this.cacheFile);
      }
      }finally{db.exec('ROLLBACK');}
    }
    return this.rows;
  }
  async list():Promise<ZcodeNativeSession[]>{
    if(isMainThread){
      const previous=this.received;
      const snapshot=await metadataWorkerCall<NativeMetadataSnapshot>('readZcodeNativeMetadata',[previous?.revision]);
      const sessions=snapshot.sessions??previous!.raw;
      const cached=this.received;
      const aliases=this.aliases();
      if(cached?.revision===snapshot.revision&&cached.aliases.size===aliases.size&&[...aliases].every(([id,alias])=>cached.aliases.get(id)===alias))return cached.mapped;
      const mapped=sessions.map(session=>{
        const id=aliases.get(session.sessionId)||session.thread.id;
        const subagent=session.thread.subagent;
        const parent=subagent?.parentThreadId;
        const parentThreadId=parent?aliases.get(parent.slice('zcode-'.length))||parent:undefined;
        return {...session,thread:{...session.thread,id,...(subagent?{subagent:{...subagent,parentThreadId}}:{})}};
      });
      this.received={revision:snapshot.revision,aliases,raw:sessions,mapped};
      return mapped;
    }
    return this.metadataSnapshot().sessions!;
  }
  metadataSnapshot(knownRevision?:string):NativeMetadataSnapshot{
    const rows=this.indexRows(),now=Date.now();
    if(!this.decoded||this.decoded.rows!==rows||now>=this.decoded.expiresAt){
      const aliases=this.aliases();
      let expiresAt=Infinity;
      const sessions=rows.map(row=>{
        const session=this.sessionFromRow(row,aliases,now);
        if(session.thread.status==='running'){
          const lastUpdate=Math.max(row.time_updated,row.part_updated||0,row.message_updated||0);
          for(const at of [lastUpdate,row.active_run_last_seen_at||0])if(at+runningWindowMs>now)expiresAt=Math.min(expiresAt,at+runningWindowMs);
        }
        return session;
      });
      this.decoded={rows,revision:randomUUID(),sessions,expiresAt};
    }
    const {revision,sessions}=this.decoded;
    return knownRevision===revision?{revision}:{revision,sessions};
  }
  /** One session without crossing the metadata worker boundary. */
  find(threadId:string,sessionId?:string):ZcodeNativeSession|undefined{
    const rows=this.indexRows();
    const aliases=this.aliases();
    const target=threadId.startsWith('zcode-')?threadId.slice('zcode-'.length):threadId;
    const row=rows.find(item=>sessionId&&item.id===sessionId)||rows.find(item=>item.id===target)||rows.find(item=>aliases.get(item.id)===threadId);
    return row?this.sessionFromRow(row,aliases):undefined;
  }
  private sessionFromRow(row:NativeRow,aliases:Map<string,string>,now=Date.now()):ZcodeNativeSession{
    {
      const last=row.last_message?json(row.last_message):{},user=row.user_message?json(row.user_message):{},updated=Math.max(row.time_updated,row.part_updated||0,row.message_updated||0);
      // last_outcome can still describe the previous turn during a new stream.
      const streaming=last.role==='assistant'&&!last.time?.completed&&now-updated<runningWindowMs;
      // A multi-turn run ends most turns with finish='tool-calls', so the newest
      // assistant row is completed while tools are still executing and the next
      // turn has not been written yet. Reading only "is the last row still
      // streaming" made that gap look like a finished task: the phone showed
      // 已结束 and the gateway published turn.completed for a run that was very
      // much alive. A tool result that never came back means the run is between
      // turns, not done.
      const awaitingTool=last.role==='assistant'&&last.finish==='tool-calls'&&now-updated<runningWindowMs;
      // Stopping a run writes last_outcome='interrupted' (or 'error'), but the
      // heuristic flags below still describe the turn that was cut off: the last
      // assistant row never got time.completed, or target_status stays 'active'
      // until ZCode clears it. Letting them win kept a stopped session showing
      // 运行中 for the whole two-minute window, so a settled outcome must take
      // precedence over them.
      //
      // last_outcome only changes when a turn ends, so it keeps describing the
      // previous turn while the next one runs. Treating it as authoritative on
      // its own marked every session resumed after a stop as 已停止 for the whole
      // run. ZCode records the stop itself (a hidden interrupt_marker row, or the
      // errored message), so a settled outcome only holds until a newer visible
      // message exists; without that record — a run killed with its runtime — an
      // open assistant row still means the turn is being written now.
      const settleAt=Number(row.settle_at)||0;
      const resumed=settleAt>0&&(last.time?.created||0)>settleAt;
      const openRow=last.role==='assistant'&&!last.time?.completed&&!last.finish;
      const settled=(row.last_outcome==='interrupted'||row.last_outcome==='error')&&!resumed&&(settleAt>0||!openRow);
      // A completed assistant row is ground truth that the turn is over. ZCode
      // can leave target_status='active' with a fresh active_run_last_seen_at
      // for the goal scheduler, which pinned finished sessions at 运行中 for
      // hours (the phone timer kept counting and every send was refused with
      // writer-occupied). Only a between-turns gap (finish='tool-calls') or a
      // resumed run keeps the live heuristics in charge.
      const turnOver=last.role==='assistant'&&!!last.time?.completed&&!resumed&&last.finish!=='tool-calls';
      const active=!settled&&!turnOver&&(streaming||awaitingTool||row.target_status==='active'&&now-(row.active_run_last_seen_at||0)<runningWindowMs);
      const status:ThreadRecord['status']=active?'running':row.last_outcome==='error'?'error':row.last_outcome==='interrupted'?'interrupted':row.last_outcome==='completed'||terminalMessage(last)?'completed':'idle';
      // A desktop-side model switch records a model_change timeline event; the
      // newest of it and the last input's selection is the session's real model.
      // Reporting only the last input made a desktop picker switch invisible, so
      // every later mobile submission silently switched the session back.
      const modelChange=row.model_change?json(row.model_change):undefined;
      const changedAt=Number(modelChange?.at)||0;
      const inputAt=Number(user.at)||0;
      const switched=changedAt>inputAt?modelKey(modelChange?.selection)||modelKey(modelChange?.fallback):undefined;
      const switchedEffort=changedAt>inputAt?modelChange?.selection?.options?.reasoningLevel:undefined;
      return {sessionId:row.id,revision:`${updated}:${row.last_outcome}:${status}:${row.title}:${row.goal_time_updated??''}:${row.target_status??''}:${modelChange?.at||0}`,tokens:row.native_tokens,
        model:switched||modelKey(last.role==='user'?last.modelSelection:last)||modelKey(user.modelSelection),
        effort:switchedEffort||user.modelSelection?.options?.reasoningLevel,
        completedAt:status==='completed'?last.time?.completed||0:0,
        thread:{id:aliases.get(row.id)||'zcode-'+row.id,projectPath:row.directory,title:row.title||'新会话',status,createdAt:iso(row.time_created),updatedAt:iso(updated),
          goal:zcodeGoal({objective:row.goal_objective,status:row.target_status,target_id:row.goal_target_id,token_budget:row.goal_token_budget,tokens_used:row.goal_tokens_used,time_used_seconds:row.goal_time_used_seconds,time_created:row.goal_time_created,time_updated:row.goal_time_updated}),
          ...(row.task_type==='subagent_child'||row.task_type==='workflow_child'?{subagent:{
            parentThreadId:aliases.get(row.parent_id)||'zcode-'+row.parent_id,
            role:user.agent||(row.task_type==='workflow_child'?'zcode-workflow':'subagent'),
            // Workflow child session ids are `sess_dwf-<runId>-actor_<a>_<n>`.
            ...(row.task_type==='workflow_child'?{runId:nativeWorkflowRunId(row.id)}:{})} as ThreadRecord['subagent']}:{})}};
    }
  }
  /**
   * Full native transcript reads sit on the chat screen's poll path: a research
   * session carries megabytes of tool rows, and decoding all of them on every
   * poll stalled the shared history lane for 1-3.5 seconds per request — the
   * gateway felt randomly stuck whenever any transcript was open. A cheap
   * aggregate fingerprint (row counts, max sequence, max time_updated of every
   * table the read touches, plus the session status those events are shaped
   * with) short-circuits an unchanged poll to the cached decode.
   */
  private readCache=new Map<string,{fingerprint:string;events:GatewayEvent[];at:number}>();
  /**
   * Expand a few operation cards without decoding the whole transcript. Each
   * requested id names a native part; only the turn that part belongs to is
   * decoded, so the first tap on a huge session no longer costs 1.2s. Anything
   * this cannot prove (workflow/todo-only ids, unusual anchors) falls back to
   * the cached full read.
   */
  async readEventsByIds(threadId:string,sessionId:string,status:string,eventIds:string[]):Promise<(GatewayEvent|null)[]>{
    const none=()=>eventIds.map(()=>null);
    if(!threadId.startsWith('zcode-')||!sessionId||!eventIds.length)return none();
    const prefix=`zcode-history:${sessionId}:`,keys=new Map<string,string>();
    for(const eventId of eventIds)if(eventId.startsWith(prefix))keys.set(eventId,eventId.slice(prefix.length));
    if(!keys.size)return none();
    const resolved=new Map<string,GatewayEvent>();
    const db=this.database();
    if(db)try{
      db.exec('PRAGMA busy_timeout=250');
      const session=db.prepare('SELECT id,time_created,time_updated FROM session WHERE id=? AND time_deleted IS NULL').get(sessionId) as NativeRow|undefined;
      if(!session)return none();
      const hasTable=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      const todos=hasTable('todo')?db.prepare('SELECT content,status,priority,position,time_updated FROM todo WHERE session_id=? ORDER BY position').all(sessionId) as NativeRow[]:[];
      const partIds=new Set<string>();
      let wantsTodo=false;
      for(const key of keys.values()){
        if(key===`${sessionId}:todo`){wantsTodo=true;continue;}
        if(key.startsWith('dwf:'))continue;
        const partId=key.replace(/:(?:goal:end|model-run|start|output|end|plan|goal|model|compact)$/,'');
        if(partId)partIds.add(partId);
      }
      const messageIds=new Set<string>();
      if(partIds.size){
        const selected=[...partIds];
        for(let index=0;index<selected.length;index+=400){
          const chunk=selected.slice(index,index+400);
          const rows=db.prepare(`SELECT message_id FROM part WHERE session_id=? AND id IN (${chunk.map(()=>'?').join(',')})`).all(sessionId,...chunk) as NativeRow[];
          for(const row of rows)if(row.message_id!=null)messageIds.add(String(row.message_id));
        }
      }
      const ranges:Array<{start:number;end:number}>=[];
      for(const messageId of messageIds){
        const row=db.prepare('SELECT sequence FROM message WHERE session_id=? AND id=?').get(sessionId,messageId) as {sequence:number}|undefined;
        if(!row)continue;
        const start=zcodeTurnStartSequence(db,sessionId,Number(row.sequence));if(start===undefined)continue;
        ranges.push({start,end:zcodeTurnEndSequence(db,sessionId,Number(row.sequence))??Number.MAX_SAFE_INTEGER});
      }
      ranges.sort((a,b)=>a.start-b.start);
      const merged:Array<{start:number;end:number}>=[];
      for(const range of ranges){
        const last=merged.at(-1);
        if(last&&range.start<=last.end)last.end=Math.max(last.end,range.end);
        else merged.push({...range});
      }
      const decode=async(start:number,end:number)=>{
        const bounded=end!==Number.MAX_SAFE_INTEGER;
        const messages=db.prepare(`SELECT * FROM message WHERE session_id=? AND sequence>=?${bounded?' AND sequence<?':''} ORDER BY sequence,time_created,id`).all(...(bounded?[sessionId,start,end]:[sessionId,start])) as NativeRow[];
        const parts=db.prepare(`SELECT * FROM part WHERE session_id=? AND message_id IN (SELECT id FROM message WHERE session_id=? AND sequence>=?${bounded?' AND sequence<?':''}) ORDER BY message_id,sequence,time_created,id`).all(...(bounded?[sessionId,sessionId,start,end]:[sessionId,sessionId,start])) as NativeRow[];
        for(const event of zcodeEvents(threadId,{...session,status},messages,parts,{todos}))if(event.eventId)resolved.set(event.eventId,event);
      };
      for(const range of merged)await decode(range.start,range.end);
      if(wantsTodo&&!merged.length)for(const event of zcodeEvents(threadId,{...session,status},[],[],{todos}))if(event.eventId)resolved.set(event.eventId,event);
    }catch{/* Targeted decode is an optimization; the full read below is exact. */}
    if(eventIds.some(id=>!resolved.has(id))){
      const full=await this.read(threadId).catch(()=>null);
      for(const event of full?.events||[])if(event.eventId&&keys.has(event.eventId))resolved.set(event.eventId,event);
    }
    return eventIds.map(id=>resolved.get(id)??null);
  }
  async read(id:string,window?:ZcodeReadWindow):Promise<(ZcodeNativeSession&{events:GatewayEvent[]})|null>{
    if(!id.startsWith('zcode-'))return null;
    const session=(await this.list()).find(session=>session.thread.id===id);if(!session)return null;
    const fingerprint=eventsFingerprint(session.sessionId,session.thread.status,this.db);
    // A page read and a full read are different projections of the same rows;
    // keying the cache by session alone let the shorter one answer the longer.
    const key=window?`${session.sessionId}|${window.turns!==undefined?'t'+window.turns:'c'+window.count}`:session.sessionId;
    const cached=this.readCache.get(key);
    // An empty fingerprint (the database is locked, the file vanished) must not
    // skip the cache: the ttl branch still bounds staleness, and without it a
    // locked database meant re-decoding the full transcript on every poll.
    if(cached&&(fingerprint!==''&&cached.fingerprint===fingerprint||Date.now()-cached.at<readCache.ttlMs))return {...session,events:cached.events};
    const events=isMainThread?await historyWorkerCall<GatewayEvent[]>('readZcodeNativeEvents',[session.sessionId,id,session.thread.status,window]):await readZcodeNativeEvents(session.sessionId,id,session.thread.status,window);
    if(events.length){
      this.readCache.set(key,{fingerprint,events,at:Date.now()});
      while(this.readCache.size>24){const oldest=this.readCache.keys().next().value;if(oldest===undefined||oldest===key)break;this.readCache.delete(oldest);}
    }
    return {...session,events};
  }
  /** The newest native error text for a session; one indexed lookup, no transcript decode. */
  failureReason(sessionId:string):string{
    const file=nativeFile();if(!fs.existsSync(file))return '';
    let db:DatabaseSync|undefined;
    try{
      db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=100');
      const rows=db.prepare(`SELECT data FROM message WHERE session_id=? AND json_valid(data)
        AND json_extract(data,'$.error') IS NOT NULL ORDER BY time_updated DESC, sequence DESC LIMIT 5`).all(sessionId) as NativeRow[];
      for(const row of rows){const text=messageErrorText(json(row.data));if(text)return text;}
    }catch{return '';}
    finally{db?.close();}
    return '';
  }
}

/** How long a decoded transcript may be re-served while the session keeps
 * writing rows. The chat's live deltas arrive over the websocket stream; the
 * REST history is hydration, so a couple of seconds of staleness is invisible
 * — and it keeps actively-writing sessions from re-decoding megabytes per poll,
 * which stalled the shared history lane and hung the phone's session refresh. */
export const readCache={ttlMs:2500};
/** Cheap aggregate over every table readZcodeNativeEvents touches. An unchanged
 * session keeps this stable; any appended/rewritten row or status flip changes
 * it. Empty string means "cannot tell" and always re-reads. */
function eventsFingerprint(sessionId:string,status:string,shared?:DatabaseSync):string{
  const file=nativeFile();if(!fs.existsSync(file))return '';
  let opened:DatabaseSync|undefined;
  let db:DatabaseSync|undefined=shared;
  try{
    if(!db){db=opened=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=250');}
    const stat=fs.statSync(file);
    const aggregate=(sql:string,table:string):string=>{
      for(let attempt=0;;attempt++){
        try{
          if(table&&!db!.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))return '-';
          const row=db!.prepare(sql).get(sessionId) as {c?:number;m?:number};
          return `${row?.c??0}:${row?.m??0}`;
        }catch(error){
          // The desktop writes continuously; a busy database is a moment, not
          // a state. One bounded retry, then give up (the ttl still debounces).
          if(attempt>0||String((error as Error)?.message||'').toUpperCase().includes('BUSY')===false)throw error;
          const until=Date.now()+150;while(Date.now()<until){}
        }
      }
    };
    return [`${file}:${stat.size}:${stat.mtimeMs}`,status,
      aggregate('SELECT COUNT(*) c,IFNULL(MAX(time_updated),0) m FROM message WHERE session_id=?','message'),
      aggregate('SELECT COUNT(*) c,IFNULL(MAX(time_updated),0) m FROM part WHERE session_id=?','part'),
      aggregate('SELECT COUNT(*) c,IFNULL(MAX(time_updated),0) m FROM todo WHERE session_id=?','todo'),
      aggregate('SELECT COUNT(*) c,IFNULL(MAX(time_created),0) m FROM dwf_event','dwf_event'),
    ].join('|');
  }catch{return '';}
  finally{opened?.close();}
}

/** The seq of the user row a page starts at. Snapping to a user message keeps
 * zcodeEvents' turn ids, turn.started events and answer/commentary split intact
 * — starting at an arbitrary assistant row made every earlier row its own turn. */
function zcodeTurnStartSequence(db:DatabaseSync,sessionId:string,sequence:number):number|undefined{
  const rows=db.prepare(`SELECT sequence,data FROM message WHERE session_id=? AND sequence<=? AND json_extract(data,'$.role')='user' ORDER BY sequence DESC LIMIT 512`)
    .all(sessionId,sequence) as {sequence:number;data:string}[];
  for(const row of rows){
    let message:any;try{message=JSON.parse(row.data);}catch{continue;}
    if(visible(message)&&!isZcodeRecoveryInput(message))return row.sequence;
  }
  return undefined;
}
function zcodeTurnEndSequence(db:DatabaseSync,sessionId:string,sequence:number):number|undefined{
  const rows=db.prepare(`SELECT sequence,data FROM message WHERE session_id=? AND sequence>? AND json_extract(data,'$.role')='user' ORDER BY sequence ASC LIMIT 512`)
    .all(sessionId,sequence) as {sequence:number;data:string}[];
  for(const row of rows){
    let message:any;try{message=JSON.parse(row.data);}catch{continue;}
    if(visible(message)&&!isZcodeRecoveryInput(message))return row.sequence;
  }
  return undefined;
}
function zcodeWindowBoundary(db:DatabaseSync,sessionId:string,window:ZcodeReadWindow):number|undefined{  // ZCode writes hidden system/todo reminders and auto-recovery prompts as
  // role=user rows; they are never turn boundaries (zcodeEvents skips them).
  // Counting them would start the page after the real prompt, so the window
  // would contain no user.message and the first turn lost its turn.started.
  let before:number|undefined;
  if(window.count!==undefined){
    const tail=db.prepare('SELECT sequence FROM message WHERE session_id=? ORDER BY sequence DESC LIMIT 1 OFFSET ?').get(sessionId,Math.max(0,window.count)) as {sequence:number}|undefined;
    if(!tail)return undefined;
    before=tail.sequence;
  }
  const rows=db.prepare(`SELECT sequence,data FROM message WHERE session_id=?${before===undefined?'':' AND sequence<=?'} AND json_extract(data,'$.role')='user' ORDER BY sequence DESC LIMIT 2048`)
    .all(...(before===undefined?[sessionId]:[sessionId,before])) as {sequence:number;data:string}[];
  let skipped=0;
  for(const row of rows){
    let message:any;try{message=JSON.parse(row.data);}catch{continue;}
    if(!visible(message)||isZcodeRecoveryInput(message))continue;
    // turns: include the (turns+1)-th visible prompt so the caller still has
    // an extra turn for hasMore. count: start at the turn containing the row.
    if(window.turns===undefined||skipped++>=Math.max(0,window.turns))return row.sequence;
  }
  return undefined;
}

// Large transcripts are decoded on the existing history workers, never the gateway event loop.
export async function readZcodeNativeEvents(sessionId:string,id:string,status:string,window?:ZcodeReadWindow):Promise<GatewayEvent[]>{  const file=nativeFile();if(!fs.existsSync(file))return [];
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec('PRAGMA busy_timeout=100; BEGIN');
    // The revert/summary blobs on the session row can be hundreds of KB and
    // zcodeEvents only reads the id and timestamps; SELECT * parsed them per poll.
    const session=db.prepare('SELECT id,time_created,time_updated FROM session WHERE id=? AND time_deleted IS NULL').get(sessionId) as NativeRow|undefined;
    if(!session)return [];
    const hasTable=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    // Older ZCode installs may not have the todo/dynamic-workflow tables yet.
    const todos=hasTable('todo')?db.prepare('SELECT content,status,priority,position,time_updated FROM todo WHERE session_id=? ORDER BY position').all(sessionId) as NativeRow[]:[];
    const runs=hasTable('dwf_run')?db.prepare('SELECT id,name,status FROM dwf_run WHERE parent_session_id=? ORDER BY time_created,id').all(sessionId) as NativeRow[]:[];
    const workflow=hasTable('dwf_event')?runs.map(run=>({runId:String(run.id),name:typeof run.name==='string'?run.name:undefined,status:typeof run.status==='string'?run.status:undefined,
      events:(db.prepare('SELECT id,sequence,type,payload_json,time_created FROM dwf_event WHERE run_id=? ORDER BY time_created,id').all(run.id) as NativeRow[])
        .map(row=>({id:row.id,sequence:row.sequence,type:String(row.type),payloadJson:String(row.payload_json),timeCreated:row.time_created}))})):[];
    const boundary=window?zcodeWindowBoundary(db,sessionId,window):undefined;
    const messages=boundary===undefined
      ?db.prepare('SELECT * FROM message WHERE session_id=? ORDER BY sequence,time_created,id').all(sessionId) as NativeRow[]
      :db.prepare('SELECT * FROM message WHERE session_id=? AND sequence>=? ORDER BY sequence,time_created,id').all(sessionId,boundary) as NativeRow[];
    const parts=boundary===undefined
      ?db.prepare('SELECT * FROM part WHERE session_id=? ORDER BY message_id,sequence,time_created,id').all(sessionId) as NativeRow[]
      :db.prepare('SELECT * FROM part WHERE session_id=? AND message_id IN (SELECT id FROM message WHERE session_id=? AND sequence>=?) ORDER BY message_id,sequence,time_created,id').all(sessionId,sessionId,boundary) as NativeRow[];
    return zcodeEvents(id,{...session,status},messages,parts,{todos,workflow});
  }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}
}

export const zcodeNativeSessions=new ZcodeNativeSessions();
export async function readZcodeEventsByIds(threadId:string,sessionId:string,status:string,eventIds:string[]){return zcodeNativeSessions.readEventsByIds(threadId,sessionId,status,eventIds);}
export async function readZcodeNativeIndex(){return zcodeNativeSessions.indexRows();}
export function readZcodeNativeMetadata(knownRevision?:string){return zcodeNativeSessions.metadataSnapshot(knownRevision);}

export async function watchZcodeSessions(store:StateStore,hub:EventHub,owned:(id:string)=>boolean){
  zcodeNativeSessions.setAliases(()=>new Map(store.threads.filter(thread=>thread.id.startsWith('zcode-')).flatMap(thread=>{
    const session=store.readAgentMeta(thread.id)?.session;return typeof session==='string'?[[session,thread.id]]:[];
  })));
  let previous=new Map<string,ZcodeNativeSession>(),lastSnapshot:ZcodeNativeSession[]|undefined,running=false,closed=false;
  // Completion timestamps already reported for a thread. The DB heuristic can
  // read a live turn's quiet stretch as idle, which breaks the status flip
  // below for long turns and silently swallowed turn.completed — no unread on
  // the phone. The assistant row's completion time is an exact per-turn end
  // marker, so completion is published whenever it advances past what the
  // gateway has recorded, regardless of what the status heuristic said.
  const reportedCompletion=new Map<string,number>();
  const synchronize=async()=>{
    if(running||closed)return;running=true;
    try{
      const snapshot=await zcodeNativeSessions.list();
      if(snapshot===lastSnapshot)return;
      const current=new Map(snapshot.map(session=>[session.sessionId,session]));
      for(const [nativeId,session] of current){
        const old=previous.get(nativeId),id=session.thread.id;
        // Accounting survives gateway dismissal and native history cleanup.
        if(!old||old.thread.title!==session.thread.title||old.thread.subagent?.parentThreadId!==session.thread.subagent?.parentThreadId)
          store.sessionUsage?.observeThread(session.thread);
        if(session.tokens&&(!old||old.thread.updatedAt!==session.thread.updatedAt||
          ['input','cached','output','reasoning','total'].some(key=>old.tokens?.[key]!==session.tokens?.[key])))
          store.sessionUsage?.record(id,session.tokens,session.thread.updatedAt);
        if(old?.revision===session.revision||owned(id)||store.isThreadHidden(id))continue;
        const meta=store.readAgentMeta(id)||{};
        store.writeAgentMeta(id,{...meta,session:nativeId,model:session.model||meta.model,effort:session.effort||meta.effort});
        await store.upsertThread(session.thread);
        hub.publish({type:'thread.history.changed',threadId:id},false);
        hub.publish({type:'usage.updated',threadId:id},false);
        if(old?.thread.status==='running'&&['completed','interrupted','error'].includes(session.thread.status)){
          // Live failures must carry the reason too; a bare status left the chat
          // with nothing to display until the user reopened the thread.
          const failure=session.thread.status==='error'?await zcodeNativeSessions.failureReason(nativeId):'';
          hub.publish({type:'turn.completed',threadId:id,status:session.thread.status,createdAt:session.thread.updatedAt,...(failure?{text:String(failure).slice(0,2000)}:{})},false);
          if(session.completedAt)reportedCompletion.set(id,session.completedAt);
        }else if(session.thread.status==='completed'&&session.completedAt>0){
          // First sighting only sets the baseline: a brand-new session must not
          // mark every historical turn unread. A gateway that has already
          // recorded an older completion for this thread publishes the newer one
          // — the turn ended while the watcher was down or misreading.
          const last=reportedCompletion.get(id)??store.threadCompletion(id);
          if(last===0)reportedCompletion.set(id,session.completedAt);
          else if(session.completedAt>last){
            reportedCompletion.set(id,session.completedAt);
            hub.publish({type:'turn.completed',threadId:id,status:'completed',createdAt:iso(session.completedAt)},false);
          }
        }
      }
      for(const [nativeId,session] of previous)if(!current.has(nativeId)&&!owned(session.thread.id))hub.publish({type:'thread.history.changed',threadId:session.thread.id},false);
      previous=current;
      lastSnapshot=snapshot;
    }catch(error){console.warn('ZCode session synchronization failed:',(error as Error).message);}
    finally{running=false;}
  };
  await synchronize();const timer=setInterval(()=>void synchronize(),1000);timer.unref();
  return async()=>{closed=true;clearInterval(timer);zcodeNativeSessions.close();};
}
