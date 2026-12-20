// Fake-event regression test for retryable stream disconnects in the
// gateway adapter. Native Codex reports "Reconnecting... 1/5" as an
// `error` notification with willRetry=true inside the SAME turn; the
// adapter must keep that turn open so the running clock (turn/start
// time) and the metrics turn keep the original start, and only a
// willRetry=false error or the turn's own turn.completed may close it.
// Loads the built gateway-transport.js in a vm sandbox with a fake
// local Codex sidecar: no gateway socket writes, no model calls.
// Run (rebuilds the transport first):
//   node --test desktop/dsh-app/retry-turn-timing.test.mjs
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

before(() => {
  execFileSync(process.execPath, [path.join(here, 'build-transport.mjs')], { stdio: 'pipe' });
});

function makeSandbox() {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const apiCalls = [];
  const codexCalls = [];
  const enters = [];
  let codexEventCb = null;
  let generation = 0;
  let muted = false;
  const fake = { historyImpl: null, subscribeStatus: null, publishOnSubscribe: false, listStatus: null, openStatus: null };
  const threadId = 'codex-thread-1';
  const now = '2026-01-01T00:00:00.000Z';
  const row = { id: threadId, title: 'Codex 直连会话', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };

  const emitLocal = (event) => { if (!muted) codexEventCb?.({ type: 'event', generation, event }); };

  const dshChat = {
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (method, requestPath) => {
      apiCalls.push(requestPath);
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/models')) return { models: [], agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }] };
      if (requestPath.startsWith('/api/threads')) return { threads: [], hasMore: false };
      if (requestPath === '/api/projects') return { projects: [] };
      return {};
    },
    upload: async ({ kind, name, mime, data }) => ({ id: `${kind === 'image' ? 'img' : 'file'}-${crypto.randomUUID()}`, name, mime, size: data?.length ?? 0 }),
    localCodexEnter: async () => {
      enters.push('codex');
      generation += 1;
      return { ok: true, value: { generation, protocol: 'desktop-local-stdio-v1', writeEnabled: true } };
    },
    localCodexExit: async () => ({ ok: true, value: {} }),
    localCodexCall: async (method, params = {}) => {
      codexCalls.push([method, params]);
      switch (method) {
        case 'list': { const st = Array.isArray(fake.listStatus) ? (fake.listStatus.length > 1 ? fake.listStatus.shift() : fake.listStatus[0]) : fake.listStatus; return { ok: true, value: { threads: [st ? { ...row, status: st } : row], total: 1, hasMore: false, nextCursor: null } }; }
        case 'projects': return { ok: true, value: { projects: [{ id: 'proj-1', name: 'fixture', path: 'F:\\fixture', trusted: true }] } };
        case 'models': return { ok: true, value: { models: [{ model: 'gpt-fixture', harness: 'codex', available: true }], source: 'fixture' } };
        case 'open': { const r = fake.openStatus ? { ...row, status: fake.openStatus } : row; return { ok: true, value: { thread: r, status: r.status, settings: { model: 'gpt-fixture', effort: 'medium' }, subscribed: false } }; }
        case 'history': return fake.historyImpl ? fake.historyImpl(params) : { ok: true, value: { threadId, hasMore: false, settings: { model: 'gpt-fixture', effort: 'medium' }, events: [] } };
        case 'subscribe': {
          const st = fake.subscribeStatus || row.status;
          const thread = { ...row, status: st };
          if (fake.publishOnSubscribe) codexEventCb?.({ type: 'event', generation, event: { type: 'thread.started', threadId, thread } });
          return { ok: true, value: { thread, status: st, subscribed: true } };
        }
        case 'unsubscribe': return { ok: true, value: { threadId: params.threadId, subscribed: false } };
        default: return { ok: false, code: 'codex-local/test', message: `method ${method} not faked` };
      }
    },
    onLocalCodexEvent: (cb) => { codexEventCb = cb; return () => { codexEventCb = null; }; },
  };

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.style = {};
      this._listeners = {};
      this._text = '';
      this.value = '';
      this.disabled = false;
      this.id = '';
      this.parent = null;
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  }
  const documentStub = {
    getElementById: () => null,
    createElement: (tag) => new FakeNode(tag),
    body: new FakeNode('body'),
  };

  class FakeWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) }));
    }
  }

  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    location: { href: 'http://127.0.0.1:4173/' },
    document: documentStub,
    dshChat,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) fn(event);
      return true;
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(here, 'gateway-transport.js'), 'utf8');
  vm.runInContext(code, context, { filename: 'gateway-transport.js' });
  return { sandbox, apiCalls, codexCalls, enters, emitLocal, rpc: sandbox.__DSH_TRANSPORT__.rpc, threadId, fake, setMuted: (v) => { muted = v; } };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}
function collect(iterator) {
  const frames = [];
  (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        frames.push(next.value);
      }
    } catch { /* iterator returned at test end */ }
  })();
  return frames;
}
const at = (base, offsetMs) => new Date(base + offsetMs).toISOString();
// Snapshot records plus post-snapshot queue events, in journal seq order.
function combinedWire(frames) {
  const snap = frames.find((f) => f.type === 'snapshot');
  const recs = (snap?.records ?? []).map((r) => r?.event ?? r);
  const seen = new Set(recs.map((r) => r.seq));
  const live = frames.filter((f) => f.type === 'event').map((f) => f.event).filter((e) => !seen.has(e.seq));
  return [...recs, ...live].sort((a, b) => a.seq - b.seq);
}
const countWhere = (list, pred) => list.filter(pred).length;
const endsWithKind = (list, kind) => list.filter((e) => e.type === 'turn/end' && e.data?.reason?.kind === kind);

test('willRetry reconnect keeps the original turn start; terminal failure closes; a real new turn re-times', async () => {
  const env = makeSandbox();
  const { rpc, threadId } = env;
  const base = Date.parse('2026-08-10T00:00:00.000Z');

  const eventsIter = rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  const sessionFrames = collect(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  await waitFor(() => env.codexCalls.some(([m]) => m === 'list'), 'codex list');

  const followIter = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const frames = collect(followIter);
  const wire = () => frames.filter((f) => f.type === 'event').map((f) => f.event);
  const endsWith = (reasonKind) => wire().filter((e) => e.type === 'turn/end' && e.data?.reason?.kind === reasonKind);

  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'follow snapshot');
    await tick(50);
    // --- Turn A: 1/5 reconnect, exact duplicate, recovery, completion at +314s (5m14s).
    env.emitLocal({ type: 'turn.started', threadId, turnId: 'turn-A', createdAt: at(base, 0), eventId: 'a-start' });
    await waitFor(() => wire().some((e) => e.type === 'turn/start'), 'turn A start');
    const startA = wire().find((e) => e.type === 'turn/start');
    assert.equal(startA.time, base, 'turn A starts at its own turn.started time');

    const retryError = {
      type: 'error', threadId, turnId: 'turn-A', willRetry: true,
      title: '正在重新连接 1/5', message: 'Reconnecting... 1/5',
      detail: 'Reconnecting... 1/5\n远程主机强迫关闭了一个现有的连接。',
      createdAt: at(base, 60_000), eventId: 'a-err-1',
    };
    env.emitLocal(retryError);
    env.emitLocal({ ...retryError }); // exact replay: fingerprint dedupe must drop it
    await waitFor(() => wire().some((e) => e.type === 'plugin:gateway-error'), 'retry notice');
    await tick(80);
    assert.equal(endsWith('error').length, 0, 'willRetry error must not close the turn as failed');
    const retryNotices = wire().filter((e) => e.type === 'plugin:gateway-error');
    assert.equal(retryNotices.length, 1, 'exact duplicate retry error is filtered');
    assert.equal(retryNotices[0].data.willRetry, true);
    assert.equal(retryNotices[0].data.message, '正在重新连接 1/5');
    assert.equal(
      sessionFrames.filter((f) => f.event === 'api-session/error').length, 0,
      'willRetry error must not raise the terminal api-session/error outlet',
    );

    env.emitLocal({ type: 'message.delta', threadId, turnId: 'turn-A', itemId: 'msg-a1', text: '恢复了', createdAt: at(base, 180_000), eventId: 'a-delta' });
    env.emitLocal({ type: 'turn.completed', threadId, turnId: 'turn-A', status: 'completed', createdAt: at(base, 314_000), eventId: 'a-end' });
    await waitFor(() => endsWith('completed').length === 1, 'turn A completion');

    const startsA = wire().filter((e) => e.type === 'turn/start');
    assert.equal(startsA.length, 1, 'recovery chunk must not renumber into a fresh turn');
    assert.equal(startsA[0].time, base, 'turn start time unchanged after reconnect');
    assert.equal(endsWith('completed')[0].time - startsA[0].time, 314_000, 'running clock spans the full 5m14s, not the recovery moment');
    assert.ok(wire().some((e) => e.type === 'assistant/message'), 'recovered reply flushed in the same turn');

    // --- Turn B: controlled terminal failure (willRetry=false) still closes with the real error.
    const t1 = base + 400_000;
    env.emitLocal({ type: 'turn.started', threadId, turnId: 'turn-B', createdAt: at(base, 400_000), eventId: 'b-start' });
    await waitFor(() => wire().filter((e) => e.type === 'turn/start').length === 2, 'turn B start');
    const startB = wire().filter((e) => e.type === 'turn/start')[1];
    assert.equal(startB.time, t1, 'real new turn re-times from its own start');
    assert.equal(startB.data.turn, startA.data.turn + 1);

    env.emitLocal({
      type: 'error', threadId, turnId: 'turn-B', willRetry: false, code: 'BOOM-1',
      message: '真实失败', createdAt: at(base, 430_000), eventId: 'b-err',
    });
    await waitFor(() => endsWith('error').length === 1, 'turn B terminal error');
    const endB = endsWith('error')[0];
    assert.equal(endB.time, t1 + 30_000);
    assert.equal(endB.data.reason.error.message, '真实失败');
    assert.equal(endB.data.turn, startB.data.turn);
    await waitFor(() => sessionFrames.some((f) => f.event === 'api-session/error'), 'terminal api-session/error raised');

    // A late retry error naming the finished turn A must not disturb anything.
    const noticesBefore = wire().filter((e) => e.type === 'plugin:gateway-error').length;
    env.emitLocal({ ...retryError, eventId: 'a-err-late', createdAt: at(base, 440_000) });
    await tick(120);
    assert.equal(wire().filter((e) => e.type === 'plugin:gateway-error').length, noticesBefore, 'stale-turn retry error ignored');

    // --- Turn C: a genuine new turn after the failure re-times again.
    env.emitLocal({ type: 'turn.started', threadId, turnId: 'turn-C', createdAt: at(base, 500_000), eventId: 'c-start' });
    await waitFor(() => wire().filter((e) => e.type === 'turn/start').length === 3, 'turn C start');
    const startC = wire().filter((e) => e.type === 'turn/start')[2];
    assert.equal(startC.time, base + 500_000, 'new turn after failure starts its own clock');
    env.emitLocal({ type: 'turn.completed', threadId, turnId: 'turn-C', status: 'completed', createdAt: at(base, 510_000), eventId: 'c-end' });
    await waitFor(() => endsWith('completed').length === 2, 'turn C completion');
  } finally {
    try { followIter.return?.(); } catch { /* already closed */ }
    try { eventsIter.return?.(); } catch { /* already closed */ }
  }
});

// Handoff regression: events arriving while the first history fetch is in
// flight (subscribe must capture them) land exactly once, in authoritative
// order; the missing old tail (final answer + real completion) is restored,
// the new turn's image message belongs to the new turn, and the new clock
// starts at the new turn — never at the old turn's start.
test('follow handoff: live tail during gated history lands once in order; new turn re-times', async () => {
  const env = makeSandbox();
  const { rpc, threadId } = env;
  const base = Date.parse('2026-08-10T01:00:00.000Z');
  let releaseHistory;
  const gate = new Promise((resolve) => { releaseHistory = resolve; });
  env.fake.historyImpl = async () => {
    await gate;
    return { ok: true, value: { threadId, hasMore: false, status: 'running', settings: { model: 'gpt-fixture', effort: 'medium' }, events: [
      { type: 'turn.started', threadId, turnId: 'old-turn', createdAt: at(base, 0), eventId: 'old-start' },
      { type: 'user.message', threadId, turnId: 'old-turn', text: '旧问题', createdAt: at(base, 1000), eventId: 'old-user' },
      { type: 'message.delta', threadId, turnId: 'old-turn', itemId: 'final-1', text: '旧轮最终', createdAt: at(base, 60000), eventId: 'old-delta-1' },
    ] } };
  };
  env.fake.subscribeStatus = 'running';
  env.fake.publishOnSubscribe = true;
  env.fake.listStatus = 'running';

  const eventsIter = rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  collect(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  const followIter = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const frames = collect(followIter);
  try {
    await waitFor(() => env.codexCalls.some(([m]) => m === 'history'), 'history fetch started');
    env.emitLocal({ type: 'message.delta', threadId, turnId: 'old-turn', itemId: 'final-1', text: '旧轮最终回复', textComplete: true, createdAt: at(base, 320000), eventId: 'old-final' });
    env.emitLocal({ type: 'turn.completed', threadId, turnId: 'old-turn', status: 'completed', createdAt: at(base, 323000), eventId: 'old-end' });
    env.emitLocal({ type: 'user.message', threadId, text: '看图', images: [{ id: 'img-new-1' }], createdAt: at(base, 400000), eventId: 'new-user' });
    env.emitLocal({ type: 'turn.started', threadId, turnId: 'new-turn', createdAt: at(base, 400000), eventId: 'new-start' });
    env.emitLocal({ type: 'message.delta', threadId, turnId: 'new-turn', itemId: 'prog-1', phase: 'commentary', text: '公开进度', createdAt: at(base, 405000), eventId: 'new-prog' });
    env.emitLocal({ type: 'tool.started', threadId, turnId: 'new-turn', itemId: 'call-1', name: 'exec', createdAt: at(base, 410000), eventId: 'new-tool' });
    releaseHistory();
    await waitFor(() => combinedWire(frames).some((e) => e.type === 'assistant/message' && JSON.stringify(e).includes('旧轮最终回复')), 'old final answer restored');
    await waitFor(() => endsWithKind(combinedWire(frames), 'completed').length === 1, 'old completion restored');
    const wire = combinedWire(frames);
    assert.equal(countWhere(wire, (e) => e.type === 'turn/start' && e.data?.turn === 1), 1, 'old turn starts exactly once');
    assert.equal(countWhere(wire, (e) => e.type === 'assistant/message' && JSON.stringify(e).includes('旧轮最终回复')), 1, 'final answer appears exactly once');
    assert.equal(countWhere(wire, (e) => e.type === 'assistant/message' && e.data?.turn === 1), 1, 'partial delta and final snapshot merge into one assistant message');
    const endOld = endsWithKind(wire, 'completed')[0];
    assert.equal(endOld.time, base + 323000, 'real completion time');
    assert.equal(endOld.data.turn, 1);
    const start2 = wire.filter((e) => e.type === 'turn/start')[1];
    assert.equal(start2.data.turn, 2);
    assert.equal(start2.time, base + 400000, 'new turn clock starts at the new turn, not the old start');
    const userNewIdx = wire.findIndex((e) => e.type === 'user/message' && JSON.stringify(e).includes('img-new-1'));
    assert.ok(userNewIdx > wire.indexOf(endOld), 'new image message lands after the old completion');
    assert.ok(wire.indexOf(start2) < userNewIdx, 'new turn/start precedes its user message');
    assert.equal(countWhere(wire, (e) => e.type === 'assistant/message' && JSON.stringify(e).includes('公开进度')), 1, 'public progress text is visible in the new turn');
    assert.equal(countWhere(wire, (e) => e.type === 'tool/call'), 1, 'tool call follows in the new turn');
    const progIdx = wire.findIndex((e) => JSON.stringify(e).includes('公开进度'));
    const toolIdx = wire.findIndex((e) => e.type === 'tool/call');
    assert.ok(progIdx > userNewIdx && toolIdx > progIdx, 'native order preserved: images -> progress -> tool');
  } finally {
    try { followIter.return?.(); } catch { /* already closed */ }
    try { eventsIter.return?.(); } catch { /* already closed */ }
  }
});

// Idle snapshot regression: a history window whose trailing turn has no
// terminal event (native transcript) must close completed exactly once when
// the subscribe snapshot and thread row say idle — a stale running row and
// an idle thread.started receipt must not strand the final segment.
test('idle subscribe snapshot closes the trailing history turn exactly once', async () => {
  const env = makeSandbox();
  const { rpc, threadId } = env;
  const base = Date.parse('2026-08-10T02:00:00.000Z');
  env.fake.listStatus = ['running', 'idle'];
  env.fake.subscribeStatus = 'idle';
  env.fake.publishOnSubscribe = true;
  env.fake.historyImpl = async () => ({ ok: true, value: { threadId, hasMore: false, status: 'idle', settings: { model: 'gpt-fixture', effort: 'medium' }, events: [
    { type: 'turn.started', threadId, turnId: 'old-turn', createdAt: at(base, 0), eventId: 'old-start' },
    { type: 'user.message', threadId, turnId: 'old-turn', text: '旧问题', createdAt: at(base, 1000), eventId: 'old-user' },
    { type: 'message.delta', threadId, turnId: 'old-turn', itemId: 'final-1', text: '旧轮最终回复', textComplete: true, createdAt: at(base, 320000), eventId: 'old-final' },
  ] } });
  const eventsIter = rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  collect(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  const followIter = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const frames = collect(followIter);
  try {
    await waitFor(() => combinedWire(frames).some((e) => e.type === 'assistant/message' && JSON.stringify(e).includes('旧轮最终回复')), 'trailing final flushed');
    const wire = combinedWire(frames);
    assert.equal(countWhere(wire, (e) => e.type === 'assistant/message' && JSON.stringify(e).includes('旧轮最终回复')), 1, 'final answer flushes exactly once');
    assert.equal(endsWithKind(wire, 'completed').length, 1, 'trailing turn closes completed exactly once');
    assert.equal(countWhere(wire, (e) => e.type === 'turn/start'), 1, 'single turn start');
  } finally {
    try { followIter.return?.(); } catch { /* already closed */ }
    try { eventsIter.return?.(); } catch { /* already closed */ }
  }
});

// Away tail regression: a turn completes while the sidecar is gone between
// two follows of the same session; the second follow must restore the
// missing tail (final + real completion, each once) instead of keeping the
// stale open turn.
test('re-follow after away completion restores the missing old tail exactly once', async () => {
  const env = makeSandbox();
  const { rpc, threadId } = env;
  const base = Date.parse('2026-08-10T03:00:00.000Z');
  const oldEvents = [
    { type: 'turn.started', threadId, turnId: 'old-turn', createdAt: at(base, 0), eventId: 'old-start' },
    { type: 'user.message', threadId, turnId: 'old-turn', text: '旧问题', createdAt: at(base, 1000), eventId: 'old-user' },
    { type: 'message.delta', threadId, turnId: 'old-turn', itemId: 'final-1', text: '旧回复前半', createdAt: at(base, 60000), eventId: 'old-delta-1' },
  ];
  let historyCall = 0;
  env.fake.historyImpl = async () => {
    historyCall += 1;
    if (historyCall === 1) return { ok: true, value: { threadId, hasMore: false, status: 'running', settings: { model: 'gpt-fixture', effort: 'medium' }, events: oldEvents } };
    return { ok: true, value: { threadId, hasMore: false, status: 'idle', settings: { model: 'gpt-fixture', effort: 'medium' }, events: [
      ...oldEvents,
      { type: 'message.delta', threadId, turnId: 'old-turn', itemId: 'final-1', text: '旧轮最终回复', textComplete: true, createdAt: at(base, 320000), eventId: 'old-final' },
      { type: 'turn.completed', threadId, turnId: 'old-turn', status: 'completed', createdAt: at(base, 323000), eventId: 'old-end' },
    ] } };
  };
  env.fake.subscribeStatus = 'running';
  env.fake.publishOnSubscribe = true;
  const eventsIter = rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  collect(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  const follow1 = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const frames1 = collect(follow1);
  try {
    await waitFor(() => frames1.some((f) => f.type === 'snapshot'), 'first follow snapshot');
    await tick(80);
    env.setMuted(true);
    env.emitLocal({ type: 'message.delta', threadId, turnId: 'old-turn', itemId: 'final-1', text: '旧轮最终回复', textComplete: true, createdAt: at(base, 320000), eventId: 'old-final' });
    env.emitLocal({ type: 'turn.completed', threadId, turnId: 'old-turn', status: 'completed', createdAt: at(base, 323000), eventId: 'old-end' });
    env.setMuted(false);
    try { follow1.return?.(); } catch { /* already closed */ }
    await tick(50);
    env.fake.subscribeStatus = 'idle';
    const follow2 = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
    const frames2 = collect(follow2);
    try {
      await waitFor(() => combinedWire(frames2).some((e) => e.type === 'assistant/message' && JSON.stringify(e).includes('旧轮最终回复')), 'away tail restored on re-follow');
      const wire = combinedWire(frames2);
      assert.equal(countWhere(wire, (e) => e.type === 'turn/start' && e.data?.turn === 1), 1, 'old turn starts exactly once');
      assert.equal(countWhere(wire, (e) => e.type === 'assistant/message' && JSON.stringify(e).includes('旧轮最终回复')), 1, 'restored final answer appears exactly once');
      assert.equal(endsWithKind(wire, 'completed').length, 1, 'real completion appears exactly once');
      assert.equal(endsWithKind(wire, 'completed')[0].time, base + 323000, 'real completion time');
    } finally {
      try { follow2.return?.(); } catch { /* already closed */ }
    }
  } finally {
    try { eventsIter.return?.(); } catch { /* already closed */ }
  }
});
