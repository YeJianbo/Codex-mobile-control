import fs from 'node:fs/promises';
import path from 'node:path';
import {codexHome,userCodexConfigPath} from './paths.js';
import {codexParentDelegation,subagentMetadata,type ParentDelegation} from './subagentThreads.js';
import type {ThreadRecord} from '../types.js';
import {rustRead} from './rustRead.js';
export async function desktopArchivedThreads(threadId?:string):Promise<ThreadRecord[]>{
  const file=desktopIndexFile();
  const rows=await rustRead<Record<string,any>[]>('desktop_archived',threadId?{file,threadId}:{file}).catch(()=>undefined);
  if(!Array.isArray(rows)){
    // No Codex install (no index file) keeps the empty list; a present
    // database that failed to read must not masquerade as an empty list.
    try{await fs.access(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
    throw Error('归档会话读取失败，请稍后重试');
  }
  return rows.map(row=>({
    id:row.id,title:row.name||row.title||'未命名会话',projectPath:row.cwd,status:'idle',subagent:subagentMetadata(row),
    createdAt:new Date(Number(row.created_at_ms)||0).toISOString(),updatedAt:new Date(Number(row.updated_at_ms)||0).toISOString(),
  }));
}
export async function desktopThreadSections():Promise<{id:string;name:string}[]>{
  const rows=await rustRead<{id:string;name:string}[]>('desktop_sections',{file:desktopIndexFile()}).catch(()=>undefined);
  if(!Array.isArray(rows))throw Error('会话分区读取失败，请稍后重试');
  return rows;
}
export const PINNED_SECTION_ID='01984de2-8f74-7c91-a3b2-5c5e937cf318';
export const desktopIndexFile=()=>path.join(codexHome(),'state_5.sqlite');
// A failed thread/read alone says nothing about persisted history. Only
// dismiss a gateway mirror after checking the connected backend's own home.
export async function missingDesktopThread(id:string,error:unknown,readConfig:()=>Promise<unknown>):Promise<boolean>{
  if(!(error instanceof Error)||!(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))return false;
  try{
    const rpc=JSON.parse(error.message);
    if(rpc.code!==-32600||rpc.message!=='thread not loaded: '+id)return false;
    const config=await readConfig() as {layers?:{name:{type:string;file?:string}}[]};
    const file=config.layers?.find(layer=>layer.name.type==='user')?.name.file;
    if(!file||!path.isAbsolute(file)||path.relative(file,userCodexConfigPath())!=='')return false;
    // The normal sidebar inventory caches misses and ignores unreadable
    // directories. Here any incomplete read must leave the mirror visible.
    for(const dir of ['sessions','archived_sessions']){
      const entries=await fs.readdir(path.join(codexHome(),dir),{recursive:true,withFileTypes:true});
      if(entries.some(entry=>entry.name.toLowerCase().includes(id.toLowerCase())))return false;
    }
    return (await lookupThread(id))===undefined;
  }catch{return false;}
}
type DesktopRow={
  id:string;model?:string;reasoning_effort?:string;rollout_path?:string;
  archived?:number;source?:unknown;thread_source?:string|null;
};
type Lookup=DesktopRow|undefined|null;
// Distinguish a proven miss from an unreadable index. A miss may allow a
// desktop mirror to be removed, whereas a failed query must never do so.
async function queryThreads(file:string,ids:string[],pathsOnly=false):Promise<Map<string,DesktopRow>|null>{
  const rows=await rustRead<DesktopRow[]>('desktop_threads',{file,ids,pathsOnly}).catch(()=>undefined);
  return Array.isArray(rows)?new Map(rows.map(row=>[row.id,row])):null;
}

const pendingThreads=new Map<string,Map<string,{promise:Promise<Lookup>;resolve:(value:Lookup)=>void}>>();
// Suppress duplicate background reads until the reply, including across
// event-loop turns. Explicit settings and authorization reads stay fresh.
const refreshingThreads=new Map<string,Promise<Lookup>>();
const liveThreads=new Map<string,{at:number;row?:DesktopRow}>();
// Coalesce concurrent callers without sharing stale answers with a later
// model change, delegation decision or lookup after a desktop DB replacement.
function lookupThread(id:string):Promise<Lookup>{
  const file=desktopIndexFile();
  let batch=pendingThreads.get(file);
  if(!batch){
    batch=new Map();
    pendingThreads.set(file,batch);
    const requests=batch;
    queueMicrotask(async()=>{
      if(pendingThreads.get(file)===requests)pendingThreads.delete(file);
      const ids=Array.from(requests.keys());
      for(let i=0;i<ids.length;i+=512){
        const group=ids.slice(i,i+512);
        const result=await queryThreads(file,group);
        for(const key of group){
          const row=result===null?null:result.get(key);
          const tag=file+'\0'+key;
          const request=requests.get(key)!;
          const latest=refreshingThreads.get(tag)===request.promise;
          if(latest)refreshingThreads.delete(tag);
          if(latest&&row!==null){
            liveThreads.delete(tag);
            if(liveThreads.size>=1024)liveThreads.delete(liveThreads.keys().next().value!);
            liveThreads.set(tag,{at:Date.now(),row});
          }
          request.resolve(row);
        }
      }
    });
  }
  let request=batch.get(id);
  if(!request){
    let resolve!:(value:Lookup)=>void;
    const promise=new Promise<Lookup>(done=>{resolve=done;});
    request={promise,resolve};
    batch.set(id,request);
    refreshingThreads.set(file+'\0'+id,promise);
  }
  return request.promise;
}

// Event publication and scheduler admission are synchronous. Never wait for
// SQLite in these callbacks. Prime running sessions at startup and turn start.
export function liveDesktopThread(id:string){
  const tag=desktopIndexFile()+'\0'+id,entry=liveThreads.get(tag);
  if((!entry||Date.now()-entry.at>1500)&&!refreshingThreads.has(tag))void lookupThread(id);
  const row=entry?.row;
  return row&&{model:row.model,effort:row.reasoning_effort,subagent:subagentMetadata(row)};
}

export async function desktopParentDelegation(id:string):Promise<ParentDelegation|undefined>{
  const row=await lookupThread(id);
  if(!row||row.archived!==0||!('source' in row)||!('thread_source' in row))return;
  return codexParentDelegation(row);
}
export async function desktopThreadSettings(id:string):Promise<{model:string;effort:string}|null>{
  const row=await lookupThread(id);
  return row?.model?{model:row.model,effort:row.reasoning_effort||''}:null;
}
export async function desktopThreadRollout(id:string):Promise<string|undefined>{
  return (await lookupThread(id))?.rollout_path||undefined;
}
export async function desktopThreadRollouts(ids:string[]):Promise<Map<string,string>>{
  const files=new Map<string,string>();
  if(!ids.length)return files;
  // One desktop_threads call for the whole batch (Rust dedupes and chunks
  // ids internally), so a large resolution opens the index once.
  const rows=await queryThreads(desktopIndexFile(),ids,true);
  if(rows)for(const row of rows.values())if(row.rollout_path)files.set(row.id,row.rollout_path);
  return files;
}
export async function desktopPinnedThreads():Promise<string[]> {
  const pinned=await rustRead<string[]>('desktop_pinned',{file:desktopIndexFile(),sectionId:PINNED_SECTION_ID});
  return pinned??(await desktopSidebar()).pinned;
}
type DesktopSidebarSnapshot={pinned:string[];threads:any[];projects:any[];archived:string[];threadsLoaded:boolean;pinsAuthoritative:boolean};
type DesktopSidebarWire=Omit<DesktopSidebarSnapshot,'threads'>&{threads?:any[];stamp?:string;threadsUnchanged?:boolean;threadsDelta?:boolean;threadsOrder?:number[]};
const sidebarReads=new Map<string,Promise<DesktopSidebarSnapshot>>();
// Desktop sidebar tables reach tens of thousands of rows. Re-reading and
// cloning them for every sidebar refresh stalls multi-client refreshes, so the
// snapshot is reused while the desktop files (including its WAL) are unchanged;
// any real desktop write still invalidates it on the next request. When only
// the WAL changes, Rust hashes the projected threads and returns a header-only
// response for an unchanged hash so this cache can reuse the previous array.
const sidebarSnapshots=new Map<string,{key:string;checkedAt:number;pinKey:string;snapshot:DesktopSidebarSnapshot;stamp?:string}>();
export function resetDesktopSidebarCache(){sidebarSnapshots.clear();liveThreads.clear();refreshingThreads.clear();pendingThreads.clear();}
async function sidebarFileKey(home:string):Promise<string>{
  const files=['state_5.sqlite','state_5.sqlite-wal','.codex-global-state.json'];
  const stats=await Promise.all(files.map(async name=>{try{const s=await fs.stat(path.join(home,name));return `${s.size}:${s.mtimeMs}`;}catch{return '';}}));
  return stats.join('|');
}
export const EMPTY_DESKTOP_SIDEBAR:DesktopSidebarSnapshot={pinned:[],threads:[],projects:[],archived:[],threadsLoaded:false,pinsAuthoritative:false};
// Direct callers need the finished index. Interactive callers that can
// render a partial result pass a budget or impose one in their source cache.
export function desktopSidebar(budgetMs?:number):Promise<DesktopSidebarSnapshot> {
  const home=codexHome();
  const previous=sidebarSnapshots.get(home);
  let reading=sidebarReads.get(home);
  if(!reading){
    reading=(async()=>{
      const key=await sidebarFileKey(home);
      const cached=previous;
      if(cached&&(cached.key===key||cached.pinKey===key&&Date.now()-cached.checkedAt<800))return cached.snapshot;
      // During a burst of WAL writes, refresh only the pin order between full scans.
      if(cached?.snapshot.pinsAuthoritative&&Date.now()-cached.checkedAt<800){
        const pinned=await rustRead<string[]>('desktop_pinned',{file:desktopIndexFile(),sectionId:PINNED_SECTION_ID});
        if(pinned){
          cached.pinKey=key;
          const old=cached.snapshot.pinned;
          if(old.length!==pinned.length||pinned.some((id,i)=>id!==old[i]))cached.snapshot={...cached.snapshot,pinned};
          return cached.snapshot;
        }
      }
      const known=cached?.stamp&&Array.isArray(cached.snapshot.threads)?cached.stamp:undefined;
      const result=await readDesktopSidebar(home,known);
      let snapshot:DesktopSidebarSnapshot;
      let stamp:string|undefined;
      if(result.threadsUnchanged===true){
        if(!cached||!known||result.threadsLoaded!==true||result.stamp!==known||!Array.isArray(cached.snapshot.threads)){
          if(cached)return cached.snapshot;
          throw new Error('Desktop sidebar reader unavailable');
        }
        snapshot={pinned:result.pinned,threads:cached.snapshot.threads,projects:result.projects,archived:result.archived,threadsLoaded:result.threadsLoaded,pinsAuthoritative:result.pinsAuthoritative};
        stamp=result.stamp;
      }else if(result.threadsDelta===true){
        const previousThreads=cached?.snapshot.threads;
        const changed=result.threads;
        const order=result.threadsOrder;
        if(!cached||!known||result.threadsLoaded!==true||typeof result.stamp!=='string'||!Array.isArray(previousThreads)||!Array.isArray(changed)||!Array.isArray(order)){
          if(cached)return cached.snapshot;
          throw new Error('Desktop sidebar reader unavailable');
        }
        const rebuilt:any[]=new Array(order.length);
        let valid=true;
        for(let index=0;index<order.length;index++){
          const ref=order[index];
          if(typeof ref!=='number'||!Number.isInteger(ref)){valid=false;break;}
          if(ref>=0){
            if(ref>=previousThreads.length){valid=false;break;}
            rebuilt[index]=previousThreads[ref];
          }else{
            const changedIndex=-ref-1;
            if(changedIndex<0||changedIndex>=changed.length){valid=false;break;}
            rebuilt[index]=changed[changedIndex];
          }
        }
        if(!valid){
          if(cached)return cached.snapshot;
          throw new Error('Desktop sidebar reader unavailable');
        }
        snapshot={pinned:result.pinned,threads:rebuilt,projects:result.projects,archived:result.archived,threadsLoaded:result.threadsLoaded,pinsAuthoritative:result.pinsAuthoritative};
        stamp=result.stamp;
      }else if(Array.isArray(result.threads)){
        snapshot={pinned:result.pinned,threads:result.threads,projects:result.projects,archived:result.archived,threadsLoaded:result.threadsLoaded,pinsAuthoritative:result.pinsAuthoritative};
        stamp=typeof result.stamp==='string'?result.stamp:undefined;
      }else{
        if(cached)return cached.snapshot;
        throw new Error('Desktop sidebar reader unavailable');
      }
      if(!snapshot.threadsLoaded&&key[0]!=='|'){
        // A transient busy/error response must not replace or freeze a good snapshot.
        return cached?.snapshot??snapshot;
      }
      sidebarSnapshots.set(home,{key,pinKey:key,checkedAt:Date.now(),snapshot,...(stamp?{stamp}:{})});
      return snapshot;
    })().finally(()=>sidebarReads.delete(home));
    sidebarReads.set(home,reading);
  }
  if(budgetMs===undefined)return reading;
  // Bounded read protects both warm and cold callers so a stalled desktop SQLite
  // read never delays healthy harnesses; the background refresh still completes.
  const effectiveBudget=previous?Math.min(budgetMs,100):budgetMs;
  return new Promise(resolve=>{
    const timer=setTimeout(()=>resolve(previous?.snapshot??EMPTY_DESKTOP_SIDEBAR),Math.max(1,effectiveBudget));
    timer.unref?.();
    reading.then(value=>{clearTimeout(timer);resolve(value);},()=>{clearTimeout(timer);resolve(previous?.snapshot??EMPTY_DESKTOP_SIDEBAR);});
  });
}
async function readDesktopSidebar(home:string,known?:string):Promise<DesktopSidebarWire> {
  const file=path.join(home,'state_5.sqlite');
  const snapshot=await rustRead<DesktopSidebarWire>('desktop_sidebar',{file,sectionId:PINNED_SECTION_ID,delta:true,...(known?{known}:{})});
  if(!snapshot)throw new Error('Desktop sidebar reader unavailable');
  return snapshot;
}
