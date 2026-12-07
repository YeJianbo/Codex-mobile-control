import {promises as fs} from 'node:fs';
import {stripSessionInstructionPrefix} from './agentInstructions.js';
import os from 'node:os';
import path from 'node:path';
import {zstdDecompressSync} from 'node:zlib';
import {isMainThread} from 'node:worker_threads';
import {historyWorkerCall} from './historyWorkers.js';
import {appHome} from './paths.js';
import {watch} from 'chokidar';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';
import type {CodexGoal} from './codexGoals.js';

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

export function deepseekSessionTokens(rows:any[]):DeepseekSessionTokens|null{
  const messages=new Map<string,Record<string,unknown>>();
  const number=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
  type ModelRef={provider:string;model:string};
  let currentModel:ModelRef|undefined,lastWindow:ModelRef|undefined;
  const windows=new Map<string,number>();
  let lastUsage:{index:number;total:number;provider?:string;model?:string}|undefined,lastBoundary=-1;
  rows.forEach((row,index)=>{
    const data=row.data||{};
    if(row.type==='model/selection'&&typeof data.provider==='string'&&typeof data.model==='string')currentModel={provider:data.provider,model:data.model};
    else if(row.type==='request/header'){
      const config=data.header?.config;
      if(typeof config?.provider==='string'&&typeof config.model==='string')currentModel={provider:config.provider,model:config.model};
    }else if(row.type==='request/context'){
      const contextWindow=number(data.contextWindow);
      if(typeof data.provider==='string'&&typeof data.model==='string'&&contextWindow!==null&&contextWindow>0){
        lastWindow={provider:data.provider,model:data.model};windows.set(JSON.stringify([data.provider,data.model]),contextWindow);
      }
    }else if(row.type==='compaction/start'||row.type==='compaction/end'||row.type==='compaction/summary')lastBoundary=index;
    else if(row.type==='assistant/message'&&data.usage){
      messages.set(String(data.message?.id??`${data.turn}:${data.step}`),data.usage);
      const total=number(data.usage.totalTokens);
      if(total!==null){
        const source=data.message?.source;
        lastUsage={index,total,...(typeof source?.provider==='string'&&typeof source.model==='string'?{provider:source.provider,model:source.model}:{})};
        if(typeof source?.provider==='string'&&typeof source.model==='string')currentModel={provider:source.provider,model:source.model};
      }
    }
  });
  if(!messages.size)return null;
  const sum=(values:(number|null)[])=>values.every(value=>value!==null)?values.reduce<number>((total,value)=>total+value!,0):null;
  const usages=[...messages.values()];
  // DSH inputTokens excludes cacheReadTokens, while totalTokens includes them.
  // Native snapshots replace the session total; never add it to an ACP delta.
  const inputs=usages.map(usage=>{const cold=number(usage.inputTokens),cached=number(usage.cacheReadTokens)??0;return cold===null?null:cold+cached;});
  // totalTokens is the request's own prompt+cache+completion count. Summing it
  // yields cumulative session usage, while the newest request is the live
  // context occupancy; compaction and model switches invalidate that snapshot.
  const contextWindow=currentModel?windows.get(JSON.stringify([currentModel.provider,currentModel.model]))??null
    :lastWindow?windows.get(JSON.stringify([lastWindow.provider,lastWindow.model]))??null:null;
  const switched=!!(lastUsage?.provider&&lastUsage.model&&currentModel&&
    (lastUsage.provider!==currentModel.provider||lastUsage.model!==currentModel.model));
  const context=!lastUsage||lastBoundary>lastUsage.index||switched?null:lastUsage.total;
  const contextState=context!==null?'reported':lastUsage&&(lastBoundary>lastUsage.index||switched)?'awaiting_usage':'unavailable';
  return {input:sum(inputs),cached:usages.some(usage=>number(usage.cacheReadTokens)!==null)?usages.reduce((total,usage)=>total+(number(usage.cacheReadTokens)??0),0):null,
    output:sum(usages.map(usage=>number(usage.outputTokens))),reasoning:sum(usages.map(usage=>number(usage.reasoningTokens))),
    total:sum(usages.map((usage,index)=>number(usage.totalTokens)??(inputs[index]!==null&&number(usage.outputTokens)!==null?inputs[index]!+number(usage.outputTokens)!:null))),
    context,contextWindow,contextState};
}

// Harness appends independent Zstandard frames. A one-shot decoder stops at
// the first frame; an incomplete final frame belongs to the active writer.
function deepseekLogFrames(raw:Buffer):Array<[number,number]> {
  const frames:Array<[number,number]>=[];
  let offset=0;
  while(offset<raw.length){
    const start=offset;if(raw.length-offset<5)break;
    if(raw.readUInt32LE(offset)!==0xfd2fb528)throw Error('Invalid DeepSeek Zstandard frame');
    offset+=4;const descriptor=raw[offset++];
    if(descriptor&24)throw Error('Invalid DeepSeek Zstandard descriptor');
    const flag=descriptor>>>6,single=!!(descriptor&32),dict=descriptor&3;
    offset+=(single?0:1)+(dict===3?4:dict)+(flag===0?(single?1:0):1<<flag);
    if(offset>raw.length)break;
    let complete=false;
    while(offset+3<=raw.length){
      const block=raw.readUIntLE(offset,3);offset+=3;
      const type=(block>>>1)&3;if(type===3)throw Error('Invalid DeepSeek Zstandard block');
      offset+=type===1?1:block>>>3;
      if(offset>raw.length)break;
      if(block&1){complete=true;break;}
    }
    if(!complete)break;
    if(descriptor&4)offset+=4;
    if(offset>raw.length)break;
    frames.push([start,offset]);
  }
  return frames;
}

export function deepseekLogBody(raw:Buffer):Buffer {
  const parts:Buffer[]=[];let total=0;
  for(const [start,end] of deepseekLogFrames(raw)){
    const body=zstdDecompressSync(raw.subarray(start,end),{maxOutputLength:128*1024*1024-total});
    total+=body.length;parts.push(body);
  }
  return Buffer.concat(parts);
}

const turnStartCount=(text:string)=>text.split('"type":"turn/start"').length-1;

// Large sessions are hundreds of megabytes once decompressed. Metadata comes
// from the listing and the page only needs the last few turns, so decode the
// header frame plus trailing frames until enough turn starts are visible
// instead of inflating the whole log.
export function deepseekLogTailText(raw:Buffer,turns:number):string|undefined {
  const frames=deepseekLogFrames(raw);if(!frames.length)return undefined;
  const parts:string[]=[];
  let index=frames.length-1,count=0;
  for(;index>=0;index--){
    const [start,end]=frames[index];
    let chunk:string;
    try{chunk=zstdDecompressSync(raw.subarray(start,end),{maxOutputLength:128*1024*1024}).toString('utf8');}
    catch{return undefined;}
    parts.unshift(chunk);
    count+=turnStartCount(chunk);
    if(count>=turns+1)break;
  }
  if(index>0){
    const [start,end]=frames[0];
    try{parts.unshift(zstdDecompressSync(raw.subarray(start,end),{maxOutputLength:128*1024*1024}).toString('utf8'));}
    catch{return undefined;}
  }
  return parts.reduce((text,part)=>(text&&!text.endsWith('\n')?text+'\n':text)+part,'');
}

const iso=(value:unknown,fallback:number)=>new Date(typeof value==='number'&&Number.isFinite(value)?value:fallback).toISOString();
const messageText=(message:any)=>typeof message?.content==='string'?message.content:
  (Array.isArray(message?.content)?message.content:[]).filter((block:any)=>block.type==='text'&&typeof block.text==='string').map((block:any)=>block.text).join('');
export const deepseekAssistantItemId=(sessionId:string,turn:number,step:number)=>`deepseek-assistant:${sessionId}:${turn}:${step}`;

export function projectDeepseekSessionRows(rows:any[],file:string,revision:string,modified:number,metadataOnly=false,overrides?:DeepseekOverrides):NativeSession|null {
  const header=rows[0];
  if(header?.type!=='session'||header.version!==4||typeof header.id!=='string'||typeof header.cwd!=='string'||!header.cwd)return null;
  // DSH writes delegated runs as ordinary sessions with parentSession and
  // delegationDepth set. They were excluded here, which hid every native
  // subagent from the phone even though the transcript is complete.
  const parentSession=typeof header.parentSession==='string'&&header.parentSession?header.parentSession:undefined;
  const subagent=parentSession||header.delegationDepth>0||header.origin==='subagent';
  const id='deepseek-'+header.id,createdAt=iso(header.createdAt,modified);
  const events:GatewayEvent[]=[],messages=new Map<string,number>();
  let title=overrides?.title??'',firstText=overrides?.firstText??'',turnId='',model=overrides?.model,effort=overrides?.effort,status:ThreadRecord['status']=overrides?.status??'idle';
  let goal=overrides?.goal;
  // The child's own descriptor names what the parent asked it to do; the
  // generic session title only repeats the first prompt.
  let descriptor:{label?:string;provider?:string;model?:string;effort?:string}|undefined=overrides?.descriptor;
  for(const row of rows.slice(1)){
    const data=row.data||{},at=iso(row.time,modified);
    if(row.type==='goal/change')goal=data.operation==='clear'?undefined:deepseekGoal(data);
    const base={threadId:id,createdAt:at,eventId:`deepseek-history:${header.id}:${row.seq}:${row.type}`};
    if(row.type==='session/title'&&typeof data.title==='string')title=data.title;
    if(row.type==='subagent/descriptor'){
      const value={label:typeof data.label==='string'?data.label:undefined,
        provider:typeof data.agentProvider==='string'?data.agentProvider:undefined,
        model:typeof data.agentModel==='string'?data.agentModel:undefined,
        effort:typeof data.agentReasoningEffort==='string'?data.agentReasoningEffort:undefined};
      if(value.label||value.provider||value.model)descriptor=value;
    }
    if(row.type==='request/header'){
      const config=data.header?.config;
      if(typeof config?.provider==='string'&&typeof config.model==='string')model='deepseek::'+JSON.stringify([config.provider,config.model]);
      if(typeof config?.reasoningEffort==='string')effort=config.reasoningEffort;
    }
    if(metadataOnly&&row.type==='assistant/message'){
      if(typeof data.message?.source?.provider==='string'&&typeof data.message.source.model==='string')
        model='deepseek::'+JSON.stringify([data.message.source.provider,data.message.source.model]);
      continue;
    }
    if(metadataOnly&&!['turn/start','turn/end','user/message'].includes(row.type))continue;
    if(row.type==='turn/start'){
      turnId=`deepseek-turn:${header.id}:${data.turn}`;status='running';
      events.push({...base,type:'turn.started',turnId});
    }else if(row.type==='turn/end'){
      const kind=data.reason?.kind;
      status=kind==='completed'?'completed':['error','failed'].includes(kind)?'error':'interrupted';
      // The real cause lives at reason.error.message; reason.message is an empty
      // string in native logs. Without it the chat shows a failed turn with no
      // readable reason anywhere.
      const failure=data.reason?.error?.message||data.reason?.message||data.error?.message||(typeof data.error==='string'?data.error:'');
      events.push({...base,type:'turn.completed',turnId,status,...(status==='error'&&failure?{text:String(failure).slice(0,2000)}:{})});
    }else if(row.type==='compaction/start'||row.type==='compaction/end'||row.type==='compaction/summary'){
      const error=typeof data.error==='string'?data.error:data.error?.message;
      const compactStatus=row.type==='compaction/start'?'running':error?(/abort|cancel|取消|中断/i.test(error)?'cancelled':'error'):'ok';
      events.push({...base,type:'context.compaction',itemId:`deepseek-compaction:${header.id}:${data.compactionId}`,status:compactStatus,
        title:compactStatus==='running'?'正在压缩上下文':compactStatus==='ok'?'上下文已压缩':compactStatus==='cancelled'?'压缩已取消':'压缩失败',
        ...(error?{text:error}:row.type==='compaction/summary'&&typeof data.summary==='string'?{text:data.summary}:{})});
    }else if(row.type==='user/message'||row.type==='assistant/message'){
      const message=row.type==='user/message'?data:data.message;
      if(row.type==='user/message'&&message?.source?.kind&&message.source.kind!=='user')continue;
      const content=row.type==='user/message'?stripSessionInstructionPrefix(messageText(message)):messageText(message);
      const text=metadataOnly?content.slice(0,100):content;
      if(!text&&!(row.type==='user/message'&&Array.isArray(message.content)&&message.content.some((part:any)=>part.type==='image'||part.type==='file')))continue;
      const itemId=row.type==='assistant/message'&&Number.isInteger(data.turn)&&Number.isInteger(data.step)?deepseekAssistantItemId(header.id,data.turn,data.step):message.id||`${header.id}:${row.seq}`;
      const event:GatewayEvent=row.type==='user/message'?{...base,type:'user.message',turnId,itemId,text,requestId:message.source?.rpcId}:
        {...base,type:'message.delta',turnId:Number.isInteger(data.turn)?`deepseek-turn:${header.id}:${data.turn}`:turnId,itemId,text,textComplete:true};
      const key=row.type+':'+itemId,previous=messages.get(key);
      if(previous===undefined){messages.set(key,events.length);events.push(event);}else events[previous]=event;
      if(row.type==='user/message'&&!firstText)firstText=text;
      if(row.type==='assistant/message'&&typeof message.source?.provider==='string'&&typeof message.source.model==='string')
        model='deepseek::'+JSON.stringify([message.source.provider,message.source.model]);
    }else if(row.type==='tool/call'){
      events.push({...base,type:'tool.started',turnId,itemId:data.callId,title:data.name,toolName:data.name,detail:data.arguments});
    }else if(row.type==='tool/result'){
      const message=data.message;
      events.push({...base,type:'tool.output',turnId,itemId:message.toolCallId,text:messageText(message)},
        {...base,eventId:base.eventId+':completed',type:'tool.completed',turnId,itemId:message.toolCallId,status:message.isError?'error':'ok'});
    }
  }
  const updated=Math.max(overrides?.updated??0,rows.reduce((latest,row)=>Math.max(latest,Number(row.time)||0),Number(header.createdAt)||0));
  // Lists and watchers need only existence and the newest lifecycle boundary.
  // Tool results and complete replies belong to the explicitly opened history.
  const retained=metadataOnly?[events.find(event=>event.type==='user.message'),events.slice().reverse().find(event=>event.type==='turn.started'||event.type==='turn.completed')].filter(event=>event!==undefined):events;
  const descriptorModel=descriptor?.model&&descriptor.provider?'deepseek::'+JSON.stringify([descriptor.provider,descriptor.model]):undefined;
  const subagentThread=subagent?{subagent:{
    ...(parentSession?{parentThreadId:'deepseek-'+parentSession}:{}),
    role:'deepseek-subagent',
    ...(descriptor?.label?{task:descriptor.label,nickname:descriptor.label}:{}),
  } as ThreadRecord['subagent']}:{};
  return {sessionId:header.id,file,revision,model:model||descriptorModel,effort:effort||descriptor?.effort,events:retained,tokens:overrides&&'tokens'in overrides?overrides.tokens??null:deepseekSessionTokens(rows),
    thread:{id,projectPath:header.cwd,title:descriptor?.label||title||firstText.slice(0,100)||'新会话',status,goal,createdAt,updatedAt:iso(updated,modified),...subagentThread}};
}

export function deepseekSessionFromRows(rows:any[],file:string,revision:string,modified:number,metadataOnly=false,overrides?:DeepseekOverrides):NativeSession|null {
  const session=projectDeepseekSessionRows(rows,file,revision,modified,metadataOnly,overrides);
  // Catalog probes create empty sessions; they are not conversations.
  return session?.events.some(event=>event.type==='user.message')?session:null;
}

const parseDeepseekLine=(line:string):any|undefined=>{
  if(!line)return undefined;
  try{return JSON.parse(line);}catch{return undefined;}
};
const parseDeepseekLines=(lines:string[]):any[]=>lines.flatMap(line=>{const row=parseDeepseekLine(line);return row===undefined?[]:[row];});
/** Line index of the (turns+1)-th newest turn/start, so the caller keeps an
 * extra turn for hasMore. 1 means there are not enough turns: read everything. */
function deepseekTurnStart(lines:string[],turns:number):number{
  let seen=0;
  for(let index=lines.length-1;index>=1;index--){
    if(!lines[index].includes('"type":"turn/start"'))continue;
    if(seen++>=Math.max(0,turns))return index;
  }
  return 1;
}
function lastDeepseekRow(lines:string[],marker:string,predicate?:(row:any)=>boolean):any|undefined{
  for(let index=lines.length-1;index>=1;index--){
    if(!lines[index].includes(marker))continue;
    const row=parseDeepseekLine(lines[index]);
    if(row&&(!predicate||predicate(row)))return row;
  }
  return undefined;
}
/** Header values a tail page no longer contains: title, descriptor, goal,
 * model/effort, updated time and token accounting. Only rows that actually
 * influence those values are parsed instead of the whole transcript. */
function deepseekOverrides(lines:string[],modified:number):DeepseekOverrides{
  const titleRow=lastDeepseekRow(lines,'"type":"session/title"',row=>typeof row.data?.title==='string');
  const descriptorRow=lastDeepseekRow(lines,'"type":"subagent/descriptor"');
  const goalRow=lastDeepseekRow(lines,'"type":"goal/change"');
  const headerRow=lastDeepseekRow(lines,'"type":"request/header"');
  const assistantRow=lastDeepseekRow(lines,'"type":"assistant/message"',row=>typeof row.data?.message?.source?.provider==='string'&&typeof row.data.message.source.model==='string');
  const firstUserLine=lines.slice(1).find(line=>line.includes('"type":"user/message"'));
  const firstUserRow=firstUserLine?parseDeepseekLine(firstUserLine):undefined;
  const firstText=firstUserRow?stripSessionInstructionPrefix(messageText(firstUserRow.data)).slice(0,100):undefined;
  let updated=modified;
  for(let index=lines.length-1;index>=1;index--){
    const match=/"time":(\d+)/.exec(lines[index]);
    if(match){updated=Number(match[1]);break;}
  }
  let model:string|undefined,effort:string|undefined;
  const config=headerRow?.data?.header?.config;
  if(typeof config?.provider==='string'&&typeof config.model==='string')model='deepseek::'+JSON.stringify([config.provider,config.model]);
  if(typeof config?.reasoningEffort==='string')effort=config.reasoningEffort;
  const source=assistantRow?.data?.message?.source;
  if(typeof source?.provider==='string'&&typeof source.model==='string')model='deepseek::'+JSON.stringify([source.provider,source.model]);
  let descriptor:{label?:string;provider?:string;model?:string;effort?:string}|undefined;
  if(descriptorRow){
    const data=descriptorRow.data||{};
    const value={label:typeof data.label==='string'?data.label:undefined,
      provider:typeof data.agentProvider==='string'?data.agentProvider:undefined,
      model:typeof data.agentModel==='string'?data.agentModel:undefined,
      effort:typeof data.agentReasoningEffort==='string'?data.agentReasoningEffort:undefined};
    if(value.label||value.provider||value.model)descriptor=value;
  }
  const goal=goalRow?(goalRow.data?.operation==='clear'?undefined:deepseekGoal(goalRow.data)):undefined;
  // Token accounting walks model/context/compaction/usage rows in order; feed
  // it only those lines, which is a few hundred out of tens of thousands.
  const tokenRows:any[]=[];
  for(const line of lines){
    if(!line)continue;
    if(line.includes('"usage"')||line.includes('"type":"model/selection"')||line.includes('"type":"request/header"')||line.includes('"type":"request/context"')||line.includes('"type":"compaction/')){
      const row=parseDeepseekLine(line);if(row)tokenRows.push(row);
    }
  }
  return {title:titleRow?.data?.title,firstText,model,effort,descriptor,goal,tokens:deepseekSessionTokens(tokenRows),updated};
}

export async function readDeepSeekNativeSession(file:string,revision:string,modified:number,metadataOnly=false,window?:DeepseekReadWindow,overrides?:DeepseekOverrides):Promise<NativeSession|null>{
  const raw=await fs.readFile(file);
  // With listing metadata supplying the header values, only the tail frames
  // need inflating. Fall back to the whole log when the tail cannot prove it
  // holds every requested turn.
  if(window?.turns!==undefined&&overrides&&file.endsWith('.zstd')){
    const text=deepseekLogTailText(raw,window.turns);
    if(text){
      const lines=text.split('\n'),start=deepseekTurnStart(lines,window.turns);
      const header=start>1?parseDeepseekLine(lines[0]):undefined;
      if(header){
        const session=deepseekSessionFromRows([header,...parseDeepseekLines(lines.slice(start))],file,revision,modified,metadataOnly,overrides);
        if(session)return session;
      }
    }
  }
  const body=file.endsWith('.zstd')?deepseekLogBody(raw):raw;
  const lines=body.toString('utf8').split('\n');
  const start=window?.turns===undefined?1:deepseekTurnStart(lines,window.turns);
  if(start<=1)return deepseekSessionFromRows(parseDeepseekLines(lines),file,revision,modified,metadataOnly,overrides);
  const header=parseDeepseekLine(lines[0]);
  if(!header)return null;
  const rows=[header,...parseDeepseekLines(lines.slice(start))];
  return deepseekSessionFromRows(rows,file,revision,modified,metadataOnly,overrides??deepseekOverrides(lines,modified));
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

export class DeepSeekNativeSessions {
  private files=new Map<string,{revision:string;session:NativeSession|null}>();
  private sessions=new Map<string,NativeSession>();
  private aliases:()=>Map<string,string>=()=>new Map();
  private aliasedThreads=new Set<string>();
  private reading?:Promise<void>;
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
  private summariesJson='';
  private summariesTimer?:NodeJS.Timeout;
  private readonly summaryCacheFile=path.join(appHome(),'cache','deepseek-native-summaries-v2.json');
  constructor(private root=path.join(nativeHome(),'sessions')){}
  setAliases(aliases:()=>Map<string,string>){
    this.aliases=()=>{const current=aliases();this.aliasedThreads=new Set(current.values());return current;};
    this.aliases();
  }
  invalidate(file?:string){
    if(file)this.dirtyDirectories.add(path.dirname(file));
    else this.scannedAt=0;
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
  async list():Promise<NativeSession[]> {
    if(this.reading||this.dirtyDirectories.size||Date.now()-this.scannedAt>=30000){
      this.reading??=(this.scannedAt&&this.dirtyDirectories.size?this.scanChanged():this.scan()).finally(()=>{this.reading=undefined;});
      await this.reading;
    }
    const aliases=this.aliases();return [...this.sessions.values()].map(session=>this.materialize(session,aliases));
  }
  async read(threadId:string,window?:DeepseekReadWindow):Promise<NativeSession|null>{
    if(!threadId.startsWith('deepseek-'))return null;
    const metadata=(await this.list()).find(session=>session.thread.id===threadId);if(!metadata)return null;
    const key=`${metadata.file}|${metadata.revision}|${window?.turns!==undefined?'t'+window.turns:'full'}`;
    const cached=this.histories.get(key);
    if(cached){this.histories.delete(key);this.histories.set(key,cached);return this.materialize(cached.session,this.aliases());}
    let reading=this.historyReads.get(key);
    if(!reading){
      const modified=Number(metadata.revision.split(':')[1]);
      // The sidebar scan already decoded this file's title, goal, model,
      // status and token accounting. Reuse it instead of making the page read
      // scan every line again for values that are not in the tail page.
      const subagent=metadata.thread.subagent;
      const overrides:DeepseekOverrides={
        title:metadata.thread.title,model:metadata.model,effort:metadata.effort,
        goal:metadata.thread.goal,status:metadata.thread.status,tokens:metadata.tokens??null,
        updated:Date.parse(metadata.thread.updatedAt)||undefined,
        ...(subagent?{descriptor:{label:subagent.task||subagent.nickname}}:{}),
      };
      reading=(isMainThread?historyWorkerCall<NativeSession|null>('readDeepSeekNativeSession',[metadata.file,metadata.revision,modified,false,window,overrides]):
        readDeepSeekNativeSession(metadata.file,metadata.revision,modified,false,window,overrides))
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
  async usage(sessionId:string){return (await this.list()).find(session=>session.sessionId===sessionId)?.tokens??null;}
  isAliasedThread(threadId:string){return this.aliasedThreads.has(threadId);}
  private async scanChanged(){
    const directories=[...this.dirtyDirectories];
    for(const directory of directories)this.dirtyDirectories.delete(directory);
    for(const directory of directories){
      const present=new Set<string>(),session=await this.scanDirectory(directory,present);
      for(const [id,previous] of this.sessions)if(path.dirname(previous.file)===directory)this.sessions.delete(id);
      for(const [file,cached] of this.files)if(path.dirname(file)===directory&&!present.has(file)){
        if(cached.session)this.sessions.delete(cached.session.sessionId);
        this.files.delete(file);
      }
      if(session)this.sessions.set(session.sessionId,session);
    }
  }
  private async directories(directory:string){
    try{return (await fs.readdir(directory,{withFileTypes:true})).filter(entry=>entry.isDirectory()).map(entry=>path.join(directory,entry.name));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
  }
  private async scanDirectory(directory:string,present:Set<string>):Promise<NativeSession|null>{
    const names:string[]=await fs.readdir(directory).catch(()=>[]);
    const name=['session.v4.jsonl.zstd','session.v4.jsonl'].find(name=>names.includes(name));
    if(!name)return null;
    const file=path.join(directory,name);present.add(file);
    try{
      const stat=await fs.stat(file),revision=`${stat.size}:${stat.mtimeMs}`;
      let cached=this.files.get(file);
      if(cached?.revision!==revision){
        const session=await this.decodeMetadata(file,revision,stat.mtimeMs);
        cached={revision,session};this.files.set(file,cached);
      }
      return cached.session;
    }catch(error){
      // Preserve the last complete snapshot during native atomic writes.
      console.warn('DeepSeek session read failed:',path.basename(directory),(error as Error).message);
      return this.files.get(file)?.session??null;
    }
  }
  /** The background metadata decode of one native file. Tests override this to
   * prove the persisted summaries avoid re-decoding unchanged files. */
  protected async decodeMetadata(file:string,revision:string,modified:number):Promise<NativeSession|null>{
    return isMainThread?historyWorkerCall<NativeSession|null>('readDeepSeekNativeSession',[file,revision,modified,true],'background'):
      readDeepSeekNativeSession(file,revision,modified,true);
  }
  private async loadSummaries(){
    if(this.summariesLoaded)return;
    this.summariesLoaded=true;
    try{
      const parsed=JSON.parse(await fs.readFile(this.summaryCacheFile,'utf8')) as
        {version?:number;root?:string;entries?:Record<string,{revision?:string;session?:NativeSession}>};
      if(parsed?.version!==2||parsed.root!==this.root)return;
      for(const [file,entry] of Object.entries(parsed.entries??{})){
        if(typeof entry?.revision!=='string'||entry.session?.sessionId===undefined||entry.session?.file!==file)continue;
        if(!this.files.has(file))this.files.set(file,{revision:entry.revision,session:entry.session});
      }
    }catch{/* a missing or corrupt cache only costs one cold scan */}
  }
  private async saveSummaries(){
    // Only non-null sessions persist; a failed decode re-decodes next start.
    const entries:Record<string,{revision:string;session:NativeSession}>={};
    for(const [file,cached] of this.files)if(cached.session)entries[file]={revision:cached.revision,session:cached.session};
    const json=JSON.stringify({version:2,root:this.root,entries});
    if(json===this.summariesJson)return;
    // The 5s throttle must not drop the trailing write: when skipped, schedule
    // one so the disk never stays behind what was already serialized.
    if(Date.now()-this.summariesAt<5000){
      if(!this.summariesTimer)this.summariesTimer=setTimeout(()=>{this.summariesTimer=undefined;void this.saveSummaries().catch(()=>{});},5000).unref();
      return;
    }
    try{
      await fs.mkdir(path.dirname(this.summaryCacheFile),{recursive:true});
      const tmp=`${this.summaryCacheFile}.tmp-${process.pid}`;
      await fs.writeFile(tmp,json,'utf8');
      await fs.rename(tmp,this.summaryCacheFile);
      // Only a durable write counts as up to date; a failure leaves the next
      // scan (or the trailing timer) responsible for retrying.
      this.summariesAt=Date.now();this.summariesJson=json;
    }catch{/* summaries are an optimization; losing them costs one cold scan */}
  }
  private async scan(){
    await this.loadSummaries();
    const present=new Set<string>(),sessions=new Map<string,NativeSession>();
    const concurrency=8,workspaces=await this.directories(this.root),directories:string[]=[];
    for(let index=0;index<workspaces.length;index+=concurrency){
      directories.push(...(await Promise.all(workspaces.slice(index,index+concurrency).map(workspace=>this.directories(workspace)))).flat());
    }
    const snapshots:Array<NativeSession|null>=new Array(directories.length);let cursor=0;
    await Promise.all(Array.from({length:Math.min(concurrency,directories.length)},async()=>{
      while(cursor<directories.length){const index=cursor++;snapshots[index]=await this.scanDirectory(directories[index]!,present);}
    }));
    // Read completion order must not change which file wins for a duplicate ID.
    for(const session of snapshots)if(session)sessions.set(session.sessionId,session);
    for(const file of this.files.keys())if(!present.has(file))this.files.delete(file);
    this.sessions=sessions;this.scannedAt=Date.now();
    await this.saveSummaries();
  }
}

export const deepseekNativeSessions=new DeepSeekNativeSessions();

export async function watchDeepSeekSessions(store:StateStore,hub:EventHub,owned:(id:string)=>boolean){
  deepseekNativeSessions.setAliases(()=>new Map(store.threads.filter(thread=>thread.id.startsWith('deepseek-')).flatMap(thread=>{
    const session=store.readAgentMeta(thread.id)?.session;return typeof session==='string'?[[session,thread.id]]:[];
  })));
  let previous=new Map((await deepseekNativeSessions.list()).map(session=>[session.sessionId,session]));
  const watcher=watch(path.join(nativeHome(),'sessions'),{ignoreInitial:true,depth:3,awaitWriteFinish:{stabilityThreshold:250,pollInterval:100}});
  let timer:NodeJS.Timeout|undefined,running=false,pending=false,closed=false;
  const synchronize=async()=>{
    if(running){pending=true;return;}
    running=true;
    try{
      do{
        pending=false;
        const current=new Map((await deepseekNativeSessions.list()).map(session=>[session.sessionId,session]));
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
  return async()=>{closed=true;clearTimeout(timer);await watcher.close();};
}
