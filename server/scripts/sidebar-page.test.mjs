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
console.log('Sidebar paging: first batch, expansion, selection, ordering and bounds passed');
