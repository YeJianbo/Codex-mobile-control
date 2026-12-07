import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorkflowStudio, extractPlanJson, normalizeDefinition} from '../src/workflow-studio.mjs';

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
    if (route.startsWith('/api/subagents/models')) return {models: [
      {model: 'antigravity::gemini-4-hydrogen', displayName: 'Gemini', harness: 'antigravity', available: true, defaultReasoningEffort: 'high'},
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true, defaultReasoningEffort: 'medium'},
      {model: 'antigravity::desktop/Gemini', displayName: 'Desktop', harness: 'antigravity', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo', trusted: true}]};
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
    if (route.startsWith('/api/subagents/models')) return {models: [
      {model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true},
    ]};
    if (route === '/api/projects') return {projects: [{id: 'p1', name: 'demo', path: 'F:/demo'}]};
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
