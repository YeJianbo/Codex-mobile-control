import assert from 'node:assert/strict';
import {sidebarPageQuery,buildSidebarThreadsResponse} from '../dist/services/sidebarPage.js';
import {SidebarDeltaCache} from '../dist/services/sidebarDelta.js';
import {subagentHistoryPage,encodeSubagentHistoryCursor} from '../dist/services/subagentThreads.js';

// Fixture: one family with a running child, a finished child, a nested finished
// grandchild, a sibling branch, plus an unrelated ordinary conversation.
const t=(id,updatedAt,extra={})=>({
  id,title:`Title ${id}`,projectPath:'F:/Alpha',status:'idle',
  createdAt:'2026-11-30T09:00:00.000Z',updatedAt,...extra,
});
const threads=[
  t('main-1','2026-11-30T10:10:00.000Z'),
  t('run-child','2026-11-30T10:09:00.000Z',{status:'running',subagent:{parentThreadId:'main-1',nickname:'Run'}}),
  t('done-child','2026-11-30T10:08:00.000Z',{subagent:{parentThreadId:'main-1',nickname:'Done'}}),
  t('done-nested','2026-11-30T10:07:00.000Z',{subagent:{parentThreadId:'done-child',nickname:'Nested'}}),
  t('idle-main-2','2026-11-30T10:06:00.000Z'),
  t('goal-child','2026-11-30T10:05:00.000Z',{subagent:{parentThreadId:'idle-main-2',nickname:'Goal'}}),
  ...Array.from({length:43},(_,index)=>t('history-'+String(index).padStart(2,'0'),`2026-11-29T10:${String(59-index).padStart(2,'0')}:00.000Z`,{subagent:{parentThreadId:index%2?'main-1':'idle-main-2',nickname:'H'+index}})),
  t('same-second-a','2026-11-28T10:00:00.000Z',{subagent:{parentThreadId:'main-1',nickname:'A'}}),
  t('same-second-b','2026-11-28T10:00:00.000Z',{subagent:{parentThreadId:'main-1',nickname:'B'}}),
];
const goals=new Map([['goal-child',{objective:'task',status:'active',tokensUsed:0,tokenBudget:null}]]);
const hidden=new Set(['hidden-child']);
const links=new Map([['linked-child',{parentId:'main-1',name:'跨助手',role:'跨助手',hidden:false}],['zcode-linked-done',{parentId:'main-1',name:'跨助手',role:'跨助手',hidden:false}]]);
threads.push(
  t('hidden-child','2026-11-30T10:04:30.000Z',{status:'running',subagent:{parentThreadId:'main-1',nickname:'Hidden'}}),
  t('linked-child','2026-11-30T10:04:00.000Z',{status:'running'}),
  t('zcode-linked-done','2026-11-30T10:03:30.000Z',{status:'idle'}),
  t('side-child','2026-11-30T10:03:00.000Z',{status:'running',subagent:{parentThreadId:'main-1',nickname:'Side'}}),
);
const deps={
  listSources:async()=>({threads,sourceStates:{}}),
  cloudList:async()=>({threads:[],error:'',status:'fresh'}),
  cloudSnapshotsList:async()=>[],
  isHidden:id=>hidden.has(id),
  sideParent:id=>id==='side-child'?'main-1':undefined,
  ownsThread:()=>false,
  linkedTask:id=>links.get(id),
  readAgentMetaBatch:()=>new Map(),
  hasAgentHistoryBatch:()=>new Set(),
  readStatus:thread=>thread.status,
  withReadState:async rows=>rows,
  readGoals:()=>goals,
  deltaCache:new SidebarDeltaCache(),
  agyIsConfirmedDeleted:()=>false,
  agyIsUnavailableMirror:()=>false,
};

// 1. Running scope keeps ordinary conversations, the selected thread and its
//    ancestor chain, every live child, and no finished children or siblings.
{
  const res=await buildSidebarThreadsResponse(sidebarPageQuery.parse({limit:'10',agent:'codex',subagents:'running',include:'done-child'}),deps);
  const ids=res.threads.map(row=>row.id);
  assert.ok(ids.includes('main-1'),'parent retained');
  assert.ok(ids.includes('run-child'),'running child retained');
  assert.ok(ids.includes('goal-child'),'active-goal child retained');
  assert.ok(res.threads.some(row=>row.id==='linked-child'),'cross-harness live child retained');
  assert.ok(res.threads.every(row=>row.id!=='zcode-linked-done'),'cross-harness finished child stays out of the first screen');
  assert.ok((res.subagentHistory.byParent['main-1']??0)>=21,'cross-harness finished child still counted under its parent');
  assert.ok(ids.includes('idle-main-2'),'goal child parent retained');
  assert.ok(ids.includes('done-child'),'explicitly selected finished child retained');
  assert.ok(ids.includes('done-nested')===false,'selection takes the parent chain, not the whole subtree');
  assert.ok(ids.includes('same-second-a')===false,'finished siblings stay out');
  assert.ok(ids.includes('history-00')===false,'finished archive stays out');
  assert.ok(ids.includes('hidden-child')===false,'hidden live child stays hidden');
  assert.ok(ids.includes('side-child')===false,'side chat child stays isolated');
  assert.ok(res.threads.filter(row=>row.subagent&&row.id!=='done-child'&&row.id!=='done-nested').every(row=>row.id==='run-child'||row.id==='goal-child'||row.id==='linked-child'),'only live children in the first screen');
  assert.ok(res.subagentHistory&&res.subagentHistory.count>40,'family summary counts the archive without sending it');
  assert.ok(res.subagentHistory.byParent['main-1']>=20,'parent count covers its finished subtree');
  assert.ok(!res.threads.some(row=>row.subagent&&row.id.startsWith('history-')));
}

{
  const scope=sidebarPageQuery.parse({limit:'10',agent:'codex',subagents:'running'});
  const baseline=await buildSidebarThreadsResponse(scope,deps);
  const settled=await buildSidebarThreadsResponse(scope,{
    ...deps,readStatus:thread=>thread.id==='run-child'?'idle':thread.status,
  });
  assert.ok(settled.threads.every(row=>row.id!=='run-child'),'a just-finished child leaves the running sidebar');
  assert.equal(settled.subagentHistory.count,baseline.subagentHistory.count+1,'history count uses the same current status as the sidebar');
  assert.equal(settled.subagentHistory.byParent['main-1'],baseline.subagentHistory.byParent['main-1']+1);
}

{
  let goalReads=0;
  const scope=sidebarPageQuery.parse({limit:'10',agent:'codex',filter:'running',subagents:'running'});
  const res=await buildSidebarThreadsResponse(scope,{...deps,readGoals:()=>{goalReads++;return goals;}});
  assert.equal(goalReads,1,'running scope, counts and output use one goal snapshot');
  assert.ok(res.threads.some(row=>row.id==='goal-child'&&row.goal?.status==='active'));
  assert.ok(res.threads.some(row=>row.id==='idle-main-2'),'the active goal child keeps its parent');
}

// 2. Without the flag the legacy payload keeps whole families (old clients).
{
  const res=await buildSidebarThreadsResponse(sidebarPageQuery.parse({limit:'2',agent:'codex'}),deps);
  assert.equal(res.subagentHistory,undefined,'summary only for the new contract');
  assert.ok(res.threads.some(row=>row.id==='run-child'),'legacy family expansion unchanged');
}

// 3. History is a per-parent cursor page: newest first, no repeats, and the
//    same second is ordered by id and continues exactly after the cursor.
{
  const res=await buildSidebarThreadsResponse(sidebarPageQuery.parse({subagents:'history',parent:'main-1',limit:'20'}),deps);
  const ids=res.threads.map(row=>row.id);
  assert.ok(ids.length>0&&ids.length<=20,'page bounded');
  assert.ok(ids.includes('hidden-child')===false&&ids.includes('side-child')===false,'history respects isolation');
  assert.ok(ids.includes('run-child')===false,'live child is not history');
  assert.equal(res.hasMore,true);
  assert.ok(res.nextCursor);
  const seen=new Set(ids),all=[...ids];
  let cursor=res.nextCursor;
  while(cursor){
    const next=await buildSidebarThreadsResponse(sidebarPageQuery.parse({subagents:'history',parent:'main-1',limit:'20',cursor}),deps);
    const nextIds=next.threads.map(row=>row.id);
    for(const id of nextIds){assert.ok(!seen.has(id),'cursor pages never repeat '+id);seen.add(id);all.push(id);}
    cursor=next.hasMore?next.nextCursor:undefined;
  }
  assert.ok(all.includes('done-child')&&all.includes('done-nested')&&all.includes('same-second-a')&&all.includes('same-second-b'),'nested and same-second rows are all reachable');
  assert.equal(all.length,new Set(all).size,'no duplicates across pages');
}

// 4. Global history honours the harness filter and page size, and cursor
//    encodes the same (updatedAt,id) order the client merges with.
{
  const res=await buildSidebarThreadsResponse(sidebarPageQuery.parse({subagents:'history',agent:'codex',limit:'5'}),deps);
  assert.equal(res.threads.length,5);
  assert.ok(res.threads.every(row=>row.subagent));
  const rows=[t('b','2026-11-30T10:00:00.000Z'),t('a','2026-11-30T10:00:00.000Z'),t('c','2026-11-30T11:00:00.000Z')];
  const page=subagentHistoryPage(rows.map(row=>({...row,subagent:{parentThreadId:'p'}})),{limit:2});
  assert.deepEqual(page.threads.map(row=>row.id),['c','b'],'same-second tie orders by id descending');
  assert.equal(page.nextCursor,encodeSubagentHistoryCursor(page.threads.at(-1)));
}

// 5. An invalid cursor is a client error, not a silent restart at page one.
{
  assert.throws(()=>subagentHistoryPage([],{cursor:'not-a-cursor'}),/游标/);
}

console.log('Subagent sidebar contract: running scope, isolation, cursor paging and legacy fallback passed');
