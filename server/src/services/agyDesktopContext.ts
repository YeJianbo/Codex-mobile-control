import {randomUUID} from 'node:crypto';

// AGY Desktop's Context Window panel is fed by `AgentStateUpdate.contextWindowUsage`
// on the language server's agent-state stream. The dedicated generator-metadata
// RPC only carries per-request usage, so capacity and the prompt/tool/conversation
// split are read here. A bounded initial snapshot (zero page bounds) keeps the
// first frame at tens of KB instead of replaying the whole trajectory.
export type AgyContextHost={address:string;csrfToken:string};
export type AgyDesktopContextBreakdown={instructionsAndTools?:number;conversation?:number;free?:number};
export type AgyDesktopContextReport={
  context:number;contextWindow:number|null;contextBreakdown?:AgyDesktopContextBreakdown;
};
const method='StreamAgentStateUpdates';
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The bounded snapshot is ~20-140KB in practice. The caps stop a host that
// ignores page bounds from streaming a whole trajectory into one usage read.
const MAX_FRAME_BYTES=16*1024*1024;
const MAX_TOTAL_BYTES=16*1024*1024;
const TIMEOUT_MS=8000;
const CACHE_TTL_MS=5000;
const CACHE_LIMIT=64;
type CacheEntry={at:number;value:AgyDesktopContextReport|null};
const cache=new Map<string,CacheEntry>();
const reads=new Map<string,Promise<AgyDesktopContextReport|null>>();
// `Number()` turns null, false and '' into 0, which would turn a missing count
// into a real "zero tokens" reading. Accept only finite non-negative numbers
// and non-empty numeric strings; real zeros stay zero.
const metric=(value:unknown)=>{
  if(typeof value==='number')return Number.isFinite(value)&&value>=0?value:null;
  if(typeof value!=='string'||!value.trim())return null;
  const n=Number(value);
  return Number.isFinite(n)&&n>=0?n:null;
};

/** Map the native `ContextWindowUsage` proto to the gateway contract. Missing
 * counts stay absent; the free space is derived only when both the reported
 * capacity and the reported total exist. */
export function agyDesktopContextFromUsage(value:any):AgyDesktopContextReport|null{
  const used=metric(value?.estimatedTokensUsed);
  if(used===null)return null;
  const capacityRaw=metric(value?.maxContextTokens);
  const capacity=capacityRaw!==null&&capacityRaw>0?capacityRaw:null;
  const groups=Array.isArray(value?.tokenGroups)?value.tokenGroups:[];
  let instructionsAndTools=0,hasInstructions=false,conversation=0,hasConversation=false;
  for(const group of groups){
    const count=metric(group?.numTokens);
    if(count===null)continue;
    // The desktop labels system prompt, rules, skills, plugins, subagents and
    // both tool kinds as TOKEN_SOURCE_SYSTEM; chat history is its own type.
    if(group?.source==='TOKEN_SOURCE_SYSTEM'){instructionsAndTools+=count;hasInstructions=true;}
    if(group?.type==='TOKEN_TYPE_CHAT_MESSAGES'){conversation+=count;hasConversation=true;}
  }
  const contextBreakdown:AgyDesktopContextBreakdown={};
  if(hasInstructions)contextBreakdown.instructionsAndTools=instructionsAndTools;
  if(hasConversation)contextBreakdown.conversation=conversation;
  if(capacity!==null)contextBreakdown.free=Math.max(0,capacity-used);
  return {
    context:used,contextWindow:capacity,
    ...(Object.keys(contextBreakdown).length?{contextBreakdown}:{}),
  };
}
function frameOf(body:unknown):Buffer{
  const payload=Buffer.from(JSON.stringify(body));
  const header=Buffer.alloc(5);header[0]=0;header.writeUInt32BE(payload.length,1);
  return Buffer.concat([header,payload]);
}
async function readSnapshot(host:AgyContextHost,sessionId:string):Promise<AgyDesktopContextReport|null>{
  const request={
    conversationId:sessionId,
    subscriberId:randomUUID(),
    disableRehydration:true,
    initialStepsPageBounds:{startIndex:0,endIndexExclusive:0},
    initialGeneratorMetadatasPageBounds:{startIndex:0,endIndexExclusive:0},
    initialExecutorMetadatasPageBounds:{startIndex:0,endIndexExclusive:0},
  };
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),TIMEOUT_MS);
  timer.unref?.();
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  try{
    const response=await fetch(`http://${host.address}/exa.language_server_pb.LanguageServerService/${method}`,{
      method:'POST',
      headers:{
        'Content-Type':'application/connect+json',
        'Connect-Protocol-Version':'1',
        'x-codeium-csrf-token':host.csrfToken,
      },
      body:new Uint8Array(frameOf(request)),
      signal:controller.signal,
    });
    if(!response.ok)throw Error(`AGY 桌面端 ${method} 失败：${response.status}`);
    if(!response.body)throw Error(`AGY 桌面端 ${method} 无响应体`);
    reader=response.body.getReader();
    let buffer=Buffer.alloc(0),total=0;
    while(true){
      const {value,done}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>MAX_TOTAL_BYTES)throw Error('AGY 桌面端上下文数据超出上限');
      buffer=Buffer.concat([buffer,Buffer.from(value)]);
      while(buffer.length>=5){
        const flags=buffer[0]!,length=buffer.readUInt32BE(1);
        if(length>MAX_FRAME_BYTES)throw Error('AGY 桌面端上下文帧超出上限');
        if(buffer.length<5+length)break;
        const payload=buffer.subarray(5,5+length);
        buffer=buffer.subarray(5+length);
        if(flags&2){
          // Connect end-stream frame: a clean end without usage, or an error.
          const text=payload.toString('utf8');
          let parsed:any;try{parsed=JSON.parse(text);}catch{throw Error('AGY 桌面端上下文流提前结束');}
          throw Error(`AGY 桌面端上下文读取失败：${String(parsed?.error?.message||'流已结束').slice(0,200)}`);
        }
        let parsed:any;
        try{parsed=JSON.parse(payload.toString('utf8'));}catch{continue;}
        const update=parsed?.update;
        if(!update||typeof update!=='object')continue;
        // Only a frame that names this conversation may supply its usage; a
        // foreign update is skipped instead of being attributed to this thread.
        if(update.conversationId!==sessionId)continue;
        if(update.contextWindowUsage){
          const report=agyDesktopContextFromUsage(update.contextWindowUsage);
          if(report)return report;
        }
      }
    }
    return null;
  }finally{
    clearTimeout(timer);
    // Abort first: on a timeout the fetch is already being cancelled, and
    // awaiting cancel() before that can leave the release pending.
    controller.abort();
    try{await reader?.cancel();}catch{/* the aborted stream is already detached */}
  }
}

/** Native context window usage for one desktop conversation, merged across
 * concurrent readers and cached briefly so a visible-session poll never turns
 * into repeated stream subscriptions. Failures return null and are never
 * written to the cumulative ledger. */
export function agyDesktopContextUsage(sessionId:string,host:AgyContextHost):Promise<AgyDesktopContextReport|null>{
  if(!uuidPattern.test(sessionId))return Promise.resolve(null);
  const key=[host.address,host.csrfToken,sessionId].join('|');
  const cached=cache.get(key);
  if(cached&&Date.now()-cached.at<CACHE_TTL_MS)return Promise.resolve(cached.value);
  const pending=reads.get(key);
  if(pending)return pending;
  const reading=readSnapshot(host,sessionId).then(value=>{
    // Only a successful read is cached: a failed probe must be retryable on the
    // next usage request instead of pinning "no native data" for the TTL.
    if(value){
      cache.set(key,{at:Date.now(),value});
      while(cache.size>CACHE_LIMIT)cache.delete(cache.keys().next().value!);
    }
    return value;
  }).catch(()=>null).finally(()=>{if(reads.get(key)===reading)reads.delete(key);});
  reads.set(key,reading);
  return reading;
}
