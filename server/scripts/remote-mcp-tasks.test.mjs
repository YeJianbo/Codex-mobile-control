// Remote-MCP delegated task list: the local-admin management projection over
// the durable CrossHarnessTasks rows. Fixture-only: a fake port drives task
// state (running/completed) without any real session, credential or Gemini
// call. Run after `tsc` emits dist (same convention as huddle-agent-bus).
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import Fastify from 'fastify';
import {CrossHarnessTasks, boundedTaskTitle} from '../dist/services/crossHarnessTasks.js';
import {geminiRemoteParentPrefix, geminiWorkspacePolicy} from '../dist/services/subagentPolicy.js';
import {registerHuddleRoutes} from '../dist/routes/huddle.js';
import {createGeminiSubagentMcp} from '../dist/services/geminiSubagentMcp.js';

const home = mkdtempSync(path.join(tmpdir(), 'remote-mcp-tasks-'));
const project = path.join(home, 'project');
mkdirSync(project, {recursive: true});
const file = path.join(home, 'tasks.sqlite');
const receipts = new Map(), histories = new Map();
let sends = 0;
const port = {
  submit: async (command) => {
    sends++;
    const child = command.threadId || `child-${sends}`;
    receipts.set(command.requestId, {state: 'accepted', threadId: child});
    histories.set(child, [{type: 'turn.started', threadId: child, turnId: `turn-${sends}`, requestId: command.requestId, createdAt: new Date(Date.now() + 10).toISOString()}]);
  },
  receipt: async (id) => receipts.get(id),
  requestThread: (id) => [...histories].find(([, events]) => events.some((event) => event.requestId === id))?.[0],
  events: async (id) => histories.get(id) || [],
  running: () => false,
  interrupt: async () => {},
  relate: () => {},
  allowsUnattributedStart: () => true,
  // Fixture shortcut: every parent gets the Gemini workspace policy.
  policy: async (_parentId, projectPath) => geminiWorkspacePolicy(projectPath),
};
const tasks = new CrossHarnessTasks(file, port);
test.after(() => { tasks.close(); rmSync(home, {recursive: true, force: true}); });
const waitSends = async (n) => { for (let i = 0; i < 200 && sends < n; i++) await new Promise((resolve) => setTimeout(resolve, 10)); };
const opts = {acceptEarly: true, notifyParent: false};

const runningTask = await tasks.create({id: randomUUID(), parentId: geminiRemoteParentPrefix + 'a'.repeat(64), projectPath: project, model: 'zcode::ecnu-max', effort: 'high', text: 'check fields', name: '  check   fields\nnow  '}, opts);
await waitSends(1);
const doneTask = await tasks.create({id: randomUUID(), parentId: geminiRemoteParentPrefix + 'b'.repeat(64), projectPath: project, model: 'pi::muse', text: 'long task ' + 'x'.repeat(200), name: boundedTaskTitle('long task ' + 'x'.repeat(200))}, opts);
await waitSends(2);
const runningSnap = await tasks.inspect(runningTask.id);
const doneSnap = await tasks.inspect(doneTask.id);
histories.get(doneSnap.childId).push(
  {type: 'message.delta', threadId: doneSnap.childId, turnId: 'turn-2', itemId: 'answer', text: 'ok', textComplete: true, createdAt: new Date(Date.now() + 20).toISOString()},
  {type: 'turn.completed', threadId: doneSnap.childId, turnId: 'turn-2', status: 'completed', createdAt: new Date(Date.now() + 21).toISOString()},
);
const localTask = await tasks.create({id: randomUUID(), parentId: 'parent-local', projectPath: project, model: 'zcode::ecnu-max', text: 'local', name: 'local task'}, opts);
await waitSends(3);
// Rows a look-alike parent could produce: neither is the gateway digest shape.
const forgedTask = await tasks.create({id: randomUUID(), parentId: geminiRemoteParentPrefix + 'not-a-digest', projectPath: project, model: 'zcode::ecnu-max', text: 'x', name: 'forged'}, opts);
const upperTask = await tasks.create({id: randomUUID(), parentId: geminiRemoteParentPrefix + 'A'.repeat(64), projectPath: project, model: 'zcode::ecnu-max', text: 'x', name: 'upper forged'}, opts);
// Deterministic newest-first order independent of wall-clock scheduling.
const orderDb = new DatabaseSync(file);
orderDb.prepare('UPDATE tasks SET createdAt=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), doneTask.id);
orderDb.prepare('UPDATE tasks SET createdAt=? WHERE id=?').run(new Date(Date.now()).toISOString(), runningTask.id);
orderDb.close();

test('remoteMcpTasks lists only exact-digest remote tasks, newest first, with real child session ids', async () => {
  const page = await tasks.remoteMcpTasks();
  assert.deepEqual(page.tasks.map((row) => row.taskId), [runningTask.id, doneTask.id]);
  const [runningRow, doneRow] = page.tasks;
  assert.equal(runningRow.sessionId, runningSnap.childId);
  assert.notEqual(runningRow.sessionId, runningRow.taskId);
  assert.equal(runningRow.harness, 'zcode');
  assert.equal(runningRow.model, 'zcode::ecnu-max');
  assert.equal(runningRow.effort, 'high', 'scheduling effort is projected on the summary');
  assert.equal(doneRow.effort, '', 'unspecified effort stays empty, never invented');
  assert.equal(runningRow.title, 'check fields now');
  assert.equal(runningRow.status, 'running');
  assert.ok(Number.isFinite(Date.parse(runningRow.updatedAt)));
  assert.equal(doneRow.sessionId, doneSnap.childId);
  assert.equal(doneRow.harness, 'pi');
  assert.equal(doneRow.status, 'completed');
  assert.ok(doneRow.title.length <= 80, 'title stays bounded');
  assert.equal(page.hasMore, false);
  assert.equal(page.nextCursor, undefined);
  for (const excluded of [localTask.id, forgedTask.id, upperTask.id]) {
    assert.ok(!page.tasks.some((row) => row.taskId === excluded), `task ${excluded} must not be listed`);
  }
});

test('remoteMcpTasks paginates by cursor and rejects invalid paging input', async () => {
  const first = await tasks.remoteMcpTasks({limit: 1});
  assert.deepEqual(first.tasks.map((row) => row.taskId), [runningTask.id]);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor);
  const second = await tasks.remoteMcpTasks({limit: 1, cursor: first.nextCursor});
  assert.deepEqual(second.tasks.map((row) => row.taskId), [doneTask.id]);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, undefined);
  await assert.rejects(tasks.remoteMcpTasks({cursor: 'not-a-cursor'}), /cursor/);
  await assert.rejects(tasks.remoteMcpTasks({limit: 0}), /limit/);
});

function routeApp(withTasks) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    if (request.url.startsWith('/api/') && request.headers['x-test-admin'] !== undefined) {
      request.gatewayIdentity = {isAdmin: request.headers['x-test-admin'] === '1'};
    }
  });
  registerHuddleRoutes(app, {
    bus: {snapshot: async () => ({}), subscribe: () => () => {}},
    ...(withTasks ? {remoteMcpTasks: (options) => tasks.remoteMcpTasks(options)} : {}),
    assertCrossHarnessLocal: () => {},
    assertPeerSession: async () => true,
  });
  return app;
}

test('GET remote-mcp-tasks requires a local admin and answers the agreed shape', async () => {
  const app = routeApp(true);
  test.after(async () => { await app.close(); });
  const url = '/api/console-management/huddle/remote-mcp-tasks';
  assert.equal((await app.inject(url)).statusCode, 401, 'no identity');
  assert.equal((await app.inject({url, headers: {'x-test-admin': '0'}})).statusCode, 403, 'non-admin');
  assert.equal((await app.inject({url, headers: {'x-test-admin': '1', 'x-forwarded-for': '203.0.113.9'}})).statusCode, 403, 'forwarded traffic is not local');
  assert.equal((await app.inject({url, headers: {'x-test-admin': '1', 'x-public-proxy-secret': 'secret'}})).statusCode, 403, 'public proxy is not local');
  const first = await app.inject({url: url + '?limit=1', headers: {'x-test-admin': '1'}});
  assert.equal(first.statusCode, 200);
  const firstBody = first.json();
  assert.deepEqual(Object.keys(firstBody).sort(), ['hasMore', 'nextCursor', 'tasks']);
  assert.deepEqual(Object.keys(firstBody.tasks[0]).sort(), ['effort', 'harness', 'model', 'sessionId', 'status', 'taskId', 'title', 'updatedAt']);
  assert.equal(firstBody.tasks[0].effort, 'high');
  assert.equal(firstBody.tasks[0].taskId, runningTask.id);
  assert.equal(firstBody.hasMore, true);
  const second = await app.inject({url: `${url}?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor)}`, headers: {'x-test-admin': '1'}});
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().tasks[0].taskId, doneTask.id);
  assert.equal(second.json().hasMore, false);
  assert.equal((await app.inject({url: url + '?cursor=bad', headers: {'x-test-admin': '1'}})).statusCode, 400, 'invalid cursor');
  assert.equal((await app.inject({method: 'POST', url, headers: {'x-test-admin': '1'}, payload: {}})).statusCode, 404, 'read-only route');
});

test('without the tasks dependency the route stays a 404, and the Gemini MCP listener never exposes it', async () => {
  const app = routeApp(false);
  test.after(async () => { await app.close(); });
  const missing = await app.inject({url: '/api/console-management/huddle/remote-mcp-tasks', headers: {'x-test-admin': '1'}});
  assert.equal(missing.statusCode, 404);

  const {app: mcpApp} = await createGeminiSubagentMcp({
    port: 26999,
    publicUrl: 'https://gemini.example.com/mcp',
    workspaces: [{id: 'gateway', label: 'console', path: realpathSync(project), access: 'read'}],
    models: ['zcode::ecnu-max'],
    oauth: {issuer: 'https://auth.example.com', introspectionUrl: 'http://127.0.0.1:9100/introspect', introspectionClientId: 'client', introspectionClientSecret: 'secret-secret-secret', clientId: 'gemini', subject: 'subject-1'},
  }, {
    tasks: {create: async () => { throw Error('unused'); }, belongsTo: () => false, inspect: async () => { throw Error('unused'); }, followup: async () => { throw Error('unused'); }, stop: async () => { throw Error('unused'); }},
    models: async () => [],
    validateProject: async (value) => value,
  }, async () => { throw Error('no oauth in fixture'); });
  test.after(async () => { await mcpApp.close(); });
  const remote = await mcpApp.inject('/api/console-management/huddle/remote-mcp-tasks');
  assert.equal(remote.statusCode, 404, 'the OAuth-scoped remote listener has no local management list');
});
