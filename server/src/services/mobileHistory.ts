import {matchesFilePrompt,matchesUploadedFilePath,isUploadedFilePath,uploadedFileFromPath,type FileAttachment} from './fileUploads.js';
import {matchesUploadedImagePath,isUploadedImagePath,uploadedImageFromPath,type ImageAttachment} from './imageUploads.js';
import type {GatewayEvent} from '../types.js';
import {foldCompactionSummaries} from './contextCompaction.js';

type UserMessage=Extract<GatewayEvent,{type:'user.message'}>;

// Sorting and receipt matching revisit timestamps; keep this cache within one merge.
function eventTimes(){
  const values=new Map<string,number>();
  return (event:GatewayEvent)=>{
    const text=event.createdAt||'';
    let value=values.get(text);
    if(value===undefined){value=Date.parse(text);values.set(text,value);}
    return value;
  };
}

function messagesByText<T>(rows:readonly T[],message:(row:T)=>{threadId:string;text:string}){
  const threads=new Map<string,Map<string,T[]>>();
  for(const row of rows){
    const {threadId,text}=message(row);
    let texts=threads.get(threadId);if(!texts){texts=new Map();threads.set(threadId,texts);}
    let matches=texts.get(text);if(!matches){matches=[];texts.set(text,matches);}
    matches.push(row);
  }
  return threads;
}

function receiptCandidates<T extends {event:UserMessage;index:number}>(rows:readonly T[]){
  const texts=messagesByText(rows.filter(row=>!row.event.files?.length),row=>({threadId:row.event.threadId,text:row.event.images?.length?row.event.text.replace(/\r\n/g,'\n').trim():row.event.text}));
  const filesByThread=new Map<string,T[]>();
  for(const row of rows)if(row.event.files?.length){
    let files=filesByThread.get(row.event.threadId);if(!files){files=[];filesByThread.set(row.event.threadId,files);}
    files.push(row);
  }
  return (event:UserMessage)=>{
    const byThread=texts.get(event.threadId);
    const exact=byThread?.get(event.text)||[];
    const stripped=stripPromptAttachments(event.text);
    const byStripped=stripped&&stripped!==event.text?(byThread?.get(stripped)||[]):[];
    const text=!byStripped.length?exact:!exact.length?byStripped:[...exact,...byStripped].sort((a,b)=>a.index-b.index);
    const files=filesByThread.get(event.threadId)||[];
    // File envelopes can alter text. Keep them eligible and restore source
    // order before the existing distance selection, including equal/unknown dates.
    return !files.length?text:!text.length?files:[...text,...files].sort((a,b)=>a.index-b.index);
  };
}

export async function recoverMobileUploadImages(events:GatewayEvent[]):Promise<GatewayEvent[]>{
  const recovered=new Map<string,Promise<ImageAttachment|undefined>>();
  return Promise.all(events.map(async event=>{
    if(event.type!=='user.message'||!event.attachments?.some(file=>isUploadedImagePath(file.path)))return event;
    const images=[...(event.images||[])],attachments=[];
    for(const attachment of event.attachments){
      if(images.some(image=>matchesUploadedImagePath(image,attachment.path)))continue;
      if(!recovered.has(attachment.path))recovered.set(attachment.path,uploadedImageFromPath(attachment.path,attachment.name));
      const image=await recovered.get(attachment.path);
      if(image)images.push(image);else attachments.push(attachment);
    }
    return {...event,images:images.length?images:undefined,attachments:attachments.length?attachments:undefined};
  }));
}

// Upload metadata outlives the live-event window. Historical messages may keep
// only the exact upload path, which is not a project-file permission request.
export async function recoverMobileUploadFiles(events:GatewayEvent[]):Promise<GatewayEvent[]>{
  const recovered=new Map<string,Promise<FileAttachment|undefined>>();
  return Promise.all(events.map(async event=>{
    if(event.type!=='user.message'||!event.attachments?.some(file=>isUploadedFilePath(file.path)))return event;
    const files=[...(event.files||[])],attachments=[];
    for(const attachment of event.attachments){
      if(!recovered.has(attachment.path))recovered.set(attachment.path,uploadedFileFromPath(attachment.path));
      const file=await recovered.get(attachment.path);
      if(file){if(!files.some(existing=>existing.id===file.id))files.push(file);}
      else attachments.push(attachment);
    }
    return {...event,files:files.length?files:undefined,attachments:attachments.length?attachments:undefined};
  }));
}

export function latestMobileThreadLifecycle(historicalEvents:GatewayEvent[],storedEvents:GatewayEvent[]){
  let latest:Extract<GatewayEvent,{type:'turn.started'|'turn.completed'}>|undefined;
  let latestAt=0;
  for(const events of [historicalEvents,storedEvents])for(const event of events){
    if(event.type!=='turn.started'&&event.type!=='turn.completed')continue;
    const at=Date.parse(event.createdAt||'')||0;
    if(!latest||at>=latestAt){latest=event;latestAt=at;}
  }
  return latest;
}

function stripPromptAttachments(text:string){
  return text.replace(/\r\n/g,'\n')
    .replace(/\n\n用户附加图片（已保存为本机文件，需要时用 read_file 打开查看）：\n(?:- .*(?:\n|$))*/g,'')
    .replace(/\n\n用户附加文件（可在本机按路径读取；若为视频，请按任务需要提取画面或元数据）：\n(?:- .*(?:\n|$))*/g,'')
    .trim();
}

function matchesSubmittedPrompt(historical:string,candidate:UserMessage){
  if(candidate.text===historical||matchesFilePrompt(historical,candidate.text,candidate.files))return true;
  if(candidate.images?.length){
    const normalizedHistorical=historical.replace(/\r\n/g,'\n');
    if(normalizedHistorical.includes('\n\n用户附加图片（')&&stripPromptAttachments(normalizedHistorical)===candidate.text.replace(/\r\n/g,'\n').trim()){
      return candidate.images.every(image=>normalizedHistorical.includes(image.id));
    }
  }
  return false;
}

// Desktop rollout messages contain text but not gateway upload IDs. Attach the
// saved IDs before paging so thumbnail requests keep working after refresh.
export function mergeMobileThreadEvents(historicalEvents:GatewayEvent[],storedEvents:GatewayEvent[],preserveNativeOrder=false):GatewayEvent[]{
  if(!historicalEvents.length)return foldCompactionSummaries(storedEvents);
  const time=eventTimes();
  const attached=new Set<GatewayEvent>();
  const turns=new Map<GatewayEvent,string>();
  let currentTurn='',currentTurnAt=0;
  for(const event of historicalEvents){
    if(event.type==='turn.started'){currentTurn=event.turnId||'';currentTurnAt=time(event)||0;}
    if(event.type==='user.message'){
      const inferred=!currentTurnAt||(time(event)||0)>=currentTurnAt?currentTurn:undefined;
      if(event.turnId||inferred)turns.set(event,event.turnId||inferred!);
    }
    if(event.type==='turn.completed')currentTurn='';
  }
  const historyMessages=historicalEvents.filter((event):event is UserMessage=>event.type==='user.message');
  const realItem=(event:UserMessage)=>event.itemId?.startsWith('history:')?undefined:event.itemId;
  const storedMessages=storedEvents.filter((event):event is UserMessage=>event.type==='user.message'
    &&Boolean(event.requestId||event.turnId||realItem(event)||event.images?.length||event.files?.length));
  const historicalTexts=messagesByText(historyMessages,event=>event);
  const storedRows=storedMessages.map((event,index)=>({event,index}));
  const candidates=receiptCandidates(storedRows);
  const nearestHistory=new Map<UserMessage,UserMessage|undefined>();
  const matches=(event:UserMessage,candidate:UserMessage)=>{
    if(candidate.threadId!==event.threadId)return false;
    if(event.requestId&&candidate.requestId&&event.requestId!==candidate.requestId)return false;
    if(realItem(event)&&realItem(candidate)&&realItem(event)!==realItem(candidate))return false;
    if(turns.get(event)&&candidate.turnId&&turns.get(event)!==candidate.turnId)return false;
    const sameText=candidate.files?.length&&event.attachments?.some(attachment=>isUploadedFilePath(attachment.path))
      ?stripPromptAttachments(event.text)===candidate.text.replace(/\r\n/g,'\n').trim()&&candidate.files.every(file=>event.attachments!.some(attachment=>matchesUploadedFilePath(file,attachment.path)))
      :matchesSubmittedPrompt(event.text,candidate);
    if(!sameText)return false;
    // Desktop inbox messages can reach the rollout minutes after acceptance.
    // Exact upload paths identify that submission without a clock heuristic.
    if(candidate.images?.length&&candidate.images.every(image=>event.attachments?.some(file=>matchesUploadedImagePath(image,file.path))))return true;
    if(candidate.files?.length&&candidate.files.every(file=>event.attachments?.some(attachment=>matchesUploadedFilePath(file,attachment.path))))return true;
    if(event.requestId&&event.requestId===candidate.requestId||realItem(event)&&realItem(event)===realItem(candidate)||turns.get(event)&&turns.get(event)===candidate.turnId)return true;
    // A Claude Desktop inbox message can wait behind a long desktop turn before
    // its native user row reaches the transcript; the receipt still describes
    // that row, so match it on text without the two-minute guard.
    if(event.eventId?.startsWith('claude-desktop:'))return true;
    const when=time(event);
    return Number.isFinite(when)&&Math.abs(time(candidate)-when)<120000;
  };
  const distance=(event:UserMessage,candidate:UserMessage)=>Math.abs(time(candidate)-time(event));
  const merged=historicalEvents.map(event=>{
    if(event.type!=='user.message')return event;
    const saved=candidates(event).filter(({event:candidate})=>!attached.has(candidate)&&matches(event,candidate))
      .sort(({event:a},{event:b})=>distance(event,a)-distance(event,b))
      .find(({event:candidate})=>{
        if(candidate.images?.length||candidate.files?.length||event.requestId===candidate.requestId&&event.requestId||realItem(event)===realItem(candidate)&&realItem(event)||turns.get(event)===candidate.turnId&&candidate.turnId)return true;
        // Older text-only receipts lack Codex item IDs. Pair only the unique
        // nearest transcript entry; two real identical messages remain distinct.
        if(!nearestHistory.has(candidate)){
          const closest=(historicalTexts.get(candidate.threadId)?.get(candidate.text)||[]).filter(history=>matches(history,candidate)).sort((a,b)=>distance(a,candidate)-distance(b,candidate));
          nearestHistory.set(candidate,closest.length===1||closest.length>1&&distance(closest[0],candidate)<distance(closest[1],candidate)?closest[0]:undefined);
        }
        return nearestHistory.get(candidate)===event;
      })?.event;
    if(saved?.type==='user.message'){
      attached.add(saved);
      const synthetic=event.attachments?.filter(file=>/^history-embedded-image:\d+\.(?:png|jpeg|webp|gif)$/.test(file.path))??[];
      const imageAttachments=synthetic.length&&synthetic.length<=(saved.images?.length??0)
        ?event.attachments?.filter(file=>!synthetic.includes(file))
        :event.attachments;
      const agyDesktop=event.eventId?.startsWith('agy-dt-');
      // Native DSH attachments point at the same pictures through the
      // history-image bridge; once the receipt supplies gateway uploads,
      // showing both would duplicate every image.
      const deepseekNative=event.eventId?.startsWith('deepseek-history:')?(imageAttachments??[]).filter(file=>file.url?.startsWith('/api/threads/')):[];
      const visibleAttachments=deepseekNative.length&&deepseekNative.length<=(saved.images?.length??0)
        ?imageAttachments?.filter(file=>!deepseekNative.includes(file))
        :imageAttachments;
      const attachments=visibleAttachments?.filter(attachment=>{
        if(saved.files?.some(file=>matchesUploadedFilePath(file,attachment.path)))return false;
        const basename=attachment.path.split(/[\\/]/).at(-1)?.toLowerCase();
        return !saved.images?.some(image=>matchesUploadedImagePath(image,attachment.path)
          ||(agyDesktop&&basename===image.id.toLowerCase()));
      });
      return {...event,requestId:saved.requestId||event.requestId,turnId:turns.get(event)||saved.turnId,text:saved.text,images:saved.images,files:saved.files,...(saved.steer||event.steer?{steer:true as const}:{}),attachments:attachments?.length?attachments:undefined};
    }
    return event;
  });
  const cutoffs=new Map<string,number>();
  const completeItems=new Set(merged.filter(event=>event.type==='message.delta'&&event.textComplete&&event.itemId).map(event=>(event as Extract<GatewayEvent,{type:'message.delta'}>).itemId));
  for(const event of merged)cutoffs.set(event.type,Math.max(cutoffs.get(event.type)||0,time(event)||0));
  const submitted=new Set(merged.filter((event):event is UserMessage=>event.type==='user.message'&&Boolean(event.requestId)).map(event=>event.requestId));
  const recent=storedEvents.filter(event=>{
    if(event.type==='message.delta'&&event.itemId&&completeItems.has(event.itemId))return false;
    if(event.type==='user.message'&&(attached.has(event)||event.requestId&&submitted.has(event.requestId)))return false;
    if(event.type==='user.message'&&(event.images?.length||event.files?.length))return true;
    if(['user.message','message.delta','reasoning.summary'].includes(event.type))
      return Boolean(event.createdAt)&&time(event)>(cutoffs.get(event.type)||0);
    return true;
  });
  if(!preserveNativeOrder)return foldCompactionSummaries([...merged,...recent].sort((a,b)=>(time(a)||0)-(time(b)||0)));
  // Preserve native step/turn ordering (e.g. AGY Desktop SQLite steps or ZCode
  // turns) even when steered/concurrent turns overlap in wall-clock timestamps.
  const sortedRecent=[...recent].sort((a,b)=>(time(a)||0)-(time(b)||0));
  const result:GatewayEvent[]=[];
  const maxBefore:number[]=new Array(merged.length);
  let highWater=0;
  for(let i=0;i<merged.length;i++){
    const t=time(merged[i]);
    if(Number.isFinite(t)&&t>highWater)highWater=t;
    maxBefore[i]=highWater;
  }
  let recentIndex=0;
  for(let i=0;i<merged.length;i++){
    while(recentIndex<sortedRecent.length&&(time(sortedRecent[recentIndex])||0)<maxBefore[i]){
      result.push(sortedRecent[recentIndex++]);
    }
    result.push(merged[i]);
  }
  while(recentIndex<sortedRecent.length)result.push(sortedRecent[recentIndex++]);
  return foldCompactionSummaries(result);
}

export function mergeDeepSeekThreadEvents(nativeEvents:GatewayEvent[],storedEvents:GatewayEvent[],owned=false,replaceActivities=false):GatewayEvent[]{
  const time=eventTimes();
  let currentTurn:string|undefined;
  storedEvents=storedEvents.map(event=>{
    if(event.type==='turn.started')currentTurn=event.turnId;
    if(event.type!=='turn.completed')return event;
    const normalized={...event,turnId:event.turnId||currentTurn};currentTurn=undefined;return normalized;
  });
  const receipts:{event:UserMessage;turnId:string;index:number}[]=[];
  let followingTurn:string|undefined;
  // A receipt without a turn ID belongs to the next start before another user message.
  for(let index=storedEvents.length-1;index>=0;index--){
    const event=storedEvents[index];
    if(event.type==='turn.started')followingTurn=event.turnId;
    if(event.type!=='user.message')continue;
    const turnId=event.turnId||followingTurn;
    if(turnId)receipts.push({event,turnId,index});
    followingTurn=undefined;
  }
  receipts.reverse();
  const candidates=receiptCandidates(receipts);
  const nativeTextCounts=new Map<string,number>();
  if(replaceActivities)for(const event of nativeEvents)if(event.type==='user.message'){
    const key=JSON.stringify([event.threadId,event.text]);nativeTextCounts.set(key,(nativeTextCounts.get(key)||0)+1);
  }
  const mapped=new Map<string,string>(),used=new Set<GatewayEvent>();
  const receiptByRequestId=new Map<string,typeof receipts[number]>();
  for(const receipt of receipts)if(receipt.event.requestId)receiptByRequestId.set(receipt.event.requestId,receipt);
  for(const event of nativeEvents){
    if(event.type!=='user.message'||!event.turnId)continue;
    const byReq=event.requestId?receiptByRequestId.get(event.requestId):undefined;
    if(byReq&&!used.has(byReq.event)){mapped.set(event.turnId,byReq.turnId);used.add(byReq.event);continue;}
    let match:typeof receipts[number]|undefined,distance=Infinity;
    const at=time(event);
    const matching=candidates(event);
    for(const receipt of matching){
      if(used.has(receipt.event))continue;
      const gap=Math.abs(at-time(receipt.event));
      // Native snapshots can stamp the row-update time hours after delivery.
      // A unique exact receipt still identifies the turn; repeated prompts must
      // keep the time bound so two real "continue" messages remain distinct.
      const uniqueText=replaceActivities&&matching.length===1&&matchesSubmittedPrompt(event.text,receipt.event)&&nativeTextCounts.get(JSON.stringify([event.threadId,event.text]))===1;
      if((gap<120000||uniqueText)&&gap<distance&&matchesSubmittedPrompt(event.text,receipt.event)){match=receipt;distance=gap;}
    }
    if(match){mapped.set(event.turnId,match.turnId);used.add(match.event);}
  }
  const storedClosed=new Set(storedEvents.filter(event=>event.type==='turn.completed').map(event=>event.turnId));
  // A native attempt may already have failed while the executor is waiting to retry.
  // Its terminal snapshot must not replace the still-active gateway turn.
  const closed=new Set(nativeEvents.filter(event=>event.type==='turn.completed'&&(!owned||storedClosed.has(mapped.get(event.turnId||'')||event.turnId))).map(event=>(event as Extract<GatewayEvent,{type:'turn.completed'}>).turnId));
  const replaced=new Set([...(replaceActivities&&!owned?mapped.keys():closed)].flatMap(id=>id&&mapped.has(id)?[mapped.get(id)!]:[]));
  const history=nativeEvents.filter(event=>!owned||!('turnId' in event)||!event.turnId||closed.has(event.turnId)||!mapped.has(event.turnId))
    .map(event=>'turnId' in event&&event.turnId&&mapped.has(event.turnId)?{...event,turnId:mapped.get(event.turnId)}:event);
  // A completed native message replaces its gateway stream. Keep the saved
  // user receipt so ordinary attachment and request-ID recovery still applies.
  const saved=storedEvents.filter(event=>{
    const types=replaceActivities?['message.delta','reasoning.summary','turn.started','turn.completed','tool.started','tool.output','tool.completed','file.changed']:['message.delta','turn.started','turn.completed'];
    if(!types.includes(event.type))return true;
    const turnId='turnId' in event?event.turnId:undefined;
    if(turnId&&replaced.has(turnId))return false;
    return !replaceActivities||!('itemId' in event)||!event.itemId||![...replaced].some(turn=>event.itemId!.startsWith(turn+':'));
  });
  return mergeMobileThreadEvents(history,saved,replaceActivities);
}

export function mergeZcodeThreadEvents(nativeEvents:GatewayEvent[],storedEvents:GatewayEvent[],owned=false):GatewayEvent[]{
  // Keep native user records until turn mapping has consumed their identity;
  // dropping them first leaves tool streams and retry terminals unmatched.
  // The repeats live in the stored event log, not in the native snapshot, so the
  // collapse has to run over the merged result rather than the native side alone.
  const merged=collapseRepeatedQuestions(mergeDeepSeekThreadEvents(nativeEvents,storedEvents,owned,true));
  // If a turn already carries its native zcode-history completion marker, drop
  // any leftover non-history message/reasoning deltas in that turn (e.g. from
  // unmatched receipts or discarded retries) so earlier live fragments never
  // stack alongside the settled native reply.
  const zcodeClosed=new Set<string>();
  const zcodeTurnsWithHistory=new Set<string>();
  for(const event of merged){
    if(!event.eventId?.startsWith('zcode-history:'))continue;
    const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:'';
    if(!turnId)continue;
    if(event.type==='turn.completed')zcodeClosed.add(turnId);
    if(event.type==='message.delta'||event.type==='reasoning.summary')zcodeTurnsWithHistory.add(turnId);
  }
  if(!zcodeClosed.size)return merged;
  return merged.filter(event=>{
    if(event.eventId?.startsWith('zcode-history:'))return true;
    if(event.type!=='message.delta'&&event.type!=='reasoning.summary')return true;
    const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:'';
    return !(turnId&&zcodeClosed.has(turnId)&&zcodeTurnsWithHistory.has(turnId));
  });
}

/**
 * ZCode re-asks the same clarifying question on every retry, minting a fresh
 * approval id each time. Those repeats were already written into history before
 * the gateway learned to fold them, so they still render as a wall of identical
 * cards the user cannot get rid of by answering. Keep the last card of each
 * distinct question text in a thread — it carries the id the approval table
 * knows about — and drop the dead duplicates.
 */
function collapseRepeatedQuestions(events:GatewayEvent[]):GatewayEvent[]{
  const questionText=(event:GatewayEvent)=>{
    if(event.type!=='approval.requested'||event.approvalType!=='question')return undefined;
    try{
      const questions=(JSON.parse(event.detail||'{}') as {questions?:{question?:string}[]}).questions||[];
      const text=questions.map(question=>question.question||'').join('\u0000').trim();
      return text||undefined;
    }catch{return undefined;}
  };
  const threadOf=(event:GatewayEvent)=>'threadId' in event?String(event.threadId||''):'';
  const lastIndex=new Map<string,number>();
  events.forEach((event,index)=>{const text=questionText(event);if(text)lastIndex.set(threadOf(event)+'\u0000'+text,index);});
  return events.filter((event,index)=>{
    const text=questionText(event);
    if(!text)return true;
    return lastIndex.get(threadOf(event)+'\u0000'+text)===index;
  });
}
