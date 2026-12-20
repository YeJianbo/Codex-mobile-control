// Isolated tests for the desktop shell's native DSH passthrough.
// Uses a fake bridge client module: no real DSH Host, no model calls.
// Run: node --test desktop/dsh-app/native-host.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NativeDshError, NativeDshHost, buildNativePatchText, resolveDshLaunch, bridgeEndpointOrigin, resolveNativePluginProxyTargets } from './native-host.mjs';
import { discoverEndpoints } from './native-bridge-client.mjs';
import { createServer } from 'node:http';
import { apply as applyBridgePlugin } from '../../server/scripts/dsh-mobile-bridge.mjs';

class FakeClient {
  static instances = [];
  constructor({ url, token }) {
    this.url = url;
    this.token = token;
    this.listeners = new Map();
    this.calls = { prompt: [], cancel: [], attach: [], detach: [], close: 0, create: [], page: [], selectModel: [], control: [] };
    this.ownerLive = url.includes('live');
    this.promptError = null;
    FakeClient.instances.push(this);
  }
  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
  }
  emit(event, data) { for (const h of this.listeners.get(event) ?? []) h(data); }
  async state() {
    this.stateCalls = (this.stateCalls || 0) + 1;
    if (this.url.includes('slowcaps') && this.stateCalls < 3) return { capabilities: [] };
    return { capabilities: this.url.includes('nocaps')
      ? ['sessions']
      : ['sessions', 'page', 'follow', 'prompt', 'cancel', 'models', 'create', 'goal', 'compact'] };
  }
  async open() { this.emit('ready', { clientId: 'fake-client' }); }
  async close() { this.calls.close += 1; }
  async call(route, { body } = {}) {
    if (route === '/session/owner') return { live: this.ownerLive && body?.sessionId === 'live-session' };
    throw new Error(`unexpected route ${route}`);
  }
  async sessions() {
    return { items: [
      { sessionId: 's1', updatedAt: 2000, running: true, blank: false, cwd: 'F:/fixture', projections: { values: { title: '第一会话' } } },
      { sessionId: 'live-session', updatedAt: 1000, running: false, blank: true, cwd: 'F:/fixture' },
    ] };
  }
  async createSession(cwd, _signal, sessionId) { this.calls.create.push({ cwd, sessionId }); return { sessionId: sessionId || 'created-1' }; }
  async page(sessionId, throughSeq, opts) {
    this.calls.page.push({ sessionId, throughSeq, opts });
    return { hasMore: false, records: [{ event: { type: 'user/message', seq: 3, time: 3, data: { content: 'hi' } } }] };
  }
  async models() {
    return { default: { provider: 'ecnu', model: 'plus', reasoningEffort: 'medium' }, groups: [{ id: 'ecnu', name: 'ECNU', models: [{ id: 'plus', name: 'Plus' }] }], failures: [] };
  }
  async selectModel(sessionId, selection) { this.calls.selectModel.push({ sessionId, selection }); return { selected: selection }; }
  async prompt(sessionId, text, options) {
    this.calls.prompt.push({ sessionId, text, options });
    if (this.promptError) throw this.promptError;
    return { accepted: true };
  }
  async cancel(sessionId) { this.calls.cancel.push(sessionId); return { cancelled: true }; }
  async control(sessionId, operation) { this.calls.control.push({ sessionId, operation }); return { goal: { id: 'g1', objective: operation.objective ?? 'x' } }; }
  async setPermission(sessionId, permission) { return { permission }; }
  async approvalAnswer(requestId, decision) { this.answer = { requestId, decision }; return { ok: true }; }
  async questionAnswer(requestId, answers) { this.answer = { requestId, answers }; return { ok: true }; }
  async attach(sessionId) { this.calls.attach.push(sessionId); }
  async detach(sessionId) { this.calls.detach.push(sessionId); }
}

function fakeModule(endpoints) {
  return {
    discoverEndpoints: async () => endpoints,
    DshBridgeClient: FakeClient,
  };
}

function makeHost(endpoints, extra = {}) {
  FakeClient.instances.length = 0;
  const frames = [];
  const sessionsEvents = [];
  const interactions = [];
  const host = new NativeDshHost({
    clientModule: fakeModule(endpoints),
    onFrame: (f) => frames.push(f),
    onSessions: (s) => sessionsEvents.push(s),
    onInteraction: (i) => interactions.push(i),
    readyTimeoutMs: 400,
    spawnReadyTimeoutMs: 1200,
    reconnectWindowMs: 600,
    reconnectBaseDelayMs: 10,
    spawnWaitMs: 4000,
    ...extra,
  });
  return { host, frames, sessionsEvents, interactions };
}

const ep = (pid, marker) => ({ url: `http://127.0.0.1:9/${marker}`, token: 't', pid, version: 8, startedAt: 1 });

test('enter discovers the native host and lists sessions; exit detaches and drops late frames', async (t) => {
  const { host, frames, sessionsEvents } = makeHost([ep(10, 'cold')]);
  t.after(() => host.exit());
  const entered = await host.enter();
  assert.equal(entered.generation, 1);
  assert.ok(entered.capabilities.includes('follow'));
  assert.equal(host.sessions().length, 2);
  assert.equal(host.sessions()[0].title, '第一会话');
  assert.equal(sessionsEvents.length, 1);

  await host.followOpen('f1', 's1');
  const client = FakeClient.instances[0];
  assert.deepEqual(client.calls.attach, ['s1']);
  client.emit('session.snapshot', { sessionId: 's1', header: { id: 's1', cwd: 'F:/fixture' }, cursor: 2, records: [{ event: { type: 'session', version: 4 } }], hasMore: false, projections: { asOfSeq: 2, values: {} }, assistantStream: { revision: 0 } });
  client.emit('session.event', { sessionId: 's1', event: { seq: 2, type: 'duplicate' } });
  client.emit('session.event', { sessionId: 's1', event: { seq: 3, type: 'turn/start', data: { turn: 1 } } });
  assert.deepEqual(frames.map((f) => f.kind), ['snapshot', 'event'], 'duplicate seq at the cursor is dropped');
  assert.equal(frames[0].frame.records[0].type, 'session', 'snapshot records are unwrapped to wire events');
  assert.equal(frames[1].frame.event.seq, 3, 'follow increment passes through');

  await host.exit();
  assert.deepEqual(client.calls.detach, ['s1']);
  assert.throws(() => host.sessions(), (e) => e instanceof NativeDshError && e.code === 'native-dsh/not-active');
});

test('enter without a running host or with missing capabilities fails readably and never activates', async (t) => {
  const none = makeHost([]);
  t.after(() => none.host.exit());
  await assert.rejects(none.host.enter(), /原生 DSH 未启动.*先打开 DSH 桌面端/);
  assert.equal(none.host.active, false);

  const lacking = makeHost([ep(11, 'nocaps')]);
  t.after(() => lacking.host.exit());
  await assert.rejects(lacking.host.enter(), /能力不完整：缺少 page、follow、prompt/);
  assert.equal(lacking.host.active, false);
});

test('prompt goes to the live owner host exactly once; transport failure is uncertain, never retried', async (t) => {
  const { host } = makeHost([ep(20, 'cold'), ep(10, 'live')]);
  t.after(() => host.exit());
  await host.enter();
  const [cold, live] = FakeClient.instances;
  await host.prompt('live-session', 'hello', { requestId: 'r1' });
  assert.equal(live.calls.prompt.length, 1);
  assert.equal(cold.calls.prompt.length, 0, 'cold host must not steal a live-owned session');

  const boom = new Error('socket hang up');
  live.promptError = boom;
  await assert.rejects(host.prompt('live-session', 'again', { requestId: 'r2' }), (e) => e.code === 'native/uncertain' && /不要重复发送/.test(e.message));
  assert.equal(live.calls.prompt.length, 2, 'the failed attempt happened once and was not retried');

  const rejected = Object.assign(new Error('session not found'), { name: 'DshBridgeError' });
  live.promptError = rejected;
  await assert.rejects(host.prompt('live-session', 'x', { requestId: 'r3' }), (e) => e.code === 'native-dsh/rejected' && /拒绝了发送.*session not found/.test(e.message));
  assert.equal(live.calls.prompt.length, 3);
});

test('cancel, page unwrap, create and projections walk the native client', async (t) => {
  const { host } = makeHost([ep(10, 'cold')]);
  t.after(() => host.exit());
  await host.enter();
  const client = FakeClient.instances[0];

  await host.cancel('s1');
  assert.deepEqual(client.calls.cancel, ['s1']);

  const page = await host.page('s1', { throughSeq: 2, maxMessages: 5 });
  assert.equal(page.records[0].seq, 3);
  assert.equal(page.cursor, 3);

  const created = await host.create('F:/fixture');
  assert.equal(created.sessionId, 'created-1');
  assert.equal(client.calls.create[0].cwd, 'F:/fixture');

  await host.followOpen('fp', 's1');
  client.emit('session.snapshot', { sessionId: 's1', header: { id: 's1' }, cursor: 5, records: [], projections: { asOfSeq: 5, values: { title: 'T' } }, assistantStream: { revision: 0 } });
  const proj = await host.projections('s1');
  assert.equal(proj.values.title, 'T');
  host.followClose('fp');
  assert.deepEqual(client.calls.detach, ['s1'], 'closing the last follow detaches the session');

  await host.control('s1', { kind: 'goal', objective: 'done' });
  assert.equal(client.calls.control.length, 1);
  await assert.rejects(host.control('s1', { kind: 'bogus' }), /原生 DSH 不支持/);
});

test('assistant stream revision gap re-attaches instead of appending onto an unknown head', async (t) => {
  const { host, frames } = makeHost([ep(10, 'cold')]);
  t.after(() => host.exit());
  await host.enter();
  const client = FakeClient.instances[0];
  await host.followOpen('f1', 's1');
  client.emit('session.snapshot', { sessionId: 's1', header: { id: 's1' }, cursor: 0, records: [], projections: { values: {} }, assistantStream: { revision: 0 } });
  client.emit('assistant.stream', { sessionId: 's1', frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 1, step: 1 } });
  client.emit('assistant.stream', { sessionId: 's1', frame: { type: 'chunk', revision: 3, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', text: 'late' } } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(client.calls.detach, ['s1'], 'gap triggers detach for a fresh snapshot');
  assert.deepEqual(client.calls.attach, ['s1', 's1'], 'gap triggers re-attach');
  assert.equal(frames.filter((f) => f.kind === 'assistant-stream').length, 1, 'gapped frame is not forwarded');
});

test('vendored bridge client discovers only live endpoints from an isolated home', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path.join(home, `endpoint-${process.pid}.json`), JSON.stringify({ url: 'http://127.0.0.1:1/cmc/dsh', token: 'x', pid: process.pid, startedAt: new Date().toISOString() }));
  writeFileSync(path.join(home, 'endpoint-99999999.json'), JSON.stringify({ url: 'http://127.0.0.1:2/cmc/dsh', token: 'y', pid: 99999999, startedAt: new Date().toISOString() }));
  const endpoints = await discoverEndpoints(home);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].pid, process.pid);
});

test('resolveNativePluginProxyTargets 只给出存活本机端点的 webServer origin，不带 bridge token、不启动宿主', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-proxy-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(bridgeEndpointOrigin('http://127.0.0.1:4567/cmc/dsh'), 'http://127.0.0.1:4567');
  assert.equal(bridgeEndpointOrigin('http://[::1]:8080/cmc/dsh'), 'http://[::1]:8080');
  assert.equal(bridgeEndpointOrigin('https://127.0.0.1:4567/cmc/dsh'), null);
  assert.equal(bridgeEndpointOrigin('http://127.0.0.1/cmc/dsh'), null);
  assert.equal(bridgeEndpointOrigin('http://192.168.1.5:4567/cmc/dsh'), null);
  assert.equal(bridgeEndpointOrigin('not a url'), null);

  assert.deepEqual(await resolveNativePluginProxyTargets({ homeDir: home }), [], '空目录应为无目标（绝不拉起宿主）');

  writeFileSync(path.join(home, `endpoint-${process.pid}.json`), JSON.stringify({ url: 'http://127.0.0.1:4567/cmc/dsh', token: 'bridge-secret', pid: process.pid, startedAt: new Date().toISOString() }));
  writeFileSync(path.join(home, 'endpoint-99999999.json'), JSON.stringify({ url: 'http://127.0.0.1:9999/cmc/dsh', token: 'dead', pid: 99999999, startedAt: new Date(Date.now() + 1000).toISOString() }));
  const targets = await resolveNativePluginProxyTargets({ homeDir: home });
  assert.deepEqual(targets, ['http://127.0.0.1:4567'], '仅存活端点入选，origin 已剥 /cmc/dsh 后缀');
  assert.ok(!JSON.stringify(targets).includes('bridge-secret'), 'bridge token 不得出现在转发目标里');
});

// Full-loop check through the real bridge plugin + real bridge client over
// HTTP/SSE on loopback, with a fake sessionController: enter, discover,
// open, follow increments, prompt/cancel (recorded, never sent to a model).
test('native host passthrough works end-to-end against the real bridge plugin (isolated profile)', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-e2e-'));
  const previousHome = process.env.CMC_DSH_BRIDGE_HOME;
  process.env.CMC_DSH_BRIDGE_HOME = home;
  const prompts = [];
  const cancels = [];
  const streams = new Set();
  const controller = {
    modelCatalog: async () => ({ default: { provider: 'ecnu', model: 'plus' }, groups: [{ id: 'ecnu', name: 'ECNU', models: [{ id: 'plus', name: 'Plus' }] }], failures: [] }),
    list: async () => ({ items: [{ sessionId: 's1', updatedAt: 2000, running: false, blank: false, cwd: 'F:/fixture', projections: { values: { title: 'E2E 会话' } } }] }),
    create: async ({ cwd, sessionId }) => ({ sessionId: sessionId || 'created-e2e' }),
    selectModel: async (selection) => ({ selected: selection }),
    resolveAgent: async (sessionId) => ({ agent: { session: { id: sessionId } } }),
    async *follow(request, signal) {
      const stream = { queue: [], wake: () => {} };
      streams.add(stream);
      const wake = () => stream.wake();
      signal.addEventListener('abort', wake);
      try {
        yield {
          type: 'snapshot',
          header: { version: 4, id: 's1', cwd: 'F:/fixture', createdAt: 1000 },
          cursor: 1,
          records: [{ event: { type: 'user/message', seq: 1, time: 1001, data: { content: '你好' } } }],
          hasMore: false,
          projections: { asOfSeq: 1, values: { title: 'E2E 会话' } },
          assistantStream: { revision: 0 },
        };
        while (!signal.aborted) {
          if (!stream.queue.length) await new Promise((resolve) => { stream.wake = resolve; });
          while (stream.queue.length) yield stream.queue.shift();
        }
      } finally {
        signal.removeEventListener('abort', wake);
        streams.delete(stream);
      }
    },
    prompt: async (input) => { prompts.push(input); return { accepted: true }; },
    cancel: (input) => { cancels.push(input.sessionId); return { cancelled: true }; },
    page: async () => ({ records: [{ event: { type: 'user/message', seq: 1, time: 1001, data: { content: '你好' } } }], hasMore: false }),
  };
  let handler;
  const cleanup = [];
  const send = (frame) => { for (const stream of streams) { stream.queue.push(frame); stream.wake(); } };
  const server = createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const ctx = {
    webServer: { port: server.address().port, register(route) { handler = route.handler; return () => {}; } },
    agents: { get: () => undefined },
    on() {},
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
    inject(_services, fn) { fn({ sessionController: controller, agents: ctx.agents, effect: ctx.effect }); },
  };
  applyBridgePlugin(ctx);
  // The plugin writes its endpoint file once the port is known; give the
  // 50ms writer a tick, then point the host at the isolated home.
  await new Promise((resolve) => setTimeout(resolve, 150));
  if (previousHome === undefined) delete process.env.CMC_DSH_BRIDGE_HOME; else process.env.CMC_DSH_BRIDGE_HOME = previousHome;

  const frames = [];
  const host = new NativeDshHost({ home, onFrame: (f) => frames.push(f) });
  t.after(async () => {
    await host.exit().catch(() => {});
    for (const dispose of cleanup.reverse()) { try { dispose(); } catch {} }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve)).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  });

  const entered = await host.enter();
  assert.ok(entered.capabilities.includes('follow'));
  assert.equal(host.sessions()[0].title, 'E2E 会话');

  const page = await host.page('s1', { maxMessages: 5 });
  assert.equal(page.records[0].data.content, '你好');

  await host.followOpen('e2e-1', 's1');
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) { if (Date.now() > deadline) throw new Error('frame timed out'); await new Promise((r) => setTimeout(r, 10)); }
  };
  await until(() => frames.some((f) => f.kind === 'snapshot'));
  send({ type: 'event', event: { seq: 2, time: 1002, type: 'turn/start', data: { turn: 1 } } });
  send({ type: 'assistant-stream', frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 1, step: 1 } });
  send({ type: 'assistant-stream', frame: { type: 'chunk', revision: 2, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', text: '你好' } } });
  await until(() => frames.some((f) => f.kind === 'assistant-stream' && f.frame.type === 'chunk'));
  assert.ok(frames.some((f) => f.kind === 'event' && f.frame.event.seq === 2), 'follow increment reached the host consumer');

  await host.prompt('s1', 'hello-native', { requestId: 'e2e-prompt-1' });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].requestId, 'e2e-prompt-1');
  await host.cancel('s1');
  assert.deepEqual(cancels, ['s1']);

  await host.exit();
  const delivered = frames.length;
  send({ type: 'event', event: { seq: 3, time: 1003, type: 'turn/end', data: {} } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(frames.length, delivered, 'no frames leak after exit');
});

const until = async (predicate, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('cold-start capability window: enter polls state until capabilities are ready', async (t) => {
  const { host } = makeHost([ep(12, 'slowcaps')], { readyTimeoutMs: 3000 });
  t.after(() => host.exit());
  const entered = await host.enter();
  assert.ok(entered.capabilities.includes('follow'));
  assert.ok(FakeClient.instances[0].stateCalls >= 3);
});

test('no live host: enter spawns once under lock, concurrent enters share it, re-enter reuses', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-spawn-'));
  const endpoints = [];
  let launches = 0;
  const { host } = makeHost(endpoints, {
    home,
    spawn: true,
    launchNativeHost: async () => { launches += 1; endpoints.push(ep(42, 'spawned')); return { pid: 4242 }; },
  });
  t.after(async () => { await host.exit(); rmSync(home, { recursive: true, force: true }); });
  const [a, b] = await Promise.all([host.enter(), host.enter()]);
  assert.equal(launches, 1);
  assert.equal(a.generation, b.generation);
  await host.exit();
  await host.enter();
  assert.equal(launches, 1, 're-enter after exit reuses the spawned host endpoint');
});

test('spawn lock held by a live peer: wait for its endpoint instead of launching a second writer', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-lock-'));
  writeFileSync(path.join(home, 'native-host.spawn.lock'), JSON.stringify({ starterPid: process.pid, childPid: null, startedAt: Date.now(), token: 'peer' }));
  const endpoints = [];
  let launches = 0;
  const { host } = makeHost(endpoints, {
    home,
    spawn: true,
    launchNativeHost: async () => { launches += 1; return { pid: 1 }; },
  });
  t.after(async () => { await host.exit(); rmSync(home, { recursive: true, force: true }); });
  setTimeout(() => endpoints.push(ep(43, 'peer-spawned')), 250);
  const entered = await host.enter();
  assert.equal(launches, 0, 'peer lock means the peer is already spawning');
  assert.equal(entered.pid, 43);
});

test('stale spawn lock (dead pid) is taken over', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-stale-'));
  writeFileSync(path.join(home, 'native-host.spawn.lock'), JSON.stringify({ starterPid: 99999999, childPid: 99999998, startedAt: Date.now() - 1000, token: 'dead' }));
  const endpoints = [];
  let launches = 0;
  const { host } = makeHost(endpoints, {
    home,
    spawn: true,
    launchNativeHost: async () => { launches += 1; endpoints.push(ep(44, 'taken-over')); return { pid: 4444 }; },
  });
  t.after(async () => { await host.exit(); rmSync(home, { recursive: true, force: true }); });
  await host.enter();
  assert.equal(launches, 1);
});

test('transport drop reconnects and resnapshots the open session without resending', async (t) => {
  const endpoints = [ep(10, 'cold')];
  const { host, frames } = makeHost(endpoints, { reconnectWindowMs: 5000 });
  t.after(() => host.exit());
  await host.enter();
  const client1 = FakeClient.instances[0];
  await host.followOpen('f1', 's1');
  client1.emit('session.snapshot', { sessionId: 's1', header: { id: 's1' }, cursor: 1, records: [], projections: { asOfSeq: 1, values: {} }, assistantStream: { revision: 0 } });
  assert.equal(frames.filter((f) => f.kind === 'snapshot').length, 1);

  endpoints.splice(0, 1, ep(11, 'reconnected'));
  client1.emit('close');
  await assert.rejects(host.prompt('s1', 'during-outage', { requestId: 'outage-1' }), (e) => e.code === 'native-dsh/reconnecting');
  await until(() => FakeClient.instances.at(-1) !== client1 && FakeClient.instances.at(-1).calls.attach.includes('s1'));
  const client2 = FakeClient.instances.at(-1);
  assert.deepEqual(client2.calls.attach, ['s1'], 'reconnect re-attaches the open session');
  client2.emit('session.snapshot', { sessionId: 's1', header: { id: 's1' }, cursor: 7, records: [], projections: { asOfSeq: 7, values: {} }, assistantStream: { revision: 0 } });
  await until(() => frames.filter((f) => f.kind === 'snapshot').length >= 2);
  const snapshots = frames.filter((f) => f.kind === 'snapshot');
  assert.equal(snapshots[1].followId, 'f1', 'resnapshot arrives on the same follow');
  assert.equal(snapshots[1].frame.cursor, 7);
  const allPrompts = FakeClient.instances.flatMap((c) => c.calls.prompt);
  assert.equal(allPrompts.length, 0, 'reconnect never resends a prompt');
});

test('reconnect exhaustion ends the episode with a readable error and an ended event', async (t) => {
  const endpoints = [ep(10, 'cold')];
  const { host, frames, sessionsEvents } = makeHost(endpoints, { reconnectWindowMs: 250 });
  t.after(() => host.exit());
  const entered = await host.enter();
  await host.followOpen('f1', 's1');
  endpoints.splice(0, 1);
  FakeClient.instances[0].emit('close');
  await until(() => sessionsEvents.some((s) => s.ended === true));
  assert.equal(host.active, false);
  assert.ok(host.generation > entered.generation);
  assert.ok(frames.some((f) => f.kind === 'error' && /重连超时/.test(f.message)));
});

test('resolveDshLaunch unwraps a .cmd shim to its JS entry under Node (bundled runtime preferred)', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cmc-dsh-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nodeExe = path.join(dir, 'node.exe');
  const bundledNode = path.join(dir, 'bundled-node.exe');
  const cliJs = path.join(dir, 'pkg', 'lib', 'bin.js');
  writeFileSync(nodeExe, '');
  writeFileSync(bundledNode, '');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(path.dirname(cliJs), { recursive: true });
  writeFileSync(cliJs, '');
  const shim = path.join(dir, 'dsh.cmd');
  writeFileSync(shim, `@"${nodeExe}" "${cliJs}" %*`);

  const viaShim = resolveDshLaunch({ executable: shim, homeDir: dir });
  assert.equal(viaShim.command, nodeExe);
  assert.deepEqual(viaShim.argsPrefix, [cliJs]);
  const viaBundled = resolveDshLaunch({ executable: shim, runtimeNode: bundledNode, homeDir: dir });
  assert.equal(viaBundled.command, bundledNode, 'install-bundled runtime wins over the shim node');
  assert.throws(() => resolveDshLaunch({ executable: path.join(dir, 'nope.cmd'), homeDir: dir }), /路径无效/);
});

test('buildNativePatchText keeps provider entries verbatim and inserts only the bridge', () => {
  const desktop = [
    '# comment',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      ecnu:',
    '        baseURL: "https://example.invalid"',
    '- id: ui-chat',
    '  name: "@deepseek-ai/dsh-client-ui-chat"',
    '- insert:',
    '    - id: llm-nested',
    '      name: "@deepseek-ai/dsh-llm-nested"',
    '',
  ].join('\n');
  const text = buildNativePatchText({ desktopPatchText: desktop, bridgePluginPath: 'C:\\Users\\x\\dsh-mobile-bridge.mjs' });
  assert.match(text, /id: llm-pi-ai/);
  assert.match(text, /ecnu:/);
  assert.doesNotMatch(text, /ui-chat/);
  assert.doesNotMatch(text, /llm-nested/);
  assert.match(text, /- insert:\n\s+- id: cmc-dsh-bridge/);
  assert.match(text, /"C:\/Users\/x\/dsh-mobile-bridge\.mjs"/);
});

test('slow start crossing the ready timeout keeps the claim: next enter waits for the same child and never respawns', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-slow-'));
  const endpoints = [];
  let launches = 0;
  let hostRef;
  const launchNativeHost = async ({ stateDir }) => {
    launches += 1;
    const logFile = path.join(stateDir, 'native-host.log');
    writeFileSync(logFile, 'SECRET_PROVIDER_TOKEN should never reach the renderer');
    hostRef.spawnLogFile = logFile;
    setTimeout(() => endpoints.push(ep(45, 'slow')), 1200);
    return { pid: process.pid };
  };
  const made = makeHost(endpoints, { home, spawn: true, spawnReadyTimeoutMs: 300, spawnWaitMs: 6000, launchNativeHost });
  hostRef = made.host;
  const { host } = made;
  t.after(async () => { await host.exit().catch(() => {}); rmSync(home, { recursive: true, force: true }); });

  await assert.rejects(host.enter(), (e) => e.code === 'native-dsh/start-timeout' && /不会重复拉起/.test(e.message) && /native-host\.log/.test(e.message) && !/SECRET_PROVIDER_TOKEN/.test(e.message));
  assert.equal(launches, 1);
  const record = JSON.parse(readFileSync(path.join(home, 'native-host.spawn.lock'), 'utf8'));
  assert.equal(record.childPid, process.pid, 'unconfirmed child stays recorded after timeout');
  assert.equal(record.state, 'unconfirmed');

  const entered = await host.enter();
  assert.equal(entered.pid, 45, 'second enter reuses the still-starting child endpoint');
  assert.equal(launches, 1, 'no second writer was spawned');
  assert.equal(existsSync(path.join(home, 'native-host.spawn.lock')), false, 'owner released the claim by exact token on success');
});

test('live unconfirmed child: concurrent enter reports busy instead of spawning', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-busy-'));
  const endpoints = [];
  let launches = 0;
  const launchNativeHost = async () => { launches += 1; setTimeout(() => endpoints.push(ep(46, 'slow2')), 1500); return { pid: process.pid }; };
  const first = makeHost(endpoints, { home, spawn: true, spawnReadyTimeoutMs: 200, spawnWaitMs: 6000, launchNativeHost });
  t.after(async () => { await first.host.exit().catch(() => {}); rmSync(home, { recursive: true, force: true }); });
  await assert.rejects(first.host.enter(), (e) => e.code === 'native-dsh/start-timeout');
  assert.equal(launches, 1);

  const second = makeHost(endpoints, { home, spawn: true, spawnWaitMs: 300, launchNativeHost });
  await assert.rejects(second.host.enter(), (e) => e.code === 'native-dsh/busy' && /不会重复拉起/.test(e.message));
  assert.equal(launches, 1);
});

test('unparseable lock content: young is waited on, stale is reclaimed only when byte-identical', async (t) => {
  // Young garbage: do not steal (peer may be mid-write).
  const homeYoung = mkdtempSync(path.join(tmpdir(), 'cmc-native-garbage-young-'));
  writeFileSync(path.join(homeYoung, 'native-host.spawn.lock'), 'garbage-not-json');
  const endpointsYoung = [];
  let launchesYoung = 0;
  const young = makeHost(endpointsYoung, { home: homeYoung, spawn: true, launchNativeHost: async () => { launchesYoung += 1; return { pid: 1 }; } });
  t.after(async () => { await young.host.exit().catch(() => {}); rmSync(homeYoung, { recursive: true, force: true }); });
  setTimeout(() => endpointsYoung.push(ep(47, 'peer')), 300);
  await young.host.enter();
  assert.equal(launchesYoung, 0);

  // Stale garbage (mtime 10 min ago, unchanged): reclaim and spawn.
  const homeOld = mkdtempSync(path.join(tmpdir(), 'cmc-native-garbage-old-'));
  const lockOld = path.join(homeOld, 'native-host.spawn.lock');
  writeFileSync(lockOld, 'garbage-not-json');
  const old = new Date(Date.now() - 600000);
  utimesSync(lockOld, old, old);
  const endpointsOld = [];
  let launchesOld = 0;
  const stale = makeHost(endpointsOld, { home: homeOld, spawn: true, launchNativeHost: async () => { launchesOld += 1; endpointsOld.push(ep(48, 'ours')); return { pid: 4848 }; } });
  t.after(async () => { await stale.host.exit().catch(() => {}); rmSync(homeOld, { recursive: true, force: true }); });
  await stale.host.enter();
  assert.equal(launchesOld, 1);
});

test('live starter record is never preempted by age alone', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cmc-native-old-live-'));
  writeFileSync(path.join(home, 'native-host.spawn.lock'), JSON.stringify({ starterPid: process.pid, childPid: null, startedAt: Date.now() - 3600000, updatedAt: Date.now() - 3600000, token: 'peer-old' }));
  const endpoints = [];
  let launches = 0;
  const { host } = makeHost(endpoints, { home, spawn: true, launchNativeHost: async () => { launches += 1; return { pid: 1 }; } });
  t.after(async () => { await host.exit().catch(() => {}); rmSync(home, { recursive: true, force: true }); });
  setTimeout(() => endpoints.push(ep(49, 'peer-old')), 300);
  await host.enter();
  assert.equal(launches, 0, 'an hour-old record with a live starter is still only waited on');
});

test('approval/question answers route back to the raising host, unknown ids fall back to primary, exit releases owners', async (t) => {
  const { host, interactions } = makeHost([ep(20, 'cold'), ep(10, 'live')]);
  t.after(() => host.exit());
  await host.enter();
  const [cold, live] = FakeClient.instances;
  assert.ok(cold && live && cold !== live);

  live.emit('approval.requested', { requestId: 'ap-live', sessionId: 's1', toolName: 'bash' });
  assert.ok(interactions.some((entry) => entry.kind === 'approval.requested' && entry.requestId === 'ap-live'));
  assert.equal(host.interactionOwners.get('ap-live')?.client, live, 'owner recorded against the raising link');
  await host.approvalAnswer('ap-live', 'allow');
  assert.deepEqual(live.answer, { requestId: 'ap-live', decision: 'allow' }, 'answer returned to the live host, not primary');
  assert.equal(cold.answer, undefined, 'primary host never saw the live approval');
  assert.equal(host.interactionOwners.has('ap-live'), false, 'successful answer releases the owner');

  live.emit('question.requested', { requestId: 'q-live', sessionId: 's1', questions: [{ id: 'q1' }] });
  await host.questionAnswer('q-live', [{ id: 'q1', selected: ['是'] }]);
  assert.deepEqual(live.answer, { requestId: 'q-live', answers: [{ id: 'q1', selected: ['是'] }] });
  assert.equal(cold.answer, undefined, 'primary host never saw the live question');

  // A resolved broadcast releases the owner too; a late answer then falls back to primary.
  live.emit('approval.requested', { requestId: 'ap-gone', sessionId: 's1' });
  live.emit('approval.resolved', { requestId: 'ap-gone', sessionId: 's1' });
  assert.equal(host.interactionOwners.has('ap-gone'), false);
  await host.approvalAnswer('ap-gone', 'reject');
  assert.deepEqual(cold.answer, { requestId: 'ap-gone', decision: 'reject' }, 'unknown/expired owners fall back to the primary link');

  await host.questionAnswer('q-unknown', []);
  assert.deepEqual(cold.answer, { requestId: 'q-unknown', answers: [] });

  live.emit('approval.requested', { requestId: 'ap-exit', sessionId: 's1' });
  assert.equal(host.interactionOwners.size, 1);
  await host.exit();
  assert.equal(host.interactionOwners.size, 0, 'exit releases every interaction owner');
});

test('second followOpen replays the cached snapshot to the new follow only, without re-attaching', async (t) => {
  const { host, frames } = makeHost([ep(10, 'cold')]);
  t.after(() => host.exit());
  await host.enter();
  const client = FakeClient.instances[0];
  await host.followOpen('f1', 's1');
  client.emit('session.snapshot', { sessionId: 's1', header: { id: 's1' }, cursor: 5, records: [{ event: { type: 'session', version: 4 } }], hasMore: false, projections: { asOfSeq: 5, values: {} }, assistantStream: { revision: 0 } });
  assert.equal(frames.filter((f) => f.followId === 'f1' && f.kind === 'snapshot').length, 1);

  await host.followOpen('f2', 's1');
  const replayed = frames.filter((f) => f.followId === 'f2' && f.kind === 'snapshot');
  assert.equal(replayed.length, 1, 'new follow immediately receives the cached snapshot');
  assert.equal(replayed[0].frame.cursor, 5);
  assert.equal(frames.filter((f) => f.followId === 'f1' && f.kind === 'snapshot').length, 1, 'replay goes to the new follow only, not the existing one');
  assert.deepEqual(client.calls.attach, ['s1'], 'replay reuses the existing attach');
});
