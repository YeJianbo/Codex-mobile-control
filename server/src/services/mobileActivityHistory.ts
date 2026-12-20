import type {GatewayEvent} from '../types.js';
import {summarizeFileChanges} from './fileChanges.js';
import {deferMobileActivityDetails,mobileDeferredActivityTypes,type DeferredActivityEvent} from './codexSessions.js';
import {isMobileSubagentReceipt} from './mobileActivityDetails.js';

// 与 Android 端 nativeActivityItems 保持一致的操作计数，仅读取轻量元数据，不扫描 diff/正文。
function countMobileActivityOperations(group:GatewayEvent[]):number {
  const toolCalls=new Set<string>();
  const turnIdsByCall=new Map<string,Set<string>>();
  for(const event of group){
    if(!event.type.startsWith('tool.'))continue;
    const itemId='itemId' in event&&typeof event.itemId==='string'?event.itemId:'';
    const commandId='commandId' in event&&typeof event.commandId==='string'?event.commandId:'';
    const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:'';
    const call=itemId||commandId;
    if(call){
      toolCalls.add(turnId?`${turnId}:${call}`:call);
      if(turnId){
        let turns=turnIdsByCall.get(call);
        if(!turns){turns=new Set<string>();turnIdsByCall.set(call,turns);}
        turns.add(turnId);
      }
    }
  }
  const items=new Set<string>();
  const latestToolKeyByCall=new Map<string,string>();
  group.forEach((event,index)=>{
    if(event.type==='reasoning.summary')return;
    const itemId='itemId' in event&&typeof event.itemId==='string'?event.itemId:'';
    const commandId='commandId' in event&&typeof event.commandId==='string'?event.commandId:'';
    const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:'';
    if(event.type==='file.changed'&&itemId){
      const fcKey=turnId?`${turnId}:${itemId}`:itemId;
      const uniqueTurn=(turnIdsByCall.get(itemId)?.size??0)<=1;
      if(toolCalls.has(fcKey)||(!turnId&&uniqueTurn&&latestToolKeyByCall.has(itemId)))return;
    }
    if(event.type==='file.changed'||event.type==='diff.updated'||event.type==='plan.updated'||event.type==='context.compaction'){
      const key=event.type==='plan.updated'||event.type==='diff.updated'?'current':(itemId||event.eventId||String(index));
      items.add(`${event.type}:${key}`);
      return;
    }
    const bareCall=itemId||commandId;
    const call=bareCall||event.eventId||`tool:${index}`;
    const uniqueTurn=(turnIdsByCall.get(bareCall)?.size??0)<=1;
    const key=!turnId?(bareCall&&uniqueTurn?(latestToolKeyByCall.get(bareCall)??call):call):`${turnId}:${call}`;
    if(bareCall)latestToolKeyByCall.set(bareCall,key);
    items.add(`tool:${key}`);
  });
  return items.size;
}

const reasoningMarkdown=/[#*_`>\[\]()]|https?:\/\/|\b(?:the|and|then|with|for|from|this|that|these|those|now|next|check|checking|verify|verifying|look|looking|need|needs|should|must|will|can|could|would|use|using|run|running|file|files|code|test|tests)\b/i;
const reasoningFragment=/^[\s\p{P}\p{S}]*$/u;
const genericReasoningTitle=/^(?:思考(?:摘要|过程)?|正在思考|thinking|reasoning(?: summary)?|summary)[.。…\s]*$/i;
function readableReasoningTitle(value:string):string {
  const title=value.replace(/^[\s#*_]+|[\s*_]+$/g,'');
  if(genericReasoningTitle.test(title))return '';
  return /\p{Script=Han}{2}/u.test(title)||/[A-Za-z]+[\s-]+[A-Za-z]+/.test(title)?title:'';
}
/** Pick a readable thought sentence from the complete group, never its final transport fragment. */
function reasoningSummary(group:GatewayEvent[]):string {
  let text='',title='';
  for(const event of group){
    if(event.type!=='reasoning.summary')continue;
    const eventTitle='title' in event&&typeof event.title==='string'?readableReasoningTitle(event.title):'';
    if(eventTitle)title=eventTitle;
    const chunk=event.text||('detail' in event&&typeof event.detail==='string'?event.detail:'');
    if(chunk)text=event.textComplete||event.textSnapshot?chunk:text+chunk;
  }
  if(title)return title;
  // Adjacent `**heading**` summary blocks glued by a shared-id fold regain
  // their paragraph break so the heading below matches the first block alone.
  const clean=text.replace(/<signature>[\s\S]*?<\/signature>/g,'').replace(/\r/g,'').replace(/([^\n*])\*\*\*\*([^\n*])/g,'$1**\n\n**$2');
  const heading=clean.match(/^[\t ]*\*\*([^*\n]{1,160})\*\*[\t ]*$/m)?.[1];
  if(heading){const readable=readableReasoningTitle(heading);if(readable)return readable;}
  const sentences=(clean.match(/[^.!?。！？\n]+[.!?。！？]?/g)||[]).map(value=>value.trim())
    .filter(value=>!reasoningFragment.test(value)&&(value.length>=16||readableReasoningTitle(value)));
  const complete=sentences.filter(value=>/[.!?。！？]$/.test(value));
  return [...complete].reverse().find(value=>reasoningMarkdown.test(value))
    ||complete.at(-1)
    ||[...sentences].reverse().find(value=>reasoningMarkdown.test(value))
    ||sentences.at(-1)
    ||'';
}

export class MobileActivityHistory {
  private readonly groups=new Map<string,{threadId:string;events:(GatewayEvent|DeferredActivityEvent)[]}>();
  compact(events:GatewayEvent[]):(GatewayEvent|DeferredActivityEvent)[] {
    const result:(GatewayEvent|DeferredActivityEvent)[]=[],group:GatewayEvent[]=[];
    const flush=()=>{
      if(!group.length)return;
      const first=group[0],last=group.at(-1)!;
      if(!first.eventId||!last.eventId||!('threadId' in first)||!first.threadId){result.push(...group);group.length=0;return;}
      const id=first.eventId+'|'+last.eventId;
      const operationCount=countMobileActivityOperations(group);
      const failed=group.some(event=>'status' in event&&event.status==='error');
      const deferred=group.map(deferMobileActivityDetails);
      // 保留组内最晚时间戳，供客户端在历史与 live 合并时识别 compact 组的真实时间上界。
      const maxCreatedAt=group.reduce((latest,event)=>event.createdAt&&event.createdAt>latest?event.createdAt:latest,'');
      // Group titles must come from the complete reasoning body. The last event
      // is often a one-word/token fragment and is not a usable summary.
      const summary=reasoningSummary(group);
      const latestPlan=[...group].reverse().find(e=>e.type==='plan.updated'&&'text' in e&&typeof e.text==='string'&&e.text.trim());
      const activityPlan=latestPlan&&'text' in latestPlan&&typeof latestPlan.text==='string'?latestPlan.text.slice(0,8000):'';
      let remainingReasoning=8000;
      const detailEvents=operationCount===0?group.map((event,index)=>{
        if(event.type!=='reasoning.summary')return deferred[index];
        const size=(event.text?.length??0)+('detail' in event&&typeof event.detail==='string'?event.detail.length:0);
        if(size>remainingReasoning)return deferred[index];
        remainingReasoning-=size;
        return event;
      }):deferred;
      this.groups.delete(id);
      this.groups.set(id,{threadId:first.threadId,events:detailEvents});
      while(this.groups.size>500)this.groups.delete(this.groups.keys().next().value!);
      // Per-event metadata already contains parsed counts; do not rescan full patches for the group.
      result.push({...deferred[0],...(maxCreatedAt?{updatedAt:maxCreatedAt}:{}),fileChanges:summarizeFileChanges(deferred),activityGroupId:id,...(summary?.trim()?{activitySummary:summary.trim().slice(0,160)}:{}),...(activityPlan?{activityPlan}:{}),activityCount:operationCount,...(failed?{status:'error'}:{})} as DeferredActivityEvent);
      group.length=0;
    };
    for(const event of events){
      if(mobileDeferredActivityTypes.has(event.type)&&!isMobileSubagentReceipt(event))group.push(event);
      else{flush();result.push(isMobileSubagentReceipt(event)?deferMobileActivityDetails(event):event);}
    }
    flush();return result;
  }
  group(threadId:string,id:string):(GatewayEvent|DeferredActivityEvent)[]|undefined {
    const group=this.groups.get(id);
    return group?.threadId===threadId?group.events:undefined;
  }
}
