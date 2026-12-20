import type {GatewayEvent} from '../types.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {codexHome,appHome} from './paths.js';

const decode=(s:string)=>s.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
// Urgent blocked notices (approval wait / write lease conflict) ride the
// same labeled-line shape as terminal receipts, so the timeline rebuilds
// them as receipts instead of opaque user bubbles. They are neither
// failures nor cancellations, hence the neutral 'ok' status.
// CrossHarnessTasks.reuseHint emits one local time or a list of numbered members.
const reuseHintLine=/^最近模型活动（网关本地时间）(?:#\d+ )?\d{2}:\d{2}:\d{2}(?:、#\d+ \d{2}:\d{2}:\d{2})*$/;
const SHORT_PREFIXES=[['子代理已完成','ok','子代理已完成'],['子代理执行失败','error','子代理执行失败'],['子代理已停止','cancelled','子代理已停止'],['子代理等待审批','ok','子代理等待审批'],['子代理写租约冲突','ok','子代理写租约冲突']] as const;
const BATCH_PREFIXES=[['子代理批次已完成','ok','子代理批次已完成'],['子代理批次执行失败','error','子代理批次执行失败'],['子代理批次已停止','cancelled','子代理批次已停止']] as const;
/**
 * Short human-readable callback format (the delivery text itself, not an
 * envelope): Codex's official client renders every guided/new-turn input
 * as a user bubble, and the only history-only channel (`thread/inject_items`)
 * neither starts a turn nor stays invisible as a user-role item, so the
 * delivered text is a few labeled lines instead of the old XML+JSON blob
 * carrying the result body. The whole message must match the labeled-line
 * shape (quoted text with extra prose is not a notification), and the
 * 轮次： line stays because the notification state machine resolves rounds
 * by it for legacy ids.
 */
function shortSubagentNotification(input:string,threadId:string):Extract<GatewayEvent,{type:'tool.completed'}>|undefined{
  const lines=input.split('\n');
  if(lines.length<4)return undefined;
  const hit=SHORT_PREFIXES.find(([prefix])=>lines[0]===prefix||lines[0].startsWith(prefix+'：'));
  if(!hit)return undefined;
  const name=lines[0].slice(hit[0].length).replace(/^：/,'').trim().slice(0,100)||undefined;
  let taskId='',roundId='',childId='',instruction=false,resumed=false,inSummary=false;
  const assessment=/^验收：(自报验证|未报验证|待补证)$/.test(lines.at(-1)??'');
  for(const line of lines.slice(1)){
    // Bounded inline summary: arbitrary result lines (including blanks) are
    // summary content until the instruction line terminates the section.
    // Prose after the instruction still fails the strict labeled-line shape.
    if(inSummary){
      if(!assessment&&line.startsWith('请用状态/读取工具按任务 ID ')){instruction=true;inSummary=false;}
      continue;
    }
    if(line.startsWith('模型：')||reuseHintLine.test(line))continue;
    if(line.startsWith('结果摘要：')){inSummary=true;continue;}
    if(line.startsWith('子任务：'))taskId=line.slice(4).trim();
    else if(line.startsWith('轮次：'))roundId=line.slice('轮次：'.length).trim();
    else if(line.startsWith('子任务会话：'))childId=line.slice(6).trim();
    else if(line.startsWith('错误：')||line.startsWith('版本：'))continue;
    else if(line==='已自动接续父任务')resumed=true;
    else if(assessment&&line===lines.at(-1))instruction=true;
    else if(line.includes('请用状态/读取工具按任务 ID '))instruction=true;
    else return undefined;
  }
  if(inSummary&&!assessment)return undefined;
  if(!taskId||!roundId||/\s/.test(taskId)||/\s/.test(roundId)||(!instruction&&!assessment))return undefined;
  if(!assessment&&!input.includes(`按任务 ID ${taskId} 查看`))return undefined;
  const source=childId&&!/\s/.test(childId)?childId:taskId;
  return {type:'tool.completed',threadId,itemId:`subagent-notification:${source}`,title:hit[2],status:hit[1],
    detail:lines.slice(1).join('\n'),
    messageSource:{kind:'thread' as const,threadId:source,name:name||'子代理',...(resumed?{resumed:true}:{})}};
}

/** Batch receipt delivery: labeled 批次/回执/版本 lines plus a bounded inline
 * summary section. The closing line must name cross_harness_wait/ack with
 * the exact batch/receipt/version from the labeled lines — a batch id is
 * never a single-task id, so the single-task instruction check must not pass. */
function batchSubagentNotification(input:string,threadId:string):Extract<GatewayEvent,{type:'tool.completed'}>|undefined{
  const lines=input.split('\n');
  if(lines.length<5)return undefined;
  const hit=BATCH_PREFIXES.find(([prefix])=>lines[0]===prefix||lines[0].startsWith(prefix+'：'));
  if(!hit)return undefined;
  const name=lines[0].slice(hit[0].length).replace(/^：/,'').trim().slice(0,100)||undefined;
  let batchId='',receiptId='',version='',instruction=false,resumed=false,inSummary=false;
  const compactAck=lines.at(-1)==='cross_harness_ack(回执,版本)';
  const ackOnly=compactAck||lines.at(-1)?.startsWith('如本会话提供 cross_harness_ack 工具，确认回执：');
  for(const line of lines.slice(1)){
    if(inSummary){
      if(ackOnly?line===lines.at(-1):line.startsWith('完整结果用 cross_harness_wait({')){instruction=true;inSummary=false;}
      continue;
    }
    if(line.startsWith('模型：')||reuseHintLine.test(line))continue;
    if(line.startsWith('结果摘要：')){inSummary=true;continue;}
    if(line.startsWith('批次：'))batchId=line.slice(3).trim();
    else if(line.startsWith('回执：'))receiptId=line.slice(3).trim();
    else if(line.startsWith('版本：'))version=line.slice(3).trim();
    else if(line.startsWith('错误：'))continue;
    else if(line==='已自动接续父任务')resumed=true;
    else if(line.startsWith('完整结果用 cross_harness_wait({'))instruction=true;
    else return undefined;
  }
  if(compactAck){
    if(!/^cross-batch-[a-f0-9]{64}$/.test(receiptId)||!/^\w{16}$/.test(version))return undefined;
    batchId||=receiptId;
  }
  if(inSummary||!batchId||!receiptId||!version||/\s/.test(batchId)||/\s/.test(receiptId)||/\s/.test(version)||!instruction)return undefined;
  const instructionLine=ackOnly?lines.at(-1):lines.find(line=>line.startsWith('完整结果用 cross_harness_wait({'));
  if(!compactAck&&(!instructionLine||(!ackOnly&&!instructionLine.includes(`cross_harness_wait({ batchId: "${batchId}" })`))||!instructionLine.includes(`cross_harness_ack({ receiptId: "${receiptId}", version: "${version}" })`)))return undefined;
  return {type:'tool.completed',threadId,itemId:`subagent-batch:${batchId}`,title:hit[2],status:hit[1],
    detail:lines.slice(1).join('\n'),
    messageSource:{kind:'thread' as const,threadId:batchId,name:name||'子代理批次',...(resumed?{resumed:true}:{})}};
}
/** Merged wake: one header line, an optional top-level resumed marker, then
 * numbered result blocks. Each block reuses the single/batch/envelope
 * parsers; an unparseable block stays opaque detail so one legacy block
 * cannot sink the whole merged receipt. */
function mergedSubagentNotification(input:string,threadId:string):Extract<GatewayEvent,{type:'tool.completed'}>|undefined{
  const lines=input.split('\n');
  const header=/^子代理结果 · (\d+) 项$/.exec(lines[0]??'');
  if(!header)return undefined;
  const count=Number(header[1]);
  if(!Number.isInteger(count)||count<2||count>200)return undefined;
  const separators:{index:number;ordinal:number;total:number}[]=[];
  lines.forEach((line,index)=>{const match=/^--- 结果 (\d+)\/(\d+) ---$/.exec(line);if(match)separators.push({index,ordinal:Number(match[1]),total:Number(match[2])});});
  if(separators.length!==count||separators.some((row,index)=>row.ordinal!==index+1||row.total!==count))return undefined;
  let topResumed=false;
  for(const line of lines.slice(1,separators[0].index)){
    if(!line.trim())continue;
    if(line==='已自动接续父任务'){topResumed=true;continue;}
    return undefined;
  }
  const blocks:{source:string;title:string;status:'ok'|'error'|'cancelled';detail:string;resumed:boolean}[]=[];
  for(let index=0;index<separators.length;index++){
    const end=index+1<separators.length?separators[index+1].index:lines.length;
    const blockLines=lines.slice(separators[index].index+1,end);
    while(blockLines.length&&!blockLines[0].trim())blockLines.shift();
    while(blockLines.length&&!blockLines[blockLines.length-1].trim())blockLines.pop();
    if(!blockLines.length)return undefined;
    const block=blockLines.join('\n');
    const parsed=subagentNotificationEvent(block,threadId);
    if(parsed){
      blocks.push({source:parsed.messageSource?.threadId||parsed.itemId?.replace(/^subagent-(?:notification|batch):/,'')||`block-${index+1}`,title:parsed.title||'子代理结果',status:parsed.status,detail:parsed.detail||'',resumed:parsed.messageSource?.resumed===true});
    }else{
      blocks.push({source:`block-${index+1}`,title:'子代理结果',status:'ok',detail:block,resumed:block.split('\n').includes('已自动接续父任务')});
    }
  }
  const resumed=topResumed||blocks.some(block=>block.resumed);
  return {type:'tool.completed',threadId,itemId:`subagent-notification:${blocks.map(block=>block.source).join('|')}`,
    title:`子代理结果 · ${count} 项`,
    status:blocks.some(block=>block.status==='error')?'error':blocks.some(block=>block.status==='cancelled')?'cancelled':'ok',
    detail:blocks.map((block,index)=>`### ${block.title} ${index+1}\n\n${block.detail}`).join('\n\n'),
    ...(resumed?{messageSource:{kind:'thread' as const,name:'子代理',resumed:true}}:{})};
}
export function subagentNotificationEvent(input:unknown,threadId:string):Extract<GatewayEvent,{type:'tool.completed'}>|undefined {
  if(typeof input!=='string')return;
  const merged=mergedSubagentNotification(input,threadId);
  if(merged)return merged;
  const wrapper=/<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>/g;
  const matches=[...input.matchAll(wrapper)];
  if(!matches.length)return shortSubagentNotification(input,threadId)??batchSubagentNotification(input,threadId);
  if(input.replace(wrapper,'').trim())return;
  const results:{source:string;name?:string;status:'ok'|'error'|'cancelled';title:string;detail:string;resumed:boolean}[]=[];
  for(const match of matches){
    let value:Record<string,unknown>;
    try{value=JSON.parse(match[1]);}catch{return;}
    if(!value||typeof value!=='object')return;
    const source=value.agent_path??value.agent_id,status=value.status;
    if(typeof source!=='string'||!source||!status||typeof status!=='object'||Array.isArray(status))return;
    const row=status as Record<string,unknown>;
    const key=['completed','errored','error','interrupted','shutdown'].find(key=>typeof row[key]==='string');
    if(!key)return;
    results.push({source,name:typeof value.agent_name==='string'?value.agent_name.slice(0,100):undefined,status:key==='completed'?'ok':key==='errored'||key==='error'?'error':'cancelled',
      title:key==='completed'?'子代理已完成':key==='errored'||key==='error'?'子代理执行失败':'子代理已停止',detail:row[key] as string,resumed:value.parent_resumed===true});
  }
  const first=results[0];
  return {type:'tool.completed',threadId,itemId:`subagent-notification:${results.map(row=>row.source).join('|')}`,
    title:results.length===1?first.title:`子代理结果 · ${results.length} 项`,
    status:results.some(row=>row.status==='error')?'error':results.some(row=>row.status==='cancelled')?'cancelled':'ok',
    detail:results.length===1?first.detail:results.map((row,index)=>`### ${row.title} ${index+1}\n\n${row.detail}`).join('\n\n'),
    ...(results.length===1?{messageSource:{kind:'thread' as const,threadId:first.source,name:first.name||'子代理',...(first.resumed?{resumed:true}:{})}}:
      results.some(row=>row.resumed)?{messageSource:{kind:'thread' as const,name:'子代理',resumed:true}}:{})};
}
/** Only the idle-parent delivery path calls this; active-turn guidance stays unmarked. */
export function resumedSubagentNotification(input:string):string{
  if(!subagentNotificationEvent(input,''))return input;
  if(!input.includes('<subagent_notification>')){
    if(/(^|\n)已自动接续父任务(\n|$)/.test(input))return input;
    if(/^子代理结果 · \d+ 项$/m.test(input))return input.replace(/^(子代理结果 · \d+ 项)$/m,`$1\n已自动接续父任务`);
    // Batch receipts carry 轮次： inside their summary members, so the batch
    // shape must insert its marker after the 版本： line, before the summary.
    if(/^子代理批次/.test(input))return input.replace(/(\n版本：[^\n]*)/,`$1\n已自动接续父任务`);
    return input.replace(/(\n轮次：[^\n]*)/,`$1\n已自动接续父任务`);
  }
  return input.replace(/<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>/g,(_wrapper,body:string)=>
    '<subagent_notification>\n'+JSON.stringify({...JSON.parse(body),parent_resumed:true})+'\n</subagent_notification>');
}
export function scheduledMessage(input:unknown){
  if(typeof input!=='string')return;
  const wrapper=/^\s*<heartbeat(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/heartbeat>\s*$/.exec(input);if(!wrapper)return;
  const id=/<automation_id>\s*([a-zA-Z0-9][a-zA-Z0-9_-]{0,159})\s*<\/automation_id>/.exec(wrapper[1])?.[1];
  const instructions=/<instructions>\s*([\s\S]*?)\s*<\/instructions>/.exec(wrapper[1])?.[1];
  if(!id||instructions===undefined)return;
  return {text:decode(instructions),messageSource:{kind:'schedule' as const,automationId:id,name:'定时任务'}};
}
export function delegatedMessage(input:unknown):{text:string;messageSource:NonNullable<GatewayEvent['messageSource']>}|undefined{
  if(typeof input!=='string')return;
  const match=/^\s*<codex_delegation>\s*<source_thread_id>([a-zA-Z0-9-]{1,160})<\/source_thread_id>\s*<input>([\s\S]*?)<\/input>\s*<\/codex_delegation>\s*$/.exec(input);
  if(!match)return;
  return {text:decode(match[2]),messageSource:{kind:'thread',threadId:match[1],name:'其他任务'}};
}

async function cloudProfiles(){
  try{
    const [state,auth]=await Promise.all([fs.readFile(path.join(codexHome(),'.codex-global-state.json'),'utf8').then(JSON.parse),fs.readFile(path.join(codexHome(),'auth.json'),'utf8').then(JSON.parse)]);
    const cache=state['electron-persisted-atom-state']?.['cloud-aeon-sidebar-cache-v1'];
    if(!cache||cache.accountId!==auth.tokens?.account_id)return {};
    return cache.profilesByThreadId??{};
  }catch{return {};}
}
export async function enrichMessageSources<T extends {type:string}>(events:T[],titles:Map<string,string>=new Map()){
  events=events.map(event=>{
    if(event.type!=='user.message')return event;
    const row=event as GatewayEvent&{text?:string;threadId?:string};
    const notification=subagentNotificationEvent(row.text,row.threadId??'');
    return notification?{...event,...notification,text:undefined}:{...event,...scheduledMessage(row.text)};
  });
  if(!events.some(e=>(e as GatewayEvent).messageSource?.threadId))return events;
  const profiles=await cloudProfiles();
  return events.map(event=>{
    const source=(event as GatewayEvent).messageSource;if(!source?.threadId)return event;
    const profile=profiles[source.threadId];
    return {...event,messageSource:{...source,name:profile?.display_name||titles.get(source.threadId)||source.name,avatar:profile?.avatar_url?`/api/cloud/avatar/${encodeURIComponent(source.threadId)}`:undefined}};
  });
}
const avatars=new Map<string,{type:string;body:Buffer}>();
export async function cloudSourceAvatar(threadId:string){
  const profile=(await cloudProfiles())[threadId];
  if(!profile?.avatar_url)throw Error('头像暂不可用');
  const key=profile.id+':'+(profile.avatar_manifest?.snapshot?.content_sha256||profile.avatar_url);
  const saved=avatars.get(key);if(saved)return saved;
  // Signed image URLs expire. Keep the successfully fetched image by the
  // desktop manifest's content identity so restarts do not lose the avatar.
  const digest=profile.avatar_manifest?.snapshot?.content_sha256;
  const file=typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest)?path.join(appHome(),'cloud-avatars',digest+'.json'):undefined;
  if(file)try{
    const cached=JSON.parse(await fs.readFile(file,'utf8'));const body=Buffer.from(cached.body,'base64');
    if(body.length<=2_000_000&&/^image\/(png|jpeg|webp)$/.test(cached.type)&&createHash('sha256').update(body).digest('hex')===digest){const image={type:cached.type as string,body};avatars.set(key,image);return image;}
  }catch{}
  const url=new URL(profile.avatar_url);
  if(url.protocol!=='https:'||!url.hostname.endsWith('.oaiusercontent.com'))throw Error('头像地址无效');
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(10000)});
  const type=response.headers.get('content-type')||'';
  if(!response.ok||!/^image\/(png|jpeg|webp)$/.test(type)||Number(response.headers.get('content-length'))>2_000_000)throw Error('头像暂不可用');
  const reader=response.body!.getReader();const parts:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>2_000_000)throw Error('头像过大');parts.push(value);}}finally{await reader.cancel();}
  const image={type,body:Buffer.concat(parts)};
  if(file&&createHash('sha256').update(image.body).digest('hex')===digest){
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,JSON.stringify({type,body:image.body.toString('base64')}),{mode:0o600});
  }
  avatars.set(key,image);if(avatars.size>20)avatars.delete(avatars.keys().next().value!);
  return image;
}
