import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorkflowStudio, extractPlanJson, normalizeDefinition} from '../src/workflow-studio.mjs';

// The console transport reports a missing gateway route as HTTP 404 with a
// status property; that is the only "this request was never recorded" answer
// the workflow ledger may treat as safe to submit for the first time.
function notFound() {
  return Object.assign(Error('未找到此请求的提交记录。'), {status: 404});
}

test('extractPlanJson tolerates prose and fenced JSON', () => {
  const plan = extractPlanJson('说明 {不是 JSON}\n```json\n{"title":"T","steps":[{"title":"a","instruction":"b"}]}\n```');
  assert.equal(plan.title, 'T');
  assert.equal(plan.steps[0].instruction, 'b');
});

test('normalizeDefinition maps aliases and unique ids', () => {
  const definition = normalizeDefinition({title: 'T', steps: [
    {id: 'a', title: 'A', task: 'do a'},
    {id: 'a', title: 'B', description: 'do b', acceptance: 'pass'},
    {title: 'empty', instruction: '  '},
  ]});
  assert.deepEqual(definition.steps.map((step) => step.id), ['a', 'a-2']);
  assert.equal(definition.steps[1].instruction, 'do b');
  assert.throws(() => normalizeDefinition({steps: []}), /没有可执行步骤/);
});

test('Dot keeps one conversation while plans belong to separate projects', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-dot-'));
  const model = 'zcode::ecnu-max';
  const projects = [{path:'F:/home',name:'默认工作区'},{path:'F:/second',name:'Second'}];
  const requests = [];
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models:[{model,harness:'zcode',available:true}]};
    if (route === '/api/projects') return {projects};
    if (route === '/api/workflow-tasks') {
      requests.push(body);
      return {request:{threadId:'dot-thread',state:'accepted'}};
    }
    if (route.startsWith('/api/threads/')) return {status:'completed',events:[
      {type:'user.message',text:requests.at(-1).text},
      {type:'message.delta',textComplete:true,text:'{"title":"新计划","steps":[{"instruction":"完成改动"}]}'},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals:[]};
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory,transport});
  t.after(() => {studio.close();fs.rmSync(directory,{recursive:true,force:true});});
  const [initial,reopened] = await Promise.all([studio.openDot(),studio.openDot()]);
  assert.equal(initial.id,reopened.id);
  assert.deepEqual(studio.listWorkflows(),[]);
  const workflowId = initial.id;
  await studio.sendChat({workflowId,requestId:'dot-message-1',text:'先聊聊'});
  await studio.sendChat({workflowId,requestId:'dot-plan-1',text:'生成改动',generate:true,projectPath:'F:/second'});
  assert.equal(requests[0].projectPath, undefined);
  assert.match(requests[0].workspaceId, /^wf-/);
  assert.equal(requests[1].projectPath, undefined);
  assert.equal(requests[1].workspaceId, requests[0].workspaceId);
  assert.equal(requests[1].threadId,'dot-thread');
  assert.match(requests[1].text,/讨论项目：F:\/second/);
  await assert.rejects(studio.applyDot({workflowId,requestId:'dot-save-0',projectPath:'F:/home'}), /已切换/);
  const applied = await studio.applyDot({workflowId,requestId:'dot-save-1',projectPath:'F:/second'});
  const duplicate = await studio.applyDot({workflowId,requestId:'dot-save-2',projectPath:'F:/second'});
  assert.equal(duplicate.id,applied.id);
  assert.deepEqual(studio.listWorkflows().map((workflow) => workflow.id),[applied.id]);
  assert.equal(applied.projectPath,'F:/second');
  assert.equal(applied.coordinator.threadId,'');
  assert.equal((await studio.openDot()).coordinator.threadId,'dot-thread');
});

test('a linked workflow starts both peers before waiting, then joins both results', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-parallel-'));
  const submitted = new Map();
  const completed = new Set();
  const model = 'zcode::ecnu-max';
  const projectPath = 'F:/demo';
  const sourceThreadId = 'parent-chat';
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models:[{model,harness:'zcode',available:true}]};
    if (route === '/api/projects') return {projects:[{path:projectPath}]};
    if (route === '/api/workflow-source/verify') {
      assert.deepEqual(body, {threadId:sourceThreadId,projectPath});
      return {ok:true};
    }
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      submitted.set(body.nodeId, body);
      return {request:{state:'accepted',threadId:body.nodeId}};
    }
    if (route.startsWith('/api/threads/')) {
      const nodeId = route.split('/')[3];
      const requestId = submitted.get(nodeId).requestId;
      const events = [{type:'turn.started',turnId:nodeId,requestId}];
      if (completed.has(nodeId)) events.push(
        {type:'message.delta',turnId:nodeId,textComplete:true,text:`Result ${nodeId}`},
        {type:'turn.completed',turnId:nodeId,status:'completed'},
      );
      return {events,status:completed.has(nodeId) ? 'completed' : 'running'};
    }
    if (route.startsWith('/api/approvals')) return {approvals:[]};
    return {ok:true};
  };
  const studio = new WorkflowStudio({directory,transport,pollIntervalMs:10});
  let run;
  t.after(async () => {
    if (run && studio.runStillActive(run.id)) await studio.stopRun(run.id);
    await studio.settled();
    studio.close();
    fs.rmSync(directory, {recursive:true,force:true});
  });
  const workflow = await studio.create({projectPath,sourceThreadId,title:'协作',definition:{steps:[
    {id:'pi',instruction:'甲',parallelGroup:'build'},
    {id:'zcode',instruction:'乙',parallelGroup:'build'},
    {id:'verify',instruction:'检查两份结果'},
  ]}});
  assert.equal(studio.threadActivity(sourceThreadId).workflows[0].status, 'ready');
  assert.deepEqual(studio.threadActivity('another-chat').workflows, []);
  run = await studio.startRun({workflowId:workflow.id});
  await until(() => submitted.size === 2);
  const live = studio.threadActivity(sourceThreadId).workflows[0];
  assert.deepEqual(live.nodes.map(({status}) => status), ['running','running','pending']);
  assert.equal(live.runId, run.id);
  assert.deepEqual((await studio.runDetail(run.id)).dependencies, [{from:'pi',to:'verify'},{from:'zcode',to:'verify'}]);
  const view = await studio.viewer(workflow.id,run.id);
  assert.deepEqual(view.dependencies, [{from:'pi',to:'verify'},{from:'zcode',to:'verify'}]);
  assert.deepEqual(view.nodes.map(({threadId}) => threadId), ['pi','zcode','']);
  assert.equal((await studio.actorSession(workflow.id,run.id,'pi')).events[0].turnId, 'pi');
  assert.deepEqual(await studio.actorSession(workflow.id,run.id,'verify'), {threadId:'',status:'pending',events:[],hasMore:false});
  await assert.rejects(studio.actorSession('another-workflow',run.id,'pi'), /运行步骤不属于这个工作流/);
  completed.add('pi');
  await until(() => studio.threadActivity(sourceThreadId).workflows[0].nodes[0].status === 'completed');
  assert.equal(submitted.has('verify'), false);
  completed.add('zcode');
  await until(() => submitted.has('verify'));
  assert.match(submitted.get('verify').text, /Result pi[\s\S]+Result zcode/);
  completed.add('verify');
  await studio.settled();
  assert.equal(studio.threadActivity(sourceThreadId).workflows[0].status, 'completed');

  async function until(check) {
    for (let attempts = 0; !check(); attempts++) {
      assert.ok(attempts < 100, 'waiting for the expected scheduler state');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
});

test('studio chats, applies a plan, and runs steps sequentially', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-studio-'));
  const submitted = [];
  const plans = {
    'th-chat': {
      status: 'idle',
      events: [
        {type: 'user.message', text: '[工作流协调器]\n...\n\n用户：把登录页改成暗色'},
        {type: 'message.delta', itemId: 'm1', turnId: 't1', text: '好的，我来规划。'},
        {type: 'message.delta', itemId: 'm1', turnId: 't1', text: '\n```json\n{"title":"暗色登录页","goal":"改样式","steps":[{"title":"改主题","instruction":"把登录页改成暗色","acceptance":"页面无白底"}]}\n```'},
        {type: 'message.delta', itemId: 'm1:final', turnId: 't1', textComplete: true, text: '好的，我来规划。\n```json\n{"title":"暗色登录页","goal":"改样式","steps":[{"title":"改主题","instruction":"把登录页改成暗色","acceptance":"页面无白底"}]}\n```'},
      ],
    },
  };
  const runEvents = new Map();
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'antigravity::gemini-4-hydrogen', displayName: 'Gemini', harness: 'antigravity', available: true, defaultReasoningEffort: 'high'},
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true, defaultReasoningEffort: 'medium'},
      {model: 'antigravity::desktop/Gemini', displayName: 'Desktop', harness: 'antigravity', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo', trusted: true}]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      submitted.push(body);
      const threadId = body.threadId || (body.mode === 'plan' ? 'th-chat' : `th-run-${body.requestId.slice(-6)}`);
      if (!runEvents.has(threadId)) {
        runEvents.set(threadId, {status: 'completed', events: [
          {type: 'turn.started', turnId: 'turn-1', requestId: body.requestId},
          {type: 'message.delta', turnId: 'turn-1', itemId: 'm', textComplete: true, text: `完成：${body.text.includes('当前步骤') ? '步骤' : '规划'}`},
          {type: 'turn.completed', turnId: 'turn-1', status: 'completed'},
        ]});
      }
      return {request: {state: 'accepted', threadId}};
    }
    if (route.startsWith('/api/threads/')) {
      const threadId = decodeURIComponent(route.split('/')[3]);
      const result = plans[threadId] || runEvents.get(threadId);
      if (!result) throw Error('missing thread ' + threadId);
      return result;
    }
    if (route.startsWith('/api/approvals')) return {approvals: []};
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const created = await studio.create({projectPath: 'F:/demo', title: '演示'});
    assert.equal(created.coordinator.model, 'antigravity::gemini-4-hydrogen');
    assert.equal(created.executor.model, 'zcode::ecnu-max');
    assert.deepEqual(created.definition.steps, []);

    await studio.sendChat({workflowId: created.id, requestId: 'chat-request-1', text: '把登录页改成暗色'});
    assert.equal(submitted[0].mode, 'plan');
    assert.equal(submitted[0].threadId, undefined);
    const chat = await studio.chat(created.id);
    assert.equal(chat.messages[0].text, '把登录页改成暗色');
    assert.equal(chat.messages.length, 2);
    assert.equal(chat.plan.title, '暗色登录页');

    const applied = studio.apply({workflowId: created.id, text: chat.plan ? JSON.stringify(chat.plan) : ''});
    assert.equal(applied.definition.steps.length, 1);

    const run = await studio.startRun({workflowId: created.id});
    assert.equal(run.status, 'running');
    let detail;
    for (let index = 0; index < 60; index++) {
      detail = await studio.runDetail(run.id);
      if (detail.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(detail.status, 'completed', detail.error);
    assert.equal(detail.nodes[0].status, 'completed');
    assert.equal(detail.nodes[0].output, '完成：步骤');
    assert.equal(submitted.filter((body) => !body.threadId).at(-1).model, 'zcode::ecnu-max');
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('stopping a run interrupts the active node', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-stop-'));
  let requestId = '';
  let interrupted = false;
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      requestId = body.requestId;
      return {request: {state: 'accepted', threadId: 'th-stop'}};
    }
    if (route.startsWith('/api/threads/')) return {status: 'running', events: [
      {type: 'turn.started', turnId: 'turn-stop', requestId},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals: []};
    if (route.includes('/interrupt')) {
      interrupted = true;
      return {ok: true};
    }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const workflow = await studio.create({
      projectPath: 'F:/demo', title: '停止测试',
      definition: {title: '停止测试', steps: [{id: 'n1', title: '长任务', instruction: '一直运行'}]},
    });
    const run = await studio.startRun({workflowId: workflow.id});
    let detail = run;
    for (let index = 0; index < 60 && !detail.nodes[0].threadId; index++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      detail = await studio.runDetail(run.id);
    }
    assert.equal(detail.status, 'running');
    await studio.stopRun(run.id);
    assert.equal(interrupted, true);
    detail = await studio.runDetail(run.id);
    assert.equal(detail.status, 'stopped');
    // The polling loop settles the active node on its next tick; closing the
    // database before that write would leak an unhandled rejection in the test.
    for (let index = 0; index < 80 && detail.nodes[0].status === 'running'; index++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      detail = await studio.runDetail(run.id);
    }
    assert.equal(detail.nodes[0].status, 'stopped');
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

// The gateway already accepted this node's request before the console restarted.
// Resume must reattach to that receipt and poll its thread; submitting again
// would run the step twice.
test('resume reattaches an accepted node without submitting it again', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-resume-accepted-'));
  const requestId = 'wf-resume-1-aaa';
  const submissions = [];
  const transport = async (route) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) {
      assert.equal(decodeURIComponent(route.split('/').at(-1)), requestId);
      return {request: {requestId, state: 'accepted', threadId: 'th-resume'}};
    }
    if (route === '/api/workflow-tasks') { submissions.push('submitted'); throw Error('must not submit'); }
    if (route.startsWith('/api/threads/')) return {status: 'completed', events: [
      {type: 'turn.started', turnId: 'turn-1', requestId},
      {type: 'message.delta', turnId: 'turn-1', itemId: 'm', textComplete: true, text: '恢复完成'},
      {type: 'turn.completed', turnId: 'turn-1', status: 'completed'},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals: []};
    throw Error('unexpected route ' + route);
  };
  // Reproduce the persisted row an abrupt console exit leaves behind: running
  // node, request id and thread already known.
  const studio = new WorkflowStudio({directory, transport});
  try {
    const created = await studio.create({
      projectPath: 'F:/demo', title: '恢复测试',
      definition: {title: '恢复测试', steps: [{id: 'n1', title: '长任务', instruction: '一直运行'}]},
    });
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-resume',?,'running','{}','','F:/demo','auto','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(created.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-resume','n1',1,'长任务','一直运行','','zcode::ecnu-max','','running',?,'th-resume','2026-12-09T00:00:00Z')`).run(requestId);
    await studio.resumeRun('run-resume');
    const detail = await studio.runDetail('run-resume');
    assert.equal(detail.status, 'completed');
    assert.equal(detail.nodes[0].status, 'completed');
    assert.equal(detail.nodes[0].output, '恢复完成');
    assert.deepEqual(submissions, []);
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

// A receipt read that fails for an unknown reason must not be taken as
// "not started": the node keeps its request id and the run stops in uncertain.
test('an unreadable receipt leaves the node pending confirmation, not resubmitted', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-resume-uncertain-'));
  const requestId = 'wf-uncertain-1-bbb';
  let submissions = 0;
  const transport = async (route) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) throw Error('管理服务暂不可用');
    if (route === '/api/workflow-tasks') { submissions++; throw Error('must not submit'); }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const created = await studio.create({
      projectPath: 'F:/demo', title: '不确定测试',
      definition: {title: '不确定测试', steps: [{id: 'n1', title: '唯一一步', instruction: '做点事'}]},
    });
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-uncertain',?,'running','{}','','F:/demo','auto','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(created.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-uncertain','n1',1,'唯一一步','做点事','','zcode::ecnu-max','','running',?,'','2026-12-09T00:00:00Z')`).run(requestId);
    await studio.resumeRun('run-uncertain');
    const detail = await studio.runDetail('run-uncertain');
    assert.equal(detail.status, 'uncertain');
    assert.equal(detail.nodes[0].status, 'uncertain');
    assert.equal(detail.nodes[0].requestId, requestId, 'the original request id must survive');
    assert.equal(submissions, 0);
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

// 404 is the one answer that means the gateway never recorded this id. Only then
// may the same id be submitted for the first time, and it does not change.
test('a missing receipt allows exactly one first submission under the same id', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-resume-missing-'));
  const requestId = 'wf-missing-1-ccc';
  const seen = [];
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      seen.push(body.requestId);
      return {request: {state: 'accepted', threadId: 'th-missing'}};
    }
    if (route.startsWith('/api/threads/')) return {status: 'completed', events: [
      {type: 'turn.started', turnId: 'turn-1', requestId: seen.at(-1) || requestId},
      {type: 'message.delta', turnId: 'turn-1', itemId: 'm', textComplete: true, text: '首次执行完成'},
      {type: 'turn.completed', turnId: 'turn-1', status: 'completed'},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals: []};
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const created = await studio.create({
      projectPath: 'F:/demo', title: '首次提交测试',
      definition: {title: '首次提交测试', steps: [{id: 'n1', title: '唯一一步', instruction: '做点事'}]},
    });
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-missing',?,'running','{}','','F:/demo','auto','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(created.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-missing','n1',1,'唯一一步','做点事','','zcode::ecnu-max','','running',?,'','2026-12-09T00:00:00Z')`).run(requestId);
    await studio.resumeRun('run-missing');
    const detail = await studio.runDetail('run-missing');
    assert.equal(detail.status, 'completed');
    assert.deepEqual(seen, [requestId], 'the persisted id is reused, never replaced');
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('generate on the very first turn carries the JSON directive', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-first-generate-'));
  const bodies = [];
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route === '/api/workflow-tasks') { bodies.push(body); return {request: {state: 'accepted', threadId: 'th-gen'}}; }
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const created = await studio.create({projectPath: 'F:/demo', title: '首轮生成'});
    await studio.sendChat({workflowId: created.id, requestId: 'wf-gen-12345678', text: '做一个登录页', generate: true});
    assert.equal(bodies.length, 1);
    assert.match(bodies[0].text, /只输出一个 JSON 对象/);
    assert.match(bodies[0].text, /做一个登录页/);
    assert.equal(bodies[0].threadId, undefined);
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('an explicitly chosen model outside the catalog is refused, not replaced', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-binding-'));
  const transport = async (route) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
      {model: 'pi::openai/gpt-6.1-sol', displayName: 'Pi · OpenAI / gpt-6.1-sol', harness: 'pi', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    // The user picked the official Codex binding; Pi's OpenAI provider is a
    // different binding even when the slug looks related. Neither may stand in
    // for the other.
    await assert.rejects(
      studio.create({projectPath: 'F:/demo', coordinatorModel: 'gpt-6.2-sol'}),
      /协调器模型不在当前目录/,
    );
    await assert.rejects(
      studio.create({projectPath: 'F:/demo', executorModel: 'pi::openai/gpt-6.2-sol'}),
      /执行模型不在当前目录/,
    );
    assert.equal(studio.listWorkflows().length, 0);
    const created = await studio.create({projectPath: 'F:/demo', executorModel: 'pi::openai/gpt-6.1-sol'});
    assert.equal(created.executor.model, 'pi::openai/gpt-6.1-sol');
    assert.notEqual(created.coordinator.model, created.executor.model);
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('project activity follows the run lifecycle and aggregates one row per project', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-activity-'));
  // One shared switch decides whether the active thread still waits for an
  // approval. Both runs poll the same gateway fixture, so the test advances the
  // lifecycle by flipping this instead of racing per-thread state.
  let approvalsPending = true;
  const completedThreads = new Set();
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [
      {id: 'p1', name: 'demo', path: 'F:/demo'},
      {id: 'p2', name: 'demo-alias', path: 'F:\\demo\\'},
    ]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      const threadId = `th-${body.requestId.slice(-6)}`;
      return {request: {state: 'accepted', threadId}};
    }
    if (route.startsWith('/api/assistant-threads/') && route.endsWith('/interrupt')) return {ok: true};
    if (route.startsWith('/api/approvals')) return {approvals: approvalsPending ? [{id: 'ap-1', status: 'pending'}] : []};
    if (route.startsWith('/api/threads/')) {
      const threadId = decodeURIComponent(route.split('/')[3]);
      if (completedThreads.has(threadId)) return {status: 'completed', events: [
        {type: 'turn.started', turnId: 'turn-1'},
        {type: 'turn.completed', turnId: 'turn-1', status: 'completed'},
      ]};
      return {status: 'running', events: [{type: 'turn.started', turnId: 'turn-1'}]};
    }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  const waitFor = async (read, predicate, label) => {
    for (let index = 0; index < 120; index++) {
      const value = await read();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw Error('timeout waiting for ' + label);
  };
  try {
    // Same project expressed with a trailing separator/backslashes must yield a
    // single row; a third workflow in another project stays out until it runs.
    const definition = {title: 'fix', goal: 'fix', steps: [{id: 's1', title: 'step', instruction: 'do it'}]};
    const first = await studio.create({projectPath: 'F:/demo', title: 'one'});
    const second = await studio.create({projectPath: 'F:\\demo\\', title: 'two'});
    studio.apply({workflowId: first.id, definition});
    studio.apply({workflowId: second.id, definition});
    const firstRun = await studio.startRun({workflowId: first.id});
    const secondRun = await studio.startRun({workflowId: second.id});

    const waiting = await waitFor(
      async () => studio.projectActivity(),
      (value) => value.projects.length === 1 && value.projects[0].activeCount === 2 && value.projects[0].state === 'waiting_approval',
      'two waiting runs aggregated into one project',
    );
    const row = waiting.projects[0];
    // Either spelling may be the newest row; the identity is the normalized path.
    assert.equal(row.projectPath.replace(/\\/g, '/').replace(/\/+$/, ''), 'F:/demo');
    assert([firstRun.id, secondRun.id].includes(row.runId));
    assert.equal(row.workflowId, row.runId === firstRun.id ? first.id : second.id);

    // A stopped run leaves the project immediately; the waiting sibling stays.
    await studio.stopRun(secondRun.id);
    const remaining = await waitFor(
      async () => studio.projectActivity(),
      (value) => value.projects.length === 1 && value.projects[0].activeCount === 1 && value.projects[0].runId === firstRun.id,
      'stopped run removed',
    );
    assert.equal(remaining.projects[0].state, 'waiting_approval');

    // Completion, not "no longer polling", is what removes the last row.
    approvalsPending = false;
    const threadOfFirst = (await studio.runDetail(firstRun.id)).nodes[0].threadId;
    completedThreads.add(threadOfFirst);
    const done = await waitFor(
      async () => studio.runDetail(firstRun.id),
      (detail) => detail.status === 'completed',
      'first run completed',
    );
    assert.equal(done.nodes[0].status, 'completed');
    assert.deepEqual(studio.projectActivity(), {projects: []});
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('concurrent startRun allows only one run per workflow while keeping multi-workflow concurrency and retry', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-concurrent-start-'));
  let failedOnce = false;
  let catalogCalls = 0;
  let releaseFirstPoll;
  const firstPollGate = new Promise((resolve) => { releaseFirstPoll = resolve; });
  const failedThreads = new Set();
  const closedRuns = [];
  const reopenedRuns = [];
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) {
      catalogCalls++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {models: [
        {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
      ]};
    }
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      const threadId = `th-${body.requestId}`;
      if (!failedOnce && body.text.includes('fail-once')) {
        failedOnce = true;
        failedThreads.add(threadId);
      }
      return {request: {state: 'accepted', threadId}};
    }
    if (route.startsWith('/api/threads/')) {
      const threadId = decodeURIComponent(route.split('/')[3]);
      const failed = failedThreads.has(threadId);
      if (failed) await firstPollGate;
      return {status: failed ? 'failed' : 'completed', events: [
        {type: 'turn.started', turnId: 'turn-1'},
        {type: 'turn.completed', turnId: 'turn-1', status: failed ? 'failed' : 'completed', text: failed ? 'boom' : 'ok'},
      ]};
    }
    if (route.startsWith('/api/approvals')) return {approvals: []};
    const closeMatch = /^\/api\/workflow-runs\/([^/]+)\/close$/.exec(route);
    if (closeMatch) { closedRuns.push(decodeURIComponent(closeMatch[1])); return {released: true, settled: 0}; }
    const reopenMatch = /^\/api\/workflow-runs\/([^/]+)\/reopen$/.exec(route);
    if (reopenMatch) { reopenedRuns.push({runId: decodeURIComponent(reopenMatch[1]), body}); return {reopened: true}; }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const first = await studio.create({projectPath: 'F:/demo', title: 'first'});
    const second = await studio.create({projectPath: 'F:/demo', title: 'second'});
    studio.apply({workflowId: first.id, definition: {title: 'first', goal: 'test', steps: [{id: 's1', title: 'step', instruction: 'fail-once'}]}});
    studio.apply({workflowId: second.id, definition: {title: 'second', goal: 'test', steps: [{id: 's1', title: 'step', instruction: 'pass'}]}});

    const sameWorkflow = await Promise.allSettled([
      studio.startRun({workflowId: first.id}),
      studio.startRun({workflowId: first.id}),
    ]);
    assert.equal(sameWorkflow.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = sameWorkflow.filter((result) => result.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /已有运行中的任务/);
    assert.equal(studio.listRuns(first.id).length, 1);

    // Pre-await fast-reject still triggers without hitting catalog() while active.
    const callsBeforeFastReject = catalogCalls;
    await assert.rejects(() => studio.startRun({workflowId: first.id}), /已有运行中的任务/);
    assert.equal(catalogCalls, callsBeforeFastReject);

    // Different workflows can start concurrently even while the first is active.
    const channelStart = {workflowId: second.id, requestId: 'channel-run-repeat', expectedProjectPath: 'F:/demo'};
    const [otherRun, duplicateRun] = await Promise.all([studio.startRun(channelStart), studio.startRun(channelStart)]);
    assert.equal(duplicateRun.id, otherRun.id);
    assert.equal(studio.listRuns(second.id).length, 1);
    assert.ok(otherRun.id);

    releaseFirstPoll();
    await studio.settled();
    const firstRun = studio.listRuns(first.id)[0];
    assert.equal(firstRun.status, 'failed');
    assert.ok(closedRuns.includes(firstRun.id));
    assert.ok(closedRuns.includes(otherRun.id));
    assert.equal((await studio.startRun(channelStart)).id, otherRun.id);
    assert.equal(studio.listRuns(second.id).length, 1);
    const reopened = new WorkflowStudio({directory,transport});
    try { assert.equal((await reopened.startRun(channelStart)).id, otherRun.id); }
    finally { reopened.close(); }
    await assert.rejects(studio.startRun({...channelStart, workflowId: first.id}), /请求 ID 已用于其他工作流启动/);
    await assert.rejects(studio.startRun({...channelStart, requestId: 'channel-unauthorized-project', expectedProjectPath: 'D:/another'}), /项目与工作流不一致/);

    const retried = await studio.retryNode({runId: firstRun.id, nodeId: 's1'});
    assert.equal(retried.status, 'running');
    assert.equal(reopenedRuns.length, 1);
    assert.equal(reopenedRuns[0].runId, firstRun.id);
    assert.deepEqual(reopenedRuns[0].body.keepNodeIds, []);
    assert.deepEqual(reopenedRuns[0].body.resetNodeIds, ['s1']);
    assert.match(reopenedRuns[0].body.retryId, /^s1:/);
    await studio.settled();
    assert.equal((await studio.runDetail(firstRun.id)).status, 'completed');
    assert.equal((await studio.runDetail(otherRun.id)).status, 'completed');
  } finally {
    releaseFirstPoll();
    await studio.settled();
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('failure settles close peer addresses, uncertain keeps them open, and retry serializes reopen cleanly', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-failure-close-retry-'));
  const eventsLog = [];
  const reopenBodies = [];
  const receiptReads = [];
  let failSubmit = true;
  let receiptReadable = true;
  let receiptMode = 'missing';
  let reopenMode = 'delay';
  let submitCalls = 0;
  let releaseClose;
  let closeStarted;
  const closeGate = new Promise((resolve) => { releaseClose = resolve; });
  const closeStartedPromise = new Promise((resolve) => { closeStarted = resolve; });
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) {
      receiptReads.push(decodeURIComponent(route.split('/').at(-1)));
      if (!receiptReadable) throw Error('管理服务暂不可用');
      if (receiptMode === 'accepted') return {request: {requestId: receiptReads.at(-1), state: 'accepted', threadId: 'th-uncertain-ok'}};
      throw notFound();
    }
    if (route === '/api/workflow-tasks') {
      submitCalls++;
      if (failSubmit) return {request: {state: 'failed', error: '模型拒绝'}};
      return {request: {state: 'accepted', threadId: `th-${body.requestId}`}};
    }
    if (route.startsWith('/api/threads/')) return {status: 'completed', events: [
      {type: 'turn.started', turnId: 'turn-1'},
      {type: 'turn.completed', turnId: 'turn-1', status: 'completed', text: '完成'},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals: []};
    const closeMatch = /^\/api\/workflow-runs\/([^/]+)\/close$/.exec(route);
    if (closeMatch) {
      const idValue = decodeURIComponent(closeMatch[1]);
      eventsLog.push(`close:${idValue}:start`);
      if (idValue === 'run-fail-close') {
        closeStarted();
        await closeGate;
      }
      eventsLog.push(`close:${idValue}:end`);
      return {released: true, settled: 0};
    }
    const reopenMatch = /^\/api\/workflow-runs\/([^/]+)\/reopen$/.exec(route);
    if (reopenMatch) {
      const idValue = decodeURIComponent(reopenMatch[1]);
      eventsLog.push(`reopen:${idValue}`);
      reopenBodies.push({runId: idValue, retryId: body?.retryId});
      if (reopenMode === 'fail') throw Error('网关重开失败');
      if (reopenMode === 'delay') await new Promise((resolve) => setTimeout(resolve, 25));
      return {reopened: true};
    }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const wf = await studio.create({
      projectPath: 'F:/demo', title: 'close-retry',
      definition: {title: 'close-retry', steps: [
        {id: 'n1', title: '第一步', instruction: 'done'},
        {id: 'n2', title: '第二步', instruction: 'fail-then-pass'},
      ]},
    });

    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,owner,coordinator_model,created_at,updated_at,finished_at)
      VALUES('run-fail-close',?,'running','{}','','F:/demo','auto','','console','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(wf.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,output,started_at,ended_at)
      VALUES('run-fail-close','n1',1,'第一步','done','','zcode::ecnu-max','','completed','req-n1','th-n1','n1-out','2026-12-09T00:00:00Z','2026-12-09T00:00:01Z')`).run();
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-fail-close','n2',2,'第二步','fail-then-pass','','zcode::ecnu-max','','pending','','','2026-12-09T00:00:02Z')`).run();

    const loopPromise = studio.runLoop('run-fail-close', 2);
    await closeStartedPromise;
    assert.equal((await studio.runDetail('run-fail-close')).status, 'failed');

    reopenMode = 'fail';
    const submitsBeforeFail = submitCalls;
    const retryFailedPromise = studio.retryNode({runId: 'run-fail-close', nodeId: 'n2'});
    releaseClose();
    await loopPromise;
    await assert.rejects(retryFailedPromise, /网关重开失败/);
    assert.equal((await studio.runDetail('run-fail-close')).status, 'failed');
    assert.equal(submitCalls, submitsBeforeFail);
    assert.equal(eventsLog.indexOf('close:run-fail-close:end') < eventsLog.indexOf('reopen:run-fail-close'), true);

    reopenMode = 'delay';
    failSubmit = false;
    const concurrentRetry = await Promise.allSettled([
      studio.retryNode({runId: 'run-fail-close', nodeId: 'n2'}),
      studio.retryNode({runId: 'run-fail-close', nodeId: 'n2'}),
    ]);
    assert.equal(concurrentRetry.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(concurrentRetry.filter((r) => r.status === 'rejected').length, 1);
    assert.match(concurrentRetry.find((r) => r.status === 'rejected').reason.message, /已有运行中的任务/);
    assert.equal(reopenBodies.length, 2);
    assert.equal(reopenBodies[0].retryId, reopenBodies[1].retryId, 'retried reopen keeps stable retryId across failed attempt');
    await studio.settled();
    assert.equal((await studio.runDetail('run-fail-close')).status, 'completed');

    // Uncertain stays open without /close, and retryNode re-reads kept requestId without /reopen.
    const wfResume = await studio.create({
      projectPath: 'F:/demo', title: 'resume-settle',
      definition: {title: 'resume-settle', steps: [{id: 'n1', title: '唯一一步', instruction: 'do'}]},
    });
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-uncertain-keep',?,'running','{}','','F:/demo','auto','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(wfResume.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-uncertain-keep','n1',1,'唯一一步','do','','zcode::ecnu-max','','running','req-keep-1','','2026-12-09T00:00:00Z')`).run();
    receiptReadable = false;
    await studio.resumeRun('run-uncertain-keep');
    const uncertainView = await studio.runDetail('run-uncertain-keep');
    assert.equal(uncertainView.status, 'uncertain');
    assert.equal(uncertainView.nodes[0].requestId, 'req-keep-1');
    assert.equal(eventsLog.some((entry) => entry.startsWith('close:run-uncertain-keep')), false);

    const reopensBeforeUncertain = reopenBodies.length;
    const submitsBeforeUncertain = submitCalls;
    receiptReadable = true;
    receiptMode = 'accepted';
    await studio.retryNode({runId: 'run-uncertain-keep', nodeId: 'n1'});
    await studio.settled();
    const settledUncertain = await studio.runDetail('run-uncertain-keep');
    assert.equal(settledUncertain.status, 'completed');
    assert.equal(settledUncertain.nodes[0].requestId, 'req-keep-1');
    assert.equal(reopenBodies.length, reopensBeforeUncertain, 'uncertain retry does not call /reopen');
    assert.equal(submitCalls, submitsBeforeUncertain, 'uncertain retry only re-reads receipt');
    assert.equal(receiptReads.at(-1), 'req-keep-1');

    receiptMode = 'missing';
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-resume-fail',?,'running','{}','','F:/demo','auto','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(wfResume.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-resume-fail','n1',1,'唯一一步','do','','zcode::ecnu-max','','running','req-resume-fail','','2026-12-09T00:00:00Z')`).run();
    failSubmit = true;
    await studio.resumeRun('run-resume-fail');
    assert.equal((await studio.runDetail('run-resume-fail')).status, 'failed');
    assert.equal(eventsLog.includes('close:run-resume-fail:end'), true);
  } finally {
    releaseClose();
    await studio.settled();
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('cancelling retry during reopen clears pending retryId after close without locking the next retry', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-retry-cancel-reopen-'));
  const reopenIds = [];
  const eventsLog = [];
  let submitCalls = 0;
  let holdNextReopen = true;
  let reopenStarted;
  let releaseReopen;
  const reopenStartedPromise = new Promise((resolve) => { reopenStarted = resolve; });
  const reopenGate = new Promise((resolve) => { releaseReopen = resolve; });
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      submitCalls++;
      return {request: {state: 'accepted', threadId: `th-${body.requestId}`}};
    }
    if (route.startsWith('/api/threads/')) return {status: 'completed', events: [
      {type: 'turn.started', turnId: 'turn-1'},
      {type: 'turn.completed', turnId: 'turn-1', status: 'completed', text: '恢复完成'},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals: []};
    if (/^\/api\/workflow-runs\/[^/]+\/close$/.test(route)) {
      eventsLog.push('close');
      return {released: true, settled: 0};
    }
    if (/^\/api\/workflow-runs\/[^/]+\/reopen$/.test(route)) {
      reopenIds.push(body?.retryId);
      eventsLog.push('reopen');
      if (holdNextReopen) {
        holdNextReopen = false;
        reopenStarted();
        await reopenGate;
      }
      return {reopened: true};
    }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const wf = await studio.create({
      projectPath: 'F:/demo', title: 'cancel-during-reopen',
      definition: {title: 'cancel-during-reopen', steps: [{id: 'n1', title: '唯一一步', instruction: 'do'}]},
    });
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-cancel-reopen',?,'failed','{}','','F:/demo','auto','boom','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z','2026-12-09T00:00:01Z')`).run(wf.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at,ended_at)
      VALUES('run-cancel-reopen','n1',1,'唯一一步','do','','zcode::ecnu-max','','failed','req-old','','2026-12-09T00:00:00Z','2026-12-09T00:00:01Z')`).run();

    const cancelledRetry = studio.retryNode({runId: 'run-cancel-reopen', nodeId: 'n1'});
    await reopenStartedPromise;
    const stopPromise = studio.stopRun('run-cancel-reopen');
    releaseReopen();
    await stopPromise;
    await assert.rejects(cancelledRetry, /已停止/);

    assert.equal(submitCalls, 0, 'cancelled retry must not submit a new node');
    assert.equal((await studio.runDetail('run-cancel-reopen')).status, 'failed');
    assert.equal(studio.db.prepare('SELECT retry_id FROM runs WHERE id=?').get('run-cancel-reopen').retry_id, '');
    assert.equal(eventsLog.lastIndexOf('close') > eventsLog.lastIndexOf('reopen'), true);

    const nextRetry = await studio.retryNode({runId: 'run-cancel-reopen', nodeId: 'n1'});
    assert.equal(nextRetry.status, 'running');
    assert.equal(reopenIds.length, 2);
    assert.notEqual(reopenIds[1], reopenIds[0], 'next retry after cancellation must issue a fresh retryId');
    await studio.settled();
    assert.equal((await studio.runDetail('run-cancel-reopen')).status, 'completed');
    assert.equal(submitCalls, 1);
  } finally {
    releaseReopen();
    await studio.settled();
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('completed runLoop and resumeRun poll /close with whenIdle serially before marking completed, with zero wait when already idle', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-close-when-idle-'));
  const closeCalls = [];
  let inFlightClose = 0;
  let maxConcurrentClose = 0;
  let pendingLeft = 0;
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) {
      const reqId = decodeURIComponent(route.split('/').at(-1));
      if (reqId === 'req-resume-idle') return {request: {requestId: reqId, state: 'accepted', threadId: 'th-resume-idle'}};
      throw notFound();
    }
    if (route === '/api/workflow-tasks') {
      return {request: {state: 'accepted', threadId: `th-${body.requestId}`}};
    }
    if (route.startsWith('/api/threads/')) {
      return {status: 'completed', events: [
        {type: 'turn.started', turnId: 'turn-1'},
        {type: 'turn.completed', turnId: 'turn-1', status: 'completed', text: 'ok'},
      ]};
    }
    if (route.startsWith('/api/approvals')) return {approvals: []};
    const closeMatch = /^\/api\/workflow-runs\/([^/]+)\/close$/.exec(route);
    if (closeMatch) {
      inFlightClose++;
      maxConcurrentClose = Math.max(maxConcurrentClose, inFlightClose);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const runId = decodeURIComponent(closeMatch[1]);
        closeCalls.push({runId, body});
        if (body?.whenIdle && pendingLeft > 0) {
          pendingLeft--;
          // While pending, the run must still be marked running (not completed yet).
          assert.equal(studio.db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status, 'running');
          return {closed: false, pending: true, pendingCount: 1, released: false, settled: 0};
        }
        return {closed: true, pending: false, pendingCount: 0, released: true, settled: 0};
      } finally {
        inFlightClose--;
      }
    }
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport, pollIntervalMs: 20, closeIdleTimeoutMs: 5000});
  try {
    const wf = await studio.create({
      projectPath: 'F:/demo', title: 'whenIdle',
      definition: {title: 'whenIdle', steps: [
        {id: 'n1', title: '一', instruction: 'step 1'},
        {id: 'n2', title: '二', instruction: 'step 2'},
      ]},
    });

    // 1. No-message sequential run settles in one /close call with zero extra delay.
    pendingLeft = 0;
    const immediateRun = await studio.startRun({workflowId: wf.id});
    await studio.settled();
    assert.equal((await studio.runDetail(immediateRun.id)).status, 'completed');
    const immediateCalls = closeCalls.filter((c) => c.runId === immediateRun.id);
    assert.equal(immediateCalls.length, 1);
    assert.deepEqual(immediateCalls[0].body, {whenIdle: true});

    // 2. Pending exchanges wait across serial whenIdle polls before marking completed.
    pendingLeft = 2;
    const delayedRun = await studio.startRun({workflowId: wf.id});
    await studio.settled();
    assert.equal((await studio.runDetail(delayedRun.id)).status, 'completed');
    const delayedCalls = closeCalls.filter((c) => c.runId === delayedRun.id);
    assert.equal(delayedCalls.length, 3);
    assert.ok(delayedCalls.every((c) => c.body?.whenIdle === true));
    assert.equal(maxConcurrentClose, 1);

    // 3. resumeRun also waits for whenIdle before marking completed.
    pendingLeft = 2;
    studio.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES('run-resume-when-idle',?,'running','{}','','F:/demo','auto','','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z',NULL)`).run(wf.id);
    studio.db.prepare(`INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status,request_id,thread_id,started_at)
      VALUES('run-resume-when-idle','n1',1,'一','step 1','','zcode::ecnu-max','','running','req-resume-idle','th-resume-idle','2026-12-09T00:00:00Z')`).run();
    await studio.resumeRun('run-resume-when-idle');
    assert.equal((await studio.runDetail('run-resume-when-idle')).status, 'completed');
    const resumeCalls = closeCalls.filter((c) => c.runId === 'run-resume-when-idle');
    assert.equal(resumeCalls.length, 3);
    assert.ok(resumeCalls.every((c) => c.body?.whenIdle === true));
  } finally {
    await studio.settled();
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('stopRun interrupts whenIdle wait immediately and issues unconditional close; timeout falls back to unconditional close', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-close-stop-timeout-'));
  const closeCalls = [];
  let firstWhenIdleSeen;
  const firstWhenIdlePromise = new Promise((resolve) => { firstWhenIdleSeen = resolve; });
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      return {request: {state: 'accepted', threadId: `th-${body.requestId}`}};
    }
    if (route.startsWith('/api/threads/')) {
      return {status: 'completed', events: [
        {type: 'turn.started', turnId: 'turn-1'},
        {type: 'turn.completed', turnId: 'turn-1', status: 'completed', text: 'ok'},
      ]};
    }
    if (route.startsWith('/api/approvals')) return {approvals: []};
    const closeMatch = /^\/api\/workflow-runs\/([^/]+)\/close$/.exec(route);
    if (closeMatch) {
      const runId = decodeURIComponent(closeMatch[1]);
      closeCalls.push({runId, body});
      if (body?.whenIdle) {
        firstWhenIdleSeen?.();
        firstWhenIdleSeen = null;
        return {closed: false, pending: true, pendingCount: 1, released: false, settled: 0};
      }
      return {closed: true, pending: false, pendingCount: 0, released: true, settled: 1};
    }
    throw Error('unexpected route ' + route);
  };

  // 1. Stop during long pollIntervalMs must interrupt sleep immediately.
  const stopStudio = new WorkflowStudio({directory, transport, pollIntervalMs: 5000, closeIdleTimeoutMs: 60_000});
  try {
    const wf = await stopStudio.create({
      projectPath: 'F:/demo', title: 'stop-during-idle',
      definition: {title: 'stop-during-idle', steps: [{id: 'n1', title: '一', instruction: 'done'}]},
    });
    const run = await stopStudio.startRun({workflowId: wf.id});
    await firstWhenIdlePromise;
    const t0 = Date.now();
    const stopped = await stopStudio.stopRun(run.id);
    await stopStudio.settled();
    assert.ok(Date.now() - t0 < 1500, 'stopRun must interrupt the 5s wait immediately');
    assert.equal(stopped.status, 'stopped');
    assert.equal((await stopStudio.runDetail(run.id)).status, 'stopped');
    const calls = closeCalls.filter((c) => c.runId === run.id);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body, {whenIdle: true});
    assert.deepEqual(calls[1].body, {});
  } finally {
    await stopStudio.settled();
    stopStudio.close();
  }

  // 2. Reaching closeIdleTimeoutMs triggers unconditional fallback close and completes.
  const timeoutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-close-timeout-'));
  const timeoutStudio = new WorkflowStudio({directory: timeoutDir, transport, pollIntervalMs: 20, closeIdleTimeoutMs: 65});
  try {
    const wf = await timeoutStudio.create({
      projectPath: 'F:/demo', title: 'timeout-idle',
      definition: {title: 'timeout-idle', steps: [{id: 'n1', title: '一', instruction: 'done'}]},
    });
    const run = await timeoutStudio.startRun({workflowId: wf.id});
    await timeoutStudio.settled();
    assert.equal((await timeoutStudio.runDetail(run.id)).status, 'completed');
    const calls = closeCalls.filter((c) => c.runId === run.id);
    assert.ok(calls.length >= 2);
    assert.equal(calls[0].body?.whenIdle, true);
    assert.deepEqual(calls.at(-1).body, {});
  } finally {
    await timeoutStudio.settled();
    timeoutStudio.close();
    fs.rmSync(directory, {recursive: true, force: true});
    fs.rmSync(timeoutDir, {recursive: true, force: true});
  }
});

test('a projectless workflow creates, saves, runs parallel non-Codex steps, and reruns without borrowing a project', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-projectless-'));
  const submitted = [];
  const threads = new Map();
  const held = new Set();
  const sourceThreadId = 'source-chat';
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
      {model: 'antigravity::gemini-4-hydrogen', displayName: 'Gemini', harness: 'antigravity', available: true},
    ]};
    // A project exists, but a projectless workflow must never borrow it.
    if (route === '/api/projects') return {projects: [{path: 'F:/other', name: 'other'}]};
    if (route === '/api/workflow-source/verify') {
      assert.equal(body.projectPath, undefined, 'the source is verified without adopting its project');
      return {ok: true, projectless: true};
    }
    if (route.startsWith('/api/assistant-tasks/')) throw notFound();
    if (route === '/api/workflow-tasks') {
      submitted.push(body);
      const threadId = `th-${body.requestId}`;
      const turnId = `turn-${threadId}`;
      const events = [{type: 'turn.started', turnId, requestId: body.requestId}];
      threads.set(threadId, {status: held.has(body.nodeId) ? 'running' : 'completed', events});
      if (!held.has(body.nodeId)) events.push(
        {type: 'message.delta', turnId, textComplete: true, text: `done ${body.nodeId || 'coordinator'}`},
        {type: 'turn.completed', turnId, status: 'completed'},
      );
      return {request: {state: 'accepted', threadId}};
    }
    if (route.startsWith('/api/threads/')) {
      const threadId = decodeURIComponent(route.split('/')[3]);
      const thread = threads.get(threadId);
      if (!thread) throw Error('missing thread ' + threadId);
      return thread;
    }
    if (route.startsWith('/api/approvals')) return {approvals: []};
    if (/^\/api\/workflow-runs\/[^/]+\/peer-messages$/.test(route)) return {messages: []};
    if (/^\/api\/workflow-runs\/[^/]+\/close$/.test(route)) return {closed: true, pending: false, released: true, settled: 0};
    if (/^\/api\/workflow-runs\/[^/]+\/nodes\/[^/]+\/release$/.test(route)) return {ok: true};
    if (/^\/api\/workflow-runs\/[^/]+\/reopen$/.test(route)) return {reopened: true, restored: 0};
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport, pollIntervalMs: 10});
  const until = async (check) => {
    for (let attempts = 0; !check(); attempts++) {
      assert.ok(attempts < 200, 'waiting for the expected scheduler state');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const workflow = await studio.create({
      sourceThreadId, title: '无项目',
      definition: {title: '无项目', steps: [
        {id: 'a', instruction: '甲', parallelGroup: 'g', model: 'zcode::ecnu-max'},
        {id: 'b', instruction: '乙', parallelGroup: 'g', model: 'antigravity::gemini-4-hydrogen'},
        {id: 'c', instruction: '汇总'},
      ]},
    });
    assert.equal(workflow.projectPath, '');
    assert.equal(workflow.projectless, true);
    assert.equal(workflow.sourceThreadId, sourceThreadId);

    const saved = studio.save({id: workflow.id, title: '改名'});
    assert.equal(saved.projectPath, '');
    assert.equal(saved.title, '改名');

    await assert.rejects(studio.startRun({workflowId: workflow.id, expectedProjectPath: 'F:/other'}), /项目与工作流不一致/);

    held.add('a');
    held.add('b');
    const run = await studio.startRun({workflowId: workflow.id, expectedProjectPath: ''});
    await until(() => submitted.filter((body) => body.runId).length === 2);
    assert.equal(submitted.some((body) => body.nodeId === 'c'), false, 'the next phase waits for both parallel steps');
    assert.deepEqual(studio.projectActivity().projects, [], 'the internal workspace is not a project activity row');
    assert.equal((await studio.viewer(workflow.id)).projectPath, '');
    assert.equal(studio.threadActivity(sourceThreadId).workflows[0].runId, run.id);

    held.clear();
    for (const thread of threads.values()) {
      if (thread.status !== 'running') continue;
      thread.status = 'completed';
      thread.events.push(
        {type: 'message.delta', turnId: thread.events[0].turnId, textComplete: true, text: 'done'},
        {type: 'turn.completed', turnId: thread.events[0].turnId, status: 'completed'},
      );
    }
    await studio.settled();
    const detail = await studio.runDetail(run.id);
    assert.equal(detail.status, 'completed');
    assert.equal(detail.projectPath, '');
    assert.equal(detail.projectless, true);
    assert.deepEqual(detail.nodes.map((node) => node.model), ['zcode::ecnu-max', 'antigravity::gemini-4-hydrogen', 'zcode::ecnu-max']);
    assert.equal(submitted.filter((body) => body.runId).length, 3);
    assert.ok(submitted.filter((body) => body.runId).every((body) => body.projectPath === undefined && body.workspaceId === workflow.id));

    const rerun = await studio.startRun({workflowId: workflow.id});
    await studio.settled();
    assert.equal((await studio.runDetail(rerun.id)).status, 'completed');
    assert.notEqual(rerun.id, run.id);
    assert.ok(submitted.filter((body) => body.runId).every((body) => body.projectPath === undefined && body.workspaceId === workflow.id));
  } finally {
    await studio.settled().catch(() => {});
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('Dot plans and saves a projectless workflow without a project picker', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-dot-projectless-'));
  const requests = [];
  const plan = '{"title":"无项目计划","goal":"交付","steps":[{"instruction":"完成改动"}]}';
  const transport = async (route, body) => {
    if (route.startsWith('/api/workflow-models')) return {models: [{model: 'zcode::ecnu-max', harness: 'zcode', available: true}]};
    if (route === '/api/projects') return {projects: []};
    if (route === '/api/workflow-tasks') {
      requests.push(body);
      return {request: {threadId: 'dot-thread', state: 'accepted'}};
    }
    if (route.startsWith('/api/threads/')) return {status: 'completed', events: [
      {type: 'user.message', text: requests.at(-1).text},
      {type: 'message.delta', textComplete: true, text: plan},
    ]};
    if (route.startsWith('/api/approvals')) return {approvals: []};
    throw Error('unexpected route ' + route);
  };
  const studio = new WorkflowStudio({directory, transport});
  try {
    const dot = await studio.openDot();
    assert.equal(dot.projectPath, '');
    assert.equal(dot.projectless, true);
    await studio.sendChat({workflowId: dot.id, requestId: 'dot-projectless-1', text: '直接生成', generate: true});
    assert.equal(requests[0].projectPath, undefined);
    assert.equal(requests[0].workspaceId, dot.id);
    assert.doesNotMatch(requests[0].text, /讨论项目：|F:\//);
    const chat = await studio.chat(dot.id);
    assert.ok(chat.plan);
    const applied = await studio.applyDot({workflowId: dot.id, requestId: 'dot-save-projectless-1'});
    assert.equal(applied.projectPath, '');
    assert.equal(applied.projectless, true);
    const duplicate = await studio.applyDot({workflowId: dot.id, requestId: 'dot-save-projectless-2'});
    assert.equal(duplicate.id, applied.id);
  } finally {
    studio.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

// The orchestration read model and the continuation entry Dot uses to pick an
// existing run back up. Both work off the run ledger the scheduler already
// keeps: no second source of truth, no dispatch on read.
function orchestrationGateway({failOrdinal = 2} = {}) {
  const submitted = [];
  const threads = new Map();
  const receipts = new Map();
  const reopened = [];
  const state = {failReceiptOnce: false, hangOrdinal: 0};
  const transport = async (route, body, method = body === undefined ? 'GET' : 'POST') => {
    if (route.startsWith('/api/workflow-models')) return {models: [{model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true}], projects: [{path: 'F:/demo', name: 'demo'}]};
    if (route === '/api/projects') return {projects: [{path: 'F:/demo', name: 'demo'}]};
    if (route === '/api/workflow-tasks') {
      submitted.push(body);
      const ordinal = Number(/当前步骤 (\d+)/.exec(body.text)?.[1] || 0);
      const attempt = submitted.filter((entry) => Number(/当前步骤 (\d+)/.exec(entry.text)?.[1] || 0) === ordinal).length;
      const threadId = `thread-${ordinal}-${attempt}`;
      const status = ordinal === failOrdinal && attempt === 1 ? 'failed' : 'completed';
      const events = [
        {type: 'user.message', text: body.text},
        {type: 'turn.started', turnId: `t${ordinal}-${attempt}`, requestId: body.requestId},
        ...(ordinal === state.hangOrdinal ? [] : [
          {type: 'message.delta', turnId: `t${ordinal}-${attempt}`, itemId: 'm', textComplete: true, text: `NODE${ordinal}_ATTEMPT${attempt}`},
          {type: 'turn.completed', turnId: `t${ordinal}-${attempt}`, status},
          ...(status === 'failed' ? [{type: 'error', turnId: `t${ordinal}-${attempt}`, message: 'fixture failure'}] : []),
        ]),
      ];
      threads.set(threadId, {status: ordinal === state.hangOrdinal ? 'running' : status, events});
      const receipt = {requestId: body.requestId, state: 'accepted', threadId};
      receipts.set(body.requestId, receipt);
      return {request: receipt};
    }
    if (route.startsWith('/api/threads/')) {
      const threadId = decodeURIComponent(route.split('?')[0].split('/')[3]);
      return threads.get(threadId) || {status: 'idle', events: []};
    }
    if (route.startsWith('/api/approvals')) return {approvals: []};
    if (route.startsWith('/api/assistant-tasks/')) {
      const requestId = decodeURIComponent(route.split('/')[3]);
      if (state.failReceiptOnce) { state.failReceiptOnce = false; throw Object.assign(Error('fixture receipt read failed'), {status: 500}); }
      const receipt = receipts.get(requestId);
      if (!receipt) throw Object.assign(Error('未找到此请求的提交记录。'), {status: 404});
      return {request: receipt};
    }
    if (/\/api\/workflow-runs\/[^/]+\/close$/.test(route)) return {closed: true, pending: false, released: true};
    if (/\/api\/workflow-runs\/[^/]+\/reopen$/.test(route)) {
      reopened.push({runId: decodeURIComponent(route.split('/')[4]), keepNodeIds: body?.keepNodeIds || [], resetNodeIds: body?.resetNodeIds || []});
      return {reopened: true, pending: false};
    }
    throw Error('unexpected route ' + route + ' (' + method + ')');
  };
  return {transport, submitted, receipts, reopened, state};
}

function orchestrationDefinition() {
  return {
    title: '三步骤', goal: '交付',
    steps: [
      {id: 'n1', title: '第一步', instruction: '完成第一步', acceptance: '一完成'},
      {id: 'n2', title: '第二步', instruction: '在第一步结果上继续', acceptance: '二完成'},
      {id: 'n3', title: '第三步', instruction: '收尾', acceptance: '三完成'},
    ],
  };
}

async function withOrchestrationStudio(run, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-orchestration-'));
  const gateway = orchestrationGateway(options);
  const studio = new WorkflowStudio({directory, transport: gateway.transport, pollIntervalMs: 5});
  try {
    return await run({studio, gateway});
  } finally {
    try { studio.close(); } catch {}
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

async function settle(studio, runId) {
  for (let index = 0; index < 200; index++) {
    const detail = await studio.runDetail(runId);
    if (['completed', 'failed', 'stopped', 'uncertain'].includes(detail.status)) return detail;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error('run did not settle');
}

test('orchestration locates the blocking step and the same run without dispatching anything', async () => withOrchestrationStudio(async ({studio, gateway}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: orchestrationDefinition()});
  const started = await studio.startRun({workflowId: workflow.id, requestId: 'orch-start-1'});
  const failed = await settle(studio, started.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.permission, 'auto');
  const before = gateway.submitted.length;
  const snapshot = studio.orchestration();
  assert.equal(snapshot.runs.length, 1);
  const [row] = snapshot.runs;
  assert.equal(row.runId, started.id, 'the snapshot names the exact run');
  assert.equal(row.workflowId, workflow.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.active, false);
  assert.deepEqual(row.progress, {done: 1, total: 3});
  assert.deepEqual(row.completedNodeIds, ['n1']);
  assert.equal(row.blocker.nodeId, 'n2');
  assert.equal(row.blocker.ordinal, 2);
  assert.equal(row.blocker.kind, 'failed');
  assert.equal(row.next.nodeId, 'n2');
  assert.equal(row.continuation.action, 'retry');
  assert.equal(row.continuation.runId, started.id);
  assert.equal(row.continuation.nodeId, 'n2');
  assert.equal(row.permission, 'auto');
  assert.equal(row.groups.length, 3);
  assert.equal(row.groups[0].parallel, false);
  assert.deepEqual(row.groups[1].dependsOn, ['n1']);
  assert.equal('nodes' in row, false, 'the snapshot carries no step instructions or outputs');
  assert.equal(gateway.submitted.length, before, 'reading the snapshot must not dispatch work');
}));

test('continuing an existing run resumes at the blocked step without re-running finished steps, and replays one request id', async () => withOrchestrationStudio(async ({studio, gateway}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: orchestrationDefinition()});
  const started = await studio.startRun({workflowId: workflow.id, requestId: 'cont-start-1'});
  const failed = await settle(studio, started.id);
  assert.equal(failed.status, 'failed');
  const firstAttempts = gateway.submitted.filter((entry) => /当前步骤 1/.test(entry.text)).length;
  assert.equal(firstAttempts, 1);

  const continued = await studio.continueRun({runId: failed.id, requestId: 'cont-run-1'});
  assert.equal(continued.id, failed.id);
  assert.equal(continued.permission, 'auto', 'continuation keeps the run permission');
  const done = await settle(studio, failed.id);
  assert.equal(done.status, 'completed');
  assert.equal(gateway.submitted.filter((entry) => /当前步骤 1/.test(entry.text)).length, 1, 'a finished step is never repeated');
  assert.equal(gateway.submitted.filter((entry) => /当前步骤 2/.test(entry.text)).length, 2, 'the blocked step is the one retried');
  assert.deepEqual(gateway.reopened.at(-1)?.keepNodeIds.includes('n1'), true);
  assert.equal(gateway.reopened.at(-1)?.resetNodeIds.includes('n1'), false);

  // A repeated click with the same request id answers with the same run and
  // dispatches nothing, so a retried HTTP call cannot start a second attempt.
  const before = gateway.submitted.length;
  const replayed = await studio.continueRun({runId: failed.id, requestId: 'cont-run-1'});
  assert.equal(replayed.id, failed.id);
  assert.equal(gateway.submitted.length, before);
  // A different request id on a finished run has nothing to continue.
  await assert.rejects(studio.continueRun({runId: failed.id, requestId: 'cont-run-2'}), /已完成/);
}));

test('continuation keeps an uncertain request id and refuses other steps or running workflows', async () => withOrchestrationStudio(async ({studio, gateway}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: orchestrationDefinition()});
  gateway.state.failReceiptOnce = true;
  const started = await studio.startRun({workflowId: workflow.id, requestId: 'unc-start-1'});
  const detail = await settle(studio, started.id);
  // The first step's receipt could not be read, so the run stops without
  // submitting a second time and without closing the run.
  assert.equal(detail.status, 'uncertain');
  const uncertainNode = detail.nodes.find((node) => node.status === 'uncertain');
  assert.ok(uncertainNode);
  const requestIdBefore = uncertainNode.requestId;
  const dispatched = gateway.submitted.length;
  const row = studio.orchestration().runs.find((entry) => entry.runId === started.id);
  assert.equal(row.blocker.kind, 'uncertain');
  assert.equal(row.next.nodeId, uncertainNode.nodeId, 'the next step is the one that stopped the run, not a later pending step');
  assert.equal(row.continuation.action, 'retry');
  assert.equal(row.continuation.keepsRequestId, true);
  assert.deepEqual(row.uncertainNodeIds, [uncertainNode.nodeId]);

  // Wrong step: a continuation may only resume the step that stopped the run.
  await assert.rejects(studio.continueRun({runId: started.id, requestId: 'unc-run-1', nodeId: 'n3'}), /只能从当前阻塞步骤继续/);
  assert.equal(gateway.submitted.length, dispatched);

  const continued = await studio.continueRun({runId: started.id, requestId: 'unc-run-2'});
  assert.equal(continued.id, started.id);
  const done = await settle(studio, started.id);
  assert.equal(done.status, 'completed');
  // The uncertain step kept its request id, so continuing reuses that id for its
  // single submission instead of burning a new one; only the later steps follow.
  assert.equal(done.nodes[0].requestId, requestIdBefore);
  assert.equal(gateway.submitted.length, dispatched + 3, 'the uncertain step is submitted once, then the later steps');
  const firstSubmit = gateway.submitted.find((entry) => /当前步骤 1/.test(entry.text));
  assert.equal(firstSubmit.requestId, requestIdBefore, 'the preserved request id is the one submitted');
  assert.equal(gateway.submitted.filter((entry) => /当前步骤 1/.test(entry.text)).length, 1);
}, {failOrdinal: 0}));

test('a stopped run continues from the step it paused on and keeps its permission', async () => withOrchestrationStudio(async ({studio, gateway}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: orchestrationDefinition()});
  // Step 2 never reports a completed turn, so the run is still executing when
  // the user stops it: step 1 is done, step 2 is the paused one, step 3 skipped.
  gateway.state.hangOrdinal = 2;
  const started = await studio.startRun({workflowId: workflow.id, requestId: 'pause-start-1', permission: 'full'});
  for (let index = 0; index < 200; index++) {
    const detail = await studio.runDetail(started.id);
    if (detail.nodes.find((node) => node.nodeId === 'n2')?.status === 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await studio.stopRun(started.id);
  const stopped = await settle(studio, started.id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.nodes[0].status, 'completed');
  // The stop request settles the ledger before the loop promise ends; a
  // continuation offered mid-wind-down would race the scheduler, so wait for it.
  await studio.settled();
  const row = studio.orchestration().runs.find((entry) => entry.runId === started.id);
  assert.equal(row.blocker.nodeId, 'n2');
  assert.equal(row.blocker.kind, 'stopped');
  assert.equal(row.next.nodeId, 'n2');
  assert.equal(row.continuation.action, 'retry');
  assert.equal(row.permission, 'full', 'a paused run keeps the authorization it was started with');
  const dispatched = gateway.submitted.filter((entry) => /当前步骤 1/.test(entry.text)).length;
  assert.equal(dispatched, 1);

  gateway.state.hangOrdinal = 0;
  const continued = await studio.continueRun({runId: stopped.id, requestId: 'pause-run-1'});
  assert.equal(continued.permission, 'full', 'continuing never widens or narrows permission');
  const done = await settle(studio, stopped.id);
  assert.equal(done.status, 'completed');
  assert.equal(gateway.submitted.filter((entry) => /当前步骤 1/.test(entry.text)).length, 1, 'the completed step stays finished');
  assert.equal(done.permission, 'full');
}));

test('orchestration reports a running workflow as not continuable and a finished one as done', async () => withOrchestrationStudio(async ({studio, gateway}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: orchestrationDefinition()});
  const started = await studio.startRun({workflowId: workflow.id, requestId: 'live-start-1'});
  // While the scheduler owns the run, Dot must not offer a continuation entry.
  const live = studio.orchestration().runs.find((entry) => entry.runId === started.id)
    || studio.orchestration().runs[0];
  if (live) {
    assert.equal(live.continuation.action, 'none');
    assert.equal(live.active || live.status === 'running', true);
    if (live.active) await assert.rejects(studio.continueRun({runId: started.id, requestId: 'live-run-1'}), /正在执行|不需要接续/);
  }
  const done = await settle(studio, started.id);
  assert.equal(done.status, 'completed');
  const finished = studio.orchestration().runs.filter((entry) => entry.runId === started.id);
  assert.equal(finished.length, 0, 'a completed run is not listed as something to continue');
  assert.ok(gateway.submitted.length >= 3);
}, {failOrdinal: 0}));
