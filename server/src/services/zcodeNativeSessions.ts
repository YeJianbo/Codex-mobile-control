import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isMainThread} from 'node:worker_threads';
// historyWorkers/stateStore are imported lazily at their main-thread call
// sites below: this module is also loaded by the one-shot metadata worker,
// whose cold import must not pay for the gateway store and pool chains
// (measured 84ms of an 87ms import) that the pure metadata read never uses.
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
import {rustRead,rustZcodeImageUpload,type ZcodeImageUploadItem} from './rustRead.js';
import {rustCount} from './rustTransport.js';
import {NativeSessionAliases,sessionAliasProvider} from './nativeSessionAliases.js';

export function zcodeGoal(target:any):CodexGoal|undefined{
  if(!target||typeof target.objective!=='string'||target.status==='complete')return;
  return {objective:target.objective,status:target.status,goalId:target.targetId??target.target_id,tokensUsed:target.tokensUsed??target.tokens_used??0,
    tokenBudget:target.tokenBudget??target.token_budget??null,timeUsedSeconds:target.timeUsedSeconds??target.time_used_seconds??0,
    createdAtMs:target.createdAt??target.time_created,updatedAtMs:target.updatedAt??target.time_updated};
}

type NativeRow=Record<string,any>;
export type ZcodeNativeSession={sessionId:string;revision:string;thread:ThreadRecord;model?:string;effort?:string;completedAt:number;tokens?:Record<string,number|null>};
type NativeMetadataSnapshot={revision:string;sessions?:ZcodeNativeSession[];base?:string;upsert?:ZcodeNativeSession[];removed?:string[];order?:string[]};
/** One worker-side transcript read. `unchanged` is set only when the caller's
 * non-empty fingerprint still describes the native rows, so an unchanged poll
 * never ships a decoded transcript back to the gateway. Every other outcome —
 * a vanished store, a deleted session row, a moved fingerprint — carries
 * `events`, because "no events came back" must not be read as confirmation. */
export type ZcodeNativeEventsSnapshot={fingerprint:string;events?:GatewayEvent[];unchanged?:boolean};
/** A page read from the native transcript. Without it the whole session (51MB
 * of parts on a long research thread) is decoded for a ten-turn hydration. */
export type ZcodeReadWindow={turns?:number;count?:number;recentSearch?:boolean};
const nativeFile=()=>path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite');
function throwMetadataError(result:unknown){
  if(result&&typeof result==='object'&&!Array.isArray(result)&&'error' in result){
    const error=(result as {error?:unknown}).error;
    if(error!==undefined)throw Error(typeof error==='string'?error:'ZCode 原生元数据读取失败');
  }
}
async function nativeMetadataContext():Promise<Record<string,unknown>>{
  const file=nativeFile();
  const cacheFile=path.join(appHome(),'native-metadata','zcode-'+createHash('sha256').update(file).digest('hex').slice(0,16)+'.json');
  try{return {file,cacheFile,createdAt:(await fs.promises.stat(file)).birthtimeMs};}
  catch{return {file};}
}
async function readNativeMetadataResult(mode:'snapshot'|'delta'|'index',knownRevision?:string,nowMs?:number):Promise<unknown>{
  const input:Record<string,unknown>={action:'metadata',mode,...(await nativeMetadataContext())};
  if(knownRevision!==undefined)input.knownRevision=knownRevision;
  if(mode!=='index')input.nowMs=nowMs??Date.now();
  const result=await rustRead<unknown>('zcode',input);
  if(result===undefined||result===null)throw Error('ZCode 原生元数据读取失败');
  return result;
}
async function readNativeMetadata(mode:'snapshot'|'delta',knownRevision?:string,nowMs?:number):Promise<NativeMetadataSnapshot>{
  const result=await readNativeMetadataResult(mode,knownRevision,nowMs);
  if(typeof result!=='object'||Array.isArray(result))throw Error('ZCode 原生元数据读取失败');
  throwMetadataError(result);
  const snapshot=result as NativeMetadataSnapshot;
  if(typeof snapshot.revision!=='string')throw Error('ZCode 原生元数据读取失败');
  return snapshot;
}
// Identical concurrent targeted finds share one flight; distinct threads
// in the same wave are merged by findByThreadId through list() instead.
const nativeSessionFindFlights=new Map<string,Promise<ZcodeNativeSession|undefined>>();
async function readNativeSession(threadId:string,sessionId:string|undefined,aliasSessionIds:string[],candidates?:string[]):Promise<ZcodeNativeSession|undefined>{
  const flightKey=JSON.stringify([nativeFile(),threadId,sessionId??null,aliasSessionIds,candidates??null]);
  const existing=nativeSessionFindFlights.get(flightKey);
  if(existing)return existing;
  const flight=readNativeSessionOnce(threadId,sessionId,aliasSessionIds,candidates)
    .finally(()=>{if(nativeSessionFindFlights.get(flightKey)===flight)nativeSessionFindFlights.delete(flightKey);});
  nativeSessionFindFlights.set(flightKey,flight);
  return flight;
}
async function readNativeSessionOnce(threadId:string,sessionId:string|undefined,aliasSessionIds:string[],candidates?:string[]):Promise<ZcodeNativeSession|undefined>{
  const input:Record<string,unknown>={action:'metadata',mode:'find',file:nativeFile(),threadId,nowMs:Date.now()};
  if(sessionId!==undefined)input.sessionId=sessionId;
  if(aliasSessionIds.length)input.aliasSessionIds=aliasSessionIds;
  if(candidates!==undefined)input.candidates=candidates;
  const result=await rustRead<unknown>('zcode',input);
  if(result===undefined||result===null)throw Error('ZCode 原生元数据读取失败');
  if(typeof result!=='object'||Array.isArray(result))throw Error('ZCode 原生元数据读取失败');
  throwMetadataError(result);
  if(!('session' in result))throw Error('ZCode 原生元数据读取失败');
  const session=(result as {session?:unknown}).session;
  if(session===null||session===undefined)return;
  if(typeof session!=='object'||Array.isArray(session))throw Error('ZCode 原生元数据读取失败');
  const thread=(session as {thread?:unknown}).thread;
  if(!thread||typeof thread!=='object'||Array.isArray(thread))throw Error('ZCode 原生元数据读取失败');
  return session as ZcodeNativeSession;
}
/** A stat-only fingerprint of the native store. In WAL mode every commit moves
 * the -wal timestamp, so an identical key means identical rows; a replaced or
 * freshly created database changes it too. `''` means "no native database",
 * undefined means "cannot tell" — only a known key may skip a worker read. */
let changeKeyFlight:Promise<string|undefined>|undefined;
export function zcodeNativeChangeKey():Promise<string|undefined>{
  if(changeKeyFlight)return changeKeyFlight;
  const flight=probeZcodeNativeChangeKey();
  changeKeyFlight=flight;
  const clear=()=>{if(changeKeyFlight===flight)changeKeyFlight=undefined;};
  flight.then(clear,clear);
  return flight;
}
async function probeZcodeNativeChangeKey():Promise<string|undefined>{
  const file=nativeFile();
  let main;
  try{main=await fs.promises.stat(file);}catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    return code==='ENOENT'||code==='ENOTDIR'?'':undefined;
  }
  let wal;
  try{wal=await fs.promises.stat(file+'-wal');}catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code!=='ENOENT'&&code!=='ENOTDIR')return undefined;
  }
  const mainStamp=`${main.size}:${main.mtimeMs}:${main.birthtimeMs}`;
  const walStamp=wal?`${wal.size}:${wal.mtimeMs}:${wal.birthtimeMs}`:'-';
  return `${file}|${mainStamp}|${walStamp}`;
}
const sameAliases=(left:Map<string,string>,right:Map<string,string>)=>left.size===right.size&&[...right].every(([id,alias])=>left.get(id)===alias);
async function nativeStoreMissing(file:string):Promise<boolean>{
  try{await fs.promises.stat(file);return false;}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    return code==='ENOENT'||code==='ENOTDIR';
  }
}

export async function readZcodeMobileQueueInputs(sessionId:string,requestIds:string[]):Promise<Map<string,string>>{
  const result=new Map<string,string>();
  if(!requestIds.length)return result;
  const file=nativeFile();
  try{
    const rows=await rustRead<unknown>('zcode',{action:'queue_inputs',file,sessionId,requestIds});
    if(!Array.isArray(rows))return result;
    for(const row of rows){
      if(!Array.isArray(row)||row.length<2||typeof row[0]!=='string')continue;
      result.set(row[0].slice(6),row[1] as string);
    }
  }catch{/* Older or offline native stores may not have this ledger. */}
  return result;
}
const runningWindowMs=120000;
const json=(value:string)=>JSON.parse(value);
const visible=(value:any)=>value.semantics?.uiVisibility!=='hidden'&&value.visibility!=='model-only'&&value.metadata?.visibility!=='model-only'&&!value.synthetic;
const modelKey=(value:any)=>value?.providerId&&value?.modelId?`zcode::${encodeURIComponent(value.providerId)}/${encodeURIComponent(value.modelId)}`:undefined;
const iso=(value:number)=>new Date(value).toISOString();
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
const fileUrlPath=(url:string)=>decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:)/,'$1');
type ZcodeImageCandidate={id:string;request:ZcodeImageUploadItem};
async function zcodeAttachments(parts:any[],sessionId:string){
  const slots:(number|undefined)[]=new Array(parts.length);
  const candidates:ZcodeImageCandidate[]=[];
  for(let index=0;index<parts.length;index++){
    const part=parts[index];
    if(!part||part.type!=='file'||typeof part.mime!=='string')continue;
    const format=/^image\/(png|jpe?g|gif|webp)$/i.exec(part.mime)?.[1]?.toLowerCase();
    if(!format)continue;
    const ext=format==='jpeg'?'jpg':format;
    const id=nativeImageId(String(part.url||part.source?.path||part.metadata?.originalUrl||''),ext);
    const rawSourcePath=typeof part.source?.path==='string'?part.source.path:typeof part.metadata?.originalUrl==='string'?part.metadata.originalUrl:undefined;
    const sourcePath=rawSourcePath&&!/^data:/i.test(rawSourcePath)?rawSourcePath:undefined;
    const url=typeof part.url==='string'?part.url:'';
    let filePath:string|undefined,artifactName:string|undefined;
    if(url.startsWith('file:')){try{filePath=fileUrlPath(url);}catch{}}
    else if(url.startsWith('zcode-artifact://')){const name=url.slice(url.lastIndexOf('/')+1);if(name)artifactName=name;}
    slots[index]=candidates.length;
    candidates.push({id,request:{id,...(sourcePath?{sourcePath}:{}),...(artifactName?{artifactName}:{}),...(filePath!==undefined?{filePath}:{})}});
  }
  let saved:boolean[]=[];
  if(candidates.length){
    try{
      const reply=await rustZcodeImageUpload({action:'zcode_images',file:path.join(appHome(),'state.sqlite'),zcodeHome:zcodeHome(),sessionId,items:candidates.map(candidate=>candidate.request)});
      if(reply&&reply.status==='ok'){
        const items=reply.result.items;
        if(Array.isArray(items))saved=items.map(value=>value===true);
      }
    }catch{}
  }
  const images=new Map<string,{id:string;name:string}>(),attachments:{name:string;path:string}[]=[];
  for(let index=0;index<parts.length;index++){
    const part=parts[index];
    try{
      if(!part||part.type!=='file')continue;
      const slot=slots[index];
      if(slot!==undefined&&saved[slot]===true){
        const image={id:candidates[slot].id,name:String(part.filename||part.name||'图片').slice(0,120)};
        images.set(image.id,image);
        continue;
      }
      if(!part.url?.startsWith('file:'))continue;
      attachments.push({name:part.filename||'附件',path:fileUrlPath(part.url)});
    }catch{/* Skip a malformed attachment without dropping the whole transcript. */}
  }
  return {...(attachments.length?{attachments}:{}),...(images.size?{images:[...images.values()]}:{})};
}
type DeferredFilePart={mime?:string;url?:string;sourcePath?:string;originalUrl?:string;filename?:string;name?:string};
type DeferredUserMessage={eventId:string;turnEventId?:string;parts:DeferredFilePart[]};
type DeferredWorkflowEvent={slot:number;eventId:string;runId:string;runLabel?:string;type:string;payloadText:string;seq:unknown;timestamp:unknown;turnId:unknown};
function deferredText(object:Record<string,unknown>,key:string):string|undefined{
  const value=object[key];
  if(value===undefined)return undefined;
  if(typeof value!=='string')throw Error('ZCode 原生历史补充数据无效');
  return value;
}
function parseDeferredUsers(value:unknown):DeferredUserMessage[]{
  if(value===undefined)return [];
  if(!Array.isArray(value))throw Error('ZCode 原生历史补充数据无效');
  return value.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))throw Error('ZCode 原生历史补充数据无效');
    const record=item as Record<string,unknown>;
    const eventId=deferredText(record,'eventId');
    if(!eventId||!Array.isArray(record.parts))throw Error('ZCode 原生历史补充数据无效');
    const parts=record.parts.map(part=>{
      if(!part||typeof part!=='object'||Array.isArray(part))throw Error('ZCode 原生历史补充数据无效');
      const entry=part as Record<string,unknown>;
      return {
        mime:deferredText(entry,'mime'),url:deferredText(entry,'url'),sourcePath:deferredText(entry,'sourcePath'),
        originalUrl:deferredText(entry,'originalUrl'),filename:deferredText(entry,'filename'),name:deferredText(entry,'name'),
      };
    });
    const turnEventId=deferredText(record,'turnEventId');
    return {eventId,parts,...(turnEventId!==undefined?{turnEventId}:{})};
  });
}
function parseDeferredWorkflows(value:unknown):DeferredWorkflowEvent[]{
  if(value===undefined)return [];
  if(!Array.isArray(value))throw Error('ZCode 原生历史补充数据无效');
  return value.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))throw Error('ZCode 原生历史补充数据无效');
    const record=item as Record<string,unknown>;
    const slot=record.slot,eventId=deferredText(record,'eventId'),runId=deferredText(record,'runId'),type=deferredText(record,'type'),payloadText=deferredText(record,'payloadText');
    if(typeof slot!=='number'||!Number.isInteger(slot)||slot<0||eventId===undefined||runId===undefined||type===undefined||payloadText===undefined)throw Error('ZCode 原生历史补充数据无效');
    for(const key of ['seq','timestamp','turnId'])if(!Object.prototype.hasOwnProperty.call(record,key))throw Error('ZCode 原生历史补充数据无效');
    const runLabel=deferredText(record,'runLabel');
    return {slot,eventId,runId,type,payloadText,seq:record.seq,timestamp:record.timestamp,turnId:record.turnId,...(runLabel!==undefined?{runLabel}:{})};
  });
}
async function applyZcodeDeferredEvents(events:GatewayEvent[],deferred:unknown,deferredWorkflow:unknown,threadId:string,session:NativeRow):Promise<GatewayEvent[]>{
  const users=parseDeferredUsers(deferred),workflows=parseDeferredWorkflows(deferredWorkflow);
  if(!users.length&&!workflows.length)return events;
  // Rust slots count original events. Preserve equal-slot order and merge in one pass.
  const files=new Map(users.map(user=>[user.eventId,user]));
  const output:GatewayEvent[]=[];
  const starts=new Set<string>();
  let w=0;
  for(let index=0;index<=events.length;index++){
    while(w<workflows.length&&workflows[w].slot===index){
      const item=workflows[w++];
      let payload:any;
      try{payload=JSON.parse(item.payloadText);}catch{continue;}
      if(!payload||typeof payload!=='object')continue;
      output.push(zcodeWorkflowProgressEvent(threadId,{
        runId:item.runId,...(item.runLabel!==undefined?{runLabel:item.runLabel}:{}),
        kind:typeof payload.type==='string'?payload.type:item.type,payload,
        seq:item.seq as number,timestamp:item.timestamp as number,turnId:item.turnId as string,eventId:item.eventId,
      }));
    }
    if(index===events.length)break;
    const event=events[index];
    const user=event.eventId&&files.get(event.eventId);
    if(!user||event.type!=='user.message'){output.push(event);continue;}
    files.delete(user.eventId);
    const media=await zcodeAttachments(user.parts.map(part=>({
      type:'file',...part,source:{path:part.sourcePath},metadata:{originalUrl:part.originalUrl},
    })),session.id);
    if(!event.text&&!media.images&&!media.attachments){
      if(user.turnEventId)starts.add(user.turnEventId);
      continue;
    }
    output.push({...event,...media});
  }
  if(files.size||w!==workflows.length)throw Error('ZCode 原生历史补充数据与事件不匹配');
  if(starts.size){
    // Missing image-only prompts do not start a turn. Re-anchor a later prompt in that turn.
    const pending=new Map<unknown,GatewayEvent>(),visible:GatewayEvent[]=[];
    for(const event of output){
      if(event.type==='turn.started'&&event.eventId&&starts.has(event.eventId)){
        pending.set(event.turnId,event);continue;
      }
      if(event.type==='user.message'){
        const start=pending.get(event.turnId);
        if(start){visible.push({...start,createdAt:event.createdAt});pending.delete(event.turnId);}
      }
      visible.push(event);
    }
    return visible;
  }
  return output;
}

/** History extras: the session's todo rows and its dynamic workflow runs. */
export type ZcodeNativeHistoryExtras={
  todos?:NativeRow[];
  workflow?:{runId:string;name?:string;status?:string;events:{id:number|string;sequence:number;type:string;payloadJson:string;timeCreated:number}[]}[];
};

/** Convert a native snapshot; IDs stay stable while ZCode updates a streaming part. */
async function zcodeEvents(threadId:string,session:NativeRow,messages:NativeRow[],parts:NativeRow[],extras:ZcodeNativeHistoryExtras={}):Promise<GatewayEvent[]>{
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
    const created={type,threadId,turnId:currentTurn,eventId:`zcode-history:${session.id}:${key}`,createdAt:iso(at),...extra} as GatewayEvent;
    result.push(created);
    return created;
  };
  const compactionStatus=(status:unknown):{status:'running'|'ok'|'cancelled'|'error';title:string}=>{
    if(status==='completed')return {status:'ok',title:'上下文已压缩'};
    if(status==='skipped')return {status:'ok',title:'无需压缩上下文'};
    if(status==='failed'||status==='error')return {status:'error',title:'上下文压缩失败'};
    if(status==='interrupted'||status==='cancelled'||status==='canceled'||status==='aborted')return {status:'cancelled',title:'上下文压缩中断'};
    return {status:'running',title:'正在压缩上下文'};
  };
  type CompactionRecord={event:GatewayEvent;operationId?:string;summaryMessageId?:string;boundaryId?:string;sourceCommandId?:string};
  const compactionRecords:CompactionRecord[]=[];
  const textValue=(value:unknown)=>typeof value==='string'&&value?value:undefined;
  const recordCompaction=(target:GatewayEvent,value:any,fallbackId:string)=>{
    const operationId=textValue(value?.operationId);
    const summaryMessageId=textValue(value?.summaryMessageId);
    const boundaryId=textValue(value?.boundaryId)??textValue(value?.compactBoundary?.boundaryId);
    const sourceCommandId=textValue(value?.sourceCommandId);
    compactionRecords.push({event:target,operationId,summaryMessageId,boundaryId,sourceCommandId});
    if(target.type==='context.compaction'&&!target.itemId)target.itemId=fallbackId;
  };
  const finishCompactionIdentities=()=>{
    if(!compactionRecords.length)return;
    const parent=compactionRecords.map((_,index)=>index);
    const find=(index:number):number=>parent[index]===index?index:(parent[index]=find(parent[index]));
    const union=(left:number,right:number)=>{const a=find(left),b=find(right);if(a!==b)parent[b]=a;};
    const owners=new Map<string,number>();
    const link=(token:string|undefined,index:number)=>{
      if(!token)return;
      const prior=owners.get(token);
      if(prior===undefined)owners.set(token,index);else union(prior,index);
    };
    compactionRecords.forEach((record,index)=>{
      if(record.operationId)link(`operation:${record.operationId}`,index);
      if(record.summaryMessageId)link(`summary:${record.summaryMessageId}`,index);
      if(record.boundaryId)link(`boundary:${record.boundaryId}`,index);
      if(record.sourceCommandId)link(`source:${record.sourceCommandId}`,index);
    });
    const groups=new Map<number,number[]>();
    compactionRecords.forEach((_,index)=>{
      const root=find(index),group=groups.get(root)??[];group.push(index);groups.set(root,group);
    });
    for(const group of groups.values()){
      const sourceCommandId=group.map(index=>compactionRecords[index].sourceCommandId).find(Boolean);
      const operationId=group.map(index=>compactionRecords[index].operationId).find(Boolean);
      const boundaryId=group.map(index=>compactionRecords[index].boundaryId).find(Boolean);
      const canonical=sourceCommandId
        ?(sourceCommandId.startsWith('manual-compact:')?sourceCommandId:`manual-compact:${sourceCommandId}`)
        :operationId??boundaryId;
      if(!canonical)continue;
      for(const index of group){
        const target=compactionRecords[index].event;
        if(target.type==='context.compaction')target.itemId=canonical;
      }
    }
  };
  const emitPlan=(todos:unknown,key:string,at:number)=>{
    const text=planEntriesText(todos);
    if(!text||text===lastPlanText)return;
    lastPlanText=text;
    event('plan.updated',key,at,{title:'任务计划',text});
  };
  const flushEnd=()=>{if(pendingEnd)event('turn.completed',pendingEnd.key,pendingEnd.at,{status:pendingEnd.status,...(pendingEnd.text?{text:pendingEnd.text}:{})});pendingEnd=undefined;};
  const emitCompaction=(partId:string,at:number,value:any,state:unknown)=>{
    const fallbackId=`${partId}:compact`;
    const target=event('context.compaction',fallbackId,at,{itemId:fallbackId,...compactionStatus(state)});
    recordCompaction(target,value,fallbackId);
  };
  for(const row of messages){
    const message=json(row.data);
    const content:Array<NativeRow&{value:any}>=(byMessage.get(row.id)||[]).map(part=>({...part,value:json(part.data)}));
    if(message.semantics?.kind==='compact_summary'){
      const summaryPart=content.find(part=>part.value.type==='compaction')?.value;
      const summaryText=content.filter(part=>part.value.type==='text'&&typeof part.value.text==='string').map(part=>part.value.text).join('\n')
        ||(typeof message.summary?.body==='string'?message.summary.body:'');
      const target=event('context.compaction',row.id+':compact',row.time_updated,{
        itemId:row.id+':compact',status:'ok',title:'上下文已压缩',...(summaryText?{text:summaryText}:{}),
      });
      recordCompaction(target,{...(summaryPart||{}),summaryMessageId:row.id},row.id+':compact');continue;
    }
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
          emitCompaction(part.id,at,value,value.status);
        }
      }
      // Older or partially recovered stores may only have the mirroring
      // compaction part, without its timeline separator. Emit it once using
      // the same identity when the timeline part is absent.
      if(!content.some(part=>part.value.type==='timeline'&&part.value.timelineType==='context_compaction')){
        for(const part of content)if(part.value.type==='compaction'){
          const value=part.value;
          emitCompaction(part.id,part.time_created,value,value.timelineStatus??(value.compactBoundary?'completed':value.status));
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
      const media=await zcodeAttachments(content.map(part=>part.value),session.id);
      if(!text&&!media.attachments&&!media.images)continue;
      if(!turns.has(currentTurn)){turns.add(currentTurn);event('turn.started',currentTurn+':start',at);}
      // A mid-turn injection is part of the running reply, not a new prompt:
      // ZCode anchors it to the current turn and marks the metadata with the
      // steer delivery. The steer flag keeps the phone from splitting the
      // reply group at it, and the source command id folds the replayed row
      // into the live steer receipt instead of duplicating the bubble.
      const meta=message.metadata||{};
      const sourceCommandId=typeof meta?.inputIntent?.sourceCommandId==='string'?meta.inputIntent.sourceCommandId:undefined;
      const steered=meta?.turnSteerDelivery==='guide'||meta?.inputPresentation==='user_steer';
      event('user.message',row.id,at,{itemId:row.id,text,...media,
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
  finishCompactionIdentities();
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
  private readonly aliasState=new NativeSessionAliases();
  // Concurrent list() calls merge into one flight (below).
  private listFlight?:Promise<ZcodeNativeSession[]>;
  private received?:{revision:string;aliases:Map<string,string>;raw:ZcodeNativeSession[];mapped:ZcodeNativeSession[];key?:string};
  // One microtask wave of cache-miss lookups: distinct threadIds joining
  // before the checkpoint share a single list() snapshot (indexed below);
  // a lone lookup proceeds with the targeted directed read.
  private lookupWave?:{ids:Set<string>;index:Promise<Map<string,ZcodeNativeSession>|undefined>};
  private aliases():Map<string,string>{return this.aliasState.current();}
  setAliases(build:()=>Map<string,string>){this.aliasState.setAliases(build);}
  /** Also drops the list flight so a new provider cannot be answered by an
   * older list snapshot registered under the previous provider. */
  setAliasesAsync(build:()=>Promise<Map<string,string>>){
    this.aliasState.setAliasesAsync(build);
    this.listFlight=undefined;
  }
  /** Internal DB close() deliberately does not call this. */
  invalidateAliasRefresh(owner:()=>Promise<Map<string,string>>){return this.aliasState.invalidateRefresh(owner);}
  private refreshAliases():Promise<void>{return this.aliasState.refresh();}
  // Membership follows the list snapshot; rebuilding the registry per stored
  // thread turns a filtered sidebar read into quadratic database work.
  isAliasedThread(id:string){return this.aliasState.hasThread(id);}
  close(){this.received=undefined;this.listFlight=undefined;}

  async list():Promise<ZcodeNativeSession[]>{
    if(this.listFlight)return this.listFlight;
    const flight=this.listOnce();
    this.listFlight=flight;
    try{return await flight;}finally{if(this.listFlight===flight)this.listFlight=undefined;}
  }
  private async listOnce():Promise<ZcodeNativeSession[]>{
    await this.refreshAliases();
    if(isMainThread){
      // The watcher ticks every second. Two file stats tell it what the metadata
      // worker would (the -wal moves on every commit), so an idle native store
      // costs no worker round trip. A `running` session keeps the worker path:
      // its revision also expires on a timer, which no stat can see.
      const key=await zcodeNativeChangeKey();
      const previous=this.received;
      if(previous&&key!==undefined&&key===previous.key&&!previous.mapped.some(session=>session.thread.status==='running')&&sameAliases(previous.aliases,this.aliases()))return previous.mapped;
      const {metadataWorkerCall}=await import('./historyWorkers.js');
      let snapshot=await metadataWorkerCall<NativeMetadataSnapshot>('readZcodeNativeMetadata',[previous?.revision,'delta']);
      const patch=snapshot.sessions===undefined&&(snapshot.upsert!==undefined||snapshot.removed!==undefined||snapshot.order!==undefined);
      if(patch&&(!previous||snapshot.base!==previous.revision))snapshot=await metadataWorkerCall<NativeMetadataSnapshot>('readZcodeNativeMetadata',[undefined,'snapshot']);
      let sessions:ZcodeNativeSession[];let applied=false;
      if(snapshot.sessions!==undefined)sessions=snapshot.sessions;
      else if(patch&&previous&&snapshot.base===previous.revision){
        const byId=new Map(previous.raw.map(session=>[session.sessionId,session]));
        for(const id of snapshot.removed??[])byId.delete(id);
        for(const session of snapshot.upsert??[])byId.set(session.sessionId,session);
        const order=snapshot.order??[...byId.keys()];
        sessions=order.map(id=>byId.get(id)).filter((session):session is ZcodeNativeSession=>session!==undefined);
        applied=true;
      }else sessions=previous?.raw??[];
      const cached=this.received;
      const aliases=this.aliases();
      if(cached?.revision===snapshot.revision&&sameAliases(cached.aliases,aliases)){cached.key=key;return cached.mapped;}
      let mapped:ZcodeNativeSession[];
      if(applied&&previous&&cached&&sameAliases(cached.aliases,aliases)){
        const oldRaw=new Map(previous.raw.map(session=>[session.sessionId,session]));
        const oldMapped=new Map(cached.mapped.map(session=>[session.sessionId,session]));
        mapped=sessions.map(session=>{
          const prior=oldMapped.get(session.sessionId);
          if(prior&&oldRaw.get(session.sessionId)===session)return prior;
          return this.mapSession(session,aliases);
        });
      }else mapped=sessions.map(session=>this.mapSession(session,aliases));
      this.received={revision:snapshot.revision,aliases,raw:sessions,mapped,key};
      return mapped;
    }
    return (await this.metadataSnapshot()).sessions!;
  }
  private mapSession(session:ZcodeNativeSession,aliases:Map<string,string>):ZcodeNativeSession{
    const id=aliases.get(session.sessionId)||session.thread.id;
    const subagent=session.thread.subagent;
    const parent=subagent?.parentThreadId;
    const parentThreadId=parent?aliases.get(parent.slice('zcode-'.length))||parent:undefined;
    return {...session,thread:{...session.thread,id,...(subagent?{subagent:{...subagent,parentThreadId}}:{})}};
  }
  async metadataSnapshot(knownRevision?:string):Promise<NativeMetadataSnapshot>{
    const snapshot=await readNativeMetadata('snapshot',knownRevision,Date.now());
    return snapshot.sessions!==undefined?{revision:snapshot.revision,sessions:snapshot.sessions}:{revision:snapshot.revision};
  }
  /** One visible session without opening SQLite on the gateway event loop. */
  async find(threadId:string,sessionId?:string):Promise<ZcodeNativeSession|undefined>{
    await this.refreshAliases();
    const aliases=this.aliases();
    const aliasSessionIds:string[]=[];
    for(const [id,alias] of aliases)if(alias===threadId)aliasSessionIds.push(id);
    const session=await readNativeSession(threadId,sessionId,aliasSessionIds);
    return session?this.mapSession(session,aliases):undefined;
  }
  /** Exact mapped thread.id lookup in list order, preserving the hot hit. */
  async findByThreadId(threadId:string):Promise<ZcodeNativeSession|undefined>{
    await this.refreshAliases();
    const key=await zcodeNativeChangeKey();
    const aliases=this.aliases();
    const cached=this.received;
    if(cached&&key!==undefined&&key===cached.key&&!cached.mapped.some(session=>session.thread.status==='running')&&sameAliases(cached.aliases,aliases))
      return cached.mapped.find(session=>session.thread.id===threadId);
    if(isMainThread){
      if(!this.lookupWave){
        const ids=new Set<string>();
        const index=Promise.resolve().then(async()=>{
          this.lookupWave=undefined;
          if(ids.size===1)return;
          const sessions=await this.list();
          await this.refreshAliases();
          if(!sameAliases(aliases,this.aliases()))return;
          const rows=new Map<string,ZcodeNativeSession>();
          for(const session of sessions)if(!rows.has(session.thread.id))rows.set(session.thread.id,session);
          return rows;
        });
        this.lookupWave={ids,index};
      }
      this.lookupWave.ids.add(threadId);
      const rows=await this.lookupWave.index;
      // Missing ids are definitive in the same snapshot, including archived threads.
      if(rows)return rows.get(threadId);
    }
    const candidatesFor=(map:Map<string,string>)=>{
      const ids:string[]=[];
      const seen=new Set<string>();
      for(const [id,alias] of map)if(alias===threadId&&!seen.has(id)){seen.add(id);ids.push(id);}
      if(threadId.startsWith('zcode-')){
        const target=threadId.slice('zcode-'.length);
        const mapped=map.get(target);
        if((!mapped||mapped===threadId)&&!seen.has(target)){seen.add(target);ids.push(target);}
      }
      return ids;
    };
    const sameCandidates=(left:readonly string[],right:readonly string[])=>{
      if(left.length!==right.length)return false;
      const ids=new Set(left);
      return right.every(id=>ids.has(id));
    };
    let candidates=candidatesFor(aliases);
    for(let attempt=0;attempt<2;attempt++){
      if(!candidates.length)return undefined;
      const session=await readNativeSession(threadId,undefined,[],candidates);
      await this.refreshAliases();
      const current=this.aliases();
      const next=candidatesFor(current);
      if(!sameCandidates(candidates,next)){
        if(attempt===1)return undefined;
        candidates=next;
        continue;
      }
      if(!session)return undefined;
      const mapped=this.mapSession(session,current);
      return mapped.thread.id===threadId?mapped:undefined;
    }
    return undefined;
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
  /** Full decoded transcript from the still-valid TTL cache, without a reader
   * call. Callers must resolve thread membership and the event themselves. */
  cachedFullEvents(sessionId:string):GatewayEvent[]|undefined{
    const cached=this.readCache.get(sessionId);
    return cached&&Date.now()-cached.at<readCache.ttlMs?cached.events:undefined;
  }
  /**
   * Expand a few operation cards without decoding the whole transcript. Each
   * requested id names a native part; the Rust reader resolves it to its
   * owning turn inside one read snapshot and converts only those turns, so
   * the first tap on a huge session no longer costs 1.2s and no synchronous
   * SQLite read stays on this path. Anything that cannot be proven
   * (workflow ids, unusual anchors, a declined snapshot) falls back to the
   * cached full read.
   */
  async readEventsByIds(threadId:string,sessionId:string,status:string,eventIds:string[]):Promise<(GatewayEvent|null)[]>{
    return (await this.readEventsByIdsResult(threadId,sessionId,status,eventIds)).events;
  }
  async readEventsByIdsResult(threadId:string,sessionId:string,status:string,eventIds:string[]):Promise<ZcodeEventsByIdsResult>{
    const none=()=>({events:eventIds.map(()=>null),absent:[]});
    if(!threadId.startsWith('zcode-')||!sessionId||!eventIds.length)return none();
    const prefix=`zcode-history:${sessionId}:`,keys=new Map<string,string>();
    for(const eventId of eventIds)if(eventId.startsWith(prefix))keys.set(eventId,eventId.slice(prefix.length));
    if(!keys.size)return none();
    const resolved=new Map<string,GatewayEvent>(),absent=new Set<string>();
    try{
      const targeted=await readZcodeTargetedEvents(threadId,sessionId,status,eventIds);
      if(targeted.sessionMissing)return none();
      for(const event of targeted.events)if(event.eventId&&keys.has(event.eventId))resolved.set(event.eventId,event);
      for(const id of targeted.absent??[])absent.add(id);
    }catch{/* Targeted decode is an optimization; the full read below is exact. */}
    // Only this session's valid keys may trigger the full-read fallback:
    // ids from another session (or without the prefix) resolve to null
    // below and must not widen a mixed request into a full transcript.
    const missing=[...keys.keys()].filter(id=>!resolved.has(id)&&!absent.has(id));
    if(missing.length){
      const full=await this.read(threadId).catch(()=>null);
      for(const event of full?.events||[])if(event.eventId&&keys.has(event.eventId))resolved.set(event.eventId,event);
    }
    return {events:eventIds.map(id=>resolved.get(id)??null),absent:[...absent].filter(id=>!resolved.has(id))};
  }
  /**
   * Recent-search projection (last 200 turns, user/delta events only, last
   * 200 kept) through the ordinary read path: same TTL/fingerprint/worker
   * handling as any window read, under its own cache key. The Rust reader
   * filters when it converts; a declined snapshot or an older reader is
   * filtered after conversion inside readZcodeNativeEvents, so there is
   * only ever one decode of the snapshot.
   */
  async recentSearchEvents(threadId:string):Promise<GatewayEvent[]>{
    const full=await this.read(threadId,{count:200,recentSearch:true});
    return full?.events||[];
  }
  async read(id:string,window?:ZcodeReadWindow):Promise<(ZcodeNativeSession&{events:GatewayEvent[]})|null>{
    if(!id.startsWith('zcode-'))return null;
    const session=(await this.list()).find(session=>session.thread.id===id);if(!session)return null;
    // A page read and a full read are different projections of the same rows;
    // keying the cache by session alone let the shorter one answer the longer.
    const key=window?`${session.sessionId}|${window.recentSearch?'r':''}${window.turns!==undefined?'t'+window.turns:'c'+window.count}`:session.sessionId;
    const cached=this.readCache.get(key);
    if(cached&&Date.now()-cached.at<readCache.ttlMs)return {...session,events:cached.events};
    // The fingerprint is an aggregate over every table the decode reads — four
    // synchronous queries, measured at 67ms on a 1.6GB native store, paid on the
    // gateway's event loop for every poll of an open transcript (and a retry
    // there slept 150ms on BUSY). It now runs on the history worker's lane, in
    // front of the decode it describes, and answers "unchanged" without
    // shipping the events back.
    const read=async(known:string|undefined)=>{
      if(!isMainThread)return readZcodeNativeEvents(session.sessionId,id,session.thread.status,window,known);
      const {historyWorkerCall}=await import('./historyWorkers.js');
      return historyWorkerCall<ZcodeNativeEventsSnapshot>('readZcodeNativeEvents',[session.sessionId,id,session.thread.status,window,known]);
    };
    let snapshot=await read(cached?.fingerprint);
    // Only a non-empty matching fingerprint confirms the cached decode. A
    // vanished store or a deleted session row also comes back without events,
    // and neither may serve the old transcript.
    if(snapshot.unchanged){
      // Re-confirmed, not re-decoded: take the confirmation time so the next
      // poll inside the ttl answers without paying the aggregate again. The
      // entry is looked up again because a concurrent read may have replaced
      // it while this one was in flight — the newer decode always wins.
      const current=this.readCache.get(key);
      if(current){
        if(current===cached)current.at=Date.now();
        return {...session,events:current.events};
      }
      if(cached)return {...session,events:cached.events};
    }
    if(!snapshot.events)snapshot=await read(undefined);
    const events=snapshot.events??[];
    if(events.length){
      this.readCache.set(key,{fingerprint:snapshot.fingerprint,events,at:Date.now()});
      while(this.readCache.size>24){const oldest=this.readCache.keys().next().value;if(oldest===undefined||oldest===key)break;this.readCache.delete(oldest);}
    }else{
      // The session (or its whole store) is gone: the cached transcript must
      // not outlive the rows it was decoded from.
      this.readCache.delete(key);
    }
    return {...session,events};
  }
  /** The newest native error text for a session; one indexed lookup, no transcript decode. */
  async failureReason(sessionId:string):Promise<string>{
    const file=nativeFile();
    try{
      const reason=await rustRead<unknown>('zcode',{action:'failure_reason',file,sessionId});
      return typeof reason==='string'?reason:'';
    }catch{return '';}
  }
}

/** How long a decoded transcript may be re-served while the session keeps
 * writing rows. The chat's live deltas arrive over the websocket stream; the
 * REST history is hydration, so a couple of seconds of staleness is invisible
 * — and it keeps actively-writing sessions from re-decoding megabytes per poll,
 * which stalled the shared history lane and hung the phone's session refresh. */
export const readCache={ttlMs:2500};
// Large transcripts are decoded on the existing history workers, never the gateway event loop.
// `knownFingerprint` turns the call into a cheap confirmation: the worker returns
// `unchanged` (and no events) only when a non-empty fingerprint still matches.
// A missing store or session row returns empty events, never that confirmation.
export async function readZcodeNativeEvents(sessionId:string,id:string,status:string,window?:ZcodeReadWindow,knownFingerprint?:string):Promise<ZcodeNativeEventsSnapshot>{
  const file=nativeFile();
  // Converted events and JS-only file/workflow data share the chunk stream.
  // Unrepresentable snapshots stream raw rows from that same transaction.
  let messages:NativeRow[]=[],parts:NativeRow[]=[],todos:NativeRow[]=[],converted:GatewayEvent[]=[];
  const deferred:unknown[]=[],deferredWorkflow:unknown[]=[];
  let workflow=[] as NonNullable<ZcodeNativeHistoryExtras['workflow']>;
  let chunkError:string|undefined;
  const onChunk=(chunk:unknown)=>{
    if(chunkError)return;
    if(!Array.isArray(chunk)){chunkError='ZCode 原生历史分块格式无效';return;}
    for(const entry of chunk){
      if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=='string'){chunkError='ZCode 原生历史分块条目无效';return;}
      const [kind,payload]=entry;
      if(kind==='e'){
        if(!payload||typeof payload!=='object'||Array.isArray(payload)){chunkError='ZCode 原生事件分块无效';return;}
        converted.push(payload as GatewayEvent);
        continue;
      }
      if(kind==='deferred'){deferred.push(payload);continue;}
      if(kind==='deferredWorkflow'){deferredWorkflow.push(payload);continue;}
      if(kind==='wr'){
        if(!payload||typeof payload!=='object'||Array.isArray(payload)){chunkError='ZCode 工作流运行记录无效';return;}
        const row=payload as NativeRow;
        workflow.push({runId:String(row.id),name:typeof row.name==='string'?row.name:undefined,status:typeof row.status==='string'?row.status:undefined,events:[]});
        continue;
      }
      if(kind==='we'){
        if(!Array.isArray(payload)||payload.length!==2){chunkError='ZCode 工作流事件条目无效';return;}
        const [index,row]=payload;
        const target=typeof index==='number'?workflow[index]:undefined;
        if(!target||!row||typeof row!=='object'||Array.isArray(row)){chunkError='ZCode 工作流事件记录无效';return;}
        const value=row as NativeRow;
        target.events.push({id:value.id,sequence:value.sequence,type:String(value.type),payloadJson:String(value.payload_json),timeCreated:value.time_created});
        continue;
      }
      if(kind!=='m'&&kind!=='p'&&kind!=='t'){chunkError='ZCode 原生历史分块类型无效';return;}
      if(!payload||typeof payload!=='object'||Array.isArray(payload)){chunkError='ZCode 原生历史记录无效';return;}
      if(kind==='m')messages.push(payload as NativeRow);
      else if(kind==='p')parts.push(payload as NativeRow);
      else todos.push(payload as NativeRow);
    }
  };
  type NativeEventsResult={fingerprint?:unknown;session?:unknown;unchanged?:unknown;error?:unknown;converted?:unknown};
  const request=async():Promise<NativeEventsResult|null>=>{
    messages=[];parts=[];todos=[];converted=[];workflow=[];chunkError=undefined;
    let response:unknown;
    try{
      response=await rustRead<unknown>('zcode',{
        action:'native_events',file,sessionId,status,threadId:id,
        ...(window!==undefined?{window}:{}),
        ...(window?.recentSearch?{recentSearch:true}:{}),
        ...(knownFingerprint!==undefined?{knownFingerprint}:{}),
      },onChunk);
    }catch(error){
      if(chunkError)throw Error(chunkError);
      if(await nativeStoreMissing(file))return null;
      throw error;
    }
    if(chunkError)throw Error(chunkError);
    if(!response||typeof response!=='object'||Array.isArray(response)){
      if(await nativeStoreMissing(file))return null;
      throw Error('ZCode 原生历史读取失败');
    }
    const result=response as NativeEventsResult;
    if(result.error!==undefined){
      if(await nativeStoreMissing(file))return null;
      throw Error(typeof result.error==='string'?result.error:'ZCode 原生历史读取失败');
    }
    return result;
  };
  const fingerprintOf=(result:NativeEventsResult)=>typeof result.fingerprint==='string'?result.fingerprint:'';
  const result=await request();
  if(result===null)return {fingerprint:'',events:[]};
  if(result.unchanged===true)return {fingerprint:fingerprintOf(result),unchanged:true};
  if(result.session===null||result.session===undefined)return {fingerprint:fingerprintOf(result),events:[]};
  if(typeof result.session!=='object'||Array.isArray(result.session))throw Error('ZCode 原生历史会话数据无效');
  if(result.converted===true){
    let events=converted;
    if(deferred.length||deferredWorkflow.length){
      events=await applyZcodeDeferredEvents(events,deferred,deferredWorkflow,id,result.session as NativeRow);
    }
    if(window?.recentSearch)events=events.filter(event=>event.type==='user.message'||event.type==='message.delta').slice(-200);
    return {fingerprint:fingerprintOf(result),events};
  }
  rustCount('zcode','fallback');
  let events=await zcodeEvents(id,{...(result.session as NativeRow),status},messages,parts,{todos,workflow});
  if(window?.recentSearch)events=events.filter(event=>event.type==='user.message'||event.type==='message.delta').slice(-200);
  return {fingerprint:fingerprintOf(result),events};
}

type ZcodeTargetedSnapshot={events:GatewayEvent[];sessionMissing?:boolean;absent?:string[]};
export type ZcodeEventsByIdsResult={events:(GatewayEvent|null)[];absent:string[]};
/** One targeted by-id read through the Rust reader. The reader resolves the
 * requested parts to their owning turns inside its single read transaction
 * and streams back only matching converted events, so a small expansion
 * request never widens into a full transcript here. A declined snapshot
 * resolves nothing, and the caller keeps its cached full-read fallback.
 * `sessionMissing` preserves the old targeted path's early exit when the
 * native session row is gone. */
async function readZcodeTargetedEvents(threadId:string,sessionId:string,status:string,eventIds:string[]):Promise<ZcodeTargetedSnapshot>{
  const file=nativeFile();
  const wanted=new Set(eventIds),events:GatewayEvent[]=[];
  let chunkError:string|undefined;
  const onChunk=(chunk:unknown)=>{
    if(chunkError)return;
    if(!Array.isArray(chunk)){chunkError='ZCode 原生历史分块格式无效';return;}
    for(const entry of chunk){
      if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=='string'){chunkError='ZCode 原生历史分块条目无效';return;}
      const [kind,payload]=entry;
      if(kind==='e'){
        if(!payload||typeof payload!=='object'||Array.isArray(payload)){chunkError='ZCode 原生事件分块无效';return;}
        // Keep only requested ids even if a reader streams a wider
        // conversion: what is retained stays bounded by the request either way.
        const eventId=(payload as GatewayEvent).eventId;
        if(typeof eventId==='string'&&wanted.has(eventId))events.push(payload as GatewayEvent);
        continue;
      }
      chunkError='ZCode 原生历史分块类型无效';return;
    }
  };
  let response:unknown;
  try{
    response=await rustRead<unknown>('zcode',{action:'native_events',file,sessionId,status,threadId,eventIds},onChunk);
  }catch(error){
    if(chunkError)throw Error(chunkError);
    if(await nativeStoreMissing(file))return {events:[]};
    throw error;
  }
  if(chunkError)throw Error(chunkError);
  if(!response||typeof response!=='object'||Array.isArray(response)){
    if(await nativeStoreMissing(file))return {events:[]};
    throw Error('ZCode 原生历史读取失败');
  }
  const result=response as {session?:unknown;converted?:unknown;error?:unknown;absent?:unknown};
  if(result.error!==undefined){
    if(await nativeStoreMissing(file))return {events:[]};
    throw Error(typeof result.error==='string'?result.error:'ZCode 原生历史读取失败');
  }
  if(result.session===null)return {events:[],sessionMissing:true};
  if(typeof result.session!=='object'||Array.isArray(result.session))throw Error('ZCode 原生历史会话数据无效');
  const absent=Array.isArray(result.absent)?result.absent.filter((id):id is string=>typeof id==='string'):undefined;
  if(result.converted===true)return absent?{events,absent}:{events};
  return {events:[]};
}

export const zcodeNativeSessions=new ZcodeNativeSessions();
export async function readZcodeEventsByIds(threadId:string,sessionId:string,status:string,eventIds:string[],detail?:boolean){
  return detail
    ?zcodeNativeSessions.readEventsByIdsResult(threadId,sessionId,status,eventIds)
    :zcodeNativeSessions.readEventsByIds(threadId,sessionId,status,eventIds);
}
export async function readZcodeNativeMetadata(knownRevision?:string,mode:'snapshot'|'delta'='snapshot'){return readNativeMetadata(mode,knownRevision,Date.now());}

export async function watchZcodeSessions(store:StateStore,hub:EventHub,owned:(id:string)=>boolean){
  const {lookupStoreThread}=await import('./stateStore.js');
  const aliasProvider=sessionAliasProvider(store,'zcode-');
  zcodeNativeSessions.setAliasesAsync(aliasProvider);
  let previous=new Map<string,ZcodeNativeSession>(),lastSnapshot:ZcodeNativeSession[]|undefined,running=false,closed=false;
  // A revision first seen while the gateway owned this thread must still be
  // processed after ownership releases. The native store may not change again,
  // and list() can keep returning the same snapshot object, so hold these ids
  // until a synchronization actually handles them.
  const ownedPending=new Set<string>();
  // Completion timestamps already reported for a thread. The DB heuristic can
  // read a live turn's quiet stretch as idle, which breaks the status flip
  // below for long turns and silently swallowed turn.completed — no unread on
  // the phone. The assistant row's completion time is an exact per-turn end
  // marker, so completion is published whenever it advances past what the
  // gateway has recorded, regardless of what the status heuristic said.
  const reportedCompletion=new Map<string,number>();
  // Remember unresolved recovery across ticks even if upsertThread already
  // mirrored the new status and the completion transaction then failed.
  const recovering=new Set<string>();
  // Native ids whose meta-change notification is still owed after an
  // uncertain batch outcome (a lost ack may hide a commit). Populated only
  // when a batch attempt fails ambiguously; a later tick republishes from
  // here even though the durable compare then reports no change. Normal
  // ticks notify strictly from the changed ids Rust returned.
  const metaNotifyPending=new Set<string>();
  const synchronize=async()=>{
    if(running||closed)return;running=true;
    try{
      const snapshot=await zcodeNativeSessions.list();
      if(closed)return;
      if(snapshot===lastSnapshot&&![...ownedPending].some(key=>{
        const row=previous.get(key);
        return row&&!owned(row.thread.id)&&!store.isThreadHidden(row.thread.id);
      }))return;
      const current=new Map(snapshot.map(session=>[session.sessionId,session]));
      const processedOwned=new Set<string>();
      // Resolve persisted completion times for recovery in one native read.
      const recoveryIds:string[]=[];
      for(const [nativeId,session] of current){
        const old=previous.get(nativeId),id=session.thread.id;
        if(owned(id)||store.isThreadHidden(id)||(!ownedPending.has(nativeId)&&old?.revision===session.revision))continue;
        if(session.thread.status!=='completed'||!(session.completedAt>0))continue;
        if(reportedCompletion.has(id))continue;
        if(!old&&!ownedPending.has(nativeId)){
          const saved=lookupStoreThread(store,id);
          if(saved?.status==='completed'&&Date.parse(saved.updatedAt)>=session.completedAt)continue;
        }
        recoveryIds.push(id);
      }
      const storedCompletions=recoveryIds.length
        ?(await store.threadReadStates(recoveryIds)).completions
        :new Map<string,{completedAt:number;unreadSeen:boolean}>();
      if(closed)return;
      // Batch-sync session/model/effort for every changed candidate in one
      // ordered Rust transaction. Eligibility (closed/owned/hidden) is
      // judged inside StateStore after the ordered-save wait; absent
      // model/effort preserve durable values, and only actually-changed
      // ids come back.
      const metaCandidates:{id:string;session:string;model?:string;effort?:string}[]=[];
      for(const [nativeId,session] of current){
        const old=previous.get(nativeId),id=session.thread.id;
        if(owned(id)||store.isThreadHidden(id)||(!ownedPending.has(nativeId)&&old?.revision===session.revision))continue;
        metaCandidates.push({id,session:nativeId,...(session.model?{model:session.model}:{}),...(session.effort?{effort:session.effort}:{})});
      }
      const metaChangedIds=new Set<string>();
      if(metaCandidates.length){
        try{
          for(const id of await store.mergeAgentSessionMetaBatch(metaCandidates,candidateId=>!closed&&!owned(candidateId)&&!store.isThreadHidden(candidateId)))metaChangedIds.add(id);
        }catch(error){
          for(const candidate of metaCandidates)metaNotifyPending.add(candidate.session);
          throw error;
        }
      }
      if(closed)return;
      const reports:(()=>Promise<void>)[]=[];
      let slice=performance.now();
      for(const [nativeId,session] of current){
        // SQLite commits and an already-resolved await don't yield to sockets.
        if(performance.now()-slice>=10){
          await new Promise<void>(resolve=>setImmediate(resolve));
          if(closed)return;
          slice=performance.now();
        }
        const old=previous.get(nativeId),id=session.thread.id;
        // Accounting survives gateway dismissal and native history cleanup.
        if(!old||old.thread.title!==session.thread.title||old.thread.subagent?.parentThreadId!==session.thread.subagent?.parentThreadId)
          store.sessionUsage?.observeThread(session.thread);
        const usageChanged=session.tokens&&(!old||old.thread.updatedAt!==session.thread.updatedAt||
          ['input','cached','output','reasoning','total'].some(key=>old.tokens?.[key]!==session.tokens?.[key]))
          &&store.sessionUsage?.record(id,session.tokens,session.thread.updatedAt);
        if(owned(id)){
          if(old?.revision!==session.revision)ownedPending.add(nativeId);
          continue;
        }
        if(store.isThreadHidden(id))continue;
        const pendingOwned=ownedPending.has(nativeId);
        if(pendingOwned)processedOwned.add(nativeId);
        if(old?.revision===session.revision&&!pendingOwned){
          if(usageChanged)hub.publish({type:'usage.updated',threadId:id},false);
          continue;
        }
        const metaChanged=metaChangedIds.has(id)||metaNotifyPending.has(nativeId);
        // A fresh watcher has no revision baseline. Compare the persisted
        // projection before writing; restarting is not a new conversation turn.
        const saved=lookupStoreThread(store,id),next=session.thread,child=next.subagent;
        // upsertThread mutates saved in place. Capture the previous projection
        // first: an older read receipt does not mean this turn just ended.
        // A run that owned the thread already wrote its completed status; if
        // that save covers the native completion, its own turn.completed is
        // authoritative and a release-time replay must not publish it twice.
        const mirroredByStore=!!saved&&saved.status==='completed'&&Date.parse(saved.updatedAt)>=session.completedAt;
        const alreadyMirrored=!old&&mirroredByStore;
        const changed=!saved||saved.updatedAt<next.updatedAt||saved.status!==next.status||
          saved.title!==next.title||saved.projectPath!==next.projectPath||
          child&&(child.parentThreadId!==saved.subagent?.parentThreadId||child.role!==saved.subagent?.role);
        if(changed)await store.upsertThread(next,next);
        if(closed)return;
        const revisionChanged=!old||old.revision!==session.revision;
        if(revisionChanged||changed||metaChanged||next.status==='running'){
          hub.publish({type:'thread.history.changed',threadId:id},false);
          hub.publish({type:'usage.updated',threadId:id},false);
        }else if(usageChanged)hub.publish({type:'usage.updated',threadId:id},false);
        metaNotifyPending.delete(nativeId);
        const live=old?.thread.status==='running'&&['completed','interrupted','error'].includes(next.status);
        if(pendingOwned&&next.status==='completed'&&session.completedAt>0&&mirroredByStore){
          reportedCompletion.set(id,Math.max(reportedCompletion.get(id)??0,storedCompletions.get(id)?.completedAt??0,session.completedAt));
          continue;
        }
        if(!live){
          if(next.status!=='completed'||!(session.completedAt>0))continue;
          const last=reportedCompletion.get(id)??storedCompletions.get(id)?.completedAt??0;
          if(!old&&!pendingOwned&&!recovering.has(nativeId)&&(alreadyMirrored||(!last&&!saved))){
            reportedCompletion.set(id,Math.max(last,session.completedAt));
            continue;
          }
          if(session.completedAt<=last){reportedCompletion.set(id,last);continue;}
          recovering.add(nativeId);
        }else if(session.completedAt>0){
          const last=reportedCompletion.get(id)??storedCompletions.get(id)?.completedAt??0;
          if(session.completedAt<=last){reportedCompletion.set(id,last);continue;}
          recovering.add(nativeId);
        }
        const failure=next.status==='error'?await zcodeNativeSessions.failureReason(nativeId):'';
        reports.push(async()=>{
          const advanced=session.completedAt?await store.recordNativeCompletion(id,session.completedAt):false;
          if(closed)return;
          if(live||advanced){
            hub.publish({type:'turn.completed',threadId:id,status:next.status,
              createdAt:live?next.updatedAt:iso(session.completedAt),
              ...(failure?{text:String(failure).slice(0,2000)}:{})},false);
          }
          if(session.completedAt)reportedCompletion.set(id,Math.max(reportedCompletion.get(id)??0,session.completedAt));
          recovering.delete(nativeId);
          // Retrying a failed sibling must not publish this transition again.
          previous.set(nativeId,session);
        });
      }
      if(closed)return;
      let failed:PromiseRejectedResult|undefined;
      for(let i=0;i<reports.length;i+=256){
        const outcomes=await Promise.allSettled(reports.slice(i,i+256).map(report=>report()));
        if(closed)return;
        failed??=outcomes.find((result):result is PromiseRejectedResult=>result.status==='rejected');
      }
      if(failed)throw failed.reason;
      for(const nativeId of ownedPending){
        if(!current.has(nativeId)||processedOwned.has(nativeId))ownedPending.delete(nativeId);
      }
      for(const id of recovering)if(!current.has(id))recovering.delete(id);
      for(const nativeId of metaNotifyPending)if(!current.has(nativeId))metaNotifyPending.delete(nativeId);
      for(const [nativeId,session] of previous)if(!current.has(nativeId)&&!owned(session.thread.id))hub.publish({type:'thread.history.changed',threadId:session.thread.id},false);
      previous=current;
      lastSnapshot=snapshot;
    }catch(error){console.warn('ZCode session synchronization failed:',(error as Error).message);}
    finally{running=false;}
  };
  // The tick stays at 1s because it is the fallback that catches a replaced
  // database, a first appearance and a status that expires on a timer; the
  // unchanged case short-circuits on a file stat inside list(), so an idle
  // native store no longer wakes the metadata worker every second.
  await synchronize();const timer=setInterval(()=>void synchronize(),1000);timer.unref();
  return async()=>{
    closed=true;
    clearInterval(timer);
    if(zcodeNativeSessions.invalidateAliasRefresh(aliasProvider))zcodeNativeSessions.close();
  };
}
