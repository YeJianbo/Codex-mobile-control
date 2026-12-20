import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {buildSidebarThreadsResponse,cleanSubagentTaskText,isInternalSubagentText} from '../src/services/sidebarPage.ts';
import {SidebarDeltaCache} from '../src/services/sidebarDelta.ts';
import {SubagentRoles} from '../src/services/subagentRoles.ts';

const thread=(id,fields={})=>({
  id,title:id,projectPath:'D:\\work\\repo',status:'completed',
  createdAt:'2026-11-30T10:00:00Z',updatedAt:'2026-11-30T10:00:00Z',...fields,
});
const internalPrompt=task=>[
  '项目目录：D:\\work\\repo',
  '',
  '本轮权限（父会话实际授予）：',
  '- 审批：完全授权：常规读写与命令无需再次确认',
  '- 写入：按本任务授权执行',
  '',
  '按分工执行，保留其他人的改动。再委派、部署、重启或发布须有父任务明确授权。',
  '按约定格式回报结果、文件位置、实际验证与阻塞。',
  '',
  '本轮任务：',
  task,
  '第二行不应进入摘要',
].join('\n');
function depsFor(threads,links=new Map()){
  return {
    listSources:async()=>({threads,sourceStates:{}}),
    cloudList:async()=>({threads:[],error:'',status:'fresh'}),
    cloudSnapshotsList:async()=>[],
    isHidden:()=>false,
    sideParent:()=>undefined,
    ownsThread:()=>true,
    linkedTask:id=>links.get(id),
    readAgentMetaBatch:()=>new Map(),
    hasAgentHistoryBatch:()=>new Set(),
    readStatus:t=>t.status,
    withReadState:async rows=>rows,
    readGoals:()=>new Map(),
    deltaCache:new SidebarDeltaCache(),
    agyIsConfirmedDeleted:()=>false,
    agyIsUnavailableMirror:()=>false,
  };
}
const idsOf=res=>res.threads.map(t=>t.id);
const orphanThreads=()=>[
  thread('orphan-linked',{title:internalPrompt('孤儿联接任务')}),
  thread('orphan-native',{title:'原生孤儿',subagent:{parentThreadId:'missing-parent',task:'原生任务'}}),
  thread('orphan-prefix',{title:internalPrompt('前缀派发任务')}),
  thread('orphan-followup',{title:'继续同一子任务：沿用原子会话与模型，以本轮权限为准。\n本轮任务：续跑任务'}),
  thread('ordinary-1',{title:'普通一'}),
  thread('ordinary-2',{title:'普通二'}),
  thread('ordinary-3',{title:'普通三'}),
];
const orphanLinks=new Map([['orphan-linked',{parentId:'missing-parent',name:'联接任务名',model:'pi::m'}]]);

test('internal subagent text detection and task cleaning',()=>{
  assert.equal(isInternalSubagentText(internalPrompt('x')),true);
  assert.equal(isInternalSubagentText('你是父会话派发的统一子代理\n做任务'),true);
  assert.equal(isInternalSubagentText('继续同一子任务：沿用原子会话与模型，以本轮权限为准。'),true);
  assert.equal(isInternalSubagentText('普通标题：项目目录说明'),false);
  assert.equal(isInternalSubagentText(undefined),false);
  assert.equal(cleanSubagentTaskText(internalPrompt('修复泄漏')),'修复泄漏');
  assert.equal(cleanSubagentTaskText('项目目录：X\n本轮权限（父会话实际授予）：\n本轮任务：同行任务\n后续行'),'同行任务');
  assert.equal(cleanSubagentTaskText('你是父会话派发的统一子代理\n真实任务描述\n后续行'),'真实任务描述');
  assert.equal(cleanSubagentTaskText('普通任务标题'),'普通任务标题');
  assert.equal(cleanSubagentTaskText(undefined),undefined);
});

test('orphan subagents and internal-prefix sessions do not leak into the ordinary paged list',async()=>{
  const res=await buildSidebarThreadsResponse({limit:2},depsFor(orphanThreads(),orphanLinks));
  assert.deepEqual(idsOf(res),['ordinary-1','ordinary-2']);
  assert.equal(res.hasMore,true);
});

test('orphan subagents and internal-prefix sessions do not leak into the unpaged ordinary list',async()=>{
  const res=await buildSidebarThreadsResponse({},depsFor(orphanThreads(),orphanLinks));
  assert.deepEqual(idsOf(res),['ordinary-1','ordinary-2','ordinary-3']);
});

test('a child whose parent is filtered out by agent does not become an ordinary root',async()=>{
  const threads=[
    thread('pi-child',{title:'跨助手任务'}),
    thread('pi-ordinary',{title:'Pi 普通'}),
    thread('parent-main',{title:'Parent'}),
  ];
  const links=new Map([['pi-child',{parentId:'parent-main',name:'跨助手',model:'pi::m'}]]);
  const res=await buildSidebarThreadsResponse({limit:10,agent:'pi'},depsFor(threads,links));
  assert.deepEqual(idsOf(res),['pi-ordinary']);
});

test('visible parent family keeps children and cleans subagent task and display title',async()=>{
  const threads=[
    thread('linked-child',{title:internalPrompt('家族任务')}),
    thread('native-child',{title:'原生标题',subagent:{parentThreadId:'parent-main',task:internalPrompt('原生清洗任务')}}),
    thread('parent-main',{title:'Parent'}),
  ];
  const links=new Map([['linked-child',{parentId:'parent-main',name:'',model:'pi::m',effort:''}]]);
  const res=await buildSidebarThreadsResponse({limit:10},depsFor(threads,links));
  assert.deepEqual(idsOf(res),['linked-child','native-child','parent-main']);
  const byId=new Map(res.threads.map(t=>[t.id,t]));
  assert.equal(byId.get('linked-child').subagent.task,'家族任务');
  assert.equal(byId.get('linked-child').title,'家族任务');
  assert.equal(byId.get('linked-child').subagent.nickname,'');
  assert.equal(byId.get('native-child').subagent.task,'原生清洗任务');
  assert.equal(byId.get('native-child').title,'原生标题');
  for(const t of res.threads){
    assert.equal(JSON.stringify(t).includes('本轮权限（父会话实际授予）'),false,t.id);
  }
});

test('linked.name keeps nickname and preset priority while task is still cleaned',async()=>{
  const threads=[
    thread('linked-child',{title:internalPrompt('家族任务')}),
    thread('parent-main',{title:'Parent'}),
  ];
  const links=new Map([['linked-child',{parentId:'parent-main',name:'命名的任务',model:'pi::m'}]]);
  const res=await buildSidebarThreadsResponse({limit:10},depsFor(threads,links));
  const child=res.threads.find(t=>t.id==='linked-child');
  assert.equal(child.subagent.nickname,'命名的任务');
  assert.equal(child.subagent.preset,'命名的任务');
  assert.equal(child.subagent.task,'家族任务');
});

test('explicit include keeps an orphan internal-prefix session with a cleaned title',async()=>{
  const threads=[
    thread('orphan-prefix',{title:internalPrompt('被显式打开的任务')}),
    thread('ordinary-1',{title:'普通一'}),
  ];
  const res=await buildSidebarThreadsResponse({limit:10,include:'orphan-prefix'},depsFor(threads));
  assert.deepEqual(idsOf(res),['orphan-prefix','ordinary-1']);
  const orphan=res.threads.find(t=>t.id==='orphan-prefix');
  assert.equal(orphan.title,'被显式打开的任务');
  assert.equal(orphan.subagent.task,'被显式打开的任务');
});

test('truncated internal titles without a task marker fall back instead of leaking the prefix',async()=>{
  const truncated='项目目录：D:\\work\\repo\n本轮权限（父会话实际授予）：\n- 审批：完全授权：常规读写与命令无需再次确认';
  const threads=[
    thread('orphan-truncated',{title:truncated}),
    thread('ordinary-1',{title:'普通一'}),
  ];
  const res=await buildSidebarThreadsResponse({limit:10,include:'orphan-truncated'},depsFor(threads));
  const orphan=res.threads.find(t=>t.id==='orphan-truncated');
  assert.ok(orphan);
  assert.equal(orphan.title,'子代理');
  assert.equal(JSON.stringify(res.threads).includes('本轮权限（父会话实际授予）'),false);
});

test('pinned orphan sessions stay accessible in the ordinary list',async()=>{
  const threads=[
    thread('pinned-prefix',{title:internalPrompt('置顶前缀任务'),pinnedIndex:0}),
    thread('pinned-native',{title:'置顶原生',pinnedIndex:1,subagent:{parentThreadId:'missing-parent',task:'置顶原生任务'}}),
    thread('ordinary-1',{title:'普通一'}),
  ];
  const res=await buildSidebarThreadsResponse({limit:10},depsFor(threads));
  assert.deepEqual(idsOf(res),['pinned-prefix','pinned-native','ordinary-1']);
  const pinned=res.threads.find(t=>t.id==='pinned-prefix');
  assert.equal(pinned.title,'置顶前缀任务');
  assert.equal(pinned.subagent.task,'置顶前缀任务');
});

test('subagents=history still returns orphan subagents and prefix sessions',async()=>{
  const threads=[
    thread('orphan-native',{title:'原生孤儿',subagent:{parentThreadId:'missing-parent',task:'历史原生'}}),
    thread('orphan-prefix',{title:internalPrompt('历史前缀任务')}),
    thread('ordinary-1',{title:'普通一'}),
  ];
  const res=await buildSidebarThreadsResponse({subagents:'history',limit:10},depsFor(threads));
  assert.deepEqual(new Set(idsOf(res)),new Set(['orphan-native','orphan-prefix']));
  assert.equal(res.threads.find(t=>t.id==='orphan-prefix').subagent.task,'历史前缀任务');
  assert.equal(res.threads.find(t=>t.id==='orphan-prefix').title,'历史前缀任务');
});

test('subagents=running keeps active orphans while ordinary running filter excludes them',async()=>{
  const threads=[
    thread('running-linked',{title:internalPrompt('运行中任务'),status:'running'}),
    thread('running-prefix',{title:internalPrompt('运行前缀任务'),status:'running'}),
    thread('finished-native',{title:'已完成原生',subagent:{parentThreadId:'missing-parent',task:'已完成'}}),
    thread('ordinary-1',{title:'普通一'}),
  ];
  const links=new Map([['running-linked',{parentId:'missing-parent',name:'运行任务',model:'pi::m'}]]);
  const deps=depsFor(threads,links);
  const running=await buildSidebarThreadsResponse({subagents:'running',limit:10},deps);
  assert.deepEqual(idsOf(running),['running-linked','running-prefix','ordinary-1']);
  const ordinaryRunning=await buildSidebarThreadsResponse(
    {filter:'running'},
    depsFor(threads.map(t=>t.id==='ordinary-1'?{...t,status:'running'}:t),links),
  );
  assert.deepEqual(idsOf(ordinaryRunning),['ordinary-1']);
});

test('unread ordinary filter does not surface orphan prefix sessions',async()=>{
  const threads=[
    thread('orphan-prefix',{title:internalPrompt('未读前缀任务'),unread:true}),
    thread('ordinary-1',{title:'普通未读',unread:true}),
  ];
  const res=await buildSidebarThreadsResponse({limit:10,filter:'unread'},depsFor(threads));
  assert.deepEqual(idsOf(res),['ordinary-1']);
});

test('SubagentRoles.resolve lists configured ids and explains the temporary-task alternative',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-subagent-roles-'));
  const emptyHome=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-subagent-roles-empty-'));
  const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  try{
    process.env.CODEX_MOBILE_CONTROL_HOME=home;
    const roles=new SubagentRoles();
    await roles.save([
      {id:'reviewer',name:'Reviewer'},
      {id:'implementer',name:'Implementer'},
    ]);
    assert.equal((await roles.resolve('reviewer')).id,'reviewer');
    assert.equal(await roles.resolve(undefined),undefined);
    await assert.rejects(()=>roles.resolve('实现工程师'),error=>{
      assert.ok(error instanceof Error);
      assert.ok(error.message.startsWith('子代理角色不存在'));
      assert.ok(error.message.includes('实现工程师'));
      assert.ok(error.message.includes('reviewer'));
      assert.ok(error.message.includes('implementer'));
      assert.ok(error.message.includes('临时分工请省略 role 参数直接指定 model'));
      assert.ok(error.message.includes('cross_harness_roles'));
      return true;
    });
    process.env.CODEX_MOBILE_CONTROL_HOME=emptyHome;
    const emptyRoles=new SubagentRoles();
    await assert.rejects(()=>emptyRoles.resolve('anything'),error=>{
      assert.ok(error.message.startsWith('子代理角色不存在'));
      assert.ok(error.message.includes('当前没有已配置的角色 ID'));
      assert.ok(error.message.includes('临时分工请省略 role 参数直接指定 model'));
      return true;
    });
  }finally{
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
    await fs.rm(emptyHome,{recursive:true,force:true});
  }
});
