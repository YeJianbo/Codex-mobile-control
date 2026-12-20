import {threadAgent} from './agentProtocol.js';
import path from 'node:path';
import {isMainThread} from 'node:worker_threads';
import type {GatewayEvent} from '../types.js';
import {appHome} from './paths.js';
import {historyWorkerCall} from './historyWorkers.js';
import {rustRead} from './rustRead.js';
import {rustCount} from './rustTransport.js';
import {deferMobileActivityDetails,deferLiveActivityDetails,isVisibleMobileThreadEvent} from './mobileActivityDetails.js';
import {confirmedToolChanges} from './fileChanges.js';

function deferredPage(events:GatewayEvent[],deferred:boolean|'live'):GatewayEvent[]{
  // Confirm patches while both tool bodies are still present.
  const visible=confirmedToolChanges(events.filter(isVisibleMobileThreadEvent));
  return visible.map(event=>(deferred==='live'?deferLiveActivityDetails(event):deferMobileActivityDetails(event)) as GatewayEvent);
}

// One recent page per worker bounds memory. Rust validates the opaque token
// against its live read-only connection and returns `unchanged` without
// cloning or re-encoding the page, or `prefix` plus only the changed tail rows.
let recent:{key:string;token:string;raw:GatewayEvent[];rows:GatewayEvent[]}|undefined;

const historyUnavailable=()=>Object.assign(new Error('历史读取暂不可用，请稍后重试'),{statusCode:503});
type StoredHistoryLookupReply={fallback:false;rows?:StoredOutputEvent[]}|{fallback:true;rows?:GatewayEvent[];unchanged?:boolean;token:string};

export type StoredHistoryWindow={turns:number}|{count:number};
export type StoredOutputEvent=GatewayEvent|{type:'message.delta';text:string};
export type StoredOutputRecent={eventId:string;type?:string;turnId?:string};
export type StoredOutputLookup={eventId:string;recent:StoredOutputRecent[]};
export type StoredOutputLookupResult={fallback:false;rows:StoredOutputEvent[]}|{fallback:true;rows:GatewayEvent[]};
/** Full disk windows are read and parsed only on the existing history workers. */
export async function readStoredThreadEvents(threadId:string,deferred?:boolean|'live',signal?:AbortSignal,sideChat?:boolean,window?:StoredHistoryWindow):Promise<GatewayEvent[]>;
export async function readStoredThreadEvents(threadId:string,deferred:boolean|'live',signal:AbortSignal|undefined,sideChat:boolean,window:StoredHistoryWindow|undefined,lookup:StoredOutputLookup):Promise<StoredOutputLookupResult>;
export async function readStoredThreadEvents(threadId:string,deferred:boolean|'live'=false,signal?:AbortSignal,sideChat=false,window?:StoredHistoryWindow,lookup?:StoredOutputLookup):Promise<GatewayEvent[]|StoredOutputLookupResult>{
  if(isMainThread)return lookup===undefined
    ?historyWorkerCall<GatewayEvent[]>('readStoredThreadEvents',[threadId,deferred,undefined,sideChat,window],'interactive',signal)
    :historyWorkerCall<StoredOutputLookupResult>('readStoredThreadEvents',[threadId,deferred,undefined,sideChat,window,lookup],'interactive',signal);
  const file=path.join(appHome(),'state.sqlite');
  const table=sideChat||threadAgent(threadId)!=='codex'?'agent_history':'codex_live_events';
  const key=`${file}\0${table}\0${threadId}\0${sideChat?'side':'main'}\0${deferred==='live'?'live':deferred?'deferred':'full'}\0${window===undefined?'':JSON.stringify(window)}`;
  const matched=recent?.key===key?recent:undefined;
  const reuse=matched?.token;
  if(lookup){
    // Share the full-read cache key/token: a same-token ambiguity answers
    // with `unchanged` and this worker merges its cached window, while a
    // cold fallback window arrives with the standard page token and is
    // cached here for the next lookup to reuse.
    const input:{[key:string]:unknown}={file,threadId,table,sideChat,deferOutput:false,eventId:lookup.eventId,recent:lookup.recent};
    if(reuse!==undefined)input.token=reuse;
    const result=await rustRead<StoredHistoryLookupReply>('stored_history',input);
    if(!result||typeof result.fallback!=='boolean')throw historyUnavailable();
    if(result.fallback){
      // A real fallback always carries a page token (complete window or
      // unchanged marker). Anything else is a malformed/legacy reply and
      // must never be mistaken for a complete empty page.
      if(typeof result.token!=='string'||!result.token)throw historyUnavailable();
      if(result.unchanged===true){
        if(!matched||result.token!==reuse)throw historyUnavailable();
        rustCount('stored_history','fallback');
        return {fallback:true,rows:matched.rows};
      }
      if(!Array.isArray(result.rows))throw historyUnavailable();
      rustCount('stored_history','fallback');
      recent={key,token:result.token,raw:result.rows,rows:result.rows};
      return {fallback:true,rows:result.rows};
    }
    if(!Array.isArray(result.rows))throw historyUnavailable();
    return {fallback:false,rows:result.rows};
  }
  const input:{[key:string]:unknown}={file,threadId,table,sideChat,deferOutput:Boolean(deferred)};
  if(reuse!==undefined)input.token=reuse;
  if(window)input.window=window;
  const result=await rustRead<{rows?:GatewayEvent[];unchanged?:boolean;token?:string;prefix?:number}>('stored_history',input);
  if(!result)throw historyUnavailable();
  if(result.unchanged===true){
    if(matched===undefined||matched.token!==reuse)throw historyUnavailable();
    return matched.rows.slice();
  }
  if(!Array.isArray(result.rows))throw historyUnavailable();
  let raw:GatewayEvent[];
  if(result.prefix!==undefined){
    const prefix=result.prefix;
    if(!Number.isInteger(prefix)||prefix<0||matched===undefined||matched.token!==reuse||prefix>matched.raw.length)throw historyUnavailable();
    raw=prefix===matched.raw.length?matched.raw.concat(result.rows):matched.raw.slice(0,prefix).concat(result.rows);
  }else{
    raw=result.rows;
  }
  const rows=deferred?deferredPage(raw,deferred):raw;
  if(typeof result.token==='string')recent={key,token:result.token,raw,rows};
  else recent=undefined;
  return rows.slice();
}
