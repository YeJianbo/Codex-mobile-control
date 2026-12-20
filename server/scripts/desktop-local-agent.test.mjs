import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Local AgentHost sidecar (desktopLocalAgentTransport): a second
// AgentHostClient attaching to the same host the gateway uses. No model
// traffic -- the host is a fake port recording the RPC surface, and
// list/history providers are fakes. Run after `npm run build` (dist), or
// under tsx against src.

const mod = await import('../dist/services/desktopLocalAgentTransport.js')
  .catch(() => import('../src/services/desktopLocalAgentTransport.ts'));
const { DesktopLocalAgentTransport, DESKTOP_LOCAL_AGENT_PROTOCOL, readLocalAgentSnapshot, resolveLocalAgentScope, LOCAL_AGENT_SUPPORTED } = mod;

function fakeHost() {
  const calls = [];
  let transport;
  const host = {
    calls,
    connected: true,
    runningIds: new Set(),
    async connect() {},
    close() { this.connected = false; },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'models') {
        return [
          { model: 'pi::free/x', harness: 'pi' },
          { model: 'claude::sonnet', harness: 'claude' },
          { model: 'gpt-6-sol', harness: 'codex' },
          { model: 'zcode::glm', harness: 'zcode' },
        ];
      }
      if (method === 'settings') return { model: 'pi::free/x', effort: 'high' };
      if (method === 'resume') return undefined;
      if (method === 'steer') return { delivery: 'guide' };
      if (method === 'handle') {
        const command = params[0];
        if (command?.type === 'thread.start') {
          queueMicrotask(() => transport.resolveCreated(command.requestId, 'pi-created-1'));
          return undefined;
        }
        return undefined;
      }
      return undefined;
    },
    bind(instance) { transport = instance; },
  };
  return host;
}

const rows = [
  { id: 'pi-1', title: 'Pi 会话', status: 'idle', projectPath: 'F:\\work', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
  { id: 'claude-1', title: 'Claude 会话', status: 'running', projectPath: 'F:\\work', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z' },
  { id: 'claude-desktop-9', title: '桌面镜像', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-04T00:00:00.000Z' },
  { id: 'gpt-1', title: 'Codex 会话', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z' },
];

function makeTransport(overrides = {}) {
  const host = fakeHost();
  const events = [];
  const transport = new DesktopLocalAgentTransport({
    agents: ['pi', 'claude'],
    client: host,
    allowWrites: true,
    onEvent: event => events.push(event),
    providers: {
      listThreads: async () => rows,
      readHistory: async (threadId, window) => ([
        { type: 'user.message', threadId, text: '你好', eventId: `${threadId}-1` },
        { type: 'message.delta', threadId, text: '回复', eventId: `${threadId}-2` },
      ]),
    },
    ...overrides,
  });
  host.bind(transport);
  return { host, transport, events };
}

test('constructor rejects harnesses outside the slice and accepts zcode/opencode/antigravity', () => {
  for (const agents of [['deepseek'], ['codex'], ['unknown-harness'], []]) {
    assert.throws(
      () => new DesktopLocalAgentTransport({ agents, client: fakeHost(), allowWrites: true }),
      undefined,
      `agents=${agents.join(',')}`,
    );
  }
  for (const agent of ['zcode', 'opencode', 'antigravity']) {
    const transport = new DesktopLocalAgentTransport({ agents: [agent], client: fakeHost(), allowWrites: true });
    assert.deepEqual(transport.supportedAgents, [agent]);
  }
  assert.ok(LOCAL_AGENT_SUPPORTED.includes('zcode'));
  assert.ok(LOCAL_AGENT_SUPPORTED.includes('opencode'));
  assert.ok(LOCAL_AGENT_SUPPORTED.includes('antigravity'));
  assert.equal(LOCAL_AGENT_SUPPORTED.includes('codex'), false);
  assert.equal(LOCAL_AGENT_SUPPORTED.includes('deepseek'), false);
});

test('resolveLocalAgentScope mirrors gateway forThread (outdated-only scoped hosts)', () => {
  assert.equal(resolveLocalAgentScope('zcode', true), 'zcode');
  assert.equal(resolveLocalAgentScope('zcode', false), '');
  assert.equal(resolveLocalAgentScope('opencode', true), 'opencode');
  assert.equal(resolveLocalAgentScope('opencode', false), '');
  assert.equal(resolveLocalAgentScope('antigravity', true), 'antigravity');
  assert.equal(resolveLocalAgentScope('pi', true), 'pi');
  assert.equal(resolveLocalAgentScope('pi', false), '');
});

function scopedFake({ outdated = true } = {}) {
  const ports = new Map();
  const calls = [];
  let createdCount = 0;
  const createClient = (scope, hooks) => {
    const port = {
      scope,
      outdated: scope === '' ? outdated : false,
      connected: true,
      runningIds: new Set(),
      hooks,
      async connect() {},
      close() { this.connected = false; },
      async request(method, params) {
        calls.push({ scope, method, params });
        if (method === 'models') {
          if (scope === 'zcode') return [{ model: 'zcode::scoped/x', harness: 'zcode' }];
          return [
            { model: 'pi::free/x', harness: 'pi' },
            { model: 'zcode::stale/old', harness: 'zcode' },
            { model: 'opencode::oc/y', harness: 'opencode' },
            { model: 'antigravity::gemini', harness: 'antigravity' },
          ];
        }
        if (method === 'settings') return { model: 'x' };
        if (method === 'steer') return { delivery: 'guide' };
        if (method === 'handle' && params[0]?.type === 'thread.start') {
          const command = params[0];
          createdCount += 1;
          const prefix = String(command.model || '').split('::')[0] || 'thread';
          queueMicrotask(() => hooks.onCreated(command.requestId, `${prefix}-created-${createdCount}`));
        }
        return undefined;
      },
    };
    ports.set(scope, port);
    return port;
  };
  return { ports, calls, createClient };
}

test('auto routing sends zcode/opencode/pi to scoped hosts only while primary is outdated', async () => {
  const { calls, createClient } = scopedFake({ outdated: true });
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode', 'opencode', 'pi'],
    createClient,
    allowWrites: true,
    providers: { listThreads: async () => [], readHistory: async () => [], listNativeThreads: async () => [] },
  });
  const zcode = await transport.call('create', { cwd: process.cwd(), model: 'zcode::scoped/x', requestId: 'z1' });
  const opencode = await transport.call('create', { cwd: process.cwd(), model: 'opencode::oc/y', requestId: 'o1' });
  const pi = await transport.call('create', { cwd: process.cwd(), model: 'pi::free/x', requestId: 'p1' });
  const handles = calls.filter(call => call.method === 'handle');
  assert.deepEqual(handles.map(call => call.scope), ['zcode', 'opencode', 'pi']);
  assert.ok(zcode.threadId.startsWith('zcode-'));
  assert.ok(opencode.threadId.startsWith('opencode-'));
  assert.ok(pi.threadId.startsWith('pi-'));
  // owner-first: even after primary catches up, the zcode-created thread stays on its host.
  const status = await transport.call('status', {});
  assert.equal(status.scopeMode, 'auto');
  assert.equal(status.routing, 'gateway-aligned');
});

test('owner-first routing keeps a created thread on its creating host after outdated flips', async () => {
  const fake = scopedFake({ outdated: true });
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode'],
    createClient: fake.createClient,
    allowWrites: true,
    providers: { listThreads: async () => [], readHistory: async () => [], listNativeThreads: async () => [] },
  });
  const created = await transport.call('create', { cwd: process.cwd(), model: 'zcode::scoped/x', requestId: 'z-owner' });
  fake.ports.get('').outdated = false;
  fake.calls.length = 0;
  await transport.call('send', { threadId: created.threadId, text: '继续' });
  const handle = fake.calls.find(call => call.method === 'handle');
  assert.equal(handle.scope, 'zcode');
});

test('models merge mirrors gateway: zcode rows replaced from scoped host while outdated', async () => {
  const { createClient } = scopedFake({ outdated: true });
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode', 'opencode', 'pi'],
    createClient,
    allowWrites: true,
    providers: { listThreads: async () => [], readHistory: async () => [], listNativeThreads: async () => [] },
  });
  const catalog = await transport.call('models', {});
  assert.deepEqual(
    catalog.models.map(model => model.model).sort(),
    ['opencode::oc/y', 'pi::free/x', 'zcode::scoped/x'],
  );
});

test('approval responses route to the host that raised them', async () => {
  const fake = scopedFake({ outdated: true });
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode'],
    createClient: fake.createClient,
    allowWrites: true,
    providers: { listThreads: async () => [], readHistory: async () => [], listNativeThreads: async () => [] },
  });
  const created = await transport.call('create', { cwd: process.cwd(), model: 'zcode::scoped/x', requestId: 'z-appr' });
  fake.ports.get('zcode').hooks.onEvent({ type: 'approval.requested', approvalId: 'ap-1', threadId: created.threadId });
  fake.calls.length = 0;
  await transport.call('respond', { approvalId: 'ap-1', threadId: created.threadId, decision: 'accept' });
  const call = fake.calls.find(entry => entry.method === 'resolveApproval');
  assert.equal(call.scope, 'zcode');
});

test('all AgentHost CLIs select their own generation despite a pinned scope', async () => {
  const claude = new DesktopLocalAgentTransport({ agents: ['claude'], scope: 'zcode', client: fakeHost(), allowWrites: true });
  const status = await claude.call('status', {});
  assert.equal(status.scopeMode, 'auto');
  assert.equal(status.requestedScope, 'zcode');
  assert.equal(resolveLocalAgentScope('claude', true), 'claude');
  assert.equal(resolveLocalAgentScope('claude', false), '');
  const auto = new DesktopLocalAgentTransport({ agents: ['zcode'], scope: 'zcode', client: fakeHost(), allowWrites: true });
  const autoStatus = await auto.call('status', {});
  assert.equal(autoStatus.scopeMode, 'auto');
  assert.equal(autoStatus.requestedScope, 'zcode');
});

test('AGY desktop threads are excluded and blocked before any host RPC; CLI threads pass', async () => {
  const host = fakeHost();
  const transport = new DesktopLocalAgentTransport({
    agents: ['antigravity'],
    client: host,
    allowWrites: true,
    providers: {
      listThreads: async () => [
        { id: 'antigravity-cli-1', title: 'CLI 会话', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
        { id: 'antigravity-desktop-1', title: '桌面会话', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z' },
      ],
      readHistory: async (threadId) => [{ type: 'user.message', threadId, text: '存量', eventId: `${threadId}-h1` }],
      isDesktopNativeThread: threadId => threadId === 'antigravity-desktop-1',
      listDesktopNativeThreadIds: async () => ['antigravity-desktop-1'],
    },
  });
  // Bind legacy fake created-callback surface (not used here, kept for parity with makeTransport).
  host.bind?.(transport);
  const page = await transport.call('list', { limit: 10 });
  assert.deepEqual(page.threads.map(row => row.id), ['antigravity-cli-1']);
  host.calls.length = 0;
  for (const attempt of [
    () => transport.call('open', { threadId: 'antigravity-desktop-1' }),
    () => transport.call('history', { threadId: 'antigravity-desktop-1' }),
    () => transport.call('send', { threadId: 'antigravity-desktop-1', text: '不要落到 CLI 执行器' }),
    () => transport.call('cancel', { threadId: 'antigravity-desktop-1' }),
  ]) {
    await assert.rejects(attempt(), error => error.code === 'agent-local/desktop-native-thread');
  }
  assert.deepEqual(host.calls, []);
  const sent = await transport.call('send', { threadId: 'antigravity-cli-1', text: '继续 CLI' });
  assert.equal(sent.delivery, 'start');
  const history = await transport.call('history', { threadId: 'antigravity-cli-1', turns: 5 });
  assert.ok(history.events.some(event => event.text === '存量'));
});

test('zcode native list merges over stored rows, prunes aliases, and native history wins', async () => {
  const host = fakeHost();
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode'],
    client: host,
    allowWrites: true,
    providers: {
      listThreads: async () => [
        { id: 'zcode-stored-1', title: '新对话', status: 'idle', projectPath: 'F:\\work', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'zcode-alias-1', title: '别名行', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'zcode-plain-1', title: '纯存储', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
      listNativeThreads: async () => [
        { id: 'zcode-stored-1', title: '原生标题', status: 'completed', projectPath: 'F:\\native', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z' },
        { id: 'zcode-native-9', title: '桌面原生', status: 'idle', projectPath: 'F:\\desk', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-04T00:00:00.000Z' },
      ],
      isNativeAliasedThread: threadId => threadId === 'zcode-alias-1',
      readNativeHistory: async (threadId) => threadId === 'zcode-stored-1'
        ? [{ type: 'user.message', threadId, text: '原生日志', eventId: 'n1' }]
        : null,
      readHistory: async (threadId) => [{ type: 'user.message', threadId, text: '存储账本', eventId: 's1' }],
    },
  });
  host.bind?.(transport);
  const page = await transport.call('list', { limit: 10 });
  assert.deepEqual(page.threads.map(row => row.id).sort(), ['zcode-native-9', 'zcode-plain-1', 'zcode-stored-1']);
  const storedRow = page.threads.find(row => row.id === 'zcode-stored-1');
  assert.equal(storedRow.title, '原生标题');
  assert.equal(storedRow.status, 'completed');
  const nativeHistory = await transport.call('history', { threadId: 'zcode-stored-1', turns: 5 });
  assert.ok(nativeHistory.events.some(event => event.text === '原生日志'));
  assert.equal(nativeHistory.events.some(event => event.text === '存储账本'), false);
  const plainHistory = await transport.call('history', { threadId: 'zcode-plain-1', turns: 5 });
  assert.ok(plainHistory.events.some(event => event.text === '存储账本'));
});

test('list filters to the allowlist and drops desktop mirrors', async () => {
  const { transport } = makeTransport();
  const page = await transport.call('list', { limit: 10 });
  assert.deepEqual(page.threads.map(row => row.id), ['claude-1', 'pi-1']);
  assert.equal(page.total, 2);
  assert.equal(DESKTOP_LOCAL_AGENT_PROTOCOL, 'desktop-local-agent-stdio-v1');
});

test('models come from the shared host, filtered by agent', async () => {
  const { transport, host } = makeTransport();
  const catalog = await transport.call('models', {});
  assert.deepEqual(catalog.models.map(model => model.model), ['pi::free/x', 'claude::sonnet']);
  assert.deepEqual(host.calls[0], { method: 'models', params: [false] });
});

test('create goes through host handle(thread.start) and resolves via thread-created', async () => {
  const { transport, host } = makeTransport();
  const created = await transport.call('create', {
    cwd: process.cwd(), model: 'pi::free/x', initialText: '开始', requestId: 'req-1',
  });
  assert.equal(created.threadId, 'pi-created-1');
  const handle = host.calls.find(call => call.method === 'handle');
  assert.equal(handle.params[0].type, 'thread.start');
  assert.equal(handle.params[0].requestId, 'req-1');
  assert.equal(handle.params[0].model, 'pi::free/x');
});

test('send steers while the host reports the session running, never falls back', async () => {
  const { transport, host } = makeTransport();
  host.runningIds.add('pi-1');
  const sent = await transport.call('send', { threadId: 'pi-1', text: '引导' });
  assert.deepEqual(sent, { threadId: 'pi-1', delivery: 'guide' });
  assert.equal(host.calls.some(call => call.method === 'handle'), false);

  host.runningIds.clear();
  const started = await transport.call('send', { threadId: 'pi-1', text: '新回合' });
  assert.deepEqual(started, { threadId: 'pi-1', delivery: 'start' });
  const handle = host.calls.find(call => call.method === 'handle');
  assert.equal(handle.params[0].type, 'turn.start');
});

test('host events are forwarded only for subscribed sessions', async () => {
  const { transport, events } = makeTransport();
  await transport.call('subscribe', { threadId: 'pi-1' });
  transport.handleHostEvent({ type: 'message.delta', threadId: 'pi-1', text: 'a' });
  transport.handleHostEvent({ type: 'message.delta', threadId: 'claude-1', text: 'b' });
  transport.handleHostEvent({ type: 'message.delta', text: 'no-thread' });
  assert.deepEqual(events, [{ type: 'message.delta', threadId: 'pi-1', text: 'a' }]);
  await transport.call('unsubscribe', { threadId: 'pi-1' });
  transport.handleHostEvent({ type: 'message.delta', threadId: 'pi-1', text: 'c' });
  assert.equal(events.length, 1);
});

test('writes are forbidden without allowWrites; foreign threads rejected', async () => {
  const { transport } = makeTransport({ allowWrites: false });
  await assert.rejects(
    transport.call('send', { threadId: 'pi-1', text: 'x' }),
    error => error.code === 'agent-local/write-forbidden',
  );
  const { transport: writable } = makeTransport();
  await assert.rejects(
    writable.call('send', { threadId: 'gpt-1', text: 'x' }),
    error => error.code === 'agent-local/unsupported-thread',
  );
  await assert.rejects(
    writable.call('history', { threadId: 'claude-desktop-9' }),
    error => error.code === 'agent-local/unsupported-thread',
  );
});

test('readLocalAgentSnapshot reads the threads table read-only and skips hidden rows', async () => {
  const file = path.join(os.tmpdir(), `cmc-agent-list-${Date.now()}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,project_path TEXT,title TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL); CREATE TABLE hidden_threads(id TEXT PRIMARY KEY); CREATE TABLE archived_threads(id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?)');
  insert.run('pi-1', 'F:\\work', 'Pi 会话', 'running', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
  insert.run('pi-hidden', null, '隐藏会话', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
  db.prepare('INSERT INTO hidden_threads VALUES (?)').run('pi-hidden');
  db.close();
  try {
    const rows = (await readLocalAgentSnapshot(file)).threads;
    assert.deepEqual(rows.map(row => row.id), ['pi-1']);
    assert.equal(rows[0].status, 'running');
    assert.equal(rows[0].projectPath, 'F:\\work');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('history reuses the stored-window providers and projects turns', async () => {
  const { transport } = makeTransport();
  const history = await transport.call('history', { threadId: 'pi-1', turns: 5 });
  assert.equal(history.threadId, 'pi-1');
  assert.ok(history.events.some(event => event.type === 'user.message'));
  const status = await transport.call('status', {});
  assert.deepEqual(status.agents, ['pi', 'claude']);
  assert.equal(status.protocol, DESKTOP_LOCAL_AGENT_PROTOCOL);
});

const IMAGE_ID = '11111111-2222-4333-8444-555555555555.png';
const FILE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('send carries gateway upload id refs (never paths) to turn.start and steer', async () => {
  const { transport, host } = makeTransport();
  const started = await transport.call('send', {
    threadId: 'pi-1', text: '看图', requestId: 'att-1',
    images: [{ id: IMAGE_ID, name: 'shot.png', path: 'C:\\evil\\x.png', url: 'file:///evil' }],
    files: [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 42, absolutePath: 'C:\\evil\\doc.pdf' }],
  });
  assert.deepEqual(started, { threadId: 'pi-1', delivery: 'start' });
  const handle = host.calls.find(call => call.method === 'handle');
  assert.deepEqual(handle.params[0].images, [{ id: IMAGE_ID, name: 'shot.png' }], 'only id refs cross to the host, path/url stripped');
  assert.deepEqual(handle.params[0].files, [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 42 }]);
  assert.equal(handle.params[0].requestId, 'att-1');

  host.calls.length = 0;
  host.runningIds.add('pi-1');
  const guided = await transport.call('send', {
    threadId: 'pi-1', text: '', requestId: 'att-2',
    images: [{ id: IMAGE_ID, name: 'shot.png' }],
  });
  assert.deepEqual(guided, { threadId: 'pi-1', delivery: 'guide' }, 'attachments-only steer is allowed');
  const steer = host.calls.find(call => call.method === 'steer');
  assert.deepEqual(steer.params[2], [{ id: IMAGE_ID, name: 'shot.png' }]);
  assert.deepEqual(steer.params[3], []);
  assert.equal(host.calls.some(call => call.method === 'handle'), false, 'steer never falls back to turn.start');
});

test('invalid attachment refs are rejected before any host write', async () => {
  const { transport, host } = makeTransport();
  for (const bad of [
    { images: [{ id: '..\\..\\secret.png', name: 'x' }] },
    { images: [{ id: 'C:\\Users\\me\\shot.png', name: 'x' }] },
    { files: [{ id: 'not-a-file-id', name: 'x' }] },
    { images: Array.from({ length: 9 }, () => ({ id: IMAGE_ID, name: 'x.png' })) },
    { images: 'nope' },
  ]) {
    await assert.rejects(
      transport.call('send', { threadId: 'pi-1', text: 'x', ...bad }),
      error => error.code === 'agent-local/invalid-argument',
      JSON.stringify(bad),
    );
  }
  assert.equal(host.calls.filter(call => ['handle', 'steer'].includes(call.method)).length, 0, 'no host write attempted');
  // create likewise validates before thread.start and builds no empty session.
  await assert.rejects(
    transport.call('create', { cwd: process.cwd(), model: 'pi::free/x', images: [{ id: 'bad', name: 'x' }], requestId: 'att-bad-create' }),
    error => error.code === 'agent-local/invalid-argument',
  );
  assert.equal(host.calls.some(call => call.method === 'handle'), false);
});

test('create carries attachments into thread.start for an attachments-only first turn', async () => {
  const { transport, host } = makeTransport();
  const created = await transport.call('create', {
    cwd: process.cwd(), model: 'pi::free/x', requestId: 'att-create-1',
    images: [{ id: IMAGE_ID, name: 'shot.png' }],
    files: [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 42 }],
  });
  assert.equal(created.threadId, 'pi-created-1');
  const command = host.calls.find(call => call.method === 'handle').params[0];
  assert.equal(command.type, 'thread.start');
  assert.deepEqual(command.images, [{ id: IMAGE_ID, name: 'shot.png' }]);
  assert.deepEqual(command.files, [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 42 }]);
  assert.equal(command.requestId, 'att-create-1');
});

test('running snapshots are scope-isolated: a zcode empty snapshot never clears a primary turn (auto)', async () => {
  const fake = scopedFake({ outdated: true });
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode', 'pi'],
    createClient: fake.createClient,
    allowWrites: true,
    providers: { listThreads: async () => [], readHistory: async () => [], listNativeThreads: async () => [] },
  });
  const piCreated = await transport.call('create', { cwd: process.cwd(), model: 'pi::free/x', requestId: 'ms-pi' });
  const zCreated = await transport.call('create', { cwd: process.cwd(), model: 'zcode::scoped/x', requestId: 'ms-z' });
  const primary = fake.ports.get('');
  const scoped = fake.ports.get('zcode');
  assert.ok(primary && scoped, 'both scope ports were created');
  primary.hooks.onEvent({ type: 'turn.started', threadId: piCreated.threadId, turnId: 'turn-pi' });
  scoped.hooks.onEvent({ type: 'turn.started', threadId: zCreated.threadId, turnId: 'turn-z' });
  let status = await transport.call('status', {});
  assert.deepEqual(status.activeTurns, {
    [piCreated.threadId]: 'turn-pi',
    [zCreated.threadId]: 'turn-z',
  });
  // Independent zcode host reports nothing running: only its own turn clears.
  scoped.hooks.onRunning([]);
  status = await transport.call('status', {});
  assert.deepEqual(status.activeTurns, { [piCreated.threadId]: 'turn-pi' }, 'primary turn survives the zcode empty snapshot');
  // The surviving primary turn still routes send as steer (running), not a new turn.start.
  fake.calls.length = 0;
  const guided = await transport.call('send', { threadId: piCreated.threadId, text: '引导' });
  assert.equal(guided.delivery, 'guide');
  assert.equal(fake.calls.find(call => call.method === 'steer')?.scope, '');
  // Reverse direction: a primary empty snapshot must not clear a zcode turn either.
  scoped.hooks.onEvent({ type: 'turn.started', threadId: zCreated.threadId, turnId: 'turn-z2' });
  primary.hooks.onRunning([]);
  status = await transport.call('status', {});
  assert.deepEqual(status.activeTurns, { [zCreated.threadId]: 'turn-z2' }, 'zcode turn survives the primary empty snapshot');
});

test('create cleans up its created-waiter synchronously when the host write throws', async () => {
  const { transport, host } = makeTransport({ createdTimeoutMs: 60000 });
  const original = host.request.bind(host);
  host.request = async (method, params) => {
    if (method === 'handle') throw new Error('host write boom');
    return original(method, params);
  };
  await assert.rejects(
    transport.call('create', { cwd: process.cwd(), model: 'pi::free/x', requestId: 'req-fail-cleanup' }),
    error => error.code === 'agent-local/uncertain',
  );
  assert.equal(transport.createdWaiters.size, 0, 'waiter entry (and its timer) released immediately, not at timeout');
  // A late thread-created for the same requestId must not resurrect a subscription.
  transport.resolveCreated('req-fail-cleanup', 'pi-created-1');
  const status = await transport.call('status', {});
  assert.deepEqual(status.subscriptions, []);
});

test('create cleans up its created-waiter when scope routing (clientForAgent) throws', async () => {
  const createClient = (scope, hooks) => ({
    scope,
    outdated: false,
    connected: true,
    runningIds: new Set(),
    hooks,
    async connect() { if (scope === '') throw new Error('primary connect boom'); },
    close() { this.connected = false; },
    async request() { return undefined; },
  });
  const transport = new DesktopLocalAgentTransport({
    agents: ['zcode', 'pi'],
    createClient,
    allowWrites: true,
    createdTimeoutMs: 60000,
    providers: { listThreads: async () => [], readHistory: async () => [], listNativeThreads: async () => [] },
  });
  await assert.rejects(
    transport.call('create', { cwd: process.cwd(), model: 'zcode::scoped/x', requestId: 'req-route-boom' }),
    /primary connect boom/,
  );
  assert.equal(transport.createdWaiters.size, 0, 'routing failure releases the waiter synchronously');
});

test('missing state.sqlite reads as empty and single-row reads stay in their lane', async () => {
  const missing = path.join(os.tmpdir(), `cmc-no-db-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sqlite`);
  fs.rmSync(missing, { force: true });
  assert.deepEqual((await readLocalAgentSnapshot(missing)).threads, [], 'no database file -> empty list, never a throw');
  assert.equal((await readLocalAgentSnapshot(missing, ['pi-1'])).threads[0], undefined);

  // The empty stored list must not block the zcode native list merging.
  const nativeOnly = new DesktopLocalAgentTransport({
    agents: ['zcode'],
    client: fakeHost(),
    allowWrites: true,
    providers: {
      listThreads: async () => (await readLocalAgentSnapshot(missing)).threads,
      listNativeThreads: async () => [
        { id: 'zcode-native-only', title: '原生会话', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
      ],
      readHistory: async () => [],
    },
  });
  const page = await nativeOnly.call('list', { limit: 10 });
  assert.deepEqual(page.threads.map(row => row.id), ['zcode-native-only']);

  const file = path.join(os.tmpdir(), `cmc-agent-single-${Date.now()}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,project_path TEXT,title TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL); CREATE TABLE hidden_threads(id TEXT PRIMARY KEY); CREATE TABLE archived_threads(id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?)');
  insert.run('pi-1', 'F:\\work', '第一会话', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
  insert.run('pi-2', null, '第二会话', 'running', '2026-01-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  insert.run('pi-hidden', null, '隐藏会话', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z');
  db.prepare('INSERT INTO hidden_threads VALUES (?)').run('pi-hidden');
  db.close();
  try {
    const single = await readLocalAgentSnapshot(file, ['pi-2']);
    assert.equal(single.threads[0]?.title, '第二会话');
    assert.equal(single.threads[0]?.status, 'running');
    assert.equal((await readLocalAgentSnapshot(file, ['pi-hidden'])).threads[0], undefined, 'hidden rows are invisible to the single-row read');
    assert.equal((await readLocalAgentSnapshot(file, ['pi-absent'])).threads[0], undefined);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('open and create use the single-thread readThread path and never trigger the full list', async () => {
  let listCalls = 0;
  const host = fakeHost();
  const now = '2026-01-01T00:00:00.000Z';
  const transport = new DesktopLocalAgentTransport({
    agents: ['pi'],
    client: host,
    allowWrites: true,
    createdTimeoutMs: 5000,
    providers: {
      listThreads: async () => { listCalls += 1; return rows; },
      readThread: async (threadId) => threadId === 'pi-created-1'
        ? { id: threadId, title: '单行会话', status: 'idle', createdAt: now, updatedAt: now }
        : undefined,
      readHistory: async () => [],
    },
  });
  host.bind?.(transport);
  const opened = await transport.call('open', { threadId: 'pi-1' });
  assert.equal(opened.thread.id, 'pi-1', 'open falls back to a synthesized row when the single read misses');
  const created = await transport.call('create', { cwd: process.cwd(), model: 'pi::free/x', requestId: 'single-1' });
  assert.equal(created.threadId, 'pi-created-1');
  assert.equal(created.thread.title, '单行会话', 'create surfaces the single-row record');
  assert.equal(listCalls, 0, 'neither open nor create ran the full list');
});
