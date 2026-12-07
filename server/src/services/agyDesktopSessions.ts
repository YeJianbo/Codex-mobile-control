import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';
import {agyNativeFields} from './agyGenerationUsage.js';
import {agyFormatToolTitle,agyNormalizeChecklistText,agyToolLabel} from './agentProtocol.js';
import {editedFilePaths,textChangeDiff} from './agentFileChanges.js';
import type {FileChangeSummary} from './fileChanges.js';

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
// Per-row existsSync dominates the watcher cycle on Windows; one directory
// read answers every row's membership for the same snapshot. An unreadable or
// missing directory behaves like before: no row passes the file checks.
// Names are matched case-insensitively, like the existsSync checks they replaced.
function directoryNames(dir:string):Set<string>|null{
  try{return new Set(fs.readdirSync(dir).map(name=>name.toLowerCase()));}catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?new Set():null;}
}
function fileRevision(file:string):string{
  try{const stat=fs.statSync(file);return `${stat.size}:${stat.mtimeMs}`;}catch{return '';}
}

const displayVariant=/\s*\((low|medium|high|xhigh|max)\)\s*$/i;
export function agyDesktopModelSelection(raw?:string):{model:string;effort:string;base:string}{
  const value=String(raw||'').replace(/^antigravity::(?:desktop\/)?/,'').trim();
  const displayMatch=displayVariant.exec(value);
  if(displayMatch){
    const effort=displayMatch[1].toLowerCase();
    const base=value.slice(0,displayMatch.index).trim().toLowerCase().replace(/\s+/g,'-');
    return {model:base?`antigravity::desktop/${base}`:'',effort,base};
  }
  const effort=/-(low|medium|high|xhigh|max)$/i.exec(value)?.[1]?.toLowerCase()||'';
  const base=value.replace(/-(?:low|medium|high|xhigh|max)$/i,'');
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

export type AgyDesktopSession={sessionId:string;revision:string;thread:ThreadRecord;model?:string;modelLabel?:string;effort?:string;events:GatewayEvent[]};

// Gateway-owned CLI/ACP conversations have their own IDs and stored sessions;
// desktop mirrors use native IDs directly and never acquire a CLI session.
export function agySessionHarness(meta?:{session?:string;transport?:string}):'antigravity'|'agy-desktop'{
  return meta?.session||meta?.transport==='cli'||meta?.transport==='acp'?'antigravity':'agy-desktop';
}

function openReadOnly(file:string):DatabaseSync|null{
  if(!fs.existsSync(file))return null;
  try{const db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=1000');return db;}
  catch{return null;}
}
function withSummaries<T>(run:(db:DatabaseSync)=>T):T|null{
  const db=openReadOnly(summariesFile());
  if(!db)return null;
  try{return run(db);}catch{return null;}
  finally{db.close();}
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
function desktopStatus(status:unknown,killed:unknown,notFullyIdle:unknown=0):ThreadRecord['status']{
  if(killed)return 'interrupted';
  const text=String(status||'');
  if(Boolean(notFullyIdle)||/RUNNING|EXECUTING|ACTIVE|WAITING_INPUT/i.test(text))return 'running';
  if(/FAIL|ERROR/i.test(text))return 'error';
  return 'idle';
}
// agyNativeFields keeps only the first occurrence per field; trajectory steps
// repeat nested messages, so collect every value in order.
function walkFields(bytes:Uint8Array):Map<number,(number|Buffer)[]>{
  const data=Buffer.from(bytes),values=new Map<number,(number|Buffer)[]>();let offset=0;
  const integer=()=>{
    let value=0,shift=0;
    for(let count=0;count<10&&offset<data.length;count++){
      const byte=data[offset++];value+=(byte&127)*2**shift;
      if(!(byte&128))return value;
      shift+=7;
    }
    throw Error('截断的轨迹字段');
  };
  const push=(field:number,value:number|Buffer)=>{const list=values.get(field);if(list)list.push(value);else values.set(field,[value]);};
  while(offset<data.length){
    const tag=integer(),field=Math.floor(tag/8),wire=tag%8;
    if(!field||wire===3||wire===4)throw Error('不支持的轨迹字段');
    if(wire===0){push(field,integer());}
    else if(wire===2){
      const size=integer();if(offset+size>data.length)throw Error('截断的轨迹字段');
      push(field,data.subarray(offset,offset+size));offset+=size;
    }else if(wire===1||wire===5){offset+=wire===1?8:4;if(offset>data.length)throw Error('截断的轨迹字段');}
    else throw Error('不支持的轨迹字段');
  }
  return values;
}
type StepTimes={createdAt:string;createdMs:number|null;completedAt:string;completedMs:number|null;durationMs?:number};
function timestampMs(buf:unknown):number|null{
  if(!Buffer.isBuffer(buf))return null;
  try{
    const stamp=agyNativeFields(buf);
    const seconds=stamp.get(1);
    if(typeof seconds!=='number'||seconds<=1e9)return null;
    const nanos=stamp.get(2);
    return Math.round(seconds*1000+(typeof nanos==='number'&&nanos>0?nanos/1e6:0));
  }catch{return null;}
}
function stepTimes(payload:Uint8Array):StepTimes{
  try{
    const headerBuf=agyNativeFields(payload).get(5);
    if(!Buffer.isBuffer(headerBuf))return {createdAt:'',createdMs:null,completedAt:'',completedMs:null};
    const header=agyNativeFields(headerBuf);
    const createdMs=timestampMs(header.get(1));
    const completedMs=timestampMs(header.get(8))??timestampMs(header.get(7))??timestampMs(header.get(6));
    const createdAt=createdMs?new Date(createdMs).toISOString():'';
    const completedAt=completedMs?new Date(completedMs).toISOString():createdAt;
    const durationMs=createdMs&&completedMs&&completedMs>=createdMs?completedMs-createdMs:undefined;
    return {createdAt,createdMs,completedAt,completedMs,durationMs};
  }catch{return {createdAt:'',createdMs:null,completedAt:'',completedMs:null};}
}
function textOf(values:(number|Buffer)[]|undefined):string{
  const first=values?.find(entry=>Buffer.isBuffer(entry));
  return Buffer.isBuffer(first)?first.toString('utf8'):'';
}
function tryWalkFields(buf:unknown):Map<number,(number|Buffer)[]>|null{
  if(!Buffer.isBuffer(buf)||buf.length===0)return null;
  try{const m=walkFields(buf);return m.size?m:null;}catch{return null;}
}
function unwrapProtoText(buf:Buffer):string{
  const sub=tryWalkFields(buf);
  const f1=sub?textOf(sub.get(1)):'';
  return f1||buf.toString('utf8');
}
function fileUriToLocal(uri:string):string{
  const trimmed=uri.trim();
  if(!trimmed)return '';
  if(!trimmed.startsWith('file://'))return process.platform==='win32'&&/^[A-Za-z]:\//.test(trimmed)?trimmed.replace(/\//g,'\\'):trimmed;
  try{
    let local=decodeURIComponent(trimmed.slice('file://'.length));
    if(/^\/[A-Za-z]:\//.test(local))local=local.slice(1);
    return process.platform==='win32'?local.replace(/\//g,'\\'):local;
  }catch{return trimmed;}
}
function stripStepTimestamps(text:string):string{
  if(!text)return '';
  return text.replace(/^(?:Created At|Completed At):[^\r\n]*(?:\r?\n)?/gm,'').trim();
}
function safeJsonObject(raw:string):Record<string,unknown>|undefined{
  if(!raw)return undefined;
  try{
    const parsed=JSON.parse(raw);
    return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed as Record<string,unknown>:undefined;
  }catch{return undefined;}
}
type StepRow={idx:number;step_type:number;status:number;step_payload:Uint8Array};
type DesktopToolResult={
  idx:number;callId:string;toolName:string;rawParams:string;times:StepTimes;ok:boolean;cancelled:boolean;finished:boolean;
  verb:string;summary:string;focusOrCount:string;checklist:string;output:string;
  files:string[];fileChanges:FileChangeSummary[];readTarget:string;
  command:string;cwd:string;exitCode?:number;subagentRole:string;subagentId:string;
};
function parseStep132(row:StepRow):DesktopToolResult|null{
  try{
    const fields=walkFields(row.step_payload);
    const times=stepTimes(row.step_payload);
    const hdrBuf=fields.get(5)?.find(entry=>Buffer.isBuffer(entry));
    const hdr=hdrBuf?walkFields(hdrBuf):new Map<number,(number|Buffer)[]>();
    const callBuf=hdr.get(4)?.find(entry=>Buffer.isBuffer(entry));
    const call=callBuf?walkFields(callBuf):new Map<number,(number|Buffer)[]>();
    const callId=textOf(call.get(1));
    const toolName=textOf(call.get(2));
    const rawParams=textOf(call.get(3));
    const statusNum=Number(fields.get(4)?.[0]??row.status??0);
    const f140Buf=fields.get(140)?.find(entry=>Buffer.isBuffer(entry));
    const f140=f140Buf?walkFields(f140Buf):new Map<number,(number|Buffer)[]>();
    const m2Buf=f140.get(2)?.find(entry=>Buffer.isBuffer(entry));
    const m2=m2Buf?walkFields(m2Buf):new Map<number,(number|Buffer)[]>();
    const rawOutput=stripStepTimestamps(textOf(m2.get(1)));
    const f3Buf=m2.get(3)?.find(entry=>Buffer.isBuffer(entry));
    const f3=f3Buf?walkFields(f3Buf):new Map<number,(number|Buffer)[]>();
    const verb=textOf(f3.get(5));
    const focusOrCount=textOf(f3.get(1));
    const checklist=textOf(f3.get(2));
    let summary='',readTarget='',command='',cwd='',stdout='',subagentRole='',subagentId='';
    let exitCode:number|undefined;
    const files:string[]=[],fileChanges:FileChangeSummary[]=[];
    for(const entry of f3.get(9)||[]){
      if(!Buffer.isBuffer(entry))continue;
      const sub=tryWalkFields(entry);
      if(!sub){
        const raw=entry.toString('utf8').trim();
        if(raw.startsWith('file://')){const p=fileUriToLocal(raw);if(p&&!files.includes(p))files.push(p);}
        else if(raw&&!summary)summary=raw;
        continue;
      }
      const rangeBuf=sub.get(2)?.find(item=>Buffer.isBuffer(item));
      if(Buffer.isBuffer(rangeBuf)){
        const rSub=tryWalkFields(rangeBuf);
        const rUri=rSub?textOf(rSub.get(1)):'';
        if(rUri){
          const p=fileUriToLocal(rUri);
          if(p&&!files.includes(p))files.push(p);
          const sLine=Number(rSub?.get(2)?.[0]),eLine=Number(rSub?.get(3)?.[0]);
          const base=path.basename(p||rUri);
          if(!readTarget)readTarget=Number.isFinite(sLine)&&sLine>0?`${base}#L${sLine}${Number.isFinite(eLine)&&eLine>=sLine?`-${eLine}`:''}`:base;
        }else{
          const raw2=rangeBuf.toString('utf8').trim();
          if(raw2.startsWith('file://')){const p=fileUriToLocal(raw2);if(p&&!files.includes(p))files.push(p);}
          else{
            const unwrapped=unwrapProtoText(rangeBuf).trim();
            if(unwrapped.startsWith('file://')){const p=fileUriToLocal(unwrapped);if(p&&!files.includes(p))files.push(p);}
          }
        }
      }
      const changeBuf=sub.get(4)?.find(item=>Buffer.isBuffer(item));
      if(Buffer.isBuffer(changeBuf)){
        const cSub=tryWalkFields(changeBuf);
        const cUri=cSub?textOf(cSub.get(1)):'';
        const cPath=cUri?fileUriToLocal(cUri):'';
        if(cPath){
          if(!files.includes(cPath))files.push(cPath);
          const countsBuf=cSub?.get(2)?.find(item=>Buffer.isBuffer(item));
          const counts=Buffer.isBuffer(countsBuf)?tryWalkFields(countsBuf):null;
          const added=typeof counts?.get(1)?.[0]==='number'?counts.get(1)![0] as number:undefined;
          const removed=typeof counts?.get(2)?.[0]==='number'?counts.get(2)![0] as number:undefined;
          fileChanges.push({path:cPath,...(added!==undefined?{added}:{}),...(removed!==undefined?{removed}:{})});
        }
      }
      const agentBuf=sub.get(5)?.find(item=>Buffer.isBuffer(item));
      if(Buffer.isBuffer(agentBuf)){
        const aSub=tryWalkFields(agentBuf);
        if(aSub){
          subagentId=subagentId||textOf(aSub.get(1));
          subagentRole=subagentRole||textOf(aSub.get(2));
        }
      }
      const txt1=textOf(sub.get(1)).trim();
      if(txt1){
        if(txt1.startsWith('file://')){const p=fileUriToLocal(txt1);if(p&&!files.includes(p))files.push(p);}
        else if(!summary)summary=txt1;
      }
    }
    const f10Buf=f3.get(10)?.find(entry=>Buffer.isBuffer(entry));
    if(Buffer.isBuffer(f10Buf)){
      const m10=tryWalkFields(f10Buf);
      const cmdBuf=m10?.get(3)?.find(item=>Buffer.isBuffer(item));
      if(Buffer.isBuffer(cmdBuf)){
        const cm=tryWalkFields(cmdBuf);
        if(cm){
          command=textOf(cm.get(1));
          cwd=textOf(cm.get(2));
          if(typeof cm.get(3)?.[0]==='number')exitCode=cm.get(3)![0] as number;
          stdout=textOf(cm.get(4));
        }
      }
      const subBuf=m10?.get(4)?.find(item=>Buffer.isBuffer(item));
      if(Buffer.isBuffer(subBuf)){
        const sm=tryWalkFields(subBuf);
        if(sm){
          subagentId=subagentId||textOf(sm.get(1));
          subagentRole=subagentRole||textOf(sm.get(2));
        }
      }
      if(!summary&&!stdout&&m10){
        const extra=textOf(m10.get(1)).trim();
        if(extra&&!command&&!rawOutput)stdout=extra;
      }
    }
    const output=(stdout||rawOutput).trim();
    // CortexStepStatus (from language_server.exe): DONE=3, INVALID=4,
    // CLEARED=5, CANCELED=6, ERROR=7, INTERRUPTED=12. Reading 7 as "cancelled"
    // left a genuinely canceled command (6) unfinished forever, so its
    // tool.started stayed at status="running" and the phone counted a task that
    // had already stopped. INVALID/CLEARED stay unsettled here: no observed
    // trajectory hit them mid-turn, and treating them as terminal could hide a
    // command that is still executing.
    const cancelled=statusNum===6||statusNum===12;
    const finished=statusNum===3||cancelled||statusNum===7;
    const ok=statusNum===3&&(exitCode===undefined||exitCode===0);
    return {idx:row.idx,callId,toolName,rawParams,times,ok,cancelled,finished,verb,summary,focusOrCount,checklist,output,
      files,fileChanges,readTarget,command,cwd,exitCode,subagentRole,subagentId};
  }catch{return null;}
}
function editDiffSnippet(params:Record<string,unknown>|undefined,filePath:string):string{
  if(!params||!filePath)return '';
  const target=typeof params.Target==='string'?params.Target:typeof params.TargetContent==='string'?params.TargetContent:'';
  const replacement=typeof params.Replacement==='string'?params.Replacement:typeof params.ReplacementContent==='string'?params.ReplacementContent:'';
  if(target||replacement)return textChangeDiff(filePath,target,replacement).slice(0,8000);
  const content=typeof params.Content==='string'?params.Content:typeof params.CodeContent==='string'?params.CodeContent:'';
  return content?textChangeDiff(filePath,'',content).slice(0,8000):'';
}
function conversationEvents(threadId:string,session:string,rows:StepRow[],finalStatus:ThreadRecord['status']):GatewayEvent[]{
  const events:GatewayEvent[]=[];
  const event=(type:GatewayEvent['type'],eventId:string,createdAt:string,extra:Record<string,unknown>={})=>
    events.push({type,threadId,eventId,createdAt,...extra} as GatewayEvent);
  const turn='agy-dt-'+session;
  const step132ByCallId=new Map<string,DesktopToolResult>();
  for(const row of rows){
    if(row.step_type!==132)continue;
    const parsed=parseStep132(row);
    if(parsed?.callId)step132ByCallId.set(parsed.callId,parsed);
  }
  const consumed132=new Set<number>();
  // Split rows into logical turns delimited by step_type = 14 (user message).
  const turnSegments:StepRow[][]=[];
  for(const row of rows){
    if(row.step_type===14||turnSegments.length===0)turnSegments.push([row]);
    else turnSegments[turnSegments.length-1].push(row);
  }
  const emitTool=(turnId:string,itemId:string,toolName:string,rawParams:string,fallbackTime:StepTimes,matched:DesktopToolResult|null,allowPending:boolean)=>{
    const times=matched?.times??fallbackTime;
    const startAt=times.createdAt||fallbackTime.createdAt;
    const endAt=times.completedAt||startAt;
    const durationMs=times.durationMs;
    const params=safeJsonObject(rawParams);
    if(toolName==='update_steps'){
      const checklistText=matched?.checklist?agyNormalizeChecklistText(matched.checklist):
        Array.isArray(params?.steps)?(params.steps as any[]).map(s=>`${s.status==='done'?'✓':s.status==='in_progress'?'进行中':s.status==='skipped'?'跳过':s.status==='failed'?'失败':'待开始'} ${s.title||''}`).join('\n'):'';
      if(checklistText){
        const stepCountLabel=matched?.focusOrCount?` · ${matched.focusOrCount.replace(/(\d+)\s*steps?/i,'$1 步')}`:'';
        event('plan.updated',`${itemId}:plan`,endAt||startAt,{itemId,turnId,title:`任务清单${stepCountLabel}`,text:checklistText,status:matched?.cancelled?'cancelled':'ok'});
        return;
      }
    }
    const edited=editedFilePaths(toolName,params);
    const files=matched?.files.length?matched.files:edited;
    const fileChanges=matched?.fileChanges.length?matched.fileChanges:undefined;
    const command=matched?.command||(typeof params?.CommandLine==='string'?params.CommandLine:typeof params?.command==='string'?params.command:'');
    const cwd=matched?.cwd||(typeof params?.Cwd==='string'?params.Cwd:typeof params?.cwd==='string'?params.cwd:'');
    const isSubagent=toolName.endsWith('_subagent')||toolName==='define_subagent'||toolName==='manage_subagents'||!!matched?.subagentRole;
    const targetHint=matched?.readTarget||matched?.subagentRole||(toolName==='update_focus'?matched?.focusOrCount||(typeof params?.focus==='string'?params.focus:''):'')||(files.length?files.map(f=>path.basename(f)).join(', '):'');
    const title=agyFormatToolTitle(toolName,{verb:matched?.verb,summary:matched?.summary,target:targetHint,params});
    const cleanParamsDetail=(()=>{
      if(toolName==='update_focus')return matched?.focusOrCount||(typeof params?.focus==='string'?params.focus:'')||undefined;
      if(command)return JSON.stringify({command,...(cwd?{cwd}:{})});
      if(rawParams)return rawParams.slice(0,2000);
      return undefined;
    })();
    const isEditTool=edited.length>0||!!matched?.fileChanges.length;
    const diff=isEditTool&&files.length?editDiffSnippet(params,files[0]):'';
    const backgroundRunning=Boolean(allowPending&&matched&&matched.ok&&/(?:Tool is running as a background task|runs as a background task with task id)/i.test(matched.output));
    const stillRunning=Boolean(allowPending&&(!matched||!matched.finished||backgroundRunning));
    event('tool.started',`${itemId}:start`,startAt,{
      itemId,turnId,title,toolName,
      ...(stillRunning?{status:'running'}:{}),
      ...(command?{command}:{}),...(cwd?{cwd}:{}),
      ...(files.length?{files}:{}),...(fileChanges?{fileChanges}:{}),
      ...(isSubagent?{subagent:true}:{}),
      ...(cleanParamsDetail?{detail:cleanParamsDetail}:{}),
    });
    if(matched?.output&&!(toolName==='update_focus'&&matched.output.trim()==='OK')){
      event('tool.output',`${itemId}:out`,endAt,{itemId,turnId,toolName,text:matched.output.slice(0,16000),textComplete:true});
    }
    if(!stillRunning){
      const status=matched?(!matched.ok?(matched.cancelled?'cancelled':'error'):'ok'):'ok';
      const details:Record<string,unknown>={
        ...(matched?.exitCode!==undefined?{exitCode:matched.exitCode}:{}),
        ...(durationMs!==undefined?{durationMs}:{}),
        ...(cwd?{cwd}:{}),
        ...(files[0]?{filePath:files[0]}:{}),
      };
      event('tool.completed',`${itemId}:end`,endAt,{
        itemId,turnId,toolName,title,status,
        ...(matched?.exitCode!==undefined?{exitCode:matched.exitCode}:{}),
        ...(durationMs!==undefined?{durationMs}:{}),
        ...(files.length?{files}:{}),...(fileChanges?{fileChanges}:{}),
        ...(diff?{diff}:{}),
        ...(isSubagent?{subagent:true}:{}),
        ...(Object.keys(details).length?{details}:{}),
      });
    }
  };
  turnSegments.forEach((seg,segIndex)=>{
    const isLastTurn=segIndex===turnSegments.length-1;
    const isTurnRunning=isLastTurn&&finalStatus==='running';
    const firstRow=seg[0];
    const firstTimes=stepTimes(firstRow.step_payload);
    const turnId=`${turn}:${firstRow.step_type===14?firstRow.idx:0}`;
    const startAt=firstTimes.createdAt;
    event('turn.started',`${turnId}:start`,startAt,{turnId});
    // Identify last standalone text step after any tool step so earlier intermediate
    // narration (or text accompanying tools) collapses cleanly as phase: 'commentary'.
    let lastToolRowIdx=-1,lastStandaloneTextIdx=-1;
    for(const row of seg){
      if(row.step_type===132){lastToolRowIdx=Math.max(lastToolRowIdx,row.idx);continue;}
      if(row.step_type===15){
        try{
          const body=walkFields(row.step_payload).get(20)?.find(entry=>Buffer.isBuffer(entry));
          if(!body)continue;
          const inner=walkFields(body);
          const hasTools=(inner.get(7)||[]).length>0;
          if(hasTools){lastToolRowIdx=Math.max(lastToolRowIdx,row.idx);continue;}
          if(textOf(inner.get(1))||textOf(inner.get(8)))lastStandaloneTextIdx=row.idx;
        }catch{}
      }
    }
    let lastCompletedAt=firstTimes.completedAt||startAt;
    const bumpEnd=(at:string)=>{if(at&&(!lastCompletedAt||at>lastCompletedAt))lastCompletedAt=at;};
    for(const row of seg){
      try{
        const t=stepTimes(row.step_payload);
        bumpEnd(t.completedAt||t.createdAt);
        if(row.step_type===14){
          const input=walkFields(row.step_payload).get(19)?.find(entry=>Buffer.isBuffer(entry));
          const inputFields=Buffer.isBuffer(input)?walkFields(input):undefined;
          const text=inputFields?textOf(inputFields.get(2)):'';
          const attachments:{name:string;path:string}[]=[];
          const pushMedia=(uriRaw:string,displayName:string)=>{
            const local=fileUriToLocal(uriRaw);
            if(local&&!attachments.some(item=>item.path===local))attachments.push({name:displayName||path.basename(local),path:local});
          };
          for(const mediaBuf of inputFields?.get(9)||[]){
            if(!Buffer.isBuffer(mediaBuf))continue;
            const fields=tryWalkFields(mediaBuf);
            const uri=fields?textOf(fields.get(5)):'';
            if(uri)pushMedia(uri,textOf(fields?.get(9))||textOf(fields?.get(4)));
          }
          for(const imageBuf of inputFields?.get(5)||[]){
            if(!Buffer.isBuffer(imageBuf))continue;
            const fields=tryWalkFields(imageBuf);
            const uri=fields?textOf(fields.get(4)):'';
            if(uri)pushMedia(uri,textOf(fields?.get(3)));
          }
          if(text||attachments.length)event('user.message',`${turn}:u${row.idx}`,t.createdAt,{turnId,text,...(attachments.length?{attachments}:{})});
        }else if(row.step_type===15){
          const body=walkFields(row.step_payload).get(20)?.find(entry=>Buffer.isBuffer(entry));
          if(!body)continue;
          const inner=walkFields(body);
          const thinking=textOf(inner.get(3));
          if(thinking)event('reasoning.summary',`${turn}:r${row.idx}`,t.createdAt,{itemId:`${turn}:reasoning:${row.idx}`,turnId,text:thinking,textComplete:true});
          const tools=inner.get(7)||[];
          const response=textOf(inner.get(1))||textOf(inner.get(8));
          const isFinalAnswer=!tools.length&&row.idx===lastStandaloneTextIdx&&row.idx>lastToolRowIdx;
          if(response){
            event('message.delta',`${turn}:a${row.idx}`,t.completedAt||t.createdAt,{
              itemId:`${turn}:${row.idx}`,turnId,text:response,textComplete:true,
              phase:isFinalAnswer?'final_answer':'commentary',
            });
          }
          tools.forEach((tool,index)=>{
            if(!Buffer.isBuffer(tool))return;
            let callId='',name='',params='';
            try{
              const sub=walkFields(tool);
              callId=textOf(sub.get(1));
              name=textOf(sub.get(2));
              params=textOf(sub.get(3));
            }catch{return;}
            if(!name)return;
            const matched=callId?step132ByCallId.get(callId)??null:null;
            if(matched){consumed132.add(matched.idx);bumpEnd(matched.times.completedAt);}
            const itemId=`${turn}:${row.idx}:t${index}`;
            emitTool(turnId,itemId,name,params,t,matched,isTurnRunning);
          });
        }else if(row.step_type===132&&!consumed132.has(row.idx)){
          const matched=parseStep132(row);
          if(matched&&matched.toolName){
            consumed132.add(row.idx);
            bumpEnd(matched.times.completedAt);
            emitTool(turnId,`${turn}:${row.idx}:t0`,matched.toolName,matched.rawParams,matched.times,matched,isTurnRunning);
          }
        }else if(row.step_type===17){
          const details=walkFields(row.step_payload).get(24)?.map(entry=>Buffer.isBuffer(entry)?walkFields(entry):null).find(Boolean);
          if(!details)continue;
          const message=textOf(details.get(1))||textOf(details.get(2));
          if(message)event('error',`${turn}:e${row.idx}`,t.completedAt||t.createdAt,{turnId,text:message});
        }
      }catch{/* One unreadable step must not erase the whole transcript. */}
    }
    if(!isTurnRunning){
      const endStatus=isLastTurn?finalStatus:'completed';
      event('turn.completed',`${turnId}:end`,lastCompletedAt||startAt,{turnId,status:endStatus});
    }
  });
  return events;
}
type DesktopModelMetadata={model?:string;label?:string};
function summariesModel(db:DatabaseSync):DesktopModelMetadata{
  try{
    const gen=db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get() as {data:Uint8Array}|undefined;
    if(!gen?.data)return {};
    // gen_metadata mirrors the CLI stream's generation metadata: the nested chat
    // message carries the model id on fields 19/22 and the display label
    // ("Gemini 4 Hydrogen (High)") on field 21. The id can be an internal
    // spelling (`…-tiered-high`) that is not a catalog id, so keep both: the id
    // names the base model, the label names the reasoning level.
    const chat=agyNativeFields(gen.data).get(1);
    if(!Buffer.isBuffer(chat))return {};
    const metadata=agyNativeFields(chat);
    const text=(field:number)=>{const value=metadata.get(field);return Buffer.isBuffer(value)?value.toString('utf8').trim():'';};
    const label=text(21);
    const model=[19,22].map(text).find(Boolean)||label;
    return model||label?{...(model?{model}:{}),...(label?{label}:{})}:{};
  }catch{return {};}
}
type SummariesRow={conversation_id:string;title:string|null;preview:string|null;step_count:number|null;last_modified_time:string|null;last_user_input_time:string|null;workspace_uris:string|null;status:string|null;source:string|null;killed:number|null;not_fully_idle:number|null;winning_conversation_id:string|null;nesting_depth:number|null;parent_conversation_id:string|null;revision:string};
const summariesQuery=`SELECT conversation_id,title,preview,step_count,last_modified_time,last_user_input_time,workspace_uris,status,source,killed,not_fully_idle,winning_conversation_id,nesting_depth,parent_conversation_id,
  step_count||':'||last_modified_time||':'||status||':'||coalesce(killed,0)||':'||coalesce(title,'') revision
  FROM conversation_summaries WHERE source<>'CORTEX_TRAJECTORY_SOURCE_CLI' AND coalesce(nesting_depth,0)=0 AND (parent_conversation_id IS NULL OR parent_conversation_id='')
  AND (winning_conversation_id IS NULL OR winning_conversation_id='' OR winning_conversation_id=conversation_id)
  `;

export class AgyDesktopSessions {
  private desktopIds=new Set<string>();
  private summaryIds=new Set<string>();
  private cliNames=new Set<string>();
  private deletionSnapshot:{at:number;summaryIds:Set<string>;cli:Set<string>;desktop:Set<string>}|null=null;
  private deletionCheckedAt=0;
  // Direct, watcher-independent check for send routing: the desktop summaries
  // row exists and no CLI trajectory owns the same conversation. Unlike the
  // listing set this works before the first watcher cycle and inside agent-host
  // child processes that never run the watcher. A pruned trajectory (summary
  // only) still counts — the desktop may keep the conversation server-side.
  isDesktopSession(threadId:string){
    if(!threadId.startsWith('antigravity-'))return false;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session)||fs.existsSync(cliConversationFile(session)))return false;
    return Boolean(withSummaries(db=>db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id=?').get(session)));
  }
  // Summaries row plus the conversation's model, without reading the trajectory.
  // Feeds send gating: the busy status and the native model the desktop chose.
  summary(threadId:string):{sessionId:string;status:ThreadRecord['status'];model?:string;modelLabel?:string;effort?:string;revision:string}|null{
    if(!threadId.startsWith('antigravity-'))return null;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session)||fs.existsSync(cliConversationFile(session)))return null;
    const row=withSummaries(db=>db.prepare(summariesQuery+' AND conversation_id=?').get(session) as SummariesRow|undefined);
    if(!row)return null;
    let metadata:DesktopModelMetadata={};
    const db=openReadOnly(conversationFile(session));
    if(db){
      try{metadata=summariesModel(db);}catch{metadata={};}
      finally{db.close();}
    }
    return {sessionId:session,status:desktopStatus(row.status,row.killed,row.not_fully_idle),...(metadata.model?{model:metadata.model}:{}),
      ...(metadata.label?{modelLabel:metadata.label}:{}),effort:agyDesktopModelSelection(metadata.label||metadata.model).effort,revision:row.revision};
  }
  // One validated native snapshot answers every row in a sidebar/watcher pass.
  // Opening SQLite per candidate blocked the gateway for over a second on
  // Windows. Failed index/directory reads leave deletion unknown.
  isConfirmedDeleted(threadId:string){
    if(!threadId.startsWith('antigravity-'))return false;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session))return false;
    if(Date.now()-this.deletionCheckedAt>=5000)this.list();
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
  list():AgyDesktopSession[]{
    const snapshot=withSummaries(db=>({rows:db.prepare(summariesQuery+" ORDER BY coalesce(last_modified_time,'') DESC").all() as SummariesRow[],
      ids:db.prepare('SELECT conversation_id FROM conversation_summaries').all() as {conversation_id:string}[]}));
    const rows=snapshot?.rows||[];
    if(snapshot)this.summaryIds=new Set(snapshot.ids.map(row=>'antigravity-'+row.conversation_id));
    const cli=directoryNames(cliConversationDir()),desktop=directoryNames(desktopConversationDir());
    this.deletionCheckedAt=Date.now();
    this.deletionSnapshot=snapshot&&cli&&desktop?{at:this.deletionCheckedAt,summaryIds:new Set(this.summaryIds),cli,desktop}:null;
    const cliNames=cli||new Set<string>(),desktopNames=desktop||new Set<string>();
    this.cliNames=cliNames;
    const sessions:AgyDesktopSession[]=[];
    const ids=new Set<string>();
    for(const row of rows){
      const session=row.conversation_id;
      // A conversation resumed by the CLI keeps a sibling trajectory in the CLI
      // store; the gateway owns that thread, so the desktop copy stays hidden.
      // The Desktop app prunes old trajectories while keeping their summaries —
      // those rows have no readable history, so they do not become empty shells.
      if(!idPattern.test(session)||cliNames.has((session+'.db').toLowerCase())||!desktopNames.has((session+'.db').toLowerCase()))continue;
      ids.add('antigravity-'+session);
      const status=desktopStatus(row.status,row.killed,row.not_fully_idle);
      const updated=parseNativeTime(row.last_modified_time)||parseNativeTime(row.last_user_input_time);
      sessions.push({sessionId:session,revision:row.revision+'|'+fileRevision(conversationFile(session)),events:[],
        thread:{id:'antigravity-'+session,projectPath:workspacePath(row.workspace_uris),
          title:String(row.title||'').trim()||String(row.preview||'').trim().slice(0,60)||'AGY 桌面会话',
          status,createdAt:updated,updatedAt:updated,readOnly:false}});
    }
    this.desktopIds=ids;
    return sessions;
  }
  read(threadId:string,count?:number):AgyDesktopSession|null{
    if(!threadId.startsWith('antigravity-'))return null;
    const session=threadId.slice('antigravity-'.length);
    if(!idPattern.test(session)||fs.existsSync(cliConversationFile(session)))return null;
    const row=withSummaries(db=>db.prepare(summariesQuery+' AND conversation_id=?').get(session) as SummariesRow|undefined)||undefined;
    const db=openReadOnly(conversationFile(session));
    if(!row&&!db)return null;
    const status=row?desktopStatus(row.status,row.killed,row.not_fully_idle):'idle';
    const updated=(row?parseNativeTime(row.last_modified_time)||parseNativeTime(row.last_user_input_time):'')||
      (db?'':new Date().toISOString());
    const title=String(row?.title||'').trim()||String(row?.preview||'').trim().slice(0,60)||'AGY 桌面会话';
    const thread:ThreadRecord={id:threadId,projectPath:row?workspacePath(row.workspace_uris):'',title,status,createdAt:updated||new Date().toISOString(),updatedAt:updated||new Date().toISOString(),readOnly:false};
    let metadata:DesktopModelMetadata={};
    let events:GatewayEvent[]=[];
    if(db){
      try{
        // Read the model metadata first: a trajectory without a readable step
        // table still describes its conversation's model.
        metadata=summariesModel(db);
        const rows=db.prepare('SELECT idx,step_type,status,step_payload FROM steps ORDER BY idx').all() as StepRow[];
        events=conversationEvents(threadId,session,rows,thread.status);
      }catch{events=[];}
      finally{db.close();}
    }
    return {sessionId:session,revision:row?.revision||'',thread,...(metadata.model?{model:metadata.model}:{}),
      ...(metadata.label?{modelLabel:metadata.label}:{}),effort:agyDesktopModelSelection(metadata.label||metadata.model).effort,
      events:count?events.slice(-count):events};
  }
}

export const agyDesktopSessions=new AgyDesktopSessions();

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
  let primed=false;
  const synchronize=async()=>{
    if(running||closed)return;running=true;
    try{
      const current=new Map(sessions.list().map(session=>[session.thread.id,session]));
      for(const [id,session] of current){
        if(owned(id)||store.isThreadHidden(id))continue;
        const old=previous.get(id);
        // A desktop turn ends inside the desktop app: nothing in this process
        // ever emits its turn.completed, so the stored row could stay "running"
        // after the agent finished. The native summary is the authority; publish
        // the terminal event as soon as it reports one, even when the revision
        // itself has not changed (the phone needs the end of the turn it started).
        const stored=store.threads.find(thread=>thread.id===id);
        if(stored?.status==='running'&&session.thread.status!=='running'){
          await store.upsertThread({id,status:session.thread.status},session.thread);
          hub.publish({type:'turn.completed',threadId:id,status:session.thread.status,createdAt:session.thread.updatedAt},false);
        }
        if(old?.revision===session.revision&&stored)continue;
        // Importing old desktop history must not make it newer than phone chats.
        void store.upsertThread(session.thread,session.thread);
        const selection=agyDesktopSummarySelection(sessions.summary(id));
        const meta=store.readAgentMeta(id);
        const priorMeta=meta?.model?agyDesktopModelSelection(meta.model):null;
        // meta stores the model and its level separately; a suffix-only read
        // would report a false level change on the next pass.
        const prior=priorMeta?{model:priorMeta.model,effort:priorMeta.effort||meta?.effort||''}:models.get(id)||{model:'',effort:''};
        const effort=selection.effort||prior.effort;
        if(primed&&selection.model&&(selection.model!==prior.model||selection.effort&&selection.effort!==prior.effort)){
          store.writeAgentMeta(id,{...meta,model:selection.model,effort});
          hub.publish({type:'model.changed',threadId:id,fromModel:prior.model,toModel:selection.model,fromEffort:prior.effort,toEffort:effort,thinkingLevel:effort,text:`${prior.model||'Antigravity'} → ${selection.model}`},false);
          models.set(id,{model:selection.model,effort});
        }else if(selection.model&&!models.has(id))models.set(id,{model:selection.model,effort:selection.effort});
        hub.publish({type:'thread.history.changed',threadId:id},false);
      }
      // A conversation deleted in the desktop must not leave a gateway mirror
      // behind. Every candidate is re-verified against the native store right
      // now, so a failed summaries read cannot sweep mirrors away. Mirrors the
      // gateway still holds content for (meta or history) keep their rows; the
      // listing filter hides deleted ones regardless.
      const live=new Set(current.keys());
      for(const thread of store.threads){
        const id=thread.id;
        if(!id.startsWith('antigravity-')||live.has(id)||owned(id)||store.isThreadHidden(id))continue;
        if(!sessions.isConfirmedDeleted(id))continue;
        if(store.readAgentMeta(id)||store.hasAgentHistory(id))continue;
        await store.forgetNativeMirror(id);
        hub.publish({type:'thread.history.changed',threadId:id},false);
      }
      previous=current;
      primed=true;
      for(const id of models.keys())if(!current.has(id))models.delete(id);
    }catch(error){console.warn('AGY Desktop 会话同步失败:',(error as Error).message);}
    finally{running=false;}
  };
  synchronize();
  const timer=setInterval(synchronize,5000);timer.unref();
  return async()=>{closed=true;clearInterval(timer);};
}
