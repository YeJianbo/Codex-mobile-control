type DeltaEvent={
  type:string;threadId?:string;turnId?:string;itemId?:string;phase?:string;
  text?:string;textComplete?:boolean;textSnapshot?:boolean;detailsDeferred?:boolean;
  eventId?:string;createdAt?:string;updatedAt?:string;
};

const isStreamEvent=(event:DeltaEvent|undefined)=>event?.type==='message.delta'||event?.type==='reasoning.summary';
const transientControlTypes=new Set([
  'usage.updated','ext.status','ext.widget','ext.editor','codex.status',
  'warning','thread.settings.updated','queue.updated','thinking.level','model.changed','connected',
]);
const streamKey=(event:DeltaEvent)=>JSON.stringify([event.type,event.threadId??'',event.turnId??'',event.itemId??'',event.phase??'']);
const sameStream=(a:DeltaEvent,b:DeltaEvent)=>a.type===b.type&&(a.threadId??'')===(b.threadId??'')&&
  Boolean(a.itemId)&&a.itemId===b.itemId&&(a.turnId??'')===(b.turnId??'')&&(a.phase??'')===(b.phase??'');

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
 */
export function coalesceMessageDeltas<T>(events:T[]):T[]{
  const result:T[]=[];
  for(const raw of events){
    const event=raw as DeltaEvent;
    const previous=result[result.length-1] as DeltaEvent|undefined;
    if(isStreamEvent(event)&&previous?.type===event.type&&
      Boolean(event.itemId)&&event.itemId===previous.itemId&&
      event.threadId===previous.threadId&&event.turnId===previous.turnId&&
      event.phase===previous.phase){
      const prevText=previous.text??'',nextText=event.text??'';
      const text=event.textComplete||event.textSnapshot?nextText:prevText+nextText;
      const startAt=previous.createdAt||event.createdAt;
      const endAt=[previous.updatedAt,previous.createdAt,event.updatedAt,event.createdAt]
        .filter((value):value is string=>Boolean(value)).sort().at(-1);
      result[result.length-1]={
        ...previous,
        ...event,
        text,
        eventId:previous.eventId||event.eventId,
        ...(startAt?{createdAt:startAt}:{}),
        ...(endAt&&endAt!==startAt?{updatedAt:endAt}:{}),
      } as T;
      continue;
    }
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
        if(text&&(mergedText===text||mergedText.endsWith(text)||(timed&&mergedText.includes(text)))){
          coverCount=candidates.length;
        }else if(!sawSnapshot&&!mergedText.includes(text)){
          break;
        }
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
