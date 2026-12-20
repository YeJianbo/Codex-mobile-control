import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {rmSync} from 'node:fs';
import {apply} from './dsh-mobile-bridge.mjs';
import {DshBridgeClient} from './dsh-bridge-client.mjs';
import {DshDesktopBridge} from '../dist/services/dshDesktopBridge.js';
import {SessionManager} from '../dist/services/sessionManager.js';
import {AgentSessions} from '../dist/services/agentSessions.js';
import {conversationBlocks,groupToolActivity} from '../public/console-core.js';
import {projectDeepseekSessionRows,DeepSeekNativeSessions} from '../dist/services/deepseekNativeSessions.js';

test('native index refreshes only changed session directories and removes deleted sessions',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'dsh-index-'));
  const index=new DeepSeekNativeSessions(root),files=[];
  try{
    for(const id of ['a','b']){
      const directory=path.join(root,'workspace',id);mkdirSync(directory,{recursive:true});
      const file=path.join(directory,'session.v4.jsonl');files.push(file);
      writeFileSync(file,[{type:'session',version:4,id,cwd:root,createdAt:1000},
        {type:'user/message',seq:1,time:1001,data:{id:'user-'+id,content:'hello'}}].map(row=>JSON.stringify(row)).join('\n'));
    }
    assert.equal((await index.list()).length,2);
    const full=(await index.read('deepseek-a')).events;
    assert.equal(full[0].text,'hello');
    assert.equal((await index.read('deepseek-a')).events,full,'an unchanged open history reuses its bounded cache');
    const rows=[{type:'session',version:4,id:'large',cwd:root,createdAt:1000},
      {type:'user/message',seq:1,time:1001,data:{id:'u',content:'hello'.repeat(10000)}},
      {type:'turn/start',seq:2,time:1002,data:{turn:1}},
      ...Array.from({length:1000},(_,i)=>({type:'tool/result',seq:i+3,time:i+1003,data:{message:{toolCallId:'tool-'+i,content:'result'.repeat(100)}}})),
      {type:'assistant/message',seq:1003,time:2003,data:{turn:1,step:1,message:{id:'reply',content:'answer',source:{provider:'p',model:'m'}},usage:{inputTokens:10,cacheReadTokens:20,outputTokens:5,totalTokens:35}}},
      {type:'turn/end',seq:1004,time:2004,data:{reason:{kind:'completed'}}}];
    const complete=await projectDeepseekSessionRows(rows,'large','rev',2004),metadata=await projectDeepseekSessionRows(rows,'large','rev',2004,true);
    assert.deepEqual(metadata.thread,complete.thread);assert.deepEqual(metadata.tokens,complete.tokens);assert.equal(metadata.model,complete.model);
    assert.equal(metadata.events.length,2);assert.equal(metadata.events[0].text.length,100);assert.equal(metadata.events[1].type,'turn.completed');
    const scanned=[],scan=index.scanDirectoriesBatch.bind(index);index.scanDirectoriesBatch=directories=>{scanned.push(...directories);return scan(directories);};
    writeFileSync(files[0],[{type:'session',version:4,id:'a',cwd:root,createdAt:1000},
      {type:'user/message',seq:1,time:1001,data:{id:'user-a',content:'updated message'}}].map(row=>JSON.stringify(row)).join('\n'));
    index.invalidate(files[0]);
    assert.equal((await index.list()).find(session=>session.sessionId==='a').thread.title,'updated message');
    assert.equal((await index.read('deepseek-a')).events[0].text,'updated message','changed native files invalidate the open history');
    assert.deepEqual(scanned,[path.dirname(files[0])]);
    rmSync(files[1]);index.invalidate(files[1]);
    assert.deepEqual((await index.list()).map(session=>session.sessionId),['a']);
  }finally{rmSync(root,{recursive:true,force:true});}
});

// Ordinary sessions must not create an ACP writer when the desktop is offline.
const noLaunch=async(command,args)=>{if(command==='taskkill.exe')return {exitCode:0,stdout:'',stderr:''};throw Error('unexpected launch '+command);};
const makeSessions=()=>{
  const store={
    threads:[{id:'deepseek-running'}],
    readAgentMeta:id=>id==='deepseek-running'?{session:'native-s1'}:undefined,
    writeAgentMeta:()=>{},upsertThread:async()=>({}),
  };
  return {store,sessions:new AgentSessions(store,{publish:()=>{}},noLaunch,noLaunch,noLaunch,async agent=>({command:'C:/fake/'+agent+'.exe',args:[],source:'test'}))};
};

test('ordinary running and idle desktop sends without bridge never launch ACP',async t=>{
  const {store,sessions}=makeSessions();
  t.after(()=>sessions.close());
  sessions.ensureNativeDeepSeekThread=async id=>({sessionId:'native-s1',thread:{id,status:'running',projectPath:'F:/x',title:'t'},session:{thread:{id,status:'running'}}});
  const emptyHome=mkdtempSync(path.join(tmpdir(),'dsh-bridge-empty-'));
  const previous=process.env.CMC_DSH_BRIDGE_HOME;process.env.CMC_DSH_BRIDGE_HOME=emptyHome;
  try{
    await assert.rejects(
      sessions.handle({type:'turn.start',threadId:'deepseek-running',text:'hi',requestId:'r1'}),
      /DSH 桌面桥未连接/);
    sessions.ensureNativeDeepSeekThread=async id=>({sessionId:'native-s1',thread:{id,status:'idle',projectPath:'F:/x',title:'t'}});
    await assert.rejects(sessions.handle({type:'turn.start',threadId:'deepseek-running',text:'hi',requestId:'r2'}),/DSH 桌面桥未连接/);
    sessions.modelsForAgent=async()=>[];
    await assert.rejects(sessions.handle({type:'thread.start',model:'deepseek::default',projectPath:'F:/x',initialText:'hi',requestId:'r3'}),/DSH 桌面桥未连接/);
    await assert.rejects(sessions.steer('deepseek-running','nudge'),/不可引导/);
    await assert.rejects(sessions.handle({type:'turn.interrupt',threadId:'deepseek-no-session'}),/当前没有运行中的任务/);
  }finally{if(previous===undefined)delete process.env.CMC_DSH_BRIDGE_HOME;else process.env.CMC_DSH_BRIDGE_HOME=previous;}
});

test('bridged queue send relies on the native event stream for the user echo',async t=>{
  // The durable user/message row carries source.rpcId = requestId; the native
  // watcher/history surfaces it. A manual hub publish here would duplicate it.
  const events=[];
  const store={
    threads:[{id:'deepseek-running'}],
    readAgentMeta:()=>({session:'native-s1'}),
    writeAgentMeta:()=>{},upsertThread:async()=>({}),
  };
  const sessions=new AgentSessions(store,{publish:event=>events.push(event)},noLaunch,noLaunch,noLaunch,async agent=>({command:'C:/fake/'+agent+'.exe',args:[],source:'test'}));
  t.after(()=>sessions.close());
  sessions.ensureNativeDeepSeekThread=async id=>({sessionId:'native-s1',thread:{id,status:'running',projectPath:'F:/x',title:'t'},session:{thread:{id,status:'running'}}});
  sessions.deepseekBridgePrompt=async()=>true;
  await sessions.handle({type:'turn.start',threadId:'deepseek-running',text:'once',requestId:'r-1'});
  await sessions.handle({type:'turn.start',threadId:'deepseek-running',text:'once',requestId:'r-1'});
  assert.equal(events.filter(event=>event.type==='user.message').length,0);
});

const until=async(predicate)=>{
  const end=Date.now()+5000;
  while(!predicate()){if(Date.now()>end)throw Error('bridge condition timed out');await new Promise(resolve=>setTimeout(resolve,10));}
};

test('DSH steering never falls into Codex when desktop events mark the thread owned',async()=>{
  for(const owned of [false,true]){
    const calls=[],agents={owns:()=>owned,steer:async(...args)=>calls.push(args)};
    await SessionManager.prototype.steer.call({agents},'deepseek-session-native','引导',[],[],undefined,'guide-1','full');
    assert.deepEqual(calls,[['deepseek-session-native','引导',[],[],'guide-1','full']]);
  }
});

async function host(t,{live=false,baseline,records=[],followError,catalog={default:{provider:'ecnu',model:'plus',reasoningEffort:'medium'},groups:[{id:'ecnu',name:'ECNU',models:[{id:'plus',name:'Plus',reasoning:{efforts:[{id:'medium'},{id:'max'}],defaultEffort:'max'}},{id:'plain',name:'Plain'}]}],failures:[]}}={}){
  const home=mkdtempSync(path.join(tmpdir(),'cmc-dsh-wiring-'));
  const previous=process.env.CMC_DSH_BRIDGE_HOME;process.env.CMC_DSH_BRIDGE_HOME=home;
  const listeners=new Map(),cleanup=[],streams=new Set();let handler,seq=0;
  const prompts=[],permissions=new Map(),commandCalls=[],goalStates=new Map();
  const goals={get:agent=>goalStates.get(agent.session.id),
    create(agent,request){goalStates.set(agent.session.id,{id:'goal-native',revision:1,objective:request.objective,phase:'active'});},
    edit(agent,ref,request){assert.equal(ref.id,'goal-native');goalStates.set(agent.session.id,{...goals.get(agent),...request});},
    pause(agent){goalStates.set(agent.session.id,{...goals.get(agent),phase:'paused'});},
    resume(agent){goalStates.set(agent.session.id,{...goals.get(agent),phase:'active'});},
    clear(agent){goalStates.delete(agent.session.id);}};
  const commands={list:()=>[{name:'compact'},{name:'goal'}],async execute(agent,line,attachments,signal){
    assert.deepEqual(attachments,[]);assert(!signal.aborted);commandCalls.push(line);
    return {commandId:'native-command',result:{kind:'success'}};
  }};
  const controller={
    modelCatalog:async()=>catalog,
    list:async()=>({items:[]}),
    create:async input=>({sessionId:input.sessionId}),
    resolveAgent:async sessionId=>sessionId==='subagent'?{error:Object.assign(Error('session is owned by subagent routing'),{code:'session/agent-busy'})}:{agent:{session:{id:sessionId}}},
    selectModel:async selection=>({selected:selection}),
    async *follow(_request,signal){
      if(followError)throw Error(followError);
      const stream={queue:[],wake:()=>{}};streams.add(stream);
      const abort=()=>stream.wake();signal.addEventListener('abort',abort);
      try{
        yield {type:'snapshot',header:{id:'s1',cwd:'F:/fixture'},cursor:seq,records,projections:{values:{}},assistantStream:baseline};
        while(!signal.aborted){if(!stream.queue.length)await new Promise(resolve=>stream.wake=resolve);while(stream.queue.length)yield stream.queue.shift();}
      }finally{signal.removeEventListener('abort',abort);streams.delete(stream);}
    },
    prompt:async input=>{prompts.push(input);return {accepted:true};},
    cancel:()=>({cancelled:true}),
  };
  const server=createServer((req,res)=>handler(req,res));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const ctx={
    webServer:{port:server.address().port,register(route){handler=route.handler;return()=>{};}},
    agents:{get:()=>live?{session:{id:'s1'}}:undefined},
    on(event,fn){listeners.set(event,fn);},
    effect(fn){const dispose=fn();if(typeof dispose==='function')cleanup.push(dispose);},
    inject(_services,fn){fn({sessionController:controller,agents:ctx.agents,effect:ctx.effect,commands,goals,permissionPresets:{set(session,preset){permissions.set(session.id,preset);},current:session=>permissions.get(session.id)}});},
  };
  apply(ctx);
  const client=await DshBridgeClient.connect(home);
  if(previous===undefined)delete process.env.CMC_DSH_BRIDGE_HOME;else process.env.CMC_DSH_BRIDGE_HOME=previous;
  t.after(async()=>{
    await client.close();for(const dispose of cleanup.reverse())dispose();
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(home,{recursive:true,force:true});
  });
  return {client,listeners,prompts,permissions,commandCalls,send(frame){if(frame.type==='event')seq=frame.event.seq;for(const stream of streams){stream.queue.push(frame);stream.wake();}}};
}

test('DSH goal and compact execute native commands instead of admitting model messages',async t=>{
 const f=await host(t,{live:true});
 assert((await f.client.state()).capabilities.includes('goal'));
 let result=await f.client.control('s1',{kind:'goal',objective:'完成全部任务'});
 assert.equal(result.goal.objective,'完成全部任务');assert.equal(result.goal.phase,'active');
 result=await f.client.control('s1',{kind:'goal',status:'paused'});assert.equal(result.goal.phase,'paused');
 result=await f.client.control('s1',{kind:'goal',objective:'完成剩余任务'});assert.equal(result.goal.objective,'完成剩余任务');
 await f.client.control('s1',{kind:'goal',status:'active'});
 await f.client.control('s1',{kind:'compact'});
 result=await f.client.control('s1',{kind:'goal',status:'complete'});assert.equal(result.goal,null);
 result=await f.client.control('s1',{kind:'goal',objective:'pause'});assert.equal(result.goal.objective,'pause');
 assert.deepEqual(f.commandCalls,['/compact']);
 assert.equal(f.prompts.length,0);
 const rows=[{type:'session',version:4,id:'goal-test',cwd:'F:/fixture',createdAt:1000},
  {type:'goal/change',seq:1,time:1001,data:{kind:'goal/change',operation:'create',goal:{id:'g1',objective:'保留原生目标',phase:'paused'},createdAt:1001,updatedAt:1001}}];
 assert.equal((await projectDeepseekSessionRows(rows,'fixture','',1001,true)).thread.goal.status,'paused');
 rows.push({type:'goal/change',seq:2,time:1002,data:{operation:'clear'}});
 assert.equal((await projectDeepseekSessionRows(rows,'fixture','',1002,true)).thread.goal,undefined);
});

test('desktop bridge carries live text and both-end approvals through AgentSessions',async t=>{
  const fixture=await host(t,{live:true}),events=[],meta={session:'s1'};
  const store={threads:[{id:'deepseek-local',projectPath:'F:/fixture'}],approvals:[],readAgentMeta:()=>meta,
    addApproval:async approval=>store.approvals.push({...approval,status:'pending'}),
    resolveApproval:async(id,decision)=>{store.approvals.find(row=>row.id===id).status=decision;},
    expireApproval:async id=>{store.approvals.find(row=>row.id===id).status='expired';},
  };
  const sessions=new AgentSessions(store,{publish:event=>events.push(event)},noLaunch,noLaunch,noLaunch);
  const bridge=sessions.dshBridge;
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>sessions.close());
  await bridge.connect('s1');await until(()=>events.some(event=>event.type==='thread.history.changed'));
  fixture.send({type:'event',event:{seq:1,time:1,type:'turn/start',data:{turn:1}}});
  fixture.send({type:'assistant-stream',frame:{type:'start',revision:1,turn:1,step:1,attemptId:'a1'}});
  fixture.send({type:'assistant-stream',frame:{type:'chunk',revision:2,index:0,attemptId:'a1',chunk:{type:'text-delta',text:'正在输出'}}});
  fixture.send({type:'event',event:{seq:2,time:2,type:'assistant/message',data:{turn:1,step:1,message:{id:'random-native-id',content:[{type:'text',text:'正在输出完成'}]}}}});
  await until(()=>events.filter(event=>event.type==='message.delta'&&event.text).length===2);
  const textEvents=events.filter(event=>event.type==='message.delta'&&event.text);
  assert.equal(textEvents[0].itemId,textEvents[1].itemId,'final replaces the same streamed item');
  assert.equal(textEvents[1].textComplete,true);
  const never=()=>new Promise(()=>{});
  const req={agent:{session:{id:'s1'}},toolName:'pwsh',reason:'run a command'};
  const approval=fixture.listeners.get('approval/request')(req,never);
  await until(()=>store.approvals.length===1);
  await sessions.resolveApproval(store.approvals[0].id,'accept');
  assert.equal(await approval,'allowed-once');
  await until(()=>sessions.pendingApprovals('deepseek-local')===0);
  assert(events.some(event=>event.type==='approval.resolved'));
  let desktopAnswer;
  const desktopApproval=fixture.listeners.get('approval/request')(req,()=>new Promise(resolve=>desktopAnswer=resolve));
  await until(()=>store.approvals.length===2);desktopAnswer('rejected');await desktopApproval;
  await until(()=>store.approvals[1].status==='expired');
  const question=fixture.listeners.get('user-questions/request')({agent:req.agent,questions:[{id:'choice',question:'选择？',options:[{label:'是'},{label:'否'}]}]},never);
  await until(()=>store.approvals.length===3);
  await SessionManager.prototype.answerQuestions.call({agents:sessions},store.approvals[2].id,{choice:{answers:['是']}});
  assert.deepEqual(await question,{answers:[{id:'choice',selected:['是']}]});
  // A pending request survives gateway transport loss and is replayed on ready.
  const outstanding=fixture.listeners.get('approval/request')(req,never);
  await until(()=>store.approvals.length===4);
  const link=[...bridge.links.values()][0];await bridge.drop(10,link);
  await bridge.connect('s1');await until(()=>sessions.pendingApprovals('deepseek-local')===1);
  const pending=store.approvals.at(-1);await sessions.resolveApproval(pending.id,'decline');
  assert.equal(await outstanding,'rejected');
});

test('ordinary DSH catalog uses desktop models and their actual per-model reasoning without ACP',async t=>{
  const fixture=await host(t),sessions=new AgentSessions({threads:[]},{publish(){}},noLaunch,noLaunch,noLaunch,async()=>({command:'C:/fake/dsh.exe',source:'test'}));
  sessions.dshBridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>sessions.close());
  const result=await sessions.readAgentModels('deepseek',true);
  assert.equal(result.succeeded,true);
  assert.equal(fixture.prompts.length,0);
  assert.deepEqual(result.models.map(model=>model.model),['deepseek::default','deepseek::["ecnu","plus"]','deepseek::["ecnu","plain"]']);
  assert.equal(result.models[0].defaultReasoningEffort,'medium');
  assert.deepEqual(result.models[1].supportedReasoningEfforts,[{reasoningEffort:'medium'},{reasoningEffort:'max'}]);
  assert.equal(result.models[1].defaultReasoningEffort,'max');
  assert.deepEqual(result.models[2].supportedReasoningEfforts,[]);
});

test('session routing finds the live desktop writer before a newer cold host',async t=>{
  const newer=await host(t),desktop=await host(t,{live:true});
  const store={threads:[],readAgentMeta:()=>undefined},bridge=new DshDesktopBridge(store,{publish:()=>{}});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[
    {...newer.client.endpoint,pid:20},{...desktop.client.endpoint,pid:10},
  ]});
  t.after(()=>bridge.close());
  const client=await bridge.connect('s1');await client.prompt('s1','正确宿主',{requestId:'r1'});
  assert.equal(newer.prompts.length,0);assert.equal(desktop.prompts.length,1);
});

test('reconnect baseline remains live; repeated and stale frames cannot replace a prior turn',async t=>{
  const fixture=await host(t,{live:true,baseline:{revision:3,activeAttempt:{attemptId:'a2',turn:2,step:1,nextIndex:2,stream:[{type:'text-chunks',texts:['第二轮','前半']}]}}});
  const events=[{type:'user.message',threadId:'deepseek-s1',requestId:'r1',text:'第一问'},
    {type:'message.delta',threadId:'deepseek-s1',turnId:'deepseek-turn:s1:1',itemId:'deepseek-assistant:s1:1:1',text:'第一轮完整',textComplete:true},
    {type:'user.message',threadId:'deepseek-s1',requestId:'r2',text:'第二问'},
    {type:'message.delta',threadId:'deepseek-s1',turnId:'deepseek-turn:s1:2',itemId:'deepseek-assistant:s1:2:1',text:'旧片段'}];
  const bridge=new DshDesktopBridge({threads:[],readAgentMeta:()=>undefined},{publish:event=>events.push(event)});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>bridge.close());await bridge.connect('s1');
  const snapshot=events.find(event=>event.textSnapshot);
  assert.equal(snapshot.textComplete,undefined);
  const chunk={type:'chunk',revision:4,index:2,attemptId:'a2',chunk:{type:'text-delta',text:'后半'}};
  fixture.send({type:'assistant-stream',frame:chunk});fixture.send({type:'assistant-stream',frame:chunk});
  fixture.send({type:'assistant-stream',frame:{...chunk,revision:5,index:3,attemptId:'stale',chunk:{type:'text-delta',text:'错误内容'}}});
  await until(()=>events.some(event=>event.text==='后半'));
  let messages=conversationBlocks(events,'deepseek-s1').filter(event=>event.type==='message.delta');
  assert.deepEqual(messages.map(event=>event.text),['第一轮完整','第二轮前半后半']);
  fixture.send({type:'event',event:{seq:1,time:Date.now(),type:'assistant/message',data:{turn:2,step:1,message:{content:[{type:'text',text:'第二轮最终完整'}]}}}});
  await until(()=>events.some(event=>event.textComplete&&event.text==='第二轮最终完整'));
  messages=conversationBlocks(events,'deepseek-s1').filter(event=>event.type==='message.delta');
  assert.deepEqual(messages.map(event=>event.text),['第一轮完整','第二轮最终完整']);
  assert.deepEqual(conversationBlocks(events,'deepseek-s1').filter(event=>event.type==='user.message').map(event=>event.text),['第一问','第二问']);
});

test('new ordinary DSH conversation is created in the desktop host and accepts native images',async t=>{
  const fixture=await host(t),events=[],metadata=new Map(),store={threads:[],readAgentMeta:id=>metadata.get(id),writeAgentMeta:(id,value)=>metadata.set(id,value),
    appendEvent:async()=>{},upsertThread:async thread=>{store.threads.push(thread);return thread;}};
  const sessions=new AgentSessions(store,{publish:event=>events.push(event)},noLaunch,noLaunch,noLaunch);
  sessions.modelsForAgent=async()=>[];
  sessions.dshBridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>sessions.close());
  await sessions.handle({type:'thread.start',projectPath:'F:/fixture',model:'deepseek::default',permission:'full',initialText:'新建对话',requestId:'new-1'});
  const started=events.find(event=>event.type==='thread.started');
  assert.match(started.threadId,/^deepseek-session-/);
  assert.equal(metadata.get(started.threadId).session,fixture.prompts[0].sessionId);
  assert.equal(fixture.prompts[0].requestId,'new-1');
  assert.equal(fixture.permissions.get(fixture.prompts[0].sessionId),'danger-full-access');
  const image={type:'image',mediaType:'image/png',data:'aGVsbG8='};
  await fixture.client.prompt(fixture.prompts[0].sessionId,'',{requestId:'image-1',content:[image]});
  assert.deepEqual(fixture.prompts.at(-1).content,[image]);
});

test('accepted DSH guides are visible during compaction and merge with the later native message',async t=>{
  const fixture=await host(t,{live:true,records:[{event:{seq:1,time:1,type:'compaction/start',data:{compactionId:'c1',turn:1}}}]}),events=[],saved=[];
  const bridge=new DshDesktopBridge({threads:[],readAgentMeta:()=>undefined,recentEventsForThread:()=>saved,appendEvent:async e=>saved.push(e)},{publish:e=>events.push(e)});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>bridge.close());const client=await bridge.connect('s1');
  assert.equal(events.find(e=>e.type==='context.compaction').status,'running');
  await bridge.prompt(client,'s1','修改计划',{mode:'steer',requestId:'guide-during-compact'});
  assert.equal(saved.at(-1).requestId,'guide-during-compact');
  assert.equal(events.find(e=>e.type==='user.message').text,'修改计划');
  fixture.send({type:'event',event:{seq:2,time:2,type:'compaction/end',data:{compactionId:'c1',turn:1}}});
  fixture.send({type:'event',event:{seq:3,time:3,type:'user/message',data:{id:'native-guide',source:{kind:'user',rpcId:'guide-during-compact'},content:'修改计划'}}});
  await until(()=>events.filter(e=>e.type==='user.message').length===2);
  assert.equal(conversationBlocks(events,'deepseek-s1').filter(e=>e.type==='user.message').length,1);
  assert.equal(events.filter(e=>e.type==='context.compaction').at(-1).status,'ok');
});

test('native DSH permission changes are confirmed and invalid modes never fall through',async t=>{
 const fixture=await host(t,{live:true});
 assert.equal((await fixture.client.setPermission('s1','full')).preset,'danger-full-access');
 assert.equal(fixture.permissions.get('s1'),'danger-full-access');
 await fixture.client.setPermission('s1','ask');
 assert.equal(fixture.permissions.get('s1'),'workspace-write');
 await assert.rejects(fixture.client.setPermission('s1','custom'),/invalid permission/);
 await assert.rejects(fixture.client.setPermission('subagent','full'),/owned by subagent routing/);
 assert.equal(fixture.permissions.get('s1'),'workspace-write');
});

test('upload receipts enrich live echoes, survive image-only history and are not saved on rejection',async t=>{
  const fixture=await host(t,{live:true}),events=[],saved=[],store={threads:[],readAgentMeta:()=>undefined,
    recentEventsForThread:()=>saved,appendEvent:async event=>saved.push(event)};
  const bridge=new DshDesktopBridge(store,{publish:event=>events.push(event)});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>bridge.close());const client=await bridge.connect('s1');
  const receipt={text:'',images:[{id:'uploaded-image.png',name:'截图.png'}]};
  await bridge.prompt(client,'s1','',{requestId:'upload-1',content:[{type:'image',mediaType:'image/png',data:'aGVsbG8='}]},receipt);
  fixture.send({type:'event',event:{seq:1,time:Date.now(),type:'turn/start',data:{turn:1}}});
  fixture.send({type:'event',event:{seq:2,time:Date.now(),type:'user/message',data:{id:'native-img',source:{kind:'user',rpcId:'upload-1'},content:[{type:'image',attachment:{attachmentId:'native-image'}}]}}});
  await until(()=>events.some(event=>event.type==='user.message'));
  assert.deepEqual(events.find(event=>event.type==='user.message').images,receipt.images);
  assert.equal(saved.length,1);
  await assert.rejects(bridge.prompt({prompt:async()=>{throw Error('model rejects image');}},'s1','',{requestId:'denied'},receipt),/rejects image/);
  assert.equal(saved.length,1);
});

test('running DSH accepts image and file uploads for both queued sends and steering',async t=>{
  const fixture=await host(t,{live:true}),home=mkdtempSync(path.join(tmpdir(),'dsh-upload-wiring-'));
  const previous=process.env.CODEX_MOBILE_CONTROL_HOME;process.env.CODEX_MOBILE_CONTROL_HOME=home;
  t.after(()=>{if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;rmSync(home,{recursive:true,force:true});});
  const image={id:'11111111-1111-4111-8111-111111111111.png',name:'截图.png'},file={id:'22222222-2222-4222-8222-222222222222',name:'中文.txt',mime:'text/plain',size:6};
  const folder=path.join(home,'uploads/files',file.id);mkdirSync(folder,{recursive:true});
  writeFileSync(path.join(home,'uploads',image.id),Buffer.from('aGVsbG8=','base64'));
  writeFileSync(path.join(folder,'meta.json'),JSON.stringify(file));writeFileSync(path.join(folder,'content'),'附件');
  const saved=[],store={threads:[{id:'deepseek-s1',projectPath:'F:/fixture'}],readAgentMeta:()=>({session:'s1'}),writeAgentMeta:()=>{},
    recentEventsForThread:()=>saved,appendEvent:async event=>saved.push(event)};
  const sessions=new AgentSessions(store,{publish:()=>{}},noLaunch,noLaunch,noLaunch);
  sessions.ensureNativeDeepSeekThread=async()=>({sessionId:'s1',thread:{id:'deepseek-s1',status:'running',projectPath:'F:/fixture'}});
  sessions.modelsForAgent=async()=>[];sessions.imageCapabilities.set('deepseek',false);
  sessions.dshBridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>sessions.close());
  await sessions.handle({type:'turn.start',threadId:'deepseek-s1',requestId:'queued-upload',text:'',images:[image],files:[file]});
  await sessions.steer('deepseek-s1','请看附件',[image],[file]);
  assert.equal(sessions.backendSnapshot().find(backend=>backend.agent==='deepseek').supportsImages,true);
  assert.deepEqual(fixture.prompts.map(p=>p.mode),['queue','steer']);
  for(const prompt of fixture.prompts){assert(prompt.content[0].text.includes(path.join(folder,'content')));assert.equal(prompt.content[1].mediaType,'image/png');}
  assert.equal(saved.length,2);assert.deepEqual(saved[0].files,[file]);assert.deepEqual(saved[1].images,[image]);
});

test('native user receipts retain request IDs through history reload',async()=>{
  const parsed=await projectDeepseekSessionRows([{type:'session',version:4,id:'s',cwd:'F:/fixture'},
    {type:'turn/start',seq:1,data:{turn:1}},
    {type:'user/message',seq:2,data:{id:'m1',content:'原来的消息',source:{kind:'user',rpcId:'request-1'}}}], 'fixture','',Date.now());
  assert.equal(parsed.events.find(event=>event.type==='user.message').requestId,'request-1');
});

test('native DSH image blocks project to history-image attachments only when the object exists',async()=>{
  const home=mkdtempSync(path.join(tmpdir(),'cmc-dsh-proj-')),previous=process.env.DSH_HOME;
  process.env.DSH_HOME=home;
  try{
    const hex='cd'.repeat(32),missing='ef'.repeat(32);
    const object=path.join(home,'attachments','v1','objects',hex.slice(0,2),hex);
    mkdirSync(path.dirname(object),{recursive:true});writeFileSync(object,Buffer.from('png'));
    const rows=[{type:'session',version:4,id:'s1',cwd:'F:/fixture',createdAt:1000},
      {type:'turn/start',seq:1,time:1001,data:{turn:1}},
      {type:'user/message',seq:2,time:1002,data:{id:'u1',content:[
        {type:'image',attachment:{attachmentId:'sha256:'+hex,mediaType:'image/png',bytes:3,name:'截图.png'}},
        {type:'image',attachment:{attachmentId:'sha256:'+missing,mediaType:'image/png',bytes:3}},
        {type:'image',attachment:{attachmentId:'native-image'}},
        {type:'text',text:'看图'},
      ]}}];
    const event=(await projectDeepseekSessionRows(rows,'fixture','',1002)).events.find(row=>row.type==='user.message');
    assert.equal(event.attachments.length,1,'missing objects and opaque ids do not project broken images');
    assert.equal(event.attachments[0].name,'截图.png');
    assert.equal(event.attachments[0].path,object+'.png');
    assert.equal(event.attachments[0].url,'/api/threads/deepseek-s1/history-image?eventId='+encodeURIComponent(event.eventId)+'&index=0');
  }finally{if(previous===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=previous;rmSync(home,{recursive:true,force:true});}
});

test('upload receipts replace native DSH attachments on live echoes',async t=>{
  const home=mkdtempSync(path.join(tmpdir(),'cmc-dsh-live-att-')),previous=process.env.DSH_HOME;
  process.env.DSH_HOME=home;
  t.after(()=>{if(previous===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=previous;rmSync(home,{recursive:true,force:true});});
  const hex='ab'.repeat(32),object=path.join(home,'attachments','v1','objects',hex.slice(0,2),hex);
  mkdirSync(path.dirname(object),{recursive:true});writeFileSync(object,Buffer.from('png'));
  const fixture=await host(t,{live:true}),events=[],saved=[],store={threads:[],readAgentMeta:()=>undefined,
    recentEventsForThread:()=>saved,appendEvent:async event=>saved.push(event)};
  const bridge=new DshDesktopBridge(store,{publish:event=>events.push(event)});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>bridge.close());const client=await bridge.connect('s1');
  const receipt={text:'看图',images:[{id:'11111111-1111-4111-8111-111111111111.png',name:'截图.png'}]};
  await bridge.prompt(client,'s1','看图',{requestId:'upload-2',content:[{type:'image',mediaType:'image/png',data:'aGVsbG8='}]},receipt);
  fixture.send({type:'event',event:{seq:1,time:Date.now(),type:'turn/start',data:{turn:1}}});
  fixture.send({type:'event',event:{seq:2,time:Date.now(),type:'user/message',data:{id:'native-img-2',source:{kind:'user',rpcId:'upload-2'},content:[{type:'text',text:'看图'},{type:'image',attachment:{attachmentId:'sha256:'+hex,mediaType:'image/png'}}]}}});
  await until(()=>events.filter(event=>event.type==='user.message').length===2);
  const echo=events.find(event=>event.type==='user.message'&&event.eventId?.startsWith('deepseek-history:'));
  assert.deepEqual(echo.images,receipt.images);
  assert.equal(echo.attachments,undefined,'the receipt upload replaces the native copy instead of duplicating it');
  assert.equal(saved.length,1);
});

test('a turn completed while offline restores its final text and terminal marker',async t=>{
  const fixture=await host(t,{live:true,records:[
    {event:{seq:1,time:1,type:'turn/start',data:{turn:7}}},
    {event:{seq:2,time:2,type:'assistant/message',data:{turn:7,step:1,message:{content:'断线时已经完成'}}}},
    {event:{seq:3,time:3,type:'turn/end',data:{turn:7,reason:{kind:'completed'}}}},
  ]});
  const events=[],bridge=new DshDesktopBridge({threads:[],readAgentMeta:()=>undefined},{publish:event=>events.push(event)});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>bridge.close());await bridge.connect('s1');
  assert.equal(events.find(event=>event.type==='message.delta').text,'断线时已经完成');
  assert.equal(events.find(event=>event.type==='turn.completed').turnId,'deepseek-turn:s1:7');
  assert(events.filter(event=>event.type==='turn.completed').every(event=>event.replayed));
});

test('a failed native subscription rejects before a prompt is admitted',async t=>{
  const fixture=await host(t,{live:true,followError:'broken native history'}),bridge=new DshDesktopBridge({threads:[],readAgentMeta:()=>undefined},{publish:()=>{}});
  bridge.load=async()=>({DshBridgeClient,discoverEndpoints:async()=>[{...fixture.client.endpoint,pid:10}]});
  t.after(()=>bridge.close());await assert.rejects(bridge.connect('s1'),/broken native history/);
  assert.equal(fixture.prompts.length,0);
});

// DSH writes delegated runs as ordinary sessions; the phone must see them as
// children of the session that spawned them instead of losing them entirely.
test('a native DSH subagent session keeps its parent and descriptor',async()=>{
  const rows=[
    {type:'session',version:4,id:'child-1',cwd:'F:/x',createdAt:1000,parentSession:'session-parent',origin:'subagent',delegationDepth:1,agentPreset:'standard'},
    {type:'subagent/descriptor',seq:1,time:1001,data:{version:3,mode:'continuable',provider:'spawn',label:'审查移动端路由',agentProvider:'ecnu',agentModel:'ecnu-plus',agentReasoningEffort:'max'}},
    {type:'user/message',seq:2,time:1002,data:{id:'u1',content:'审查移动端路由守卫'}},
    {type:'turn/start',seq:3,time:1003,data:{turn:1}},
    {type:'assistant/message',seq:4,time:1004,data:{turn:1,step:1,message:{id:'a1',content:'路由守卫已审查'}}},
    {type:'turn/end',seq:5,time:1005,data:{reason:{kind:'completed'}}},
  ];
  const session=await projectDeepseekSessionRows(rows,'child','rev',1005);
  assert.equal(session.thread.id,'deepseek-child-1');
  assert.equal(session.thread.subagent.parentThreadId,'deepseek-session-parent');
  assert.equal(session.thread.subagent.role,'deepseek-subagent');
  // The descriptor label is the task the parent asked for; the session title
  // only repeats the first user prompt.
  assert.equal(session.thread.title,'审查移动端路由');
  assert.equal(session.thread.subagent.task,'审查移动端路由');
  assert.equal(session.model,'deepseek::["ecnu","ecnu-plus"]');
  assert.equal(session.effort,'max');
  // Metadata scans must agree with the full read, or the sidebar would list a
  // child with a different title than the one opening it shows.
  const metadata=await projectDeepseekSessionRows(rows,'child','rev',1005,true);
  assert.deepEqual(metadata.thread,session.thread);
});

// Aliased parents keep one identity across the sidebar and the close API.
test('an aliased DSH parent id is resolved for the child',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'dsh-child-'));
  try{
    const directory=path.join(root,'--workspace--','child-2');mkdirSync(directory,{recursive:true});
    writeFileSync(path.join(directory,'session.v4.jsonl'),[
      {type:'session',version:4,id:'child-2',cwd:'F:/x',createdAt:1000,parentSession:'parent-2',origin:'subagent',delegationDepth:1},
      {type:'subagent/descriptor',seq:1,time:1001,data:{label:'检查子路由',provider:'spawn'}},
      {type:'user/message',seq:2,time:1002,data:{id:'u1',content:'检查子路由'}},
    ].map(row=>JSON.stringify(row)).join('\n'));
    const index=new DeepSeekNativeSessions(root);
    index.setAliases(()=>new Map([['parent-2','deepseek-renamed-parent'],['child-2','deepseek-renamed-child']]));
    const rows=await index.list();
    assert.equal(rows.length,1);
    assert.equal(rows[0].thread.id,'deepseek-renamed-child');
    assert.equal(rows[0].thread.subagent.parentThreadId,'deepseek-renamed-parent','the alias must follow the parent thread id');
    index.setAliases(()=>new Map());
    const plain=(await index.list())[0];
    assert.equal(plain.thread.subagent.parentThreadId,'deepseek-parent-2','without an alias the native id is used');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('a failed DSH turn keeps its readable reason through projection and chat folding',async()=>{
  // Native logs carry the cause at reason.error.message (reason.message is an
  // empty string). The chat must show it: before this fix the folded timeline
  // dropped the failed turn.completed entirely and the user saw only 结束于.
  const reason='upstream_empty_response: Upstream stream ended before a complete response was received.';
  const rows=[{type:'session',version:4,id:'failed',cwd:'F:/fixture',createdAt:1000},
    {type:'user/message',seq:1,time:1001,data:{id:'u1',content:'继续'}},
    {type:'turn/start',seq:2,time:1002,data:{turn:1}},
    {type:'tool/call',seq:3,time:1003,data:{callId:'c1',name:'execute_command',arguments:'ls'}},
    {type:'tool/result',seq:4,time:1004,data:{message:{toolCallId:'c1',content:'ok',isError:false}}},
    {type:'turn/end',seq:5,time:2005,data:{turn:1,reason:{kind:'error',error:{message:reason,code:'TRANSPORT'},message:''}}}];
  const session=await projectDeepseekSessionRows(rows,'failed','rev',2005);
  const end=session.events.findLast(event=>event.type==='turn.completed');
  assert.equal(end.status,'error');
  assert.equal(end.text,reason);
  const timeline=groupToolActivity(conversationBlocks(
    session.events.map(event=>({...event,threadId:'deepseek-failed'})),'deepseek-failed',{showWarnings:true}),{running:false});
  const failures=timeline.filter(block=>block.type==='turn.completed');
  assert.equal(failures.length,1,'the failed turn must survive the fold instead of disappearing');
  assert.equal(failures[0].text,reason);
});
