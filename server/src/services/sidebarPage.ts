import path from 'node:path';
import {z} from 'zod';
import type {ThreadRecord} from '../types.js';
import type {SourceState} from './sourceSnapshotCache.js';
import {threadAgent} from './agentProtocol.js';
import {agyDesktopSessions,agySessionHarness} from './agyDesktopSessions.js';
import {subagentActive,subagentSidebarPage,subagentThreadScope,subagentHistoryPage,subagentHistoryFamilies,runningSubagentScope,runningSubagentPage} from './subagentThreads.js';
import type {SidebarDeltaCache} from './sidebarDelta.js';

export function isInternalSubagentText(value:unknown):boolean{
  if(typeof value!=='string'||!value)return false;
  return value.includes('你是父会话派发的统一子代理')
    ||value.includes('继续同一子任务：沿用原子会话与模型')
    ||value.includes('本轮权限（父会话实际授予）：')
    ||/项目目录：[^\n\r]*\r?\n\s*本轮权限（父会话实际授予）/.test(value);
}

export function cleanSubagentTaskText(value:unknown):string|undefined{
  if(typeof value!=='string')return undefined;
  if(!isInternalSubagentText(value))return value;
  const marker='本轮任务：';
  const at=value.indexOf(marker);
  if(at>=0){
    return value.slice(at+marker.length).split(/\r?\n/).map(line=>line.trim()).find(Boolean);
  }
  const boilerplate=/^(项目目录：|本轮权限（父会话实际授予）：|继续同一子任务：|你是父会话派发的统一子代理|按分工执行|按约定格式回报|-\s*(审批|写入|只读)(?:[：:]|$))/;
  return value.split(/\r?\n/).map(line=>line.trim()).find(line=>line&&!boilerplate.test(line));
}

// Desktop Codex reports cwd as an extended-length path (\\?\D:\...), while
// mobile-created and subagent threads keep the plain form. Comparing them
// verbatim drops every desktop thread from a project-filtered page, so both
// sides are reduced to the same plain absolute path first.
export function normalizeProjectPath(value:string){
  const plain=/^\\\\\?\\UNC\\/i.test(value)?'\\\\'+value.slice(8):value.replace(/^\\\\\?\\/,'');
  return path.resolve(plain).toLowerCase();
}

/** Each native index follows its own filter, including explicitly retained threads. */
export function nativeSidebarAgents(agent?:string,retained:Iterable<string>=[]):('claude'|'deepseek'|'zcode')[]{
  const ids=[...retained];
  return (['claude','deepseek','zcode'] as const).filter(native=>!agent||agent===native||ids.some(id=>id.startsWith(native+'-')));
}

export const sidebarPageQuery=z.object({
  limit:z.coerce.number().int().min(1).max(20000).optional(),
  agent:z.enum(['codex','claude','antigravity','agy-desktop','grok','deepseek','hermes','opencode','zcode','pi','commandcode','acp']).optional(),
  project:z.string().max(4096).optional(),
  filter:z.enum(['all','running','unread']).optional(),
  threadId:z.string().max(256).optional(),
  include:z.string().max(4096).optional(),
  delta:z.enum(['1']).optional(),
  since:z.string().max(64).optional(),
  keep:z.string().max(8192).optional(),
  // Opt-in cursor for the finished-agent collection. Absent for legacy clients,
  // whose sidebar keeps the pre-existing family expansion.
  subagents:z.enum(['running','history']).optional(),
  cursor:z.string().max(4096).optional(),
  parent:z.string().max(256).optional(),
});

export {sidebarPage} from './subagentThreads.js';

export type ThreadsQuery=z.infer<typeof sidebarPageQuery>;

export type ThreadsResponseDeps={
  listSources:()=>Promise<{threads:ThreadRecord[];sourceStates:Record<string,SourceState>}>;
  cloudList:()=>Promise<{threads:ThreadRecord[];error:string;status:SourceState['status']}>;
  cloudSnapshotsList:()=>Promise<ThreadRecord[]>;
  isHidden:(id:string)=>boolean;
  sideParent:(id:string)=>string|undefined;
  ownsThread:(id:string)=>boolean;
  linkedTask:(id:string)=>{parentId:string;name?:string|null;model?:string|null;effort?:string|null;hidden?:boolean|number}|undefined;
  readAgentMetaBatch:(ids:readonly string[])=>Map<string,any>|Promise<Map<string,any>>;
  /** Optional small-field projection (session/transport/actualModel/model/effort)
   * for sidebar meta reads; falls back to readAgentMetaBatch when absent. */
  readAgentMetaProjectionBatch?:(ids:readonly string[])=>Map<string,any>|Promise<Map<string,any>>;
  hasAgentHistoryBatch:(ids:readonly string[])=>Set<string>|Promise<Set<string>>;
  terminalStates?:(ids:string[])=>Promise<Map<string,ThreadRecord['status']>>|undefined;
  readStatus:(thread:ThreadRecord)=>ThreadRecord['status'];
  withReadState:(threads:ThreadRecord[])=>Promise<ThreadRecord[]>;
  readGoals:()=>Map<string,any>;
  deltaCache:SidebarDeltaCache;
  linksRevision?:()=>object|undefined;
  viewRevision?:()=>string;
  goalsRevision?:()=>object|null;
  agyIsConfirmedDeleted?:(id:string)=>boolean;
        agyIsUnavailableMirror?:(id:string)=>boolean;
        /** Read behind the bounded subagent probe (probeFamilyRoots): the same
         * sources as listSources, merged for these conversations' families only. */
        probeSources?:(roots:string[])=>Promise<{threads:ThreadRecord[];sourceStates:Record<string,SourceState>}>;
};

const emptyThreads:ThreadRecord[]=[];
const graphs=new WeakMap<SidebarDeltaCache,SidebarGraph[]>();
const pageScope=(query:ThreadsQuery)=>'threads:'+[
  query.limit,query.agent,query.project,query.filter,query.threadId,query.include,
  query.keep,query.subagents,query.cursor,query.parent,
].map(value=>value===undefined?'-':String(value).length+':'+value).join('|');

function createSidebarGraph(local:ThreadRecord[],cloud:ThreadRecord[],snapshots:ThreadRecord[],deps:ThreadsResponseDeps,linksRevision:object|undefined){
  const rawThreads=cloud.length||snapshots.length
    ?[...snapshots,...cloud,...local].sort((a,b)=>(b.updatedAt<a.updatedAt?-1:b.updatedAt>a.updatedAt?1:0))
    :local;
  const rawIndex=new Map<string,number>();
  const rowsById=new Map<string,ThreadRecord>();
  const linkedById=new Map<string,NonNullable<ReturnType<ThreadsResponseDeps['linkedTask']>>>();
  const pinned:ThreadRecord[]=[];
  let mayHaveSubagents=false,hasAgy=false;
  rawThreads.forEach((thread,index)=>{
    if(thread.id.startsWith('antigravity-'))hasAgy=true;
    rawIndex.set(thread.id,index);
    rowsById.set(thread.id,thread);
    const link=deps.linkedTask(thread.id);
    if(link)linkedById.set(thread.id,link);
    if(thread.subagent||link)mayHaveSubagents=true;
    if((thread.pinnedIndex??-1)>=0)pinned.push(thread);
  });
  const parentOf=(thread:ThreadRecord)=>thread.subagent?.parentThreadId||linkedById.get(thread.id)?.parentId;
  const internalSubagentIds=new Set<string>();
  for(const thread of rawThreads){
    if(Boolean(parentOf(thread))||isInternalSubagentText(thread.title)||isInternalSubagentText(thread.subagent?.task)){
      internalSubagentIds.add(thread.id);mayHaveSubagents=true;
    }
  }
  const childrenByParent=new Map<string,ThreadRecord[]>();
  const isChildInRaw=new Set<string>();
  if(mayHaveSubagents)for(const thread of rawThreads){
    const parent=parentOf(thread);
    if(!parent||!rowsById.has(parent))continue;
    isChildInRaw.add(thread.id);
    const children=childrenByParent.get(parent);
    if(children)children.push(thread);
    else childrenByParent.set(parent,[thread]);
  }
  const order=(rows:ThreadRecord[])=>rows.sort((a,b)=>rawIndex.get(a.id)!-rawIndex.get(b.id)!);
  return {revision:Symbol(),local,cloud,snapshots,linksRevision,rawThreads,rowsById,rawById:mayHaveSubagents?rowsById:undefined,
    linkedById,mayHaveSubagents,hasAgy,parentOf,childrenByParent,isChildInRaw,pinned,order,internalSubagentIds};
}
type SidebarGraph=ReturnType<typeof createSidebarGraph>;

// Single-flight for simultaneous identical sidebar reads: concurrent polls
// with the same canonical query (including delta/since) and the same
// view/goals/links revisions share one execution instead of running the
// source merge, graph build, meta batches and read-state pass five times.
// A revision mismatch never joins the previous entry, so different scopes,
// sources or permission-derived views cannot mix — but it registers its own
// entry, replacing the stale one, so concurrent polls of the new revision
// still merge with each other. The replaced entry keeps serving its existing
// waiters, and its cleanup removes the slot only if it is still current
// (it never deletes the newer record). Entries are dropped as soon as the
// shared promise settles, success or failure — no TTL, no stale sharing.
const sidebarInflight=new WeakMap<SidebarDeltaCache,Map<string,{promise:Promise<SidebarThreadsResponse>;view:unknown;goals:unknown;links:unknown}>>();
type SidebarThreadsResponse=Awaited<ReturnType<typeof buildSidebarThreadsResponseUncached>>;

// Length-prefixed like pageScope: an absent value ('-') must never collide
// with a literal since/delta of '-' or ''.
const flightKeyPart=(value:string|undefined)=>value===undefined?'-':value.length+':'+value;

/**
 * Bounded subagent probe: `limit=1&subagents=running&include=<1-40 ids>`,
 * optionally `agent=codex`. It asks for those conversations' families, yet
 * the full read prices every request by the whole directory, so a burst of
 * batched probes after a reconnect costs one full merge and graph per batch.
 */
function probeFamilyRoots(query:ThreadsQuery):string[]|undefined{
  if(query.limit!==1||query.subagents!=='running')return undefined;
  if(query.agent!==undefined&&query.agent!=='codex')return undefined;
  for(const value of [query.project,query.filter,query.threadId,query.delta,query.since,query.keep,query.cursor,query.parent]){
    if(value!==undefined)return undefined;
  }
  const ids=query.include?.split(',').filter(Boolean)??[];
  return ids.length>=1&&ids.length<=40?ids:undefined;
}

async function buildFamilyProbeResponse(roots:string[],query:ThreadsQuery,deps:ThreadsResponseDeps):Promise<SidebarThreadsResponse>{
  // Start both cloud reads before the family source so their waits overlap
  // the local merge instead of stacking after it; filtering still happens
  // once the family is known, and the catches mirror the uncached build's
  // so a probe-source failure cannot surface an unhandled cloud rejection.
  const cloudListPromise=deps.cloudList().catch(err=>({threads:emptyThreads,error:err instanceof Error?err.message:String(err),status:'unavailable' as const}));
  const cloudSnapsPromise=deps.cloudSnapshotsList().catch(()=>emptyThreads);
  const local=await deps.probeSources!(roots);
  const wanted=new Set(roots);
  const family=new Set(local.threads.map(thread=>thread.id));
  const inFamily=(thread:ThreadRecord)=>{
    const parent=thread.subagent?.parentThreadId;
    return wanted.has(thread.id)||family.has(thread.id)||Boolean(parent&&family.has(parent));
  };
  return buildSidebarThreadsResponseUncached(query,{
    ...deps,
    listSources:()=>Promise.resolve(local),
    // Cloud rows come from their own cached lists; keep the requested ids and
    // the ones the family already names so the answer stays that conversation's own.
    cloudList:async()=>{const result=await cloudListPromise;return {...result,threads:result.threads.filter(inFamily)};},
    cloudSnapshotsList:async()=>(await cloudSnapsPromise).filter(inFamily),
    probeSources:undefined,
  },true);
}

export function buildSidebarThreadsResponse(query:ThreadsQuery,deps:ThreadsResponseDeps):Promise<SidebarThreadsResponse>{
  const key=pageScope(query)+'|'+flightKeyPart(query.delta)+'|'+flightKeyPart(query.since);
  let slots=sidebarInflight.get(deps.deltaCache);
  if(!slots){slots=new Map();sidebarInflight.set(deps.deltaCache,slots);}
  const view=deps.viewRevision?.(),goals=deps.goalsRevision?.(),links=deps.linksRevision?.();
  const existing=slots.get(key);
  if(existing&&existing.view===view&&existing.goals===goals&&existing.links===links)return existing.promise;
  const probe=deps.probeSources?probeFamilyRoots(query):undefined;
  const promise=probe===undefined?buildSidebarThreadsResponseUncached(query,deps):buildFamilyProbeResponse(probe,query,deps);
  const entry={promise,view,goals,links};
  slots.set(key,entry);
  const cleanup=()=>{if(slots!.get(key)===entry)slots!.delete(key);};
  promise.then(cleanup,cleanup);
  return promise;
}

async function buildSidebarThreadsResponseUncached(query:ThreadsQuery,deps:ThreadsResponseDeps,familyProbe=false){
  const included=new Set(query.include?.split(',').filter(Boolean)||[]);
  const includeCloud=!query.agent||query.agent==='codex'||[...included].some(id=>id.startsWith('cloud:')||id.startsWith('cloud-snapshot:'));

  const [cloudSnaps,cloudRes,localRes]=await Promise.all([
    includeCloud?deps.cloudSnapshotsList().catch(()=>[] as ThreadRecord[]):Promise.resolve(emptyThreads),
    includeCloud?deps.cloudList().catch(err=>({threads:[] as ThreadRecord[],error:err instanceof Error?err.message:String(err),status:'unavailable' as const})):Promise.resolve({threads:emptyThreads,error:'',status:'fresh' as const}),
    deps.listSources(),
  ]);

  const linksRevision=deps.linksRevision?.();
  const cloudThreads=cloudRes.threads.length?cloudRes.threads:emptyThreads;
  const snapshots=cloudSnaps.length?cloudSnaps:emptyThreads;
  const graphCache=graphs.get(deps.deltaCache)??[];
  let graph=deps.linksRevision&&graphCache.find(value=>value.local===localRes.threads&&value.cloud===cloudThreads&&value.snapshots===snapshots&&value.linksRevision===linksRevision);
  const sourceStates:Record<string,SourceState>={
    ...localRes.sourceStates,
    ...(includeCloud?{cloud:{status:cloudRes.status,...(cloudRes.error?{error:cloudRes.error}:{})}}:{}),
  };
  const scope=query.delta?pageScope(query):undefined;
  const view=scope&&deps.viewRevision?.();
  const goalSnapshot=scope?deps.goalsRevision?.():undefined;
  const nativeAgy=!deps.agyIsConfirmedDeleted||!deps.agyIsUnavailableMirror;
  if(graph?.hasAgy&&nativeAgy)agyDesktopSessions.refreshSidebar();
  const viewKey=view===undefined?undefined:view+'|'+agyDesktopSessions.visibilityRevision+'|'+JSON.stringify(sourceStates);
  if(scope&&graph&&viewKey!==undefined&&query.subagents!=='history'){
    const hit=deps.deltaCache.unchanged(scope,query.since,graph.revision,viewKey,goalSnapshot);
    if(hit)return hit;
  }
  if(!graph){
    graph=createSidebarGraph(localRes.threads,cloudThreads,snapshots,deps,linksRevision);
    if(graph.hasAgy&&nativeAgy)agyDesktopSessions.refreshSidebar();
    // A family probe's graph is a fraction of the directory; caching it would
    // evict the full graphs the catalog polls reuse.
    if(deps.linksRevision&&!familyProbe)graphs.set(deps.deltaCache,[graph,...graphCache.slice(0,7)]);
  }
  const {rawThreads,rawById,rowsById,linkedById,mayHaveSubagents,parentOf,childrenByParent,isChildInRaw,pinned,order,internalSubagentIds}=graph;
  const projectNorm=query.project?normalizeProjectPath(query.project):undefined;
  const resolvedPaths=projectNorm?new Map<string,string>():undefined;
  const normPath=(value:string)=>{
    let hit=resolvedPaths!.get(value);
    if(hit===undefined){hit=normalizeProjectPath(value);resolvedPaths!.set(value,hit);}
    return hit;
  };
  const needAgyFilter=!query.agent||query.agent==='antigravity'||query.agent==='agy-desktop';
  const confirmedDeleted=deps.agyIsConfirmedDeleted??(id=>agyDesktopSessions.isConfirmedDeleted(id));
  const unavailableMirror=deps.agyIsUnavailableMirror??(id=>agyDesktopSessions.isUnavailableMirror(id));
  const keep=(thread:ThreadRecord)=>(thread.pinnedIndex??-1)>=0||included.has(thread.id);
  const isInternalSubagentThread=(thread:ThreadRecord)=>internalSubagentIds.has(thread.id);

  // A project or harness mismatch may be inherited from an ancestor; a
  // hidden row or a side chat must stop the walk. Cache only for this request.
  const visibility=new Map<string,'hidden'|'outside'|'match'>();
  const ownVisibility=(thread:ThreadRecord)=>{
    const cached=visibility.get(thread.id);
    if(cached)return cached;
    const result=deps.isHidden(thread.id)||deps.sideParent(thread.id)||linkedById.get(thread.id)?.hidden
      ?'hidden':matchesScope(thread)?'match':'outside';
    visibility.set(thread.id,result);
    return result;
  };
  const matchesScope=(thread:ThreadRecord)=>{
    const isIncluded=included.has(thread.id);
    if(projectNorm&&!isIncluded&&normPath(thread.projectPath||'.')!==projectNorm)return false;
    if(query.agent&&!isIncluded){
      if(thread.id.startsWith('antigravity-')){if(!needAgyFilter)return false;}
      else if(threadAgent(thread.id)!==query.agent)return false;
    }
    return true;
  };
  const passesOwnFilter=(thread:ThreadRecord)=>ownVisibility(thread)==='match';
  const passesFamilyFilter=(thread:ThreadRecord)=>{
    const own=ownVisibility(thread);
    if(own!=='outside'||!rawById)return own==='match';
    // Cross-harness or worktree subagents can match through their parents.
    let parentId=parentOf(thread);
    if(!parentId)return false;
    const seen=new Set<string>([thread.id]);
    while(parentId&&!seen.has(parentId)){
      seen.add(parentId);
      const ancestor=rawById.get(parentId);
      if(!ancestor)break;
      const state=ownVisibility(ancestor);
      if(state!=='outside')return state==='match';
      parentId=parentOf(ancestor);
    }
    return false;
  };
  const ancestorRetained=(thread:ThreadRecord)=>{
    if(!rawById)return false;
    const seen=new Set<string>([thread.id]);
    let parentId=parentOf(thread);
    while(parentId&&!seen.has(parentId)){
      seen.add(parentId);
      const ancestor=rawById.get(parentId);
      if(!ancestor)break;
      if(passesOwnFilter(ancestor))return true;
      parentId=parentOf(ancestor);
    }
    return false;
  };
  const hasVisibleOrdinaryAncestor=(thread:ThreadRecord)=>{
    if(!rawById)return false;
    const seen=new Set<string>([thread.id]);
    let parentId=parentOf(thread);
    while(parentId&&!seen.has(parentId)){
      seen.add(parentId);
      const ancestor=rawById.get(parentId);
      if(!ancestor)break;
      if(!isInternalSubagentThread(ancestor)&&passesOwnFilter(ancestor))return true;
      if(keep(ancestor)&&passesFamilyFilter(ancestor))return true;
      parentId=parentOf(ancestor);
    }
    return false;
  };
  const retainOrdinaryRow=(thread:ThreadRecord)=>!isInternalSubagentThread(thread)||keep(thread)||hasVisibleOrdinaryAncestor(thread);

  const agyMeta=new Map<string,any>();
  const harnessFor=(id:string)=>id.startsWith('antigravity-')?agySessionHarness(agyMeta.get(id)):threadAgent(id);

  const readMetaBatch=deps.readAgentMetaProjectionBatch??deps.readAgentMetaBatch;
  const resolveBatch=async(batch:ThreadRecord[]):Promise<ThreadRecord[]>=>{
    const agyIds=batch.filter(t=>t.id.startsWith('antigravity-')&&!agyMeta.has(t.id)).map(t=>t.id);
    if(agyIds.length){
      const fetched=await readMetaBatch(agyIds);
      for(const [k,v] of fetched)agyMeta.set(k,v);
    }
    const needHistoryIds=agyIds.filter(id=>!deps.ownsThread(id)&&!confirmedDeleted(id)&&unavailableMirror(id)&&!agyMeta.has(id));
    const agyHistory=needHistoryIds.length?await deps.hasAgentHistoryBatch(needHistoryIds):new Set<string>();
    const out:ThreadRecord[]=[];
    for(const thread of batch){
      if(thread.id.startsWith('antigravity-')){
        const meta=agyMeta.get(thread.id);
        const harness=agySessionHarness(meta);
        if(harness==='agy-desktop'&&!deps.ownsThread(thread.id)&&
          (confirmedDeleted(thread.id)||unavailableMirror(thread.id)&&!meta&&!agyHistory.has(thread.id)))continue;
        if(query.agent&&query.agent!==harness&&!included.has(thread.id)&&!ancestorRetained(thread))continue;
      }
      const linked=linkedById.get(thread.id);
      // Scope, history and read-state only need child membership and ancestry.
      // A linked task takes precedence over a native parent, just as in the UI.
      if(linked){
        out.push({...thread,unread:false,subagent:{parentThreadId:linked.parentId}});
      }else if(!thread.subagent&&internalSubagentIds.has(thread.id)){
        out.push({...thread,unread:false,subagent:{}});
      }else out.push(thread);
    }
    return out;
  };

  const decoratePage=async(rows:ThreadRecord[]):Promise<ThreadRecord[]>=>{
    const missing=rows.filter(t=>t.subagent&&!t.id.startsWith('antigravity-')).map(t=>t.id);
    const metaById=missing.length?await readMetaBatch(missing):agyMeta;
    return rows.map(thread=>{
      if(!thread.subagent)return thread;
      const original=rowsById.get(thread.id)!;
      const linked=linkedById.get(thread.id);
      const meta=agyMeta.get(thread.id)??metaById.get(thread.id);
      // Scheduled model is a fallback only for native subagents.
      const metaModel=typeof meta?.actualModel==='string'&&meta.actualModel?meta.actualModel:(typeof meta?.model==='string'&&meta.model&&original.subagent?meta.model:undefined);
      const metaEffort=typeof meta?.effort==='string'&&meta.effort?meta.effort:undefined;
      const cleanedTitle=cleanSubagentTaskText(thread.title);
      const cleanedTask=cleanSubagentTaskText(original.subagent?.task);
      if(linked){
        // A truncated permission preamble can end at "- 审批", before its colon.
        const title = !cleanedTitle || /^[-*]\s*(?:审批|写入|只读)(?:[：:].*)?$/.test(cleanedTitle.trim())
          ? linked.name || cleanedTask || '子代理' : cleanedTitle;
        return {...thread,title,subagent:{parentThreadId:linked.parentId,role:'跨助手',nickname:linked.name||'',preset:linked.name||'',task:title,harness:threadAgent(thread.id),model:metaModel||linked.model,effort:metaEffort||linked.effort||''} as ThreadRecord['subagent']};
      }
      const title=cleanedTitle??cleanedTask??original.subagent?.nickname??original.subagent?.role??'子代理';
      const subagent={...thread.subagent};
      if(original.subagent){
        if(cleanedTask!==undefined)subagent.task=cleanedTask;
        else if(isInternalSubagentText(original.subagent.task))delete subagent.task;
      }else if(cleanedTitle)subagent.task=cleanedTitle;
      if(!original.subagent||metaModel||metaEffort)subagent.harness=harnessFor(thread.id);
      if(metaModel)subagent.model=metaModel;
      if(metaEffort)subagent.effort=metaEffort;
      return {...thread,title,subagent};
    });
  };

  let initialPage:{rows:ThreadRecord[];hasMore:boolean};
  let scoped:ThreadRecord[];
  let resolvedMatching:ThreadRecord[]|null=null;
  let resolvedAnnotated:ThreadRecord[]|null=null;
  let earlyHasMore:boolean|null=null;
  let subagentFamilies:{count:number;byParent:Record<string,number>}|undefined;

  const topAncestorId=(thread:ThreadRecord):string=>{
    if(!rawById)return thread.id;
    const seen=new Set<string>([thread.id]);
    let cur=thread;
    let pid=parentOf(cur);
    while(pid&&rawById.has(pid)&&!seen.has(pid)){
      seen.add(pid);
      cur=rawById.get(pid)!;
      pid=parentOf(cur);
    }
    return cur.id;
  };
  const retained=[...pinned,...[...included].flatMap(id=>{
    const row=rowsById.get(id);
    return row?[row]:[];
  })];
  const rootKeepIds=new Set(retained.map(topAncestorId));
  const expandFamilyBatch=(roots:ThreadRecord[]):ThreadRecord[]=>{
    if(!childrenByParent.size)return roots;
    const selected=new Set(roots.map(row=>row.id));
    const queue=[...roots];
    for(let index=0;index<queue.length;index++){
      for(const child of childrenByParent.get(queue[index].id)??[]){
        if(selected.has(child.id)||!passesFamilyFilter(child))continue;
        selected.add(child.id);
        queue.push(child);
      }
    }
    return order(queue);
  };
  const applyStatus=async(list:ThreadRecord[])=>{
    let goals:ReturnType<ThreadsResponseDeps['readGoals']>|undefined;
    const resolved=list.map(thread=>{
      // A completed row with an active goal can hide a live continuation
      // turn (a restart loses the tracked turn and its turn.started); only
      // those candidates earn a status probe. The goals snapshot is the
      // shared map and is fetched lazily, once, only when such a row exists.
      const goalCandidate=!thread.readOnly&&thread.status==='completed'&&(goals??=deps.readGoals()).get(thread.id)?.status==='active';
      if((thread.status==='running'||thread.status==='interrupted'||thread.status==='error'||deps.ownsThread(thread.id)||goalCandidate)&&!thread.readOnly){
        const nextStatus=deps.readStatus(thread);
        if(nextStatus!==thread.status)return {...thread,status:nextStatus};
      }
      return thread;
    });
    // A host may still own the thread after a lost submission receipt.
    // Resolve the latest round before applying running filters, totals or limits.
    const ids=resolved.filter(t=>!t.readOnly&&t.status==='running'&&linkedById.has(t.id)).map(t=>t.id);
    if(!ids.length)return resolved;
    const terminal=await deps.terminalStates?.(ids);
    if(!terminal?.size)return resolved;
    return resolved.map(thread=>{
      const status=terminal.get(thread.id);
      return status?{...thread,status}:thread;
    });
  };

  const isStandaloneRoot=(thread:ThreadRecord)=>{
    if(isInternalSubagentThread(thread)&&!keep(thread))return false;
    if(!isChildInRaw.has(thread.id)||!rawById)return true;
    const pid=parentOf(thread);
    const parent=pid?rawById.get(pid):undefined;
    return !parent||!passesFamilyFilter(parent);
  };
  // A per-conversation history count is only useful for conversations the
  // client holds (or their ancestors), so the summary stays proportional to
  // the page instead of the whole archive.
  const pageConversationIds=(rows:ThreadRecord[],byId:Map<string,ThreadRecord>|undefined,parent:(row:ThreadRecord)=>string|undefined)=>{
    const ids=new Set<string>();
    if(!byId)return ids;
    for(const row of rows){
      const seen=new Set<string>([row.id]);
      let pid=parent(row);
      while(pid&&!seen.has(pid)){
        seen.add(pid);ids.add(pid);
        const parentRow=byId.get(pid);
        pid=parentRow?parent(parentRow):undefined;
      }
    }
    return ids;
  };

  if(query.subagents==='history'){
    const goals=deps.readGoals();
    // A parent-scoped history read covers its whole subtree, including children
    // that belong to another harness; the global entry stays within one harness
    // like the sidebar it replaces. Hidden, side-chat and unavailable rows are
    // excluded before paging so the cursor never counts invisible entries.
    // Prune before the expensive meta/status passes: globally only rows that
    // can resolve to a subagent and pass their own scope can enter history;
    // for a parent, only its visible subtree (running bridges included, so
    // finished descendants stay reachable) can. Where the raw parent graph
    // may disagree with the resolved one — a missing parent row, or a native
    // parent overridden by a different linked parent — keep the full scan.
    const historyVisible=(thread:ThreadRecord)=>!deps.isHidden(thread.id)&&!deps.sideParent(thread.id)&&!linkedById.get(thread.id)?.hidden;
    let historyBatch:ThreadRecord[]|undefined;
    if(query.parent){
      const parentConflict=rawThreads.some(thread=>{
        const linked=linkedById.get(thread.id)?.parentId;
        return Boolean(thread.subagent?.parentThreadId&&linked&&thread.subagent.parentThreadId!==linked);
      });
      if(rowsById.has(query.parent)&&!parentConflict){
        const subtree=new Set<string>();
        const expanded=new Set([query.parent]);
        const pending=[query.parent];
        while(pending.length){
          for(const child of childrenByParent.get(pending.pop()!)??[]){
            if(!historyVisible(child))continue;
            subtree.add(child.id);
            if(expanded.has(child.id))continue;
            expanded.add(child.id);pending.push(child.id);
          }
        }
        historyBatch=rawThreads.filter(thread=>subtree.has(thread.id));
      }
    }else{
      historyBatch=rawThreads.filter(thread=>historyVisible(thread)
        &&(Boolean(thread.subagent)||linkedById.has(thread.id)||internalSubagentIds.has(thread.id))
        &&passesOwnFilter(thread));
    }
    const candidates=await resolveBatch(historyBatch??rawThreads.filter(historyVisible));
    const visible=query.parent?candidates:candidates.filter(passesOwnFilter);
    const history=subagentHistoryPage(await applyStatus(visible),{
      parentId:query.parent,
      limit:query.limit,
      cursor:query.cursor,
      goalOf:id=>goals.get(id),
    });
    const pageRows=await deps.withReadState(await decoratePage(history.threads));
    return {
      threads:pageRows.map(thread=>({
        ...thread,
        harness:harnessFor(thread.id),
        ...(goals.has(thread.id)?{goal:goals.get(thread.id)}:{}),
      })),
      hasMore:history.hasMore,
      total:history.total,
      ...(history.nextCursor?{nextCursor:history.nextCursor}:{}),
      cloudError:includeCloud?cloudRes.error:'',
      sourceStates:localRes.sourceStates,
    };
  }

  let runningGoals:ReturnType<ThreadsResponseDeps['readGoals']>|undefined;
  if(query.subagents==='running'&&(!query.filter||query.filter==='all'||query.filter==='running')){
    // Live agents arrive with their ancestor chain; finished children stay in
    // the cursor-paged history endpoint instead of riding every refresh. The
    // family summary lets the sidebar say which conversations have history
    // without transferring it.
    const liveGoals=runningGoals=deps.readGoals();
    const statusResolved=await applyStatus(await resolveBatch(rawThreads.filter(passesFamilyFilter)));
    scoped=runningSubagentScope(statusResolved,{
      ordinary:thread=>!thread.subagent&&isStandaloneRoot(thread)&&passesOwnFilter(thread),
      keep,
      goalOf:id=>liveGoals.get(id),
    });
    initialPage=runningSubagentPage(scoped,query.limit,keep);
    subagentFamilies=subagentHistoryFamilies(
      statusResolved,
      id=>liveGoals.get(id),
      // Only conversations the client can see need a per-conversation counter;
      // the archive total stays global. Ancestors are included so a nested
      // parent that is itself off-page still reports its own finished children.
      pageConversationIds(initialPage.rows,rawById,parentOf),
    );
  }else if(query.limit!==undefined&&(!query.filter||query.filter==='all')){
    const targetOrdinary=query.limit+1;
    const keptRoots=[...rootKeepIds].map(id=>rowsById.get(id)!).filter(thread=>isStandaloneRoot(thread)&&passesOwnFilter(thread));
    const selectedRoots:ThreadRecord[]=[...keptRoots];
    let pickedOrdinary=0;
    for(const thread of rawThreads){
      if(rootKeepIds.has(thread.id)||!isStandaloneRoot(thread)||!passesOwnFilter(thread))continue;
      selectedRoots.push(thread);
      if(++pickedOrdinary===targetOrdinary)break;
    }
    order(selectedRoots);
    const fastCandidates=expandFamilyBatch(selectedRoots);
    const resolvedFast=await resolveBatch(fastCandidates);
    const resolvedRootOrdinaryCount=resolvedFast.filter(t=>!t.subagent&&!rootKeepIds.has(t.id)).length;
    if(pickedOrdinary<targetOrdinary||resolvedRootOrdinaryCount>=targetOrdinary){
      scoped=mayHaveSubagents?subagentThreadScope(resolvedFast,()=>true):resolvedFast;
      initialPage=subagentSidebarPage(scoped,query.limit,keep);
    }else{
      const preFiltered=rawThreads.filter(thread=>passesFamilyFilter(thread)&&retainOrdinaryRow(thread));
      const visible=await resolveBatch(preFiltered);
      scoped=mayHaveSubagents?subagentThreadScope(visible,()=>true):visible;
      initialPage=subagentSidebarPage(scoped,query.limit,keep);
    }
  }else if(query.limit!==undefined&&query.filter==='unread'){
    const keptRoots:ThreadRecord[]=[];
    const ordinaryRoots:ThreadRecord[]=[];
    for(const thread of rawThreads){
      if(!isStandaloneRoot(thread)||!passesOwnFilter(thread))continue;
      if(rootKeepIds.has(thread.id))keptRoots.push(thread);
      else ordinaryRoots.push(thread);
    }
    const targetOrdinary=query.limit+1;
    const chunkSize=Math.max(40,query.limit*2);
    const unreadMatchedRoots:ThreadRecord[]=[];
    const retainedAnnotatedRoots:ThreadRecord[]=[];
    let unreadOrdinaryCount=0;
    let offset=0;
    let stoppedEarly=false;
    while(offset<ordinaryRoots.length||(offset===0&&keptRoots.length)){
      const slice=ordinaryRoots.slice(offset,offset+chunkSize);
      const batchRoots=offset===0?[...keptRoots,...slice]:slice;
      offset+=slice.length;
      if(!batchRoots.length)break;
      const resolvedRoots=await resolveBatch(batchRoots);
      const annotatedRoots=await deps.withReadState(await applyStatus(resolvedRoots));
      for(const r of annotatedRoots){
        if(included.has(r.id))retainedAnnotatedRoots.push(r);
        if(!r.subagent&&Boolean(r.unread)){
          unreadMatchedRoots.push(r);
          if(!keep(r))unreadOrdinaryCount++;
        }
      }
      if(unreadOrdinaryCount>=targetOrdinary){
        if(offset<ordinaryRoots.length)stoppedEarly=true;
        break;
      }
      if(slice.length<chunkSize)break;
    }
    const wantedIds=new Set([...unreadMatchedRoots,...retainedAnnotatedRoots].map(r=>r.id));
    const wantedRoots=order([...wantedIds].map(id=>rowsById.get(id)!));
    const withKids=expandFamilyBatch(wantedRoots);
    const extraChildren=withKids.filter(t=>!wantedIds.has(t.id));
    const resolvedChildren=extraChildren.length?(await applyStatus(await resolveBatch(extraChildren))).map(c=>({...c,unread:false})):[];
    const annotatedById=new Map([...unreadMatchedRoots,...retainedAnnotatedRoots,...resolvedChildren].map(r=>[r.id,r]));
    const orderedAnnotated=order([...annotatedById.values()]);
    resolvedAnnotated=orderedAnnotated;
    resolvedMatching=subagentThreadScope(orderedAnnotated,thread=>!thread.subagent&&Boolean(thread.unread));
    scoped=orderedAnnotated;
    initialPage={rows:orderedAnnotated,hasMore:stoppedEarly};
    earlyHasMore=stoppedEarly;
  }else{
    const preFiltered=rawThreads.filter(thread=>passesFamilyFilter(thread)&&retainOrdinaryRow(thread));
    const visible=await resolveBatch(preFiltered);
    scoped=mayHaveSubagents?subagentThreadScope(visible,()=>true):visible;
    initialPage=subagentSidebarPage(scoped,query.limit,keep);
  }

  const visibleRows=query.filter&&query.filter!=='all'?scoped:initialPage.rows;
  // Running membership only depends on status and goals. Resolve unread
  // timestamps after paging, including retained roots and family members.
  const statusRows=resolvedAnnotated??(runningGoals?visibleRows:await applyStatus(visibleRows));
  const annotated=resolvedAnnotated??(query.filter==='running'?statusRows:await deps.withReadState(statusRows));
  const matching=resolvedMatching??(query.filter==='running'
    ?subagentThreadScope(annotated,thread=>thread.status==='running'||Boolean(runningGoals&&thread.subagent&&subagentActive(thread,runningGoals.get(thread.id))))
    :query.filter==='unread'
      ?subagentThreadScope(annotated,thread=>!thread.subagent&&Boolean(thread.unread))
      :annotated);
  const page=query.filter&&query.filter!=='all'
    ?(()=>{const paged=subagentSidebarPage(matching,query.limit,keep);return earlyHasMore?{rows:paged.rows,hasMore:paged.hasMore||earlyHasMore}:paged;})()
    :{rows:matching,hasMore:initialPage.hasMore};
  let rows=query.filter&&query.filter!=='all'
    ?[...new Map([...page.rows,...subagentThreadScope(annotated,thread=>included.has(thread.id))].map(thread=>[thread.id,thread])).values()]
    :page.rows;
  if(query.filter==='running'&&rows.length)rows=await deps.withReadState(rows);
  rows=await decoratePage(rows);

  const goals=rows.length?runningGoals??deps.readGoals():new Map<string,any>();
  const pendingSources=Object.entries(sourceStates).filter(([,st])=>st.status==='refreshing').map(([name])=>name);
  const incompleteSources=new Set(Object.entries(sourceStates).filter(([,st])=>st.status==='refreshing'||st.status==='unavailable').map(([name])=>name));

  const result={
    hasMore:page.hasMore,
    cloudError:includeCloud?cloudRes.error:'',
    pendingSources,
    sourceStates,
    ...(subagentFamilies?{subagentHistory:subagentFamilies}:{}),
    threads:rows.map(thread=>({
      ...thread,
      harness:harnessFor(thread.id),
      ...(goals.has(thread.id)?{goal:goals.get(thread.id)}:{}),
    })),
  };

  if(!scope)return result;
  const preserveMissing=(collection:string,id:string)=>{
    if(collection!=='threads'||!incompleteSources.size)return false;
    const agent=id.startsWith('claude-desktop-')?'claude':threadAgent(id);
    if(agent==='codex'&&incompleteSources.has('codex'))return true;
    return incompleteSources.has(agent);
  };
  const response=deps.deltaCache.reply(scope,result,['threads'],query.since,preserveMissing);
  if(viewKey!==undefined&&deps.linksRevision&&deps.linksRevision()===linksRevision&&deps.viewRevision?.()===view&&deps.goalsRevision?.()===goalSnapshot){
    deps.deltaCache.remember(scope,response.sidebarRevision,graph.revision,viewKey,goalSnapshot);
  }
  return response;
}
