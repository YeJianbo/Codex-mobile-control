import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSidebarThreadsResponse,nativeSidebarAgents} from '../src/services/sidebarPage.ts';
import {listThreadsWithSources,resetThreadSourcesCache} from '../src/services/codexSessions.ts';
import {SidebarDeltaCache} from '../src/services/sidebarDelta.ts';

// Bounded subagent probe (`limit=1&subagents=running&include=<1-40 ids>`,
// optionally `agent=codex`): the family read returns those conversations' own
// rows with the full read's row fields, and every other query keeps the
// catalog read.

const at=seconds=>new Date(Date.parse('2026-12-13T10:00:00Z')+seconds*1000).toISOString();
const probe=id=>({limit:1,subagents:'running',include:id});
const ids=result=>result.threads.map(row=>row.id).sort();
const DESKTOP={pinned:[],threads:[],projects:[],archived:[],threadsLoaded:false,pinsAuthoritative:false};

function fixture(status={}){
  const thread=(id,age,state='idle',extra={})=>({id,title:'Title '+id,projectPath:'D:\\work\\repo',status:status[id]??state,createdAt:at(-100),updatedAt:at(age),...extra});
  const child=(id,parent,age,state='idle',extra={})=>thread(id,age,state,{subagent:{parentThreadId:parent,nickname:id},...extra});
  const stored=[
    thread('zcode-root-a',0),
    child('zcode-child-run','zcode-root-a',10,'running'),
    child('zcode-child-done','zcode-root-a',20,'completed'),
    child('zcode-grand-run','zcode-child-run',30,'running'),
    thread('zcode-root-b',40),
    child('zcode-other-run','zcode-root-b',50,'running'),
    child('zcode-other-done','zcode-root-b',55,'completed'),
    thread('zcode-root-o',60),
    thread('pi-linked-run',70,'running'),
  ];
  // The native index knows its own row shape plus one running child the
  // gateway store has never seen.
  const native=[
    {thread:thread('zcode-root-a',0,'idle',{title:'Root A (native index)'})},
    {thread:child('zcode-native-run','zcode-root-a',80,'running')},
  ];
  const links=new Map([['pi-linked-run',{parentId:'zcode-root-a',name:'跨助手',model:'pi::m',effort:'high'}]]);
  return {stored,native,links};
}

function harness({status,zcode,cloud=[],linked,agent,include=[]}={}){
  const data=fixture(status);
  const taskOf=linked??(id=>data.links.get(id));
  const calls={list:0,probe:[],meta:[],linked:0,ready:[]};
  const linkRevision={};
  const read=(roots,native=zcode??(async()=>data.native))=>listThreadsWithSources(data.stored,false,[],nativeSidebarAgents(agent,roots??include),{
    desktop:async()=>DESKTOP,zcode:native,deepseek:async()=>[],claude:async()=>[],codexIndex:async()=>[],budgetMs:40,
    onBackgroundReady:source=>calls.ready.push(source),...(roots?{family:{roots,linkedTask:taskOf}}:{}),
  });
  const deps={
    listSources:()=>{calls.list++;return read();},
    probeSources:roots=>{calls.probe.push([...roots]);return read(roots);},
    cloudList:async()=>({threads:cloud,error:'',status:'fresh'}),
    cloudSnapshotsList:async()=>[],
    isHidden:()=>false,
    sideParent:()=>undefined,
    ownsThread:()=>false,
    linkedTask:id=>{calls.linked++;return taskOf(id);},
    readAgentMetaBatch:batch=>{calls.meta.push([...batch]);return new Map();},
    hasAgentHistoryBatch:()=>new Set(),
    readStatus:thread=>thread.status,
    withReadState:async rows=>rows.map(row=>({...row,unread:false})),
    readGoals:()=>new Map(),
    deltaCache:new SidebarDeltaCache(),
    linksRevision:()=>linkRevision,
  };
  return {deps,calls,data,read};
}
const catalog=deps=>({...deps,probeSources:undefined});

test.beforeEach(()=>resetThreadSourcesCache());

test('父会话有运行中子代理：只返回该家族，行与整页读取逐字段一致',async()=>{
  const {deps,calls}=harness();
  const fast=await buildSidebarThreadsResponse(probe('zcode-root-a'),deps);
  assert.deepEqual(ids(fast),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-native-run','zcode-root-a']);
  assert.deepEqual(calls.probe,[['zcode-root-a']]);
  assert.equal(calls.list,0,'快路径不读整页目录');
  assert.ok(!calls.meta.flat().includes('zcode-other-run'),'别的家族的子代理不再批量读元数据');
  const slow=await buildSidebarThreadsResponse(probe('zcode-root-a'),catalog(deps));
  assert.equal(calls.list,1,'其余查询仍读整页目录');
  assert.deepEqual(ids(slow),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-native-run','zcode-other-run','zcode-root-a','zcode-root-b','zcode-root-o']);
  const slowById=new Map(slow.threads.map(row=>[row.id,row]));
  for(const row of fast.threads)assert.deepEqual(row,slowById.get(row.id),row.id+' 的行与整页读取不一致');
  assert.deepEqual(fast.subagentHistory,{count:1,byParent:{'zcode-root-a':1}});
  assert.deepEqual(slow.subagentHistory,{count:2,byParent:{'zcode-root-b':1,'zcode-root-a':1}},'整页读取的完成数是全目录的');
  assert.deepEqual(fast.sourceStates,slow.sourceStates);
  assert.equal(fast.cloudError,slow.cloudError);
  assert.deepEqual(fast.pendingSources,slow.pendingSources);
  assert.equal(fast.hasMore,false);
  assert.ok(fast.threads.every(row=>row.unread===false),'已读状态照常标注');
});

test('两个 id 的探测取家族并集：只返回这两个家族，行与整页读取逐字段一致',async()=>{
  const {deps,calls}=harness();
  const query=probe('zcode-root-a,zcode-root-b');
  const fast=await buildSidebarThreadsResponse(query,deps);
  assert.deepEqual(ids(fast),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-native-run','zcode-other-run','zcode-root-a','zcode-root-b']);
  assert.deepEqual(calls.probe,[['zcode-root-a','zcode-root-b']]);
  assert.equal(calls.list,0,'快路径不读整页目录');
  const slow=await buildSidebarThreadsResponse(query,catalog(deps));
  assert.equal(calls.list,1,'其余查询仍读整页目录');
  const slowById=new Map(slow.threads.map(row=>[row.id,row]));
  for(const row of fast.threads)assert.deepEqual(row,slowById.get(row.id),row.id+' 的行与整页读取不一致');
  assert.deepEqual(fast.subagentHistory,{count:2,byParent:{'zcode-root-a':1,'zcode-root-b':1}});
  assert.deepEqual(fast.sourceStates,slow.sourceStates);
  assert.equal(fast.hasMore,false);
});

test('include 上限 40 个 id：40 个仍走快路径，41 个退回整页读取',async()=>{
  const missing=[...Array(39)].map((_,index)=>`zcode-missing-${index}`);
  const forty=['zcode-root-a',...missing];
  const {deps,calls}=harness();
  const fast=await buildSidebarThreadsResponse(probe(forty.join(',')),deps);
  assert.deepEqual(ids(fast),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-native-run','zcode-root-a']);
  assert.deepEqual(calls.probe,[forty]);
  assert.equal(calls.list,0);
  const over=harness();
  const result=await buildSidebarThreadsResponse(probe([...forty,'zcode-root-b'].join(',')),over.deps);
  assert.deepEqual(over.calls.probe,[]);
  assert.equal(over.calls.list,1);
  assert.ok(ids(result).includes('zcode-root-o'),'41 个 id 仍是整页结果');
});

test('agent=codex 的探测命中快路径，结果与整页读取一致',async()=>{
  const roots=['zcode-root-a','zcode-child-run','zcode-native-run','pi-linked-run',...[...Array(8)].map((_,index)=>`codex-missing-${index}`)];
  const query={...probe(roots.join(',')),agent:'codex'};
  const {deps,calls}=harness({agent:'codex',include:roots});
  const fast=await buildSidebarThreadsResponse(query,deps);
  assert.deepEqual(calls.probe,[roots]);
  assert.equal(calls.list,0);
  assert.deepEqual(ids(fast),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-native-run','zcode-root-a']);
  const slow=await buildSidebarThreadsResponse(query,catalog(deps));
  assert.equal(calls.list,1);
  assert.deepEqual(ids(slow),ids(fast),'整页读取里没有该 agent 的别的会话');
  const slowById=new Map(slow.threads.map(row=>[row.id,row]));
  for(const row of fast.threads)assert.deepEqual(row,slowById.get(row.id),row.id+' 的行与整页读取不一致');
  assert.deepEqual(fast.sourceStates,slow.sourceStates);
  assert.equal(fast.cloudError,slow.cloudError);
  assert.deepEqual(fast.pendingSources,slow.pendingSources);
  assert.equal(fast.hasMore,slow.hasMore);
});

test('父会话没有运行中子代理：只返回父会话一行，完成数只计该家族',async()=>{
  const {deps,calls}=harness({status:{'zcode-child-run':'completed','zcode-grand-run':'completed','zcode-native-run':'completed','pi-linked-run':'completed'}});
  const fast=await buildSidebarThreadsResponse(probe('zcode-root-a'),deps);
  const slow=await buildSidebarThreadsResponse(probe('zcode-root-a'),catalog(deps));
  assert.deepEqual(ids(fast),['zcode-root-a']);
  assert.deepEqual(fast.threads[0],slow.threads.find(row=>row.id==='zcode-root-a'));
  // The total narrows to this family. Per-conversation counters keep the full
  // read's rule: a parent is counted when it is an ancestor of a returned
  // row, and this probe returns only the parent itself.
  assert.deepEqual(fast.subagentHistory,{count:5,byParent:{}});
  assert.equal(slow.subagentHistory.count,6,'整页读取的完成数是全目录的');
  assert.equal(fast.hasMore,false);
  assert.deepEqual(calls.probe,[['zcode-root-a']]);
});

test('父会话不存在：空列表，不带别的会话',async()=>{
  const {deps}=harness();
  const fast=await buildSidebarThreadsResponse(probe('zcode-missing'),deps);
  assert.deepEqual(fast.threads,[]);
  assert.equal(fast.hasMore,false);
  assert.deepEqual(fast.subagentHistory,{count:0,byParent:{}});
  assert.deepEqual(fast.pendingSources,[]);
});

test('探测的是子代理本身：带上祖先链和自己的后代，不带兄弟分支',async()=>{
  const {deps}=harness();
  const fast=await buildSidebarThreadsResponse(probe('zcode-child-run'),deps);
  assert.deepEqual(ids(fast),['zcode-child-run','zcode-grand-run','zcode-root-a']);
});

test('范围外的查询不进快路径',async()=>{
  const queries=[
    {...probe('zcode-root-a'),include:''},
    {...probe('zcode-root-a'),limit:2},
    {...probe('zcode-root-a'),limit:40},
    {...probe('zcode-root-a'),agent:'zcode'},
    {...probe('zcode-root-a'),agent:'claude'},
    {...probe('zcode-root-a'),filter:'all'},
    {...probe('zcode-root-a'),filter:'running'},
    {...probe('zcode-root-a'),project:'D:\\work\\repo'},
    {...probe('zcode-root-a'),threadId:'zcode-root-a'},
    {...probe('zcode-root-a'),keep:'zcode-root-b'},
    {...probe('zcode-root-a'),delta:'1',since:'0'},
    {...probe('zcode-root-a'),parent:'zcode-root-a',subagents:'history'},
    {limit:1,subagents:'running'},
    {limit:40,subagents:'running'},
    {limit:1,include:'zcode-root-a'},
    {limit:40},
  ];
  for(const query of queries){
    const {deps,calls}=harness();
    const result=await buildSidebarThreadsResponse(query,deps);
    assert.deepEqual(calls.probe,[],JSON.stringify(query)+' 不应读家族');
    assert.equal(calls.list,1,JSON.stringify(query)+' 应读整页目录');
    if(query.subagents==='history')assert.equal(typeof result.total,'number',JSON.stringify(query)+' 是历史分页');
    else if(query.filter==='running')assert.ok(ids(result).includes('zcode-other-run')&&!ids(result).includes('zcode-root-o'),JSON.stringify(query)+' 只列运行中的会话');
    else if(query.agent&&query.agent!=='zcode')assert.ok(!ids(result).includes('zcode-root-o'),JSON.stringify(query)+' 只带被保留的会话');
    else assert.ok(ids(result).includes('zcode-root-o'),JSON.stringify(query)+' 仍是整页结果');
  }
});

test('来源未加载完：如实报告 refreshing，加载完成后补上只存在于原生索引的子代理',async()=>{
  let release=()=>{};
  const gate=new Promise(resolve=>{release=resolve;});
  const {deps,calls,data}=harness({zcode:()=>gate.then(()=>data.native)});
  const cold=await buildSidebarThreadsResponse(probe('zcode-root-a'),deps);
  assert.deepEqual(cold.pendingSources,['zcode']);
  assert.equal(cold.sourceStates.zcode?.status,'refreshing');
  assert.deepEqual(ids(cold),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-root-a']);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  const warm=await buildSidebarThreadsResponse(probe('zcode-root-a'),deps);
  assert.ok(ids(warm).includes('zcode-native-run'));
  assert.ok(calls.ready.includes('zcode'),'原生来源加载完成的通知照常发出');
  assert.equal(warm.sourceStates.zcode?.status,'fresh');
});

test('来源读取失败：状态与整页读取一致，沿用已保存的行',async()=>{
  const {deps}=harness({zcode:async()=>{throw new Error('boom');}});
  const fast=await buildSidebarThreadsResponse(probe('zcode-root-a'),deps);
  const slow=await buildSidebarThreadsResponse(probe('zcode-root-a'),catalog(deps));
  assert.deepEqual(fast.sourceStates,slow.sourceStates);
  assert.equal(fast.sourceStates.zcode?.status,'unavailable');
  assert.equal(fast.sourceStates.zcode?.error,'boom');
  assert.deepEqual(fast.pendingSources,slow.pendingSources);
  assert.deepEqual(ids(fast),['pi-linked-run','zcode-child-run','zcode-grand-run','zcode-root-a']);
});

test('云端列表里别的会话不混进结果',async()=>{
  const cloud=[{id:'cloud:newest',title:'Cloud',source:'cloudCodex',readOnly:true,status:'idle',createdAt:at(500),updatedAt:at(500)}];
  const {deps}=harness({cloud});
  const fast=await buildSidebarThreadsResponse(probe('zcode-root-a'),deps);
  const slow=await buildSidebarThreadsResponse(probe('zcode-root-a'),catalog(deps));
  assert.ok(!ids(fast).includes('cloud:newest'));
  assert.ok(ids(slow).includes('cloud:newest'),'整页读取仍带出最新的普通根');
  assert.equal(fast.hasMore,false);
});

test('同一探测并发只读一次家族',async()=>{
  const {deps,calls}=harness();
  const [first,second]=await Promise.all([buildSidebarThreadsResponse(probe('zcode-root-a'),deps),buildSidebarThreadsResponse(probe('zcode-root-a'),deps)]);
  assert.equal(first,second);
  assert.equal(calls.probe.length,1);
});

test('探测不挤占整页图的缓存',async()=>{
  const {deps,calls}=harness();
  const main={limit:40,subagents:'running'};
  await buildSidebarThreadsResponse(main,deps);
  for(const id of ['zcode-root-a','zcode-root-b','zcode-root-o','zcode-missing'])await buildSidebarThreadsResponse(probe(id),deps);
  const before=calls.linked;
  await buildSidebarThreadsResponse(main,deps);
  assert.equal(calls.linked,before,'整页图命中缓存，不再逐行查跨助手链接');
});

test('家族：祖先、后代与跨助手链接都算，兄弟分支不算，环不会死循环',async()=>{
  const row=(id,parent)=>({id,title:'Title '+id,projectPath:'D:\\work\\repo',status:'idle',createdAt:at(-100),updatedAt:at(0),...(parent?{subagent:{parentThreadId:parent}}:{})});
  const rows=[row('a'),row('b','a'),row('c','a'),row('d','b'),row('e','c'),row('p','d'),row('x'),row('y'),row('u','v'),row('v','u')];
  const desktop={pinned:[],threads:[{id:'p',source:JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'d'}}})},{id:'q'}],projects:[],archived:[],threadsLoaded:true,pinsAuthoritative:false};
  const links=new Map([['x',{parentId:'d'}]]);
  const readFamily=roots=>listThreadsWithSources(rows,false,[],[],{
    desktop:async()=>desktop,zcode:async()=>[],deepseek:async()=>[],claude:async()=>[],codexIndex:async()=>[],budgetMs:40,
    family:{roots,linkedTask:id=>links.get(id)},
  });
  assert.deepEqual((await readFamily(['d'])).threads.map(thread=>thread.id).sort(),['a','b','d','p','x']);
  assert.deepEqual((await readFamily(['missing'])).threads,[]);
  assert.deepEqual((await readFamily(['u'])).threads.map(thread=>thread.id).sort(),['u','v']);
});

test('家族合并只收窄行，不改来源状态，也不动整页合并缓存',async()=>{
  const {data,read}=harness();
  const full=await read();
  const part=await read(['zcode-root-a']);
  assert.deepEqual(ids(part),['pi-linked-run','zcode-child-done','zcode-child-run','zcode-grand-run','zcode-native-run','zcode-root-a']);
  assert.deepEqual(part.sourceStates,full.sourceStates);
  assert.equal(await read(),full,'整页合并结果仍命中缓存');
});
