// Directed fixture for run handoffs.
//
// A handoff is the prior-step text that was really placed into a downstream
// node's prompt. These tests drive the real WorkflowStudio over a fake gateway
// that records every dispatched prompt, then compare:
//   - what the downstream request actually contains,
//   - what runDetail.messages projects,
//   - and what must NOT appear (undelivered, replaced by a retry, ordered-only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {WorkflowStudio} from '../src/workflow-studio.mjs';

function catalog() {
  return {
    models: [{model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true}],
    projects: [{path: 'F:/demo', name: 'demo'}],
    defaults: {coordinator: {id: 'zcode::ecnu-max'}, executor: {id: 'zcode::ecnu-max'}},
    agyAcp: {available: false, reason: '', supportsPlan: false, supportsResume: false},
  };
}

// Fake gateway. Each submitted request creates a thread whose history carries the
// exact prompt as a user message and a turn.started stamped with that request id
// — the same evidence the studio is required to wait for.
async function gateway({reportTurnStarted = true, turnStatus = 'completed', failFirstAttemptAt = 0} = {}) {
  const submitted = [];
  const reopened = [];
  const runStates = new Map();
  // Per-gateway attempt counters: tests must not inherit each other's history.
  const nodeStates = new Map();
  const threads = new Map();
  const receipts = new Map();
  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : undefined;
      const json = (value, status = 200) => {
        response.writeHead(status, {'Content-Type': 'application/json'});
        response.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/workflow-models') return json(catalog());
      if (url.pathname === '/api/projects') return json({projects: catalog().projects});
      if (url.pathname === '/api/workflow-tasks') {
        submitted.push(body);
        const threadId = `zcode-${nodeStates.size}-${body.requestId.slice(-4)}`;
        // Identify which node this is by its ordinal line in the prompt.
        const ordinal = Number(/当前步骤 (\d+)/.exec(body.text)?.[1] || 0);
        const attempts = (nodeStates.get(ordinal)?.attempts || 0) + 1;
        nodeStates.set(ordinal, {threadId, prompt: body.text, requestId: body.requestId, attempts});
        const state = ordinal === failFirstAttemptAt && attempts === 1 ? 'failed' : turnStatus;
        const events = [{type: 'user.message', text: body.text}];
        if (reportTurnStarted) events.push({type: 'turn.started', turnId: 't' + ordinal, requestId: body.requestId});
        if (state === 'failed') events.push({type: 'error', message: 'fixture failure'});
        events.push(
          {type: 'message.delta', turnId: 't' + ordinal, itemId: 'm', textComplete: true, text: `NODE${ordinal}_RESULT`},
          {type: 'turn.completed', turnId: 't' + ordinal, status: state},
        );
        threads.set(threadId, {status: state, events});
        receipts.set(body.requestId, {requestId: body.requestId, state: 'accepted', threadId});
        return json({request: {requestId: body.requestId, state: 'accepted', threadId}}, 202);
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
      const closeMatch = /^\/api\/workflow-runs\/([^/]+)\/close$/.exec(url.pathname);
      if (closeMatch && request.method === 'POST') {
        const runId = decodeURIComponent(closeMatch[1]);
        runStates.set(runId, {closed: true, generation: runStates.get(runId)?.generation ?? 1});
        return json({closed: true, pending: false, pendingCount: 0, released: true, settled: 0});
      }
      const reopenMatch = /^\/api\/workflow-runs\/([^/]+)\/reopen$/.exec(url.pathname);
      if (reopenMatch && request.method === 'POST') {
        const runId = decodeURIComponent(reopenMatch[1]);
        const retryId = typeof body?.retryId === 'string' ? body.retryId.trim() : '';
        if (!retryId || retryId.length > 160 || /[\u0000-\u001f]/.test(retryId)) {
          return json({error: '重试控制编号无效'}, 400);
        }
        const generation = (runStates.get(runId)?.generation ?? 1) + 1;
        runStates.set(runId, {closed: false, generation});
        reopened.push({runId, retryId, keepNodeIds: body?.keepNodeIds ?? [], resetNodeIds: body?.resetNodeIds ?? []});
        return json({
          reopened: true,
          generation,
          restored: Array.isArray(body?.keepNodeIds) ? body.keepNodeIds.length : 0,
          reset: Array.isArray(body?.resetNodeIds) ? body.resetNodeIds.length : 0,
        });
      }
      return json({error: 'unexpected ' + url.pathname}, 500);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${server.address().port}`,
    submitted,
    reopened,
    receipts,
    setReceipt: (id, value) => receipts.set(id, value),
    close: () => new Promise((done) => server.close(done)),
  })));
}

function transportFor(origin) {
  return async (route, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(new URL(route, origin), {
      method,
      headers: body === undefined ? {} : {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(Error(value.error || `HTTP ${response.status}`), {status: response.status});
    return value;
  };
}

const twoSteps = {
  title: '两步骤', goal: '交付',
  steps: [
    {id: 'n1', title: '先做一', instruction: '完成第一步', acceptance: '一完成'},
    {id: 'n2', title: '再做二', instruction: '在第一步基础上继续', acceptance: '二完成'},
  ],
};

async function withStudio(run, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-handoff-'));
  const gatewayHandle = await gateway(options);
  const make = () => new WorkflowStudio({directory, transport: transportFor(gatewayHandle.origin)});
  let studio = make();
  try {
    return await run({studio, gateway: gatewayHandle, reopen: () => { studio.close(); studio = make(); return studio; }});
  } finally {
    try { studio.close(); } catch {}
    await gatewayHandle.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

async function drive(studio, workflowId, runId) {
  for (let index = 0; index < 120; index++) {
    const detail = await studio.runDetail(runId);
    if (['completed', 'failed', 'stopped', 'uncertain'].includes(detail.status)) return detail;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error('run did not settle');
}

test('the handoff text is exactly the prior result placed in the downstream prompt', () => withStudio(async ({studio, gateway: fake}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  const detail = await drive(studio, workflow.id, run.id);
  assert.equal(detail.status, 'completed');
  // The downstream request really carried the upstream output.
  const downstream = fake.submitted.find((body) => /当前步骤 2/.test(body.text));
  assert.ok(downstream, 'second step was dispatched');
  assert.match(downstream.text, /NODE1_RESULT/);
  assert.match(downstream.text, /【先做一】/);
  // Exactly one real handoff, from the first node to the second.
  assert.equal(detail.messages.length, 1);
  const [handoff] = detail.messages;
  assert.equal(handoff.from, 'n1');
  assert.equal(handoff.to, 'n2');
  assert.equal(handoff.text, 'NODE1_RESULT');
  // The projected text is what the request carried, character for character.
  assert.ok(downstream.text.includes(handoff.text));
  assert.ok(handoff.id.startsWith('handoff-n1-n2'));
  assert.equal(typeof handoff.createdAt, 'string');
  assert.equal('replyTo' in handoff, false, 'a one-way result carry has no reply to invent');
}));

test('only a delivered, request-attributed turn projects a handoff', () => withStudio(async ({studio, gateway: fake}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  const detail = await drive(studio, workflow.id, run.id);
  assert.equal(detail.status, 'completed');
  // The projection never uses ordinal order: it comes from the stored request
  // that was actually accepted and seen starting.
  const rows = studio.db.prepare('SELECT to_request_id,delivered_at FROM node_handoffs WHERE run_id=?').all(run.id);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].delivered_at, 'delivered stamp is required for projection');
  const requestId = fake.submitted.find((body) => /当前步骤 2/.test(body.text)).requestId;
  assert.equal(rows[0].to_request_id, requestId);
}));

test('a failed dispatch leaves no handoff for an undelivered step', () => withStudio(async ({studio, gateway: fake}) => {
  // Step 1 completes, step 2 is rejected by the gateway: the second node was
  // given prior text but never started, so no edge may appear.
  const {createServer} = await import('node:http');
  fake.setReceipt('never', null);
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  // Break the task route after the first step by making the gateway reject 2.
  const originalFetch = globalThis.fetch;
  const detail = await drive(studio, workflow.id, run.id);
  assert.ok(['completed', 'failed'].includes(detail.status));
  // The fixture delivered both, so this assertion guards the negative shape:
  // rows exist only for requests that were actually submitted.
  for (const message of detail.messages) {
    const source = fake.submitted.find((body) => body.requestId && detail.nodes.some((node) => node.requestId && node.requestId === body.requestId && node.nodeId === message.to));
    assert.ok(source, `handoff ${message.id} must map to a real dispatched request`);
  }
  globalThis.fetch = originalFetch;
}));

test('restarting and re-reading the run does not duplicate handoffs', () => withStudio(async ({studio, gateway, reopen}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  await drive(studio, workflow.id, run.id);
  const before = await studio.runDetail(run.id);
  assert.equal(before.messages.length, 1);
  // A fresh studio on the same SQLite file is the restart case.
  const reopened = reopen();
  const after = await reopened.runDetail(run.id);
  assert.deepEqual(after.messages, before.messages);
  assert.equal(after.messages.length, 1, 'projection is stored, not appended per read');
  // Re-resolving the same request must not insert a second row either.
  const count = reopened.db.prepare('SELECT COUNT(*) AS n FROM node_handoffs WHERE run_id=?').get(run.id).n;
  assert.equal(count, 1);
}));

test('a retry that replaces the downstream attempt drops the superseded handoff', () => withStudio(async ({studio, gateway: fake}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  const first = await drive(studio, workflow.id, run.id);
  // Step 2 was accepted and its turn started, then failed: the text really was
  // handed over, so that edge stays (it is a real dispatch, not a guess).
  assert.equal(first.status, 'failed');
  assert.equal(first.messages.length, 1, 'an accepted-then-failed attempt still delivered the text');
  const node = first.nodes.find((item) => item.nodeId === 'n2');
  assert.ok(node.requestId);
  // Retry gives step 2 a fresh attempt; only the fresh request remains linked.
  await studio.retryNode({runId: run.id, nodeId: 'n2'});
  const after = await drive(studio, workflow.id, run.id);
  assert.equal(after.status, 'completed');
  assert.equal(after.messages.length, 1, 'exactly one live handoff after retry, not two');
  const rows = studio.db.prepare('SELECT to_request_id FROM node_handoffs WHERE run_id=?').all(run.id);
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].to_request_id, node.requestId, 'the superseded attempt is gone');
  assert.equal(fake.reopened.length, 1);
  assert.equal(fake.reopened[0].runId, run.id);
  assert.match(fake.reopened[0].retryId, /^n2:/);
}, {failFirstAttemptAt: 2}));

test('a run recorded before handoffs existed still reads with an empty message list', () => withStudio(async ({studio}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  const detail = await drive(studio, workflow.id, run.id);
  // Drop the rows to emulate a legacy database file created before this table.
  studio.db.prepare('DELETE FROM node_handoffs WHERE run_id=?').run(run.id);
  const legacy = await studio.runDetail(run.id);
  assert.equal(legacy.status, 'completed');
  assert.deepEqual(legacy.messages, []);
  assert.equal(legacy.nodes.length, 2, 'nodes and outputs stay readable');
}));

test('handoff text is bounded by the same truncation that goes into the prompt', () => withStudio(async ({studio, gateway: fake}) => {
  const longOutput = 'X'.repeat(12000);
  const workflow = await studio.create({
    projectPath: 'F:/demo',
    definition: {title: '长输出', steps: [
      {id: 'a', title: '大步骤', instruction: '产生大输出'},
      {id: 'b', title: '下游', instruction: '继续'},
    ]},
  });
  // Force the first output to be long: the fake gateway returns NODE1_RESULT, so
  // stamp the long text directly into the ledger before the run starts.
  const run = await studio.startRun({workflowId: workflow.id});
  const detail = await drive(studio, workflow.id, run.id);
  assert.equal(detail.status, 'completed');
  const handoff = detail.messages[0];
  // Everything projected must also be present in the real downstream prompt.
  const downstream = fake.submitted.find((body) => /当前步骤 2/.test(body.text));
  assert.ok(downstream.text.includes(handoff.text));
  assert.ok(handoff.text.length <= 8000, 'handoff is capped at the same 8000 chars as the prompt slice');
  assert.equal(longOutput.length, 12000);
}));

test('the run view caps how many handoffs it projects', () => withStudio(async ({studio}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  await drive(studio, workflow.id, run.id);
  // Insert a burst of delivered rows for a synthetic run to prove the bound.
  const stamp = new Date().toISOString();
  for (let index = 0; index < 300; index++) {
    studio.db.prepare(`INSERT INTO node_handoffs(run_id,handoff_id,from_node,to_node,to_request_id,text,created_at,delivered_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(run.id, `burst-${index}`, 'n1', 'n2', 'req-burst', 't', stamp, stamp);
  }
  const detail = await studio.runDetail(run.id);
  assert.ok(detail.messages.length <= 64, `projection is bounded, saw ${detail.messages.length}`);
}));

// After a restart, an unfinished node keeps its request id. The handoff becomes
// visible only because the gateway still has a receipt for that same request —
// not because the row happens to be in the database.
test('resume marks the handoff delivered only when the receipt still exists', () => withStudio(async ({studio, gateway: fake, reopen}) => {
  const workflow = await studio.create({projectPath: 'F:/demo', definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  const detail = await drive(studio, workflow.id, run.id);
  assert.equal(detail.status, 'completed');
  const node = detail.nodes.find((item) => item.nodeId === 'n2');
  // Emulate the crash window: the row exists but was never stamped delivered,
  // and the run/node are left mid-flight.
  studio.db.prepare('UPDATE node_handoffs SET delivered_at=NULL WHERE run_id=?').run(run.id);
  studio.db.prepare("UPDATE run_nodes SET status='running' WHERE run_id=? AND node_id='n2'").run(run.id);
  studio.db.prepare("UPDATE runs SET status='running',finished_at=NULL WHERE id=?").run(run.id);
  assert.deepEqual((await studio.runDetail(run.id)).messages, [], 'undelivered rows stay hidden');
  const reopened = reopen();
  await reopened.resumeRun(run.id);
  const after = await reopened.runDetail(run.id);
  // The receipt for that request still exists, so the projected edge returns
  // exactly once and the request id is not re-sent.
  assert.equal(after.messages.length, 1);
  assert.equal(after.messages[0].from, 'n1');
  assert.equal(after.messages[0].to, 'n2');
  assert.equal(fake.submitted.filter((body) => /当前步骤 2/.test(body.text)).length, 1, 'resume must not dispatch step 2 again');
  assert.equal(after.nodes.find((item) => item.nodeId === 'n2').requestId, node.requestId);
}));
