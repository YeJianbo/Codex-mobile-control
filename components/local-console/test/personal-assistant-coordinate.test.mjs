import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PersonalAssistant} from '../src/personal-assistant.mjs';

async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-assistant-'));
  const calls=[],consoleCalls=[],submitted=[];
  const state={snapshot:1,failSubmits:0,accepted:false,huddleMode:'ok',failActivity:false,blockedRuns:false,failOrchestration:false};
  const snapshots={
    1:{projects:[{path:'C:/project-a',name:'A'},{path:'C:/project-b',name:'B'}],workflow:{projectPath:'C:/project-a',workflowId:'wf-live',runId:'run-live-1',state:'running',activeCount:2},agents:[{name:'实现员',state:'running',result:'不转发的原文'},{name:'已结束',state:'completed'}],huddle:{revision:3,counts:{running:2,pendingInteractions:1},groups:[{groupId:'g1',kind:'workflow',title:'项目A协作组',status:'running',memberAgentIds:['a1','a2'],steps:{done:1,total:3,running:1,waiting:0,failed:0},members:[{agentId:'a1',harness:'Codex',model:'gpt-x',status:'running',projectName:'A',currentTask:'协作台当前任务原文SECRET',workspace:'C:/secret-workspace',sessionId:'session-secret'}]}],soloAgents:[{agentId:'a2',harness:'Pi',model:'pi-y',status:'waiting_approval',projectName:'B',currentTask:'独行当前任务SECRET'}],pendingInteractions:[{requestId:'req-1',kind:'approval',agentId:'a2',summary:'审批详情SECRET不应转发'}]}},
    2:{projects:[{path:'C:/project-c',name:'C'}],workflow:{projectPath:'C:/project-c',workflowId:'wf-rebuilt',state:'running',activeCount:1},agents:[{name:'重建员',state:'running'}],huddle:{revision:1,counts:{running:0,pendingInteractions:0},groups:[],soloAgents:[],pendingInteractions:[]}},
    3:{projects:[{path:'C:/project-d',name:'D'}],workflow:{projectPath:'C:/project-d',workflowId:'wf-third',state:'running',activeCount:1},agents:[{name:'第三版任务员',state:'running'}],huddle:{revision:1,counts:{running:0,pendingInteractions:0},groups:[],soloAgents:[],pendingInteractions:[]}},
  };
  const transport=async(route,body)=>{
    calls.push({route,body});
    if(route==='/api/assistant-models')return {models:[]};
    if(route==='/api/projects')return {projects:snapshots[state.snapshot].projects};
    if(route==='/api/subagents/overview?limit=12')return {tasks:snapshots[state.snapshot].agents};
    if(route==='/api/console-management/huddle/state'){
      if(state.huddleMode==='fail')throw Error('模拟协作台服务不可用');
      return snapshots[state.snapshot].huddle;
    }
    throw Error('unexpected transport '+route);
  };
  const consoleRequest=async(route,body,method)=>{
    consoleCalls.push({route,body,method});
    if(route==='/api/workflow-studio/project-activity'){
      if(state.failActivity)throw Error('模拟工作流活动服务不可用');
      return {projects:[snapshots[state.snapshot].workflow]};
    }
    if(route==='/api/workflow-studio/orchestration?limit=8'){
      if(state.failOrchestration)throw Error('模拟编排快照服务不可用');
      return {runs:state.blockedRuns?[{
        runId:'run-blocked-1',workflowId:'wf-live',title:'项目A迁移',status:'failed',active:false,
        progress:{done:1,total:3},
        blocker:{nodeId:'n2',ordinal:2,title:'实现接口',kind:'failed',status:'failed'},
        next:{nodeId:'n2',ordinal:2,title:'实现接口',status:'failed'},
        continuation:{action:'retry',runId:'run-blocked-1',nodeId:'n2',keepsRequestId:false,reason:'从「实现接口」继续'},
        instruction:'步骤指令原文SECRET',output:'步骤结果原文SECRET',completedNodeIds:['n1'],
        groups:[{nodes:['n1'],parallel:false,dependsOn:[]},{nodes:['n2','n3'],parallel:true,dependsOn:['n1']}],
        handoffs:[{from:'n1',to:'n2'}],
      }]:[]};
    }
    throw Error('unexpected console route '+route);
  };
  const engine={
    id:'internal-engine',
    catalog:()=>({models:[{model:'engine-model',displayName:'Engine',available:true,harness:'个人助理 Agent'}]}),
    submit:async command=>{submitted.push(command);if(state.failSubmits>0){state.failSubmits--;throw Error('模拟未获回执');}state.accepted=true;return {request:{state:'accepted',threadId:'engine-thread-1'}};},
    receipt:async()=>{if(!state.accepted){const error=Error('模拟回执缺失');error.status=404;throw error;}return {request:{state:'accepted',threadId:'engine-thread-1'}};},
    history:async()=>({status:'idle',events:[{type:'user.message',text:submitted.at(-1)?.text||''}]}),
    approvals:async()=>({approvals:[]}),
  };
  const gateway={config:()=>({token:'t',https:{certPath:''}}),origin:()=> 'http://127.0.0.1:1'};
  const createAssistant=()=>new PersonalAssistant({directory,gateway,transport,adapters:[engine],consoleRequest});
  const assistant=createAssistant();
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  return {assistant,createAssistant,directory,calls,consoleCalls,submitted,state};
}

test('coordinate entry runs without a project in an isolated persistent workspace',async t=>{
  const f=await fixture(t);
  const result=await f.assistant.coordinate({requestId:'coord-1234',text:'看看现在在跑什么'});
  assert.equal(result.task.mode,'coordinate');
  assert.equal(result.task.projectPath,path.join(f.directory,'assistant-workspaces','coord-1234'));
  assert.equal(f.submitted.length,1);
  assert.match(f.submitted[0].text,/\[Dot · 统筹\]/);
  assert.match(f.submitted[0].text,/C:\/project-a/);
  assert.match(f.submitted[0].text,/wf-live/);
  assert.match(f.submitted[0].text,/实现员/);
  assert.doesNotMatch(f.submitted[0].text,/不转发的原文|已结束/);
  assert.match(f.submitted[0].text,/不能自行启动工作流/);
  assert.doesNotMatch(f.submitted[0].text,/C:\/project-a.*C:\/project-a.*C:\/project-a/);
  assert.equal(result.history.events[0].text,'看看现在在跑什么');
  await f.assistant.coordinate({requestId:'coord-1234',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,1);
  assert.equal(f.assistant.list().tasks.find(task=>task.id==='coord-1234').mode,'coordinate');
  assert.equal(f.consoleCalls.some(call=>call.route==='/api/workflow-studio/project-activity'),true);
});

test('the normal task API still requires an explicit project',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.assistant.create({requestId:'normal-123',text:'hi'}),/工作目录/);
  assert.equal(f.submitted.length,0);
});

test('coordinate retry after restart reuses the saved prompt and request ID, and an accepted task is not resent',async t=>{
  const f=await fixture(t);
  f.state.failSubmits=1;
  const first=await f.assistant.coordinate({requestId:'coord-retry-1',text:'看看现在在跑什么'});
  assert.equal(first.receiptMissing,true);
  assert.equal(first.task.state,'uncertain');
  assert.equal(f.submitted.length,1);
  assert.equal(f.submitted[0].requestId,'assistant-coord-retry-1');
  assert.equal(first.task.coordinatePrompt,undefined);
  assert.doesNotMatch(JSON.stringify(first.task),/coordinatePrompt|wf-live/);
  const savedFirst=JSON.parse(await fs.readFile(path.join(f.directory,'personal-assistant.json'),'utf8'));
  assert.equal(savedFirst[0].coordinatePrompt,f.submitted[0].text);
  const projectCalls=f.calls.filter(call=>call.route==='/api/projects').length;
  const activityCalls=f.consoleCalls.filter(call=>call.route==='/api/workflow-studio/project-activity').length;
  const agentCalls=f.calls.filter(call=>call.route==='/api/subagents/overview?limit=12').length;
  f.state.snapshot=2;
  const restarted=f.createAssistant();
  const retried=await restarted.coordinate({requestId:'coord-retry-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,2);
  assert.equal(f.submitted[1].requestId,f.submitted[0].requestId);
  assert.equal(f.submitted[1].text,f.submitted[0].text);
  assert.match(f.submitted[1].text,/C:\/project-a/);
  assert.match(f.submitted[1].text,/wf-live/);
  assert.match(f.submitted[1].text,/实现员/);
  assert.doesNotMatch(f.submitted[1].text,/C:\/project-c|wf-rebuilt|重建员/);
  assert.equal(f.calls.filter(call=>call.route==='/api/projects').length,projectCalls);
  assert.equal(f.consoleCalls.filter(call=>call.route==='/api/workflow-studio/project-activity').length,activityCalls);
  assert.equal(f.calls.filter(call=>call.route==='/api/subagents/overview?limit=12').length,agentCalls);
  assert.equal(retried.task.state,'accepted');
  assert.equal(retried.task.text,'看看现在在跑什么');
  assert.equal(retried.task.coordinatePrompt,undefined);
  assert.doesNotMatch(JSON.stringify(retried.task),/coordinatePrompt|C:\/project-a|wf-live|实现员/);
  assert.equal(retried.history.events[0].text,'看看现在在跑什么');
  const listed=restarted.list().tasks.find(task=>task.id==='coord-retry-1');
  assert.equal(listed.coordinatePrompt,undefined);
  assert.doesNotMatch(JSON.stringify(listed),/coordinatePrompt|C:\/project-a|wf-live|实现员/);
  await restarted.coordinate({requestId:'coord-retry-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,2);
  const restartedAgain=f.createAssistant();
  await restartedAgain.coordinate({requestId:'coord-retry-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,2);
});

test('legacy coordinate task without a saved prompt rebuilds equivalent context once, saves it, then reuses it',async t=>{
  const f=await fixture(t);
  f.state.failSubmits=1;
  await f.assistant.coordinate({requestId:'coord-legacy-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,1);
  const originalText=f.submitted[0].text;
  const file=path.join(f.directory,'personal-assistant.json');
  const saved=JSON.parse(await fs.readFile(file,'utf8'));
  delete saved[0].coordinatePrompt;
  await fs.writeFile(file,JSON.stringify(saved,null,2));
  f.state.snapshot=2;
  f.state.failSubmits=1;
  const rebuiltOnce=await f.createAssistant().coordinate({requestId:'coord-legacy-1',text:'看看现在在跑什么'});
  assert.equal(rebuiltOnce.receiptMissing,true);
  assert.equal(f.submitted.length,2);
  assert.equal(f.submitted[1].requestId,'assistant-coord-legacy-1');
  assert.notEqual(f.submitted[1].text,originalText);
  assert.match(f.submitted[1].text,/\[Dot · 统筹\]/);
  assert.match(f.submitted[1].text,/C:\/project-c/);
  assert.match(f.submitted[1].text,/wf-rebuilt/);
  assert.match(f.submitted[1].text,/重建员/);
  assert.match(f.submitted[1].text,/不能自行启动工作流/);
  assert.match(f.submitted[1].text,/看看现在在跑什么$/);
  const savedAfterRebuild=JSON.parse(await fs.readFile(file,'utf8'));
  assert.equal(savedAfterRebuild[0].coordinatePrompt,f.submitted[1].text);
  assert.equal(rebuiltOnce.task.coordinatePrompt,undefined);
  assert.doesNotMatch(JSON.stringify(rebuiltOnce.task),/coordinatePrompt|C:\/project-c|wf-rebuilt|重建员/);
  const activityCalls=f.consoleCalls.filter(call=>call.route==='/api/workflow-studio/project-activity').length;
  f.state.snapshot=3;
  const restarted=f.createAssistant();
  const retried=await restarted.coordinate({requestId:'coord-legacy-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,3);
  assert.equal(f.submitted[2].requestId,'assistant-coord-legacy-1');
  assert.equal(f.submitted[2].text,f.submitted[1].text);
  assert.doesNotMatch(f.submitted[2].text,/C:\/project-d|wf-third|第三版任务员/);
  assert.equal(f.consoleCalls.filter(call=>call.route==='/api/workflow-studio/project-activity').length,activityCalls);
  assert.equal(retried.task.state,'accepted');
  assert.equal(retried.history.events[0].text,'看看现在在跑什么');
  await restarted.coordinate({requestId:'coord-legacy-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,3);
});

test('coordinate follow-up retryMissing resubmission keeps Dot instructions and the global snapshot',async t=>{
  const f=await fixture(t);
  await f.assistant.coordinate({requestId:'coord-cont-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,1);
  assert.equal(f.state.accepted,true);
  // First follow-up: submit loses its receipt, so the task lands uncertain.
  f.state.failSubmits=1;
  await f.assistant.continue('coord-cont-1',{requestId:'follow-1',text:'再看看现在在跑什么'});
  assert.equal(f.submitted.length,2);
  assert.equal(f.submitted[1].requestId,'assistant-follow-1');
  assert.match(f.submitted[1].text,/^\[Dot · 统筹\]/);
  assert.match(f.submitted[1].text,/你是 Dot，用户的全局统筹助理/);
  assert.match(f.submitted[1].text,/C:\/project-a/);
  assert.match(f.submitted[1].text,/wf-live/);
  assert.match(f.submitted[1].text,/实现员/);
  assert.match(f.submitted[1].text,/再看看现在在跑什么$/);
  // Duplicate follow-up (same requestId) goes through retryMissing: with the
  // receipt still missing it must resubmit the full coordinate prompt, not
  // the bare user text.
  f.state.accepted=false;
  f.state.snapshot=2;
  const retried=await f.assistant.continue('coord-cont-1',{requestId:'follow-1',text:'再看看现在在跑什么'});
  assert.equal(f.submitted.length,3);
  assert.equal(f.submitted[2].requestId,'assistant-follow-1');
  assert.match(f.submitted[2].text,/^\[Dot · 统筹\]/);
  assert.match(f.submitted[2].text,/你是 Dot，用户的全局统筹助理/);
  assert.match(f.submitted[2].text,/C:\/project-c/);
  assert.match(f.submitted[2].text,/wf-rebuilt/);
  assert.match(f.submitted[2].text,/重建员/);
  assert.match(f.submitted[2].text,/再看看现在在跑什么$/);
  assert.equal(retried.task.state,'accepted');
});

test('coordinate prompt carries bounded Huddle status and the live run id, without transcript-adjacent fields',async t=>{
  const f=await fixture(t);
  await f.assistant.coordinate({requestId:'coord-huddle-1',text:'看看协作台在跑什么'});
  assert.equal(f.submitted.length,1);
  const text=f.submitted[0].text;
  assert.match(text,/协作台（只读）：.*项目A协作组/);
  assert.match(text,/在跑 2/);
  assert.match(text,/Codex gpt-x · running/);
  assert.match(text,/Pi pi-y · waiting_approval/);
  assert.match(text,/待确认 1/);
  assert.match(text,/run-live-1/, 'live workflow line locates the actual run');
  assert.doesNotMatch(text,/SECRET|secret-workspace|session-secret/);
  assert.equal(f.calls.some(call=>call.route==='/api/console-management/huddle/state'),true);
});

test('coordinate prompt distinguishes a missing service from an empty snapshot',async t=>{
  const f=await fixture(t);
  f.state.huddleMode='fail';
  f.state.failActivity=true;
  await f.assistant.coordinate({requestId:'coord-missing-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,1);
  assert.match(f.submitted[0].text,/协作台（只读）：未取到/);
  assert.match(f.submitted[0].text,/活跃工作流（只读）：未取到/);
  assert.doesNotMatch(f.submitted[0].text,/协作台（只读）：暂无/);
  // Successful but empty snapshot reads 暂无, not 未取到.
  f.state.huddleMode='ok';
  f.state.failActivity=false;
  f.state.snapshot=2;
  await f.assistant.coordinate({requestId:'coord-empty-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,2);
  assert.match(f.submitted[1].text,/协作台（只读）：暂无/);
  assert.doesNotMatch(f.submitted[1].text,/协作台（只读）：未取到/);
});

test('ordinary Dot chat never starts a workflow (coordinate submit carries no runs/start)',async t=>{
  const f=await fixture(t);
  await f.assistant.coordinate({requestId:'coord-chat-only',text:'帮我把已保存的工作流跑起来'});
  assert.equal(f.submitted.length,1);
  assert.equal(f.calls.some(call=>String(call.route).includes('runs/start')),false);
  assert.match(f.submitted[0].text,/不能自行启动工作流/);
});

test('normal task follow-up retryMissing still submits the bare follow-up text',async t=>{
  const f=await fixture(t);
  const created=await f.assistant.create({requestId:'normal-cont-1',text:'做点事',projectPath:'C:/project-a',executor:'internal-engine',model:'engine-model'});
  assert.equal(created.task.mode,undefined);
  assert.equal(f.submitted.length,1);
  assert.match(f.submitted[0].text,/用户任务：\n做点事$/);
  f.state.failSubmits=1;
  await f.assistant.continue('normal-cont-1',{requestId:'follow-n1',text:'继续做'});
  assert.equal(f.submitted.length,2);
  assert.equal(f.submitted[1].text,'继续做');
  f.state.accepted=false;
  await f.assistant.continue('normal-cont-1',{requestId:'follow-n1',text:'继续做'});
  assert.equal(f.submitted.length,3);
  assert.equal(f.submitted[2].text,'继续做', 'non-coordinate retry keeps bare text (no Dot prompt injected)');
});

// Dot has to point at the exact run and step when work stopped, so the
// continuation entry can pick it up. The snapshot it reads is bounded to
// identity, progress, the blocking step and the continuation route — never a
// step instruction, result text, or the ids of a session/thread/request.
test('coordinate prompt locates the blocked run and step for continuation',async t=>{
  const f=await fixture(t);
  f.state.blockedRuns=true;
  await f.assistant.coordinate({requestId:'coord-orch-1',text:'哪条运行卡住了，下一步是什么'});
  assert.equal(f.submitted.length,1);
  const text=f.submitted[0].text;
  assert.match(text,/可接续运行（只读）：/);
  assert.match(text,/「项目A迁移」failed · 步骤 1\/3 · 并行组 1 · 上游交接 1 条/);
  assert.match(text,/卡在 2「实现接口」（步骤失败）/);
  assert.match(text,/下一步 2「实现接口」/);
  assert.match(text,/可继续：从 2「实现接口」接续（运行 run-blocked-1）/);
  assert.doesNotMatch(text,/SECRET/, 'step instruction and result text never reach the prompt');
  assert.doesNotMatch(text,/n2|n3/, 'internal node ids stay out; the ordinal and title locate the step');
  // Reading the snapshot must not start anything: Dot only points at the entry.
  assert.equal(f.consoleCalls.some(call=>/runs\/(continue|retry|start)/.test(String(call.route))),false);
  assert.match(text,/真正接续必须由用户在运行面板点“继续”/);
});

test('coordinate prompt distinguishes a missing orchestration snapshot from an empty one',async t=>{
  const f=await fixture(t);
  f.state.failOrchestration=true;
  await f.assistant.coordinate({requestId:'coord-orch-missing-1',text:'看看现在在跑什么'});
  assert.match(f.submitted[0].text,/可接续运行（只读）：未取到/);
  f.state.failOrchestration=false;
  await f.assistant.coordinate({requestId:'coord-orch-empty-1',text:'看看现在在跑什么'});
  assert.equal(f.submitted.length,2);
  assert.match(f.submitted[1].text,/可接续运行（只读）：暂无/);
  assert.doesNotMatch(f.submitted[1].text,/可接续运行（只读）：未取到/);
});
