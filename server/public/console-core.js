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
  return {total:formatUsageTokens(total),input:formatUsageTokens(input),output:formatUsageTokens(output),cached:formatUsageTokens(cached),
    selfTotal:formatUsageTokens(tokens?.self?.total),subagentTotal:formatUsageTokens(tokens?.subagents?.total),
    subagentCount:String(tokens?.subagents?.count??0),
    cacheHit:input>0&&cached!==null&&cached<=input?(cached/input*100).toLocaleString('zh-CN',{maximumFractionDigits:1})+'%':'—',
    context:tokens?.contextState==='awaiting_usage'?'更新中':context(tokens?.context),contextWindow:context(tokens?.contextWindow),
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
  if(!summary&&kind!=='commands'&&!reasoning&&!plan&&name!==title&&!/^(?:apply_patch|bash|pwsh|exec_command)$/.test(name))summary=name.split(/\r?\n/,1)[0];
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
export function dshReasoningPreview(raw,running=false) {
  const text=reasoningText(raw);
  return (running?latestCompletedParagraphFirstLine(text):text.split(/\r?\n/,1)[0]).replaceAll('**','').trim();
}
export function dshProcessSummary(activities,{running=false}={}) {
  const counts=new Map(),entries=activityEntries(activities.filter(event=>activityTypes.has(event.type)),{includeDetails:false});
  if(!entries.length)return {kind:'thinking',title:running?'正在处理':'处理过程',summary:''};
  let live;
  for(const entry of entries){
    const model=dshActivityModel(entry,{includeDetails:false,running});
    if(model.state==='running')live=model;
    counts.set(model.kind,(counts.get(model.kind)||0)+1);
  }
  if(live)return {kind:live.kind,title:live.kind==='thinking'?'正在思考':live.title,summary:live.summary};
  const ranked=[...counts].filter(([kind])=>kind!=='thinking').sort((a,b)=>b[1]-a[1]).map(([kind,count])=>({kind,count}));
  if(!ranked.length)return {kind:'thinking',title:running?'正在思考':'思考过程',summary:''};
  if(ranked.length>1)return {kind:ranked[0].kind,title:'处理过程',summary:''};
  const done={read:'已读取文件',readImage:'已查看图片',search:'已搜索',edit:'已编辑文件',write:'已写入文件',commands:'已执行命令',code:'已运行代码',webSearch:'已搜索网页',webFetch:'已读取网页',subagents:'已调用子代理',plan:'已更新计划',tools:'已调用工具',thinking:'思考过程'};
  const t=(key,values={})=>key.startsWith('message.stepProcess.done.')?done[key.split('.').at(-1)]||'已处理':
    key.endsWith('sharedPrefix')?'已':key.endsWith('joinTwo')?values.first+'、'+values.second:key.endsWith('comma')?'、':key.endsWith('more')?values.title+'等':key;
  return {kind:ranked[0]?.kind||'thinking',title:processTitle({counts:ranked},t),summary:''};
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

/* DSH-MODEL-BEGIN */
/*
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


Sources: https://github.com/deepseek-ai/deepseek-harness/tree/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/packages/client
DOM integration: Codex Mobile Control.
*/
const TOOL_VARIANTS = {
  bash: "bash",
  // The PowerShell twin is a shell tool: the bash row family (icon, colors)
  // with its own title from TOOL_TITLE_KEYS, not the generic `others` row.
  pwsh: "bash",
  read: "read",
  // read_image is a single-file read: the same browse icon and the same openable
  // path summary (FILE_PATH_VARIANTS covers `read`), with its own title key below.
  // Left unclassified it falls to `others`, which titles the row generically and
  // derives no filePath — so the path the row advertises as openable never is.
  read_image: "read",
  web_fetch: "read",
  web_search: "search",
  grep: "search",
  glob: "search",
  write: "write",
  edit: "edit",
  apply_patch: "edit",
  run_code: "code",
  cordis_package_inspect: "read",
  cordis_runtime_inspect: "read",
  // The three run-control verbs take one package id and produce a receipt, so
  // the generic row is the decided intent, not an unclassified default: there is
  // no program to show (that is `cordis_define`'s card) and no file to open. The
  // id lands in the summary slot, and the titles below name the act.
  cordis_run: "others",
  cordis_stop: "others",
  cordis_undefine: "others"
};
function classifyTool(toolName) {
  return TOOL_VARIANTS[toolName] ?? "others";
}
function parseArgs(argsRaw) {
  try {
    return JSON.parse(argsRaw);
  } catch {
    return void 0;
  }
}
function firstLine(text) {
  const nl = text.indexOf("\n");
  return nl === -1 ? text : text.slice(0, nl);
}
function pickString(args, keys) {
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "string" && v !== "") return v;
  }
  return void 0;
}
const SUMMARY_KEYS = {
  bash: ["description", "command"],
  read: ["path", "file_path", "url"],
  search: ["query", "pattern", "url"],
  write: ["path", "file_path"],
  edit: ["path", "file_path"],
  code: ["description"],
  others: []
};
function deriveSummary(variant, argsRaw) {
  const parsed = parseArgs(argsRaw);
  if (typeof parsed !== "object" || parsed === null) return firstLine(argsRaw);
  const args = parsed;
  if (variant === "search" && Array.isArray(args.queries)) {
    const queries = args.queries.filter((query) => typeof query === "string" && query !== "");
    if (queries.length > 0) return queries.map(firstLine).join(", ");
  }
  const picked = pickString(args, SUMMARY_KEYS[variant]);
  if (picked !== void 0) return firstLine(picked);
  for (const v of Object.values(args)) {
    if (typeof v === "string" && v !== "") return firstLine(v);
  }
  return firstLine(argsRaw);
}
function formatToolBody(variant, argsRaw) {
  if (argsRaw === "") return null;
  const parsed = parseArgs(argsRaw);
  if (parsed === void 0) return argsRaw;
  if (variant === "code" && typeof parsed === "object" && parsed !== null) {
    const code = parsed.code;
    if (typeof code === "string" && code !== "") return code;
  }
  return JSON.stringify(parsed, null, 2);
}
function reasoningText(text) {
  if (text[0] !== "<") return text;
  const opening = "<signature>";
  if (opening.startsWith(text)) return "";
  if (!text.startsWith(opening)) return text;
  const closing = "</signature>";
  const end = text.indexOf(closing, opening.length);
  if (end === -1) return "";
  let start = end + closing.length;
  while (start < text.length) {
    if (text[start] === "\n") start++;
    else if (text[start] === "\r" && text[start + 1] === "\n") start += 2;
    else break;
  }
  return text.slice(start);
}
function processTitle(summary, t) {
  const labels = summary.counts.slice(0, 3).map(({ kind }) => t(`message.stepProcess.done.${kind}`));
  const first = labels[0];
  if (first === void 0) return t("message.stepProcess.done.thinking");
  const continuation = (label) => label.charAt(0).toLowerCase() + label.slice(1);
  const second = labels[1];
  if (second === void 0) return first;
  if (labels.length === 2) {
    const prefix = t("message.stepProcess.sharedPrefix");
    const shared = prefix !== "" && first.startsWith(prefix) && second.startsWith(prefix);
    return t("message.stepProcess.joinTwo", { first, second: continuation(shared ? second.slice(prefix.length) : second) });
  }
  const title = [first, ...labels.slice(1).map(continuation)].join(t("message.stepProcess.comma"));
  return summary.counts.length > 3 ? t("message.stepProcess.more", { title }) : title;
}
function latestCompletedParagraphFirstLine(text) {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd = nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}
export {
  classifyTool,
  deriveSummary,
  formatToolBody,
  latestCompletedParagraphFirstLine,
  processTitle,
  reasoningText
};

/*
ZCode - https://github.com/zai-org/ZCode
Revision: c5904686ea8341826b3affe5d993d06a134fa779
License: Apache-2.0 (LICENSE)

Copied sources:
packages/shared/src/tool-identity.ts -> tool-identity.ts (unchanged)
packages/ui/src/lib/toolIdentity.ts -> toolIdentity.ts (local import paths)
packages/ui/src/lib/askUserQuestion.ts -> askUserQuestion.ts (unchanged)
packages/ui/src/lib/mapToolStatus.ts -> mapToolStatus.ts (standalone state type)
packages/shared/src/tool-plan-adapter.ts -> tool-plan-adapter.ts (unchanged; type imports removed by build)
packages/ui/src/ToolCallBlocks/renderers/execute.tsx -> execute-command.ts (getExecuteSecondaryText only)
Gateway adaptation: process-model.ts and console-process.js.


                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright 2026 Z.AI Co., Ltd

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

*/
// vendor/zcode/tool-identity.ts
var ZCODE_KNOWN_TOOL_NAMES = [
  "Read",
  "Write",
  "Edit",
  "ApplyPatch",
  "Bash",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "web_search",
  "TodoRead",
  "TodoWrite",
  "GoalRead",
  "ReadSessionContext",
  "AskUserQuestion",
  "SendMessage",
  "RespondToCoordinator",
  "TaskOutput",
  "TaskStop",
  "js",
  "js_reset",
  "js_add_node_module_dir",
  "mcp__node_repl__js",
  "mcp__node_repl__js_reset",
  "mcp__node_repl__js_add_node_module_dir",
  "Agent",
  "Task",
  "Skill",
  "CreateWorkflow",
  // 修订入口：登记进 workflow family 让确认窗
  // 按 family 选中运行确认块；工具行侧则按名先分流（resolveRenderer.ts），family 兜底不会吞掉它。
  "AmendWorkflow",
  // 留白补全（docs/dynamic-workflow/launch.md「The `FillWorkflowHole` tool」）：同 AmendWorkflow 登记进
  // workflow family——确认窗按 family 选运行确认块；工具行侧按名先分流到 CreateWorkflow 渲染器换留白词汇。
  "FillWorkflowHole",
  // wire 名就是 snake_case 的 submit_result（仓库里唯一一个），下划线必须字面在场：
  // 未登记时 UI identity 退回 unknown，动态工作流 actor 的提交会落到 raw fallback renderer。
  "submit_result"
];
var TOOL_FAMILY_BY_NAME = {
  Read: "file-read",
  Write: "file-write",
  Edit: "file-write",
  ApplyPatch: "file-write",
  Bash: "shell",
  Glob: "search",
  Grep: "search",
  WebFetch: "web-fetch",
  WebSearch: "search",
  web_search: "search",
  TodoRead: "todo",
  TodoWrite: "todo",
  GoalRead: "goal",
  ReadSessionContext: "session-context",
  AskUserQuestion: "ask-user-question",
  SendMessage: "message",
  RespondToCoordinator: "message",
  TaskOutput: "task-control",
  // TaskStop 未登记时 UI identity 会退回 unknown，最终落到 raw fallback renderer。
  TaskStop: "task-control",
  js: "node-repl",
  js_reset: "node-repl",
  js_add_node_module_dir: "node-repl",
  // node_repl 由 MCP 暴露，进入 UI 的工具名因此带 MCP 前缀。
  // 若这里只登记旧 built-in 名称，专用 REPL renderer 会退回 unknown fallback。
  mcp__node_repl__js: "node-repl",
  mcp__node_repl__js_reset: "node-repl",
  mcp__node_repl__js_add_node_module_dir: "node-repl",
  Agent: "agent",
  Task: "agent",
  Skill: "skill",
  CreateWorkflow: "workflow",
  AmendWorkflow: "workflow",
  FillWorkflowHole: "workflow",
  submit_result: "workflow"
};
var TOOL_NAME_BY_LOWER = new Map(
  ZCODE_KNOWN_TOOL_NAMES.map((toolName) => [toolName.toLowerCase(), toolName])
);
function normalizeZCodeToolName(value) {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }
  return TOOL_NAME_BY_LOWER.get(normalized.toLowerCase()) ?? null;
}
function getZCodeToolFamilyForName(value) {
  const toolName = normalizeZCodeToolName(value);
  return toolName ? TOOL_FAMILY_BY_NAME[toolName] : null;
}

// vendor/zcode/askUserQuestion.ts
var CUSTOM_INPUT_FLAGS = [
  "requiresInput",
  "customInput",
  "isCustom",
  "freeText",
  "allowFreeText"
];
var CUSTOM_INPUT_LABEL_PATTERN = /(其他|其它|自定义|自行|自己|补充|填写|填入|输入|other|custom|free\s*text|specify|write\s*in)/i;
function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString(record, keys) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return void 0;
}
function readBoolean(record, keys) {
  return keys.some((key) => record[key] === true);
}
function normalizeOption(value, index) {
  if (typeof value === "string") {
    return {
      id: `option-${index}`,
      label: value,
      requiresInput: false
    };
  }
  if (!isPlainRecord(value)) {
    return null;
  }
  const label = readString(value, ["label", "name", "title", "text", "value"]) ?? JSON.stringify(value);
  const id = readString(value, ["id", "optionId", "value", "key"]) ?? label;
  const placeholder = readString(value, [
    "placeholder",
    "customInputPlaceholder",
    "freeTextPlaceholder",
    "inputPlaceholder"
  ]);
  return {
    id,
    label,
    description: readString(value, ["description", "detail", "help", "hint"]),
    placeholder,
    requiresInput: readBoolean(value, CUSTOM_INPUT_FLAGS) || index >= 0 && placeholder !== void 0
  };
}
function isImplicitCustomInputOption(option) {
  if (!option) {
    return false;
  }
  return CUSTOM_INPUT_LABEL_PATTERN.test(option.label);
}
function readQuestions(input) {
  if (!isPlainRecord(input)) {
    return [];
  }
  const questions = input.questions;
  if (Array.isArray(questions)) {
    return questions;
  }
  return typeof input.question === "string" && Array.isArray(input.options) ? [input] : [];
}
function readAnswers(input) {
  if (!isPlainRecord(input)) {
    return void 0;
  }
  const answers = input.answers;
  return isPlainRecord(answers) ? answers : void 0;
}
function normalizeQuestion(value, index) {
  if (!isPlainRecord(value)) {
    return null;
  }
  const question = readString(value, ["question", "prompt", "label", "title", "text"]);
  if (!question) {
    return null;
  }
  const rawOptions = Array.isArray(value.options) ? value.options : [];
  const options = rawOptions.map((option, optionIndex) => normalizeOption(option, optionIndex)).filter((option) => option !== null);
  const questionPlaceholder = readString(value, [
    "customInputPlaceholder",
    "freeTextPlaceholder",
    "inputPlaceholder"
  ]);
  const lastOption = options.at(-1);
  const lastOptionIsCustomInput = lastOption !== void 0 && (lastOption.requiresInput === true || isImplicitCustomInputOption(lastOption));
  const customInput = lastOptionIsCustomInput && lastOption ? {
    ...lastOption,
    placeholder: lastOption.placeholder ?? lastOption.label,
    requiresInput: true
  } : questionPlaceholder ? {
    id: `custom-${index}`,
    label: questionPlaceholder,
    placeholder: questionPlaceholder,
    requiresInput: true
  } : void 0;
  const normalizedOptions = lastOptionIsCustomInput ? options.slice(0, -1) : options;
  const type = value.multiple === true || value.multiSelect === true || value.type === "multiple" || value.type === "multi" ? "multiple" : "single";
  return {
    id: readString(value, ["id", "key", "name"]) ?? `question-${index}`,
    question,
    type,
    options: normalizedOptions,
    customInput
  };
}
function normalizeAskUserQuestionInput(input) {
  return {
    questions: readQuestions(input).map((question, index) => normalizeQuestion(question, index)).filter((question) => question !== null),
    answers: readAnswers(input)
  };
}
function readAskUserQuestionInput(value) {
  if (readQuestions(value.input).length > 0) {
    return value.input;
  }
  if (isPlainRecord(value.raw)) {
    if (readQuestions(value.raw.rawInput).length > 0) {
      return value.raw.rawInput;
    }
    if (readQuestions(value.raw.input).length > 0) {
      return value.raw.input;
    }
  }
  return value.input;
}

// vendor/zcode/tool-plan-adapter.ts
var TODO_TOOL_NAME_PATTERN = /(?:^|[_\s-])(?:todo[_\s-]*(?:read|write)|update[_\s-]*plan)(?:$|[_\s-])/i;
var PLAN_COLLECTION_KEYS = ["todos", "plan", "steps", "items"];
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString2(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
function normalizePlanStatus(value) {
  const status = readString2(value)?.replace(/-/g, "_").toLowerCase();
  if (status === "pending" || status === "in_progress" || status === "completed") {
    return status;
  }
  return null;
}
function parsePlanStep(value, index) {
  if (typeof value === "string") {
    const title2 = value.trim();
    return title2 ? { id: title2, title: title2, status: index === 0 ? "in_progress" : "pending" } : null;
  }
  if (!isRecord(value)) {
    return null;
  }
  const title = readString2(value.content) ?? readString2(value.step) ?? readString2(value.title) ?? readString2(value.text) ?? readString2(value.activeForm);
  const status = normalizePlanStatus(value.status);
  if (!title || !status) {
    return null;
  }
  return {
    id: readString2(value.id) ?? title,
    title,
    status
  };
}
function parseJsonValue(value) {
  try {
    return JSON.parse(value);
  } catch {
    return void 0;
  }
}
function readPlanCollection(input) {
  const value = typeof input === "string" ? parseJsonValue(input) : input;
  if (!isRecord(value)) {
    return null;
  }
  for (const key of PLAN_COLLECTION_KEYS) {
    const collection = value[key];
    if (Array.isArray(collection)) {
      return collection;
    }
  }
  return null;
}
function extractPlanStepsFromValue(value) {
  const collection = readPlanCollection(value);
  if (!collection || collection.length === 0) {
    return null;
  }
  const steps = collection.map((item, index) => parsePlanStep(item, index)).filter((step) => step !== null);
  return steps.length === collection.length ? steps : null;
}
function collectOutputCandidates(output) {
  const candidates = [output];
  const parsedOutput = typeof output === "string" ? parseJsonValue(output) : void 0;
  if (parsedOutput !== void 0) {
    candidates.push(parsedOutput);
  }
  if (isRecord(output)) {
    for (const key of ["content", "output", "result"]) {
      const value = output[key];
      candidates.push(value);
      if (typeof value === "string") {
        const parsedValue = parseJsonValue(value);
        if (parsedValue !== void 0) {
          candidates.push(parsedValue);
        }
      }
    }
  }
  return candidates;
}
function isTodoPlanToolName(value) {
  return typeof value === "string" && TODO_TOOL_NAME_PATTERN.test(value.trim());
}
function extractPlanStepsFromToolInput(params) {
  const fingerprint = [params.title, params.kind].filter(Boolean).join(" ");
  if (!isTodoPlanToolName(fingerprint)) {
    return null;
  }
  return extractPlanStepsFromValue(params.input);
}
function extractPlanStepsFromToolOutput(params) {
  const fingerprint = [params.title, params.kind].filter(Boolean).join(" ");
  if (!isTodoPlanToolName(fingerprint)) {
    return null;
  }
  for (const candidate of collectOutputCandidates(params.output)) {
    const steps = extractPlanStepsFromValue(candidate);
    if (steps) {
      return steps;
    }
  }
  return null;
}

// vendor/zcode/toolIdentity.ts
var UNKNOWN_TOOL_IDENTITY = {
  toolName: null,
  family: "unknown",
  source: "unknown",
  isLegacy: false
};
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString3(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
function readNestedString(value, path) {
  let current = value;
  for (const key of path) {
    if (!isRecord2(current)) {
      return void 0;
    }
    current = current[key];
  }
  return readString3(current);
}
function normalizeLegacyToken(value) {
  return value?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "";
}
function identityFromKnownToolName(value, source) {
  if (["fetch", "web_fetch"].includes(normalizeLegacyToken(value))) {
    return identityFromLegacyFamily(value?.trim() ?? "WebFetch", "web-fetch", source);
  }
  const toolName = normalizeZCodeToolName(value);
  if (!toolName) {
    return null;
  }
  const family = getZCodeToolFamilyForName(toolName);
  if (!family) {
    return null;
  }
  return {
    toolName,
    family,
    source,
    isLegacy: false
  };
}
function identityFromLegacyFamily(toolName, family, source) {
  return {
    toolName,
    family,
    source,
    isLegacy: true
  };
}
function readRawToolNameCandidates(raw) {
  return {
    direct: readNestedString(raw, ["toolName"]) ?? readNestedString(raw, ["tool_name"]) ?? readNestedString(raw, ["name"]),
    zcode: readNestedString(raw, ["_meta", "zcode", "toolName"]),
    claudeCode: readNestedString(raw, ["_meta", "claudeCode", "toolName"]),
    rawKind: readNestedString(raw, ["kind"]),
    rawTitle: readNestedString(raw, ["title"])
  };
}
function isLegacyAgentTool(toolCall, rawNames) {
  const kind = normalizeLegacyToken(toolCall.kind);
  const title = normalizeLegacyToken(toolCall.title);
  const rawDirect = normalizeLegacyToken(rawNames.direct);
  const rawZCode = normalizeLegacyToken(rawNames.zcode);
  const rawClaude = normalizeLegacyToken(rawNames.claudeCode);
  return rawClaude === "agent" || rawClaude === "task" || rawZCode === "agent" || rawZCode === "spawn_agent" || rawDirect === "agent" || rawDirect === "spawn_agent" || kind === "agent" || kind === "spawn_agent" || kind === "think" && (title === "agent" || title === "task") || kind === "think" && isRecord2(toolCall.input) && typeof toolCall.input.subagent_type === "string";
}
function isLegacySkillTool(toolCall, rawNames) {
  const kind = normalizeLegacyToken(toolCall.kind);
  const title = normalizeLegacyToken(toolCall.title);
  const rawClaude = normalizeLegacyToken(rawNames.claudeCode);
  return rawClaude === "skill" || title === "skill" || kind === "skill" || kind === "other" && isRecord2(toolCall.input) && typeof toolCall.input.skill === "string";
}
function hasAskUserQuestionPayload(toolCall) {
  return normalizeAskUserQuestionInput(readAskUserQuestionInput(toolCall)).questions.length > 0;
}
function isLegacyGoalToolToken(value) {
  return value === "goalcreate" || value === "goalupdate";
}
function resolveLegacyKindFamily(kind) {
  if (/^(?:read|view|open|cat|head|tail|read_file)(?:_|$)/i.test(kind)) {
    return "file-read";
  }
  if (/(?:^|_)(?:edit|patch|replace|multi_edit|multiedit|write|create|save|apply_patch)(?:_|$)/i.test(
    kind
  )) {
    return "file-write";
  }
  if (/^(?:execute|run|exec|bash|shell|command|terminal)(?:_|$)/i.test(kind)) {
    return "shell";
  }
  if (/^(?:fetch|web_fetch|webfetch)$/i.test(kind)) {
    return "web-fetch";
  }
  if (/^(?:search|grep|find|fetch|web_search|web_fetch|webfetch|query|lookup|glob|list|ls|dir|tree)(?:_|$)/i.test(
    kind
  )) {
    return "search";
  }
  if (/^(?:explore|inspect)(?:_|$)/i.test(kind)) {
    return "explore";
  }
  return null;
}
function isPlanModeExitToken(value) {
  return value === "switch_mode" || value === "switchmode" || value === "exited_plan_mode" || value === "exitedplanmode" || value === "exit_plan_mode" || value === "exitplanmode";
}
function resolveToolCallIdentity(toolCall) {
  const rawNames = readRawToolNameCandidates(toolCall.raw);
  const normalizedKind = normalizeLegacyToken(toolCall.kind);
  const normalizedTitle = normalizeLegacyToken(toolCall.title);
  if (normalizedKind === "explore") {
    return identityFromLegacyFamily("Explore", "explore", "legacy-kind");
  }
  for (const candidate of [
    { value: toolCall.toolName, source: "toolName" },
    { value: toolCall.kind, source: "kind" },
    { value: rawNames.direct, source: "raw" },
    { value: rawNames.zcode, source: "raw-zcode-meta" }
  ]) {
    const identity = identityFromKnownToolName(candidate.value, candidate.source);
    if (identity) {
      return identity;
    }
  }
  if (isLegacyAgentTool(toolCall, rawNames)) {
    return identityFromLegacyFamily(
      rawNames.direct ?? rawNames.zcode ?? rawNames.claudeCode ?? "Agent",
      "agent",
      "legacy-payload"
    );
  }
  const titleIdentity = identityFromKnownToolName(toolCall.title, "title");
  if (titleIdentity) {
    return titleIdentity;
  }
  if ([
    toolCall.toolName,
    toolCall.kind,
    toolCall.title,
    rawNames.direct,
    rawNames.rawKind,
    rawNames.rawTitle
  ].filter((value) => typeof value === "string").some(isTodoPlanToolName)) {
    return identityFromLegacyFamily("TodoWrite", "todo", "legacy-title");
  }
  if (
    // GoalCreate/GoalUpdate 已不再是现役模型工具，但历史 session 仍可能有这些
    // tool call；这里作为 legacy goal 渲染，避免重新把它们放回 shared known tool list。
    [
      toolCall.toolName,
      toolCall.kind,
      toolCall.title,
      rawNames.direct,
      rawNames.rawKind,
      rawNames.rawTitle
    ].filter((value) => typeof value === "string").map(normalizeLegacyToken).some(isLegacyGoalToolToken)
  ) {
    return identityFromLegacyFamily(
      toolCall.toolName?.trim() ?? toolCall.kind?.trim() ?? "GoalUpdate",
      "goal",
      "legacy-title"
    );
  }
  if (normalizedTitle === "enterplanmode" || normalizeLegacyToken(rawNames.claudeCode) === "enterplanmode") {
    return identityFromLegacyFamily("EnterPlanMode", "plan-guidance", "legacy-title");
  }
  if (
    // 当前 ZCode Agent 传给 app 的 plan mode 退出工具是 ExitPlanMode，
    // normalize 后没有下划线；旧兼容只认 switch_mode / Exited Plan Mode，导致计划卡片走 fallback。
    [
      toolCall.toolName,
      toolCall.kind,
      toolCall.title,
      rawNames.direct,
      rawNames.zcode,
      rawNames.claudeCode,
      rawNames.rawKind,
      rawNames.rawTitle
    ].filter((value) => typeof value === "string").map(normalizeLegacyToken).some(isPlanModeExitToken)
  ) {
    return identityFromLegacyFamily("switch_mode", "switch-mode", "legacy-kind");
  }
  if (isLegacySkillTool(toolCall, rawNames)) {
    return identityFromLegacyFamily("Skill", "skill", "legacy-payload");
  }
  if (normalizedKind === "ask_question" || normalizedTitle === "askuserquestion" || normalizeLegacyToken(rawNames.claudeCode) === "askuserquestion" || hasAskUserQuestionPayload(toolCall)) {
    return identityFromLegacyFamily("AskUserQuestion", "ask-user-question", "legacy-payload");
  }
  const legacyKindFamily = resolveLegacyKindFamily(normalizedKind);
  if (legacyKindFamily) {
    return identityFromLegacyFamily(toolCall.kind?.trim() ?? null, legacyKindFamily, "legacy-kind");
  }
  const titlePrefixFamily = resolveLegacyKindFamily(
    normalizeLegacyToken(toolCall.title).split("_")[0] ?? ""
  );
  if (titlePrefixFamily === "file-read") {
    return identityFromLegacyFamily(toolCall.title?.trim() ?? null, "file-read", "legacy-title");
  }
  const claudeIdentity = identityFromKnownToolName(rawNames.claudeCode, "raw-claude-meta");
  if (claudeIdentity) {
    return {
      ...claudeIdentity,
      isLegacy: true
    };
  }
  return UNKNOWN_TOOL_IDENTITY;
}

// vendor/zcode/mapToolStatus.ts
var statusMap = {
  pending: "input-streaming",
  in_progress: "input-available",
  completed: "output-available",
  failed: "output-error",
  stopped: "output-error",
  denied: "output-denied"
  // todo ZCode schema 定义里没这个字段
};
function mapToolStatus(status) {
  return statusMap[status] ?? "input-streaming";
}

// vendor/zcode/execute-command.ts
function getExecuteSecondaryText(input) {
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : void 0;
  }
  if (Array.isArray(input) && input.every((item) => typeof item === "string")) {
    const parts = input.map((item) => item.trim()).filter(Boolean);
    if (parts.length === 0) {
      return void 0;
    }
    const shellCommandIndex = parts.findIndex((part) => part === "-lc");
    if (shellCommandIndex >= 0 && parts[shellCommandIndex + 1]) {
      return parts[shellCommandIndex + 1];
    }
    return parts.join(" ");
  }
  if (typeof input !== "object" || input === null) {
    return void 0;
  }
  const record = input;
  const parsedCommand = record.parsed_cmd;
  if (Array.isArray(parsedCommand)) {
    for (const item of parsedCommand) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
        continue;
      }
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const parsedRecord = item;
      if (typeof parsedRecord.cmd === "string" && parsedRecord.cmd.trim().length > 0) {
        return parsedRecord.cmd.trim();
      }
    }
  }
  for (const key of ["command", "cmd", "script", "parsed_cmd"]) {
    const candidate = record[key];
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return void 0;
}

// vendor/zcode/process-model.ts
var aliases = {
  exec_command: "Bash",
  execute: "Bash",
  shell: "Bash",
  shell_command: "Bash",
  pwsh: "Bash",
  powershell: "Bash",
  bash: "Bash",
  sh: "Bash",
  cmd: "Bash",
  zsh: "Bash",
  fish: "Bash",
  run_command: "Bash",
  run_terminal_cmd: "Bash",
  read_file: "Read",
  read_text_file: "Read",
  view_file: "Read",
  read_image: "Read",
  view_image: "Read",
  imageview: "Read",
  write_file: "Write",
  write_to_file: "Write",
  create_file: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  apply_patch: "ApplyPatch",
  patch: "ApplyPatch",
  grep_search: "Grep",
  search_files: "Grep",
  file_search: "Glob",
  find_by_name: "Glob",
  list_dir: "Glob",
  list_directory: "Glob",
  ls: "Glob",
  web_fetch: "WebFetch",
  fetch: "WebFetch",
  read_url_content: "WebFetch",
  web_search: "WebSearch",
  search_web: "WebSearch",
  todo_write: "TodoWrite",
  todowrite: "TodoWrite",
  update_plan: "TodoWrite",
  write_todos: "TodoWrite",
  spawn_agent: "Agent",
  invoke_subagent: "Agent",
  subagent: "Agent",
  cross_harness_start: "Agent",
  cross_harness_followup: "Agent",
  wait_agent: "TaskOutput",
  cross_harness_wait: "TaskOutput",
  cross_harness_status: "TaskOutput",
  send_message: "SendMessage",
  cross_harness_stop: "TaskStop",
  ask_question: "AskUserQuestion",
  request_user_input: "AskUserQuestion",
  create_workflow: "CreateWorkflow",
  "\u8FD0\u884C\u547D\u4EE4": "Bash",
  "\u6267\u884C\u547D\u4EE4": "Bash",
  "\u8BFB\u53D6\u6587\u4EF6": "Read",
  "\u7F16\u8F91\u6587\u4EF6": "Edit",
  "\u67E5\u770B\u56FE\u7247": "Read",
  "\u641C\u7D22": "Grep"
};
function processToolIdentity(source) {
  const name = source.toolName || source.title || "";
  const leaf = name.replace(/\.exe$/i, "").replace(/^.*(?:__|\.)/, "").toLowerCase();
  return resolveToolCallIdentity({ toolName: aliases[leaf] || name, kind: source.toolKind, title: source.title });
}
function processToolState(status, { started = false, ended = false, running = false } = {}) {
  if (["cancelled", "canceled", "interrupted", "aborted", "stopped"].includes(status)) return "stopped";
  const canonical = { ok: "completed", success: "completed", error: "failed", running: "in_progress", queued: "pending", preparing: "pending" };
  if (!status) return ended ? "ok" : started && running ? "running" : "unknown";
  const mapped = mapToolStatus(canonical[status] || status);
  if (mapped === "output-error" || mapped === "output-denied") return "error";
  if (mapped === "output-available") return "ok";
  if (mapped === "input-available") return running ? "running" : "unknown";
  return ["pending", "queued", "preparing"].includes(status) ? "preparing" : "unknown";
}
export {
  extractPlanStepsFromToolInput,
  extractPlanStepsFromToolOutput,
  getExecuteSecondaryText,
  processToolIdentity,
  processToolState
};

/* DSH-MODEL-END */
