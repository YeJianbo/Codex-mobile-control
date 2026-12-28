import {isDeepStrictEqual} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import {lookupStoreThread,type StateStore} from './stateStore.js';
import {metadataWorkerCall} from './historyWorkers.js';
import {rustRead} from './rustRead.js';
import type {EventHub} from './eventHub.js';

// AGY Desktop records its conversations under ~/.gemini/antigravity, with a
// global summaries index plus one SQLite trajectory per conversation. CLI
// sessions live in the sibling antigravity-cli directory and stay owned by the
// gateway, so only the desktop store is surfaced here.
const desktopRoot=()=>path.join(process.env.USERPROFILE||os.homedir(),'.gemini','antigravity');
const summariesFile=()=>path.join(desktopRoot(),'conversation_summaries.db');
const desktopConversationDir=()=>path.join(desktopRoot(),'conversations');
const conversationFile=(session:string)=>path.join(desktopConversationDir(),session+'.db');
const cliConversationDir=()=>path.join(process.env.USERPROFILE||os.homedir(),'.gemini','antigravity-cli','conversations');
const cliConversationFile=(session:string)=>path.join(cliConversationDir(),session+'.db');
const idPattern=/^[a-f0-9][a-f0-9-]{9,80}$/i;
const displayVariant=/\s*\((low|medium|high|xhigh|max)\)\s*$/i;
// The native generator and picker use different IDs for these same models.
const desktopModelAliases=new Map([
  ['gemini-4-helium','gemini-helium'],
  ['gemini-4-helium-tiered','gemini-helium'],
  ['gemini-helium-tiered','gemini-helium'],
  ['gemini-hydrogen','gemini-4-hydrogen'],
  ['gemini-hydrogen-tiered','gemini-4-hydrogen'],
  ['gemini-4-hydrogen-tiered','gemini-4-hydrogen'],
]);
export function agyDesktopModelSelection(raw?:string):{model:string;effort:string;base:string}{
  const value=String(raw||'').replace(/^antigravity::(?:desktop\/)?/,'').trim();
  const displayMatch=displayVariant.exec(value);
  const named=displayMatch?value.slice(0,displayMatch.index):value;
  const variant=/-(low|medium|high|xhigh|max)$/i.exec(named);
  const effort=(displayMatch?.[1]??variant?.[1]??'').toLowerCase();
  const modelName=(variant?named.slice(0,variant.index):named).trim().toLowerCase().replace(/\s+/g,'-');
  const base=desktopModelAliases.get(modelName)??modelName;
  return {model:base?`antigravity::desktop/${base}`:'',effort,base};
}

// A native conversation reports the model twice: an internal id (which may use
// a spelling absent from the catalog) and a display label. The label's base is
// the catalog spelling when the id merely adds an internal suffix
// (`gemini-4-hydrogen-tiered` vs `gemini-4-hydrogen`), while for ids that the
// label spells differently (`claude-opus-5-5` vs "Opus 5.5") the id wins.
const modelKey=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]+/g,'');
const sameModelFamily=(left:string,right:string)=>Boolean(left&&right&&(left===right||modelKey(left).startsWith(modelKey(right))||modelKey(right).startsWith(modelKey(left))));
export function agyDesktopSummarySelection(summary?:{model?:string;modelLabel?:string;effort?:string}|null):{model:string;effort:string;base:string}{
  const byId=agyDesktopModelSelection(summary?.model);
  const byLabel=agyDesktopModelSelection(summary?.modelLabel);
  const idKey=modelKey(byId.base),labelKey=modelKey(byLabel.base);
  const base=idKey&&labelKey&&labelKey.length<idKey.length&&idKey.startsWith(labelKey)?byLabel.base:byId.base||byLabel.base;
  return {model:base?`antigravity::desktop/${base}`:'',base,effort:summary?.effort||byLabel.effort||byId.effort||''};
}

// The host and the gateway must show the same effort for a native page.
export function agyDesktopPageSelection(desktop:{model?:string;modelLabel?:string;effort?:string},meta:{model?:string;effort?:string}){
  const picked=agyDesktopSummarySelection(desktop);
  const stored=meta.model?.startsWith('antigravity::desktop/')?agyDesktopModelSelection(meta.model):null;
  // The watcher advances the stored choice on a new completed generation.
  // The native read can still point to the previous model after a canceled turn.
  return stored?.model
    ?{model:stored.model,effort:stored.effort||meta.effort||(stored.model===picked.model?picked.effort:'')}
    :{model:picked.model,effort:picked.effort};
}

// A reasoning level belongs to one model. When the next turn targets a
// different model than the one that stored the level, inheriting it makes an
// impossible pairing (Hydrogen High → Orchestrator High) that the desktop's
// model directory cannot resolve. Only carry a level over for the same model.
export function agyDesktopTurnSelection(input:{commandModel?:string;commandEffort?:string;meta?:{model?:string;effort?:string};summary?:{model?:string;modelLabel?:string;effort?:string}|null}):{model:string;base:string;effort:string}{
  const picked=agyDesktopModelSelection(input.commandModel||input.meta?.model||input.summary?.model||input.summary?.modelLabel||'');
  const stored=agyDesktopModelSelection(input.meta?.model||'');
  const native=agyDesktopSummarySelection(input.summary);
  // Land on the catalog spelling when the stored id is the label base plus an
  // internal suffix; otherwise keep the id the picker already knows.
  const pickedKey=modelKey(picked.base),nativeKey=modelKey(native.base);
  const base=nativeKey&&pickedKey&&nativeKey.length<pickedKey.length&&pickedKey.startsWith(nativeKey)?native.base:picked.base;
  let effort=String(input.commandEffort||picked.effort||'');
  if(!effort&&sameModelFamily(stored.base,picked.base))effort=String(input.meta?.effort||stored.effort||'');
  if(!effort&&sameModelFamily(native.base,picked.base))effort=native.effort;
  return {model:base?`antigravity::desktop/${base}`:'',base,effort};
}

export type AgyDesktopSession={sessionId:string;revision:string;thread:ThreadRecord;model?:string;modelLabel?:string;effort?:string;modelSnapshot?:ModelSnapshot;events:GatewayEvent[]};

// Gateway-owned CLI/ACP conversations have their own IDs and stored sessions;
// desktop mirrors use native IDs directly and never acquire a CLI session.
export function agySessionHarness(meta?:{session?:string;transport?:string}):'antigravity'|'agy-desktop'{
  return meta?.session||meta?.transport==='cli'||meta?.transport==='acp'?'antigravity':'agy-desktop';
}

function parseNativeTime(value:unknown):string{
  // "2026-11-04 13:39:25.9184194+00:00" — Date.parse rejects the 7-digit fraction.
  const text=typeof value==='string'?value:'';
  const match=/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:([+-]\d{2}):(\d{2}))?$/.exec(text);
  if(!match)return '';
  const [,date,clock,fraction,offsetHour,offsetMinute]=match;
  const millis=fraction?Number(fraction.slice(0,3).padEnd(3,'0')):0;
  const sign=offsetHour?.startsWith('-')?-1:1;
  const offsetMinutes=offsetHour?sign*(Math.abs(Number(offsetHour))*60+Number(offsetMinute||0)):0;
  return new Date(Date.parse(`${date}T${clock}Z`)-offsetMinutes*60000+millis).toISOString();
}
function workspacePath(value:unknown):string{
  try{
    const uris=JSON.parse(String(value||'[]')) as string[];
    const uri=uris.find(entry=>typeof entry==='string'&&entry.startsWith('file://'));
    if(!uri)return '';
    let local=decodeURIComponent(uri.slice('file://'.length));
    if(/^\/[A-Za-z]:\//.test(local))local=local.slice(1);
    return process.platform==='win32'?local.replace(/\//g,'\\'):local;
  }catch{return '';}
}
function desktopStatus(status:unknown,killed:unknown,notFullyIdle:unknown=0,hasActiveNativeDescendant=false):ThreadRecord['status']{
  if(killed)return 'interrupted';
  // Upstream huddle: agy's own status does not cover running /boost or
  // /swarm delegates. A native child still running keeps the whole family
  // running until every descendant converges.
  if(hasActiveNativeDescendant)return 'running';
  const text=String(status||'');
  if(Boolean(notFullyIdle)||/RUNNING|EXECUTING|ACTIVE|WAITING_INPUT/i.test(text))return 'running';
  if(/FAIL|ERROR/i.test(text))return 'error';
  return 'idle';
}
export type AgyDesktopStatusRow={conversation_id:string;status?:string|null;killed?:number|null;not_fully_idle?:number|null;nesting_depth?:number|null;parent_conversation_id?:string|null};
/** Follow live descendants up to their roots, visiting each ancestor once. */
export function effectiveAgyDesktopStatuses(rows:AgyDesktopStatusRow[]):Map<string,ThreadRecord['status']>{
  const statuses=new Map<string,ThreadRecord['status']>(),parents=new Map<string,string>(),running=new Set<string>();
  for(const row of rows){
    const id=row.conversation_id,status=desktopStatus(row.status,row.killed,row.not_fully_idle);
    statuses.set(id,status);
    if(status==='running')running.add(id);
    if(Number(row.nesting_depth)>0&&row.parent_conversation_id)parents.set(id,row.parent_conversation_id.trim());
  }
  for(const id of running){
    const parent=parents.get(id);
    if(!parent||running.has(parent)||!statuses.has(parent))continue;
    running.add(parent);
    if(statuses.get(parent)!=='interrupted')statuses.set(parent,'running');
  }
  return statuses;
}
type DesktopModelMetadata={model?:string;label?:string};
type ModelSnapshot={revision:string;metadata:DesktopModelMetadata};
const modelSnapshots=new Map<string,ModelSnapshot>();
// A child can finish without changing its parent's trajectory. Include the
// summary index as well as both WALs, and recheck CLI takeover on every hit.
export async function agyDesktopPageRevision(id:string){
  const session=id.slice('antigravity-'.length);
  if(!idPattern.test(session))return;
  return rustRead<string|null>('agy_page_stamp',{trajectory:conversationFile(session),summaries:summariesFile(),cli:cliConversationFile(session)});
}
// The worker verifies the snapshot against the trajectory before use.
// Do not open either file on the main thread just to enqueue the read.
export function agyDesktopModelHint(id:string){return modelSnapshots.get(id);}
// Revision freshness is decided by the Rust summary/steps/model reads
// that return the current file revision with their result; this lookup
// itself stats nothing.
export function cachedDesktopModel(id:string){
  return modelSnapshots.get(id);
}
type SummariesRow={conversation_id:string;title:string|null;preview:string|null;step_count:number|null;last_modified_time:string|null;last_user_input_time:string|null;workspace_uris:string|null;status:string|null;source:string|null;killed:number|null;not_fully_idle:number|null;winning_conversation_id:string|null;nesting_depth:number|null;parent_conversation_id:string|null;revision:string};
export type AgyPageSummaries=Map<string,{row:SummariesRow;status:ThreadRecord['status']}>;
// Native subagents carry a valid parent_conversation_id at nesting_depth>0.
// They surface as children of that parent (sidebarPage/subagentSidebarPage
// nest by subagent.parentThreadId) instead of being filtered out here. A
// deep row without a usable parent is an internal fragment with unknown
// ownership: never expose it as an ordinary root conversation.
function validParentConversationId(row:AgyDesktopStatusRow):string{
  const parent=String(row.parent_conversation_id||'').trim();
  return parent&&parent!==row.conversation_id&&idPattern.test(parent)?parent:'';
}
function cleanedDesktopTitle(row:{title?:string|null;preview?:string|null}):string{
  return String(row.title||'').trim()||String(row.preview||'').trim().slice(0,60)||'AGY 桌面会话';
}
function nativeSubagentMeta(row:SummariesRow,title:string):ThreadRecord['subagent']|undefined{
  const parent=validParentConversationId(row);
  return parent?{parentThreadId:'antigravity-'+parent,role:'原生子代理',nickname:'',task:title}:undefined;
}

// Coalesce simultaneous sidebar refreshes. The snapshot lives only for this
// microtask; a later status check must see native changes immediately.
type NativeStatus=ThreadRecord['status'];
let statusBatch:{ids:Set<string>;result:Promise<Map<string,NativeStatus>>}|undefined;
export async function agyDesktopStatus(id:string){
  if(!statusBatch){
    const ids=new Set<string>();
    const result=Promise.resolve().then(async()=>{
      statusBatch=undefined;
      const sessions=[...ids].map(id=>id.slice('antigravity-'.length)).filter(session=>idPattern.test(session));
      if(!sessions.length)return new Map<string,NativeStatus>();
      const rows=await rustRead<ProjectedStatusRow[]>('agy_status',{file:summariesFile(),cli:cliConversationDir(),ids:sessions});
      if(rows&&rows.every(row=>typeof row?.effective_status==='string'))
        return new Map(rows.map(row=>[('antigravity-'+row.conversation_id)as string,row.effective_status] as const));
      throw Error('AGY 桌面状态读取失败');
    });
    statusBatch={ids,result};
  }
  statusBatch.ids.add(id);
  return (await statusBatch.result).get(id);
}

type ProjectedStatusRow={conversation_id:string;effective_status:NativeStatus};

type RustDesktopIndex={sessions:(Omit<AgyDesktopSession,'events'>&{events?:GatewayEvent[]})[];ids?:string[];summaryIds:string[]|null;cli:string[];desktop:(string|[string,number,number])[];stamp?:string|null};
type RustDesktopSummary=
  |{state:'cli'|'hidden'|'missing';hasFile?:boolean|null}
  |{state:'visible';row:SummariesRow;status:ThreadRecord['status'];model?:DesktopModelMetadata|null;hasFile?:boolean|null;modelRevision?:string|null;modelUnchanged?:boolean};
type RustDesktopSteps={
  model?:DesktopModelMetadata|null;
  modelRevision?:string|null;
  modelUnchanged?:boolean;
  events?:GatewayEvent[];
  status?:string;
  backgroundActive?:boolean;
  hasFile?:boolean;
  summary?:RustDesktopSummary;
};
type AgyReadSelection={recentSearch?:boolean;eventIds?:string[]};

// The metadata worker runs the Rust index read; a failed read throws
// rather than presenting a tool failure as an empty native index.
export async function readAgyDesktopIndex(input:{cli:string;desktop:string;summaries:string;previous?:string}){
  const direct=await rustRead<RustDesktopIndex|{unchanged:true}>('agy_desktop_index',{...input,compact:true});
  if(!direct||typeof direct!=='object')throw Error('AGY 桌面会话索引读取失败');
  if('unchanged' in direct)return direct;
  if(!Array.isArray(direct.sessions))throw Error('AGY 桌面会话索引读取失败');
  const sessions=direct.sessions.map(session=>session.events?session as AgyDesktopSession:{...session,events:[]});
  return {
    sessions,
    ids:new Set(direct.ids??sessions.map(session=>session.thread.id)),
    summaryIds:direct.summaryIds?new Set(direct.summaryIds):null,
    cli:new Set(direct.cli),
    desktop:new Set(direct.desktop.map(entry=>typeof entry==='string'?entry:entry[0])),
    stamp:direct.summaryIds?direct.stamp??undefined:undefined,
  };
}

export class AgyDesktopSessions {
  private desktopIds=new Set<string>();
  private summaryIds=new Set<string>();
  private cliNames=new Set<string>();
  private deletionSnapshot:{at:number;summaryIds:Set<string>;cli:Set<string>;desktop:Set<string>}|null=null;
  private deletionCheckedAt=0;
  private summaryFlights=new Map<string,Promise<RustDesktopSummary|undefined>>();
  knownDesktopState(threadId:string):boolean|undefined{
    if(!threadId.startsWith('antigravity-'))return false;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session))return false;
    const snapshot=this.deletionSnapshot;
    if(!snapshot||Date.now()-snapshot.at>=5000)return undefined;
    const name=(session+'.db').toLowerCase();
    if(snapshot.cli.has(name))return false;
    if(snapshot.summaryIds.has(threadId)||this.desktopIds.has(threadId))return true;
    return false;
  }
  private fetchSummaryRust(session:string,includeModel:boolean,expectedModelRevision?:string):Promise<RustDesktopSummary|undefined>{
    // Flights carrying different expected revisions must never merge: the
    // unchanged verdict (and thus which model answer is returned) is
    // relative to the caller's hint. A no-model caller may reuse an
    // in-flight model flight only when neither carries an expected revision.
    const key=`${includeModel?'1':'0'}:${expectedModelRevision??''}:${session}`;
    const existing=this.summaryFlights.get(key)??(!includeModel&&expectedModelRevision===undefined?this.summaryFlights.get(`1::${session}`):undefined);
    if(existing)return existing;
    const task=rustRead<RustDesktopSummary>('agy_desktop_summary',{
      summaries:summariesFile(),cli:cliConversationDir(),trajectory:conversationFile(session),session,includeModel,
      ...(expectedModelRevision?{expectedModelRevision}:{}),
    }).finally(()=>{if(this.summaryFlights.get(key)===task)this.summaryFlights.delete(key);});
    this.summaryFlights.set(key,task);
    return task;
  }
  private requireDesktopState(threadId:string):boolean{
    const known=this.knownDesktopState(threadId);
    if(known!==undefined)return known;
    throw Object.assign(new Error('暂时无法确认 AGY 会话归属，请稍后重试'),{statusCode:503});
  }
  async isDesktopSessionAsync(threadId:string):Promise<boolean>{
    return (await this.isDesktopSessionRustAsync(threadId))??this.requireDesktopState(threadId);
  }
  // Write gates must distinguish an unavailable index from a confirmed CLI session.
  async isDesktopSessionRustAsync(threadId:string):Promise<boolean|undefined>{
    if(!threadId.startsWith('antigravity-'))return false;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session))return false;
    const result=await this.fetchSummaryRust(session,false);
    if(result===undefined)return undefined;
    if(result.state==='visible'||result.state==='hidden')return true;
    if(result.state==='cli'||result.state==='missing')return false;
    return undefined;
  }
  async summaryStateAsync(threadId:string):Promise<{isDesktop:boolean;summary:{sessionId:string;status:ThreadRecord['status'];model?:string;modelLabel?:string;effort?:string;revision:string}|null}>{
    if(!threadId.startsWith('antigravity-'))return {isDesktop:false,summary:null};
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session))return {isDesktop:false,summary:null};
    const known=cachedDesktopModel(threadId);
    const result=await this.fetchSummaryRust(session,!known,known?.revision);
    if(result===undefined){
      return {isDesktop:this.requireDesktopState(threadId),summary:null};
    }
    if(result.state!=='visible')return {isDesktop:result.state==='hidden',summary:null};
    // Rust compared the carried expected revision in this same read:
    // unchanged answers from the hint without re-reading the model blob,
    // while a moved revision re-reads it now (never an empty this-call
    // result). A fresh model with a stable revision replaces the hint.
    let metadata:DesktopModelMetadata;
    if(known&&result.modelUnchanged)metadata=known.metadata;
    else{
      metadata=result.model??{};
      if(metadata.model&&typeof result.modelRevision==='string'&&result.modelRevision){
        if(modelSnapshots.size>=256)modelSnapshots.delete(modelSnapshots.keys().next().value!);
        modelSnapshots.set(threadId,{revision:result.modelRevision,metadata});
      }else if(known)modelSnapshots.delete(threadId);
    }
    return {
      isDesktop:true,
      summary:{sessionId:session,status:result.status,...(metadata.model?{model:metadata.model}:{}),
        ...(metadata.label?{modelLabel:metadata.label}:{}),effort:agyDesktopModelSelection(metadata.label||metadata.model).effort,revision:result.row.revision},
    };
  }
  async summaryAsync(threadId:string):Promise<{sessionId:string;status:ThreadRecord['status'];model?:string;modelLabel?:string;effort?:string;revision:string}|null>{
    return (await this.summaryStateAsync(threadId)).summary;
  }
  // One validated native snapshot answers every row in a sidebar/watcher pass.
  // Opening SQLite per candidate blocked the gateway for over a second on
  // Windows. Failed index/directory reads leave deletion unknown.
  isConfirmedDeleted(threadId:string,requireFresh=false){
    if(!threadId.startsWith('antigravity-'))return false;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session))return false;
    if(requireFresh&&Date.now()-this.deletionCheckedAt>=5000)return false;
    const snapshot=this.deletionSnapshot;
    if(!snapshot)return false;
    const name=(session+'.db').toLowerCase();
    return !snapshot.summaryIds.has(threadId)&&!snapshot.cli.has(name)&&!snapshot.desktop.has(name);
  }
  isUnavailableMirror(id:string){
    if(this.summaryIds.has(id)&&!this.desktopIds.has(id))return !this.cliNames.has((id.slice('antigravity-'.length)+'.db').toLowerCase());
    // A conversation the desktop deleted outright leaves no summaries row, so
    // the summary-set check above cannot answer for it anymore; fall back to
    // verifying the deletion directly instead of keeping the shell listed.
    return this.isConfirmedDeleted(id);
  }
  private indexFlight?:Promise<AgyDesktopSession[]>;
  private indexStamp?:string;
  visibilityRevision=0;
  refreshSidebar(){
    // Never put a cold worker launch on the critical path of an unrelated page.
    if(!this.indexFlight&&Date.now()-this.deletionCheckedAt>=5000){
      void this.listAsync().catch(()=>{});
    }
  }
  private latest:AgyDesktopSession[]=[];
  private applyIndex(index:{sessions:AgyDesktopSession[];ids:Set<string>;summaryIds:Set<string>|null;cli:Set<string>|null;desktop:Set<string>|null;stamp?:string}){
    this.indexStamp=index.stamp;
    const {sessions,ids,summaryIds,cli,desktop}=index;
    if(!isDeepStrictEqual(ids,this.desktopIds)||!isDeepStrictEqual(summaryIds,this.summaryIds)||
       !isDeepStrictEqual(cli,this.cliNames)||!isDeepStrictEqual(desktop,this.deletionSnapshot?.desktop??null)||
       Boolean(summaryIds&&cli&&desktop)!==Boolean(this.deletionSnapshot))this.visibilityRevision++;
    this.deletionCheckedAt=Date.now();
    this.deletionSnapshot=summaryIds&&cli&&desktop?{at:this.deletionCheckedAt,summaryIds,cli,desktop}:null;
    if(summaryIds)this.summaryIds=summaryIds;
    this.desktopIds=ids;
    this.cliNames=cli||new Set<string>();
    this.latest=sessions;
    return sessions;
  }
  listAsync(refresh=false):Promise<AgyDesktopSession[]>{
    if(this.indexFlight)return this.indexFlight;
    if(!refresh&&Date.now()-this.deletionCheckedAt<5000)return Promise.resolve(this.latest);
    const previous=this.indexStamp;
    // Workers inherit the profile at startup. Resolve the active roots on the caller.
    const roots={cli:cliConversationDir(),desktop:desktopConversationDir(),summaries:summariesFile()};
    const read=(stamp?:string)=>metadataWorkerCall<Awaited<ReturnType<typeof readAgyDesktopIndex>>>('readAgyDesktopIndex',[{...roots,previous:stamp}]);
    // Only the revision crosses into the gateway. A change or a failed probe
    // still goes through the worker that owns full-index decoding.
    const probe=previous?rustRead<string|null>('agy_desktop_stamp',roots)
      .catch(()=>undefined)
      .then(stamp=>stamp===previous?{unchanged:true as const}:read(previous)):read();
    this.indexFlight=probe.then(async index=>{
      // A concurrent refresh may have replaced the snapshot during the probe.
      if('unchanged' in index&&previous!==this.indexStamp)index=await read();
      if(!('unchanged' in index))return this.applyIndex(index);
      this.deletionCheckedAt=Date.now();
      return this.latest;
    }).catch(error=>{
      this.indexStamp=undefined;this.deletionCheckedAt=Date.now();
      this.deletionSnapshot=null;this.visibilityRevision++;
      throw error;
    }).finally(()=>{this.indexFlight=undefined;});
    return this.indexFlight;
  }
  async readAsync(threadId:string,count?:number,options?:{turns?:number;threadOnly?:boolean;modelSnapshot?:ModelSnapshot;pageSummaries?:AgyPageSummaries}&AgyReadSelection):Promise<AgyDesktopSession|null>{
    if(!threadId.startsWith('antigravity-'))return null;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session))return null;
    const file=conversationFile(session);
    const snapshot=options?.modelSnapshot;
    const cachedSummary=options?.pageSummaries?.get(session);
    let summaryReply:RustDesktopSummary|undefined;
    let stepsReply:RustDesktopSteps|null|undefined;
    if(options?.threadOnly){
      summaryReply=cachedSummary
        ?{state:'visible',row:cachedSummary.row,status:cachedSummary.status}
        :await this.fetchSummaryRust(session,false);
      stepsReply=null;
    }else{
      const stepsInput:{[key:string]:unknown}={file,project:true,threadId,session,includeModel:true};
      if(snapshot?.revision)stepsInput.expectedModelRevision=snapshot.revision;
      if(options?.turns!==undefined)stepsInput.turns=options.turns;
      if(options?.recentSearch)stepsInput.recentSearch=true;
      if(options?.eventIds!==undefined)stepsInput.eventIds=options.eventIds;
      if(count!==undefined)stepsInput.count=count;
      if(cachedSummary)stepsInput.summaryStatus=cachedSummary.status;
      else{stepsInput.summaries=summariesFile();stepsInput.cli=cliConversationDir();}
      stepsReply=await rustRead<RustDesktopSteps|null>('agy_desktop_steps',stepsInput);
      if(cachedSummary)summaryReply={state:'visible',row:cachedSummary.row,status:cachedSummary.status};
      else if(stepsReply?.summary)summaryReply=stepsReply.summary;
      else if(stepsReply!==undefined)summaryReply=await this.fetchSummaryRust(session,false);
    }
    if(summaryReply===undefined||(!options?.threadOnly&&stepsReply===undefined))throw Error('AGY 桌面会话读取失败');
    if(summaryReply.state==='cli'||summaryReply.state==='hidden')return null;
    const row=summaryReply.state==='visible'?summaryReply.row:undefined;
    if(row&&options?.pageSummaries&&!cachedSummary&&options.pageSummaries.size<512){
      const size=(row.title||'').length+(row.preview||'').length+(row.workspace_uris||'').length;
      if(size<=2048)options.pageSummaries.set(session,{row,status:summaryReply.state==='visible'?summaryReply.status:'idle'});
    }
    const hasFile=options?.threadOnly?summaryReply?.hasFile===true:stepsReply!==null&&stepsReply?.hasFile!==false;
    if(!row&&!hasFile)return null;
    const status=summaryReply.state==='visible'?summaryReply.status:'idle';
    const updated=(row?parseNativeTime(row.last_modified_time)||parseNativeTime(row.last_user_input_time):'')||(hasFile?'':new Date().toISOString());
    const title=row?cleanedDesktopTitle(row):'AGY 桌面会话';
    const subagent=row?nativeSubagentMeta(row,title):undefined;
    const thread:ThreadRecord={id:threadId,projectPath:row?workspacePath(row.workspace_uris):'',title,...(subagent?{subagent}:{}),status,createdAt:updated||new Date().toISOString(),updatedAt:updated||new Date().toISOString(),readOnly:false};
    if(options?.threadOnly)return {sessionId:session,revision:row?.revision||'',thread,events:[]};
    const projected=stepsReply&&Array.isArray(stepsReply.events)&&typeof stepsReply.backgroundActive==='boolean'?stepsReply:undefined;
    if(projected){
      if(thread.status==='idle'&&projected.backgroundActive)thread.status='running';
      const metadata:DesktopModelMetadata=stepsReply?.modelUnchanged&&snapshot?snapshot.metadata:stepsReply?.model??{};
      // The steps read verified the hint (or read the model fresh): hand
      // back the snapshot it actually validated so page callers can cache
      // it without a second model RPC. A failed model read (null) and a
      // missing revision never produce a snapshot.
      const stepsRevision=stepsReply?.modelRevision;
      const modelSnapshot:ModelSnapshot|undefined=stepsReply?.modelUnchanged&&snapshot?snapshot
        :stepsReply?.model&&typeof stepsRevision==='string'&&stepsRevision?{revision:stepsRevision,metadata}:undefined;
      return {sessionId:session,revision:row?.revision||'',thread,...(metadata.model?{model:metadata.model}:{}),
        ...(metadata.label?{modelLabel:metadata.label}:{}),effort:agyDesktopModelSelection(metadata.label||metadata.model).effort,
        ...(modelSnapshot?{modelSnapshot}:{}),events:projected.events??[]};
    }
    if(stepsReply===null){
      // The trajectory file is gone but its summary row remains: a legitimately
      // empty transcript, distinct from a failed or unprojected read.
      const metadata:DesktopModelMetadata={};
      return {sessionId:session,revision:row?.revision||'',thread,...(metadata.model?{model:metadata.model}:{}),
        ...(metadata.label?{modelLabel:metadata.label}:{}),effort:agyDesktopModelSelection(metadata.label||metadata.model).effort,
        events:[]};
    }
    throw Error('AGY 桌面会话投影不可用');
  }
  async recentSearchEvents(threadId:string):Promise<GatewayEvent[]>{
    return (await this.readAsync(threadId,undefined,{recentSearch:true}))?.events??[];
  }
  async activityEventsByIds(threadId:string,eventIds:string[]):Promise<(GatewayEvent|null)[]|null>{
    const session=await this.readAsync(threadId,undefined,{eventIds});
    if(!session)return null;
    const events=new Map(session.events.map(event=>[event.eventId,event]));
    return eventIds.map(id=>events.get(id)??null);
  }
}

export const agyDesktopSessions=new AgyDesktopSessions();

export async function readAgyDesktopSession(threadId:string,count?:number,options?:{turns?:number;threadOnly?:boolean;modelSnapshot?:ModelSnapshot}){
  return agyDesktopSessions.readAsync(threadId,count,options);
}

type RustModelBatchEntry=
  |{missing:true}
  |{unchanged:true;revision:string}
  |{error:true}
  |(DesktopModelMetadata&{revision?:string|null})
  |null;

// Delegate stat, unchanged filtering, SQLite reading, and after-read update
// checks to one native `agy_models` batch (bounded to 4 scoped threads).
// Missing, unchanged, DB-error, no-model and changed-during-read entries
// stay distinct: only missing/no-model drop the cached snapshot, while a
// DB error or an unavailable batch keeps it (and its selection) intact.
export async function loadAgyDesktopModels(ids:string[]){
  if(!ids.length)return [];
  const files=ids.map(id=>conversationFile(id.slice('antigravity-'.length)));
  const expected=ids.map(id=>modelSnapshots.get(id)?.revision??null);
  const rows=await rustRead<RustModelBatchEntry[]>('agy_models',{files,revisions:expected});
  return ids.map((id,index)=>{
    const entry=rows?.[index];
    if(!entry||'error' in entry){
      const cached=modelSnapshots.get(id)?.metadata??{};
      return agyDesktopSummarySelection({model:cached.model,modelLabel:cached.label});
    }
    if('missing' in entry){
      modelSnapshots.delete(id);
      return agyDesktopSummarySelection({});
    }
    if('unchanged' in entry){
      const cached=modelSnapshots.get(id)?.metadata??{};
      return agyDesktopSummarySelection({model:cached.model,modelLabel:cached.label});
    }
    const metadata:DesktopModelMetadata={...(entry.model?{model:entry.model}:{}),...(entry.label?{label:entry.label}:{})};
    if(metadata.model&&typeof entry.revision==='string'&&entry.revision){
      if(modelSnapshots.size>=256)modelSnapshots.delete(modelSnapshots.keys().next().value!);
      modelSnapshots.set(id,{revision:entry.revision,metadata});
    }else modelSnapshots.delete(id);
    return agyDesktopSummarySelection({model:metadata.model,modelLabel:metadata.label});
  });
}

/** The transcript preview can fold away the native command that is still active. */
export function agyDesktopRunningTaskCount(session:AgyDesktopSession,status:string=session.thread.status):number{
  if(status!=='running')return 0;
  const seen=new Set<string>();
  let count=0;
  for(let index=session.events.length-1;index>=0;index--){
    const event=session.events[index]!;
    if(event.type==='turn.started'||event.type==='turn.completed')break;
    if((event.type!=='tool.started'&&event.type!=='tool.completed')||!event.itemId||seen.has(event.itemId))continue;
    seen.add(event.itemId);
    if(event.type==='tool.started'&&event.toolName==='run_command'&&'status' in event&&event.status==='running')count++;
  }
  return count;
}

// Mirror desktop conversations into the gateway thread store the way the ZCode
// watcher does, so the sidebar gains them without duplicating CLI-owned ids.
export function watchAgyDesktopSessions(store:StateStore,hub:EventHub,owned:(id:string)=>boolean,sessions:AgyDesktopSessions=agyDesktopSessions){
  let previous=new Map<string,AgyDesktopSession>(),models=new Map<string,{model:string;effort:string}>(),running=false,closed=false;
  const synchronize=async()=>{
    if(running||closed)return;running=true;
    try{
      const listed=await sessions.listAsync(true);
      if(closed)return;
      const current=new Map(listed.map(session=>[session.thread.id,session]));
      const changed:string[]=[];
      let slice=performance.now();
      for(const [id,session] of current){
        if(performance.now()-slice>=12){
          await new Promise<void>(resolve=>setImmediate(resolve));
          if(closed)return;
          slice=performance.now();
        }
        if(owned(id)||store.isThreadHidden(id))continue;
        const old=previous.get(id);
        // A desktop turn ends inside the desktop app: nothing in this process
        // ever emits its turn.completed, so the stored row could stay "running"
        // after the agent finished. The native summary is the authority; publish
        // the terminal event as soon as it reports one, even when the revision
        // itself has not changed (the phone needs the end of the turn it started).
        const stored=lookupStoreThread(store,id),next=session.thread;
        const ended=stored?.status==='running'&&next.status!=='running';
        const revised=old?.revision!==session.revision||!stored;
        if(!revised&&!ended)continue;
        if(!stored||stored.status!==next.status||stored.title!==next.title||stored.projectPath!==next.projectPath||
           stored.updatedAt!==next.updatedAt||next.subagent&&Object.entries(next.subagent).some(([key,value])=>value&&stored.subagent?.[key as keyof typeof next.subagent]!==value)){
          await store.upsertThread(next,next);
          if(closed)return;
        }
        if(ended)hub.publish({type:'turn.completed',threadId:id,status:next.status,createdAt:next.updatedAt},false);
        if(revised)hub.publish({type:'thread.history.changed',threadId:id},false);
        // Generation metadata is provisional while the desktop is running.
        // Reconcile at the idle boundary even when only the status changed.
        if(next.status==='idle')changed.push(id);
      }
      if(changed.length){
        const selections=sessions===agyDesktopSessions
          ?await loadAgyDesktopModels(changed)
          :await Promise.all(changed.map(async id=>agyDesktopSummarySelection(await sessions.summaryAsync(id))));
        if(closed)return;
        const active:{id:string;selection:ReturnType<typeof agyDesktopSummarySelection>}[]=[];
        for(const [index,id] of changed.entries()){
          if(owned(id)||store.isThreadHidden(id))continue;
          active.push({id,selection:selections[index]});
        }
        const metas=active.length?await store.sidebarAgentMeta(active.map(item=>item.id)):null;
        if(closed)return;
        const updates:{id:string;model:string;effort:string}[]=[];
        const changes:{id:string;fromModel:string;toModel:string;fromEffort:string;toEffort:string;effort:string}[]=[];
        for(const {id,selection} of active){
          if(owned(id)||store.isThreadHidden(id)||lookupStoreThread(store,id)?.status==='running'||!selection.model)continue;
          const observed=models.get(id);
          const sameModel=observed?.model===selection.model;
          const effort=selection.effort||(sameModel?observed?.effort||'':'');
          // An unchanged native sample is not a new model selection, even if
          // a more recent gateway request has already updated the preference.
          if(!observed||sameModel&&observed.effort===effort){
            if(!observed)models.set(id,{model:selection.model,effort});
            continue;
          }
          const meta=metas?.get(id);
          const priorMeta=meta?.model?agyDesktopModelSelection(meta.model):null;
          // meta stores the model and its level separately; a suffix-only read
          // would report a false level change on the next pass.
          const prior=priorMeta?{model:priorMeta.model,effort:priorMeta.effort||meta?.effort||''}:observed;
          if(selection.model!==prior.model||effort!==prior.effort){
            updates.push({id,model:selection.model,effort});
            changes.push({id,fromModel:prior.model,toModel:selection.model,fromEffort:prior.effort,toEffort:effort,effort});
          }else models.set(id,{model:selection.model,effort});
        }
        if(updates.length){
          await store.mergeAgentMetaBatch(updates);
          if(closed)return;
          for(const {id,model,effort} of updates)models.set(id,{model,effort});
          for(const change of changes){
            hub.publish({type:'model.changed',threadId:change.id,fromModel:change.fromModel,toModel:change.toModel,fromEffort:change.fromEffort,toEffort:change.toEffort,thinkingLevel:change.effort,text:`${change.fromModel||'Antigravity'} → ${change.toModel}`},false);
          }
        }
      }
      // A conversation deleted in the desktop must not leave a gateway mirror
      // behind. Every candidate is re-verified against the native store right
      // now, so a failed summaries read cannot sweep mirrors away. Mirrors the
      // gateway still holds content for (meta or history) keep their rows; the
      // listing filter hides deleted ones regardless.
      const live=new Set(current.keys());
      const deleted:string[]=[];
      for(const thread of store.threads){
        const id=thread.id;
        if(!id.startsWith('antigravity-')||live.has(id)||owned(id)||store.isThreadHidden(id))continue;
        if(!sessions.isConfirmedDeleted(id,true))continue;
        deleted.push(id);
      }
      if(deleted.length){
        const metas=await store.sidebarAgentMeta(deleted);
        if(closed)return;
        const candidates=deleted.filter(id=>!metas.has(id));
        const histories=candidates.length?await store.hasAgentHistoryBatch(candidates):new Set<string>();
        if(closed)return;
        const eligible:string[]=[];
        for(const id of candidates){
          if(histories.has(id)||owned(id)||store.isThreadHidden(id)||!lookupStoreThread(store,id))continue;
          if(!sessions.isConfirmedDeleted(id,true))continue;
          eligible.push(id);
        }
        if(eligible.length){
          const removed=await store.forgetNativeMirrorsIfUnused(eligible);
          if(closed)return;
          for(const id of eligible)if(removed.has(id))
            hub.publish({type:'thread.history.changed',threadId:id},false);
        }
      }
      previous=current;
      for(const id of models.keys())if(!current.has(id))models.delete(id);
    }catch(error){console.warn('AGY Desktop 会话同步失败:',(error as Error).message);}
    finally{running=false;}
  };
  synchronize();
  const timer=setInterval(synchronize,5000);timer.unref();
  return async()=>{closed=true;clearInterval(timer);};
}
