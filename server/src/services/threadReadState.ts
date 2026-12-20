import fs from 'node:fs/promises';
import {watch} from 'node:fs';
import path from 'node:path';
import {codexHome} from './paths.js';
import {readCodexThreadCompletions} from './codexSessions.js';
import type {StateStore} from './stateStore.js';
import type {ThreadRecord} from '../types.js';
import {rustRead} from './rustRead.js';

export function desktopUnreadThreads(state:Record<string,unknown>):Set<string> {
  const read=state['electron-thread-read-state-v1'] as {version?:number;unreadByIdentity?:Record<string,Record<string,unknown>>}|undefined;
  if(read){
    if(read.version!==1||!read.unreadByIdentity)return new Set();
    const identities=Object.values(read.unreadByIdentity);
    // Account and host keys are opaque. Only an unambiguous local scope is usable.
    if(identities.length!==1)return new Set();
    const local=Object.entries(identities[0]).filter(([host])=>host.startsWith('local:'));
    return local.length===1?stringSet(local[0][1]):new Set();
  }
  const legacy=state['unread-thread-ids-by-host-v1'] as Record<string,unknown>|undefined;
  return stringSet(legacy?.local);
}
function stringSet(value:unknown):Set<string>{return new Set(Array.isArray(value)?value.filter((id):id is string=>typeof id==='string'):[]);}

const globalUnreadCache=new Map<string,{mtimeMs:number;ctimeMs:number;ino:number;size:number;unread:Set<string>}>();

async function loadDesktopUnread(file:string,force=false):Promise<Set<string>>{
  const stat=await fs.stat(file);
  const cached=globalUnreadCache.get(file);
  if(!force&&stat.size>=8192&&cached&&cached.mtimeMs===stat.mtimeMs&&cached.ctimeMs===stat.ctimeMs&&cached.ino===stat.ino&&cached.size===stat.size)return cached.unread;
  // Rust returns only the deduped local ids; account/host filtering and the
  // legacy format stay there, so the whole desktop state never enters JS.
  // A non-array means the read failed (a mid-save partial file fails in
  // Rust): throw before touching the cache so the last-good entry and the
  // watcher's revision survive the failure.
  const ids=await rustRead<unknown>('desktop_unread',{file}).catch(()=>undefined);
  if(!Array.isArray(ids))throw Error('桌面未读状态读取失败');
  const unread=stringSet(ids);
  if(stat.size>=8192){
    globalUnreadCache.set(file,{mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs,ino:stat.ino,size:stat.size,unread});
    if(globalUnreadCache.size>8)globalUnreadCache.delete(globalUnreadCache.keys().next().value!);
  }else globalUnreadCache.delete(file);
  return unread;
}

// Watch the directory because Desktop replaces this file during atomic saves.
// Only read-state changes invalidate the sidebar; other desktop settings do not.
export function watchDesktopReadState(changed:()=>void,home=codexHome()):()=>void {
  const name='.codex-global-state.json';
  const file=path.join(home,name);
  let revision:string|undefined;
  let closed=false;
  let timer:NodeJS.Timeout|undefined;
  let reading=false;
  let pending=false;
  const read=async(force=false)=>{
    if(closed)return;
    if(reading){pending=true;return;}
    reading=true;
    try{
      const next=JSON.stringify([...await loadDesktopUnread(file,force)].sort());
      const previous=revision;revision=next;
      if(previous!==undefined&&previous!==next&&!closed)changed();
    }catch{/* An incomplete save cannot be interpreted as marking everything read. */}
    finally{reading=false;if(pending){pending=false;schedule();}}
  };
  const schedule=()=>{
    if(closed)return;
    if(timer)clearTimeout(timer);
    timer=setTimeout(()=>{timer=undefined;void read(true);},300);timer.unref();
  };
  let watcher:ReturnType<typeof watch>|undefined;
  try{
    watcher=watch(home,{persistent:false},(_event,file)=>{if(!file||file.toString()===name)schedule();});
    watcher.on('error',()=>{watcher?.close();watcher=undefined;});
  }catch{/* Polling also covers a missing home or an unavailable file watcher. */}
  const fallback=setInterval(()=>{void read();},5000);fallback.unref();
  void read();
  return ()=>{closed=true;watcher?.close();clearInterval(fallback);if(timer)clearTimeout(timer);};
}

async function readDesktopUnreadSet():Promise<Set<string>> {
  const file=path.join(codexHome(),'.codex-global-state.json');
  try{
    return await loadDesktopUnread(file);
  }catch{
    // Keep the last-good entry: the next call re-stats, hits it when the
    // file is unchanged, and re-reads through Rust when it has changed.
    return new Set();
  }
}

export async function withThreadReadState(threads:ThreadRecord[],store:StateStore):Promise<ThreadRecord[]> {
  const ids=threads.filter(t=>!t.subagent&&!t.readOnly&&t.source!=='cloudCodex').map(t=>t.id);
  if(!ids.length)return threads.map(t=>({...t,unread:false}));
  const [unread,{completions,manual,readThrough}]=await Promise.all([readDesktopUnreadSet(),store.threadReadStates(ids)]);
  const lookupIds:string[]=[];
  const seenEntries:[string,number][]=[];
  const preliminary=threads.map(thread=>{
    // Children are viewed from their parent and never belong to the unread list.
    // Desktop may retain hundreds of unread child IDs; do not read their logs
    // before throwing those rows away at the end of the filtered request.
    if(thread.subagent||thread.readOnly||thread.source==='cloudCodex')return {...thread,unread:false};
    if(manual.has(thread.id))return {...thread,unread:true,completedAt:manual.get(thread.id)};
    const desktopUnread=unread.has(thread.id),completion=completions.get(thread.id);
    const local=completion?.completedAt??0;
    const localUnread=!completion?.unreadSeen;
    if(desktopUnread&&completion&&!completion.unreadSeen)seenEntries.push([thread.id,completion.completedAt]);
    if(thread.status==='running'||(!desktopUnread&&(!local||!localUnread)))return {...thread,unread:false};
    if(!desktopUnread){
      return {...thread,completedAt:local,unread:local>(readThrough.get(thread.id)??0)&&local>0};
    }
    lookupIds.push(thread.id);
    return null;
  });
  if(!lookupIds.length){
    if(seenEntries.length)await store.markDesktopUnreadSeenBatch(seenEntries);
    return preliminary as ThreadRecord[];
  }
  const [completionMap]=await Promise.all([
    readCodexThreadCompletions(lookupIds).catch(()=>({} as Record<string,number>)),
    seenEntries.length?store.markDesktopUnreadSeenBatch(seenEntries):Promise.resolve(),
  ]);
  return preliminary.map((row,index)=>{
    if(row)return row;
    const thread=threads[index]!;
    const local=completions.get(thread.id)?.completedAt??0;
    const completedAt=Math.max(local,completionMap[thread.id]??0);
    return {...thread,completedAt,unread:completedAt>(readThrough.get(thread.id)??0)&&completedAt>0};
  });
}
