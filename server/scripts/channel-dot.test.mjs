import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {ChannelStore} from '../src/channels/store.ts';
import {ChannelService} from '../src/channels/service.ts';
import {registerChannelRoutes} from '../src/channels/routes.ts';
import {channelProjectScope,inProjectScope,normalizeProjectPath,startableWorkflowItems,startedRunId} from '../src/channels/dot.ts';

const allProjects=[{name:'Project A',path:'C:/project-a'},{name:'Project B',path:'C:/project-b'}];
const allItems=[
  {id:'wf-1',title:'审计工作流',state:'running',projectPath:'C:/project-a',kind:'workflow'},
  {id:'wf-2',title:'发布会工作流',state:'running',projectPath:'C:/project-b',kind:'workflow'},
  {id:'wf-saved',title:'已保存流程',state:'可启动',projectPath:'C:/project-a',kind:'workflow'},
  {id:'task-1',title:'子任务一',state:'running',projectPath:'C:/project-a',kind:'task'},
];

async function fixture(t,{dot=true,scope=['C:/project-a'],onPrepare=null}={}){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dot-'));
  const store=new ChannelStore(path.join(folder,'channels.sqlite'));
  const harness=[],identities=[],starts=[],routeChecks=[],directChecks=[],receipts=new Map(),hooks={onPrepare};let connection,sequence=0;
  const allowed=scope.map(normalizeProjectPath);
  const port={
    prepareWorkspace:async requestId=>{await hooks.onPrepare?.();return `C:/dot-space/${requestId}`;},
    validateThread:async()=>{},
    validateProject:async projectPath=>{if(projectPath==='C:/invalid')throw Error('目录不在');},
    validateDirectModel:async model=>{directChecks.push(model);if(model==='missing-model')throw Error('此模型不在当前可用目录中');},
    requiresNewThread:async(threadId,model)=>{routeChecks.push({threadId,model});return false;},
    receipt:async id=>receipts.get(id),
    submit:async input=>{
      harness.push(input);
      const receipt={requestId:input.requestId,threadId:input.threadId||`thread-${++sequence}`,state:'accepted'};
      receipts.set(input.requestId,receipt);return receipt;
    },
  };
  if(dot)port.dot={
    projects:async identity=>{identities.push({kind:'projects',identity});return allProjects.filter(project=>inProjectScope(allowed,project.path));},
    active:async identity=>{identities.push({kind:'active',identity});return {items:allItems.filter(item=>inProjectScope(allowed,item.projectPath)),...(allowed.length?{}:{note:'当前账号未配置授权项目。'})};},
    startWorkflow:async input=>{
      starts.push(input);
      const workflow=[{id:'wf-1',projectPath:'C:/project-a'},{id:'wf-2',projectPath:'C:/project-b'}].find(row=>row.id===input.workflowId);
      if(!workflow)throw Error('工作流不存在');
      if(!inProjectScope(allowed,workflow.projectPath))throw Error('该工作流不在当前账号的授权项目内');
      if(input.projectPath&&input.projectPath!==workflow.projectPath)throw Error('项目与工作流不一致');
      return {requestId:input.requestId,state:'accepted',detail:'run-'+input.workflowId};
    },
  };
  const service=new ChannelService(store,port);
  service.register({kind:'qq',connect:async value=>{connection=value;return {onEvent(){},async close(){}};}});
  t.after(async()=>{await service.close();assert.ok(folder.startsWith(path.join(os.tmpdir(),'cmc-dot-')));await fs.rm(folder,{recursive:true,force:true});});
  return {store,service,harness,identities,starts,routeChecks,directChecks,hooks,get connection(){return connection;}};
}

function addAccount(store,scope){
  const account=store.addAccount('qq','QQ');
  store.putPrivate(account.id,'qq-authorized',['owner','other']);
  if(scope!==undefined)store.putPrivate(account.id,'projectPath',scope);
  return account;
}

test('Dot is opt-in for new chats while an existing harness binding keeps its route',async t=>{
  const f=await fixture(t),account=addAccount(f.store,'C:/project-a');
  f.service.setRouteMode(account.id,'dot');
  await f.service.bind({accountId:account.id,chatId:'old',senderId:'owner',threadId:'harness-thread'});
  await f.service.start(account.id);
  await f.connection.receive({id:'old-1',chatId:'old',senderId:'owner',text:'hello'});
  assert.equal(f.harness.length,1);assert.match(f.harness[0].text,/^hello$/);
  const receipt=await f.connection.receive({id:'new-1',chatId:'new',senderId:'owner',text:'hello dot'});
  assert.equal(f.harness.length,2);
  assert.match(f.harness[1].text,/\[Dot · 统筹\]/);
  assert.match(f.harness[1].text,/C:\/project-a/);
  assert.doesNotMatch(f.harness[1].text,/C:\/project-b/);
  assert.equal(f.harness[1].projectPath.startsWith('C:/dot-space/'),true);
  assert.equal(receipt.threadId,'thread-1');
  assert.equal(f.store.bindings().find(binding=>binding.chatId==='new').threadId,'thread-1');
  // The first Dot message owns its request row before the binding exists.
  assert.equal((await f.store.findRequestAsync(account.id,'new','owner','new-1')).threadId,'thread-1');
});

test('Dot chats stay private per sender/chat, reuse one receipt and continue their own thread',async t=>{
  const f=await fixture(t),account=addAccount(f.store,'C:/project-a');
  f.service.setRouteMode(account.id,'dot');await f.service.start(account.id);
  const message={id:'m1',chatId:'c1',senderId:'owner',text:'你好'};
  const [first,second]=await Promise.all([f.connection.receive(message),f.connection.receive(message)]);
  assert.equal(first.threadId,second.threadId);assert.equal(f.harness.length,1);
  await f.connection.receive(message);assert.equal(f.harness.length,1);
  await f.connection.receive({...message,id:'m2',text:'继续'});
  assert.equal(f.harness.length,2);
  assert.equal(f.harness[1].threadId,first.threadId);
  const other=await f.connection.receive({...message,id:'m3',chatId:'c2',senderId:'other'});
  assert.notEqual(other.threadId,first.threadId);
  await assert.rejects(f.connection.receive({...message,id:'m4',senderId:'stranger'}),/未授权/);
  assert.equal(f.harness.length,3);
});

test('Dot does not dispatch when authorization or the channel changes during workspace preparation',async t=>{
  const f=await fixture(t),account=addAccount(f.store,'C:/project-a');
  f.service.setRouteMode(account.id,'dot');await f.service.start(account.id);
  f.hooks.onPrepare=async()=>{f.store.putPrivate(account.id,'qq-authorized',[]);};
  await assert.rejects(f.connection.receive({id:'revoked',chatId:'c1',senderId:'owner',text:'你好'}),/未授权/);
  assert.equal(f.harness.length,0);
  f.store.putPrivate(account.id,'qq-authorized',['owner']);
  f.hooks.onPrepare=async()=>{await f.service.stop(account.id);};
  await assert.rejects(f.connection.receive({id:'stopped',chatId:'c2',senderId:'owner',text:'你好'}),/已断开/);
  assert.equal(f.harness.length,0);
});

test('Dot commands pass identity, stay inside the account scope and only /启动 starts a workflow',async t=>{
  const f=await fixture(t),account=addAccount(f.store,'C:/project-a');
  f.service.setRouteMode(account.id,'dot');await f.service.start(account.id);
  const reply=(id,text)=>f.service.control(account.id,{id,chatId:'c1',senderId:'owner',text});
  assert.match(await reply('p1','/项目'),/C:\/project-a/);
  assert.doesNotMatch(await reply('p1','/项目'),/C:\/project-b/);
  assert.match(await reply('p2','/工作流'),/审计工作流/);
  assert.match(await reply('p2','/工作流'),/已保存流程/);
  assert.match(await reply('p2','/工作流'),/wf-saved/);
  assert.doesNotMatch(await reply('p2','/工作流'),/发布会工作流/);
  assert.equal(await reply('s0','/启动'),'用法：/启动 工作流编号 [项目目录]');
  await assert.rejects(reply('s2','/启动 wf-2'),/授权项目/);
  assert.equal(f.starts.length,1);assert.equal(f.starts[0].workflowId,'wf-2');
  f.harness.length=0;
  await f.connection.receive({id:'natural',chatId:'c1',senderId:'owner',text:'启动工作流 wf-1'});
  assert.equal(f.harness.length,1);assert.equal(f.starts.length,1);
  const started=await reply('s1','/启动 wf-1 C:/project-a');
  assert.match(started,/已提交启动工作流 wf-1（运行 run-wf-1）/);
  assert.deepEqual(f.starts[1].identity,{accountId:account.id,senderId:'owner',chatId:'c1'});
  assert.equal(f.starts[1].projectPath,'C:/project-a');
  assert.equal(await reply('s1','/启动 wf-1 C:/project-a'),started);
  assert.equal(f.starts.length,2);
  assert.equal(f.identities.every(entry=>entry.identity.accountId===account.id&&entry.identity.senderId==='owner'),true);
});

test('an account without a project scope gets no overview but keeps ordinary Dot chat',async t=>{
  const f=await fixture(t,{scope:[]}),account=addAccount(f.store,undefined);
  f.service.setRouteMode(account.id,'dot');await f.service.start(account.id);
  assert.equal(await f.service.control(account.id,{id:'p','chatId':'c1','senderId':'owner',text:'/项目'}),'当前账号没有授权的项目。');
  assert.match(await f.service.control(account.id,{id:'w',chatId:'c1',senderId:'owner',text:'/工作流'}),/未配置授权项目/);
  await f.connection.receive({id:'m',chatId:'c1',senderId:'owner',text:'普通聊天'});
  assert.equal(f.harness.length,1);assert.match(f.harness[0].text,/已授权项目（只读概览）：暂无/);
});

test('/新会话 releases the Dot binding and route settings remain a local-admin action',async t=>{
  const f=await fixture(t),account=addAccount(f.store,'C:/project-a');
  await f.service.start(account.id);
  const app=Fastify();registerChannelRoutes(app,f.service,'admin');t.after(()=>app.close());
  const url=`/api/channels/accounts/${account.id}/settings`,headers={authorization:'Bearer admin'};
  const saved=await app.inject({method:'PUT',url,headers,payload:{routeMode:'dot'}});
  assert.equal(saved.statusCode,200);assert.equal(saved.json().accounts.find(row=>row.id===account.id).routeMode,'dot');
  assert.notEqual((await app.inject({method:'PUT',url,headers,payload:{routeMode:'everything'}})).statusCode,200);
  assert.equal(f.service.routeMode(account.id),'dot');
  assert.equal((await app.inject({method:'PUT',url,payload:{routeMode:'dot'}})).statusCode,403);
  const receipt=await f.connection.receive({id:'n1',chatId:'c1',senderId:'owner',text:'hi'});
  assert.match(await f.service.control(account.id,{id:'n2',chatId:'c1',senderId:'owner',text:'/新会话'}),/新的 Dot 会话/);
  assert.equal(f.store.bindings().some(row=>row.threadId===receipt.threadId),false);
  const next=await f.connection.receive({id:'n3',chatId:'c1',senderId:'owner',text:'again'});
  assert.notEqual(next.threadId,receipt.threadId);
});

test('admin settings save and clear projectPaths with per-project validation, and configure a direct model',async t=>{
  const f=await fixture(t),account=addAccount(f.store,undefined);
  await f.service.start(account.id);
  const app=Fastify();registerChannelRoutes(app,f.service,'admin');t.after(()=>app.close());
  const url=`/api/channels/accounts/${account.id}/settings`,headers={authorization:'Bearer admin'};
  const saved=await app.inject({method:'PUT',url,headers,payload:{projectPaths:['C:/project-a','C:/project-b'],directModel:'model-x'}});
  assert.equal(saved.statusCode,200);
  const row=saved.json().accounts.find(item=>item.id===account.id);
  assert.deepEqual(row.projectPaths,['C:/project-a','C:/project-b']);
  assert.equal(row.directModel,'model-x');
  assert.deepEqual(f.directChecks,['model-x']);
  const rejected=await app.inject({method:'PUT',url,headers,payload:{projectPaths:['C:/project-a','C:/invalid']}});
  assert.notEqual(rejected.statusCode,200);
  assert.deepEqual(f.store.privateValue(account.id,'projectPaths'),['C:/project-a','C:/project-b']);
  const cleared=await app.inject({method:'PUT',url,headers,payload:{projectPaths:[]}});
  assert.deepEqual(cleared.json().accounts.find(item=>item.id===account.id).projectPaths,[]);
  const badModel=await app.inject({method:'PUT',url,headers,payload:{directModel:'missing-model'}});
  assert.notEqual(badModel.statusCode,200);
  assert.equal(f.service.directModel(account.id),'model-x');
});

test('a configured direct model reaches submission and route matching, while the default stays AGY',async t=>{
  const f=await fixture(t),account=addAccount(f.store,undefined);
  await f.service.start(account.id);
  await f.service.bind({accountId:account.id,chatId:'c1',senderId:'owner',threadId:'harness-thread'});
  await f.connection.receive({id:'default-1',chatId:'c1',senderId:'owner',text:'默认'});
  assert.equal('model' in f.harness[0],false);
  await f.service.setDirectModel(account.id,'model-x');
  await f.connection.receive({id:'direct-1',chatId:'c1',senderId:'owner',text:'直连'});
  assert.equal(f.harness[1].model,'model-x');
  assert.deepEqual(f.routeChecks.at(-1),{threadId:'harness-thread',model:'model-x'});
});

test('selecting Dot without a gateway port fails instead of silently rerouting',async t=>{
  const f=await fixture(t,{dot:false}),account=addAccount(f.store,'C:/project-a');
  assert.throws(()=>f.service.setRouteMode(account.id,'dot'),/Dot 统筹暂不可用/);
  assert.equal(f.service.routeMode(account.id),'harness');
});

test('the channel scope is the existing projectPath, an explicit list enables several and nothing means empty',async t=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-dot-scope-'));
  const store=new ChannelStore(path.join(folder,'channels.sqlite'));
  t.after(async()=>{store.close();await fs.rm(folder,{recursive:true,force:true});});
  const account=store.addAccount('qq','QQ');
  assert.deepEqual(channelProjectScope(store,account.id),[]);
  store.putPrivate(account.id,'projectPath','C:/project-a');
  assert.deepEqual(channelProjectScope(store,account.id),[path.resolve('C:/project-a').replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase()]);
  assert.equal(inProjectScope(channelProjectScope(store,account.id),'c:/PROJECT-A/'),true);
  assert.equal(inProjectScope(channelProjectScope(store,account.id),'C:/project-b'),false);
  store.putPrivate(account.id,'projectPaths',['C:/project-a','C:/project-b']);
  assert.equal(channelProjectScope(store,account.id).length,2);
  store.putPrivate(account.id,'projectPaths',[]);
  assert.equal(channelProjectScope(store,account.id).length,1);
  store.putPrivate(account.id,'projectPath','');
  assert.deepEqual(channelProjectScope(store,account.id),[]);
});

test('saved workflows are listed only inside scope with their title and ID, and a start needs a real run ID',()=>{
  const scope=[normalizeProjectPath('C:/project-a')];
  const rows=[
    {id:'wf-saved',title:'已保存流程',projectPath:'C:/project-a',definition:{steps:[{id:'s1'}]}},
    {id:'wf-other',title:'别的项目',projectPath:'C:/project-b',definition:{steps:[{id:'s1'}]}},
    {id:'wf-empty',title:'没有步骤',projectPath:'C:/project-a',definition:{steps:[]}},
  ];
  assert.deepEqual(startableWorkflowItems(rows,scope).map(item=>({id:item.id,title:item.title,state:item.state})),[{id:'wf-saved',title:'已保存流程',state:'可启动'}]);
  assert.equal(startedRunId({id:'run-1'}),'run-1');
  assert.throws(()=>startedRunId({}),/运行编号/);
  assert.throws(()=>startedRunId({id:''}),/运行编号/);
});
