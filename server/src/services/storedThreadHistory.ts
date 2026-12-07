import {threadAgent} from './agentProtocol.js';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {isMainThread} from 'node:worker_threads';
import type {GatewayEvent} from '../types.js';
import {appHome} from './paths.js';
import {ParsedEventHistory} from './parsedEventHistory.js';
import {historyWorkerCall} from './historyWorkers.js';
import {deferMobileActivityDetails,deferLiveActivityDetails,isVisibleMobileThreadEvent} from './mobileActivityDetails.js';
import {confirmedToolChanges} from './fileChanges.js';

let reader:{file:string;db:DatabaseSync;history:ParsedEventHistory;prefixes:Map<string,number>}|undefined;
export type StoredHistoryWindow={turns:number}|{count:number};
// Finding the Nth user message uses json_extract over the thread's rows. On a
// Pi session with 69k token rows and only five user messages that scan cost
// ~110ms on every poll. The page selector trims extra turns, so a slightly old
// boundary is safe; re-scan every 30s or when the cache is cold.
const turnBoundaries=new Map<string,{seq:number;at:number}>();
const TURN_BOUNDARY_TTL_MS=30000;

/** Full disk windows are read and parsed only on the existing history workers. */
export async function readStoredThreadEvents(threadId:string,deferred:boolean|'live'=false,signal?:AbortSignal,sideChat=false,window?:StoredHistoryWindow):Promise<GatewayEvent[]>{
  if(isMainThread)return historyWorkerCall('readStoredThreadEvents',[threadId,deferred,undefined,sideChat,window],'interactive',signal);
  const file=path.join(appHome(),'state.sqlite');
  if(reader?.file!==file){
    reader?.db.close();
    const db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=1000');
    reader={file,db,history:new ParsedEventHistory(db),prefixes:new Map()};
  }
  const {db,history,prefixes}=reader;
  const table=sideChat||(threadAgent(threadId)!=='codex')?'agent_history':'codex_live_events';
  const prefix=(db.prepare(`SELECT seq FROM ${table} WHERE thread_id=? ORDER BY seq LIMIT 1`).get(threadId) as {seq:number}|undefined)?.seq??0;
  if(prefixes.get(threadId)!==prefix)history.invalidate(table,threadId);
  else history.markDirty(table,threadId);
  prefixes.delete(threadId);prefixes.set(threadId,prefix);
  if(prefixes.size>128)prefixes.delete(prefixes.keys().next().value!);
  let afterSeq=0;
  if(window){
    // Select the page before JSON parsing and worker-to-main cloning. Keep an
    // extra turn/row so the existing final selector can still report hasMore.
    const userType=table==='codex_live_events'?"type='user.message'":"json_extract(payload,'$.type')='user.message'";
    if('turns' in window){
      const boundaryKey=`${table}:${threadId}:${window.turns}`;
      const cached=turnBoundaries.get(boundaryKey);
      let startSeq:number|undefined;
      if(cached&&Date.now()-cached.at<TURN_BOUNDARY_TTL_MS)startSeq=cached.seq||undefined;
      else{
        startSeq=(db.prepare(`SELECT seq FROM ${table} WHERE thread_id=? AND ${userType} ORDER BY seq DESC LIMIT 1 OFFSET ?`).get(threadId,window.turns) as {seq:number}|undefined)?.seq;
        turnBoundaries.set(boundaryKey,{seq:startSeq??0,at:Date.now()});
        if(turnBoundaries.size>256)turnBoundaries.delete(turnBoundaries.keys().next().value!);
      }
      afterSeq=startSeq?startSeq-1:0;
    }else{
      // Count windows slice raw stored rows. Folding changes the unit (one Pi
      // turn can be 40k fragment rows), so a 200-row tail could fold to a
      // handful of events. Agent histories are already folded and cached; read
      // the folded transcript and let the response selector take its suffix.
      if(table!=='agent_history'){
        const tail=db.prepare(`SELECT seq FROM ${table} WHERE thread_id=? ORDER BY seq DESC LIMIT 1 OFFSET ?`).get(threadId,window.count) as {seq:number}|undefined;
        if(tail){
          const completedType=table==='codex_live_events'?"type='turn.completed'":"json_extract(payload,'$.type')='turn.completed'";
          const completed=db.prepare(`SELECT seq FROM ${table} WHERE thread_id=? AND ${completedType} ORDER BY seq DESC LIMIT 1`).get(threadId) as {seq:number}|undefined;
          const boundary=Math.min(tail.seq,completed?.seq??tail.seq);
          const user=db.prepare(`SELECT seq FROM ${table} WHERE thread_id=? AND seq<=? AND ${userType} ORDER BY seq DESC LIMIT 1`).get(threadId,boundary) as {seq:number}|undefined;
          const previous=db.prepare(`SELECT seq FROM ${table} WHERE thread_id=? AND seq<? ORDER BY seq DESC LIMIT 1`).get(threadId,user?.seq??boundary) as {seq:number}|undefined;
          afterSeq=previous?previous.seq-1:0;
        }
      }
    }
  }
  let events=history.read(table,threadId,afterSeq);
  // Folding changes the unit of a count page: the raw 200-row tail can collapse
  // to a few events. Read the folded transcript above, then take the same turn
  // suffix the response selector would have taken, keeping the last completed
  // exchange and one older prompt for hasMore.
  if(table==='agent_history'&&window&&'count' in window&&events.length){
    let start=Math.max(0,events.length-window.count),completed=-1;
    for(let index=events.length-1;index>=0;index--)if(events[index].type==='turn.completed'){completed=index;break;}
    if(completed>=0)start=Math.min(start,completed);
    for(let index=start;index>=0;index--)if(events[index].type==='user.message'){start=index;break;}
    for(let index=start-1;index>=0;index--)if(events[index].type==='user.message'){start=index;break;}
    events=events.slice(start);
  }
  return deferred?confirmedToolChanges(events.filter(isVisibleMobileThreadEvent)).map(event=>(deferred==='live'?deferLiveActivityDetails(event):deferMobileActivityDetails(event)) as GatewayEvent):events;
}
