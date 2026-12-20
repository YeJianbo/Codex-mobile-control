import assert from 'node:assert/strict';
import {sidebarPage,sidebarPageQuery,buildSidebarThreadsResponse} from '../dist/services/sidebarPage.js';
import {SidebarDeltaCache} from '../dist/services/sidebarDelta.js';
const rows=Array.from({length:31},(_,id)=>({id}));
let page=sidebarPage(rows,10);
assert.deepEqual(page.rows.map(t=>t.id),Array.from({length:10},(_,i)=>i));
assert.equal(page.hasMore,true);
page=sidebarPage(rows,20);
assert.equal(page.rows.length,20);
assert.equal(page.hasMore,true);
assert.equal(sidebarPage(rows,40).hasMore,false);
// A selected old thread and a pinned thread survive every refresh without
// shrinking the requested number of recent entries.
page=sidebarPage(rows,10,row=>row.id===29||row.id===30);
assert.deepEqual(page.rows.map(t=>t.id),[0,1,2,3,4,5,6,7,8,9,29,30]);
const reordered=[rows[25],...rows.filter(t=>t.id!==25)];
assert.equal(sidebarPage(reordered,20).rows[0].id,25);
assert.equal(new Set(sidebarPage(reordered,20).rows).size,20);
assert.equal(sidebarPage(rows,5).rows.length,5);
assert.deepEqual(sidebarPage(rows,undefined).rows,rows);
for(const limit of ['0','-1','1.5','20001','bad'])assert.equal(sidebarPageQuery.safeParse({limit}).success,false);
assert.equal(sidebarPageQuery.parse({limit:'10',agent:'codex'}).limit,10);

{
  const threads=[
    {id:'pi-child',title:'Pi task',projectPath:'D:\\work\\wt',status:'running',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:05:00Z',harness:'pi'},
    {id:'zcode-child',title:'ZCode task',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:04:00Z',harness:'zcode'},
    {id:'antigravity-child',title:'AGY task',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:03:00Z',harness:'antigravity'},
    {id:'pi-other',title:'Unrelated Pi',projectPath:'D:\\work\\repo',status:'running',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:06:00Z',harness:'pi'},
    {id:'hidden-child',title:'Hidden ZCode',projectPath:'D:\\work\\repo',status:'running',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:07:00Z',harness:'zcode'},
    {id:'01a1-parent',title:'Parent Codex',projectPath:'\\\\?\\D:\\work\\repo',status:'completed',createdAt:'2026-11-30T09:00:00Z',updatedAt:'2026-11-30T10:01:00Z',harness:'codex'},
  ];
  const links=new Map([
    ['pi-child',{parentId:'01a1-parent',name:'跨助手',model:'pi::m',effort:'max'}],
    ['zcode-child',{parentId:'01a1-parent',name:'跨助手',model:'zcode::m',effort:'max'}],
    ['antigravity-child',{parentId:'01a1-parent',name:'跨助手',model:'antigravity::m',effort:''}],
    ['pi-other',{parentId:'antigravity-root',name:'跨助手',model:'pi::m',effort:''}],
    ['hidden-child',{parentId:'01a1-parent',name:'跨助手',model:'zcode::m',effort:'',hidden:true}],
  ]);
  const res=await buildSidebarThreadsResponse(
    {limit:10,agent:'codex',project:'D:\\work\\repo',include:'01a1-parent'},
    {
      listSources:async()=>({threads,sourceStates:{}}),
      cloudList:async()=>({threads:[],error:'',status:'fresh'}),
      cloudSnapshotsList:async()=>[],
      isHidden:()=>false,
      sideParent:()=>undefined,
      ownsThread:()=>true,
      linkedTask:id=>links.get(id),
      readAgentMetaBatch:()=>new Map([['antigravity-child',{transport:'cli'}]]),
      hasAgentHistoryBatch:()=>new Set(),
      readStatus:t=>t.status,
      withReadState:async rows=>rows,
      readGoals:()=>new Map(),
      deltaCache:new SidebarDeltaCache(),
      agyIsConfirmedDeleted:()=>false,
      agyIsUnavailableMirror:()=>false,
    },
  );
  const ids=res.threads.map(t=>t.id);
  assert.deepEqual(ids,['pi-child','zcode-child','antigravity-child','01a1-parent']);
}

{
  // Child meta projection: batch-read agent meta enriches subagent rows
  // with the actually-reported model/effort (actual wins over scheduling
  // values); rows without meta keep their existing fields untouched.
  const threads=[
    {id:'pi-linked',title:'Linked Pi',projectPath:'D:\\work\\repo',status:'running',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:05:00Z'},
    {id:'claude-native',title:'Native Claude child',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:04:00Z',subagent:{parentThreadId:'01a1-parent',nickname:'Native'}},
    {id:'codex-native',title:'Native Codex child',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:03:00Z',subagent:{parentThreadId:'01a1-parent',nickname:'Plain'}},
    {id:'01a1-parent',title:'Parent Codex',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T09:00:00Z',updatedAt:'2026-11-30T10:01:00Z'},
  ];
  const links=new Map([
    ['pi-linked',{parentId:'01a1-parent',name:'Pi task',model:'pi::sched-1',effort:'high'}],
  ]);
  const metaCalls=[];
  const res=await buildSidebarThreadsResponse(
    {limit:10,agent:'codex',project:'D:\\work\\repo',include:'01a1-parent'},
    {
      listSources:async()=>({threads,sourceStates:{}}),
      cloudList:async()=>({threads:[],error:'',status:'fresh'}),
      cloudSnapshotsList:async()=>[],
      isHidden:()=>false,
      sideParent:()=>undefined,
      ownsThread:()=>true,
      linkedTask:id=>links.get(id),
      readAgentMetaBatch:ids=>{metaCalls.push([...ids]);return new Map([
        ['pi-linked',{model:'pi::sched-1',effort:'low',actualModel:'pi::actual-1'}],
        ['claude-native',{model:'claude::sonnet-1',effort:'max'}],
      ]);},
      hasAgentHistoryBatch:()=>new Set(),
      readStatus:t=>t.status,
      withReadState:async rows=>rows,
      readGoals:()=>new Map(),
      deltaCache:new SidebarDeltaCache(),
      agyIsConfirmedDeleted:()=>false,
      agyIsUnavailableMirror:()=>false,
    },
  );
  const byId=new Map(res.threads.map(t=>[t.id,t]));
  assert.equal(byId.get('pi-linked')?.subagent?.model,'pi::actual-1','linked row: actual model wins over scheduling model');
  assert.equal(byId.get('pi-linked')?.subagent?.effort,'low','linked row: meta effort wins over scheduling effort');
  assert.equal(byId.get('pi-linked')?.subagent?.harness,'pi');
  assert.equal(byId.get('claude-native')?.subagent?.model,'claude::sonnet-1','native row: meta model projected');
  assert.equal(byId.get('claude-native')?.subagent?.effort,'max','native row: meta effort projected');
  assert.equal(byId.get('claude-native')?.subagent?.harness,'claude');
  assert.equal(byId.get('claude-native')?.subagent?.nickname,'Native','native row meta keeps existing subagent fields');
  assert.equal(byId.get('codex-native')?.subagent?.model,undefined,'native row without meta gains no invented model');
  assert.equal(byId.get('codex-native')?.subagent?.effort,undefined,'native row without meta gains no invented effort');
  assert.ok(metaCalls.length>=1&&metaCalls.flat().includes('pi-linked')&&metaCalls.flat().includes('claude-native'),'child meta is batch-read for subagent/linked ids');
  assert.ok(!metaCalls.flat().includes('01a1-parent'),'parent row is not meta-read');
}
{
  // A completed row whose goal is still active can hide a live continuation
  // turn after a restart loses the tracked turn; only those rows earn a
  // status probe, paused goals and goal-less rows never do.
  const threads=[
    {id:'goal-live',title:'Goal live',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T09:00:00Z',updatedAt:'2026-11-30T10:01:00Z'},
    {id:'goal-paused',title:'Goal paused',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T09:00:00Z',updatedAt:'2026-11-30T10:02:00Z'},
    {id:'plain-done',title:'Plain done',projectPath:'D:\\work\\repo',status:'completed',createdAt:'2026-11-30T09:00:00Z',updatedAt:'2026-11-30T10:03:00Z'},
  ];
  const probed=[];
  const res=await buildSidebarThreadsResponse(
    {filter:'running',limit:10},
    {
      listSources:async()=>({threads,sourceStates:{}}),
      cloudList:async()=>({threads:[],error:'',status:'fresh'}),
      cloudSnapshotsList:async()=>[],
      isHidden:()=>false,
      sideParent:()=>undefined,
      ownsThread:()=>false,
      linkedTask:()=>undefined,
      readAgentMetaBatch:()=>new Map(),
      hasAgentHistoryBatch:()=>new Set(),
      readStatus:t=>{probed.push(t.id);return t.id==='goal-live'?'running':t.status;},
      withReadState:async rows=>rows,
      readGoals:()=>new Map([['goal-live',{status:'active'}],['goal-paused',{status:'paused'}]]),
      deltaCache:new SidebarDeltaCache(),
      agyIsConfirmedDeleted:()=>false,
      agyIsUnavailableMirror:()=>false,
    },
  );
  assert.deepEqual(res.threads.map(t=>t.id),['goal-live'],'active-goal completed row resolves to running and enters the running filter');
  assert.deepEqual(probed,['goal-live'],'only the active-goal completed row is probed');
}
console.log('Sidebar paging: first batch, expansion, selection, ordering and bounds passed');
