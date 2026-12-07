import path from 'node:path';
import {z} from 'zod';
import type {ThreadRecord} from '../types.js';
import type {SourceState} from './sourceSnapshotCache.js';
import {threadAgent} from './agentProtocol.js';
import {agyDesktopSessions,agySessionHarness} from './agyDesktopSessions.js';
import {subagentActive,subagentSidebarPage,subagentThreadScope,subagentHistoryPage,subagentHistoryFamilies,runningSubagentScope,runningSubagentPage} from './subagentThreads.js';
import type {SidebarDeltaCache} from './sidebarDelta.js';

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

// Refresh a stable-sized prefix instead of offset paging a list whose recency
// changes while a turn runs. Selected/pinned entries do not consume the page.
export function sidebarPage<T>(rows:T[],limit:number|undefined,keep:(row:T)=>boolean=()=>false){
  if(limit===undefined)return {rows,hasMore:false};
  const ordinary=rows.filter(row=>!keep(row));
  const visible=new Set(ordinary.slice(0,limit));
  return {rows:rows.filter(row=>keep(row)||visible.has(row)),hasMore:ordinary.length>limit};
}

export type ThreadsQuery=z.infer<typeof sidebarPageQuery>;

export type ThreadsResponseDeps={
  listSources:()=>Promise<{threads:ThreadRecord[];sourceStates:Record<string,SourceState>}>;
  cloudList:()=>Promise<{threads:ThreadRecord[];error:string;status:SourceState['status']}>;
  cloudSnapshotsList:()=>Promise<ThreadRecord[]>;
  isHidden:(id:string)=>boolean;
  sideParent:(id:string)=>string|undefined;
  ownsThread:(id:string)=>boolean;
  linkedTask:(id:string)=>{parentId:string;name?:string|null;model?:string|null;effort?:string|null;hidden?:boolean|number}|undefined;
  readAgentMetaBatch:(ids:readonly string[])=>Map<string,any>;
  hasAgentHistoryBatch:(ids:readonly string[])=>Set<string>;
  readStatus:(thread:ThreadRecord)=>ThreadRecord['status'];
  withReadState:(threads:ThreadRecord[])=>Promise<ThreadRecord[]>;
  readGoals:()=>Map<string,any>;
  deltaCache:SidebarDeltaCache;
  agyIsConfirmedDeleted?:(id:string)=>boolean;
  agyIsUnavailableMirror?:(id:string)=>boolean;
};

export async function buildSidebarThreadsResponse(query:ThreadsQuery,deps:ThreadsResponseDeps){
  const included=new Set(query.include?.split(',').filter(Boolean)||[]);
  const includeCloud=!query.agent||query.agent==='codex'||[...included].some(id=>id.startsWith('cloud:')||id.startsWith('cloud-snapshot:'));

  const [cloudSnaps,cloudRes,localRes]=await Promise.all([
    includeCloud?deps.cloudSnapshotsList().catch(()=>[] as ThreadRecord[]):Promise.resolve([] as ThreadRecord[]),
    includeCloud?deps.cloudList().catch(err=>({threads:[] as ThreadRecord[],error:err instanceof Error?err.message:String(err),status:'unavailable' as const})):Promise.resolve({threads:[] as ThreadRecord[],error:'',status:'fresh' as const}),
    deps.listSources(),
  ]);

  const rawThreads=cloudSnaps.length||cloudRes.threads.length
    ?[...cloudSnaps,...cloudRes.threads,...localRes.threads].sort((a,b)=>(b.updatedAt<a.updatedAt?-1:b.updatedAt>a.updatedAt?1:0))
    :localRes.threads;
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

  // Check if any subagent relationships exist so flat lists can early-stop at O(limit).
  let mayHaveSubagents=false;
  const linkedById=new Map<string,ReturnType<ThreadsResponseDeps['linkedTask']>>();
  for(const thread of rawThreads){
    const linked=deps.linkedTask(thread.id);
    linkedById.set(thread.id,linked);
    if(thread.subagent||linked){mayHaveSubagents=true;}
  }
  const rawById=mayHaveSubagents?new Map(rawThreads.map(thread=>[thread.id,thread])):undefined;
  const parentOf=(thread:ThreadRecord)=>thread.subagent?.parentThreadId||linkedById.get(thread.id)?.parentId;

  const passesOwnFilter=(thread:ThreadRecord)=>{
    const linked=linkedById.get(thread.id);
    if(deps.isHidden(thread.id)||deps.sideParent(thread.id)||linked?.hidden)return false;
    const isIncluded=included.has(thread.id);
    if(projectNorm&&!isIncluded&&normPath(thread.projectPath||'.')!==projectNorm)return false;
    if(query.agent&&!isIncluded){
      if(thread.id.startsWith('antigravity-')){if(!needAgyFilter)return false;}
      else if(threadAgent(thread.id)!==query.agent)return false;
    }
    return true;
  };
  const passesFamilyFilter=(thread:ThreadRecord)=>{
    const linked=linkedById.get(thread.id);
    if(deps.isHidden(thread.id)||deps.sideParent(thread.id)||linked?.hidden)return false;
    if(passesOwnFilter(thread))return true;
    if(!rawById)return false;
    // Cross-harness or worktree subagents belong to their parent family even
    // when the sidebar filters by the parent's harness or project path.
    const seen=new Set<string>([thread.id]);
    let parentId=parentOf(thread);
    while(parentId&&!seen.has(parentId)){
      seen.add(parentId);
      const ancestor=rawById.get(parentId);
      if(!ancestor)break;
      const ancestorLinked=linkedById.get(ancestor.id);
      if(deps.isHidden(ancestor.id)||deps.sideParent(ancestor.id)||ancestorLinked?.hidden)return false;
      if(passesOwnFilter(ancestor))return true;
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

  const agyMeta=new Map<string,any>();
  const harnessFor=(id:string)=>id.startsWith('antigravity-')?agySessionHarness(agyMeta.get(id)):threadAgent(id);

  const resolveBatch=(batch:ThreadRecord[]):ThreadRecord[]=>{
    const agyIds=batch.filter(t=>t.id.startsWith('antigravity-')&&!agyMeta.has(t.id)).map(t=>t.id);
    if(agyIds.length){
      const fetched=deps.readAgentMetaBatch(agyIds);
      for(const [k,v] of fetched)agyMeta.set(k,v);
    }
    const needHistoryIds=agyIds.filter(id=>!deps.ownsThread(id)&&!confirmedDeleted(id)&&unavailableMirror(id)&&!agyMeta.has(id));
    const agyHistory=needHistoryIds.length?deps.hasAgentHistoryBatch(needHistoryIds):new Set<string>();
    const out:ThreadRecord[]=[];
    for(const thread of batch){
      if(thread.id.startsWith('antigravity-')){
        const meta=agyMeta.get(thread.id);
        const harness=agySessionHarness(meta);
        if(harness==='agy-desktop'&&!deps.ownsThread(thread.id)&&
          (confirmedDeleted(thread.id)||unavailableMirror(thread.id)&&!meta&&!agyHistory.has(thread.id)))continue;
        if(query.agent&&query.agent!==harness&&!included.has(thread.id)&&!ancestorRetained(thread))continue;
      }
      const linked=linkedById.get(thread.id)??deps.linkedTask(thread.id);
      if(linked){
        out.push({...thread,unread:false,subagent:{parentThreadId:linked.parentId,role:'跨助手',nickname:linked.name||'',preset:linked.name||'',task:thread.title,harness:threadAgent(thread.id),model:linked.model,effort:linked.effort||''} as ThreadRecord['subagent']});
      }else{
        out.push(thread);
      }
    }
    return out;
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
  const rootKeepIds=new Set<string>();
  const childrenByParent=new Map<string,ThreadRecord[]>();
  const isChildInRaw=new Set<string>();
  if(rawById){
    for(const thread of rawThreads){
      const pid=parentOf(thread);
      if(pid&&rawById.has(pid)){
        isChildInRaw.add(thread.id);
        let kids=childrenByParent.get(pid);
        if(!kids){kids=[];childrenByParent.set(pid,kids);}
        kids.push(thread);
      }
      if(keep(thread))rootKeepIds.add(topAncestorId(thread));
    }
  }else{
    for(const thread of rawThreads){
      if(keep(thread))rootKeepIds.add(thread.id);
    }
  }
  const expandFamilyBatch=(roots:ThreadRecord[]):ThreadRecord[]=>{
    if(!childrenByParent.size)return roots;
    const selected=new Set(roots.map(r=>r.id));
    const queue=[...roots];
    while(queue.length){
      const cur=queue.shift()!;
      const kids=childrenByParent.get(cur.id);
      if(!kids)continue;
      for(const kid of kids){
        if(!selected.has(kid.id)&&passesFamilyFilter(kid)){
          selected.add(kid.id);
          queue.push(kid);
        }
      }
    }
    return rawThreads.filter(t=>selected.has(t.id));
  };
  const applyStatus=(list:ThreadRecord[])=>list.map(thread=>{
    if((['running','interrupted','error'].includes(thread.status)||deps.ownsThread(thread.id))&&!thread.readOnly){
      const nextStatus=deps.readStatus(thread);
      if(nextStatus!==thread.status)return {...thread,status:nextStatus};
    }
    return thread;
  });

  const isStandaloneRoot=(thread:ThreadRecord)=>{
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
    const candidates=resolveBatch(rawThreads.filter(thread=>!deps.isHidden(thread.id)&&!deps.sideParent(thread.id)&&!linkedById.get(thread.id)?.hidden));
    const visible=query.parent?candidates:candidates.filter(passesOwnFilter);
    const history=subagentHistoryPage(applyStatus(visible),{
      parentId:query.parent,
      limit:query.limit,
      cursor:query.cursor,
      goalOf:id=>goals.get(id),
    });
    const pageRows=await deps.withReadState(history.threads);
    return {
      threads:pageRows.map(thread=>({
        ...thread,
        harness:harnessFor(thread.id),
        ...(goals.has(thread.id)?{goal:goals.get(thread.id)}:{}),
      })),
      hasMore:history.hasMore,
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
    const statusResolved=applyStatus(resolveBatch(rawThreads.filter(passesFamilyFilter)));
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
    );  }else if(query.limit!==undefined&&(!query.filter||query.filter==='all')){
    const targetOrdinary=query.limit+1;
    const selectedRoots:ThreadRecord[]=[];
    let pickedOrdinary=0;
    for(const thread of rawThreads){
      if(!isStandaloneRoot(thread))continue;
      const kept=rootKeepIds.has(thread.id);
      if(!kept&&pickedOrdinary>=targetOrdinary)continue;
      if(!passesOwnFilter(thread))continue;
      selectedRoots.push(thread);
      if(!kept)pickedOrdinary++;
    }
    const fastCandidates=expandFamilyBatch(selectedRoots);
    const resolvedFast=resolveBatch(fastCandidates);
    const resolvedRootOrdinaryCount=resolvedFast.filter(t=>!t.subagent&&!rootKeepIds.has(t.id)).length;
    if(pickedOrdinary<targetOrdinary||resolvedRootOrdinaryCount>=targetOrdinary){
      scoped=mayHaveSubagents?subagentThreadScope(resolvedFast,()=>true):resolvedFast;
      initialPage=subagentSidebarPage(scoped,query.limit,keep);
    }else{
      const preFiltered=rawThreads.filter(passesFamilyFilter);
      const visible=resolveBatch(preFiltered);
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
      const resolvedRoots=resolveBatch(batchRoots);
      const annotatedRoots=await deps.withReadState(applyStatus(resolvedRoots));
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
    const wantedRoots=rawThreads.filter(t=>wantedIds.has(t.id));
    const withKids=expandFamilyBatch(wantedRoots);
    const extraChildren=withKids.filter(t=>!wantedIds.has(t.id));
    const resolvedChildren=extraChildren.length?applyStatus(resolveBatch(extraChildren)).map(c=>({...c,unread:false})):[];
    const annotatedById=new Map([...unreadMatchedRoots,...retainedAnnotatedRoots,...resolvedChildren].map(r=>[r.id,r]));
    const orderedAnnotated=rawThreads.map(t=>annotatedById.get(t.id)).filter((t):t is ThreadRecord=>Boolean(t));
    resolvedAnnotated=orderedAnnotated;
    resolvedMatching=subagentThreadScope(orderedAnnotated,thread=>!thread.subagent&&Boolean(thread.unread));
    scoped=orderedAnnotated;
    initialPage={rows:orderedAnnotated,hasMore:stoppedEarly};
    earlyHasMore=stoppedEarly;
  }else{
    const preFiltered=rawThreads.filter(passesFamilyFilter);
    const visible=resolveBatch(preFiltered);
    scoped=mayHaveSubagents?subagentThreadScope(visible,()=>true):visible;
    initialPage=subagentSidebarPage(scoped,query.limit,keep);
  }

  const visibleRows=query.filter&&query.filter!=='all'?scoped:initialPage.rows;
  const annotated=resolvedAnnotated??await deps.withReadState(runningGoals?visibleRows:applyStatus(visibleRows));
  const matching=resolvedMatching??(query.filter==='running'
    ?subagentThreadScope(annotated,thread=>thread.status==='running'||Boolean(runningGoals&&thread.subagent&&subagentActive(thread,runningGoals.get(thread.id))))
    :query.filter==='unread'
      ?subagentThreadScope(annotated,thread=>!thread.subagent&&Boolean(thread.unread))
      :annotated);
  const page=query.filter&&query.filter!=='all'
    ?(()=>{const paged=subagentSidebarPage(matching,query.limit,keep);return earlyHasMore?{rows:paged.rows,hasMore:paged.hasMore||earlyHasMore}:paged;})()
    :{rows:matching,hasMore:initialPage.hasMore};
  const rows=query.filter&&query.filter!=='all'
    ?[...new Map([...page.rows,...subagentThreadScope(annotated,thread=>included.has(thread.id))].map(thread=>[thread.id,thread])).values()]
    :page.rows;

  const goals=rows.length?runningGoals??deps.readGoals():new Map<string,any>();
  const sourceStates:Record<string,SourceState>={
    ...localRes.sourceStates,
    ...(includeCloud?{cloud:{status:cloudRes.status,...(cloudRes.error?{error:cloudRes.error}:{})}}:{}),
  };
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

  if(!query.delta)return result;
  const preserveMissing=(collection:string,id:string)=>{
    if(collection!=='threads'||!incompleteSources.size)return false;
    const agent=id.startsWith('claude-desktop-')?'claude':threadAgent(id);
    if(agent==='codex'&&incompleteSources.has('codex'))return true;
    return incompleteSources.has(agent);
  };
  return deps.deltaCache.reply('threads:'+JSON.stringify({...query,since:undefined}),result,['threads'],query.since,preserveMissing);
}
