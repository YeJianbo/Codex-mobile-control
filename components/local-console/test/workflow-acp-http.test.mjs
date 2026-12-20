// Isolated HTTP fixture for the WorkflowStudio <-> gateway ACP wiring.
//
// A real `http.createServer` plays the gateway and answers the exact routes the
// studio calls, so the transport boundary (URL, method, body, error shape) is
// exercised, not a mocked function. The catalog payload copies the shape
// `/api/workflow-models` actually produces: native AGY CLI entries unchanged,
// ACP entries under `antigravity::acp/<id>` with the `agyAcp` capability block.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {WorkflowStudio} from '../src/workflow-studio.mjs';

const ACP_HYDROGEN = 'antigravity::acp/gemini-4-hydrogen';
const CLI_HYDROGEN = 'antigravity::gemini-4-hydrogen';

// Mirrors withWorkflowAgyAcp(): the CLI entry keeps `antigravity::<id>`; the ACP
// entry is a separate dispatch id with its own label, transport and effort list.
function modelCatalog() {
  return {
    models: [
      {
        model: CLI_HYDROGEN, displayName: 'Gemini 4 Hydrogen',
        harness: 'antigravity', executor: 'gateway', available: true,
        supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
        defaultReasoningEffort: 'medium',
      },
      {
        model: ACP_HYDROGEN, displayName: 'Gemini 4 Hydrogen · ACP',
        harness: 'antigravity', executor: 'gateway', transport: 'acp',
        providerId: 'antigravity-acp', providerName: 'Antigravity ACP', available: true,
        supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
        defaultReasoningEffort: 'medium', supportsPlan: true,
      },
      {
        model: 'zcode::ecnu-max', displayName: 'ECNU Max',
        harness: 'zcode', available: true,
        supportedReasoningEfforts: [{reasoningEffort: 'high'}], defaultReasoningEffort: 'high',
      },
    ],
    projects: [{path: 'F:/demo', name: 'demo'}],
    defaults: {
      coordinator: {id: CLI_HYDROGEN},
      executor: {id: 'zcode::ecnu-max'},
    },
    agyAcp: {available: true, reason: '', supportsPlan: true, supportsResume: true},
  };
}

function fakeGateway({catalog = modelCatalog(), turnState = 'completed'} = {}) {
  const calls = [];
  const threads = new Map();
  const receipts = new Map();
  // Mutable catalog so a test can model ACP disappearing mid-session.
  const state = {catalog};
  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({method: request.method, path: url.pathname, query: url.search, body});
      const json = (value, status = 200) => {
        response.writeHead(status, {'Content-Type': 'application/json'});
        response.end(JSON.stringify(value));
      };
      const current = state.catalog;
      if (url.pathname === '/api/workflow-models') return json(current);
      if (url.pathname === '/api/subagents/models') return json({error: 'workflow page must not use this'}, 500);
      if (url.pathname === '/api/projects') return json({projects: current.projects});
      if (url.pathname === '/api/workflow-tasks') {
        const requestId = body.requestId;
        const threadId = `antigravity-${requestId.slice(-6)}`;
        threads.set(threadId, {
          status: turnState,
          events: [
            {type: 'user.message', text: body.text},
            {type: 'turn.started', turnId: 't1', requestId},
            {type: 'message.delta', turnId: 't1', itemId: 'm', textComplete: true, text: 'BIRCH'},
            {type: 'turn.completed', turnId: 't1', status: turnState},
          ],
        });
        receipts.set(requestId, {requestId, state: 'accepted', threadId});
        return json({request: {requestId, state: 'accepted', threadId}}, 202);
      }
      if (url.pathname.startsWith('/api/threads/')) {
        const threadId = decodeURIComponent(url.pathname.split('/')[3]);
        return json(threads.get(threadId) || {status: 'idle', events: []});
      }
      if (url.pathname === '/api/approvals') return json({approvals: []});
      if (url.pathname.startsWith('/api/assistant-tasks/')) {
        const requestId = decodeURIComponent(url.pathname.split('/')[3]);
        const receipt = receipts.get(requestId);
        return receipt ? json({request: receipt}) : json({error: '未找到此请求的提交记录。'}, 404);
      }
      if (url.pathname.includes('/interrupt')) return json({ok: true});
      return json({error: 'unexpected ' + url.pathname}, 500);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${server.address().port}`,
    calls,
    setCatalog: (value) => { state.catalog = value; },
    close: () => new Promise((done) => server.close(done)),
  })));
}

// Mirrors the console's own request helper: origin-relative path, JSON body,
// and an Error carrying the HTTP status.
function transportFor(gateway) {
  return async (route, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(new URL(route, gateway.origin), {
      method,
      headers: body === undefined ? {} : {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(Error(value.error || `HTTP ${response.status}`), {status: response.status});
    return value;
  };
}

async function withStudio(run, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-acp-'));
  const gateway = await fakeGateway(options);
  const studio = new WorkflowStudio({directory, transport: transportFor(gateway)});
  try {
    return await run({studio, gateway});
  } finally {
    studio.close();
    await gateway.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

function taskBodies(gateway) {
  return gateway.calls.filter((call) => call.path === '/api/workflow-tasks').map((call) => call.body);
}

test('the studio reads /api/workflow-models and keeps CLI as the default', () => withStudio(async ({studio, gateway}) => {
  const catalog = await studio.catalog(false);
  assert.equal(gateway.calls.filter((call) => call.path === '/api/subagents/models').length, 0);
  assert.equal(gateway.calls.filter((call) => call.path === '/api/workflow-models').length, 1);
  // Defaults stay native CLI even though an ACP entry exists.
  assert.equal(catalog.defaults.coordinator.id, CLI_HYDROGEN);
  assert.equal(catalog.defaults.coordinator.transport, 'cli');
  assert.equal(catalog.defaults.executor.id, 'zcode::ecnu-max');
  // Both AGY bindings are listed and distinguishable.
  const acp = catalog.models.find((model) => model.id === ACP_HYDROGEN);
  const cli = catalog.models.find((model) => model.id === CLI_HYDROGEN);
  assert.equal(acp.transport, 'acp');
  assert.equal(acp.supportsPlan, true);
  assert.equal(acp.label, 'Gemini 4 Hydrogen · ACP');
  assert.equal(cli.transport, 'cli');
  // The ACP capability block is passed through, not recomputed.
  assert.deepEqual(catalog.agyAcp, {available: true, reason: '', supportsPlan: true, supportsResume: true, reported: true});
  // Vendor effort levels survive unchanged for both bindings.
  assert.deepEqual(acp.efforts, ['low', 'medium', 'high']);
  assert.deepEqual(cli.efforts, ['low', 'medium', 'high']);
  assert.equal(acp.defaultEffort, 'medium');
}));

test('a CLI coordinator and an ACP coordinator each send mode:plan on the first turn', () => withStudio(async ({studio, gateway}) => {
  const cli = await studio.create({projectPath: 'F:/demo', coordinatorModel: CLI_HYDROGEN});
  await studio.sendChat({workflowId: cli.id, requestId: 'wf-cli-0001', text: '用 CLI 规划'});
  const acp = await studio.create({projectPath: 'F:/demo', coordinatorModel: ACP_HYDROGEN});
  await studio.sendChat({workflowId: acp.id, requestId: 'wf-acp-0001', text: '用 ACP 规划'});

  const bodies = taskBodies(gateway);
  const cliBody = bodies.find((body) => body.requestId === 'wf-cli-0001');
  const acpBody = bodies.find((body) => body.requestId === 'wf-acp-0001');
  // CLI keeps its native id and the existing plan-agent rule.
  assert.equal(cliBody.model, CLI_HYDROGEN);
  assert.equal(cliBody.mode, 'plan');
  // ACP is addressed only by its explicit prefix and keeps the vendor effort.
  assert.equal(acpBody.model, ACP_HYDROGEN);
  assert.equal(acpBody.mode, 'plan');
  assert.equal(acpBody.effort, 'medium');
  assert.equal(acpBody.threadId, undefined);
}));

function noPlanCatalog() {
  const catalog = modelCatalog();
  catalog.models = catalog.models.map((model) => model.model === ACP_HYDROGEN ? {...model, supportsPlan: false} : model);
  catalog.agyAcp = {available: true, reason: '', supportsPlan: false, supportsResume: true};
  return catalog;
}

test('an ACP entry that does not declare supportsPlan sends no mode', () => {
  const catalog = noPlanCatalog();
  return withStudio(async ({studio, gateway}) => {
    const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: ACP_HYDROGEN});
    const result = await studio.sendChat({workflowId: created.id, requestId: 'wf-acp-noplan', text: '不需要规划模式'});
    const body = taskBodies(gateway).at(-1);
    assert.equal('mode' in body, false);
    assert.equal(result.supportsPlan, false);
    assert.equal(result.mode, '');
    assert.equal(result.transport, 'acp');
  }, {catalog});
});

function unknownCapabilityCatalog() {
  const catalog = modelCatalog();
  // The entry declares no supportsPlan and the transport block carries no
  // booleans: availability is known, the plan/resume capabilities are not.
  catalog.models = catalog.models.map((model) => {
    if (model.model !== ACP_HYDROGEN) return model;
    const {supportsPlan, ...rest} = model;
    return rest;
  });
  catalog.agyAcp = {available: true, reason: ''};
  return catalog;
}

test('unknown plan/resume capability is reported as unknown and sends no mode', () => {
  const catalog = unknownCapabilityCatalog();
  return withStudio(async ({studio, gateway}) => {
    const read = await studio.catalog(false);
    assert.equal(read.agyAcp.reported, false, 'missing booleans must stay unknown');
    const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: ACP_HYDROGEN});
    const result = await studio.sendChat({workflowId: created.id, requestId: 'wf-acp-unknown', text: '能力未知'});
    assert.equal(result.transport, 'acp');
    assert.equal(result.mode, '');
    assert.equal(result.supportsPlan, false);
    assert.equal('mode' in taskBodies(gateway).at(-1), false, 'unknown capability must not guess plan mode');
  }, {catalog});
});

function unavailableCatalog() {
  const catalog = modelCatalog();
  catalog.models = catalog.models.filter((model) => model.model !== ACP_HYDROGEN);
  catalog.agyAcp = {available: false, reason: 'agy acp 未安装', supportsPlan: false, supportsResume: false};
  return catalog;
}

test('an unavailable ACP transport is reported and never replaced by the CLI', () => {
  const catalog = unavailableCatalog();
  return withStudio(async ({studio, gateway}) => {
    const read = await studio.catalog(false);
    assert.equal(read.agyAcp.available, false);
    assert.equal(read.agyAcp.reason, 'agy acp 未安装');
    assert.equal(read.models.some((model) => model.transport === 'acp'), false);
    // A workflow explicitly bound to an ACP id cannot be created: no CLI swap.
    await assert.rejects(
      studio.create({projectPath: 'F:/demo', coordinatorModel: ACP_HYDROGEN}),
      /ACP|不在当前目录/,
    );
    assert.equal(gateway.calls.some((call) => call.path === '/api/workflow-tasks'), false);
  }, {catalog});
});

test('an existing ACP planning session is not resent when ACP goes away', () => withStudio(async ({studio, gateway}) => {
  const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: ACP_HYDROGEN});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-acp-first', text: '第一轮'});
  gateway.setCatalog(unavailableCatalog());
  await assert.rejects(
    studio.sendChat({workflowId: created.id, requestId: 'wf-acp-second', text: '第二轮'}),
    /AGY ACP 当前不可用/,
  );
  assert.equal(taskBodies(gateway).length, 1, 'the unavailable transport must not fall back to the CLI');
}));

test('switching an existing session between CLI and ACP asks for a new planning session', () => withStudio(async ({studio}) => {
  const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: CLI_HYDROGEN});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-cli-session', text: '开始 CLI 会话'});
  assert.throws(
    () => studio.save({id: created.id, coordinatorModel: ACP_HYDROGEN}),
    /AGY CLI 与 ACP 之间不能共用/,
  );
  // Same transport, different model id is still the existing (non-transport) error.
  assert.throws(
    () => studio.save({id: created.id, coordinatorModel: 'antigravity::gemini-4-neon'}),
    /换模型请先“重新开始规划”/,
  );
}));

test('generate with new text on an existing session keeps the text', () => withStudio(async ({studio, gateway}) => {
  const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: CLI_HYDROGEN});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-session-open', text: '第一轮需求'});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-generate-text', text: '补充：只改导航栏', generate: true});
  const second = taskBodies(gateway).at(-1);
  assert.notEqual(second.threadId, undefined, 'must continue the existing thread');
  assert.match(second.text, /补充：只改导航栏/);
  assert.match(second.text, /只输出一个 JSON 对象/);
  assert.ok(second.text.indexOf('补充：只改导航栏') < second.text.indexOf('只输出一个 JSON 对象'));
}));

test('generate with no text on an existing session sends only the directive', () => withStudio(async ({studio, gateway}) => {
  const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: CLI_HYDROGEN});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-session-open-2', text: '第一轮需求'});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-generate-only', generate: true});
  const second = taskBodies(gateway).at(-1);
  assert.match(second.text, /^请现在根据当前对话生成工作流/);
  assert.equal(second.text.includes('第一轮需求'), false, 'the new turn must not replay older user text');
  assert.notEqual(second.threadId, undefined);
}));

test('the first turn still carries the user text and the directive together', () => withStudio(async ({studio, gateway}) => {
  const created = await studio.create({projectPath: 'F:/demo', coordinatorModel: CLI_HYDROGEN});
  await studio.sendChat({workflowId: created.id, requestId: 'wf-first-both', text: '第一轮就生成', generate: true});
  const body = taskBodies(gateway)[0];
  assert.match(body.text, /第一轮就生成/);
  assert.match(body.text, /只输出一个 JSON 对象/);
  assert.equal(body.threadId, undefined);
}));

test('an ACP step keeps the vendor effort and the explicit ACP id at execution', () => withStudio(async ({studio, gateway}) => {
  const created = await studio.create({
    projectPath: 'F:/demo',
    coordinatorModel: CLI_HYDROGEN,
    executorModel: ACP_HYDROGEN,
    definition: {title: 'ACP 执行', steps: [
      {id: 's1', title: 'ACP 步骤', instruction: '做一件事', model: ACP_HYDROGEN, effort: 'high'},
    ]},
  });
  const run = await studio.startRun({workflowId: created.id});
  assert.equal(run.status, 'running');
  // startRun returns before the first dispatch; wait for the step to be submitted.
  let body;
  for (let index = 0; index < 80 && !body; index++) {
    body = taskBodies(gateway).find((item) => item !== undefined && item.model === ACP_HYDROGEN);
    if (!body) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(body, 'the run must dispatch the ACP id, not a CLI rewrite');
  assert.equal(body.effort, 'high');
  assert.equal(body.mode, undefined, 'execution steps are not planning turns');
  // Let the polling loop settle so the fixture closes cleanly.
  for (let index = 0; index < 80; index++) {
    const detail = await studio.runDetail(run.id);
    if (detail.status === 'completed') return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}));
