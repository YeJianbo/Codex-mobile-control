import {threadAgent} from './agentProtocol.js';
import {mobileDeferredActivityTypes} from './mobileActivityDetails.js';
import {recentQuestionLines,recentQuestionLinesForThread} from './codexQuestionsRust.js';
import {rustRead} from './rustRead.js';
import { promises as fs } from "node:fs";
import {isMainThread,threadId} from 'node:worker_threads';
import {serialize,deserialize} from 'node:v8';
import {isDeepStrictEqual} from 'node:util';
import {historyWorkerCall,metadataWorkerCall} from './historyWorkers.js';
import {HistoryOffsetIndex} from './historyOffsets.js';
import os from "node:os";
import path from "node:path";
import type { GatewayEvent, PendingApproval, ThreadRecord } from "../types.js";
import {desktopSidebar,desktopThreadRollout,desktopThreadRollouts,resetDesktopSidebarCache} from './desktopSidebar.js';
import {subagentMetadata} from './subagentThreads.js';
import {delegatedMessage,subagentNotificationEvent} from './messageSource.js';
import {confirmedToolChanges} from './fileChanges.js';
import {deferMobileActivityDetails,isVisibleMobileThreadEvent} from './mobileActivityDetails.js';
import {readArchiveMetadata,readTokenSnapshot,readTokenSnapshots} from './codexTokenUsage.js';
import {canonicalRollout,resolveRollout,compressedRolloutEvents} from './rolloutReader.js';
import {deepseekAttachmentsRoot,deepseekNativeSessions} from './deepseekNativeSessions.js';
import {zcodeNativeSessions,type ZcodeEventsByIdsResult} from './zcodeNativeSessions.js';
import {claudeDesktopSessions} from './claudeDesktopSessions.js';
import {agyDesktopSessions,agyDesktopRunningTaskCount,agyDesktopPageRevision,agyDesktopModelHint,type AgyPageSummaries} from './agyDesktopSessions.js';
import {storedOutputMessage} from './threadOutputFiles.js';
import {compactionSummary,foldCompactionSummaries} from './contextCompaction.js';
import {resolveHistoryImage,isHistoryClipboardImage} from './historyImages.js';
import {uploadedImageFormat} from './imageUploads.js';
import {BoundedSourceCache,type BoundedSourceResult,type SourceState} from './sourceSnapshotCache.js';

const threadSourcesCache=new BoundedSourceCache<any>();
type MergedThreadsMemo={
  storedRef:ThreadRecord[];
  activeKey:string;
  nativeKey:string;
  desktopRef:unknown;
  codexIndexRef:unknown;
  deepseekRef:unknown;
  zcodeRef:unknown;
  claudeRef:unknown;
  sourceSig:string;
  result:{threads:ThreadRecord[];sourceStates:Record<string,SourceState>};
};
// Multi-slot memo: callers for different harness subsets poll alternately, so
// a single slot thrashed on every switch. Keyed by native subset + active ids;
// each entry still revalidates every source reference/signature below, and
// the map is bounded with LRU eviction. Family queries bypass it entirely.
const MAX_MERGED_THREAD_MEMOS=8;
const mergedThreadsMemo=new Map<string,MergedThreadsMemo>();
// Compact [child,parent] edges extracted from one source batch, reused while
// every source keeps its reference (the same identity convention the merged
// memo above uses; loaders only keep a reference when their snapshot is
// unchanged). Linked edges are never cached here: they are re-read through
// the caller's callback on every request.
type SidebarFamilyEdgeCacheEntry={rustKey:string;edges:[string,string][];ids:string[];lengths:number[];sentToRust:boolean};
const sidebarFamilyEdgeCache=new Map<string,SidebarFamilyEdgeCacheEntry>();
const sidebarFamilyRefIds=new WeakMap<object,number>();
let sidebarFamilyRefSeq=0;
let sidebarFamilyKeySeq=0;
export function resetThreadSourcesCache(){threadSourcesCache.clear();mergedThreadsMemo.clear();sidebarFamilyEdgeCache.clear();resetDesktopSidebarCache();}
const DEFAULT_THREAD_SOURCE_BUDGET_MS=Number(process.env.CODEX_MOBILE_CONTROL_SOURCE_BUDGET_MS)>0?Number(process.env.CODEX_MOBILE_CONTROL_SOURCE_BUDGET_MS):400;

export type ThreadSourcesOverride={
  budgetMs?:number;
  desktop?:()=>Promise<Awaited<ReturnType<typeof desktopSidebar>>>;
  codexIndex?:(knownThreads:any[],archived:ReadonlySet<string>)=>Promise<ThreadRecord[]>;
  deepseek?:()=>Promise<{thread:ThreadRecord}[]>;
  zcode?:()=>Promise<{thread:ThreadRecord}[]>;
  claude?:()=>Promise<{thread:ThreadRecord}[]>;
  onBackgroundReady?:(source:string)=>void;
  /** Merge only these conversations' families: each root, the ancestors above
   * it and its descendant subagents (native `subagent` links, desktop
   * thread_spawn edges and cross-harness `linkedTask` children). Sources are
   * read and reported as for the full merge, so a refreshing source still
   * reads as refreshing; only the merged rows narrow and the merged-list memo
   * is bypassed. */
  family?:{roots:Iterable<string>;linkedTask?:(id:string)=>{parentId:string}|undefined};
};

/** Families are computed by cmc-read (`sidebar_family`): TS sends only
 * compact [child,parent] edges, never whole sessions, and the worker caches
 * the built graph under a per-batch key so repeat polls over the same source
 * batch send just roots plus fresh linked edges. The key carries this
 * worker's threadId because the Rust graph cache is shared process-wide. */
const MAX_SIDEBAR_FAMILY_EDGE_CACHE=4;
function sidebarFamilyCacheKey(sourceRefs:readonly unknown[]):string|undefined{
  const parts:string[]=[];
  for(const ref of sourceRefs){
    if(!ref||typeof ref!=='object')return undefined;
    let id=sidebarFamilyRefIds.get(ref);
    if(id===undefined){id=++sidebarFamilyRefSeq;sidebarFamilyRefIds.set(ref,id);}
    parts.push(String(id));
  }
  return parts.join(':');
}
function buildSidebarFamilyEdges(
  groups:readonly (readonly ThreadRecord[])[],
  desktopRows:readonly Record<string,unknown>[],
):{edges:[string,string][];ids:string[]}|undefined{
  const ids=new Set<string>();
  const edges:[string,string][]=[];
  const connect=(id:string,parentId:unknown)=>{
    if(!parentId||parentId===id)return true;
    if(typeof parentId!=='string')return false;
    edges.push([id,parentId]);
    return true;
  };
  for(const group of groups)for(const thread of group){
    const id=thread.id;
    if(typeof id!=='string')return undefined;
    ids.add(id);
    if(!connect(id,thread.subagent?.parentThreadId))return undefined;
  }
  for(const row of desktopRows){
    const id=String(row.id);
    ids.add(id);
    if(!connect(id,subagentMetadata(row)?.parentThreadId))return undefined;
  }
  return {edges,ids:[...ids]};
}
async function resolveThreadFamilyIds(
  roots:Iterable<string>,
  groups:readonly (readonly ThreadRecord[])[],
  desktopRows:readonly Record<string,unknown>[],
  linkedTask:((id:string)=>{parentId:string}|undefined)|undefined,
  sourceRefs:readonly unknown[],
):Promise<Set<string>>{
  const rootsArr=[...roots];
  const lengths=[...groups.map(group=>group.length),desktopRows.length];
  const cacheKey=sidebarFamilyCacheKey(sourceRefs);
  let entry=cacheKey?sidebarFamilyEdgeCache.get(cacheKey):undefined;
  if(entry&&(entry.lengths.length!==lengths.length||entry.lengths.some((length,index)=>length!==lengths[index])))entry=undefined;
  if(!entry){
    const built=buildSidebarFamilyEdges(groups,desktopRows);
    if(!built)throw Error('会话家族读取失败');
    entry={rustKey:`sidebar-family-${threadId}-${++sidebarFamilyKeySeq}`,edges:built.edges,ids:built.ids,lengths,sentToRust:false};
    if(cacheKey){
      sidebarFamilyEdgeCache.delete(cacheKey);sidebarFamilyEdgeCache.set(cacheKey,entry);
      while(sidebarFamilyEdgeCache.size>MAX_SIDEBAR_FAMILY_EDGE_CACHE)sidebarFamilyEdgeCache.delete(sidebarFamilyEdgeCache.keys().next().value!);
    }
  }else if(cacheKey){
    sidebarFamilyEdgeCache.delete(cacheKey);sidebarFamilyEdgeCache.set(cacheKey,entry);
  }
  // Linked relations stay per-request: the callback (and the data behind
  // it) may change while every source batch keeps its reference.
  const linkedEdges:[string,string][]=[];
  if(linkedTask)for(const id of entry.ids){
    const parentId=linkedTask(id)?.parentId;
    if(!parentId)continue;
    if(typeof parentId!=='string')throw Error('会话家族读取失败');
    if(parentId!==id)linkedEdges.push([id,parentId]);
  }
  const valid=(value:unknown):string[]|undefined=>{
    if(!Array.isArray(value))return undefined;
    const ids=new Set<string>();
    for(const id of value){if(typeof id!=='string')return undefined;ids.add(id);}
    for(const root of rootsArr)if(!ids.has(root))return undefined;
    return [...ids];
  };
  const base={roots:rootsArr,key:entry.rustKey,linked:linkedEdges};
  let reply:unknown=await rustRead('sidebar_family',entry.sentToRust?base:{...base,edges:entry.edges}).catch(()=>undefined);
  // Only an explicit key-only cache miss resends the edges, exactly once;
  // transport errors and malformed replies are never retried here.
  const cacheMiss=typeof reply==='object'&&reply!==null&&!Array.isArray(reply)&&(reply as {cacheMiss?:unknown}).cacheMiss===true;
  if(entry.sentToRust&&cacheMiss)reply=await rustRead('sidebar_family',{...base,edges:entry.edges}).catch(()=>undefined);
  const result=valid(reply);
  if(!result)throw Error('会话家族读取失败');
  entry.sentToRust=true;return new Set(result);
}

type CodexSessionIndexEntry = {
  id?: string;
  thread_name?: string;
  updated_at?: string;
};

type CodexSessionMeta = {
  source?:unknown;
  agent_nickname?:string;
  agent_role?:string;
  agent_path?:string;
  id?: string;
  timestamp?: string;
  cwd?: string;
};

const MAX_INDEXED_THREADS = 300;
const EMPTY_DESKTOP_SNAPSHOT={pinned:[] as string[],threads:[] as any[],projects:[] as any[],archived:[] as string[],threadsLoaded:false,pinsAuthoritative:false};
// Disabled native agents must share one reference; a fresh [] per call made the
// merged-thread memo miss on every sidebar poll.
const EMPTY_NATIVE_THREADS:{thread:ThreadRecord}[]=[];
const sameSubagent=(a:unknown,b:unknown)=>a===b||JSON.stringify(a??null)===JSON.stringify(b??null);
function sameThreadSnapshot(a:ThreadRecord|undefined,b:ThreadRecord|undefined):boolean{
  if(a===b)return true;
  if(!a||!b)return false;
  return a.id===b.id&&a.title===b.title&&a.goal===b.goal&&a.status===b.status
    &&a.projectPath===b.projectPath&&a.createdAt===b.createdAt&&a.updatedAt===b.updatedAt
    &&sameSubagent(a.subagent,b.subagent);
}
/** Source refresh replaces its array every TTL even when nothing changed.
 * Keeping the previous reference lets mergedThreadsMemo survive the poll and
 * avoids waking clients with a thread.read-state.changed that has no changes. */
function sameThreadSnapshots(a:readonly {thread:ThreadRecord}[]|undefined,b:readonly {thread:ThreadRecord}[]|undefined):boolean{
  if(a===b)return true;
  if(!a||!b||a.length!==b.length)return false;
  for(let index=0;index<a.length;index++)if(!sameThreadSnapshot(a[index].thread,b[index].thread))return false;
  return true;
}
function sameCodexIndex(a:ThreadRecord[]|undefined,b:ThreadRecord[]|undefined):boolean{
  if(a===b)return true;
  if(!a||!b||a.length!==b.length)return false;
  for(let index=0;index<a.length;index++)if(!sameThreadSnapshot(a[index],b[index]))return false;
  return true;
}
function sameDesktopSnapshot(a:any,b:any):boolean{
  if(a===b)return true;
  if(!a||!b)return false;
  if(a.threadsLoaded!==b.threadsLoaded||a.pinsAuthoritative!==b.pinsAuthoritative)return false;
  for(const key of ['pinned','archived'] as const){
    const left=a[key],right=b[key];
    if(left===right)continue;
    if(!Array.isArray(left)||!Array.isArray(right)||left.length!==right.length)return false;
    for(let index=0;index<left.length;index++)if(left[index]!==right[index])return false;
  }
  const leftThreads=a.threads,rightThreads=b.threads;
  if(leftThreads===rightThreads)return true;
  if(!Array.isArray(leftThreads)||!Array.isArray(rightThreads)||leftThreads.length!==rightThreads.length)return false;
  for(let index=0;index<leftThreads.length;index++){
    const left=leftThreads[index],right=rightThreads[index];
    if(left===right)continue;
    if(!left||!right||typeof left!=='object'||typeof right!=='object')return false;
    const keys=Object.keys(left);
    if(keys.length!==Object.keys(right).length)return false;
    for(const field of keys){
      if(!Object.prototype.hasOwnProperty.call(right,field))return false;
      const leftValue=left[field],rightValue=right[field];
      if(leftValue===rightValue)continue;
      if(leftValue&&rightValue&&typeof leftValue==='object'&&typeof rightValue==='object'&&isDeepStrictEqual(leftValue,rightValue))continue;
      return false;
    }
  }
  return true;
}
const memoStatus=(status:string)=>status==='fresh'||status==='stale'?'ready':status;

export async function listThreadsWithSources(
  storedThreads: ThreadRecord[],
  refresh = false,
  activeIds:string[]=[],
  nativeAgents:readonly ('claude'|'deepseek'|'zcode')[]=['claude','deepseek','zcode'],
  override:ThreadSourcesOverride={},
): Promise<{threads:ThreadRecord[];sourceStates:Record<string,SourceState>}> {
  const budgetMs=override.budgetMs??DEFAULT_THREAD_SOURCE_BUDGET_MS;
  if (refresh) {
    fileInventories.delete(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'));
    indexedThreadsCache.clear();
  }
  const sourceStates:Record<string,SourceState>={};
  // The outer budget can return a partial view. Let the real read finish
  // and notify clients instead of caching an empty snapshot at that deadline.
  const desktopLoader=override.desktop??(()=>desktopSidebar());
  const stagesStartedAt=Date.now();
  const desktopPromise=threadSourcesCache.read('desktop',desktopLoader,{
      fallbackEmpty:EMPTY_DESKTOP_SNAPSHOT,
      budgetMs,
      // desktopSidebar owns file invalidation. A second TTL here hides pin edits.
      ttlMs:!override.desktop||refresh?0:2000,
      force:refresh,
      reuse:sameDesktopSnapshot,
      onSettled:()=>override.onBackgroundReady?.('codex'),
    });
  const indexLoader=override.codexIndex??((known,archived)=>listCodexIndexedThreads(known,archived));
  // The index depends only on the desktop snapshot (its threads and archived
  // set), so start it the moment desktop resolves and let it run alongside
  // the native sources instead of waiting for the slowest of them. Its wait
  // still ends at the caller's original deadline (stagesStartedAt+budgetMs):
  // the budget handed to the cache is what remains of it at start time, not a
  // second full window. Joining the same Promise.all below also subscribes to
  // this derived promise immediately, so a desktop/index rejection is never
  // unhandled even if a native source rejects first.
  const codexIndexPromise=desktopPromise.then(desktopRes=>threadSourcesCache.read(
    'codex-index',
    ()=>indexLoader(desktopRes.value.threads,new Set(desktopRes.value.archived)),
    {fallbackEmpty:[] as ThreadRecord[],budgetMs:Math.max(1,budgetMs-(Date.now()-stagesStartedAt)),ttlMs:refresh?0:2000,force:refresh,reuse:sameCodexIndex,onSettled:()=>override.onBackgroundReady?.('codex')},
  ));
  const [desktopRes,nativeDeepSeekRes,nativeZcodeRes,nativeClaudeRes,codexIndexRes]=await Promise.all([
    desktopPromise,
    nativeAgents.includes('deepseek')
      ?threadSourcesCache.read('deepseek',override.deepseek??(()=>deepseekNativeSessions.list()),{
          fallbackEmpty:[] as {thread:ThreadRecord}[],
          budgetMs,
          ttlMs:refresh?0:2000,
          force:refresh,
          reuse:sameThreadSnapshots,
          onSettled:()=>override.onBackgroundReady?.('deepseek'),
        })
      :Promise.resolve({value:EMPTY_NATIVE_THREADS,status:'fresh' as const} as BoundedSourceResult<{thread:ThreadRecord}[]>),
    nativeAgents.includes('zcode')
      ?threadSourcesCache.read('zcode',override.zcode??(()=>zcodeNativeSessions.list()),{
          fallbackEmpty:[] as {thread:ThreadRecord}[],
          budgetMs,
          ttlMs:refresh?0:2000,
          force:refresh,
          reuse:sameThreadSnapshots,
          onSettled:()=>override.onBackgroundReady?.('zcode'),
        })
      :Promise.resolve({value:EMPTY_NATIVE_THREADS,status:'fresh' as const} as BoundedSourceResult<{thread:ThreadRecord}[]>),
    nativeAgents.includes('claude')
      ?threadSourcesCache.read('claude',override.claude??(()=>claudeDesktopSessions.list()),{
          fallbackEmpty:[] as {thread:ThreadRecord}[],
          budgetMs,
          ttlMs:refresh?0:2000,
          force:refresh,
          reuse:sameThreadSnapshots,
          onSettled:()=>override.onBackgroundReady?.('claude'),
        })
      :Promise.resolve({value:EMPTY_NATIVE_THREADS,status:'fresh' as const} as BoundedSourceResult<{thread:ThreadRecord}[]>),
    codexIndexPromise,
  ]);

  const desktop=desktopRes.value;

  // Merge Codex desktop status (cold unavailable desktop leaves codex status refreshing unless index succeeded).
  const codexStatus=desktopRes.status==='fresh'||desktopRes.status==='stale'
    ?(desktop.threadsLoaded?desktopRes.status:(codexIndexRes.status==='fresh'?'stale':desktopRes.status))
    :desktopRes.status;
  sourceStates.codex={status:codexStatus,...(desktopRes.updatedAt?{updatedAt:desktopRes.updatedAt}:{}),...(desktopRes.error?{error:desktopRes.error}:{})};
  if(nativeAgents.includes('deepseek'))sourceStates.deepseek={status:nativeDeepSeekRes.status,...(nativeDeepSeekRes.updatedAt?{updatedAt:nativeDeepSeekRes.updatedAt}:{}),...(nativeDeepSeekRes.error?{error:nativeDeepSeekRes.error}:{})};
  if(nativeAgents.includes('zcode'))sourceStates.zcode={status:nativeZcodeRes.status,...(nativeZcodeRes.updatedAt?{updatedAt:nativeZcodeRes.updatedAt}:{}),...(nativeZcodeRes.error?{error:nativeZcodeRes.error}:{})};
  if(nativeAgents.includes('claude'))sourceStates.claude={status:nativeClaudeRes.status,...(nativeClaudeRes.updatedAt?{updatedAt:nativeClaudeRes.updatedAt}:{}),...(nativeClaudeRes.error?{error:nativeClaudeRes.error}:{})};

  const activeKey=activeIds.join('\0');
  const nativeKey=nativeAgents.join(',');
  const sourceSig=`${memoStatus(codexStatus)}|${memoStatus(sourceStates.deepseek?.status||'')}|${memoStatus(sourceStates.zcode?.status||'')}|${memoStatus(sourceStates.claude?.status||'')}`;
  const familyGroups=override.family
    ?[storedThreads,codexIndexRes.value,nativeDeepSeekRes.value.map(session=>session.thread),nativeZcodeRes.value.map(session=>session.thread),nativeClaudeRes.value.map(session=>session.thread)]
    :undefined;
  const familyIds=override.family&&familyGroups
    ?await resolveThreadFamilyIds(override.family.roots,familyGroups,desktop.threads,override.family.linkedTask,
      [storedThreads,codexIndexRes.value,nativeDeepSeekRes.value,nativeZcodeRes.value,nativeClaudeRes.value,desktopRes.value])
    :undefined;
  const memoKey=`${nativeKey}\0${activeKey}`;
  const memo=mergedThreadsMemo.get(memoKey);
  if(!refresh&&!familyIds&&memo
    &&memo.storedRef===storedThreads
    &&memo.activeKey===activeKey
    &&memo.nativeKey===nativeKey
    &&memo.desktopRef===desktopRes.value
    &&memo.codexIndexRef===codexIndexRes.value
    &&memo.deepseekRef===nativeDeepSeekRes.value
    &&memo.zcodeRef===nativeZcodeRes.value
    &&memo.claudeRef===nativeClaudeRes.value
    &&memo.sourceSig===sourceSig){
    // Refresh recency so alternating subsets keep their slots.
    mergedThreadsMemo.delete(memoKey);mergedThreadsMemo.set(memoKey,memo);
    return memo.result;
  }

  const indexedThreads=[...codexIndexRes.value];
  for(const session of nativeDeepSeekRes.value)indexedThreads.push(session.thread);
  for(const session of nativeZcodeRes.value)indexedThreads.push(session.thread);
  for(const session of nativeClaudeRes.value)indexedThreads.push(session.thread);
  const active=new Set(activeIds);
  const pinned=new Map<string,number>();
  desktop.pinned.forEach((id:string,index:number)=>{if(!pinned.has(id))pinned.set(id,index+1);});
  // Keep first-match title lookup and merged state in a single pass.
  const indexedById=new Map<string,ThreadRecord>();
  const merged = new Map<string, ThreadRecord>();
  for (const thread of indexedThreads) {
    if(familyIds&&!familyIds.has(thread.id))continue;
    if(!indexedById.has(thread.id))indexedById.set(thread.id,thread);
    merged.set(thread.id, thread);
  }
  const claudeAuthoritative=nativeAgents.includes('claude')&&(nativeClaudeRes.status==='fresh'||nativeClaudeRes.status==='stale');
  const deepseekAuthoritative=nativeAgents.includes('deepseek')&&(nativeDeepSeekRes.status==='fresh'||nativeDeepSeekRes.status==='stale');
  const zcodeAuthoritative=nativeAgents.includes('zcode')&&(nativeZcodeRes.status==='fresh'||nativeZcodeRes.status==='stale');

  for (const thread of storedThreads) {
    if (thread.ephemeral) continue;
    if(familyIds&&!familyIds.has(thread.id))continue;
    const indexed = merged.get(thread.id);
    // Only prune cached SQLite rows when that native index finished loaded; cold/slow
    // sources fall back to SQLite pre-cache so lists never drop existing entries.
    if(thread.id.startsWith('claude-desktop-')&&claudeAuthoritative&&!indexed&&!active.has(thread.id))continue;
    if(thread.id.startsWith('deepseek-')&&deepseekAuthoritative&&!indexed&&!active.has(thread.id)&&deepseekNativeSessions.isAliasedThread(thread.id))continue;
    if(thread.id.startsWith('zcode-')&&zcodeAuthoritative&&!indexed&&!active.has(thread.id)&&zcodeNativeSessions.isAliasedThread(thread.id))continue;
    merged.set(thread.id, {
      ...thread,
        goal:/^(deepseek|zcode)-/.test(thread.id)&&indexed?indexed.goal:thread.goal,
      ...(/^(deepseek|zcode|claude-desktop)-/.test(thread.id)&&indexed?{status:active.has(thread.id)?thread.status:indexed.status}:{}),
      subagent:thread.subagent??indexed?.subagent,
      projectPath: thread.projectPath || indexed?.projectPath,
      title: /^(deepseek|zcode|claude-desktop)-/.test(thread.id)&&indexed?indexed.title:meaningfulStoredTitle(thread.title) ? thread.title : indexed?.title ?? thread.title,
      createdAt: thread.id.startsWith('zcode-')&&indexed?indexed.createdAt:thread.createdAt || indexed?.createdAt || thread.updatedAt,
      updatedAt: thread.id.startsWith('zcode-')&&indexed&&!active.has(thread.id)?indexed.updatedAt:latestIso(thread.updatedAt, indexed?.updatedAt),
    });
  }
  for(const row of desktop.threads) {
    if(familyIds&&!familyIds.has(row.id))continue;
    const existing=merged.get(row.id);
    const subagent=subagentMetadata(row)??existing?.subagent;
    const empty=row.has_user_event===0&&Number(row.tokens_used||0)===0&&!row.first_user_message?.trim()&&!row.name?.trim()&&!row.title?.trim()&&!subagent;
    // A thread/start placeholder is not an openable conversation yet. Remove
    // it from every merged source, while retaining active creation and user pins.
    if(empty&&!active.has(row.id)&&!pinned.has(row.id)&&!(!desktop.pinsAuthoritative&&row.is_pinned)){
      merged.delete(row.id);continue;
    }
    const recency=Number(row.recency_at_ms||row.updated_at_ms||row.created_at_ms)||0;
    merged.set(row.id,{
      id:row.id,title:row.name?.trim() || (subagent?(subagent.task||subagent.nickname||subagent.role||'子代理'):indexedById.get(row.id)?.title || row.title?.trim().slice(0,160) || (meaningfulStoredTitle(existing?.title??'')?existing?.title:undefined) || row.first_user_message?.trim().slice(0,100)) || '未命名会话',
      ...(subagent?{subagent}:{}),
      projectPath:row.cwd,status:existing?.status||'idle',
      ...(existing?.source?{source:existing.source}:{}),
      createdAt:new Date(Number(row.created_at_ms)||recency).toISOString(),updatedAt:new Date(recency).toISOString(),
      pinnedIndex:pinned.get(row.id)??(!desktop.pinsAuthoritative&&row.is_pinned?desktop.pinned.length+Number(row.section_position||0)+1:undefined),
    });
  }
  for(const id of desktop.archived)merged.delete(id);
  const present=desktop.threadsLoaded?new Set(desktop.threads.map((row:any)=>row.id)):undefined;
  const staleCutoff=Date.now()-120000;
  const threads:ThreadRecord[]=[];
  for(const [id,thread] of merged){
    if(present&&/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)&&!present.has(id)&&!active.has(id)&&thread.source!=='localCodex'&&Date.parse(thread.createdAt||thread.updatedAt)<staleCutoff){
      continue;
    }
    let nextThread=thread;
    const cleanedTitle=visibleThreadTitle(thread.title);
    const nextPin=pinned.has(id)?pinned.get(id):(desktop.pinsAuthoritative&&threadAgent(id)==='codex'?undefined:thread.pinnedIndex);
    if(cleanedTitle!==thread.title||nextPin!==thread.pinnedIndex){
      nextThread={...thread,title:cleanedTitle};
      if(nextPin===undefined)delete nextThread.pinnedIndex;
      else nextThread.pinnedIndex=nextPin;
    }
    threads.push(nextThread);
  }
  threads.sort((a,b)=>(b.updatedAt<a.updatedAt?-1:b.updatedAt>a.updatedAt?1:0));

  const result={threads,sourceStates};
  if(!refresh&&!familyIds){
    mergedThreadsMemo.delete(memoKey);
    mergedThreadsMemo.set(memoKey,{
      storedRef:storedThreads,
      activeKey,
      nativeKey,
      desktopRef:desktopRes.value,
      codexIndexRef:codexIndexRes.value,
      deepseekRef:nativeDeepSeekRes.value,
      zcodeRef:nativeZcodeRes.value,
      claudeRef:nativeClaudeRes.value,
      sourceSig,
      result,
    });
    while(mergedThreadsMemo.size>MAX_MERGED_THREAD_MEMOS)mergedThreadsMemo.delete(mergedThreadsMemo.keys().next().value!);
  }
  return result;
}

export async function listThreadsWithCodexHistory(storedThreads: ThreadRecord[], refresh = false, activeIds:string[]=[],nativeAgents:readonly ('claude'|'deepseek'|'zcode')[]=['claude','deepseek','zcode']): Promise<ThreadRecord[]> {
  return (await listThreadsWithSources(storedThreads,refresh,activeIds,nativeAgents)).threads;
}

export function visibleThreadTitle(input:string):string {
  const text=input.trim();
  if(/^<heartbeat\b/i.test(text)) {
    const instructions=/<instructions>\s*([^<]+)/i.exec(text)?.[1]?.trim().split('\n')[0];
    return instructions?.slice(0,100)||'定时任务';
  }
  return isInjectedContext(text)?'未命名会话':text;
}

type HistoryCache = {file:string;size:number;mtime:number;line:number;tail:string;tailStart?:number;limit:number;turns?:number;window?:{offset:number;line:number};omittedThrough:number;events:GatewayEvent[];transcript:GatewayEvent[];fallback:GatewayEvent[];hasResponse:boolean;lifecycle?:GatewayEvent;usage?:{info:Record<string,unknown>;updatedAt:string}};
const historyCache=new Map<string,HistoryCache>();
const historyReads=new Map<string,Promise<GatewayEvent[]>>();
const completionCache=new Map<string,{size:number;mtime:number;ctime:number;ino:number;completedAt:number|undefined}>();
export async function invalidateCodexHistory(threadId:string):Promise<void>{
  if(isMainThread)return historyWorkerCall('invalidateCodexHistory',[threadId]);
  await Promise.allSettled([...historyReads].filter(([key])=>key.startsWith(threadId+':')).map(([,read])=>read));
  for(const file of historyCache.keys())if(path.basename(file).includes(threadId))historyCache.delete(file);
  for(const file of completionCache.keys())if(path.basename(file).includes(threadId))completionCache.delete(file);
}
// Completion and token reads share the same durable archive projection.
async function indexedArchiveCompletion(file:string):Promise<number|undefined>{
  const resolved=await fs.realpath(file);
  const archive=await readArchiveMetadata(resolved);
  if(archive)return archive.completion===null?undefined:Date.parse(archive.completion)||0;
  // Cache miss or transport fault only (archive_cache itself still scans
  // when its DB is locked): reuse the archives projection op, whose null
  // row is a damaged archive. Only the completion stamp crosses back.
  const rows=await rustRead<({completion:string|null}|null)[]>('archives',{files:[file]}).catch(()=>undefined);
  const projection=Array.isArray(rows)&&rows.length===1?rows[0]:undefined;
  if(!projection||(projection.completion!==null&&typeof projection.completion!=='string'))throw Error('会话完成状态不可用');
  return projection.completion===null?undefined:Date.parse(projection.completion)||0;
}
async function readCompletionFromFiles(files:string[]):Promise<number>{
  for(const file of files.slice(-2).reverse()){
    const stat=await fs.stat(file).catch(()=>null);
    if(!stat)continue;
    const cached=completionCache.get(file);
    if(cached&&cached.size===stat.size&&cached.mtime===stat.mtimeMs&&cached.ctime===stat.ctimeMs&&cached.ino===stat.ino){if(cached.completedAt!==undefined)return cached.completedAt;continue;}
    let completedAt:number|undefined;
    if(file.endsWith('.jsonl.zst')){
      completedAt=await indexedArchiveCompletion(file);
    }else{
      // String (incl. "") is a defined lifecycle result, null advances
      // as undefined; anything else is a Rust fault: throw uncached.
      const stamp=await rustRead<string|null>('completion',{file,size:stat.size}).catch(()=>undefined);
      if(typeof stamp!=='string'&&stamp!==null)throw Error('会话完成状态不可用');
      completedAt=stamp===null?undefined:Date.parse(stamp)||0;
    }
    completionCache.set(file,{size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs,ino:stat.ino,completedAt});
    if(completionCache.size>4000)completionCache.delete(completionCache.keys().next().value!);
    if(completedAt!==undefined)return completedAt;
  }
  return 0;
}

// Completion identity comes from lifecycle timestamps, never title/sidebar updates.
export async function readCodexThreadCompletion(threadId:string):Promise<number> {
  if(threadId.startsWith('zcode-')){
    return (await zcodeNativeSessions.list()).find(session=>session.thread.id===threadId)?.completedAt||0;
  }
  if(threadId.startsWith('deepseek-')){
    const session=(await deepseekNativeSessions.list()).find(session=>session.thread.id===threadId);
    const latest=session?.events.slice().reverse().find(event=>event.type==='turn.started'||event.type==='turn.completed');
    return latest?.type==='turn.completed'&&latest.status==='completed'?Date.parse(latest.createdAt||'')||0:0;
  }
  // Other harnesses publish their completion watermarks to the gateway.
  // Their IDs do not identify a Codex rollout, even when they contain a UUID.
  if(threadAgent(threadId)!=='codex')return 0;
  if(isMainThread)return metadataWorkerCall('readCodexThreadCompletion',[threadId]);
  const files=await findSessionFiles(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),threadId);
  return readCompletionFromFiles(files);
}

const threadCompletionFileIndexCache=new WeakMap<string[],{byUuid:Map<string,string[]>;basenames:string[]}>();
export async function readCodexThreadCompletions(threadIds:readonly string[]):Promise<Record<string,number>> {
  const unique=[...new Set(threadIds)].filter(Boolean);
  const out:Record<string,number>={};
  if(!unique.length)return out;
  const zcodeIds:string[]=[];
  const deepseekIds:string[]=[];
  const codexIds:string[]=[];
  for(const id of unique){
    if(id.startsWith('zcode-'))zcodeIds.push(id);
    else if(id.startsWith('deepseek-'))deepseekIds.push(id);
    else if(threadAgent(id)==='codex')codexIds.push(id);
    else out[id]=0;
  }
  if(isMainThread){
    const tasks:Promise<void>[]=[];
    if(zcodeIds.length){
      tasks.push(zcodeNativeSessions.list().then(list=>{
        const byId=new Map(list.map(s=>[s.thread.id,s.completedAt||0]));
        for(const id of zcodeIds)out[id]=byId.get(id)??0;
      }).catch(()=>{for(const id of zcodeIds)out[id]=0;}));
    }
    if(deepseekIds.length){
      tasks.push(deepseekNativeSessions.list().then(list=>{
        const byId=new Map<string,number>();
        for(const s of list){
          const latest=s.events.slice().reverse().find(event=>event.type==='turn.started'||event.type==='turn.completed');
          byId.set(s.thread.id,latest?.type==='turn.completed'&&latest.status==='completed'?Date.parse(latest.createdAt||'')||0:0);
        }
        for(const id of deepseekIds)out[id]=byId.get(id)??0;
      }).catch(()=>{for(const id of deepseekIds)out[id]=0;}));
    }
    for(let i=0;i<codexIds.length;i+=512){
      const chunk=codexIds.slice(i,i+512);
      tasks.push(metadataWorkerCall<Record<string,number>>('readCodexThreadCompletions',[chunk]).then(res=>{
        Object.assign(out,res);
      }).catch(()=>{for(const id of chunk)out[id]=0;}));
    }
    await Promise.all(tasks);
    return out;
  }
  if(!codexIds.length)return out;
  const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const allFiles=await listSessionFiles(path.join(home,'sessions'));
  // listSessionFiles returns the same array while its inventory is cached;
  // reuse the index built from that exact array instead of rebuilding it
  // (and rescanning basenames on every miss) per completions read.
  let fileIndex=threadCompletionFileIndexCache.get(allFiles);
  if(!fileIndex){
    const byUuid=new Map<string,string[]>();
    const basenames:string[]=[];
    for(const file of allFiles){
      const basename=path.basename(file);
      basenames.push(basename);
      const uuid=rolloutThreadId.exec(basename)?.[0]?.toLowerCase();
      if(uuid){
        let list=byUuid.get(uuid);
        if(!list){list=[];byUuid.set(uuid,list);}
        list.push(file);
      }
    }
    fileIndex={byUuid,basenames};
    threadCompletionFileIndexCache.set(allFiles,fileIndex);
  }
  const {byUuid,basenames}=fileIndex;
  const resolveMatches=async(id:string):Promise<string[]>=>{
    let matches=byUuid.get(id.toLowerCase());
    if(!matches){
      matches=[];
      for(let i=0;i<allFiles.length;i++)if(basenames[i].includes(id))matches.push(allFiles[i]);
    }
    if(matches.length<=1)return matches;
    const dated=await Promise.all(matches.map(async file=>({file,mtime:(await fs.stat(file).catch(()=>null))?.mtimeMs??0})));
    return dated.sort((a,b)=>a.mtime-b.mtime).map(row=>row.file);
  };
  type CompletionStat={size:number;mtimeMs:number;ctimeMs:number;ino:number};
  type PendingFile={file:string;stat:CompletionStat;ids:string[]};
  type CompletionState={files:string[];index:number};
  const states=new Map<string,CompletionState>();
  for(let i=0;i<codexIds.length;i+=16){
    const batch=codexIds.slice(i,i+16);
    const resolved=await Promise.all(batch.map(async id=>{
      try{return [id,await resolveMatches(id)] as const;}
      catch{return [id,undefined] as const;}
    }));
    for(const [id,files] of resolved){
      if(!files?.length){out[id]=0;continue;}
      // Preserve readCompletionFromFiles' newest-first scan of at most two files.
      states.set(id,{files:files.slice(-2).reverse(),index:0});
    }
  }
  const advance=(id:string,state:CompletionState)=>{
    state.index++;
    if(state.index>=state.files.length){out[id]=0;states.delete(id);}
  };
  while(states.size){
    const stats=new Map<string,CompletionStat|null>();
    const plain=new Map<string,PendingFile>();
    const compressed=new Map<string,PendingFile>();
    for(const [id,state] of states){
      const file=state.files[state.index];
      let stat=stats.get(file);
      if(stat===undefined){
        const found=await fs.stat(file).catch(()=>null);
        stat=found?{size:found.size,mtimeMs:found.mtimeMs,ctimeMs:found.ctimeMs,ino:found.ino}:null;
        stats.set(file,stat);
      }
      if(!stat){advance(id,state);continue;}
      const cached=completionCache.get(file);
      if(cached&&cached.size===stat.size&&cached.mtime===stat.mtimeMs&&cached.ctime===stat.ctimeMs&&cached.ino===stat.ino){
        if(cached.completedAt!==undefined){out[id]=cached.completedAt;states.delete(id);}
        else advance(id,state);
        continue;
      }
      const groups=file.endsWith('.jsonl.zst')?compressed:plain;
      let group=groups.get(file);
      if(!group){group={file,stat,ids:[]};groups.set(file,group);}
      group.ids.push(id);
    }
    const plainFiles=[...plain.values()];
    for(let i=0;i<plainFiles.length;i+=64){
      const chunk=plainFiles.slice(i,i+64);
      // String (incl. "") is defined, null advances as undefined, false
      // is the per-file `failed` branch below (uncached); a missing or
      // malformed batch is a transport fault: throw before caching any.
      const rust=await rustRead<(string|null|false)[]>('completion',{files:chunk.map(({file,stat})=>({file,size:stat.size}))}).catch(()=>undefined);
      if(!Array.isArray(rust)||rust.length!==chunk.length||rust.some(raw=>typeof raw!=='string'&&raw!==null&&raw!==false))throw Error('会话完成状态不可用');
      for(let j=0;j<chunk.length;j++){
        const {file,stat,ids}=chunk[j],raw=rust[j];
        let completedAt:number|undefined,failed=false;
        if(typeof raw==='string')completedAt=Date.parse(raw)||0;
        else if(raw===null)completedAt=undefined;
        else failed=true;
        if(failed){for(const id of ids){out[id]=0;states.delete(id);}continue;}
        completionCache.set(file,{size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs,ino:stat.ino,completedAt});
        if(completionCache.size>4000)completionCache.delete(completionCache.keys().next().value!);
        for(const id of ids){
          if(completedAt!==undefined){out[id]=completedAt;states.delete(id);}
          else{const state=states.get(id);if(state)advance(id,state);}
        }
      }
    }
    const compressedFiles=[...compressed.values()];
    for(let i=0;i<compressedFiles.length;i+=16){
      await Promise.all(compressedFiles.slice(i,i+16).map(async ({file,stat,ids})=>{
        let completedAt:number|undefined;
        try{completedAt=await indexedArchiveCompletion(file);}
        catch{for(const id of ids){out[id]=0;states.delete(id);}return;}
        completionCache.set(file,{size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs,ino:stat.ino,completedAt});
        if(completionCache.size>4000)completionCache.delete(completionCache.keys().next().value!);
        for(const id of ids){
          if(completedAt!==undefined){out[id]=completedAt;states.delete(id);}
          else{const state=states.get(id);if(state)advance(id,state);}
        }
      }));
    }
  }
  return out;
}
// Search only recent text; a cold search must not parse entire multi-gigabyte rollouts.
export async function readRecentSearchEvents(threadId:string,signal?:AbortSignal):Promise<GatewayEvent[]> {
  if(threadId.startsWith('claude-desktop-'))return (await claudeDesktopSessions.read(threadId,{recentSearch:true}))?.events||[];
  if(threadId.startsWith('zcode-'))return zcodeNativeSessions.recentSearchEvents(threadId);
  if(isMainThread&&threadId.startsWith('antigravity-'))return historyWorkerCall('readRecentSearchEvents',[threadId],'interactive',signal);
  if(threadId.startsWith('antigravity-'))return agyDesktopSessions.recentSearchEvents(threadId);
  if(isMainThread&&!threadId.startsWith('deepseek-'))return historyWorkerCall('readRecentSearchEvents',[threadId],'interactive',signal);
  if(threadId.startsWith('deepseek-'))return deepseekNativeSessions.recentSearchEvents(threadId,signal);
  const files=await findSessionFiles(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),threadId);
  const events:GatewayEvent[]=[];
  for(const file of files.slice(-2)){
    // Rust covers plain and .zst (validated frames) and returns slim parsed
    // rows directly (unparseable lines skipped, the 256 KiB cap enforced on
    // the original line in UTF-16 units); a malformed reply is a fault,
    // never an empty result.
    const candidates=await rustRead<unknown>('history',{kind:'recent_search',file}).catch(()=>undefined);
    if(!Array.isArray(candidates))throw Error('历史读取失败');
    for(const candidate of candidates){
      if(!readRecord(candidate))throw Error('历史读取失败');
      const event=eventFromCodexSessionLine('',threadId,candidate);
      if(event?.type==='user.message'||event?.type==='message.delta')events.push(event);
    }
  }
  return events;
}
// The durable family can also contain delegated Desktop threads whose
// native source is "vscode". Resolve those alongside the native children,
// without inferring a parent from the Desktop index.
export async function readCodexUsageBatch(ids:string[],paths:(string|undefined)[]){
  const unresolved=ids.filter((id,i)=>!paths[i]);
  const indexed:Map<string,string>=unresolved.length?await desktopThreadRollouts([...new Set(unresolved)]):new Map();
  const files=ids.map((id,i)=>paths[i]||indexed.get(id));
  const rows=await readTokenSnapshots(files.filter((file):file is string=>!!file));
  return files.map(file=>file?rows.get(file):undefined);
}
export async function readCodexThreadUsage(threadId:string){
  if(isMainThread)return metadataWorkerCall<import('./codexTokenUsage.js').TokenSnapshot|null>('readCodexThreadUsage',[threadId]);
  // The desktop index points at the current rollout. Routine quota polling must
  // not walk every active and archived conversation directory to find one file.
  const indexed=await desktopThreadRollout(threadId);
  if(indexed){
    const current=await readTokenSnapshot(indexed).catch(error=>{
      if(error?.code==='ENOENT')return null;
      throw error;
    });
    if(current)return current;
  }
  const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const files=[...await findSessionFiles(home,threadId),
    ...(await listSessionFiles(path.join(home,'archived_sessions'))).filter(file=>path.basename(file).includes(threadId))];
  const remaining=indexed?files.filter(file=>canonicalRollout(file)!==canonicalRollout(indexed)):files;
  const snapshots=await readTokenSnapshots(remaining);
  return [...snapshots.values()].filter(value=>value!==null).sort((a,b)=>Date.parse(b.observedAt||b.updatedAt)-Date.parse(a.observedAt||a.updatedAt))[0]??null;
}
export function readCodexThreadEvents(threadId:string, count?:number,priority:'interactive'|'background'='interactive',signal?:AbortSignal):Promise<GatewayEvent[]> {
  if(threadId.startsWith('claude-desktop-'))return claudeDesktopSessions.read(threadId,count?{count}:undefined).then(session=>session?.events||[]);
  if(threadId.startsWith('zcode-'))return zcodeNativeSessions.read(threadId,count!==undefined?{count}:undefined).then(session=>count?session?.events.slice(-count)||[]:session?.events||[]);
  if(isMainThread&&threadId.startsWith('antigravity-'))return historyWorkerCall('readCodexThreadEvents',[threadId,count],priority,signal);
  if(threadId.startsWith('antigravity-'))return agyDesktopSessions.readAsync(threadId,count).then(session=>session?.events||[]);
  if(isMainThread&&!threadId.startsWith('deepseek-'))return historyWorkerCall('readCodexThreadEvents',[threadId,count],priority,signal);
  if(threadId.startsWith('deepseek-'))return deepseekNativeSessions.read(threadId).then(session=>count?session?.events.slice(-count)||[]:session?.events||[]);
  const key=threadId+':'+(count??'default');
  const pending=historyReads.get(key);if(pending)return pending;
  const read=readHistory(threadId,count).finally(()=>historyReads.delete(key));historyReads.set(key,read);return read;
}
// Async questions live within the latest turn. Expand only when the retained
// window omitted that turn's beginning, including after multiple steer messages.
// pendingDesktopQuestions reacts only to turn boundaries, approval requests,
// resolutions, and user messages carrying a questionReplyId, so returning
// anything else would only make the worker serialize tool/message payloads
// (including plain user texts and attachments) the callers discard.
const questionEventsOnly=(events:GatewayEvent[]):GatewayEvent[]=>events.filter(event=>
  event.type==='turn.started'||event.type==='turn.completed'||event.type==='approval.requested'||event.type==='approval.resolved'
  ||(event.type==='user.message'&&Boolean(event.questionReplyId)));

// Questions use call IDs, not history line numbers. The Rust approval probe
// reads complete records backwards to the current turn without indexing the
// prefix or parsing tool/image payloads; this converts its candidate lines.
function questionEventsFromLines(lines:string[],threadId:string):GatewayEvent[]{
  const events:GatewayEvent[]=[];
  for(const line of lines){
    let row;try{row=JSON.parse(line);}catch{continue;}
    const event=eventFromCodexSessionLine(line,threadId,row);
    if(!event||!questionEventsOnly([event]).length)continue;
    events.push({...event,createdAt:row.timestamp});
    if(event.type==='turn.started')break;
  }
  return events.reverse();
}
async function recentQuestionTurn(file:string,threadId:string):Promise<GatewayEvent[]|undefined>{
  const lines=await recentQuestionLines(file);
  // null (uncertain/over-window/over-bound) and undefined (fault) are both
  // non-determined, never an empty result: the caller falls back to Rust
  // history reads. Stat once so a moved file still surfaces as ENOENT.
  if(lines===null||lines===undefined){await fs.stat(file);return;}
  return questionEventsFromLines(lines,threadId);
}
// Concurrent polls for one thread share a single probe/fallback.
const pendingQuestionPolls=new Map<string,Promise<GatewayEvent[]>>();
export async function readCodexQuestionEvents(threadId:string):Promise<GatewayEvent[]> {
  if(isMainThread&&!/^(deepseek|zcode)-/.test(threadId)){
    const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
    const pollKey=home+'\0'+threadId;
    const pending=pendingQuestionPolls.get(pollKey);if(pending)return pending;
    const work=(async():Promise<GatewayEvent[]>=>{
      try{
        const lines=await recentQuestionLinesForThread(home,threadId);
        if(lines)return questionEventsFromLines(lines,threadId);
      }catch{/* non-determined: keep the original full worker read */}
      return metadataWorkerCall('readCodexQuestionEvents',[threadId]);
    })();
    pendingQuestionPolls.set(pollKey,work);
    return work.finally(()=>{if(pendingQuestionPolls.get(pollKey)===work)pendingQuestionPolls.delete(pollKey);});
  }
  if(/^(deepseek|zcode)-/.test(threadId))return readCodexThreadEvents(threadId);
  const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const files=await findSessionFiles(home,threadId);
  const latest=files.at(-1);
  if(!latest)return [];
  let latestFile=latest;
  const compressedQuestionTurn=async(file:string):Promise<GatewayEvent[]>=>{
    const recent=await recentQuestionTurn(file,threadId).catch(()=>undefined);
    return recent??readCodexThreadEvents(threadId).then(questionEventsOnly);
  };
  if(latestFile.endsWith('.jsonl.zst'))return compressedQuestionTurn(latestFile);
  const recent=await recentQuestionTurn(latestFile,threadId).catch(async error=>{
    if(error.code!=='ENOENT')throw error;
    const moved=(await findSessionFiles(home,threadId)).at(-1);
    if(!moved)return [];
    if(moved.endsWith('.jsonl.zst'))return compressedQuestionTurn(moved);
    // If this probe is also non-determined, the history fallback below must
    // read the moved file and judge its cursor, not the stale path.
    latestFile=moved;
    return recentQuestionTurn(moved,threadId);
  });
  if(recent)return recent;
  const latestTurnStart=(events:GatewayEvent[]):number|undefined=>{
    const start=events.slice().reverse().find(event=>event.type==='turn.started');
    if(!start?.eventId)return undefined;
    const prefix=`history:${threadId}:${path.basename(canonicalRollout(latestFile))}:`;
    if(!start.eventId.startsWith(prefix))return undefined;
    const line=Number(start.eventId.slice(prefix.length));
    return Number.isSafeInteger(line)?line:undefined;
  };
  // An events read may already have built the append cursor for this file.
  // Reuse it at its retained limit/turns when the latest turn still starts
  // inside the retained window (line past omittedThrough, so nothing at or
  // after the turn start was trimmed from any category). Escalating turns
  // here would discard that cursor and rescan the rollout prefix, and the
  // turns-trimmed replacement would then shrink later events reads.
  const warm=historyCache.get(latestFile);
  if(warm){
    const events=await readHistoryFile(latestFile,threadId,warm.limit,warm.turns);
    const startLine=latestTurnStart(events),cache=historyCache.get(latestFile);
    if(startLine!==undefined&&cache&&startLine>cache.omittedThrough)return questionEventsOnly(events);
  }
  for(let turns=1;turns<=1024;turns*=2){
    const events=await readHistoryFile(latestFile,threadId,Math.max(600,turns*4),turns+1);
    const startLine=latestTurnStart(events),cache=historyCache.get(latestFile);
    if(startLine!==undefined&&cache&&startLine>cache.omittedThrough)return questionEventsOnly(events);
    if(events.filter(event=>event.type==='user.message').length<turns+1)break;
  }
  return readCodexThreadEvents(threadId).then(questionEventsOnly);
}
export function selectConversationTurns(events:GatewayEvent[],turns:number):GatewayEvent[] {
  let remaining=turns;
  for(let i=events.length-1;i>=0;i--)if(events[i].type==='user.message'&&--remaining===0)return events.slice(i);
  return events;
}
type AgyPage={events:GatewayEvent[];model?:string;modelLabel?:string;effort?:string;indexed:boolean;runningTasks:number};
// Serialized pages cannot pin the original transcript through sliced strings.
// Keep the same 2 MiB per-worker budget when switching between conversations.
const agyPreviews=new Map<string,{revision:string;data:Buffer;at:number}>();
let agySummarySnapshot:{stamp:string;rows:AgyPageSummaries}|undefined;
const agyPageModels=new Map<string,NonNullable<ReturnType<typeof agyDesktopModelHint>>>();
const agyPreviewBudget=2*1024*1024;
let agyPreviewBytes=0;
export async function readAgyDesktopPage(threadId:string,turns?:number,count?:number,signal?:AbortSignal,snapshot?:ReturnType<typeof agyDesktopModelHint>):Promise<AgyPage|null>{
  if(isMainThread)return historyWorkerCall('readAgyDesktopPage',[threadId,turns,count,undefined,agyDesktopModelHint(threadId)],'interactive',signal);
  const revision=turns?await agyDesktopPageRevision(threadId):undefined;
  const key=threadId+':'+turns;
  const cached=agyPreviews.get(key);
  if(cached){
    agyPreviews.delete(key);
    if(cached.revision===revision&&performance.now()-cached.at<30_000){
      agyPreviews.set(key,cached);
      return deserialize(cached.data) as AgyPage;
    }
    agyPreviewBytes-=cached.data.length;
  }
  // Older readers return one opaque page hash, never a shared DB stamp.
  const [,stamp,trajectory]=/^([a-f0-9]{64}):([a-f0-9]{64})$/.exec(revision??'')??[];
  // The trajectory stamp includes its path and SQLite change counter. A
  // sibling's state change invalidates the page, but not the parent's model.
  const modelSnapshot=(trajectory?agyPageModels.get(trajectory):undefined)??snapshot;
  const pageSummaries=stamp?(agySummarySnapshot?.stamp===stamp?agySummarySnapshot.rows:new Map()):undefined;
  const session=await agyDesktopSessions.readAsync(threadId,undefined,{turns:turns?turns+1:undefined,modelSnapshot,pageSummaries});
  if(!session)return null;
  const events=turns?confirmedToolChanges(selectConversationTurns(session.events,turns+1).filter(isVisibleMobileThreadEvent))
    .map(event=>deferMobileActivityDetails(event) as GatewayEvent):count?session.events.slice(-count):session.events;
  // Count before folding or slicing: a long turn may hide its active command.
  const page={events,model:session.model,modelLabel:session.modelLabel,effort:session.effort,indexed:Boolean(session.revision),runningTasks:agyDesktopRunningTaskCount(session,'running')};
  if(revision&&page.indexed&&session.thread.status!=='running'&&events.length&&events.length<=2000&&
     revision===await agyDesktopPageRevision(threadId)){
    if(stamp&&pageSummaries?.size)agySummarySnapshot={stamp,rows:pageSummaries};
    if(trajectory&&session.modelSnapshot&&!agyPageModels.has(trajectory)){
      if(agyPageModels.size>=8)agyPageModels.delete(agyPageModels.keys().next().value!);
      agyPageModels.set(trajectory,session.modelSnapshot);
    }
    const data=serialize(page);
    if(data.length<=agyPreviewBudget){
      for(const [old,entry] of agyPreviews){
        if(agyPreviews.size<8&&agyPreviewBytes+data.length<=agyPreviewBudget)break;
        agyPreviews.delete(old);agyPreviewBytes-=entry.data.length;
      }
      agyPreviews.set(key,{revision,data,at:performance.now()});
      agyPreviewBytes+=data.length;
    }
  }
  return page;
}

export async function readCodexConversationPreview(threadId:string,turns:number,signal?:AbortSignal):Promise<GatewayEvent[]>{
  if(threadId.startsWith('antigravity-'))return (await readAgyDesktopPage(threadId,turns,undefined,signal))?.events??[];
  // Resolve ZCode's gateway-to-native session alias on the main thread. The
  // native transcript itself is still read by the history worker.
  if(isMainThread&&!threadId.startsWith('zcode-')&&!threadId.startsWith('claude-desktop-')&&!threadId.startsWith('deepseek-'))return historyWorkerCall('readCodexConversationPreview',[threadId,turns],'interactive',signal);
  return confirmedToolChanges((await readCodexConversationEvents(threadId,turns,signal)).filter(isVisibleMobileThreadEvent)).map(event=>deferMobileActivityDetails(event) as GatewayEvent);
}

export function readCodexConversationEvents(threadId:string,turns:number,signal?:AbortSignal):Promise<GatewayEvent[]> {
  if(threadId.startsWith('claude-desktop-'))return claudeDesktopSessions.read(threadId,{turns:turns+1}).then(session=>session?.events||[]);
  if(threadId.startsWith('zcode-'))return zcodeNativeSessions.read(threadId,{turns:turns+1}).then(session=>selectConversationTurns(session?.events||[],turns+1));
  if(isMainThread&&threadId.startsWith('antigravity-'))return historyWorkerCall('readCodexConversationEvents',[threadId,turns],'interactive',signal);
  if(threadId.startsWith('antigravity-'))return agyDesktopSessions.readAsync(threadId,undefined,{turns:turns+1}).then(session=>selectConversationTurns(session?.events||[],turns+1));
  if(isMainThread&&!threadId.startsWith('deepseek-'))return historyWorkerCall('readCodexConversationEvents',[threadId,turns],'interactive',signal);
  if(threadId.startsWith('deepseek-'))return deepseekNativeSessions.conversationEvents(threadId,turns,signal);
  const key=threadId+':turns:'+turns;
  const pending=historyReads.get(key);if(pending)return pending;
  const read=(async()=>{
    const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
    const files=await findSessionFiles(home,threadId);
    const result:GatewayEvent[]=[];
    for(const file of files.slice().reverse()){
      // Tool traffic does not determine how many visible exchanges a page contains.
      let limit=Math.max(600,turns*4),events:GatewayEvent[]=[];
      while(true){
        events=await readHistoryFile(file,threadId,limit,turns+1);
        const omitted=historyCache.get(file)?.omittedThrough??0;
        const first=selectConversationTurns(events,turns+1)[0];
        const firstLine=Number(first?.eventId?.split(':').at(-1))||0;
        if(!omitted||(events.filter(event=>event.type==='user.message').length>=turns+1&&firstLine>omitted)||limit>=32768)break;
        limit*=2;
      }
      result.unshift(...events);
      if(result.filter(event=>event.type==='user.message').length>=turns+1)break;
    }
    return result;
  })().finally(()=>historyReads.delete(key));
  historyReads.set(key,read);return read;
}
async function resolveCodexHistoryTarget(threadId:string,eventId:string):Promise<{file:string;lineNumber:number}|null> {
  const prefix=`history:${threadId}:`;
  if(!eventId.startsWith(prefix))return null;
  const rest=eventId.slice(prefix.length),separator=rest.lastIndexOf(':');
  if(separator<1)return null;
  const filename=rest.slice(0,separator),lineNumber=Number(rest.slice(separator+1));
  if(!Number.isSafeInteger(lineNumber)||lineNumber<1)return null;
  const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const file=(await findSessionFiles(home,threadId)).find(candidate=>path.basename(canonicalRollout(candidate))===filename);
  return file?{file,lineNumber}:null;
}
async function readCodexThreadLineById(threadId:string,eventId:string,options?:{stripImages?:boolean}):Promise<string|null> {
  const target=await resolveCodexHistoryTarget(threadId,eventId);
  if(!target)return null;
  return (await readHistoryLines(target.file,[target.lineNumber],options)).get(target.lineNumber)??null;
}
export async function readCodexThreadEventById(threadId:string,eventId:string,signal?:AbortSignal):Promise<GatewayEvent|null> {
  if(threadId.startsWith('claude-desktop-'))return claudeDesktopSessions.readEventById(threadId,eventId,'user.message');
  if(threadId.startsWith('zcode-'))return (await zcodeNativeSessions.read(threadId))?.events.find(event=>event.eventId===eventId&&event.type==='user.message')??null;
  if(threadId.startsWith('deepseek-')){
    const event=await deepseekNativeSessions.eventById(threadId,eventId,signal);
    return event?.type==='user.message'?event:null;
  }
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(isMainThread)return historyWorkerCall('readCodexThreadEventById',[threadId,eventId],'interactive',signal);
  const line=await readCodexThreadLineById(threadId,eventId,{stripImages:true});
  const event=line?eventFromCodexSessionLine(line,threadId):null;
  return event?.type==='user.message'?{...event,eventId}:null;
}
export async function readCodexOutputEventById(threadId:string,eventId:string,signal?:AbortSignal):Promise<GatewayEvent|null> {
  if(threadId.startsWith('claude-desktop-'))return claudeDesktopSessions.readEventById(threadId,eventId,'message.delta');
  if(threadId.startsWith('zcode-'))return (await zcodeNativeSessions.read(threadId))?.events.find(event=>event.eventId===eventId&&event.type==='message.delta')??null;
  if(threadId.startsWith('deepseek-')){
    const event=await deepseekNativeSessions.eventById(threadId,eventId,signal);
    return event?.type==='message.delta'?event:null;
  }
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(isMainThread)return historyWorkerCall('readCodexOutputEventById',[threadId,eventId],'interactive',signal);
  const line=await readCodexThreadLineById(threadId,eventId,{stripImages:true});
  const event=line?eventFromCodexSessionLine(line,threadId):null;
  return event?.type==='message.delta'?{...event,eventId}:null;
}
export async function readCodexOutputSourceEventById(threadId:string,eventId:string,signal?:AbortSignal):Promise<GatewayEvent|null>{
  const resolveNative=(events:GatewayEvent[]|undefined)=>{
    if(!events?.length)return null;
    const message=storedOutputMessage(events,eventId);
    const direct=events.find(event=>event.eventId===eventId);
    return (message&&direct?{...direct,text:message.text}:direct)??null;
  };
  if(threadId.startsWith('claude-desktop-'))return claudeDesktopSessions.readOutputSourceEventById(threadId,eventId);
  if(threadId.startsWith('zcode-')){
    const session=(await zcodeNativeSessions.list()).find(session=>session.thread.id===threadId);
    if(!session)return null;
    // A freshly loaded page already holds the full decoded transcript; keep
    // serving it under the same TTL without touching the native reader.
    const cached=zcodeNativeSessions.cachedFullEvents(session.sessionId);
    if(cached)return resolveNative(cached);
    if(!eventId.startsWith(`zcode-history:${session.sessionId}:`))return null;
    const result=isMainThread
      ?await historyWorkerCall<ZcodeEventsByIdsResult|(GatewayEvent|null)[]|undefined>('readZcodeEventsByIds',[threadId,session.sessionId,session.thread.status,[eventId],true],'interactive',signal)
      :await zcodeNativeSessions.readEventsByIdsResult(threadId,session.sessionId,session.thread.status,[eventId]);
    const events=Array.isArray(result)?result:result?.events??[];
    const absent=!Array.isArray(result)&&(result?.absent?.includes(eventId)??false);
    const event=events[0]??null;
    // Converted ZCode history emits one complete text event per part id. A
    // complete/snapshot delta is already the whole stored output message; a
    // streaming fragment still needs the full read to join itemId continuations.
    if(event&&(event.type!=='message.delta'||event.textComplete===true||event.textSnapshot===true))return resolveNative([event]);
    if(event)return resolveNative((await zcodeNativeSessions.read(threadId))?.events);
    // readEventsByIds already ran the full fallback for unresolved non-absent
    // ids. Only an aliased thread can still need the main-instance mapping; a
    // proven-absent id (no owning message/part row) stays a zero-replay null.
    if(!absent&&zcodeNativeSessions.isAliasedThread(threadId))return resolveNative((await zcodeNativeSessions.read(threadId))?.events);
    return null;
  }
  if(threadId.startsWith('deepseek-'))return deepseekNativeSessions.outputSourceEventById(threadId,eventId,signal);
  if(isMainThread&&threadId.startsWith('antigravity-'))return historyWorkerCall('readCodexOutputSourceEventById',[threadId,eventId],'interactive',signal);
  if(threadId.startsWith('antigravity-')){
    const events=await agyDesktopSessions.activityEventsByIds(threadId,[eventId]);
    const event=events?.[0]??null;
    // AGY selects only the owning turn and keeps the requested event; a
    // converted text event is complete (one delta per assistant step itemId).
    // Fall back to the full projection if a streaming fragment ever appears.
    if(event&&(event.type!=='message.delta'||event.textComplete===true||event.textSnapshot===true))return resolveNative([event]);
    if(!event)return null;
    return resolveNative((await agyDesktopSessions.readAsync(threadId))?.events);
  }
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(isMainThread)return historyWorkerCall('readCodexOutputSourceEventById',[threadId,eventId],'interactive',signal);
  for(const cached of historyCache.values()){
    if(!path.basename(cached.file).includes(threadId))continue;
    const event=[...cached.events,...cached.transcript,...cached.fallback].find(event=>event.eventId===eventId);
    if(event&&(event.type==='message.delta'||mobileDeferredActivityTypes.has(event.type)))return event;
  }
  const line=await readCodexThreadLineById(threadId,eventId,{stripImages:true});if(!line)return null;
  let row:any;try{row=JSON.parse(line);}catch{return null;}
  const event=eventFromCodexSessionLine(line,threadId,row);
  if(event?.type==='message.delta')return {...event,eventId};
  return event&&mobileDeferredActivityTypes.has(event.type)?{...event,eventId,createdAt:row.timestamp,itemId:('itemId' in event?event.itemId:undefined)??row.payload?.id??'history:'+eventId.split(':').at(-1)} as GatewayEvent:null;
}
export async function readCodexActivityEventById(threadId:string,eventId:string):Promise<GatewayEvent|null> {
  return (await readCodexActivityEventsByIds(threadId,[eventId]))[0]??null;
}
export async function readCodexActivityEventsByIds(threadId:string,eventIds:string[],signal?:AbortSignal):Promise<(GatewayEvent|null)[]> {
  if(threadId.startsWith('claude-desktop-'))return claudeDesktopSessions.readEventsByIds(threadId,eventIds);
  if(threadId.startsWith('deepseek-'))return deepseekNativeSessions.eventsByIds(threadId,eventIds,signal);
  if(isMainThread&&threadId.startsWith('antigravity-'))return historyWorkerCall('readCodexActivityEventsByIds',[threadId,eventIds],'interactive',signal);
  if(threadId.startsWith('antigravity-')){
    const events=await agyDesktopSessions.activityEventsByIds(threadId,eventIds);
    if(events)return events;
  }
  if(threadId.startsWith('zcode-')){
    const session=await zcodeNativeSessions.find(threadId);
    if(!session)return eventIds.map(()=>null);
    // Decode only the turns owning the requested parts. The old path decoded
    // the full transcript on the gateway thread, which cost ~1.2s the first
    // time an operation card was expanded in a large session.
    if(isMainThread)return historyWorkerCall<(GatewayEvent|null)[]>('readZcodeEventsByIds',[threadId,session.sessionId,session.thread.status,eventIds],'interactive',signal);
    return zcodeNativeSessions.readEventsByIds(threadId,session.sessionId,session.thread.status,eventIds);
  }
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(!eventIds.length)return [];
  if(isMainThread)return historyWorkerCall('readCodexActivityEventsByIds',[threadId,eventIds],'interactive',signal);
  const wanted=new Set(eventIds),found=new Map<string,GatewayEvent>();
  for(const cached of historyCache.values()){
    if(!path.basename(cached.file).includes(threadId))continue;
    for(const event of cached.events)if(event.eventId&&wanted.has(event.eventId)&&mobileDeferredActivityTypes.has(event.type))found.set(event.eventId,event);
  }
  const prefix=`history:${threadId}:`,requests=new Map<string,Map<number,string[]>>();
  for(const eventId of wanted){
    if(found.has(eventId)||!eventId.startsWith(prefix))continue;
    const rest=eventId.slice(prefix.length),separator=rest.lastIndexOf(':'),filename=rest.slice(0,separator),line=Number(rest.slice(separator+1));
    if(separator<1||!Number.isSafeInteger(line)||line<1)continue;
    let lines=requests.get(filename);if(!lines){lines=new Map();requests.set(filename,lines);}lines.set(line,[...(lines.get(line)??[]),eventId]);
  }
  if(requests.size){
    const files=await findSessionFiles(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),threadId);
    for(const file of files){
      const lines=requests.get(path.basename(canonicalRollout(file)));if(!lines)continue;
      const selected=await readHistoryLines(file,[...lines.keys()],{stripImages:true});
      for(const [lineNumber,line] of selected){
        let row:any;try{row=JSON.parse(line);}catch{continue;}
        const event=eventFromCodexSessionLine(line,threadId,row);if(!event||!mobileDeferredActivityTypes.has(event.type))continue;
        for(const eventId of lines.get(lineNumber)!)found.set(eventId,{...event,eventId,createdAt:row.timestamp,itemId:('itemId' in event?event.itemId:undefined)??row.payload?.id??'history:'+lineNumber} as GatewayEvent);
      }
    }
  }
  return eventIds.map(id=>found.get(id)??null);
}
type RustHistoryLines=
  |{error:'line_too_large'}
  |{lines:Array<{line:number;text:string}>;checkpoints?:Array<{offset:number;line:number}>};
type RustHistoryImage=
  |{error:'line_too_large'}
  |{found:false}
  |{found:true;streamed:true}
  |{found:true;image:{mime:string;data:string}|null};
const MAX_HISTORY_LINE_BYTES=32*1024*1024;
async function readHistoryLines(file:string,lines:number[],options?:{stripImages?:boolean;cacheImages?:boolean}):Promise<Map<number,string>>{
  const wanted=new Set(lines),first=Math.min(...lines),result=new Map<number,string>();
  const stat=await fs.stat(file);if(!stat.size)return result;
  const compressed=file.endsWith('.jsonl.zst'),offsets=compressed?undefined:await HistoryOffsetIndex.open(file,stat);
  const start=offsets?.beforeLine(first)??{offset:0,line:0};
  const rust=await rustRead<RustHistoryLines|null>('history',{
    kind:'lines',file,lines:[...wanted],maxLineBytes:MAX_HISTORY_LINE_BYTES,
    ...(start.offset?{fromOffset:start.offset,fromLine:start.line}:{}),
    ...(options?.stripImages?{stripImages:true}:{}),
    ...(options?.cacheImages?{cacheImages:true}:{}),
  },chunk=>{
    for(const item of chunk){
      const row=item as {line:number;text:string};
      if(!wanted.has(row.line)||typeof row.text!=='string')throw Error('历史行响应无效');
      result.set(row.line,row.text);
    }
  });
  if(rust){
    if('error' in rust&&rust.error==='line_too_large')throw Error('历史消息过大');
    if('lines' in rust&&Array.isArray(rust.lines)){
      for(const item of rust.lines)result.set(item.line,item.text);
      if(offsets&&Array.isArray(rust.checkpoints)){
        for(const cp of rust.checkpoints)offsets.record(cp.offset,cp.line);
        await offsets.save();
      }
      return result;
    }
  }
  // Rust null/undefined is a fault (over-limit total, damaged archive
  // or transport), never an empty result.
  throw Error('历史读取失败');
}
export {mobileDeferredActivityTypes,deferMobileActivityDetails,type DeferredActivityEvent} from './mobileActivityDetails.js';
type EmbeddedHistoryImage={bytes:Buffer;mime:string};
type HistoryImageSource={file?:{absolutePath:string;size:number;mime?:string};embedded?:EmbeddedHistoryImage};
function embeddedImageBuffer(image:{bytes:Uint8Array;mime:string}|null):EmbeddedHistoryImage|null{
  return image?{mime:image.mime,bytes:Buffer.isBuffer(image.bytes)?image.bytes:Buffer.from(image.bytes.buffer,image.bytes.byteOffset,image.bytes.byteLength)}:null;
}
async function readEmbeddedImageFromFile(file:string,lineNumber:number,imageIndex:number):Promise<EmbeddedHistoryImage|null> {
  const stat=await fs.stat(file).catch(()=>null);
  if(!stat?.size)return null;
  const compressed=file.endsWith('.jsonl.zst'),offsets=compressed?undefined:await HistoryOffsetIndex.open(file,stat);
  const start=offsets?.beforeLine(lineNumber)??{offset:0,line:0};
  let streamedImage:{mime:string;data:string}|undefined;
  let streamedCount=0;
  const rust=await rustRead<RustHistoryImage|null>('history',{
    kind:'image',file,line:lineNumber,imageIndex,maxLineBytes:MAX_HISTORY_LINE_BYTES,
    ...(start.offset?{fromOffset:start.offset,fromLine:start.line}:{}),
  },chunk=>{
    for(const item of chunk){
      streamedCount++;
      const candidate=item as {mime?:unknown;data?:unknown}|null;
      if(streamedCount===1&&typeof candidate?.mime==='string'&&typeof candidate?.data==='string'){
        streamedImage={mime:candidate.mime,data:candidate.data};
      }
    }
  });
  if(rust){
    if('error' in rust&&rust.error==='line_too_large')throw Error('历史消息过大');
    if('found' in rust){
      if(!rust.found)return null;
      const payload='streamed' in rust
        ?(streamedCount===1?streamedImage:undefined)
        :rust.image;
      if(payload===null)return null;
      if(payload!==undefined){
        if(payload.data.length>28*1024*1024)return null;
        const bytes=Buffer.from(payload.data,'base64');
        if(!bytes.length||bytes.length>20*1024*1024)return null;
        return {mime:payload.mime,bytes};
      }
    }
  }
  throw Error('历史读取失败');
}
export async function readCodexThreadEmbeddedImage(threadId:string,eventId:string,imageIndex:number,signal?:AbortSignal):Promise<EmbeddedHistoryImage|null> {
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(isMainThread)return embeddedImageBuffer(await historyWorkerCall<EmbeddedHistoryImage|null>('readCodexThreadEmbeddedImage',[threadId,eventId,imageIndex],'interactive',signal));
  const target=await resolveCodexHistoryTarget(threadId,eventId);
  if(!target)return null;
  return readEmbeddedImageFromFile(target.file,target.lineNumber,imageIndex);
}
async function readDeepseekHistoryImage(threadId:string,eventId:string,index:number,projectPaths:string[],signal?:AbortSignal,preferFile=false):Promise<HistoryImageSource|null>{
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  const attachment=await deepseekNativeSessions.historyAttachment(threadId,eventId,index,signal);
  if(!attachment)return null;
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  const root=await fs.realpath(path.resolve(deepseekAttachmentsRoot())).catch(()=>null);
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  const normalize=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
  const readHeader=async(file:string):Promise<Buffer|undefined>=>{
    if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
    const handle=await fs.open(file,'r').catch(()=>null);
    if(!handle)return undefined;
    try{
      const buffer=Buffer.alloc(16);
      const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
      if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
      return buffer.subarray(0,bytesRead);
    }catch{
      if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
      return undefined;
    }finally{
      await handle.close().catch(()=>{});
    }
  };
  const mimeFor=async(file:string,mediaType?:string,known?:Buffer):Promise<string|undefined>=>{
    const header=known?known.subarray(0,16):await readHeader(file);
    const format=header?uploadedImageFormat(header):undefined;
    if(format)return `image/${format==='jpg'?'jpeg':format}`;
    const ext=/\.(png|jpe?g|gif|webp|avif)$/i.exec(file)?.[1]?.toLowerCase();
    const pathMime=ext==='png'?'image/png':ext==='gif'?'image/gif':ext==='webp'?'image/webp':ext==='jpg'||ext==='jpeg'?'image/jpeg':ext==='avif'?'image/avif':undefined;
    if(pathMime)return pathMime;
    const media=typeof mediaType==='string'?mediaType.trim().toLowerCase():'';
    if(media==='image/jpg')return 'image/jpeg';
    return /^image\/(?:png|jpeg|gif|webp|avif)$/.test(media)?media:undefined;
  };
  // Resolve both the DSH root and the candidate so a junction or symlink under
  // attachments cannot escape the real attachment tree.
  const resolved=root&&path.isAbsolute(attachment.path)?await fs.realpath(attachment.path).catch(()=>null):null;
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(root&&resolved&&normalize(resolved).startsWith(normalize(root)+path.sep)){
    const stat=await fs.stat(resolved).catch(()=>null);
    if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
    if(stat?.isFile()&&stat.size>0){
      if(!preferFile&&stat.size<=20*1024*1024){
        const bytes=await fs.readFile(resolved,{signal}).catch(error=>{
          if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
          return null;
        });
        if(bytes?.length){
          const mime=(await mimeFor(resolved,undefined,bytes))??'image/jpeg';
          return {embedded:{bytes,mime}};
        }
      }else{
        const mime=preferFile?await mimeFor(resolved,attachment.mediaType):undefined;
        return {file:{absolutePath:resolved,size:stat.size,...(mime?{mime}: {})}};
      }
    }
  }
  const file=await resolveHistoryImage(attachment.projectedPath,projectPaths);
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(!file)return null;
  if(!preferFile)return {file};
  const mime=await mimeFor(file.absolutePath,attachment.mediaType);
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  return {file:{...file,...(mime?{mime}: {})}};
}
export async function readCodexHistoryImageSource(threadId:string,eventId:string,index:number,projectPaths:string[],signal?:AbortSignal,preferFile=false):Promise<HistoryImageSource|null>{
  if(signal?.aborted)throw new DOMException('历史读取已取消','AbortError');
  if(threadId.startsWith('deepseek-'))return readDeepseekHistoryImage(threadId,eventId,index,projectPaths,signal,preferFile);
  if(isMainThread){
    const source=await historyWorkerCall<HistoryImageSource|null>('readCodexHistoryImageSource',[threadId,eventId,index,projectPaths],'interactive',signal);
    return source?.embedded?{...source,embedded:embeddedImageBuffer(source.embedded)!}:source;
  }
  const target=await resolveCodexHistoryTarget(threadId,eventId);if(!target)return null;
  // Fetch metadata with base64 image payloads stripped while caching the row's
  // image references in cmc-read so a follow-up embedded image read avoids a
  // second scan or Zstd decompression.
  const line=(await readHistoryLines(target.file,[target.lineNumber],{stripImages:true,cacheImages:true})).get(target.lineNumber);if(!line)return null;
  let row:any;try{row=JSON.parse(line);}catch{return null;}
  const event=eventFromCodexSessionLine(line,threadId,row);
  if(event?.type!=='user.message')return null;
  const attachment=event.attachments?.[index];if(!attachment)return null;
  const embeddedIndex=/^history-embedded-image:(\d+)\.(?:png|jpeg|webp|gif)$/.exec(attachment.path)?.[1];
  if(embeddedIndex!==undefined){
    const embedded=await readEmbeddedImageFromFile(target.file,target.lineNumber,Number(embeddedIndex));return embedded?{embedded}:null;
  }
  const file=await resolveHistoryImage(attachment.path,projectPaths);if(file)return {file};
  if(!isHistoryClipboardImage(attachment.path))return null;
  const imageIndex=event.attachments!.slice(0,index).filter(item=>/\.(png|jpe?g|webp|gif)$/i.test(item.path)).length;
  const embedded=await readEmbeddedImageFromFile(target.file,target.lineNumber,imageIndex);return embedded?{embedded}:null;
}
async function readHistory(threadId:string,count?:number):Promise<GatewayEvent[]> {
  const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const files=await findSessionFiles(home,threadId);
  const result:GatewayEvent[]=[];
  for(const file of files.slice().reverse()){
    const required=(count??0)+1;
    result.unshift(...await readHistoryFile(file,threadId,Math.max(600,2**Math.ceil(Math.log2(required)))));
    if(count===undefined?result.filter(event=>event.type==='user.message'||event.type==='message.delta').length>=200:result.length>=count+1&&conversationPageStart(result,count)>0)break;
  }
  return count===undefined?selectConversationWindow(result):result.slice(Math.max(0,conversationPageStart(result,count)-1));
}

// Rollouts written before Codex recorded message phases have no way to tell a
// progress update from the answer. Inside one turn the desktop emits progress
// as ordinary assistant messages and only the last one is the answer. Infer
// that phase so clients fold the progress instead of showing each update as a
// separate reply.
export function inferLegacyMessagePhases(events:GatewayEvent[]):GatewayEvent[] {
  let changed=false;
  const output=events.slice();
  let start=0;
  const finishTurn=(end:number)=>{
    const unphased:number[]=[];
    let lastFinal=-1;
    for(let i=start;i<end;i++){
      const event=output[i];
      if(event.type!=='message.delta')continue;
      if(event.phase==='final_answer'){lastFinal=i;continue;}
      if(event.phase)continue;
      unphased.push(i);
    }
    if(!unphased.length)return;
    if(lastFinal>=0){
      // Unphased prose after the explicit final answer is real rollout text
      // recorded without a phase, not a progress update to fold. Only the
      // unphased messages before that final answer are commentary.
      for(const index of unphased){
        if(index>lastFinal)break;
        output[index]={...output[index],phase:'commentary'} as GatewayEvent;
        changed=true;
      }
      return;
    }
    if(unphased.length===1)return;
    for(let i=0;i<unphased.length-1;i++)output[unphased[i]]={...output[unphased[i]],phase:'commentary'} as GatewayEvent;
    changed=true;
  };
  for(let i=0;i<events.length;i++){
    if(events[i].type!=='turn.started'&&events[i].type!=='turn.completed')continue;
    finishTurn(i);
    start=i+1;
  }
  finishTurn(events.length);
  return changed?output:events;
}

function conversationPageStart(events:GatewayEvent[],count:number):number {
  let start=Math.max(0,events.length-count);
  // Retain the last completed exchange even while a newer turn is still running.
  let completed=-1;
  for(let i=events.length-1;i>=0;i--)if(events[i].type==='turn.completed'){completed=i;break;}
  if(completed>=0)start=Math.min(start,completed);
  for(let i=start;i>=0;i--)if(events[i]?.type==='user.message')return i;
  return start;
}
export function selectConversationPage(events:GatewayEvent[],count:number):GatewayEvent[] {
  return events.slice(conversationPageStart(events,count));
}

export function selectConversationWindow(events:GatewayEvent[]):GatewayEvent[] {
  const messages=events.filter(event=>event.type==='user.message'||event.type==='message.delta');
  let start=Math.max(0,messages.length-80);
  // The default window can end inside hundreds of deltas for one item. Include
  // that item's first fragment as well, rather than returning a suffix as a reply.
  const first=messages[start];
  if(first?.type==='message.delta'&&first.itemId)while(start>0){
    const prior=messages[start-1];
    if(prior.type!=='message.delta'||prior.itemId!==first.itemId)break;
    start--;
  }
  const dialogue=messages.slice(start);
  const activity=events.filter(event=>event.type!=='user.message'&&event.type!=='message.delta'&&event.type!=='tool.output'&&event.type!=='warning').slice(-80);
  const output=events.filter(event=>event.type==='tool.output'||event.type==='warning').slice(-30);
  const attention=events.filter(event=>event.type==='approval.requested'||event.type==='error').slice(-10);
  const lifecycle=events.filter(event=>event.type==='turn.started'||event.type==='turn.completed').at(-1);
  const latestStart=events.filter(event=>event.type==='turn.started').at(-1);
  const included=new Set([...dialogue,...activity,...output,...attention,...(lifecycle?[lifecycle]:[]),...(latestStart?[latestStart]:[])]);
  return events.filter(event=>included.has(event));
}

const fileReads=new Map<string,Promise<GatewayEvent[]>>();
function historyTimeSlice(){
  let deadline=performance.now()+8;
  return ()=>performance.now()<deadline?null:new Promise<void>(resolve=>setImmediate(()=>{deadline=performance.now()+8;resolve();}));
}
const tailParses=new WeakMap<HistoryCache,{text:string;row:any;event:GatewayEvent|null}>();
function ignoredHistoryLine(line:string):boolean{
  // Native bookkeeping duplicates tool output, images and model context. These
  // types never produce timeline events; avoid decoding their large payloads.
  // Match only the canonical leading keys, falling back to JSON for other orderings.
  const header=line.slice(0,400);
  return /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"\\]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"(?:world_state|turn_context|token_usage_record|session_meta|model|item_completed|custom_tool_call|custom_tool_call_output)"\s*[,}]/.test(header)||
    /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"\\]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:item_completed|thread_settings_applied|thread_goal_updated)"\s*[,}]/.test(header);
}
function contextCompactionCompletionLine(line:string):boolean {
  const header=line.slice(0,400);
  return /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"\\]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{/.test(header)&&
    /"type"\s*:\s*"item_completed"/.test(header)&&/"type"\s*:\s*"contextCompaction"/.test(header);
}
function contextCompactionCompletionEvent(row:unknown,threadId:string):GatewayEvent|null {
  const record=readRecord(row);
  if(readString(record?.type)!=='event_msg')return null;
  const payload=readRecord(record?.payload);
  if(readString(payload?.type)!=='item_completed')return null;
  const item=readRecord(payload?.item);
  if(readString(item?.type)!=='contextCompaction')return null;
  const itemId=readString(item?.id);
  const raw=readString(item?.status)?.toLowerCase();
  const status:'ok'|'error'|'cancelled'=raw?.includes('error')||raw?.includes('fail')?'error':raw?.includes('cancel')?'cancelled':'ok';
  return {type:'context.compaction',threadId,title:'压缩上下文',status,...(itemId?{itemId}:{})};
}
function isHistoryCompactionSummary(event:GatewayEvent):boolean {
  return event.type==='context.compaction'&&event.title==='上下文已自动压缩'&&
    Boolean(event.eventId?.startsWith('history:'))&&(!event.itemId||event.itemId.startsWith('history:'));
}
function mergeHistoryCompactionEvent(summary:GatewayEvent,completion:GatewayEvent):GatewayEvent {
  if(summary.type!=='context.compaction'||completion.type!=='context.compaction')return completion;
  return {...summary,status:completion.status,
    ...(completion.itemId?{itemId:completion.itemId}:{}),
    ...(!summary.text&&completion.text?{text:completion.text}:{})};
}
// Only the incremental cache trims its window and tracks live usage.
type HistoryLineSink=Pick<HistoryCache,'events'|'transcript'|'fallback'|'hasResponse'|'lifecycle'>;
function processHistoryLine(sink:HistoryLineSink|HistoryCache,prefix:string,threadId:string,line:string,lineNumber:number):void{
  if(contextCompactionCompletionLine(line)){
    let row:any;try{row=JSON.parse(line);}catch{return;}
    const completion=contextCompactionCompletionEvent(row,threadId);if(!completion)return;
    const latest=latestCachedHistoryEvent(sink);
    if(latest&&isHistoryCompactionSummary(latest.event))latest.target[latest.index]=mergeHistoryCompactionEvent(latest.event,completion);
    return;
  }
  if(ignoredHistoryLine(line))return;
  let row:any;try{row=JSON.parse(line);}catch{return;}
  if('limit' in sink&&row.type==='event_msg'&&row.payload?.type==='token_count'&&row.payload.info)sink.usage={info:row.payload.info,updatedAt:row.timestamp};
  const event=eventFromCodexSessionLine(line,threadId,row);if(!event)return;
  const identified={...event,eventId:prefix+lineNumber,createdAt:row.timestamp,itemId:('itemId' in event?event.itemId:undefined)??row.payload?.id??'history:'+lineNumber};
  const isMessage=event.type==='user.message'||event.type==='message.delta';
  if(isMessage&&row.type==='response_item')sink.hasResponse=true;
  if(event.type==='turn.started'||event.type==='turn.completed')sink.lifecycle=identified;
  const target=isMessage?(row.type==='response_item'?sink.transcript:sink.fallback):sink.events;
  target.push(identified);
  if('limit' in sink){
    const cache=sink;
    if(target.length>cache.limit){const removed=target.shift();cache.omittedThrough=Math.max(cache.omittedThrough,Number(removed?.eventId?.split(':').at(-1))||0);}
    if(cache.turns&&event.type==='user.message'&&(row.type==='response_item'||!cache.hasResponse)){
      const first=selectConversationTurns(cache.hasResponse?cache.transcript:cache.fallback,cache.turns)[0];
      const firstLine=Number(first?.eventId?.split(':').at(-1))||0;
      const currentStart=cache.events.slice().reverse().find(item=>item.type==='turn.started');
      const startLine=Number(currentStart?.eventId?.split(':').at(-1))||firstLine;
      const keepFrom=Math.min(firstLine,startLine);
      if(keepFrom>cache.omittedThrough){
        const keep=(item:GatewayEvent)=>Number(item.eventId?.split(':').at(-1))>=keepFrom;
        cache.events=cache.events.filter(keep);cache.transcript=cache.transcript.filter(keep);cache.fallback=cache.fallback.filter(keep);
        cache.omittedThrough=keepFrom-1;
      }
    }
  }
}
function latestCachedHistoryEvent(cached:Pick<HistoryCache,'events'|'transcript'|'fallback'>):{target:GatewayEvent[];index:number;event:GatewayEvent;line:number}|undefined {
  let latest:{target:GatewayEvent[];index:number;event:GatewayEvent;line:number}|undefined;
  for(const target of [cached.events,cached.transcript,cached.fallback]){
    const index=target.length-1;if(index<0)continue;
    const event=target[index],line=Number(event.eventId?.split(':').at(-1))||0;
    if(!latest||line>latest.line)latest={target,index,event,line};
  }
  return latest;
}
async function readHistoryFile(file:string,threadId:string,limit:number,turns?:number):Promise<GatewayEvent[]> {
  if(file.endsWith('.jsonl.zst')){
    const checkpoint=historyTimeSlice();
    const archived=await compressedRolloutEvents(file);
    const sink:HistoryLineSink={events:[],transcript:[],fallback:[],hasResponse:false};
    const prefix='history:'+threadId+':'+path.basename(canonicalRollout(file))+':';
    for(const {line,text} of archived.rows){
      const pause=checkpoint();if(pause)await pause;
      processHistoryLine(sink,prefix,threadId,text,line);
    }
    const result=[...sink.events,...(sink.hasResponse?sink.transcript:sink.fallback)].sort((a,b)=>Number(a.eventId?.split(':').at(-1))-Number(b.eventId?.split(':').at(-1))).slice(-limit);
    if(sink.lifecycle&&!result.includes(sink.lifecycle))result.unshift(sink.lifecycle);
    historyCache.set(file,{file,size:(await fs.stat(file)).size,mtime:0,line:archived.totalLines,tail:'',limit,omittedThrough:archived.startLine,events:[],transcript:[],fallback:[],hasResponse:sink.hasResponse,lifecycle:sink.lifecycle});
    if(historyCache.size>24)historyCache.delete(historyCache.keys().next().value!);
    return inferLegacyMessagePhases(foldCompactionSummaries(result));
  }
  // History and approval requests may arrive together and share the append cursor.
  while(fileReads.has(file))await fileReads.get(file);
  const pending=readHistoryFileExclusive(file,threadId,limit,turns);
  fileReads.set(file,pending);
  try{return await pending;}finally{fileReads.delete(file);}
}
type RustHistoryProbePage={size:number;firstLineStart:number;candidates:{o:number;k?:string;t?:string}[];nextBefore:number;exhausted:boolean};
type RustHistoryPrefix={line:number;checkpoints:[number,number][];candidates:{line:number;text:string}[]};
type RustHistoryForward={size:number;line:number;tailStart:number;candidates:unknown[]};
const historyUnavailable=()=>Object.assign(Error('历史读取失败'),{statusCode:503});
// Rust probes expanding tail windows and streams candidate lines newest
// first. Standard lines arrive as compact flags (L lifecycle, A response
// message) classified in Rust. All users and special or uncertain
// shapes arrive as text and keep the original TS classification verbatim,
// so window/start semantics are unchanged. The stat snapshot size is fixed
// for every page and any fault or shrink is an explicit 503, never a rescan.
async function rustHistoryWindow(file:string,threadId:string,limit:number,turns:number|undefined,statSize:number,end=statSize):Promise<{start:number;tailHasLifecycle:boolean}>{
  let tailHasLifecycle=false,window=8*1024*1024,before=end;
  let found=0,responseUsers=0,fallbackUsers=0,hasResponse=end<statSize,fallbackStart=0;
  while(true){
    const offset=Math.max(0,end-window);
    let start=0,broke=false;
    while(true){
      let malformed=false,streamedCount=0,brokeOffset=0;
      const page=await rustRead<RustHistoryProbePage|null>('history',{kind:'probe',file,from:offset,before,size:statSize,byTurn:!!turns},chunk=>{
        if(!Array.isArray(chunk))return;
        for(const item of chunk){
          streamedCount++;
          if(broke)continue;
          const row=item as {o?:unknown;k?:unknown;t?:unknown}|null;
          if(!row||typeof row.o!=='number'){malformed=true;continue;}
          const offset=row.o;
          try{
            if(typeof row.k==='string'){
              if(!turns||!['L','A'].includes(row.k)){malformed=true;continue;}
              if(row.k==='L')tailHasLifecycle=true;
              else hasResponse=true;
              continue;
            }
            if(typeof row.t!=='string'){malformed=true;continue;}
            const line=row.t,header=Buffer.from(line.slice(0,400)).subarray(0,400).toString('utf8');
            if(!tailHasLifecycle&&/"(?:task_started|task_complete|task_completed|turn_aborted)"/.test(header)){
              const event=eventFromCodexSessionLine(line,threadId);
              tailHasLifecycle=event?.type==='turn.started'||event?.type==='turn.completed';
            }
            if(turns){
              // Skip tool bodies during probes; classify user messages fully
              // so hidden desktop page events do not count as visible turns.
              const response=/"type"\s*:\s*"response_item"/.test(header);
              if(response&&/"type"\s*:\s*"message"/.test(header))hasResponse=true;
              if(response&&/"role"\s*:\s*"user"/.test(header)&&eventFromCodexSessionLine(line,threadId)?.type==='user.message')responseUsers++;
              else if(!response&&/"type"\s*:\s*"user_message"/.test(header)&&eventFromCodexSessionLine(line,threadId)?.type==='user.message'){
                fallbackUsers++;if(fallbackUsers===turns)fallbackStart=offset;
              }
              if(responseUsers>=turns){broke=true;brokeOffset=offset;}
            }else if(eventFromCodexSessionLine(line,threadId)&&++found>=limit)broke=true;
          }catch{malformed=true;}
        }
      }).catch(()=>undefined);
      if(!page||typeof page!=='object'||page.size!==statSize||typeof page.firstLineStart!=='number'||typeof page.nextBefore!=='number'||typeof page.exhausted!=='boolean'||!Array.isArray(page.candidates)||malformed||(streamedCount===0&&page.candidates.length>0))throw historyUnavailable();
      start=broke&&turns?brokeOffset:page.firstLineStart;
      if(broke||page.exhausted)break;
      if(page.nextBefore>=before)throw historyUnavailable();
      before=page.nextBefore;
    }
    if(turns&&!hasResponse&&fallbackUsers>=turns)start=fallbackStart;
    if(!offset||(turns?(hasResponse?responseUsers:fallbackUsers)>=turns:found>=limit))return{start,tailHasLifecycle};
    // Resume at the first complete line, not the byte cut: a user message
    // straddling the previous window still belongs to the next probe.
    before=start;
    window*=2;
  }
}
// Prefix line numbers (and, when the tail window has no lifecycle, the last
// lifecycle candidates) come from Rust, streamed per chunk: only the last
// valid lifecycle is kept, never an aggregated candidate array. Lifecycle
// event construction and last-wins selection stay exactly as before.
async function rustHistoryPrefix(file:string,threadId:string,end:number,findLifecycle:boolean,offsets?:HistoryOffsetIndex):Promise<{line:number;lifecycle:GatewayEvent|undefined}>{
  // A page starting with a steer can omit turn.started. Probe the previous
  // indexed span before falling back to a scan from the physical file head.
  const known=offsets?.before(findLifecycle?Math.max(0,end-8*1024*1024):end)??{offset:0,line:0};
  let lifecycle:GatewayEvent|undefined,malformed=false,streamedCount=0;
  const prefix=await rustRead<RustHistoryPrefix|null>('history',{kind:'prefix',file,end,from:known.offset,findLifecycle},chunk=>{
    if(!findLifecycle||!Array.isArray(chunk))return;
    for(const item of chunk){
      streamedCount++;
      try{
        const candidate=item as {line?:unknown;text?:unknown}|null;
        if(!candidate||typeof candidate.line!=='number'||typeof candidate.text!=='string'){malformed=true;continue;}
        if(known.offset&&candidate.line===1)continue; // checkpoint may split a record
        const event=eventFromCodexSessionLine(candidate.text,threadId);
        if(event&&(event.type==='turn.started'||event.type==='turn.completed'))lifecycle={...event,eventId:'history:'+threadId+':'+path.basename(file)+':'+(known.line+candidate.line),createdAt:JSON.parse(candidate.text).timestamp};
      }catch{malformed=true;}
    }
  }).catch(()=>undefined);
  if(!prefix||typeof prefix!=='object'||typeof prefix.line!=='number'||!Array.isArray(prefix.candidates)||malformed||(findLifecycle&&streamedCount===0&&prefix.candidates.length>0))throw historyUnavailable();
  if(findLifecycle&&known.offset&&!lifecycle)return rustHistoryPrefix(file,threadId,end,true);
  const line=known.line+prefix.line;
  if(!Array.isArray(prefix.checkpoints))throw historyUnavailable();
  for(const [offset,count] of prefix.checkpoints)offsets?.record(offset,known.line+count);
  offsets?.record(end,line);
  await offsets?.save();
  return{line,lifecycle};
}
async function readHistoryFileExclusive(file:string,threadId:string,limit:number,turns?:number):Promise<GatewayEvent[]> {
  const stat=await fs.stat(file).catch(()=>null);if(!stat)return [];
  let cached=historyCache.get(file);
  let suffix:HistoryCache|undefined;
  if(!cached||cached.file!==file||stat.size<cached.size||(stat.size===cached.size&&stat.mtimeMs!==cached.mtime)||cached.limit<limit||(turns??0)>(cached.turns??0)) {
    // Grow only a complete, unchanged response window. Its first prompt
    // starts at an exact byte/line boundary retained from the Rust probe.
    const previous=cached?.window&&cached.turns&&turns&&turns>cached.turns&&
      stat.size===cached.size&&stat.mtimeMs===cached.mtime&&cached.omittedThrough===cached.window.line&&
      cached.transcript[0]?.type==='user.message'&&cached.transcript.filter(e=>e.type==='user.message').length===cached.turns
      ?cached:undefined;
    cached={file,size:0,mtime:0,line:0,tail:'',tailStart:0,limit:turns?Math.max(limit,32768):limit,turns,omittedThrough:0,events:[],transcript:[],fallback:[],hasResponse:false};historyCache.set(file,cached);
    if(stat.size>8*1024*1024){
      try{
        const probed=await rustHistoryWindow(file,threadId,limit,previous?turns!-previous.turns!:turns,stat.size,previous?.window?.offset);
        if(probed.start){
          const offsets=await HistoryOffsetIndex.open(file,stat);
          const prefix=await rustHistoryPrefix(file,threadId,probed.start,!probed.tailHasLifecycle,offsets);
          cached.line=prefix.line;
          if(prefix.lifecycle)cached.lifecycle=prefix.lifecycle;
          cached.size=probed.start;cached.omittedThrough=cached.line;cached.tailStart=probed.start;
          cached.window={offset:cached.size,line:cached.line};
          suffix=previous;
        }
      }catch(error){
        // A fault or shrink must not leave the fresh entry behind: the
        // next call re-probes instead of re-reading forward from 0.
        if(historyCache.get(file)===cached)historyCache.delete(file);
        throw error;
      }
    }
    if(historyCache.size>24)historyCache.delete(historyCache.keys().next().value!);
  }
  if(stat.size>cached.size){
    const prefix='history:'+threadId+':'+path.basename(canonicalRollout(file))+':';
    const end=suffix?.window?.offset??stat.size;
    try{
      const start=cached.tailStart??cached.size,startLine=cached.line;
      let malformed=false,lastLine=startLine,incompleteLine=0,incompleteText='';
      const reply=await rustRead<RustHistoryForward|null>('history',{kind:'forward',file,start,end,size:stat.size,baseLine:startLine},chunk=>{
        if(!Array.isArray(chunk))return;
        for(const item of chunk){
          const candidate=item as {line?:unknown;text?:unknown;incomplete?:unknown}|null;
          if(!candidate||typeof candidate.line!=='number'||typeof candidate.text!=='string'||candidate.line<=lastLine){malformed=true;continue;}
          lastLine=candidate.line;
          try{
            if(candidate.incomplete===true){incompleteLine=candidate.line;incompleteText=candidate.text;}
            else processHistoryLine(cached,prefix,threadId,candidate.text,candidate.line);
          }catch{malformed=true;}
        }
      }).catch(()=>undefined);
      if(!reply||reply.size!==stat.size||!Number.isSafeInteger(reply.line)||reply.line<startLine||
        !Number.isSafeInteger(reply.tailStart)||reply.tailStart<start||reply.tailStart>end||
        !Array.isArray(reply.candidates)||reply.candidates.length||malformed||
        (incompleteLine?incompleteLine!==reply.line+1||reply.tailStart===end:lastLine>reply.line))throw historyUnavailable();
      cached.line=reply.line;
      if(suffix){
        for(const key of ['events','transcript','fallback'] as const){
          const joined=cached[key].concat(suffix[key]);
          if(joined.length>cached.limit){
            const removed=joined[joined.length-cached.limit-1];
            cached.omittedThrough=Math.max(cached.omittedThrough,Number(removed.eventId?.split(':').at(-1))||0);
          }
          cached[key]=joined.length>cached.limit?joined.slice(-cached.limit):joined;
        }
        cached.hasResponse=true;cached.line=suffix.line;cached.tail=suffix.tail;cached.tailStart=suffix.tailStart??suffix.size;
        cached.lifecycle=suffix.lifecycle??cached.lifecycle;
        cached.usage=suffix.usage??cached.usage;
      }else{cached.tail=incompleteText;cached.tailStart=reply.tailStart;}
      const current=await fs.stat(file).catch(()=>null);
      if(!current||current.size<stat.size)throw historyUnavailable();
    }catch(error){
      // Partial appends must not stay cached: re-reading the same range
      // next time would duplicate events and line numbers.
      if(historyCache.get(file)===cached)historyCache.delete(file);
      throw error;
    }
    cached.size=stat.size;cached.mtime=stat.mtimeMs;
  }
  const result=[...cached.events,...(cached.hasResponse?cached.transcript:cached.fallback)].sort((a,b)=>Number(a.eventId?.split(':').pop())-Number(b.eventId?.split(':').pop()));
  // A long-running turn can produce more than the visible history window.
  if(cached.lifecycle&&!result.some(e=>e.eventId===cached.lifecycle?.eventId))result.unshift(cached.lifecycle);
  let parsedTail=tailParses.get(cached);
  if(!parsedTail||parsedTail.text!==cached.tail){
    let row:any;try{row=JSON.parse(cached.tail);}catch{}
    parsedTail={text:cached.tail,row,event:row?eventFromCodexSessionLine(cached.tail,threadId,row):null};tailParses.set(cached,parsedTail);
  }
  const tailEvent=parsedTail.event;
  if(tailEvent){
    const row=parsedTail.row;
    if(row.type==='response_item'||!cached.hasResponse||!['user.message','message.delta'].includes(tailEvent.type))result.push({...tailEvent,eventId:'history:'+threadId+':'+path.basename(file)+':'+(cached.line+1),createdAt:row.timestamp});
  }
  return inferLegacyMessagePhases(foldCompactionSummaries(result));
}

// Parsing the whole session index on every sidebar refresh blocks the event
// loop at thousands of sessions; reuse the sorted entries until the file changes.
const indexedThreadsCache=new Map<string,{size:number;mtime:number;entries:CodexSessionIndexEntry[]}>();
async function listCodexIndexedThreads(knownThreads:any[]=[],archived:ReadonlySet<string>=new Set()): Promise<ThreadRecord[]> {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const indexPath = path.join(codexHome, "session_index.jsonl");
  let entries: CodexSessionIndexEntry[];
  try {
    const stat = await fs.stat(indexPath);
    const cached = indexedThreadsCache.get(codexHome);
    if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs) entries = cached.entries;
    else {
      entries = await readRustIndexEntries(indexPath, undefined, MAX_INDEXED_THREADS);
      indexedThreadsCache.set(codexHome, { size: stat.size, mtime: stat.mtimeMs, entries });
    }
  } catch(error:any) {
    if(error?.code==='ENOENT')return [];
    throw error;
  }

  const page = entries.slice(0, MAX_INDEXED_THREADS).filter(entry=>!entry.id||!archived.has(entry.id));
  const ids = new Set(page.map((entry) => entry.id?.trim()).filter((id): id is string => Boolean(id)));
  // The desktop index already supplies these fields. Reopening hundreds of
  // rollout headers for every sidebar page delays even LAN requests.
  const metaById=new Map<string,CodexSessionMeta>(knownThreads.filter(row=>ids.has(row.id)).map(row=>[row.id,{
    ...row,timestamp:new Date(Number(row.created_at_ms||row.updated_at_ms||0)).toISOString(),
  }]));
  for(const [id,meta] of await readMissingSessionMetadata(codexHome,new Set([...ids].filter(id=>!metaById.has(id)))))metaById.set(id,meta);

  return page
    .filter((entry): entry is CodexSessionIndexEntry & { id: string } => Boolean(entry.id))
    .map((entry) => {
      const meta = metaById.get(entry.id);
      const updatedAt = normalizeIso(entry.updated_at || meta?.timestamp);
      return {
        id: entry.id,
        projectPath: meta?.cwd,
        ...(meta?{subagent:subagentMetadata(meta as Record<string,unknown>)}:{}),
        title: (entry.thread_name || "").trim() || "Codex 历史会话",
        status: "idle",
        createdAt: normalizeIso(meta?.timestamp || updatedAt),
        updatedAt,
      };
    });
}

type RankedIndexEntry=CodexSessionIndexEntry&{id:string;seq:number;firstSeq:number};
// A standard index arrives in final order. For mixed dates, retain one
// winner per id and use source order to resolve ties across chunk boundaries.
export async function readRustIndexEntries(indexPath:string,ids?:string[],limit?:number):Promise<CodexSessionIndexEntry[]>{
  const sorted:CodexSessionIndexEntry[]=[];
  const winners=new Map<string,{entry:CodexSessionIndexEntry;updatedAt:string;seq:number;firstSeq:number}>();
  let count=0;
  const reply=await rustRead<{count:number}>('thread_index',{index:indexPath,ids,limit},chunk=>{
    for(const row of chunk as (CodexSessionIndexEntry|RankedIndexEntry)[]){
      count++;
      if(!('seq' in row)){sorted.push(row);continue;}
      const {seq,firstSeq,...entry}=row;
      const key=entry.id.trim(),previous=winners.get(key),updatedAt=normalizeIso(entry.updated_at);
      const order=previous?compareNormalizedIso(updatedAt,previous.updatedAt):1;
      if(!previous||order>0||(order===0&&seq>previous.seq))winners.set(key,{entry,updatedAt,seq,firstSeq});
    }
  });
  if(reply?.count!==count)throw Error('Codex 会话索引暂不可用');
  if(!winners.size)return sorted;
  return [...winners.values()].sort((a,b)=>compareNormalizedIso(b.updatedAt,a.updatedAt)||a.firstSeq-b.firstSeq)
    .slice(0,limit).map(winner=>winner.entry);
}

// Preserve inventory order across batches. Rust returns the first readable header for each id.
async function readMissingSessionMetadata(codexHome: string, ids: Set<string>): Promise<Map<string, CodexSessionMeta>> {
  const result = new Map<string, CodexSessionMeta>();
  if (!ids.size) return result;
  const files = await listSessionFiles(path.join(codexHome, "sessions"));
  const uuidIds = new Set([...ids].filter(id => rolloutThreadId.test(id)));
  const otherIds = [...ids].filter(id => !rolloutThreadId.test(id));
  const matched: { id: string; file: string }[] = [];
  for (const file of files) {
    const name = path.basename(file);
    const uuid = rolloutThreadId.exec(name)?.[0];
    const id = uuid && uuidIds.has(uuid) ? uuid : otherIds.find(candidate => name.includes(candidate));
    if (id) matched.push({ id, file });
  }
  for (let offset=0;offset<matched.length;offset+=128) {
    const items=matched.slice(offset,offset+128).filter(({id})=>!result.has(id));
    if(!items.length)continue;
    const rows=await rustRead<Record<string,CodexSessionMeta>>('thread_index',{items});
    if(!rows)throw Error('Codex 会话元数据暂不可用');
    for(const [id,meta] of Object.entries(rows))result.set(id,meta);
  }
  return result;
}

const rolloutThreadId=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function findSessionFiles(codexHome: string, threadId: string): Promise<string[]> {
  const files = await listSessionFiles(path.join(codexHome, "sessions"));
  const matches = files.filter((file) => path.basename(file).includes(threadId));
  // Archiving moves the rollout while the active directory inventory is
  // still warm. Follow the native index after expiry, and the same filename
  // in archived_sessions while the index catches up with the move.
  if(!matches.length&&rolloutThreadId.test(threadId)){
    const indexed=await desktopThreadRollout(threadId);
    if(indexed&&path.basename(indexed).includes(threadId))matches.push(indexed);
  }
  const dated=await Promise.all(matches.map(async file=>{
    try{return {file,mtime:(await fs.stat(file)).mtimeMs};}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    for(const candidate of [file,path.join(codexHome,'archived_sessions',path.basename(file))]){
      try{
        return await resolveRollout(candidate);
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
  }));
  return dated.filter(row=>row!==undefined).sort((a,b)=>a.mtime-b.mtime).map(row=>row.file);
}

const fileInventories = new Map<string, { expires: number; result: Promise<string[]> }>();

async function listSessionFiles(root: string): Promise<string[]> {
  const cached = fileInventories.get(root);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = scanSessionFiles(root, !cached);
  result.catch(()=>{if(fileInventories.get(root)?.result===result)fileInventories.delete(root);});
  fileInventories.set(root, { expires: Date.now() + 5000, result });
  return result;
}

async function scanSessionFiles(root: string, refresh: boolean): Promise<string[]> {
  const inventory = await rustRead<string[]>('session_files', {root,refresh});
  if (!inventory) throw Object.assign(new Error('会话文件列表暂不可用'), {statusCode:503});
  return uniqueRollouts(inventory);
}

function uniqueRollouts(files: Iterable<string>): string[] {
  const unique=new Map<string,string>();
  for (const file of files) {
    const key=canonicalRollout(file);
    if(!unique.has(key)||!file.endsWith('.zst'))unique.set(key,file);
  }
  return [...unique.values()];
}

const EPOCH_ISO = new Date(0).toISOString();

function normalizeIso(value?: string): string {
  const timestamp = Date.parse(value || "");
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : EPOCH_ISO;
}

function compareNormalizedIso(a: string, b: string): number {
  // Ordinary normalised years are fixed-width (YYYY-...), so code-unit order
  // matches chronological order. Extended years (+010000-..., -000001-...)
  // are not fixed-width against them, so keep localeCompare for those.
  if (a.charCodeAt(4) === 45 && b.charCodeAt(4) === 45) return a < b ? -1 : a > b ? 1 : 0;
  return a.localeCompare(b);
}

function latestIso(left: string, right?: string): string {
  const leftIso = normalizeIso(left);
  // No right still compares against the epoch, preserving the pre-epoch
  // (negative timestamp) behaviour instead of always keeping left.
  const rightIso = right === undefined ? EPOCH_ISO : normalizeIso(right);
  return compareNormalizedIso(leftIso, rightIso) >= 0 ? leftIso : rightIso;
}

function meaningfulStoredTitle(title: string): boolean {
  const normalized = title.trim();
  return normalized !== "" && normalized !== "新对话" && normalized !== "未命名会话" && !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(normalized) && !normalized.startsWith("对话 · ");
}

function eventFromCodexSessionLine(line: string, threadId: string, parsedRow?:unknown): GatewayEvent | null {
  if(parsedRow===undefined&&ignoredHistoryLine(line))return null;
  let row: unknown=parsedRow;
  try {
    if(row===undefined)row = JSON.parse(line);
  } catch {
    return null;
  }
  const record = readRecord(row);
  const type = readString(record?.type);
  const payload = readRecord(record?.payload);
  if (!payload) {
    return null;
  }
  if(type==='compacted')return {type:'context.compaction',threadId,title:'上下文已自动压缩',text:compactionSummary(payload.message),status:'ok'};

  if (type === "event_msg" && readString(payload.type) === "user_message") {
    const notification=subagentNotificationEvent(payload.message,threadId);if(notification)return notification;
    const delegated=delegatedMessage(payload.message);
    if(delegated)return {type:'user.message',threadId,...delegated,userVisible:true};
    const reply=desktopQuestionReply(readString(payload.message)??'');
    if(reply)return {type:'user.message',threadId,text:reply.text,questionReplyId:reply.callId,questionReplies:reply.replies,userVisible:true};
    const text = visibleLegacyUserText(readString(payload.message) ?? "");
    return text ? { type: "user.message", threadId, ...splitDesktopAttachments(text), userVisible: true } : null;
  }

  if (type === "event_msg" && readString(payload.type) === "agent_message") {
    const text = readString(payload.message)?.trim();
    if (text && isInjectedContext(text)) {
      return null;
    }
    const phase = messagePhase(payload.phase);
    const itemId = readString(payload.id) ?? readString(payload.item_id);
    const turnId = readString(payload.turn_id);
    return text ? {
      type: "message.delta",
      threadId,
      text,
      textComplete: true,
      ...(itemId ? { itemId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(phase ? { phase } : {}),
    } : null;
  }

  if(type==='event_msg') {
    const kind=readString(payload.type);
    if(kind==='task_started'){
      const trigger=readString(readRecord(payload.turn_attribution)?.turn_trigger);
      return {type:'turn.started',threadId,turnId:readString(payload.turn_id),
        ...(trigger==='automation_heartbeat_scheduled'?{messageSource:{kind:'schedule',name:'定时任务'}}:{})};
    }
    if(kind==='task_complete'||kind==='task_completed'||kind==='turn_aborted') return {type:'turn.completed',threadId,turnId:readString(payload.turn_id),status:kind==='turn_aborted'?'interrupted':'completed'};
    if(kind==='context_compacted'||kind==='context_compaction') return {type:'context.compaction',threadId,title:'压缩上下文',status:'ok'};
    if(kind==='context_compaction_started'||kind==='compaction_started')return {type:'context.compaction',threadId,title:'正在压缩上下文',status:'running'};
    if(kind==='exec_command_begin') return {type:'tool.started',threadId,itemId:readString(payload.call_id),title:'执行命令',toolName:'exec_command',detail:Array.isArray(payload.command)?payload.command.join(' '):readString(payload.command)};
    if(kind==='exec_command_end') return {type:'tool.completed',threadId,itemId:readString(payload.call_id),status:payload.exit_code===0?'ok':'error',...(typeof payload.exit_code==='number'?{exitCode:payload.exit_code}:{}),detail:readString(payload.aggregated_output)?.slice(-12000)};
  }

  if (type !== "response_item") {
    return null;
  }
  if(['function_call','custom_tool_call'].includes(String(payload.type))){
    const name=readString(payload.name)||'执行工具';
    if(name.split(/[.:/]/).at(-1)==='request_user_input_async')return desktopAsyncQuestionEvent(threadId,payload)??null;
    const raw=readString(payload.arguments)||readString(payload.input)||'';
    const collab=collabHistoryCallPresentation(readString(payload.name),readString(payload.namespace),raw);
    if(collab)return {type:'tool.started',threadId,itemId:readString(payload.call_id),toolName:collab.action,toolKind:'collabAgentToolCall',subagent:true,title:collab.title,detail:collab.detail};
    const activity=historyToolPresentation(name,raw);
    return {type:'tool.started',threadId,itemId:readString(payload.call_id),toolName:name,...activity};
  }
  if(['function_call_output','custom_tool_call_output'].includes(String(payload.type))){
    const notification=subagentNotificationEvent(payload.output,threadId);if(notification)return notification;
    const delegated=delegatedMessage(payload.output);
    if(delegated)return {type:'user.message',threadId,...delegated,userVisible:true};
    const collabOutput=collabHistoryOutputPresentation(readString(payload.output)||'');
    if(collabOutput)return {type:'tool.completed',threadId,itemId:readString(payload.call_id),toolName:collabOutput.action,toolKind:'collabAgentToolCall',subagent:true,title:collabOutput.title,status:'ok',detail:collabOutput.detail};
    return {type:'tool.completed',threadId,itemId:readString(payload.call_id),status:'ok',detail:(readString(payload.output)||'').slice(-12000)};
  }
  if(readString(payload.type)==='reasoning') {
    const summary=Array.isArray(payload.summary)?payload.summary.map(item=>readString(readRecord(item)?.text)||'').join('\n'):'';
    return summary?{type:'reasoning.summary',threadId,text:summary}:null;
  }
  if (readString(payload.type) !== "message") {
    return null;
  }
  const role = readString(payload.role);
  if (role !== 'user' && role !== 'assistant') return null;
  if(readString(payload.channel)==='analysis' || readString(payload.phase)==='analysis')return null;
  const notification=role==='user'?subagentNotificationEvent(contentText(payload.content),threadId):undefined;
  if(notification)return notification;
  const delegated=role==='user'?delegatedMessage(contentText(payload.content)):undefined;
  if(delegated)return {type:'user.message',threadId,...delegated,userVisible:true};
  const reply=role==='user'?desktopQuestionReply(contentText(payload.content)):null;
  if(reply)return {type:'user.message',threadId,text:reply.text,questionReplyId:reply.callId,questionReplies:reply.replies,userVisible:true};
  const text = role === 'user' ? visibleUserContent(payload) : contentText(payload.content).trim();
  if (role === "user") {
    const embedded=visibleEmbeddedImages(payload);
    if(!text&&!embedded.length)return null;
    const request = splitDesktopAttachments(text);
    const pathImages=request.attachments?.filter(file=>/\.(png|jpe?g|webp|gif)$/i.test(file.path)).length??0;
    const remaining=embedded.slice(pathImages).map((image,index)=>({
      name:`图片 ${pathImages+index+1}`,path:`history-embedded-image:${pathImages+index}.${image.mime}`,
    }));
    const attachments=[...(request.attachments??[]),...remaining];
    return { type: "user.message", threadId, ...request,
      ...(attachments.length?{attachments}:{}),userVisible: true };
  }
  if (!text || isInjectedContext(text)) return null;
  if (role === "assistant") {
    const phase = messagePhase(payload.phase);
    const itemId = readString(payload.id);
    const turnId = readString(payload.turn_id);
    return {
      type: "message.delta",
      threadId,
      text,
      textComplete: true,
      ...(itemId ? { itemId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(phase ? { phase } : {}),
    };
  }
  return null;
}

/** Native Codex collaboration actions, unified across surfaces: app-server
 * `collabAgentToolCall` items carry camelCase `tool` values (spawnAgent,
 * sendInput, wait, closeAgent, resumeAgent, sendMessage, followupTask,
 * interruptAgent, listAgents); rollout history carries snake_case function
 * names under the `collaboration` namespace (spawn_agent, send_message,
 * wait_agent, list_agents, and older send_input/close_agent/resume_agent). */
const COLLAB_ACTIONS: Record<string, string> = {
  spawnAgent: 'spawn_agent', spawn_agent: 'spawn_agent',
  sendInput: 'send_input', send_input: 'send_input',
  sendMessage: 'send_message', send_message: 'send_message',
  wait: 'wait_agent', waitAgent: 'wait_agent', wait_agent: 'wait_agent',
  closeAgent: 'close_agent', close_agent: 'close_agent',
  resumeAgent: 'resume_agent', resume_agent: 'resume_agent',
  followupTask: 'followup_task', followup_task: 'followup_task',
  interruptAgent: 'interrupt_agent', interrupt_agent: 'interrupt_agent',
  listAgents: 'list_agents', list_agents: 'list_agents',
};
const COLLAB_TITLES: Record<string, string> = {
  spawn_agent: '启动子代理',
  send_input: '发送给子代理',
  send_message: '发送子代理消息',
  wait_agent: '等待子代理',
  close_agent: '关闭子代理',
  resume_agent: '恢复子代理',
  followup_task: '跟进子代理任务',
  interrupt_agent: '中断子代理',
  list_agents: '列出子代理',
};
export function collabActionName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const tail = raw.split(/[.:/]/).at(-1) ?? '';
  return COLLAB_ACTIONS[raw] ?? COLLAB_ACTIONS[tail];
}
function truncatedCollabValue(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(0, 4000);
  if (Array.isArray(value)) return value.map(truncatedCollabValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, truncatedCollabValue(v)]));
  return value;
}
function collabDetailString(value: unknown): string {
  return JSON.stringify(value)?.slice(0, 12000) ?? '';
}
/**
 * Presentation for a live app-server collaboration item. Only fields the
 * item actually carries are copied into detail (sender/receiver thread ids,
 * prompt, model, reasoning effort, per-agent states); nothing is synthesized.
 */
export function collabItemPresentation(item: Record<string, unknown>): { action: string; title: string; detail: string } | undefined {
  const detail: Record<string, unknown> = {};
  const put = (key: string, value: unknown) => { if (value !== undefined && value !== null) detail[key] = truncatedCollabValue(value); };
  if (readString(item.type) === 'collabAgentToolCall') {
    const action = collabActionName(item.tool) ?? collabActionName(item.name);
    if (!action) return undefined;
    detail.action = action;
    put('tool', item.tool); put('status', item.status);
    put('senderThreadId', item.senderThreadId);
    if (Array.isArray(item.receiverThreadIds)) put('receiverThreadIds', item.receiverThreadIds.filter((v): v is string => typeof v === 'string'));
    else put('receiverThreadIds', item.receiverThreadIds);
    put('prompt', item.prompt); put('model', item.model); put('reasoningEffort', item.reasoningEffort);
    put('agentsStates', item.agentsStates);
    return { action, title: COLLAB_TITLES[action] ?? action, detail: collabDetailString(detail) };
  }
  if (readString(item.type) === 'subAgentActivity') {
    const kind = readString(item.kind);
    detail.action = 'subagent_activity';
    put('kind', item.kind); put('status', item.status);
    put('agentThreadId', item.agentThreadId); put('agentPath', item.agentPath);
    put('senderThreadId', item.senderThreadId); put('receiverThreadIds', item.receiverThreadIds);
    put('model', item.model); put('prompt', item.prompt);
    const title = kind === 'started' ? '子代理已启动' : kind === 'completed' ? '子代理已完成' : '子代理活动';
    return { action: 'subagent_activity', title, detail: collabDetailString(detail) };
  }
  return undefined;
}
/** Rollout `function_call` in the collaboration namespace (or a plain native
 * collab function name): concrete action plus the parsed argument fields. */
export function collabHistoryCallPresentation(name: string | undefined, namespace: string | undefined, raw: string): { action: string; title: string; detail: string } | undefined {
  const action = collabActionName(name);
  if (!action) return undefined;
  const namespaced = namespace === 'collaboration' || (name?.startsWith('collaboration.') ?? false);
  // A plain collab function name is native vocabulary; MCP bridges use
  // distinct cross_harness_* / mcp__ names and never collide here.
  if (!namespaced && namespace !== undefined) return undefined;
  const detail: Record<string, unknown> = { action, ...(namespace ? { namespace } : {}) };
  let args: Record<string, unknown> | undefined;
  try { const parsed = JSON.parse(raw); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>; } catch { /* keep raw below */ }
  if (args) for (const [k, v] of Object.entries(args)) detail[k] = truncatedCollabValue(v);
  else detail.arguments = raw.slice(0, 4000);
  return { action, title: COLLAB_TITLES[action] ?? action, detail: collabDetailString(detail) };
}
/** Completed rollout outputs whose JSON shape identifies the collab action
 * (spawn_agent -> {task_name}, list_agents -> {agents}, wait_agent ->
 * {message, timed_out}). Ambiguous outputs (e.g. empty send_message output)
 * stay generic instead of inventing an action; the started event already
 * carries the concrete action for the same call_id. */
export function collabHistoryOutputPresentation(output: string): { action: string; title: string; detail: string } | undefined {
  // Ordinary command output isn't a collaboration record.
  if(!output.trimStart().startsWith('{'))return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const action = typeof record.task_name === 'string' && Object.keys(record).length === 1 ? 'spawn_agent'
    : Array.isArray(record.agents) ? 'list_agents'
    : typeof record.timed_out === 'boolean' && typeof record.message === 'string' ? 'wait_agent' : undefined;
  if (!action) return undefined;
  return { action, title: COLLAB_TITLES[action] ?? action, detail: collabDetailString({ action, ...(truncatedCollabValue(record) as Record<string, unknown>) }) };
}

export function historyToolPresentation(name:string,raw:string):{title:string;detail:string} {
  let command='';
  let patch='';
  const wrapper=/^(functions\.)?exec$/.test(name);
  if(/apply_patch/.test(name)&&raw.trimStart().startsWith('*** Begin Patch'))patch=raw;
  if(wrapper){
    const call=/tools\.apply_patch\(\s*("(?:\\.|[^"\\])*")\s*\)/s.exec(raw);
    if(call)try{patch=JSON.parse(call[1]);}catch{}
  }
  const imagePaths:string[]=[];
  const literal=(value:string):string=>value[0]==='"'?JSON.parse(value):value.slice(1,-1).replace(/\\'/g,"'").replace(/\\\\/g,'\\');
  // A wrapper may contain raw JS or a patch instead of JSON arguments.
  let args:Record<string,unknown>|undefined;
  if(raw.trimStart().startsWith('{'))try{args=JSON.parse(raw);}catch{}
  if(/view_image|imageview/i.test(name)&&typeof args?.path==='string')imagePaths.push(args.path);
  for(const match of raw.matchAll(/tools\.view_image\s*\(\s*\{\s*path\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g)){
    try{imagePaths.push(literal(match[1]));}catch{}
  }
  if(args){
    command=typeof args.cmd==='string'?args.cmd:typeof args.command==='string'?args.command:'';
    if(/apply_patch|edit_file|write_file/i.test(name)) {
      patch=[args.patch,args.input,args.content].find((value):value is string=>typeof value==='string'&&value.includes('*** Begin Patch'))??patch;
    }
    if(wrapper&&typeof args.code==='string'){
      const call=/tools\.apply_patch\(\s*("(?:\\.|[^"\\])*")\s*\)/s.exec(args.code);
      if(call)try{patch=JSON.parse(call[1]);}catch{}
    }
  }
  if(wrapper){
    const commands=[...raw.matchAll(/\bcmd\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g)].flatMap(match=>{
      try{return [match[1][0]==='"'?JSON.parse(match[1]):match[1].slice(1,-1).replace(/\\'/g,"'").replace(/\\n/g,'\n')];}catch{return [];}
    });
    if(commands.length)command=commands.join('\n\n');
  }
  const title=command?(imagePaths.length?'运行命令 · 查看图片':'运行命令'):/view_image|imageview/i.test(name)||wrapper&&/tools\.view_image\s*\(/.test(raw)?'查看图片':
    /apply_patch|edit_file|write_file/i.test(name)||wrapper&&/tools\.apply_patch\s*\(/.test(raw)?'编辑文件':
    command?'运行命令':wrapper?'执行工具':name;
  const previews=[...new Set(imagePaths)].filter(p=>!/[<>\r\n]/.test(p)).map(p=>`![查看图片](<${p.replaceAll('\\','/')}>)`).join('\n');
  const visiblePatch=patch.length>200000?patch.slice(0,200000)+'\n…（补丁过长，仅显示前 20 万字符）':patch;
  return {title,detail:[visiblePatch||command.slice(0,12000)||(!previews?raw.slice(0,12000):''),previews].filter(Boolean).join('\n\n')};
}

export function desktopAsyncQuestionEvent(threadId:string,item:Record<string,unknown>|undefined):Extract<GatewayEvent,{type:'approval.requested'}>|undefined {
  if(!item)return;
  const name=readString(item.tool)||readString(item.name)||'';
  if(name.split(/[.:/]/).at(-1)!=='request_user_input_async')return;
  const callId=readString(item.call_id)||readString(item.callId)||readString(item.id);
  const input=item.arguments??item.input;
  const detail=desktopQuestionDetail(typeof input==='string'?input:JSON.stringify(input??{}));
  if(callId&&detail)return {type:'approval.requested',threadId,approvalId:`desktop-question:${callId}`,approvalType:'question',
    eventId:`desktop-question:${callId}`,title:'需要你的回答',detail};
}

function desktopQuestionDetail(input:string):string|null {
  try{
    const data=JSON.parse(input);
    if(!Array.isArray(data.questions)||data.questions.length<1||data.questions.length>3)return null;
    const questions=data.questions.map((item:unknown,index:number)=>{
      const row=readRecord(item);
      const title=readString(row?.title)||readString(row?.question);
      if(!title)return null;
      const options=Array.isArray(row?.options)?row.options.map((value:unknown)=>typeof value==='string'?{label:value}:readRecord(value)).filter(Boolean):[];
      return {id:String(index),question:title,options};
    });
    return questions.every(Boolean)?JSON.stringify({questions}):null;
  }catch{return null;}
}

export function formatDesktopQuestionReply(approvalId:string,detail:string,answers:Record<string,{answers:string[]}>):string {
  const callId=approvalId.slice('desktop-question:'.length);
  if(!approvalId.startsWith('desktop-question:')||!callId)throw new Error('无效的问题编号');
  const questions=JSON.parse(detail).questions as {id:string;question:string}[];
  if(!questions.length||Object.keys(answers).length!==questions.length||questions.some(item=>!answers[item.id]?.answers[0]?.trim()))throw new Error('请回答所有问题');
  const rows=questions.map(item=>({questionItemId:JSON.stringify(['request_user_input_async',callId,Number(item.id)]),question:item.question,answer:answers[item.id].answers[0].trim()}));
  return `<send_user_message_question_reply>\n${JSON.stringify(rows)}\n</send_user_message_question_reply>`;
}

function desktopQuestionReply(input:string):{callId:string;text:string;replies?:{question:string;answer:string}[]}|null {
  const match=/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/i.exec(input.trim());
  if(!match)return null;
  try{
    const rows=JSON.parse(match[1]);
    if(!Array.isArray(rows)||!rows.length)return null;
    const first=readRecord(rows[0]);
    const identity=JSON.parse(readString(first?.questionItemId)||'');
    const callId=Array.isArray(identity)&&identity[0]==='request_user_input_async'?readString(identity[1]):undefined;
    const answers=rows.map((row:unknown)=>readString(readRecord(row)?.answer)).filter((answer):answer is string=>!!answer);
    const replies=rows.map((value:unknown)=>{const row=readRecord(value);return {question:readString(row?.question)||'',answer:readString(row?.answer)||''};});
    return callId&&answers.length?{callId,text:answers.join('\n'),...(replies.every(row=>row.question.trim()&&row.answer.trim())?{replies}:{})}:null;
  }catch{return null;}
}

export function pendingDesktopQuestions(threadId:string,events:GatewayEvent[],resolvedApprovalIds:string[]=[]):PendingApproval[] {
  const resolved=new Set(resolvedApprovalIds);
  const open=new Map<string,Extract<GatewayEvent,{type:'approval.requested'}>>();
  for(const event of events){
    // A new turn supersedes old asynchronous prompts. Steering within a turn does not.
    if(event.type==='turn.started')open.clear();
    if(event.type==='approval.requested'&&event.approvalType==='question'&&event.approvalId?.startsWith('desktop-question:'))open.set(event.approvalId,event);
    if(event.type==='user.message'){
      if(event.questionReplyId)open.delete(`desktop-question:${event.questionReplyId}`);
    }
    if(event.type==='approval.resolved')open.delete(event.approvalId);
  }
  return [...open.values()].filter(event=>!resolved.has(event.approvalId!))
    .map(event=>({id:event.approvalId!,rpcId:event.approvalId!,method:'desktop/request_user_input_async',threadId,approvalType:'question' as const,title:event.title,detail:event.detail,status:'pending' as const,createdAt:event.createdAt||new Date().toISOString()}));
}

export function splitDesktopAttachments(text: string): {text:string;attachments?:{name:string;path:string}[]} {
  const wrapper=/^# Files mentioned by the user:\s*\n([\s\S]*?)\n## My request(?: for Codex)?:[ \t]*(?:\r?\n)?([\s\S]*)$/i.exec(text.trim());
  const attachments=wrapper?[...wrapper[1].matchAll(/^## (.+?): ([^\r\n]+)$/gm)].map(match=>({name:match[1],path:match[2]})):[];
  let message=wrapper?wrapper[2]:text;
  message=message.replace(/<image\s+name=(?:\[([^\]\r\n]+)\]|"([^"\r\n]+)")\s+path="([^"\r\n]+)"\s*>\s*(?:<\/image>)?/gi,(_whole,_bracket:string,_quoted:string,file:string)=>{
    attachments.push({name:_bracket||_quoted||path.basename(file),path:file});
    return '';
  }).trim();
  message=stripAmbientBrowserContext(message);
  const seen=new Set<string>();
  const unique=attachments.filter(file=>{const key=file.path.replace(/\\/g,'/').toLowerCase();if(seen.has(key))return false;seen.add(key);return true});
  return unique.length?{text:message,attachments:unique}:{text:message};
}

function stripAmbientBrowserContext(input:string):string {
  let removed=false;
  let text=input.replace(/<in-app-browser-context source="ambient-ui-state">([\s\S]*?)<\/in-app-browser-context>\s*/gi,(whole,body:string)=>{
    if(!body.includes('This block is automatically supplied ambient UI state'))return whole;
    removed=true;return '';
  }).trim();
  if(removed)text=text.replace(/^## My request(?: for Codex)?:\s*/i,'');
  return text.trim();
}

function contentText(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((item) => {
      const record = readRecord(item);
      return readString(record?.text) ?? "";
    })
    .filter(Boolean)
    .join("\n");
}

function isInjectedContext(text: string): boolean {
  return text.includes("<codex_internal_context") ||
    text.startsWith("# AGENTS.md instructions") ||
    text.startsWith("<environment_context>") ||
    text.startsWith("<permissions instructions>") ||
    text.startsWith("<app-context>") ||
    text.startsWith("<collaboration_mode>") ||
    text.startsWith("<skills_instructions>") ||
    text.startsWith("<plugins_instructions>");
}

function isInternalContentKind(kind: string): boolean {
  return kind.endsWith('.instructions') || kind === 'plugins.recommendations' ||
    kind === 'environments.environment_context' || kind === 'additional_content.codex_apps_open_page';
}

export function visibleUserContent(payload: Record<string, unknown>): string {
  const content = Array.isArray(payload.content) ? payload.content : [];
  const metadata = readRecord(payload.internal_chat_message_metadata_passthrough);
  const kinds = Array.isArray(metadata?.content_item_kinds) ? metadata.content_item_kinds : [];
  // Desktop labels each content item, including user-role instruction/context
  // items. Use that provenance before inspecting text that a user may quote.
  if (kinds.length === content.length && kinds.every(kind => typeof kind === 'string')) {
    return content.map((item, index) => {
      const kind = kinds[index] as string;
      const text = readString(readRecord(item)?.text) ?? '';
      if (isInternalContentKind(kind)) return '';
      return kind.startsWith('user.') ? visibleDesktopUserText(text) : visibleLegacyUserText(text);
    }).filter(Boolean).join('\n').trim();
  }
  if (kinds.length && kinds.every(kind => typeof kind === 'string' && isInternalContentKind(kind))) return '';
  return visibleLegacyUserText(contentText(content));
}

function visibleEmbeddedImages(payload:Record<string,unknown>):Array<{url:string;mime:string}> {
  const content=Array.isArray(payload.content)?payload.content:[];
  const metadata=readRecord(payload.internal_chat_message_metadata_passthrough);
  const kinds=Array.isArray(metadata?.content_item_kinds)?metadata.content_item_kinds:[];
  if(kinds.length&&(kinds.length!==content.length||!kinds.every(kind=>typeof kind==='string')))return [];
  return content.flatMap((item,index)=>{
    const part=readRecord(item);
    if(readString(part?.type)!=='input_image'||kinds.length&&!(kinds[index] as string).startsWith('user.'))return [];
    const url=readString(part?.image_url);
    const mime=url&&/^data:image\/(png|jpeg|webp|gif);base64,/.exec(url)?.[1];
    return url&&mime?[{url,mime}]:[];
  });
}

function visibleDesktopUserText(input: string): string {
  const text = input.trim().replace(/^<cmc-session-instructions>\s*[\s\S]*?<\/cmc-session-instructions>\s*/i,'');
  // Desktop records an interruption notice as a user-role item. It is a
  // control marker, not a message composed by the user.
  if (/^<turn_aborted>\s*The user interrupted the previous turn on purpose\.[\s\S]*?<\/turn_aborted>\s*$/i.test(text)) return '';
  return text;
}

function visibleLegacyUserText(input: string): string {
  let text = visibleDesktopUserText(input);
  const pageEvent=/^<external_codex_apps_open_page>\s*([\s\S]*?)\s*<\/external_codex_apps_open_page>\s*$/i.exec(text);
  if(pageEvent){
    try{
      const page=readRecord(JSON.parse(pageEvent[1]));
      if(page&&Object.keys(page).length===1&&'page_id' in page&&(page.page_id===null||typeof page.page_id==='string'))return '';
    }catch{}
  }
  let removed = false;
  // Older rollouts have no content provenance. Remove complete, known context
  // wrappers from the prefix while retaining a real request that follows them.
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
  if (isInjectedContext(text) || /^<recommended_plugins\b/i.test(text)) return '';
  return text.trim();
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function messagePhase(value: unknown): "commentary" | "final_answer" | undefined {
  const phase = readString(value);
  return phase === "commentary" || phase === "final_answer" ? phase : undefined;
}
