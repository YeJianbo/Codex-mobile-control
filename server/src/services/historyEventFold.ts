import {gatewayPolicy} from './gatewayPolicy.js';

type DeltaEvent={
  type:string;threadId?:string;turnId?:string;itemId?:string;phase?:string;
  text?:string;textComplete?:boolean;textSnapshot?:boolean;detailsDeferred?:boolean;
  eventId?:string;createdAt?:string;updatedAt?:string;
};
type FieldBag=Record<string,unknown>;

const isStreamEvent=(event:DeltaEvent|undefined)=>event?.type==='message.delta'||event?.type==='reasoning.summary';
const transientControlTypes=new Set([
  'usage.updated','ext.status','ext.widget','ext.editor','codex.status',
  'warning','thread.settings.updated','queue.updated','thinking.level','model.changed','connected',
]);
const streamKey=(event:DeltaEvent)=>JSON.stringify([event.type,event.threadId??'',event.turnId??'',event.itemId??'',event.phase??'']);
const sameStream=(a:DeltaEvent,b:DeltaEvent)=>a.type===b.type&&(a.threadId??'')===(b.threadId??'')&&
  Boolean(a.itemId)&&a.itemId===b.itemId&&(a.turnId??'')===(b.turnId??'')&&(a.phase??'')===(b.phase??'');
const hasOwn=Object.prototype.hasOwnProperty;

/** Latest of the four timestamps. Same result as `[...].sort().at(-1)`, without the array. */
const latest=(a?:string,b?:string,c?:string,d?:string):string|undefined=>{
  let max:string|undefined;
  if(a)max=a;
  if(b&&(max===undefined||b>max))max=b;
  if(c&&(max===undefined||c>max))max=c;
  if(d&&(max===undefined||d>max))max=d;
  return max;
};

/**
 * Fold `next` into `target`, which is owned by the caller.
 *
 * `target` starts as a copy of the run head and is rewritten in place for every
 * later fragment. Property order is the object-literal order this replaced:
 * `target`'s keys first (a new key keeps the position `next` gave it), then
 * `text`, `eventId`, `createdAt` and `updatedAt` with the stream merge rules
 * applied on top.
 */
function absorb(target:DeltaEvent,next:DeltaEvent,premerged=false):void{
  const bag=target as unknown as FieldBag;
  const prevText=target.text??'',prevEventId=target.eventId;
  const prevCreatedAt=target.createdAt,prevUpdatedAt=target.updatedAt;
  // A native run's end time participates in max(), but is not an original
  // event field. A preceding fragment can already have the latest timestamp.
  for(const key in next)if(hasOwn.call(next,key)&&!(premerged&&key==='updatedAt'))bag[key]=(next as unknown as FieldBag)[key];
  const nextText=next.text??'';
  target.text=next.textComplete||next.textSnapshot?nextText:prevText+nextText;
  target.eventId=prevEventId||next.eventId;
  const startAt=prevCreatedAt||next.createdAt;
  if(startAt)target.createdAt=startAt;
  const endAt=latest(prevUpdatedAt,prevCreatedAt,next.updatedAt,next.createdAt);
  if(endAt&&endAt!==startAt)target.updatedAt=endAt;
}

/** True when `next` continues the unfinished stream run `previous` opened. */
function continuesStream<T>(previous:T|undefined,next:T):boolean{
  if(previous===undefined)return false;
  const a=previous as DeltaEvent,b=next as DeltaEvent;
  return isStreamEvent(b)&&a.type===b.type&&Boolean(b.itemId)&&b.itemId===a.itemId&&
    b.threadId===a.threadId&&b.turnId===a.turnId&&b.phase===a.phase;
}

/**
 * Streaming harnesses persist every token fragment as its own message.delta
 * row. Ten turns of a long Pi research session measured 25,719 rows / 7.7MB,
 * and both the gateway JSON and the phone had to carry and parse each fragment
 * only to concatenate them again while building the timeline. Pi also stores
 * reasoning as one reasoning.summary row per fragment (41k rows in the same
 * session). Merge consecutive fragments of the same turn, item and type here.
 *
 * Only a run with no other event in between is merged, so the timeline order is
 * untouched. A complete/snapshot row keeps its replace semantics: it supplies
 * the text instead of appending to the fragments before it.
 *
 * Each run is copied once and then extended in place. Allocating a merged
 * object per fragment meant 1-3万 object spreads for a single Pi turn, plus one
 * more copy for every already-merged element each time the run grew.
 */
export function coalesceMessageDeltas<T>(events:T[],premerged?:ReadonlySet<T>):T[]{
  const result:T[]=[];
  // The only element this call may rewrite is the run it opened itself.
  let owned:T|undefined;
  for(const raw of events){
    const previous=result.length?result[result.length-1]:undefined;
    if(previous!==undefined&&continuesStream(previous,raw)){
      if(owned===undefined||previous!==owned){
        owned={...(previous as DeltaEvent)} as T;
        result[result.length-1]=owned;
      }
      absorb(owned as DeltaEvent,raw as DeltaEvent,premerged?.has(raw));
      continue;
    }
    owned=undefined;
    result.push(raw);
  }
  return result;
}

/**
 * When persistent history (`complete`) has already coalesced `[e0, e1..ek]`
 * into `e0.eventId`, raw in-memory `recent` events still hold `e1..ek`.
 * Filter out both directly matching IDs and trailing stream fragments already
 * absorbed by a coalesced entry so polling merges never re-insert `e1..ek`.
 */
export function filterUncoveredRecentEvents<T>(recent:T[],complete:T[]):T[]{
  const completeIds=new Set<string>();
  const completeStreamCounts=new Map<string,number>();
  for(const raw of complete){
    const event=raw as DeltaEvent;
    if(event.eventId)completeIds.add(event.eventId);
    if(isStreamEvent(event)&&event.itemId){
      const key=streamKey(event);
      completeStreamCounts.set(key,(completeStreamCounts.get(key)||0)+1);
    }
  }
  const recentIndexById=new Map<string,number>();
  const recentByStream=new Map<string,Array<{index:number;event:DeltaEvent}>>();
  recent.forEach((raw,index)=>{
    const event=raw as DeltaEvent;
    if(event.eventId&&!recentIndexById.has(event.eventId))recentIndexById.set(event.eventId,index);
    if(isStreamEvent(event)&&event.itemId){
      const key=streamKey(event);
      let list=recentByStream.get(key);
      if(!list){list=[];recentByStream.set(key,list);}
      list.push({index,event});
    }
  });
  const covered=new Set<number>();
  for(const raw of complete){
    const merged=raw as DeltaEvent;
    if(!isStreamEvent(merged)||!merged.eventId||!merged.itemId)continue;
    const mergedText=typeof merged.text==='string'?merged.text:'';
    const boundAt=merged.updatedAt||merged.createdAt||'';
    const startIdx=recentIndexById.get(merged.eventId);
    if(startIdx!==undefined&&sameStream(recent[startIdx] as DeltaEvent,merged)){
      const head=recent[startIdx] as DeltaEvent;
      if(merged.detailsDeferred&&!mergedText){
        for(let k=startIdx+1;k<recent.length;k++){
          const curr=recent[k] as DeltaEvent;
          if(!sameStream(curr,merged)){if(transientControlTypes.has(curr.type))continue;break;}
          if(boundAt&&curr.createdAt&&curr.createdAt<=boundAt)covered.add(k);
          else break;
        }
        continue;
      }
      let streamHasSnapshot=false;
      for(let k=startIdx+1;k<recent.length;k++){
        const curr=recent[k] as DeltaEvent;
        if(sameStream(curr,merged)){if(curr.textComplete||curr.textSnapshot){streamHasSnapshot=true;break;}}
        else if(!transientControlTypes.has(curr.type))break;
      }
      const headText=typeof head.text==='string'?head.text:'';
      let sawSnapshot=Boolean(head.textComplete||head.textSnapshot);
      let text=headText,tail='';
      let exactCut=0,prefixCut=0,timedTailCut=0;
      const candidates:number[]=[];
      for(let k=startIdx+1;k<recent.length;k++){
        const curr=recent[k] as DeltaEvent;
        if(!sameStream(curr,merged)){if(transientControlTypes.has(curr.type))continue;break;}
        if(text.length>=mergedText.length&&text===mergedText&&!streamHasSnapshot){
          if(merged.updatedAt&&curr.createdAt&&curr.createdAt<=merged.updatedAt){
            const chunk=curr.text||'';
            tail=curr.textComplete||curr.textSnapshot?chunk:tail+chunk;
            candidates.push(k);
            if(tail&&(mergedText.endsWith(tail)||mergedText.includes(tail)))timedTailCut=candidates.length;
            else break;
            continue;
          }
          break;
        }
        const chunk=curr.text||'';
        if(curr.textComplete||curr.textSnapshot){sawSnapshot=true;text=chunk;}
        else text+=chunk;
        candidates.push(k);
        if(text===mergedText)exactCut=candidates.length;
        if(!sawSnapshot&&mergedText.startsWith(text)&&text.length>headText.length)prefixCut=candidates.length;
        else if(!sawSnapshot&&!streamHasSnapshot)break;
      }
      const coverCount=Math.max(exactCut>0?exactCut:prefixCut,timedTailCut);
      for(let i=0;i<coverCount;i++)covered.add(candidates[i]);
    }else if(completeStreamCounts.get(streamKey(merged))===1){
      const entries=(recentByStream.get(streamKey(merged))??[]).filter(item=>!item.event.eventId||!completeIds.has(item.event.eventId));
      if(!entries.length)continue;
      if(merged.detailsDeferred&&!mergedText){
        let prevIdx=-1;
        for(const {index,event:curr} of entries){
          if(prevIdx>=0){
            let blocked=false;
            for(let b=prevIdx+1;b<index;b++)if(!transientControlTypes.has((recent[b] as DeltaEvent).type)){blocked=true;break;}
            if(blocked)break;
          }
          prevIdx=index;
          if(boundAt&&curr.createdAt&&curr.createdAt<=boundAt)covered.add(index);
          else break;
        }
        continue;
      }
      let prevIdx=-1,text='',sawSnapshot=false,coverCount=0;
      const candidates:number[]=[];
      for(const {index,event:curr} of entries){
        if(prevIdx>=0){
          let blocked=false;
          for(let b=prevIdx+1;b<index;b++)if(!transientControlTypes.has((recent[b] as DeltaEvent).type)){blocked=true;break;}
          if(blocked)break;
        }
        prevIdx=index;
        const chunk=curr.text||'';
        if(curr.textComplete||curr.textSnapshot){sawSnapshot=true;text=chunk;}
        else text+=chunk;
        candidates.push(index);
        const timed=Boolean(boundAt&&curr.createdAt&&curr.createdAt<=boundAt);
        const suffix=mergedText.endsWith(text);
        const contained=suffix||((timed||!sawSnapshot)&&mergedText.includes(text));
        const action=gatewayPolicy.history_tail_action(+!!text,+suffix,+contained,+timed,+sawSnapshot);
        if(action===1)coverCount=candidates.length;
        else if(action===2)break;
      }
      for(let i=0;i<coverCount;i++)covered.add(candidates[i]);
    }
  }
  return recent.filter((raw,index)=>{
    const event=raw as DeltaEvent;
    if(event.eventId&&completeIds.has(event.eventId))return false;
    return !covered.has(index);
  });
}
