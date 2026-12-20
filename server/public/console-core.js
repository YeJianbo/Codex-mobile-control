import { classifyTool, deriveSummary, formatToolBody, latestCompletedParagraphFirstLine, processTitle, reasoningText, getExecuteSecondaryText, processToolIdentity, processToolState } from "./console-dsh-model.js";
export { classifyTool, deriveSummary, formatToolBody, latestCompletedParagraphFirstLine, processTitle, reasoningText, extractPlanStepsFromToolInput, extractPlanStepsFromToolOutput, getExecuteSecondaryText, processToolIdentity, processToolState } from "./console-dsh-model.js";

import {canonicalCompactionText,identifyCompactionMarkers,sameCompaction} from './compaction-events.js';

export function displayThreadTitle(value,fallback='未命名会话'){
  const title=String(value||'').trim();
  if(/^<heartbeat\b/i.test(title))return /<instructions>\s*([^<]+)/i.exec(title)?.[1]?.trim().split('\n')[0]?.slice(0,100)||fallback;
  return title||fallback;
}
export function displayPath(value){
  const text=String(value||''),windows=text.replaceAll('/','\\');
  if(!windows.startsWith('\\\\?\\'))return text;
  const remainder=windows.slice(4);
  if(/^[a-z]:\\/i.test(remainder))return remainder;
  if(/^UNC\\/i.test(remainder))return '\\\\'+remainder.slice(4);
  return text;
}

export function formatUsageTokens(value){
  if(typeof value!=='number'||!Number.isFinite(value)||value<0)return '—';
  if(value>=1e8)return (value/1e8).toLocaleString('zh-CN',{maximumFractionDigits:2})+' 亿';
  if(value>=1e4)return (value/1e4).toLocaleString('zh-CN',{maximumFractionDigits:1})+' 万';
  return value.toLocaleString('zh-CN',{maximumFractionDigits:0});
}
export function sessionUsageValues(tokens){
  const number=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
  const input=number(tokens?.input),output=number(tokens?.output),cached=number(tokens?.cached);
  const total=number(tokens?.total)??(input!==null&&output!==null?input+output:null);
  const context=value=>number(value)===null?'—':(value/1000).toLocaleString('zh-CN',{maximumFractionDigits:1})+'K';
  // Optional AGY context split: a missing field stays null so the UI can omit it, while 0 renders as 0.
  const breakdown=key=>number(tokens?.contextBreakdown?.[key])===null?null:context(tokens.contextBreakdown[key]);
  return {total:formatUsageTokens(total),input:formatUsageTokens(input),output:formatUsageTokens(output),cached:formatUsageTokens(cached),
    selfTotal:formatUsageTokens(tokens?.self?.total),subagentTotal:formatUsageTokens(tokens?.subagents?.total),
    subagentCount:String(tokens?.subagents?.count??0),
    cacheHit:input>0&&cached!==null&&cached<=input?(cached/input*100).toLocaleString('zh-CN',{maximumFractionDigits:1})+'%':'—',
    context:tokens?.contextState==='awaiting_usage'?'更新中':context(tokens?.context),
    contextWindow:context(tokens?.contextWindow),
    instructionsAndTools:breakdown('instructionsAndTools'),conversation:breakdown('conversation'),free:breakdown('free'),
    last:formatUsageTokens(tokens?.last),reasoning:formatUsageTokens(tokens?.reasoning)};
}
export function agentAvailability(backends,models,agent){
  const status=(backends||[]).find(row=>row.agent===agent);
  const available=status?status.available:(models||[]).some(model=>(model.harness||(model.model.startsWith('antigravity::desktop/')?'agy-desktop':model.model.includes('::')?model.model.split('::')[0]:'codex'))===agent&&model.available!==false);
  return {available,reason:status?.reason||(!available?(agent==='codex'?'未获取可选模型':'未检测到可用 CLI'):''),installed:status?.installed};
}
export function requestId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}
// A history read starts only after this socket acknowledges the selected stream.
export class ThreadEventFocus {
  constructor(timeoutMs=5000){this.timeoutMs=timeoutMs;this.current=null;}
  ensure(socket,threadId){
    const previous=this.current;
    if(socket?.readyState===1&&previous?.socket===socket&&previous.threadId===threadId)return previous.promise;
    this.reset();
    if(socket?.readyState!==1)return Promise.resolve(false);
    let resolve;
    const owner={socket,threadId,id:requestId(),promise:new Promise(done=>{resolve=done;}),resolve:value=>resolve(value),timer:null};
    this.current=owner;
    owner.timer=setTimeout(()=>{
      if(this.current!==owner)return;
      this.reset(socket);socket.close();
    },this.timeoutMs);
    try{socket.send(JSON.stringify({type:'thread.focus',threadId,requestId:owner.id}));}
    catch{this.reset(socket);socket.close();}
    return owner.promise;
  }
  acknowledge(socket,id,threadId){
    const owner=this.current;
    if(!owner||owner.socket!==socket||owner.id!==id||owner.threadId!==threadId)return false;
    clearTimeout(owner.timer);owner.resolve(true);return true;
  }
  reset(socket){
    const owner=this.current;
    if(!owner||socket&&owner.socket!==socket)return;
    this.current=null;clearTimeout(owner.timer);owner.resolve(false);
  }
}
export function comparablePath(value = "") {
  return value.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '').replace(/\/+$/, "").toLowerCase();
}
export function parentPath(value = "") {
  const clean = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return clean.slice(0, Math.max(0, clean.lastIndexOf("/")));
}
export function statusLabel(status) {
  return (
    {
      running: "运行中",
      idle: "就绪",
      completed: "已完成",
      interrupted: "已停止",
      stopped: "已停止",
      error: "失败",
      timeout: "超时",
      accepted: "已暂存",
    }[status] ?? "就绪"
  );
}
export function formatSize(size = 0) {
  return size < 1024
    ? `${size} B`
    : size < 1024 * 1024
      ? `${(size / 1024).toFixed(1)} KB`
      : `${(size / 1048576).toFixed(1)} MB`;
}
export function previewKind(file) {
  if (/\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(file)) return "image";
  if (/\.(html?|svg)$/i.test(file)) return "web";
  if (
    /\.(pdf|zip|gz|7z|exe|dll|jar|woff2?|ttf|mp[34]|mov|sqlite|db)$/i.test(file)
  )
    return "binary";
  return "text";
}
export function validatePreview(input) {
  const url = new URL(/^https?:\/\//i.test(input) ? input : `http://${input}`);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw new Error("请输入电脑本机的 localhost 或 127.0.0.1 地址。");
  if (url.username || url.password)
    throw new Error("预览地址不能包含账号密码。");
  return url.href;
}
export function mergeEvents(events, incoming) {
  const all = [...events,...incoming];
  const merged = [];
  const byId = new Map(),submitted=new Set(),absorbed=new Set();
  const isStream=e=>e?.type==='message.delta'||e?.type==='reasoning.summary';
  const isNativeHist=e=>/^(history:|zcode-history:|deepseek-history:|agy-dt-)/.test(e?.eventId||'');
  const streamKey=e=>e?.itemId?JSON.stringify([e.type,e.threadId,e.turnId,e.itemId,e.phase]):'';
  const sameStream=(a,b)=>a&&b&&a.type===b.type&&a.threadId===b.threadId&&Boolean(a.itemId)&&a.itemId===b.itemId&&a.turnId===b.turnId&&a.phase===b.phase;
  const isTransient=e=>['usage.updated','ext.status','ext.widget','ext.editor','codex.status','warning','thread.settings.updated','queue.updated','thinking.level','model.changed','connected'].includes(e?.type);
  const eventsStreamCounts=new Map(),eventsStreamLast=new Map(),incomingIds=new Set();
  for(const event of events){
    if(isStream(event)&&!isNativeHist(event)&&event.itemId&&typeof event.text==='string'){
      const key=streamKey(event);
      eventsStreamCounts.set(key,(eventsStreamCounts.get(key)||0)+1);
      eventsStreamLast.set(key,event);
    }
  }
  for(const event of incoming)if(event?.eventId)incomingIds.add(event.eventId);
  for (let i=0;i<all.length;i++) {
    if (absorbed.has(i)) continue;
    const event = all[i];
    if (event.eventId && byId.has(event.eventId)) {
      const existing=byId.get(event.eventId);
      if(isStream(existing)&&sameStream(existing,event)&&!isNativeHist(existing)&&typeof existing.text==='string'&&typeof event.text==='string'){
        let hasSnapshot=false;
        for(let k=i+1;k<all.length;k++){
          const curr=all[k];
          if(sameStream(curr,existing)){if(curr.textComplete||curr.textSnapshot){hasSnapshot=true;break;}}
          else if(!isTransient(curr))break;
        }
        let text=event.text,tail='',sawSnapshot=Boolean(event.textComplete||event.textSnapshot);
        const candidates=[];
        let prefixLen=0,exactLen=-1,timedTailLen=0;
        for(let k=i+1;k<all.length;k++){
          const curr=all[k];
          if(!sameStream(curr,existing)){
            if(isTransient(curr))continue;
            break;
          }
          if(text.length>=existing.text.length&&text===existing.text&&!hasSnapshot){
            if(existing.updatedAt&&curr.createdAt&&curr.createdAt<=existing.updatedAt){
              if(curr.textComplete||curr.textSnapshot)tail=curr.text||'';
              else tail+=curr.text||'';
              candidates.push(k);
              if(tail&&(existing.text.endsWith(tail)||existing.text.includes(tail))){
                timedTailLen=candidates.length;
                continue;
              }
            }
            break;
          }
          if(curr.textComplete||curr.textSnapshot){sawSnapshot=true;text=curr.text||'';}
          else text+=curr.text||'';
          candidates.push(k);
          if(text===existing.text)exactLen=candidates.length;
          if(!sawSnapshot&&existing.text.startsWith(text)&&text.length>event.text.length)prefixLen=candidates.length;
          else if(!sawSnapshot&&!hasSnapshot)break;
        }
        const coverCount=Math.max(exactLen>0?exactLen:prefixLen,timedTailLen);
        for(let idx=0;idx<coverCount;idx++)absorbed.add(candidates[idx]);
      }
      continue;
    }
    if(i>=events.length&&isStream(event)&&!isNativeHist(event)&&event.itemId&&typeof event.text==='string'){
      const key=streamKey(event),coalesced=eventsStreamLast.get(key);
      if(coalesced&&eventsStreamCounts.get(key)===1&&coalesced.eventId&&!incomingIds.has(coalesced.eventId)&&typeof coalesced.text==='string'){
        let text='',sawSnapshot=false,coverLen=0;
        const candidates=[];
        for(let k=i;k<all.length;k++){
          const curr=all[k];
          if(!sameStream(curr,event)){
            if(isTransient(curr))continue;
            break;
          }
          if(curr.textComplete||curr.textSnapshot){sawSnapshot=true;text=curr.text||'';}
          else text+=curr.text||'';
          candidates.push(k);
          const timed=Boolean(coalesced.updatedAt&&curr.createdAt&&curr.createdAt<=coalesced.updatedAt);
          if(text&&(coalesced.text===text||coalesced.text.endsWith(text)||(timed&&coalesced.text.includes(text)))){
            coverLen=candidates.length;
          }else if(!sawSnapshot&&!coalesced.text.includes(text)){
            break;
          }
        }
        if(coverLen>0){
          for(let idx=0;idx<coverLen;idx++)absorbed.add(candidates[idx]);
          continue;
        }
      }
    }
    const request=event.type==='user.message'&&event.requestId?`${event.threadId}:${event.requestId}`:undefined;
    if(request&&submitted.has(request))continue;
    if(request)submitted.add(request);
    if (event.eventId) byId.set(event.eventId,event);
    merged.push(event);
  }
  const snapshots=merged.filter(event=>event.type==='message.delta'&&event.textComplete&&event.turnId&&event.eventId?.startsWith('zcode-history:'));
  const zcodeHistoryContent=new Set(merged.filter(event=>event.turnId&&(event.eventId?.startsWith('zcode-history:')&&(event.type==='message.delta'||event.type==='reasoning.summary')||event.activityGroupId)).map(event=>`${event.threadId}:${event.turnId}`));
  const zcodeClosedTurns=new Set(merged.filter(event=>event.type==='turn.completed'&&event.turnId&&event.eventId?.startsWith('zcode-history:')&&zcodeHistoryContent.has(`${event.threadId}:${event.turnId}`)).map(event=>`${event.threadId}:${event.turnId}`));
  if(!snapshots.length&&!zcodeClosedTurns.size)return merged;
  // A native part replaces its streamed message even though their IDs differ.
  // Match uniquely by exact text within the turn, or when one partial stream
  // fragment is already covered by a single native snapshot, or once the
  // turn's zcode-history completion has arrived.
  const counts=new Map(),turnSnapshots=new Map(),streams=new Map(),matches=new Map(),replaced=new Set();
  for(const event of snapshots){
    const key=JSON.stringify([event.threadId,event.turnId,event.text]);counts.set(key,(counts.get(key)||0)+1);
    const turnKey=`${event.threadId}:${event.turnId}`;
    let list=turnSnapshots.get(turnKey);if(!list){list=[];turnSnapshots.set(turnKey,list);}list.push(event);
  }
  for(const event of merged){
    if(event.type!=='message.delta'&&event.type!=='reasoning.summary')continue;
    if(/^(history:|zcode-history:|deepseek-history:)/.test(event.eventId||''))continue;
    if(event.turnId&&zcodeClosedTurns.has(`${event.threadId}:${event.turnId}`)){replaced.add(event);continue;}
    if(event.type!=='message.delta'||!event.turnId||!event.itemId)continue;
    const key=JSON.stringify([event.threadId,event.turnId,event.itemId]);
    let group=streams.get(key);if(!group){group={threadId:event.threadId,turnId:event.turnId,parts:[],events:[]};streams.set(key,group);}
    if(event.textComplete||event.textSnapshot)group.parts.length=0;
    group.parts.push(event.text||'');group.events.push(event);
  }
  const snapHitCount=new Map(),streamHits=[];
  for(const group of streams.values()){
    const assembled=group.parts.join('');
    const key=JSON.stringify([group.threadId,group.turnId,assembled]);
    let groups=matches.get(key);if(!groups){groups=[];matches.set(key,groups);}groups.push(group);
    const turnKey=`${group.threadId}:${group.turnId}`;
    const snaps=turnSnapshots.get(turnKey);
    if(assembled&&snaps?.length){
      const matchingSnaps=snaps.filter(s=>s.text===assembled||s.text.startsWith(assembled));
      if(matchingSnaps.length===1){
        const snap=matchingSnaps[0];
        snapHitCount.set(snap,(snapHitCount.get(snap)||0)+1);
        streamHits.push({group,snap});
      }
    }
  }
  for(const {group,snap} of streamHits){
    if(snapHitCount.get(snap)===1)for(const event of group.events)replaced.add(event);
  }
  for(const [key,groups]of matches)if(counts.get(key)===1&&groups.length===1)for(const event of groups[0].events)replaced.add(event);
  return replaced.size?merged.filter(event=>!replaced.has(event)):merged;
}
export function reconnectEvents(events) {
  const result=[],compactions=[],ids=new Set();let pending=null;
  const finish=title=>{if(pending!==null)result[pending]={...result[pending],title};pending=null;};
  const detail=event=>[event.title,event.detail||event.text||event.message].filter(Boolean).join('\n');
  for(const event of identifyCompactionMarkers(events)){
    if(event.eventId&&ids.has(event.eventId))continue;
    if(event.eventId)ids.add(event.eventId);
    if(event.type==='context.compaction'){
      const duplicate=compactions.findLast(index=>sameCompaction(result[index],event));
      if(duplicate!==undefined){
        const previous=result[duplicate];
        if(previous.status==='running'||event.status!=='running')result[duplicate]={...event,eventId:previous.eventId,text:event.text||previous.text,
          itemId:event.itemId&&!event.itemId.startsWith('history:')?event.itemId:previous.itemId,turnId:event.turnId||previous.turnId};
        continue;
      }
    }
    const retry=pending===null?null:result[pending];
    if(retry?.turnId&&event.turnId&&retry.turnId!==event.turnId)finish('重试记录');
    if(['user.message','turn.started'].includes(event.type))finish('重试记录');
    if(event.type==='error'&&event.willRetry){
      if(pending===null){pending=result.length;result.push({...event,title:'正在重试',detail:detail(event)});}
      else result[pending]={...result[pending],detail:result[pending].detail+'\n\n'+detail(event)};
      continue;
    }
    // An already running tool can keep producing output while sampling reconnects.
    if(['message.delta','reasoning.summary'].includes(event.type)&&event.text?.trim())finish('执行已恢复');
    if(event.type==='error'&&!event.willRetry)finish('重试未成功');
    if(event.type==='turn.completed')finish(['completed','ok','success'].includes(event.status)?'执行已恢复':['interrupted','stopped'].includes(event.status)?'重试已停止':['failed','error'].includes(event.status)?'重试未成功':'重试记录');
    result.push(event);
    if(event.type==='context.compaction')compactions.push(result.length-1);
  }
  const hidden=new Set(),canonical=canonicalCompactionText;
  result.forEach((compact,index)=>{
    if(compact.type!=='context.compaction'||!compact.text)return;
    for(let i=index-1;i>=0;i--){
      const event=result[i];if(event.threadId!==compact.threadId)continue;
      if(['user.message','turn.started','context.compaction'].includes(event.type))break;
      if(event.type!=='message.delta')continue;
      let start=i;
      if(!event.textComplete&&event.itemId)while(start>0){const prior=result[start-1];if(prior.type!=='message.delta'||prior.threadId!==event.threadId||prior.itemId!==event.itemId||prior.textComplete)break;start--;}
      if(canonical(result.slice(start,i+1).map(row=>row.text).join(''))===canonical(compact.text))for(let j=start;j<=i;j++)hidden.add(j);
      break;
    }
  });
  return result.filter((_,index)=>!hidden.has(index));
}
function orderTurnEvents(events) {
  const activities=new Set(['tool.started','tool.output','tool.completed','reasoning.summary','file.changed','diff.updated','plan.updated','workflow.progress']);
  const starts=new Map(),ends=new Map(),owners=new Map(),items=new Map(),aliases=new Map(),replacements=new Map(),duplicate=new Set();
  let active=null,recent=null;
  events.forEach((event,index)=>{
    if(event.type==='turn.started'){
      const id=event.turnId||`start:${index}`;
      const prior=starts.get(id);
      if(prior===undefined){starts.set(id,index);active=id;recent=id;}
      else {
        duplicate.add(index);
        if(event.messageSource?.kind==='schedule'&&events[prior].messageSource?.kind!=='schedule')replacements.set(prior,event);
      }
    }else if(event.type==='user.message'){
      if(active===null)recent=null;
    }else if(event.type==='turn.completed'){
      if(event.turnId&&active?.startsWith('start:')&&!starts.has(event.turnId))aliases.set(event.turnId,active);
      const id=aliases.get(event.turnId)||event.turnId||active||recent;
      if(id){
        const prior=ends.get(id);
        if(prior===undefined)ends.set(id,index);
        else {duplicate.add(index);if(event.eventId?.startsWith('history:')&&!events[prior].eventId?.startsWith('history:'))replacements.set(prior,event);}
        if(active===id)active=null;
      }
    }else if(activities.has(event.type)){
      const id=aliases.get(event.turnId)||event.turnId||items.get(event.itemId)||active||recent;
      if(id){owners.set(index,id);if(event.itemId)items.set(event.itemId,id);}
    }
  });
  const moved=new Set(),before=new Map();
  owners.forEach((id,index)=>{
    const end=ends.get(id);
    if(end!==undefined&&end<index){
      let anchor=end;
      const start=starts.get(id)??-1;
      while(anchor>0&&anchor-1>start&&events[anchor-1].type==='message.delta'&&events[anchor-1].phase!=='commentary')anchor--;
      moved.add(index);if(!before.has(anchor))before.set(anchor,[]);before.get(anchor).push(events[index]);
    }
  });
  // Keep late receipts inside their original turn, even after a later turn starts.
  return events.flatMap((event,index)=>[...(before.get(index)||[]),...(!moved.has(index)&&!duplicate.has(index)?[replacements.get(index)||event]:[])]);
}
export function restoreActivityDetails(events,known) {
  let wanted;
  for(const event of events)if(event.detailsDeferred&&event.eventId)(wanted??=new Set()).add(event.eventId);
  if(!wanted||!known.length)return events;
  const complete=new Map();
  for(const event of known)if(!event.detailsDeferred&&wanted.has(event.eventId))complete.set(event.eventId,event);
  if(!complete.size)return events;
  let restored;
  for(let index=0;index<events.length;index++){
    const event=events[index];
    const previous=event.detailsDeferred?complete.get(event.eventId):undefined;
    if(previous&&previous.threadId===event.threadId&&previous.type===event.type){
      (restored??=events.slice(0,index)).push({...previous,...event,detailsDeferred:false});
    }else restored?.push(event);
  }
  return restored??events;
}
function isNativeSubagentNotificationText(text) {
  const trimmed = String(text || '').trim();
  return /^<subagent_notification\b[^>]*>[\s\S]*<\/subagent_notification>$/i.test(trimmed);
}
function isSubagentNotificationEvent(event) {
  if (!event) return false;
  if(event.type==='tool.completed')return event.itemId?.startsWith('subagent-notification:')===true;
  if(event.type!=='user.message')return false;
  const kind = event.messageSource?.kind;
  if (kind) return kind === 'subagent_notification' || kind === 'subagent-notification';
  return isNativeSubagentNotificationText(event.text);
}
export function conversationBlocks(events, threadId, {showWarnings = false} = {}) {
  const blocks = [];
  const messages=new Map();
  const messagesByItem=new Map();
  const resolvedApprovals=new Map();
  const segments=new Map();
  const submissions=new Set();
  const eventIds=new Set();
  const joinReplySegments=(parts)=>{
    let out='';
    for(const part of parts){
      const text=part.text||'';
      if(!text)continue;
      if(out){
        const trailing=out.endsWith('\n\n')?2:out.endsWith('\n')?1:0;
        const leading=text.startsWith('\n\n')?2:text.startsWith('\n')?1:0;
        out+='\n'.repeat(Math.max(0,2-(trailing+leading)));
      }
      out+=text;
    }
    return out;
  };
  for (const incoming of reconnectEvents(orderTurnEvents(events.filter(event=>event.threadId===threadId)))) {
    let event = incoming;
    if (event.threadId !== threadId) continue;
    if(event.eventId){if(eventIds.has(event.eventId))continue;eventIds.add(event.eventId);}
    if(event.type==='user.message'&&event.requestId){if(submissions.has(event.requestId))continue;submissions.add(event.requestId);}
    if (event.type === 'warning' && !showWarnings) continue;
    if (event.type === 'user.message' && event.eventId?.startsWith('history:')) {
      const ambient=stripAmbientBrowserContext(event.text);
      const text = event.userVisible ? ambient : legacyHistoryUserText(ambient);
      if (!text) continue;
      event = {...event, text};
    }
    if (isSubagentNotificationEvent(event)) {
      blocks.push({
        ...event,
        type: 'tool.completed',
        title: event.title || '子代理已完成',
        status: event.status || 'ok',
        text: '',
        detail: event.detail || '',
        itemId: event.itemId || event.eventId,
        subagentNotification: true,
      });
      continue;
    }
    if (
      [
        "connected",
        "thread.started",
        "codex.status",
        "turn.completed",
        "turn.started",
        "approval.resolved",
        // Pi extension UI state lives in the composer-side panel, never as a
        // timeline row; history replays of these events must stay invisible.
        "ext.status",
        "ext.widget",
        "ext.editor",
      ].includes(event.type)
    ) {
      if (event.type === "approval.resolved" && event.approvalId) {
        resolvedApprovals.set(event.approvalId, event.status || "accepted");
      }
      if (event.type === "turn.completed" || event.type === "turn.started")
        blocks.push({ ...event, invisible: true });
      continue;
    }
    if (event.type === "user.message" && event.questionReplyId) {
      resolvedApprovals.set(`desktop-question:${event.questionReplyId}`, "answered");
      resolvedApprovals.set(event.questionReplyId, "answered");
    }
    if (event.type === "terminal.output") continue;
    if(event.type==='message.delta'){
      const key=event.itemId?JSON.stringify([event.threadId,event.turnId,event.itemId]):null;
      const itemKey=event.itemId?JSON.stringify([event.threadId,event.itemId]):null;
      let existing=key?messages.get(key):null;
      if(!existing&&itemKey){
        const candidate=messagesByItem.get(itemKey);
        if(candidate&&(!candidate.block.turnId||!event.turnId||candidate.block.turnId===event.turnId)){
          existing=candidate;
          if(key)messages.set(key,existing);
        }
      }
      if(existing){
        const list=segments.get(existing.block);
        const seg=list[existing.index];
        seg.text=event.textComplete||event.textSnapshot?(event.text||''):seg.text+(event.text||'');
        seg.ended=seg.ended||Boolean(event.textComplete||event.textSnapshot);
        existing.block.text=joinReplySegments(list);
        if(event.phase==='final_answer'||((!existing.block.phase||list.length===1)&&event.phase))existing.block.phase=event.phase;
        if(!existing.block.turnId&&event.turnId){
          existing.block.turnId=event.turnId;
          if(event.itemId)messages.set(JSON.stringify([event.threadId,event.turnId,event.itemId]),existing);
        }
        continue;
      }
      const previous=blocks[blocks.length-1];
      if(previous?.type==='message.delta'&&previous.phase!=='commentary'&&event.phase!=='commentary'&&
        (!previous.turnId||!event.turnId||previous.turnId===event.turnId)){
        let list=segments.get(previous);
        if(!list){list=[{itemId:previous.itemId||'',text:previous.text||'',ended:Boolean(previous.textComplete||previous.textSnapshot)}];segments.set(previous,list);}
        const last=list[list.length-1];
        if(!event.itemId&&!last.itemId&&!last.ended&&!(event.textComplete||event.textSnapshot)){
          last.text+=(event.text||'');
        }else{
          list.push({itemId:event.itemId||'',text:event.text||'',ended:Boolean(event.textComplete||event.textSnapshot)});
          const entry={block:previous,index:list.length-1};
          if(key)messages.set(key,entry);
          if(itemKey)messagesByItem.set(itemKey,entry);
        }
        previous.text=joinReplySegments(list);
        if(event.phase==='final_answer'||(!previous.phase&&event.phase))previous.phase=event.phase;
        if(!previous.turnId&&event.turnId)previous.turnId=event.turnId;
        continue;
      }
      const block={...event};
      const list=[{itemId:event.itemId||'',text:event.text||'',ended:Boolean(event.textComplete||event.textSnapshot)}];
      segments.set(block,list);
      const entry={block,index:0};
      if(key)messages.set(key,entry);
      if(itemKey)messagesByItem.set(itemKey,entry);
      blocks.push(block);continue;
    }
    const previous = blocks[blocks.length - 1];
    if (
      event.type === 'reasoning.summary' &&
      previous?.type === event.type &&
      previous.itemId === event.itemId &&
      previous.turnId === event.turnId
    ) {
      previous.text = event.textComplete||event.textSnapshot?event.text:previous.text+event.text;
    } else if (
      event.type === "tool.output" &&
      previous?.type === event.type &&
      previous.itemId === event.itemId &&
      !event.detailsDeferred && !previous.detailsDeferred
    ) {
      previous.text += event.text;
    } else blocks.push({ ...event });
  }
  return blocks.map(block=>{
    let next=block;
    if(next.type==='approval.requested'&&resolvedApprovals.has(next.approvalId)){
      next={...next,resolved:true,resolvedStatus:resolvedApprovals.get(next.approvalId)};
    }
    if(next.type!=='message.delta')return next;
    const text=visibleAnswerText(next.text);
    return text===next.text?next:{...next,text};
  });
}
// Remove assistant reference metadata before Markdown strips its XML tags.
// Fenced examples remain literal; history and clipboard use the same visible text.
export function visibleAnswerText(source='') {
  if(!/<\/?(?:oai-mem-citation|citation_entries|rollout_ids)\b/i.test(source))return source;
  const output=[],prose=[];
  let marker='',length=0;
  const flush=()=>{
    output.push(prose.join('').replace(/^ {0,3}<(oai-mem-citation|citation_entries|rollout_ids)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|(?![\s\S]))/gim,'')
      .replace(/^ {0,3}<\/(?:oai-mem-citation|citation_entries|rollout_ids)\s*>[^\S\n]*(?:\n|$)/gim,''));
    prose.length=0;
  };
  for(const line of source.match(/[^\n]*\n|[^\n]+$/g)||[]){
    const fence=/^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line);
    if(!marker&&fence){flush();marker=fence[1][0];length=fence[1].length;output.push(line);}
    else if(marker){output.push(line);if(fence&&fence[1][0]===marker&&fence[1].length>=length&&!fence[2].trim())marker='';}
    else prose.push(line);
  }
  flush();return output.join('').trimEnd();
}

function stripAmbientBrowserContext(input) {
  let removed=false;
  let text=String(input||'').replace(/<in-app-browser-context source="ambient-ui-state">([\s\S]*?)<\/in-app-browser-context>\s*/gi,(whole,body)=>{
    if(!body.includes('This block is automatically supplied ambient UI state'))return whole;
    removed=true;return '';
  }).trim();
  if(removed)text=text.replace(/^## My request(?: for Codex)?:\s*/i,'');
  if(/^<turn_aborted>\s*The user interrupted the previous turn on purpose\.[\s\S]*?<\/turn_aborted>\s*$/i.test(text))return '';
  return text.trim();
}

function legacyHistoryUserText(input) {
  let text = input.trim(), removed = false;
  // Older Gateways omit content provenance. Newer imports mark userVisible so
  // deliberately quoted instructions remain visible without this fallback.
  const tags = ['recommended_plugins','environment_context','codex_internal_context',
    'app-context','collaboration_mode','skills_instructions','plugins_instructions',
    'in-app-browser-context','multi_agent_role','multi_agent_mode'];
  for (;;) {
    const agents = /^# AGENTS\.md instructions[^\n]*\r?\n\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/i.exec(text);
    const context = new RegExp('^<(' + tags.join('|') + ')(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>\\s*', 'i').exec(text);
    const permissions = /^<permissions instructions>[\s\S]*?<\/permissions instructions>\s*/i.exec(text);
    const match = agents ?? context ?? permissions;
    if (!match) break;
    removed = true;
    text = text.slice(match[0].length).trimStart();
  }
  if (removed) text = text.replace(/^## My request:\s*/i, '');
  if (text.includes('<codex_internal_context') || /^# AGENTS\.md instructions/i.test(text) ||
      new RegExp('^<(?:' + tags.join('|') + ')\\b', 'i').test(text)) return '';
  return text.trim();
}
export function compactError(value) {
  let text=String(value || '');
  try { const parsed=JSON.parse(text); text=parsed.message || parsed.error?.message || text; } catch {}
  if (/thread not found/i.test(text)) return '会话连接已失效，消息已保留，请重试';
  if (/active writer|桌面版仍持有/i.test(text)) return '等待桌面会话连接，消息已保留';
  if (/timeout|超时/i.test(text)) return '连接超时，消息已保留，请重试';
  return text;
}

const activityTypes=new Set(['tool.started','tool.output','tool.completed','reasoning.summary','context.compaction','file.changed','diff.updated','plan.updated','workflow.progress']);

export function cleanActivityLabel(value='') {
  return String(value).trim().split('\n')[0].trim()
    .replace(/^#{1,6}\s+/, '').replace(/^\*\*(.*?)\*\*$/, '$1')
    .replace(/^__(.*?)__$/, '$1').replace(/^`(.*?)`$/, '$1').trim();
}

const GENERIC_COMMAND_TOOL_NAMES = new Set(['exec', 'exec_command', 'execute', 'shell', 'shell_command', 'run_command', 'run_terminal_cmd', 'terminal', '运行命令', '执行命令', '命令执行', 'commandexecution']);
const GENERIC_ACTIVITY_TITLES = new Set(['', '输出', '执行完成', '工具调用', '运行命令', '执行命令', '命令执行']);

function shellTitleFromToken(token) {
  const clean = String(token || '').trim().replace(/^["']+|["']+$/g, '').replace(/\\+/g, '\\');
  if (!clean) return null;
  const leaf = clean.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (leaf === 'powershell' || leaf === 'powershell.exe' || leaf === 'pwsh' || leaf === 'pwsh.exe') return 'PowerShell';
  if (leaf === 'bash' || leaf === 'bash.exe') return 'Bash';
  if (leaf === 'sh' || leaf === 'sh.exe') return 'Shell';
  if (leaf === 'cmd' || leaf === 'cmd.exe') return 'CMD';
  if (leaf === 'zsh' || leaf === 'zsh.exe') return 'Zsh';
  if (leaf === 'fish' || leaf === 'fish.exe') return 'Fish';
  return null;
}

const MAX_SHELL_SNIFF_CHARS = 8192;

function commandShellTitle(raw) {
  const rawStr = String(raw || '').trim();
  if (!rawStr) return null;
  let text = rawStr.length > MAX_SHELL_SNIFF_CHARS ? rawStr.slice(0, MAX_SHELL_SNIFF_CHARS) : rawStr;
  text = text.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\+/g, '\\').trimStart();
  if (!text) return null;
  let firstToken = '';
  let rest = '';
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, 1);
    const inner = (close > 0 ? text.slice(1, close) : text.slice(1)).trim();
    if (close > 0) {
      const whole = shellTitleFromToken(inner);
      if (whole) return whole;
      const exeInInner = /^(?:[A-Za-z]:[\\/]|\/|\\\\)[^\r\n]*?\.(?:exe|cmd|bat|ps1)(?=$|[\s"'])/i.exec(inner);
      if (exeInInner) return shellTitleFromToken(exeInInner[0]);
      const innerFirst = inner.split(/\s+/, 1)[0];
      const innerTitle = shellTitleFromToken(innerFirst);
      if (innerTitle) return innerTitle;
    }
    firstToken = inner.split(/\s+/, 1)[0] || '';
    rest = close > 0 ? text.slice(close + 1).trimStart() : '';
  } else {
    const exeMatch = /^(?:[A-Za-z]:[\\/]|\/|\\\\)[^\r\n]*?\.(?:exe|cmd|bat|ps1)(?=$|[\s"'])/i.exec(text);
    if (exeMatch) {
      firstToken = exeMatch[0];
      rest = text.slice(firstToken.length).trimStart();
    } else {
      const space = text.search(/\s/);
      if (space >= 0) {
        firstToken = text.slice(0, space);
        rest = text.slice(space + 1).trimStart();
      } else {
        firstToken = text;
      }
    }
  }
  const direct = shellTitleFromToken(firstToken);
  if (direct) return direct;
  const leaf = firstToken.replace(/^["']+|["']+$/g, '').split(/[\\/]/).pop()?.toLowerCase() || '';
  if ((leaf === 'env' || leaf === 'env.exe') && rest) {
    const tokens = rest.split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const next = tokens[i];
      if (!next || next === '--' || next === '-S' || next === '-i') continue;
      if (next === '-u') { i++; continue; }
      if (next.startsWith('-') || next.includes('=')) continue;
      return commandShellTitle(next);
    }
  }
  return null;
}

function unescapeJsonFragment(value) {
  return String(value || '').replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\+/g, '\\');
}

function shellTitleFromCandidate(candidate) {
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const explicit = candidate.shell ?? candidate.Shell;
    if (typeof explicit === 'string' && explicit.trim()) {
      const found = commandShellTitle(explicit);
      if (found) return found;
    }
    if (Array.isArray(candidate.parsed_cmd) && candidate.parsed_cmd.length) {
      const first = candidate.parsed_cmd[0];
      const cmdStr = typeof first === 'string' ? first : (first?.cmd || first?.command);
      if (typeof cmdStr === 'string' && cmdStr.trim()) {
        const found = commandShellTitle(cmdStr);
        if (found) return found;
      }
    }
    for (const key of ['command', 'cmd', 'CommandLine', 'script', 'executable', 'program']) {
      if (typeof candidate[key] === 'string' && candidate[key].trim()) {
        const found = commandShellTitle(candidate[key]);
        if (found) return found;
      }
    }
    return null;
  }
  const rawStr = String(candidate || '').trim();
  if (!rawStr) return null;
  const bounded = rawStr.length > MAX_SHELL_SNIFF_CHARS ? rawStr.slice(0, MAX_SHELL_SNIFF_CHARS) : rawStr;
  if (bounded.startsWith('{')) {
    const readJsonString = (src, startQuote) => {
      let out = '', i = startQuote + 1;
      while (i < src.length) {
        const ch = src[i++];
        if (ch === '"') return [out, i];
        if (ch === '\\' && i < src.length) {
          const esc = src[i++];
          const dec = esc === '"' ? '"' : esc === '\\' ? '\\' : esc === '/' ? '/' : esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
          if (out.length < 2048) out += dec;
        } else if (out.length < 2048) {
          out += ch;
        }
      }
      return [out, i];
    };
    const skipWs = (src, i) => { while (i < src.length && /\s/.test(src[i])) i++; return i; };
    const skipValue = (src, start) => {
      let i = skipWs(src, start);
      if (i >= src.length) return i;
      const ch = src[i];
      if (ch === '"') return readJsonString(src, i)[1];
      if (ch === '{' || ch === '[') {
        let depth = 0;
        while (i < src.length) {
          const c = src[i++];
          if (c === '"') i = readJsonString(src, i - 1)[1];
          else if (c === '{' || c === '[') depth++;
          else if (c === '}' || c === ']') { depth--; if (depth <= 0) return i; }
        }
        return i;
      }
      while (i < src.length && src[i] !== ',' && src[i] !== '}' && src[i] !== ']') i++;
      return i;
    };
    const sniffTopLevel = (src, allowNestedFirst = true) => {
      let i = skipWs(src, 1), fallbackShell = null;
      const cmdKeys = new Set(['command', 'cmd', 'commandline', 'script', 'executable', 'program']);
      while (i < src.length) {
        i = skipWs(src, i);
        if (i >= src.length || src[i] === '}') break;
        if (src[i] === ',') { i++; continue; }
        if (src[i] !== '"') { i++; continue; }
        const [key, afterKey] = readJsonString(src, i);
        i = skipWs(src, afterKey);
        if (i >= src.length || src[i] !== ':') break;
        i = skipWs(src, i + 1);
        if (i >= src.length) break;
        const keyLower = key.toLowerCase();
        if (src[i] === '"') {
          const [value, afterVal] = readJsonString(src, i);
          i = afterVal;
          if (keyLower === 'shell' && value.trim()) {
            const found = commandShellTitle(value);
            if (found) return found;
          } else if (cmdKeys.has(keyLower) && value.trim() && !fallbackShell) {
            fallbackShell = commandShellTitle(value);
          }
        } else if (allowNestedFirst && keyLower === 'parsed_cmd' && src[i] === '[') {
          const elemStart = skipWs(src, i + 1);
          if (elemStart < src.length && src[elemStart] === '"' && !fallbackShell) {
            const [firstStr] = readJsonString(src, elemStart);
            if (firstStr.trim()) fallbackShell = commandShellTitle(firstStr);
          } else if (elemStart < src.length && src[elemStart] === '{' && !fallbackShell) {
            fallbackShell = sniffTopLevel(src.slice(elemStart), false);
          }
          i = skipValue(src, i);
        } else {
          i = skipValue(src, i);
        }
      }
      return fallbackShell;
    };
    const found = sniffTopLevel(bounded);
    if (found) return found;
    const shellMatch = /"shell"\s*:\s*"((?:[^"\\]|\\.)*)"/i.exec(bounded);
    if (shellMatch) {
      const sFound = commandShellTitle(unescapeJsonFragment(shellMatch[1]));
      if (sFound) return sFound;
    }
    return null;
  }
  return commandShellTitle(bounded);
}

export function resolveShellTitle(input, {includeDetails=false,readDetail}={}) {
  const items = Array.isArray(input) ? input : [input];
  for (const item of items) {
    if (item == null) continue;
    if (typeof item === 'string') {
      const found = shellTitleFromCandidate(item);
      if (found) return found;
      continue;
    }
    if (typeof item !== 'object') continue;
    const isResponseEvent = item.type === 'tool.output' || item.type === 'tool.completed';
    if (!isResponseEvent && (item.shell || item.Shell)) {
      const found = commandShellTitle(item.shell || item.Shell);
      if (found) return found;
    }
    const keys = isResponseEvent ? ['toolName', 'title'] : ['toolName', 'title', 'command', 'activitySummary'];
    for (const key of keys) {
      const val = item[key];
      if (typeof val === 'string' && val.trim()) {
        const found = shellTitleFromCandidate(val);
        if (found) return found;
      }
    }
    if (includeDetails && !isResponseEvent) {
      for (const key of ['detail', 'toolDetails']) {
        const val = key === 'detail' && typeof readDetail === 'function' ? readDetail() : item[key];
        if (typeof val === 'string' && val.trim()) {
          const found = shellTitleFromCandidate(val);
          if (found) return found;
        }
      }
    }
  }
  return null;
}

export function activityTitle(activity, {includeDetails=false,readDetail}={}) {
  const title=cleanActivityLabel(activity.title||'');
  const toolLeaf=String(activity.toolName||'').trim().replace(/^.*(?:__|\.)/,'').toLowerCase();
  if(/view_image|imageview/i.test(title)||/view_image|imageview/i.test(toolLeaf))return '查看图片';
  if(/^(?:运行|正在运行|执行|编辑|正在编辑|写入|正在写入|新建|创建|修改|应用补丁|分析|正在分析|搜索|正在搜索|列出|正在列出|查找|正在查找|启动|正在启动|定义|管理|检查任务|终止任务|读取|查看|切换焦点)\s*·\s*\S/.test(title))return title;
  if(/apply_patch|edit_file|write_file|fileChange/i.test(title)||/^(?:apply_patch|edit_file|write_file|write_to_file|filechange)$/.test(toolLeaf))return '编辑文件';
  const nonCommandIdentity=activity.toolName?processToolIdentity({toolName:activity.toolName,toolKind:activity.toolKind,title}):null;
  if(!nonCommandIdentity||nonCommandIdentity.family==='shell'||nonCommandIdentity.family==='unknown'){
    const shell=resolveShellTitle(activity,{includeDetails,readDetail});
    if(shell)return shell;
  }
  if(/^(?:["']?[A-Za-z]:[\\/]|["']?\/(?:usr|bin)\/|(?:functions\.)?exec(?:_command)?$|shell(?:_command)?$|run_command$|execute$|run_terminal_cmd$|运行命令(?:\s|$)|执行命令(?:\s|$)|命令执行(?:\s|$))/i.test(title)||GENERIC_COMMAND_TOOL_NAMES.has(toolLeaf))return '运行命令';
  return title||'运行命令';
}

// ZCode workflow (DWF) progress arrives as one record per state change. The
// console renders them next to tool activity so a long workflow is legible on
// the phone instead of a stream of generic "工作流" rows.
export function workflowActivityTitle(activity) {
  const kind=String(activity.kind||'');
  if(kind==='run-launched'||kind==='run-started')return '工作流开始';
  if(kind==='run-settled')return '工作流结束';
  if(kind==='phase-entered')return '工作流阶段';
  if(kind==='actor-created')return '子代理上线';
  if(kind==='artifact-published')return '工作流产出';
  if(kind==='concurrency-changed'||kind==='usage-updated')return '工作流状态';
  if(kind==='log')return '工作流日志';
  if(/^node-(?:queued|dispatched|executing|waiting|progress|settled|repairing|nudged)$/.test(kind))return '工作流节点';
  if(kind==='import-cache-closed')return '工作流缓存';
  return '工作流';
}

export function activityEntries(activities,{includeDetails=true}={}) {
  const entries=[],positions=new Map();
  const toolCalls=new Set(activities.filter(a=>a.type?.startsWith('tool.')&&(a.itemId||a.commandId)).map(a=>{
    const id=a.itemId||a.commandId;
    return a.turnId?`${a.turnId}:${id}`:id;
  }));
  activities.forEach((activity,index)=>{
    const type=activity.type;
    const reasoning=type==='reasoning.summary';
    const tool=type.startsWith('tool.');
    let detailLoaded=false,cachedDetail;
    const readDetail=()=>{if(!detailLoaded){detailLoaded=true;cachedDetail=activity.detail;}return cachedDetail;};
    const raw=includeDetails||reasoning?activity.text||activity.diff||activity.files?.join('\n')||(includeDetails?readDetail():activity.detail)||activity.command||'':'';
    const fcKey=type==='file.changed'&&activity.itemId?(activity.turnId?`${activity.turnId}:${activity.itemId}`:activity.itemId):'';
    const mergedFileChange=!!fcKey&&toolCalls.has(fcKey);
    const title=reasoning?activity.title||cleanActivityLabel(raw)||'思考摘要':
      type==='context.compaction'?'压缩上下文':type==='file.changed'?'编辑文件':
      type==='diff.updated'?'查看改动':type==='plan.updated'?'更新计划':
      type==='workflow.progress'?workflowActivityTitle(activity):
      activityTitle(activity,{includeDetails,readDetail});
    const localKey=reasoning?`reasoning:${activity.itemId||title.toLowerCase()}`:
      type==='plan.updated'?'plan:current':type==='diff.updated'?'diff:current':
      type==='workflow.progress'?activity.itemId||`workflow:${activity.eventId||index}`:
      `${tool||mergedFileChange?'tool':type}:${activity.itemId||activity.commandId||activity.eventId||index}`;
    const key=activity.turnId?`${activity.turnId}:${localKey}`:localKey;
    const previous=positions.get(key);
    if(previous===undefined){
      positions.set(key,entries.length);
      entries.push({key,type,turnId:activity.turnId,title,text:raw,diff:includeDetails?activity.diff||'':'',files:activity.files||[],status:activity.status||'',...(!includeDetails?{activities:[activity]}:{})});
    }else{
      const entry=entries[previous];
      if(!includeDetails)entry.activities.push(activity);
      if(reasoning){entry.text=activity.textComplete||activity.textSnapshot?raw:entry.text+raw;}
      else if(type==='diff.updated'&&raw)entry.text=raw;
      else if(raw && !entry.text.includes(raw))entry.text=[entry.text,raw].filter(Boolean).join('\n');
      if((type==='tool.completed'||reasoning)&&activity.status)entry.status=activity.status;
      if(!mergedFileChange&&GENERIC_ACTIVITY_TITLES.has(entry.title)&&!GENERIC_ACTIVITY_TITLES.has(title))entry.title=title;
      if(includeDetails&&activity.diff)entry.diff=activity.diff;
      if(activity.files?.length)entry.files=[...new Set([...entry.files,...activity.files])];
    }
  });
  return entries;
}

export function activitySummary(activities) {
  const thought=[...activities].reverse().find(event=>event.type==='reasoning.summary' && (event.text||'').trim());
  if(thought)return cleanActivityLabel(thought.text);
  const titles=[...new Set(activityEntries(activities,{includeDetails:false}).filter(entry=>entry.type!=='reasoning.summary').map(entry=>entry.title))];
  return titles.join(' · ')||'正在处理';
}
export function activeConversationTask(events) {
  const started=[],completed=new Set();
  for(let index=events.length-1;index>=0;index--){
    const event=events[index],type=event.type;
    if(type==='user.message')break;
    if(type==='tool.completed')completed.add(event.itemId);
    else if(type==='tool.started')started.push(event);
  }
  // Completion IDs can arrive out of order, so collect the whole current turn
  // before choosing its latest unfinished operation.
  return started.find(event=>!completed.has(event.itemId));
}
export function retainCompaction(previous,next) {
  const active=previous.findLast(event=>['context.compaction','turn.completed'].includes(event.type));
  if(active?.type!=='context.compaction'||active.status!=='running')return next;
  if(next.some(event=>event.eventId&&event.eventId===active.eventId))return next;
  const known=new Set(previous.map(event=>event.eventId).filter(Boolean));
  if(next.some(event=>['context.compaction','turn.completed'].includes(event.type)&&!known.has(event.eventId)&&(!event.createdAt||!active.createdAt||event.createdAt>=active.createdAt)))return next;
  const result=[...next],index=result.findIndex(event=>event.createdAt&&active.createdAt&&event.createdAt>active.createdAt);
  result.splice(index<0?result.length:index,0,active);return result;
}
export class GoalRunClock {
  reported=null; elapsedMs=0; sampledAt=0; ticking=false;
  sample(seconds,active,now){
    if(!Number.isFinite(seconds))return null;
    if(this.reported===null)this.elapsedMs=Math.max(0,seconds)*1000;
    else {
      if(this.ticking)this.elapsedMs+=Math.max(0,now-this.sampledAt);
      if(seconds!==this.reported)this.elapsedMs=Math.max(this.elapsedMs,Math.max(0,seconds)*1000);
    }
    this.reported=seconds;this.sampledAt=now;this.ticking=active;
    return Math.floor(this.elapsedMs/1000);
  }
}
export function groupToolActivity(blocks,{running=false,approvals=[]}={}) {
  const result=[],segment=[],callGroups=new Map();
  let fallbackTurn=0,activeTurnId='';
  const callKey=(block,allowFileChange=false)=>(block.type.startsWith('tool.')||(allowFileChange&&block.type==='file.changed'))&&(block.itemId||block.commandId)?JSON.stringify([block.threadId,block.turnId||activeTurnId||fallbackTurn,block.itemId||block.commandId]):null;
  const runningCompactions=new Set();
  let turnId='';
  const flush=()=>{
    if(segment.length){
      const activities=[...segment];result.push({...segment[0],type:'activity.group',activities});
      for(const event of activities){const key=callKey(event);if(key)callGroups.set(key,activities);}
    }
    segment.length=0;turnId='';
  };
  for(const block of blocks){
    if(block.turnId&&turnId&&block.turnId!==turnId)flush();
    if(block.subagentNotification){
      flush();
      result.push(block);
      continue;
    }
    if(activityTypes.has(block.type)&&block.type!=='context.compaction'){
      const key=callKey(block,true),owner=key&&callGroups.get(key);
      if(owner){owner.push(block);continue;}
      if(block.turnId)turnId=block.turnId;
      segment.push(block);
    }else{
      flush();
      if(block.type==='turn.started'){fallbackTurn++;activeTurnId=block.turnId||'';}
      else if(block.type==='turn.completed')activeTurnId='';
      else if(block.type==='user.message'){fallbackTurn++;activeTurnId='';}
      if(block.type==='turn.completed'){
        for(const index of runningCompactions)result[index]={...result[index],status:'cancelled'};
        runningCompactions.clear();
      }
      if(block.type==='context.compaction'&&block.status!=='running'){
        const active=[...runningCompactions].findLast(index=>!block.itemId||!result[index].itemId||block.itemId===result[index].itemId);
        if(active!==undefined){result[active]={...block,eventId:result[active].eventId};runningCompactions.delete(active);continue;}
      }
      const previous=result.at(-1);
      if(previous&&sameCompaction(previous,block))result[result.length-1]=block;
      else result.push(block);
      // Indices stay stable during grouping; completed turns only visit live compactions.
      if(block.type==='context.compaction'){
        if(block.status==='running')runningCompactions.add(result.length-1);
        else runningCompactions.delete(result.length-1);
      }
    }
  }
  flush();
  const appState=new Map((approvals||[]).filter(a=>a?.id&&a.status!=='pending').map(a=>[a.id,a.status]));
  const resolvedApprovalStatus=(block)=>block.type==='approval.requested'?(block.resolvedStatus||(block.resolved?'accepted':'')||appState.get(block.approvalId)||''):'';
  // Trailing diff/file receipts, pending approvals, and errors after the last
  // unphased reply must not pull that reply back into the process fold.
  const isReceiptOnlyBlock=(block)=>{
    if(!block||block.invisible||block.type==='run.ended')return true;
    if(block.phase==='commentary'||block.children?.length||block.type==='context.compaction')return false;
    if(block.type==='approval.requested')return !resolvedApprovalStatus(block);
    if(['error','warning','files.summary','diff.updated','file.changed'].includes(block.type))return true;
    if(block.type==='activity.group'&&block.activities?.length){
      return block.activities.every(activity=>['diff.updated','file.changed'].includes(activity.type));
    }
    return false;
  };
  const folded=[];
  let replyGroupSeq=0,groupKey=result[0]?.eventId||'group:0';
  let turnOpen=false,activeTurnStartedAt='',priorGroupEnded=false;
  let groupOwnStartedAt='',groupStartedAt='',groupEndedAt='',groupHasTurn=false,groupLastTerminal=false;
  let turnChanges=[],changeSummaryKey='';
  const groupInside=[],groupOutside=[],subTurn=[];
  let subStartedAt='',subHasTurn=false;
  const settleSubTurn=(endedAt='',terminal=false)=>{
    if(!subTurn.length&&!subHasTurn&&!subStartedAt)return;
    groupHasTurn=true;
    turnChanges.push(...subTurn.flatMap(block=>block.activities||[]));
    const summaryKey=subTurn[0]?.eventId||subTurn[0]?.itemId;
    if(!changeSummaryKey&&turnChanges.length)changeSummaryKey=summaryKey;
    if(terminal){
      if(endedAt)groupEndedAt=endedAt;
      groupLastTerminal=true;
    }
    const explicitFinals=new Set();
    for(let i=0;i<subTurn.length;i++){
      if(subTurn[i].type==='message.delta'&&subTurn[i].phase==='final_answer')explicitFinals.add(i);
    }
    let finalIndices=explicitFinals;
    if(finalIndices.size===0){
      const lastUnphased=subTurn.findLastIndex(block=>block.type==='message.delta'&&block.phase!=='commentary');
      if(lastUnphased>=0&&subTurn.slice(lastUnphased+1).every(isReceiptOnlyBlock))finalIndices=new Set([lastUnphased]);
    }
    for(let i=0;i<subTurn.length;i++){
      let block=subTurn[i];
      if(finalIndices.has(i)){
        if(terminal&&endedAt&&!block.endedAt)block={...block,endedAt};
        groupOutside.push(block);
      }else if(block.type==='error'||block.type==='warning'){
        groupOutside.push(block);
      }else if(block.type==='approval.requested'){
        const resolvedStatus=resolvedApprovalStatus(block);
        if(resolvedStatus)groupInside.push({...block,resolved:true,resolvedStatus});
        else groupOutside.push(block);
      }else{
        groupInside.push(block);
      }
    }
    subTurn.length=0;subHasTurn=false;subStartedAt='';
  };
  const finishGroup=()=>{
    settleSubTurn('',false);
    const hasContent=groupInside.length>0||groupOutside.length>0||turnChanges.length>0||groupHasTurn;
    if(!hasContent){
      groupOwnStartedAt='';groupStartedAt=turnOpen?activeTurnStartedAt:'';groupEndedAt='';groupHasTurn=false;groupLastTerminal=false;
      return;
    }
    const hasFinalAnswer=groupOutside.some(block=>block.type==='message.delta'&&block.phase==='final_answer');
    const summarize=(groupLastTerminal&&!turnOpen)||(!running&&(!turnOpen||hasFinalAnswer));
    const hasChanges=summarize&&turnChanges.some(event=>['file.changed','diff.updated'].includes(event.type)||event.fileChanges?.length);
    const finalTexts=new Set(groupOutside.filter(block=>block.type==='message.delta'&&block.phase==='final_answer').map(block=>(block.text||'').trim()).filter(Boolean));
    const commentaryBlocks=finalTexts.size?groupInside.filter(block=>block.type==='message.delta'&&block.phase==='commentary'&&(block.text||'').trim()):[];
    const combinedCommentary=commentaryBlocks.map(b=>(b.text||'').trim()).join('\n');
    const combinedRawCommentary=commentaryBlocks.map(b=>b.text||'').join('').trim();
    const wholeGroupCopied=Boolean(commentaryBlocks.length&&(finalTexts.has(combinedCommentary)||finalTexts.has(combinedRawCommentary)));
    const lastNonCommentaryIdx=groupInside.findLastIndex(block=>!(block.type==='message.delta'&&block.phase==='commentary'));
    const duplicateCommentary=new Set();
    if(finalTexts.size){
      groupInside.forEach((block,idx)=>{
        if(block.type!=='message.delta'||block.phase!=='commentary')return;
        const text=(block.text||'').trim();
        if(!text)return;
        if(finalTexts.has(text)||wholeGroupCopied||(idx>lastNonCommentaryIdx&&[...finalTexts].some(f=>f.endsWith(text)))){
          duplicateCommentary.add(block);
        }
      });
    }
    const filteredInside=(hasChanges||hasFinalAnswer?groupInside.filter(block=>!(block.activities?.length&&block.activities.every(event=>event.type==='diff.updated'&&!event.activityGroupId))):groupInside).filter(block=>!duplicateCommentary.has(block));
    const ended=(groupLastTerminal&&!turnOpen)||!running;
    if(filteredInside.length){
      const segKey=filteredInside[0]?.eventId||filteredInside[0]?.itemId||groupKey;
      folded.push({type:ended?'process.completed':'process.running',eventId:`completed:${segKey}`,title:ended?processDuration(groupStartedAt||activeTurnStartedAt,groupEndedAt):'正在处理',children:[...filteredInside]});
    }
    const lastReplyIdx=groupOutside.findLastIndex(block=>block.type==='message.delta');
    for(let i=0;i<groupOutside.length;i++){
      const block=groupOutside[i];
      if(block.type==='message.delta'){
        folded.push({...block,replyGroupId:groupKey,replyGroupTail:i===lastReplyIdx});
      }else{
        folded.push(block);
      }
    }
    if(hasChanges)folded.push({type:'files.summary',eventId:'files:'+changeSummaryKey,activities:[...turnChanges]});
    if(summarize){turnChanges.length=0;changeSummaryKey='';}
    if(groupLastTerminal&&groupHasTurn&&lastReplyIdx<0&&groupEndedAt){
      const endKey=filteredInside[0]?.eventId||groupOutside[0]?.eventId||groupKey;
      folded.push({type:'run.ended',eventId:'ended:'+(endKey||groupEndedAt),endedAt:groupEndedAt});
    }
    groupInside.length=0;groupOutside.length=0;
    groupOwnStartedAt='';groupStartedAt=turnOpen?activeTurnStartedAt:'';groupEndedAt='';groupHasTurn=false;groupLastTerminal=false;
  };
  for(const block of result){
    if(block.subagentNotification){
      const explicitResumed=block.messageSource?.resumed===true;
      const legacyResumed=block.messageSource?.resumed!==true&&!block.steer&&
        ((!turnOpen&&groupLastTerminal)||(turnOpen&&!subTurn.length&&priorGroupEnded));
      if(explicitResumed||legacyResumed){
        const pendingTurnStart=turnOpen&&!subTurn.length?activeTurnStartedAt:'';
        if(pendingTurnStart){
          subHasTurn=false;subStartedAt='';
          turnOpen=false;groupLastTerminal=true;
        }
        finishGroup();
        folded.push({
          type:'subagent.resumed',
          eventId:block.eventId?`subagent-resumed:${block.eventId}`:`subagent-resumed:${replyGroupSeq}:${folded.length}`,
          threadId:block.threadId,
          turnId:block.turnId,
          createdAt:block.createdAt,
          status:block.status,
          messageSource:block.messageSource,
          text:'子代理已返回，继续处理',
        });
        replyGroupSeq++;
        priorGroupEnded=false;
        groupKey=block.eventId||`group:${replyGroupSeq}`;
        if(pendingTurnStart){
          turnOpen=true;groupLastTerminal=false;
          activeTurnStartedAt=pendingTurnStart;
          groupOwnStartedAt=pendingTurnStart;groupStartedAt=pendingTurnStart;
          subHasTurn=true;subStartedAt=pendingTurnStart;
        }
      }else{
        priorGroupEnded=false;
        subTurn.push(block);
      }
      continue;
    }
    if(block.type==='turn.started'){
      if(block.messageSource?.kind==='schedule'){
        finishGroup();
        replyGroupSeq++;
        groupKey=block.eventId||`group:${replyGroupSeq}`;
      }
      const wasEmptySubTurn=!subTurn.length&&!subHasTurn;
      const prevTerminal=groupLastTerminal;
      priorGroupEnded=wasEmptySubTurn&&prevTerminal;
      settleSubTurn('',false);
      turnOpen=true;groupLastTerminal=false;
      activeTurnStartedAt=block.createdAt||'';
      if(!groupOwnStartedAt){groupOwnStartedAt=activeTurnStartedAt;groupStartedAt=activeTurnStartedAt;}
      subHasTurn=true;subStartedAt=activeTurnStartedAt;
    }else if(block.type==='turn.completed'){
      settleSubTurn(block.createdAt||'',true);
      priorGroupEnded=false;turnOpen=false;activeTurnStartedAt='';
      // A failed turn used to disappear entirely: only the "已执行命令/结束于"
      // summary survived. Keep the failure row so the reason is visible.
      if(['error','failed'].includes(block.status))groupOutside.push({...block,invisible:false});
    }else if(block.type==='user.message'){
      const pendingTurnStart=turnOpen&&!subTurn.length?activeTurnStartedAt:'';
      finishGroup();
      folded.push(block);
      replyGroupSeq++;
      priorGroupEnded=false;groupKey=block.eventId||`group:${replyGroupSeq}`;
      groupOwnStartedAt=pendingTurnStart||block.createdAt||'';
      if(groupOwnStartedAt)groupStartedAt=groupOwnStartedAt;
    }else{
      priorGroupEnded=false;subTurn.push(block);
    }
  }
  finishGroup();return folded;
}
export function processDuration(start,end){
  const seconds=Math.floor((Date.parse(end)-Date.parse(start))/1000);
  if(!Number.isFinite(seconds)||seconds<0)return '处理过程';
  return seconds<60?`用时 ${seconds}秒`:`用时 ${Math.floor(seconds/60)}分 ${seconds%60}秒`;
}
/** Operation rows the fold body lists. Prose, warnings, file summaries and
 * end markers are not operations, so they must not inflate the count. */
export function processRowCount(children){
  let count=0;
  for(const child of children||[]){
    if(!child||child.invisible||['run.ended','message.delta','files.summary','error','warning','approval.requested'].includes(child.type))continue;
    if(child.type==='activity.group')count+=activityEntries(child.activities||[],{includeDetails:false}).length;
    else if(activityTypes.has(child.type)||child.subagentNotification)count++;
  }
  return count;
}
export function errorMessage(error) {
  if (error.name === "AbortError" || error.name === "TimeoutError")
    return "请求超时，请检查电脑连接后重试。";
  if (error instanceof TypeError && /fetch/i.test(error.message))
    return "无法连接电脑，请检查 Gateway 是否正在运行。";
  return error.message || "操作未完成，请重试。";
}

// Trim only complete exchanges. A single long, active reply must remain intact.
export function retainCompleteConversationEvents(events, limit = 10000) {
  if (events.length <= limit) return events;
  let start = events.length - limit;
  while (start > 0 && events[start]?.type !== 'user.message') start--;
  return start===0?events:events.slice(start);
}

// Gateway wire adaptation for the copied DSH row models below. Detail payloads
// remain lazy: list headers never load or format the original tool body.
export function dshActivityModel(activity,{includeDetails=true,running=false}={}) {
  const sources=activity.activities||[activity];
  // A workflow progress record already carries its own Chinese summary and
  // kind. It has no tool start/end pair, so it bypasses the tool classifier and
  // keeps the workflow/agent grouping the timeline needs.
  if(activity.type==='workflow.progress'){
    const latest=sources.at(-1)||activity;
    const kind=String(latest.kind||''),settled=kind==='run-settled'||kind==='node-settled';
    const summary=String(latest.text||activity.text||'').trim();
    const status=latest.payload?.status||latest.payload?.outcome||latest.status||(/queued|waiting/.test(kind)?'pending':'');
    return {kind:'workflow',variant:'subagents',title:workflowActivityTitle(latest),
      state:processToolState(status,{started:true,ended:settled,running}),summary,
      input:'',output:includeDetails?summary:'',outputValue:includeDetails?latest.payload:undefined,text:'',diff:'',files:[]};
  }
  const start=sources.findLast(event=>event.type==='tool.started');
  const end=sources.findLast(event=>event.type==='tool.completed');
  const source=start||end||sources[0]||activity;
  const name=String(source.toolName||source.title||activity.title||'');
  const reasoning=activity.type==='reasoning.summary';
  const identity=processToolIdentity(source),tool=String(identity.toolName||name).toLowerCase();
  const variant=({shell:'bash','file-read':'read','file-write':tool==='write'?'write':'edit',search:'search','web-fetch':'read','node-repl':'code'})[identity.family]||classifyTool(tool);
  const plan=activity.type==='plan.updated'||identity.family==='todo';
  const baseKind=reasoning?'thinking':activity.type==='context.compaction'?'compaction':plan?'plan':
    ['agent','message','task-control'].includes(identity.family)?'subagents':identity.family==='workflow'||activity.type==='workflow.progress'?'workflow':
    identity.family==='ask-user-question'?'question':identity.family==='goal'?'goal':identity.family==='skill'?'skill':
    ['file.changed','diff.updated'].includes(activity.type)?'edit':
    ['read_image','view_image','imageview','查看图片'].includes(name.replace(/^.*(?:__|\.)/,'').toLowerCase())?'readImage':
    ['websearch','web_search'].includes(tool)?'webSearch':identity.family==='web-fetch'?'webFetch':
    ({bash:'commands',read:'read',write:'write',edit:'edit',search:'search',code:'code'})[variant]||'tools';
  const shellCandidate=['commands','tools'].includes(baseKind)?resolveShellTitle([...sources,activity],{includeDetails}):null;
  const kind=shellCandidate?'commands':baseKind;
  const resolvedVariant=shellCandidate?'bash':variant;
  const titles={thinking:'思考',plan:'计划',commands:shellCandidate||'运行命令',read:'读取文件',readImage:'查看图片',write:'写入文件',edit:'编辑文件',search:'搜索',webSearch:'搜索网页',webFetch:'读取网页',subagents:'子代理',code:'运行代码',workflow:'工作流',question:'用户提问',goal:'目标',skill:'技能',compaction:'压缩上下文'};
  const title=titles[kind]||activity.title||name||'工具调用';
  const reportedState=reasoning?(running?'running':'ok'):processToolState(end?.status||activity.status||'',{started:Boolean(start),ended:Boolean(end)||['plan.updated','file.changed','diff.updated'].includes(activity.type),running});
  const state=reportedState!=='stopped'&&typeof end?.exitCode==='number'&&end.exitCode!==0?'error':reportedState;
  const inlineSource=includeDetails&&!source.detailsDeferred?source.command||source.detail||'':source.activitySummary||'';
  let summary=plan||kind==='commands'?'':reasoning?dshReasoningPreview(activity.text||sources.map(event=>event.text||'').join(''),running):
    activity.files?.join(', ')||(inlineSource?deriveSummary(resolvedVariant,inlineSource):'');
  if(summary===title||summary===name)summary='';
  if(!summary&&kind!=='commands'&&!reasoning&&!plan&&name!==title&&!/^(?:apply_patch|bash|pwsh|exec_command)$/.test(name)&&!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name))summary=name.split(/\r?\n/,1)[0];
  if(!includeDetails)return {kind,variant:resolvedVariant,title,state,summary};
  const loaded=activityEntries(sources)[0]||activity;
  const input=start?.command||start?.detail||start?.toolDetails||'';
  let output='';
  for(const event of sources.filter(event=>event.type==='tool.output'))output=event.textComplete||event.textSnapshot?event.text||'':output+(event.text||'');
  if(end?.text){
    if(end.textComplete||end.textSnapshot||!output)output=end.text;
    else if(end.text!==output)output+='\n'+end.text;
  }
  if(end?.detail&&end.detail!==input&&!output.includes(end.detail))output=[output,end.detail].filter(Boolean).join('\n');
  for(const event of sources)if(event.toolDetails&&event.toolDetails!==input&&!output.includes(event.toolDetails))output=[output,event.toolDetails].filter(Boolean).join('\n');
  if(!output&&!input)output=loaded.text||activity.text||'';
  const inputValue=processValue(input),outputValue=processValue(output);
  const fullShell=['commands','tools'].includes(kind)?(shellCandidate||(start?shellTitleFromCandidate(inputValue):null)||resolveShellTitle([...sources,activity],{includeDetails:true})):null;
  const finalKind=fullShell?'commands':kind;
  const finalVariant=fullShell?'bash':resolvedVariant;
  const finalTitle=finalKind==='commands'?(fullShell||'运行命令'):title;
  const finalSummary=finalKind==='commands'?'':summary;
  const record=outputValue&&typeof outputValue==='object'&&!Array.isArray(outputValue)?outputValue:{};
  const exitCode=record.exitCode??record.exit_code??end?.exitCode;
  return {kind:finalKind,variant:finalVariant,title:finalTitle,state:state!=='stopped'&&finalKind==='commands'&&typeof exitCode==='number'&&exitCode!==0?'error':state,summary:finalSummary,input:formatToolBody(finalVariant,input)||'',output,inputValue,outputValue,
    command:finalKind==='commands'?getExecuteSecondaryText(inputValue)||inputValue?.CommandLine||input:'',cwd:inputValue?.cwd||inputValue?.workdir||inputValue?.Cwd||source.cwd,
    exitCode,durationMs:record.durationMs??end?.durationMs,
    text:loaded.text||activity.text||'',diff:loaded.diff||activity.diff||'',files:loaded.files||activity.files||[]};
}
export function processValue(value){
  if(typeof value!=='string')return value;
  try{return JSON.parse(value);}catch{return value;}
}
/** Independent reasoning summaries arrive as complete `**heading**` blocks;
 * folds that share one id glued them with no separator (`**A****B**`).
 * Restore the paragraph break at that exact boundary only: fragments inside
 * one block never put `****` between non-asterisk characters, so token
 * streaming stays seamless and non-thinking text never passes through here. */
export function separateReasoningHeadings(text) {
  return typeof text==='string'?text.replace(/([^\n*])\*\*\*\*([^\n*])/g,'$1**\n\n**$2'):text;
}
export function dshReasoningPreview(raw,running=false) {
  const text=separateReasoningHeadings(reasoningText(raw));
  return (running?latestCompletedParagraphFirstLine(text):text.split(/\r?\n/,1)[0]).replaceAll('**','').trim();
}
export function dshProcessSummary(activities,{running=false,rowCount}={}) {
  const counts=new Map(),entries=activityEntries(activities.filter(event=>activityTypes.has(event.type)),{includeDetails:false});
  if(!entries.length)return {kind:'thinking',title:running?'正在处理':'处理过程',summary:''};
  let live,lastFailed;
  for(const entry of entries){
    const model=dshActivityModel(entry,{includeDetails:false,running});
    if(model.state==='running')live=model;
    if(model.state==='error'||model.state==='stopped')lastFailed=model;
    counts.set(model.kind,(counts.get(model.kind)||0)+1);
  }
  if(live)return {kind:live.kind,title:live.kind==='thinking'?'正在思考':live.title,summary:live.summary,state:live.state};
  const ranked=[...counts].filter(([kind])=>kind!=='thinking').sort((a,b)=>b[1]-a[1]).map(([kind,count])=>({kind,count}));
  const state=lastFailed?.state;
  if(!ranked.length)return {kind:'thinking',title:running?'正在思考':'思考过程',summary:'',...(state?{state}:{})};
  // A bare "处理过程" on every mixed turn made the reader open the fold to
  // learn what the agent did. The count is the number of rows the fold body
  // will render, so the collapsed title and the expanded body agree.
  const count=Number.isFinite(rowCount)&&rowCount>0?rowCount:entries.length;
  const done={read:'已读取文件',readImage:'已查看图片',search:'已搜索',edit:'已编辑文件',write:'已写入文件',commands:'已执行命令',code:'已运行代码',webSearch:'已搜索网页',webFetch:'已读取网页',subagents:'已调用子代理',plan:'已更新计划',tools:'已调用工具',thinking:'思考过程'};
  const t=(key,values={})=>key.startsWith('message.stepProcess.done.')?done[key.split('.').at(-1)]||'已处理':
    key.endsWith('sharedPrefix')?'已':key.endsWith('joinTwo')?values.first+'、'+values.second:key.endsWith('comma')?'、':key.endsWith('more')?values.title+'等':key;
  // One kind names the work itself ("已执行命令"); mixed kinds need the row
  // count to say what opening the fold will show.
  const title=ranked.length>1?`处理过程 · ${count} 项操作`:processTitle({counts:ranked},t);
  return {kind:ranked[0]?.kind||'thinking',title,summary:'',...(state?{state}:{})};
}



// ── Pi extension UI state (B10) ─────────────────────────────────────────────
// setStatus/setWidget arrive as latest-wins keyed state and set_editor_text is
// a one-shot composer write. This pure reducer keeps that semantics in one
// place so the live socket handler and tests share it. Missing `text`/`lines`
// is the native "clear this key" signal; a `replayed` editor event is ignored
// so a reconnect can never clobber the draft the user typed meanwhile.
export function emptyExtUiState(){return {statuses:{},widgets:{}};}
export function applyExtUiEvent(state,threadId,event){
  if(!event||!threadId)return state;
  const previous=state.get(threadId)||emptyExtUiState();
  const without=(map,key)=>{const {[key]:_gone,...rest}=map;return rest;};
  let current;
  if(event.type==='ext.status'&&typeof event.key==='string'){
    // Pi sends '' like an unset; an empty status never renders anyway.
    current=typeof event.text==='string'&&event.text!==''
      ?{...previous,statuses:{...previous.statuses,[event.key]:event.text}}
      :{...previous,statuses:without(previous.statuses,event.key)};
  }else if(event.type==='ext.widget'&&typeof event.key==='string'){
    current=Array.isArray(event.lines)&&event.lines.length
      ?{...previous,widgets:{...previous.widgets,[event.key]:{lines:event.lines.map(line=>String(line)),placement:event.placement==='belowComposer'?'belowComposer':'aboveComposer'}}}
      :{...previous,widgets:without(previous.widgets,event.key)};
  }else if(event.type==='ext.editor'){
    if(event.replayed)return state;
    current={...previous,editorText:typeof event.text==='string'?event.text:''};
  }else return state;
  const next=new Map(state);next.set(threadId,current);return next;
}
// One-shot composer writes must not persist: once consumed (or superseded by a
// new thread switch) the editor instruction is gone. History replays carry
// status/widget state but never editorText, so a fresh load never refills the
// composer from an old extension message.
export function consumeExtEditorText(state,threadId){
  const current=state.get(threadId);
  if(!current||current.editorText===undefined)return undefined;
  const next=new Map(state);next.set(threadId,{...current,editorText:undefined});
  return {text:current.editorText,next};
}
// Replace the whole extUi state for a thread from the authoritative thread
// settings snapshot. Used by history loads; live events keep using
// applyExtUiEvent so nothing a faster extension wrote is lost in between.
export function replaceExtUiState(state,threadId,extUi){
  if(!threadId)return state;
  const next=new Map(state);
  next.set(threadId,{statuses:{...(extUi&&typeof extUi==='object'?extUi.statuses:{})},widgets:{...(extUi&&typeof extUi==='object'?extUi.widgets:{})}});
  return next;
}
