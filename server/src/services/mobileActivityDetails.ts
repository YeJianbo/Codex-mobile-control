import type {GatewayEvent} from '../types.js';
import {summarizeFileChanges,type FileChangeSummary} from './fileChanges.js';

export const mobileDeferredActivityTypes=new Set(['tool.started','tool.output','tool.completed','reasoning.summary','file.changed','diff.updated','plan.updated']);
const liveDeferredTypes=new Set(['tool.started','tool.output','tool.completed','file.changed','diff.updated']);
export function isMobileSubagentReceipt(event:GatewayEvent):boolean {
  return event.type==='tool.completed'&&!!(event.itemId?.startsWith('subagent-notification:')||event.itemId?.startsWith('subagent-batch:'));
}
export type DeferredActivityEvent={
  fileChanges?:FileChangeSummary[];
  type:'tool.started'|'tool.output'|'tool.completed'|'reasoning.summary'|'file.changed'|'diff.updated'|'plan.updated';
  threadId:string;eventId:string;createdAt?:string;updatedAt?:string;itemId?:string;commandId?:string;turnId?:string;requestId?:string;replayed?:boolean;subagent?:boolean;
  title?:string;toolName?:string;toolKind?:string;exitCode?:number;durationMs?:number;status?:string;files?:string[];text?:string;command?:string;detailsDeferred:true;activityGroupId?:string;activitySummary?:string;activityPlan?:string;activityCount?:number;
};

function commandPreview(event:Extract<GatewayEvent,{type:'tool.started'}>):string|undefined {
  const name=event.toolName?.toLowerCase().split('.').at(-1);
  if(!name||!['bash','pwsh','powershell','shell','exec','exec_command','run_command'].includes(name)||!event.detail?.trim())return;
  let value:unknown=event.detail;
  if(event.detail.trimStart().startsWith('{'))try{
    const args=JSON.parse(event.detail);
    value=args.command??args.cmd??args.CommandLine??args.command_line;
  }catch{return;}
  if(Array.isArray(value))value=value.join(' ');
  if(typeof value==='string'&&value.trim())return value.slice(0,4096);
}

// File-tool names whose folded row names the file it touched. The deferred
// summary carries only the path(s) — never arguments, output, or diff text —
// so history rows can show the actual filename and open it, while the full
// detail stays on the paged/on-demand read.
const fileToolNames=new Set(['read','read_file','read_text_file','view_file','write','edit','write_file','create_file','write_to_file','edit_file','replace_file_content','multi_replace_file_content','multi_edit','multiedit','sed_file','search_replace','notebook_edit','apply_patch']);
const filePathKeys=['path','file_path','filePath','Path','TargetFile','AbsolutePath','notebook_path'];
function deferredToolFiles(event:GatewayEvent):string[]|undefined {
  const out:string[]=[];
  const remember=(value:unknown)=>{
    if(typeof value!=='string')return;
    const path=value.split('\n')[0].trim();
    if(path&&path!=='/dev/null'&&out.length<16&&!out.includes(path))out.push(path);
  };
  if('files' in event&&Array.isArray(event.files))for(const file of event.files)remember(file);
  if(event.type==='tool.started'&&typeof event.toolName==='string'&&event.detail){
    const tail=event.toolName.toLowerCase().split('.').at(-1)??'';
    if(fileToolNames.has(tail)){
      if(event.detail.trimStart().startsWith('{')){
        try{
          const args=JSON.parse(event.detail) as Record<string,unknown>;
          for(const key of filePathKeys){const before=out.length;remember(args[key]);if(out.length>before)break;}
          if(Array.isArray(args.changes))for(const change of args.changes)if(change&&typeof change==='object')remember((change as Record<string,unknown>).path);
        }catch{/* a malformed detail carries no summary path */}
      }
      if(tail==='apply_patch')for(const line of event.detail.split('\n')){
        const header=/^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line.trim())||/^\+\+\+ (?:b\/)?(.+)$/.exec(line.trim());
        if(header)remember(header[1]);
      }
    }
  }
  return out.length?out:undefined;
}

export function deferMobileActivityDetails(event:GatewayEvent):GatewayEvent|DeferredActivityEvent {
  if(event.type==='tool.completed'&&event.itemId?.startsWith('subagent-batch:')&&event.detail){
    // Replayed parent notifications end with a wait/ack instruction for the model.
    const footer=event.detail.search(/\n(?:完整结果用 cross_harness_wait\(\{|如本会话提供 cross_harness_ack 工具，确认回执：)/);
    if(footer>=0)event={...event,detail:event.detail.slice(0,footer)};
  }
  if(!event.eventId||!mobileDeferredActivityTypes.has(event.type))return event;
  if(isMobileSubagentReceipt(event)){
    return 'detail' in event&&typeof event.detail==='string'&&event.detail.length>8000
      ?{...event,detail:event.detail.slice(0,8000),detailsDeferred:true}:event;
  }
  const value=event as GatewayEvent&{text?:string;detail?:string;title?:string;turnId?:string;itemId?:string};
  const title=value.title||(event.type==='reasoning.summary'?(value.text||value.detail||'').trim().split('\n')[0].slice(0,160):undefined);
  const planText=event.type==='plan.updated'&&typeof value.text==='string'&&value.text.trim()?value.text.slice(0,8000):undefined;
  const command=event.type==='tool.started'?('command' in event&&typeof event.command==='string'?event.command:commandPreview(event)):undefined;
  return {type:event.type as DeferredActivityEvent['type'],threadId:'threadId' in event?event.threadId!:'',eventId:event.eventId,createdAt:event.createdAt,...(value.updatedAt?{updatedAt:value.updatedAt}:{}),
    itemId:value.itemId,commandId:'commandId' in event?event.commandId:undefined,turnId:value.turnId,requestId:event.requestId,replayed:event.replayed,subagent:event.subagent,
    title,...(planText?{text:planText}:{}),...(command?{command}:{}),...(event.toolName?{toolName:event.toolName}:{}),...(event.toolKind?{toolKind:event.toolKind}:{}),...(event.exitCode!==undefined?{exitCode:event.exitCode}:{}),...(event.durationMs!==undefined?{durationMs:event.durationMs}:{}),status:'status' in event?event.status:undefined,files:event.type==='file.changed'?event.files:deferredToolFiles(event),fileChanges:summarizeFileChanges([event]),detailsDeferred:true};
}
export function deferLiveActivityDetails(event:GatewayEvent):GatewayEvent|DeferredActivityEvent {
  return liveDeferredTypes.has(event.type)?deferMobileActivityDetails(event):event;
}

export function isVisibleMobileThreadEvent(event: GatewayEvent): boolean {
  if(event.type==='context.compaction')return true;
  const text = "text" in event ? event.text ?? "" : "";
  const detail = "detail" in event ? event.detail ?? "" : "";
  return !text.includes("codex_internal_context") && !detail.includes("codex_internal_context");
}
