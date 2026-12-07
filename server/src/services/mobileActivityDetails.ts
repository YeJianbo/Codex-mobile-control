import type {GatewayEvent} from '../types.js';
import {summarizeFileChanges,type FileChangeSummary} from './fileChanges.js';

export const mobileDeferredActivityTypes=new Set(['tool.started','tool.output','tool.completed','reasoning.summary','file.changed','diff.updated','plan.updated']);
const liveDeferredTypes=new Set(['tool.started','tool.output','tool.completed','file.changed','diff.updated']);
export type DeferredActivityEvent={
  fileChanges?:FileChangeSummary[];
  type:'tool.started'|'tool.output'|'tool.completed'|'reasoning.summary'|'file.changed'|'diff.updated'|'plan.updated';
  threadId:string;eventId:string;createdAt?:string;updatedAt?:string;itemId?:string;commandId?:string;turnId?:string;requestId?:string;replayed?:boolean;subagent?:boolean;
  title?:string;toolName?:string;toolKind?:string;exitCode?:number;durationMs?:number;status?:string;files?:string[];text?:string;detailsDeferred:true;activityGroupId?:string;activitySummary?:string;activityPlan?:string;activityCount?:number;
};
export function deferMobileActivityDetails(event:GatewayEvent):GatewayEvent|DeferredActivityEvent {
  if(!event.eventId||!mobileDeferredActivityTypes.has(event.type))return event;
  const value=event as GatewayEvent&{text?:string;detail?:string;title?:string;turnId?:string;itemId?:string};
  const title=value.title||(event.type==='reasoning.summary'?(value.text||value.detail||'').trim().split('\n')[0].slice(0,160):undefined);
  const planText=event.type==='plan.updated'&&typeof value.text==='string'&&value.text.trim()?value.text.slice(0,8000):undefined;
  return {type:event.type as DeferredActivityEvent['type'],threadId:'threadId' in event?event.threadId!:'',eventId:event.eventId,createdAt:event.createdAt,...(value.updatedAt?{updatedAt:value.updatedAt}:{}),
    itemId:value.itemId,commandId:'commandId' in event?event.commandId:undefined,turnId:value.turnId,requestId:event.requestId,replayed:event.replayed,subagent:event.subagent,
    title,...(planText?{text:planText}:{}),...(event.toolName?{toolName:event.toolName}:{}),...(event.toolKind?{toolKind:event.toolKind}:{}),...(event.exitCode!==undefined?{exitCode:event.exitCode}:{}),...(event.durationMs!==undefined?{durationMs:event.durationMs}:{}),status:'status' in event?event.status:undefined,files:event.type==='file.changed'?event.files:undefined,fileChanges:summarizeFileChanges([event]),detailsDeferred:true};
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
