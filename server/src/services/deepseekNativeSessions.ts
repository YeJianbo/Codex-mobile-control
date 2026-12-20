import {randomUUID} from 'node:crypto';
import {writeFile,unlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {rustRead} from './rustRead.js';
import {appHome} from './paths.js';
import {watch} from 'chokidar';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';
import type {CodexGoal} from './codexGoals.js';
import {NativeSessionAliases,sessionAliasProvider} from './nativeSessionAliases.js';

export function deepseekGoal(value:any):CodexGoal|undefined{
  const goal=value?.goal??value;
  if(!goal||typeof goal.objective!=='string'||goal.phase==='complete')return;
  return {objective:goal.objective,status:goal.phase,goalId:goal.id,tokensUsed:0,tokenBudget:null,
    createdAtMs:value.createdAt,updatedAtMs:value.updatedAt};
}

export type DeepseekSessionTokens={input:number|null;cached:number|null;output:number|null;reasoning:number|null;total:number|null;
  context:number|null;contextWindow:number|null;contextState:'reported'|'awaiting_usage'|'unavailable'};
type NativeSession={sessionId:string;file:string;revision:string;thread:ThreadRecord;events:GatewayEvent[];model?:string;effort?:string;tokens?:DeepseekSessionTokens|null};
/** A page of the native transcript. DSH appends one row per streamed step and
 * resolves overlapping snapshots by row order, so a page can start at a
 * turn/start row and still produce exactly the same tail events as a full read.
 * Header-only values (title, goal, model, tokens) are scanned separately. */
export type DeepseekReadWindow={turns?:number};
type DeepseekOverrides={
  title?:string;firstText?:string;model?:string;effort?:string;goal?:CodexGoal;status?:ThreadRecord['status'];
  tokens?:DeepseekSessionTokens|null;updated?:number;
  descriptor?:{label?:string;provider?:string;model?:string;effort?:string};
};
const nativeHome=()=>process.env.DSH_HOME||path.join(os.homedir(),'.dsh');

export const deepseekAttachmentsRoot=()=>path.join(nativeHome(),'attachments');
export type DeepseekHistoryAttachment={path:string;projectedPath:string;mediaType?:string;name:string};
type DeepseekHistoryAttachmentRow={found?:boolean;path?:string;name?:string;mediaType?:string|null};
function selectDeepseekConversationTurns(events:GatewayEvent[],turns:number):GatewayEvent[]{
  let remaining=turns;
  for(let i=events.length-1;i>=0;i--)if(events[i].type==='user.message'&&--remaining===0)return events.slice(i);
  return events;
}
function selectDeepseekEventsByIds(events:GatewayEvent[],eventIds:string[]):(GatewayEvent|null)[]{
  const byId=new Map(events.map(event=>[event.eventId,event]));
  return eventIds.map(id=>byId.get(id)??null);
}
function selectDeepseekRecentEvents(events:GatewayEvent[]):GatewayEvent[]{
  return events.filter(event=>event.type==='user.message'||event.type==='message.delta').slice(-200);
}
function selectDeepseekOutputSourceEvent(events:GatewayEvent[],eventId:string):GatewayEvent|null{
  const index=events.findIndex(event=>event.eventId===eventId);
  const direct=events[index];
  if(!direct)return null;
  if(direct.type!=='message.delta')return direct;
  let text=typeof direct.text==='string'?direct.text:'';
  for(let next=index+1;next<events.length;next++){
    const event=events[next];
    if(event.type!=='message.delta'||event.itemId!==direct.itemId)break;
    const value=typeof event.text==='string'?event.text:'';
    if((event as {textComplete?:unknown}).textComplete||(event as {textSnapshot?:unknown}).textSnapshot)text=value;
    else text+=value;
  }
  return {...direct,text};
}
// DSH stores native images content-addressed as sha256:<hex64> under
// attachments/v1/objects/<hex[0:2]>/<hex>. The object filename carries no
// extension, so the projected path appends one from the media type: clients
// gate the gallery on it, and the history-image resolver strips it again.
// A missing object is skipped instead of projecting a broken image.
const deepseekImageExt=(mediaType:unknown)=>mediaType==='image/png'?'.png':mediaType==='image/gif'?'.gif':mediaType==='image/webp'?'.webp':mediaType==='image/jpeg'||mediaType==='image/jpg'?'.jpg':'.png';
const deepseekHasImageExt=(value:string)=>['.png','.jpg','.jpeg','.gif','.webp','.avif'].some(ext=>value.toLowerCase().endsWith(ext));
const deepseekProjectedAttachmentPath=(basePath:string,mediaType:unknown)=>deepseekHasImageExt(basePath)?basePath:basePath+deepseekImageExt(mediaType);
const deepseekAbortError=()=>new DOMException('历史读取已取消','AbortError');
function throwIfDeepseekAborted(signal?:AbortSignal){if(signal?.aborted)throw deepseekAbortError();}
function abortableDeepseek<T>(promise:Promise<T>,signal?:AbortSignal):Promise<T>{
  if(!signal)return promise;
  if(signal.aborted)return Promise.reject(deepseekAbortError());
  return new Promise((resolve,reject)=>{
    const onAbort=()=>{signal.removeEventListener('abort',onAbort);reject(deepseekAbortError());};
    signal.addEventListener('abort',onAbort,{once:true});
    promise.then(value=>{signal.removeEventListener('abort',onAbort);resolve(value);},error=>{signal.removeEventListener('abort',onAbort);reject(error);});
  });
}
const deepseekHistoryUnavailable=(message='DeepSeek 历史读取失败')=>Object.assign(Error(message),{statusCode:503});
function isDeepseekEvent(value:unknown):value is GatewayEvent{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const event=value as {eventId?:unknown;type?:unknown};
  return typeof event.eventId==='string'&&event.eventId.length>0&&typeof event.type==='string'&&event.type.length>0;
}
function isDeepseekSessionResult(value:unknown):value is NativeSession{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const session=value as {sessionId?:unknown;file?:unknown;revision?:unknown;thread?:unknown;events?:unknown};
  if(typeof session.sessionId!=='string'||!session.sessionId||typeof session.file!=='string'||!session.file||typeof session.revision!=='string')return false;
  if(!session.thread||typeof session.thread!=='object'||Array.isArray(session.thread))return false;
  const thread=session.thread as Record<string,unknown>;
  if(typeof thread.id!=='string'||typeof thread.title!=='string'||typeof thread.status!=='string'||typeof thread.createdAt!=='string'||typeof thread.updatedAt!=='string')return false;
  return Array.isArray(session.events)&&session.events.every(isDeepseekEvent);
}
function deepseekSelectedEvents(value:unknown):GatewayEvent[]{
  if(!value||typeof value!=='object'||Array.isArray(value))throw deepseekHistoryUnavailable();
  const result=value as {selected?:unknown;events?:unknown};
  if(result.selected!==true||!Array.isArray(result.events))throw deepseekHistoryUnavailable();
  const events:GatewayEvent[]=[];
  for(const event of result.events){
    if(!isDeepseekEvent(event))throw deepseekHistoryUnavailable();
    events.push(event);
  }
  return events;
}
function deepseekSelectedEventsByIds(value:unknown,count:number):Array<GatewayEvent|null>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw deepseekHistoryUnavailable();
  const result=value as {selected?:unknown;events?:unknown};
  if(result.selected!==true||!Array.isArray(result.events)||result.events.length!==count)throw deepseekHistoryUnavailable();
  const events:Array<GatewayEvent|null>=[];
  for(const event of result.events){
    if(event===null){events.push(null);continue;}
    if(!isDeepseekEvent(event))throw deepseekHistoryUnavailable();
    events.push(event);
  }
  return events;
}
function deepseekOutputSourceEvent(value:unknown):GatewayEvent|null{
  if(!value||typeof value!=='object'||Array.isArray(value)||!Object.prototype.hasOwnProperty.call(value,'event'))throw deepseekHistoryUnavailable();
  const result=value as {resolved?:unknown;event?:unknown};
  if(result.resolved!==true)throw deepseekHistoryUnavailable();
  const event=result.event;
  if(event===null)return null;
  if(!isDeepseekEvent(event))throw deepseekHistoryUnavailable();
  return event;
}
function deepseekOverridesInput(overrides?:DeepseekOverrides):{[key:string]:unknown}|undefined{
  if(!overrides)return undefined;
  const payload:{[key:string]:unknown}={...overrides};
  if(Object.prototype.hasOwnProperty.call(overrides,'tokens'))payload.tokens=overrides.tokens??null;
  return payload;
}
export const deepseekAssistantItemId=(sessionId:string,turn:number,step:number)=>`deepseek-assistant:${sessionId}:${turn}:${step}`;

const PROJECT_ROWS_FRAME_LIMIT=8*1024*1024;
export async function projectDeepseekSessionRows(rows:any[],file:string,revision:string,modified:number,metadataOnly=false,overrides?:DeepseekOverrides):Promise<NativeSession|null> {
  const input:{[key:string]:unknown}={action:'project_rows',file,revision,modified,metadataOnly,home:nativeHome()};
  const overridesPayload=deepseekOverridesInput(overrides);
  if(overridesPayload)input.overrides=overridesPayload;
  const encoded=JSON.stringify(rows);
  let rowsFile:string|undefined;
  try{
    if(Buffer.byteLength(encoded,'utf8')>PROJECT_ROWS_FRAME_LIMIT){
      // Oversized in-memory snapshots bypass the single RPC frame limit without
      // reading the session file again; Rust reads exactly these rows once.
      rowsFile=path.join(os.tmpdir(),`cmc-dsh-project-${process.pid}-${randomUUID()}.json`);
      await writeFile(rowsFile,encoded,{encoding:'utf8',mode:0o600,flag:'wx'});
      input.rowsFile=rowsFile;
    }else input.rows=rows;
    // The deepseek_session events stream is reassembled from its chunk sink,
    // including rowPart splits for replies larger than the 16 MiB frame cap.
    const events:GatewayEvent[]=[];
    const result=await rustRead<NativeSession|null>('deepseek_session',input,chunk=>{
      for(const row of chunk)events.push(row as GatewayEvent);
    });
    if(result===undefined)throw deepseekHistoryUnavailable('DeepSeek 会话投影失败');
    if(result&&events.length)result.events=events;
    if(result!==null&&!isDeepseekSessionResult(result))throw deepseekHistoryUnavailable('DeepSeek 会话投影失败');
    return result;
  }finally{
    if(rowsFile)await unlink(rowsFile).catch(()=>{});
  }
}

export async function readDeepSeekNativeSession(file:string,revision:string,modified:number,metadataOnly=false,
  window?:DeepseekReadWindow,overrides?:DeepseekOverrides):Promise<NativeSession|null>{
  if(window?.turns!==undefined&&(typeof window.turns!=='number'||!Number.isFinite(window.turns)))
    throw Error('DeepSeek 会话读取窗口无效');
  const input:{[key:string]:unknown}={file,revision,modified,metadataOnly,home:nativeHome()};
  if(window?.turns!==undefined)input.window={turns:window.turns};
  const overridesPayload=deepseekOverridesInput(overrides);
  if(overridesPayload)input.overrides=overridesPayload;
  const result=await rustRead<NativeSession|null>('deepseek_session',input);
  if(result===undefined)throw deepseekHistoryUnavailable('DeepSeek 原生会话读取失败');
  if(result!==null&&!isDeepseekSessionResult(result))throw deepseekHistoryUnavailable('DeepSeek 原生会话读取失败');
  return result;
}

function historyBytes(session:NativeSession):number{
  let text=0;
  for(const event of session.events){
    for(const key of ['text','detail','toolDetails'] as const){
      const value=(event as unknown as Record<string,unknown>)[key];
      if(typeof value==='string')text+=value.length;
    }
  }
  return text*2+session.events.length*512+4096;
}

type DshEntry=[file:string,size:number,mtimeMs:number,setupOnly:boolean];
type DshFileCache={revision:string;session:NativeSession|null;setupOnly?:boolean};
type DshDirectoryScan={status:'found';entry:DshEntry}|{status:'empty'|'missing'|'error'|'invalid'};
type DshFileUpdate={file:string;cached:DshFileCache};
type DshStagedDirectory={directory:string;result:DshDirectoryScan;present:Set<string>;updates:DshFileUpdate[];session:NativeSession|null};
type DshScanStaging={directories:DshStagedDirectory[]};
const DIRECTORY_SCAN_BATCH=64;
type SummaryEntry={file:string;revision:string;session:NativeSession};
type SummaryRevision={file:string;revision:string};
type SummaryRow={kind?:string;file?:string;revision?:string;session?:NativeSession};
let summaryWriteSeq=0;
export class DeepSeekNativeSessions {
  private files=new Map<string,DshFileCache>();
  private sessions=new Map<string,NativeSession>();
  private readonly aliasState=new NativeSessionAliases();
  private reading?:Promise<void>;
  private readingGeneration?:number;
  private dirtyGeneration=0;
  private scannedAt=0;
  // Page-sized histories are cheap; a full history only when it fits the same
  // 8MB budget the old single-slot cache used. Keep a few pages warm so
  // re-opening a conversation or showing two of them does not re-read the file.
  private readonly histories=new Map<string,{session:NativeSession;bytes:number}>();
  private readonly historyReads=new Map<string,Promise<NativeSession|null>>();
  private readonly dirtyDirectories=new Set<string>();
  // Persisted metadata summaries: a gateway restart re-uses the previous
  // sidebar scan (title, model, status, tokens, turn markers) instead of
  // re-decoding every native transcript. Entries are keyed by the file
  // identity already used as `revision`, validated against the source root;
  // any changed or unknown file falls through to the normal decode.
  private summariesLoaded=false;
  private summariesAt=0;
  private summariesDirty=false;
  private summariesRebuild=false;
  private summaryGeneration=0;
  private summaryInvalidation=0;
  private summarySave?:Promise<void>;
  private readonly dirtySummaries=new Set<string>();
  private readonly dirtySummaryVersions=new Map<string,number>();
  private summariesTimer?:NodeJS.Timeout;
  private readonly summaryCacheFile=path.join(appHome(),'cache','deepseek-native-summaries-v2.json');
  constructor(private root=path.join(nativeHome(),'sessions')){}
  private aliases():Map<string,string>{return this.aliasState.current();}
  setAliases(build:()=>Map<string,string>){this.aliasState.setAliases(build);}
  setAliasesAsync(build:()=>Promise<Map<string,string>>){this.aliasState.setAliasesAsync(build);}
  invalidateAliasRefresh(owner:()=>Promise<Map<string,string>>){this.aliasState.invalidateRefresh(owner);}
  private refreshAliases():Promise<void>{return this.aliasState.refresh();}
  invalidate(file?:string){
    if(file){this.dirtyDirectories.add(path.dirname(file));this.dirtyGeneration++;}
    else this.scannedAt=0;
  }
  private markSummaryDirty(file?:string){
    const version=++this.summaryGeneration;
    this.summariesDirty=true;
    if(file){this.dirtySummaries.add(file);this.dirtySummaryVersions.set(file,version);}
  }
  private markSummariesInvalid(){
    this.summaryGeneration++;this.summaryInvalidation++;
    this.summariesDirty=true;
    this.summariesRebuild=true;
  }
  private materialize(session:NativeSession,aliases:Map<string,string>):NativeSession {
    const id=aliases.get(session.sessionId)||session.thread.id;
    const subagent=session.thread.subagent,rawParent=subagent?.parentThreadId;
    // A parent that the gateway already tracks under its own thread id must not
    // point at the alias key, or the child looks orphaned in the sidebar.
    const parentThreadId=rawParent?aliases.get(rawParent.slice('deepseek-'.length))||rawParent:undefined;
    const thread={...session.thread,id,...(subagent?{subagent:{...subagent,...(parentThreadId?{parentThreadId}:{})}}:{})};
    return id===session.thread.id&&thread.subagent?.parentThreadId===rawParent?session:{...session,thread,events:session.events.map(event=>({...event,threadId:id}))};
  }
  private async refresh(){
    // Coalesce in-flight scans; follow at most one newly dirty round per call
    // so continuous watcher updates cannot starve a list request.
    for(let pass=0;pass<2;pass++){
      if(this.reading){
        const generation=this.readingGeneration;
        await this.reading;
        if(generation===undefined||this.dirtyGeneration!==generation)continue;
        return;
      }
      const dirty=this.dirtyDirectories.size>0;
      if(!dirty&&Date.now()-this.scannedAt<30000)return;
      const generation=this.dirtyGeneration;
      const work=this.scannedAt&&dirty?this.scanChanged():this.scan();
      let flight:Promise<void>;
      flight=work.finally(()=>{if(this.reading===flight){this.reading=undefined;this.readingGeneration=undefined;}});
      this.reading=flight;this.readingGeneration=generation;
      await flight;
      if(this.dirtyGeneration===generation)return;
    }
  }
  private metadataOverrides(metadata:NativeSession):DeepseekOverrides{
    const subagent=metadata.thread.subagent;
    return {
      title:metadata.thread.title,model:metadata.model,effort:metadata.effort,
      goal:metadata.thread.goal,status:metadata.thread.status,tokens:metadata.tokens??null,
      updated:Date.parse(metadata.thread.updatedAt)||undefined,
      ...(subagent?{descriptor:{label:subagent.task||subagent.nickname}}:{}),
    };
  }
  private async resolveMetadata(threadId:string,signal?:AbortSignal):Promise<NativeSession|null>{
    throwIfDeepseekAborted(signal);
    if(!threadId.startsWith('deepseek-'))return null;
    await this.refresh();
    await this.refreshAliases();
    throwIfDeepseekAborted(signal);
    const aliases=this.aliases();
    let metadata=this.rawByThreadId(threadId,aliases);
    if(!metadata){
      const nativeId=threadId.slice('deepseek-'.length);
      for(const session of this.sessions.values())if(session.sessionId===nativeId){
        const aliasedThread=aliases.get(session.sessionId)||session.thread.id;
        metadata=this.rawByThreadId(aliasedThread,aliases)??session;
        break;
      }
    }
    return metadata??null;
  }
  private materializeEvents(events:Array<GatewayEvent|null>,metadata:NativeSession,aliases:Map<string,string>):Array<GatewayEvent|null>{
    const id=aliases.get(metadata.sessionId)||metadata.thread.id;
    return id===metadata.thread.id?events:events.map(event=>event?{...event,threadId:id}:null);
  }
  private historyPrefix(metadata:NativeSession){return `${metadata.file}|${metadata.revision}|`;}
  private cachedWindowEvents(metadata:NativeSession):Map<string,GatewayEvent>|undefined{
    const prefix=this.historyPrefix(metadata),found=new Map<string,GatewayEvent>();
    for(const [key,cached] of this.histories){
      if(!key.startsWith(prefix)||key===prefix+'full')continue;
      for(const event of cached.session.events)if(event.eventId)found.set(event.eventId,event);
    }
    return found.size?found:undefined;
  }
  private rawByThreadId(threadId:string,aliases:Map<string,string>):NativeSession|undefined{
    // Preserve list().find order: aliases can map several native sessions to
    // one gateway id, and the first insertion in scan order wins.
    for(const session of this.sessions.values())if((aliases.get(session.sessionId)||session.thread.id)===threadId)return session;
    return undefined;
  }
  async list():Promise<NativeSession[]>{
    await this.refresh();
    await this.refreshAliases();
    const aliases=this.aliases();return [...this.sessions.values()].map(session=>this.materialize(session,aliases));
  }
  async read(threadId:string,window?:DeepseekReadWindow):Promise<NativeSession|null>{
    if(!threadId.startsWith('deepseek-'))return null;
    await this.refresh();
    await this.refreshAliases();
    const metadata=this.rawByThreadId(threadId,this.aliases());if(!metadata)return null;
    const key=`${metadata.file}|${metadata.revision}|${window?.turns!==undefined?'t'+window.turns:'full'}`;
    const cached=this.histories.get(key);
    if(cached){this.histories.delete(key);this.histories.set(key,cached);return this.materialize(cached.session,this.aliases());}
    let reading=this.historyReads.get(key);
    if(!reading){
      const modified=Number(metadata.revision.split(':')[1]);
      // The sidebar scan already decoded this file's title, goal, model,
      // status and token accounting. Reuse it instead of making the page read
      // scan every line again for values that are not in the tail page.
      const overrides=this.metadataOverrides(metadata);
      reading=readDeepSeekNativeSession(metadata.file,metadata.revision,modified,false,window,overrides)
        .then(session=>{
          if(session){
            const bytes=historyBytes(session);
            if(bytes<=(window?24:8)*1024*1024){
              this.histories.set(key,{session,bytes});
              while(this.histories.size>8)this.histories.delete(this.histories.keys().next().value!);
            }
          }
          return session;
        }).finally(()=>{this.historyReads.delete(key);});
      this.historyReads.set(key,reading);
    }
    const session=await reading;return session?this.materialize(session,this.aliases()):null;
  }
  async usage(sessionId:string){
    await this.refresh();
    return this.sessions.get(sessionId)?.tokens??null;
  }
  async historyAttachment(threadId:string,eventId:string,index:number,signal?:AbortSignal):Promise<DeepseekHistoryAttachment|null>{
    throwIfDeepseekAborted(signal);
    if(!Number.isInteger(index)||index<0)return null;
    const metadata=await this.resolveMetadata(threadId,signal);
    if(!metadata)return null;
    const result=await abortableDeepseek(rustRead<DeepseekHistoryAttachmentRow|null>('deepseek_session',{
      action:'history_image',file:metadata.file,eventId,index,home:nativeHome(),
    }),signal);
    throwIfDeepseekAborted(signal);
    if(!result||typeof result!=='object'||Array.isArray(result)||typeof result.found!=='boolean')
      throw deepseekHistoryUnavailable('DeepSeek 历史附件读取失败');
    if(!result.found)return null;
    if(typeof result.path!=='string'||!result.path)throw deepseekHistoryUnavailable('DeepSeek 历史附件路径无效');
    if(typeof result.name!=='string')throw deepseekHistoryUnavailable('DeepSeek 历史附件数据无效');
    if(result.mediaType!==undefined&&result.mediaType!==null&&typeof result.mediaType!=='string')
      throw deepseekHistoryUnavailable('DeepSeek 历史附件数据无效');
    const mediaType=typeof result.mediaType==='string'?result.mediaType:undefined;
    return {path:result.path,projectedPath:deepseekProjectedAttachmentPath(result.path,mediaType),name:result.name,...(mediaType?{mediaType}:{})};
  }
  async eventsByIds(threadId:string,eventIds:string[],signal?:AbortSignal):Promise<(GatewayEvent|null)[]>{
    throwIfDeepseekAborted(signal);
    if(!threadId.startsWith('deepseek-')||!eventIds.length)return [];
    const metadata=await this.resolveMetadata(threadId,signal);
    if(!metadata)return eventIds.map(()=>null);
    const aliases=this.aliases();
    const prefix=this.historyPrefix(metadata),fullKey=prefix+'full';
    const full=this.histories.get(fullKey);
    if(full){
      this.histories.delete(fullKey);this.histories.set(fullKey,full);
      return this.materializeEvents(selectDeepseekEventsByIds(full.session.events,eventIds),metadata,aliases);
    }
    const fullPending=this.historyReads.get(fullKey);
    if(fullPending){
      const session=await abortableDeepseek(fullPending,signal);
      throwIfDeepseekAborted(signal);
      if(!session)return eventIds.map(()=>null);
      return this.materializeEvents(selectDeepseekEventsByIds(session.events,eventIds),metadata,aliases);
    }
    const cachedWindow=this.cachedWindowEvents(metadata);
    const missing=[...new Set(eventIds.filter(id=>!cachedWindow?.has(id)))];
    if(!missing.length&&cachedWindow)return this.materializeEvents(eventIds.map(id=>cachedWindow.get(id)??null),metadata,aliases);
    const modified=Number(metadata.revision.split(':')[1]);
    const result=await abortableDeepseek(rustRead<unknown>('deepseek_session',{
      action:'events_by_ids',file:metadata.file,revision:metadata.revision,modified,eventIds:missing,home:nativeHome(),
    }),signal);
    throwIfDeepseekAborted(signal);
    const selected=deepseekSelectedEventsByIds(result,missing.length);
    const combined=new Map<string,GatewayEvent>();
    if(cachedWindow)for(const [id,event] of cachedWindow)combined.set(id,event);
    missing.forEach((id,index)=>{
      const value=selected[index];
      if(!value)return;
      if(value.eventId!==id)throw deepseekHistoryUnavailable();
      combined.set(id,value);
    });
    return this.materializeEvents(eventIds.map(id=>combined.get(id)??null),metadata,aliases);
  }
  async eventById(threadId:string,eventId:string,signal?:AbortSignal):Promise<GatewayEvent|null>{
    return (await this.eventsByIds(threadId,[eventId],signal))[0]??null;
  }
  async outputSourceEventById(threadId:string,eventId:string,signal?:AbortSignal):Promise<GatewayEvent|null>{
    throwIfDeepseekAborted(signal);
    if(!threadId.startsWith('deepseek-'))return null;
    const metadata=await this.resolveMetadata(threadId,signal);
    if(!metadata)return null;
    const aliases=this.aliases();
    const fullKey=this.historyPrefix(metadata)+'full';
    const full=this.histories.get(fullKey);
    if(full){
      this.histories.delete(fullKey);this.histories.set(fullKey,full);
      const event=selectDeepseekOutputSourceEvent(full.session.events,eventId);
      return event?this.materializeEvents([event],metadata,aliases)[0]??null:null;
    }
    const fullPending=this.historyReads.get(fullKey);
    if(fullPending){
      const session=await abortableDeepseek(fullPending,signal);
      throwIfDeepseekAborted(signal);
      if(!session)return null;
      const event=selectDeepseekOutputSourceEvent(session.events,eventId);
      return event?this.materializeEvents([event],metadata,aliases)[0]??null:null;
    }
    const modified=Number(metadata.revision.split(':')[1]);
    const result=await abortableDeepseek(rustRead<unknown>('deepseek_session',{
      action:'output_source_event',file:metadata.file,revision:metadata.revision,modified,eventId,home:nativeHome(),
    }),signal);
    throwIfDeepseekAborted(signal);
    const event=deepseekOutputSourceEvent(result);
    return event?this.materializeEvents([event],metadata,aliases)[0]??null:null;
  }
  async recentSearchEvents(threadId:string,signal?:AbortSignal):Promise<GatewayEvent[]>{
    throwIfDeepseekAborted(signal);
    if(!threadId.startsWith('deepseek-'))return [];
    const metadata=await this.resolveMetadata(threadId,signal);
    if(!metadata)return [];
    const aliases=this.aliases();
    const fullKey=this.historyPrefix(metadata)+'full';
    const full=this.histories.get(fullKey);
    if(full){
      this.histories.delete(fullKey);this.histories.set(fullKey,full);
      return this.materializeEvents(selectDeepseekRecentEvents(full.session.events),metadata,aliases) as GatewayEvent[];
    }
    const fullPending=this.historyReads.get(fullKey);
    if(fullPending){
      const session=await abortableDeepseek(fullPending,signal);
      throwIfDeepseekAborted(signal);
      if(!session)return [];
      return this.materializeEvents(selectDeepseekRecentEvents(session.events),metadata,aliases) as GatewayEvent[];
    }
    const modified=Number(metadata.revision.split(':')[1]);
    const result=await abortableDeepseek(rustRead<unknown>('deepseek_session',{
      action:'recent_events',file:metadata.file,revision:metadata.revision,modified,limit:200,home:nativeHome(),
    }),signal);
    throwIfDeepseekAborted(signal);
    return this.materializeEvents(deepseekSelectedEvents(result),metadata,aliases) as GatewayEvent[];
  }
  async conversationEvents(threadId:string,turns:number,signal?:AbortSignal):Promise<GatewayEvent[]>{
    throwIfDeepseekAborted(signal);
    if(!threadId.startsWith('deepseek-'))return [];
    const metadata=await this.resolveMetadata(threadId,signal);
    if(!metadata)return [];
    const selectionTurns=turns+1;
    const aliases=this.aliases();
    const prefix=this.historyPrefix(metadata),fullKey=prefix+'full';
    const full=this.histories.get(fullKey);
    if(full){
      this.histories.delete(fullKey);this.histories.set(fullKey,full);
      const events=selectDeepseekConversationTurns(full.session.events,selectionTurns);
      return this.materializeEvents(events,metadata,aliases) as GatewayEvent[];
    }
    const fullPending=this.historyReads.get(fullKey);
    if(fullPending){
      const session=await abortableDeepseek(fullPending,signal);
      throwIfDeepseekAborted(signal);
      if(!session)return [];
      const events=selectDeepseekConversationTurns(session.events,selectionTurns);
      return this.materializeEvents(events,metadata,aliases) as GatewayEvent[];
    }
    const cacheKey=prefix+'t'+selectionTurns;
    const cached=this.histories.get(cacheKey);
    if(cached){
      this.histories.delete(cacheKey);this.histories.set(cacheKey,cached);
      const events=selectDeepseekConversationTurns(cached.session.events,selectionTurns);
      return this.materializeEvents(events,metadata,aliases) as GatewayEvent[];
    }
    const pending=this.historyReads.get(cacheKey);
    if(pending){
      const session=await abortableDeepseek(pending,signal);
      throwIfDeepseekAborted(signal);
      if(!session)return [];
      const events=selectDeepseekConversationTurns(session.events,selectionTurns);
      return this.materializeEvents(events,metadata,aliases) as GatewayEvent[];
    }
    const modified=Number(metadata.revision.split(':')[1]);
    const overrides=deepseekOverridesInput(this.metadataOverrides(metadata));
    const result=await abortableDeepseek(rustRead<unknown>('deepseek_session',{
      action:'conversation_events',file:metadata.file,revision:metadata.revision,modified,home:nativeHome(),
      window:{turns:selectionTurns},turns:selectionTurns,overrides,
    }),signal);
    throwIfDeepseekAborted(signal);
    return this.materializeEvents(deepseekSelectedEvents(result),metadata,aliases) as GatewayEvent[];
  }
  async threadStatus(threadId:string):Promise<ThreadRecord['status']|undefined>{
    await this.refresh();
    await this.refreshAliases();
    return this.rawByThreadId(threadId,this.aliases())?.thread.status;
  }
  isAliasedThread(threadId:string){return this.aliasState.hasThread(threadId);}
  private async scanChanged(){
    const directories=[...this.dirtyDirectories];
    if(!directories.length)return;
    for(const directory of directories)this.dirtyDirectories.delete(directory);
    try{
      const results=await this.scanDirectoriesBatch(directories);
      const inputs:Array<{directory:string;result:DshDirectoryScan}> = [];
      for(const directory of directories){
        const result=results.get(directory);
        if(!result||result.status==='error')throw Error('DeepSeek 会话目录读取失败');
        if(result.status==='invalid')throw Error('DeepSeek 会话目录数据无效');
        inputs.push({directory,result});
      }
      const staging:DshScanStaging={directories:[]};
      for(const {directory,result} of inputs){
        const staged:DshStagedDirectory={directory,result,present:new Set<string>(),updates:[],session:null};
        staged.session=await this.scanDirectory(result,staged.present,staged.updates);
        staging.directories.push(staged);
      }
      this.commitScanStaging(staging);
      await this.saveSummaries();
    }catch(error){
      for(const directory of directories)this.dirtyDirectories.add(directory);
      throw error;
    }
  }
  private directoryPriorityLater(candidate:string,current:string){
    if(candidate===current)return false;
    const left=path.relative(this.root,candidate).split(path.sep);
    const right=path.relative(this.root,current).split(path.sep);
    for(let index=0;index<Math.min(left.length,right.length);index++){
      if(left[index]!==right[index])return left[index]>right[index];
    }
    return left.length>right.length;
  }
  private commitScanStaging(staging:DshScanStaging){
    const changed=new Map(staging.directories.map(staged=>[staged.directory,staged]));
    const pendingUpdates=new Map<string,DshFileUpdate>();
    for(const staged of staging.directories)for(const update of staged.updates)pendingUpdates.set(update.file,update);
    const nextFiles=new Map<string,DshFileCache>();
    for(const [file,cached] of this.files){
      const staged=changed.get(path.dirname(file));
      if(!staged){nextFiles.set(file,cached);continue;}
      if(!staged.present.has(file)){
        this.markSummaryDirty(file);
        continue;
      }
      const update=pendingUpdates.get(file);
      if(update){
        nextFiles.set(file,update.cached);this.markSummaryDirty(file);pendingUpdates.delete(file);
      }else nextFiles.set(file,cached);
    }
    for(const update of pendingUpdates.values()){
      nextFiles.set(update.file,update.cached);this.markSummaryDirty(update.file);
    }
    const selectedFiles=new Map<string,{session:NativeSession|null;compressed:boolean}>();
    for(const [file,cached] of nextFiles){
      const directory=path.dirname(file);
      const compressed=path.basename(file)==='session.v4.jsonl.zstd';
      const current=selectedFiles.get(directory);
      if(!current||compressed&&!current.compressed)selectedFiles.set(directory,{session:cached.session,compressed});
    }
    const winners=new Map<string,{directory:string;session:NativeSession}>();
    for(const [directory,selected] of selectedFiles){
      const session=selected.session;
      if(!session)continue;
      const current=winners.get(session.sessionId);
      if(!current||this.directoryPriorityLater(directory,current.directory))winners.set(session.sessionId,{directory,session});
    }
    const nextSessions=new Map<string,NativeSession>();
    for(const [id,session] of this.sessions){
      const winner=winners.get(id);
      if(!winner)continue;
      nextSessions.set(id,winner.session);winners.delete(id);
    }
    for(const winner of winners.values())nextSessions.set(winner.session.sessionId,winner.session);
    this.files=nextFiles;this.sessions=nextSessions;
  }
  private async scanDirectoriesBatch(directories:string[]):Promise<Map<string,DshDirectoryScan>>{
    const unique=[...new Set(directories)];
    const results=new Map<string,DshDirectoryScan>();
    for(let offset=0;offset<unique.length;offset+=DIRECTORY_SCAN_BATCH){
      const batch=unique.slice(offset,offset+DIRECTORY_SCAN_BATCH);
      const reply=await rustRead<{results?:unknown}|undefined>('dsh_inventory',{action:'directories',directories:batch});
      if(!reply||typeof reply!=='object'||!Array.isArray(reply.results))
        throw Error('DeepSeek 会话目录读取失败');
      const rows=reply.results;
      if(rows.length!==batch.length)throw Error('DeepSeek 会话目录数据无效');
      for(let index=0;index<batch.length;index++){
        const directory=batch[index],row=rows[index] as {directory?:unknown;status?:unknown;entry?:unknown}|null;
        if(!row||typeof row!=='object'||row.directory!==directory)throw Error('DeepSeek 会话目录数据无效');
        if(row.status==='found'){
          const entry=row.entry;
          if(!Array.isArray(entry)||typeof entry[0]!=='string'||typeof entry[1]!=='number'||typeof entry[2]!=='number')
            throw Error('DeepSeek 会话目录数据无效');
          results.set(directory,{status:'found',entry:entry as DshEntry});
        }else if(row.status==='empty'||row.status==='missing'||row.status==='error'||row.status==='invalid'){
          results.set(directory,{status:row.status});
        }else throw Error('DeepSeek 会话目录数据无效');
      }
    }
    return results;
  }
  private async scanDirectory(result:DshDirectoryScan,present:Set<string>,updates:DshFileUpdate[]):Promise<NativeSession|null>{
    if(result.status!=='found')return null;
    const entry=result.entry;
    return this.scanFile(entry[0],present,entry,updates);
  }
  private async scanFile(file:string,present:Set<string>,entry:DshEntry,stagedUpdates?:DshFileUpdate[]):Promise<NativeSession|null>{
    present.add(file);
    try{
      const size=entry[1],mtimeMs=entry[2],setupOnly=entry[3];
      const revision=`${size}:${mtimeMs}`;
      let cached=this.files.get(file);
      if(cached?.revision!==revision||setupOnly&&!cached.setupOnly){
        const next:DshFileCache=setupOnly?{revision,session:null,setupOnly:true}:{revision,session:await this.decodeMetadata(file,revision,mtimeMs)};
        if(stagedUpdates)stagedUpdates.push({file,cached:next});
        else {this.files.set(file,next);this.markSummaryDirty(file);}
        cached=next;
      }
      return cached.session;
    }catch(error){
      // Preserve the last complete snapshot during native atomic writes.
      console.warn('DeepSeek session read failed:',path.basename(path.dirname(file)),(error as Error).message);
      if(stagedUpdates)throw error;
      return this.files.get(file)?.session??null;
    }
  }
  /** The background metadata decode of one native file. Tests override this to
   * prove the persisted summaries avoid re-decoding unchanged files. */
  protected async decodeMetadata(file:string,revision:string,modified:number):Promise<NativeSession|null>{
    return readDeepSeekNativeSession(file,revision,modified,true);
  }
  private async loadSummaries(){
    if(this.summariesLoaded)return;
    const rust=await rustRead<{loaded?:boolean;invalid?:boolean;events?:SummaryRow[]}|undefined>('deepseek_session',{action:'cache_load',cacheFile:this.summaryCacheFile,root:this.root});
    if(!rust||typeof rust!=='object'||typeof rust.loaded!=='boolean'||!Array.isArray(rust.events))
      throw Error('DeepSeek 摘要缓存读取失败');
    this.summariesLoaded=true;
    for(const row of rust.events){
      if(row.kind==='entry'&&typeof row.file==='string'&&typeof row.revision==='string'&&row.session){
        if(!this.files.has(row.file))this.files.set(row.file,{revision:row.revision,session:row.session});
      }else if(row.kind==='setupOnly'&&typeof row.file==='string'&&typeof row.revision==='string'){
        if(!this.files.has(row.file))this.files.set(row.file,{revision:row.revision,session:null,setupOnly:true});
      }
    }
    if(!rust.loaded||rust.invalid)this.markSummariesInvalid();
  }
  private async saveSummariesRust(rebuild:boolean,dirty:string[]):Promise<boolean>{
    const entries:SummaryEntry[]=[],setupOnly:SummaryRevision[]=[],remove:string[]=[];
    if(rebuild){
      for(const [file,cached] of this.files){
        if(cached.session)entries.push({file,revision:cached.revision,session:cached.session});
        else if(cached.setupOnly)setupOnly.push({file,revision:cached.revision});
      }
    }else{
      for(const file of dirty){
        const cached=this.files.get(file);
        if(cached?.session)entries.push({file,revision:cached.revision,session:cached.session});
        else if(cached?.setupOnly)setupOnly.push({file,revision:cached.revision});
        else remove.push(file);
      }
    }
    const tmp=`${this.summaryCacheFile}.tmp-${process.pid}-${++summaryWriteSeq}`;
    try{
      const saved=await rustRead<{saved?:boolean}>('dsh_inventory',
        {action:'cache_save',cacheFile:this.summaryCacheFile,tmpFile:tmp,root:this.root,rebuild,remove,entries,setupOnly});
      return saved?.saved===true;
    }catch{return false;}
  }
  private captureDirtySummaries(){
    return [...this.dirtySummaries].map(file=>({file,version:this.dirtySummaryVersions.get(file)??0}));
  }
  private settleSummaries(captured:Array<{file:string;version:number}>,invalidation:number,fullSnapshot:boolean){
    for(const {file,version} of captured){
      if(this.dirtySummaryVersions.get(file)===version){
        this.dirtySummaries.delete(file);this.dirtySummaryVersions.delete(file);
      }
    }
    if(fullSnapshot&&this.summaryInvalidation===invalidation)this.summariesRebuild=false;
    this.summariesDirty=this.dirtySummaries.size>0||this.summariesRebuild;
  }
  private scheduleSummarySave(){
    if(!this.summariesTimer)this.summariesTimer=setTimeout(()=>{
      this.summariesTimer=undefined;
      void this.saveSummaries().catch(()=>{});
    },5000).unref();
  }
  private async saveSummariesOnce():Promise<boolean>{
    try{
      const rebuild=this.summariesRebuild;
      const dirty=[...this.dirtySummaries];
      const captured=this.captureDirtySummaries(),invalidation=this.summaryInvalidation;
      if(await this.saveSummariesRust(rebuild,dirty)){
        this.summariesAt=Date.now();
        this.settleSummaries(captured,invalidation,rebuild);
        if(this.summariesDirty)this.scheduleSummarySave();
        return true;
      }
      // A missing or replaced cache file makes an incremental save impossible;
      // rewrite the complete snapshot through Rust instead of leaving it stale.
      if(!rebuild&&await this.saveSummariesRust(true,dirty)){
        this.summariesAt=Date.now();
        this.settleSummaries(captured,invalidation,true);
        if(this.summariesDirty)this.scheduleSummarySave();
        return true;
      }
      return false;
    }catch{return false;}
  }
  private async saveSummariesNow():Promise<void>{
    if(this.summarySave)return this.summarySave;
    let run:Promise<void>;
    run=this.saveSummariesOnce().then(()=>{}).finally(()=>{if(this.summarySave===run)this.summarySave=undefined;});
    this.summarySave=run;
    await run;
  }
  private async saveSummaries(){
    if(!this.summariesDirty)return;
    if(this.summarySave){
      // Serialize writes and retry immediately for changes queued behind one.
      await this.summarySave;
      if(this.summariesDirty)return this.saveSummariesNow();
      return;
    }
    // The 5s throttle must not drop the trailing write: when skipped, schedule
    // one so the disk never stays behind what was already changed.
    if(Date.now()-this.summariesAt<5000){this.scheduleSummarySave();return;}
    return this.saveSummariesNow();
  }
  private async scan(){
    await this.loadSummaries();
    const present=new Set<string>(),sessions=new Map<string,NativeSession>();
    let inventory=await rustRead<DshEntry[]>('dsh_inventory',{root:this.root});
    if(!Array.isArray(inventory))throw Error('DeepSeek 会话目录扫描失败');
    const concurrency=8;
    const snapshots:Array<NativeSession|null>=new Array(inventory.length);let cursor=0;
    await Promise.all(Array.from({length:Math.min(concurrency,snapshots.length)},async()=>{
      while(cursor<snapshots.length){
        const index=cursor++,entry=inventory[index] as unknown;
        if(!Array.isArray(entry)||typeof entry[0]!=='string'||typeof entry[1]!=='number'||typeof entry[2]!=='number')
          throw Error('DeepSeek 会话目录数据无效');
        snapshots[index]=await this.scanFile(entry[0],present,entry as DshEntry);
      }
    }));
    // Read completion order must not change which file wins for a duplicate ID.
    for(const session of snapshots)if(session)sessions.set(session.sessionId,session);
    for(const file of this.files.keys())if(!present.has(file)){this.files.delete(file);this.markSummaryDirty(file);}
    this.sessions=sessions;this.scannedAt=Date.now();
    await this.saveSummaries();
  }
}

export const deepseekNativeSessions=new DeepSeekNativeSessions();

export async function watchDeepSeekSessions(store:StateStore,hub:EventHub,owned:(id:string)=>boolean){
  const aliasProvider=sessionAliasProvider(store,'deepseek-');
  deepseekNativeSessions.setAliasesAsync(aliasProvider);
  let previous=new Map((await deepseekNativeSessions.list()).map(session=>[session.sessionId,session]));
  const watcher=watch(path.join(nativeHome(),'sessions'),{ignoreInitial:true,depth:3,awaitWriteFinish:{stabilityThreshold:250,pollInterval:100}});
  let timer:NodeJS.Timeout|undefined,running=false,pending=false,closed=false;
  const synchronize=async()=>{
    if(closed)return;
    if(running){pending=true;return;}
    running=true;
    try{
      do{
        pending=false;
        const snapshot=await deepseekNativeSessions.list();
        if(closed)return;
        const current=new Map(snapshot.map(session=>[session.sessionId,session]));
        for(const [nativeId,session] of current){
          const old=previous.get(nativeId),id=session.thread.id;
          if(old?.revision===session.revision||owned(id))continue;
          hub.publish({type:'thread.history.changed',threadId:id},false);
          // Context occupancy and window change on every request, compaction and
          // model switch even when callers only listen for usage updates.
          if(old&&JSON.stringify(old.tokens)!==JSON.stringify(session.tokens))hub.publish({type:'usage.updated',threadId:id},false);
          if(old?.thread.status==='running'&&session.thread.status!=='running'){
            const completed=session.events.slice().reverse().find(event=>event.type==='turn.completed');
            if(completed?.type==='turn.completed')hub.publish(completed,false);
          }
        }
        for(const [nativeId,session] of previous)if(!current.has(nativeId))hub.publish({type:'thread.history.changed',threadId:session.thread.id},false);
        previous=current;
      }while(pending&&!closed);
    }catch(error){console.warn('DeepSeek session synchronization failed:',(error as Error).message);}
    finally{running=false;}
  };
  watcher.on('all',(_event,file)=>{
    if(closed||!/^session\.v4\.jsonl(?:\.zstd)?$/.test(path.basename(file)))return;
    deepseekNativeSessions.invalidate(file);clearTimeout(timer);timer=setTimeout(()=>void synchronize(),300);
  });
  watcher.on('error',error=>console.warn('DeepSeek session watcher failed:',String(error)));
  await new Promise<void>(resolve=>watcher.once('ready',resolve));
  await synchronize();
  return async()=>{closed=true;clearTimeout(timer);deepseekNativeSessions.invalidateAliasRefresh(aliasProvider);await watcher.close();};
}
