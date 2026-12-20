// Regression test for DSH Codex timeline duplicate / ordering:
// same assistant item delivered as increments + a completion snapshot must
// render once (exact prefix, missed early increments, trimmed snapshot);
// a history window that lands after live events already converted must
// not re-insert the live turn (native user + commentary); two genuinely
// identical segments under different item ids stay twice.
// Run: node --test desktop/dsh-app/timeline-dedupe.test.mjs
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

function makeSandbox({ historyEvents = [], historyDelayMs = 0 } = {}) {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const codexCalls = [];
  const enters = [];
  let codexEventCb = null;
  let generation = 0;
  const threadId = 'codex-thread-1';
  const now = '2026-01-01T00:00:00.000Z';
  const row = { id: threadId, title: 'Codex 直连会话', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const emitLocal = (event) => codexEventCb?.({ type: 'event', generation, event });
  const dshChat = {
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (requestPath) => {
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/models')) return { models: [], agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }] };
      if (requestPath.startsWith('/api/threads')) return { threads: [], hasMore: false };
      if (requestPath === '/api/projects') return { projects: [] };
      return {};
    },
    upload: async ({ kind }) => ({ id: `${kind}-${crypto.randomUUID()}`, name: 'x', mime: 'application/octet-stream', size: 1 }),
    localCodexEnter: async () => {
      enters.push('codex');
      generation += 1;
      return { ok: true, value: { generation, protocol: 'desktop-local-stdio-v1', writeEnabled: true } };
    },
    localCodexExit: async () => ({ ok: true, value: {} }),
    localCodexCall: async (method, params = {}) => {
      codexCalls.push([method, params]);
      switch (method) {
        case 'list': return { ok: true, value: { threads: [row], total: 1, hasMore: false, nextCursor: null } };
        case 'projects': return { ok: true, value: { projects: [{ id: 'proj-1', name: 'fixture', path: 'F:\\fixture', trusted: true }] } };
        case 'models': return { ok: true, value: { models: [{ model: 'gpt-fixture', harness: 'codex', available: true }], source: 'fixture' } };
        case 'open': return { ok: true, value: { thread: row, status: row.status, settings: { model: 'gpt-fixture', effort: 'medium' }, subscribed: false } };
        case 'history': {
          if (historyDelayMs) await new Promise((r) => setTimeout(r, historyDelayMs));
          return { ok: true, value: { threadId, hasMore: false, settings: { model: 'gpt-fixture', effort: 'medium' }, events: historyEvents } };
        }
        case 'subscribe': return { ok: true, value: { thread: row, subscribed: true } };
        case 'unsubscribe': return { ok: true, value: { threadId: params.threadId, subscribed: false } };
        default: return { ok: false, code: 'codex-local/test', message: `method ${method} not faked` };
      }
    },
    onLocalCodexEvent: (cb) => { codexEventCb = cb; return () => { codexEventCb = null; }; },
  };
  class FakeNode {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this._listeners = {}; this._text = ''; this.id = ''; this.parent = null; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  }
  const documentStub = { getElementById: () => null, createElement: (tag) => new FakeNode(tag), body: new FakeNode('body') };
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { this.readyState = 1; queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) })); }
  }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    location: { href: 'http://127.0.0.1:4173/' },
    document: documentStub,
    dshChat,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event) { for (const fn of listeners.get(event.type) ?? []) fn(event); return true; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(here, 'gateway-transport.js'), 'utf8');
  vm.runInContext(code, context, { filename: 'gateway-transport.js' });
  return { sandbox, codexCalls, enters, emitLocal, rpc: sandbox.__DSH_TRANSPORT__.rpc, threadId };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (predicate()) return; await tick(10); }
  assert.fail(`timed out waiting for ${label}`);
}
function collect(iterator) {
  const frames = [];
  (async () => {
    try { for (;;) { const next = await iterator.next(); if (next.done) break; frames.push(next.value); } }
    catch { /* closed at test end */ }
  })();
  return frames;
}
async function boot(env) {
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  collect(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  await waitFor(() => env.codexCalls.some(([m]) => m === 'list'), 'codex list');
  return eventsIter;
}
function openFollow(env) {
  const iter = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const frames = collect(iter);
  return { iter, frames };
}
// All wire events visible to the client: opening snapshot records first,
// then live follow frames (seq order is what the journal renders).
function wireEvents(frames) {
  const out = [];
  for (const f of frames) {
    if (f.type === 'snapshot') {
      for (const r of f.records ?? []) { if (r.type === 'event') out.push(r.event); }
    } else if (f.type === 'event') {
      out.push(f.event);
    }
  }
  return out;
}
const textsOf = (events, type) => events.filter((e) => e.type === type)
  .flatMap((e) => (e.data?.message?.content ?? e.data?.content ?? []))
  .filter((p) => p?.type === 'text').map((p) => p.text);
const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;

test('live commentary increments + completion snapshot render exactly once', async () => {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-1' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-1', text: '看看时间线' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '正在检查' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '时间线' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '正在检查时间线', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-1', status: 'completed' });
    await tick(800);
    await waitFor(() => wireEvents(frames).some((e) => e.type === 'turn/end'), 'turn end');
    await tick(60);
    const joined = textsOf(wireEvents(frames), 'assistant/message').join('\n');
    assert.equal(countOccurrences(joined, '正在检查时间线'), 1, `commentary once, got: ${JSON.stringify(joined)}`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('snapshot after missed early increments still renders the item once (no tail+full duplication)', async () => {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-1' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-1', text: '看看时间线' });
    // Subscription landed mid-item: only the tail increment is seen live.
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '时间线' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '正在检查时间线', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-1', status: 'completed' });
    await waitFor(() => wireEvents(frames).some((e) => e.type === 'turn/end'), 'turn end');
    await tick(60);
    const joined = textsOf(wireEvents(frames), 'assistant/message').join('\n');
    assert.equal(countOccurrences(joined, '正在检查时间线'), 1, `commentary once, got: ${JSON.stringify(joined)}`);
    assert.ok(!joined.includes('时间线正在检查'), `no tail+full concat, got: ${JSON.stringify(joined)}`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('trimmed completion snapshot against untrimmed increments renders once', async () => {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-1' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-1', text: '看看时间线' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: ' 正在检查' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '时间线\n' });
    // Rollout/history form trims the completed message text.
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId: 'c1', phase: 'commentary', text: '正在检查时间线', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-1', status: 'completed' });
    await waitFor(() => wireEvents(frames).some((e) => e.type === 'turn/end'), 'turn end');
    await tick(60);
    const joined = textsOf(wireEvents(frames), 'assistant/message').join('\n');
    assert.equal(countOccurrences(joined, '正在检查时间线'), 1, `commentary once, got: ${JSON.stringify(joined)}`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('two genuinely identical commentary segments under different item ids both stay', async () => {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-1' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-1', text: '继续' });
    for (const itemId of ['c1', 'c2']) {
      env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId, phase: 'commentary', text: '同样的进度' });
      env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-1', itemId, phase: 'commentary', text: '同样的进度', textComplete: true, textSnapshot: true });
    }
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-1', status: 'completed' });
    await waitFor(() => wireEvents(frames).some((e) => e.type === 'turn/end'), 'turn end');
    await tick(60);
    const joined = textsOf(wireEvents(frames), 'assistant/message').join('\n');
    assert.equal(countOccurrences(joined, '同样的进度'), 2, `two real identical segments kept, got: ${JSON.stringify(joined)}`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('native user message arriving live between turn.started and reply is visible before the reply', async () => {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-native' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-native', text: '报障：时间线重复' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-native', itemId: 'f1', phase: 'final_answer', text: '已定位重复来源' });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-native', status: 'completed' });
    await waitFor(() => wireEvents(frames).some((e) => e.type === 'turn/end'), 'turn end');
    await tick(60);
    const events = wireEvents(frames);
    const users = textsOf(events, 'user/message');
    assert.deepEqual(users, ['报障：时间线重复'], `native user visible once, got ${JSON.stringify(users)}`);
    const userSeq = events.find((e) => e.type === 'user/message')?.seq;
    const replySeq = events.find((e) => e.type === 'assistant/message')?.seq;
    assert.ok(userSeq !== undefined && replySeq !== undefined && userSeq < replySeq, `user (${userSeq}) ordered before reply (${replySeq})`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('history landing after live conversion does not duplicate the live turn and keeps native user ordered', async () => {
  const T0 = '2026-08-10T14:31:00.000Z';
  const T1 = '2026-08-10T14:33:00.000Z';
  const T2 = '2026-08-10T14:34:00.000Z';
  // History form (rollout projection): createdAt + history eventIds, user
  // without turnId, completed messages trimmed — none of the fingerprints
  // match the live local forms below.
  const historyEvents = [
    { type: 'user.message', threadId: 'codex-thread-1', text: '旧问题', createdAt: T0, eventId: 'history:codex-thread-1:rollout.jsonl:10' },
    { type: 'turn.started', threadId: 'codex-thread-1', turnId: 'turn-live', createdAt: T1, eventId: 'history:codex-thread-1:rollout.jsonl:11' },
    { type: 'user.message', threadId: 'codex-thread-1', text: '原生报障', createdAt: T1, eventId: 'history:codex-thread-1:rollout.jsonl:12' },
    { type: 'message.delta', threadId: 'codex-thread-1', turnId: 'turn-live', itemId: 'c1', phase: 'commentary', text: '正在检查时间线', textComplete: true, createdAt: T2, eventId: 'history:codex-thread-1:rollout.jsonl:13' },
    { type: 'message.delta', threadId: 'codex-thread-1', turnId: 'turn-live', itemId: 'f1', phase: 'final_answer', text: '已定位重复来源', textComplete: true, createdAt: T2, eventId: 'history:codex-thread-1:rollout.jsonl:14' },
    { type: 'turn.completed', threadId: 'codex-thread-1', turnId: 'turn-live', status: 'completed', createdAt: T2, eventId: 'history:codex-thread-1:rollout.jsonl:15' },
  ];
  const env = makeSandbox({ historyEvents, historyDelayMs: 350 });
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    // Live turn converts BEFORE the delayed history resolves (async snapshot race).
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-live' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-live', text: '原生报障' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-live', itemId: 'c1', phase: 'commentary', text: '正在检查' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-live', itemId: 'c1', phase: 'commentary', text: '时间线' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-live', itemId: 'c1', phase: 'commentary', text: '正在检查时间线', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-live', itemId: 'f1', phase: 'final_answer', text: '已定位重复来源' });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-live', status: 'completed' });
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'follow snapshot after history+live merge');
    await tick(120);
    const events = wireEvents(frames);
    const users = textsOf(events, 'user/message');
    assert.deepEqual(users, ['旧问题', '原生报障'], `users visible once each, in order, got ${JSON.stringify(users)}`);
    const joined = textsOf(events, 'assistant/message').join('\n');
    assert.equal(countOccurrences(joined, '正在检查时间线'), 1, `commentary once across live+history, got: ${JSON.stringify(joined)}`);
    assert.equal(countOccurrences(joined, '已定位重复来源'), 1, `final once across live+history, got: ${JSON.stringify(joined)}`);
    const nativeUser = events.filter((e) => e.type === 'user/message').at(-1);
    const firstReply = events.find((e) => e.type === 'assistant/message');
    assert.ok(firstReply && nativeUser.seq < firstReply.seq, `native user seq ${nativeUser?.seq} before first reply seq ${firstReply?.seq}`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('only native completion ends a turn across unlabelled history user input', async () => {
  const begin = '2026-01-01T00:00:00.000Z';
  const end = '2026-01-01T00:04:00.000Z';
  const env = makeSandbox({historyEvents: [
    {type: 'turn.started', turnId: 'original', createdAt: begin},
    {type: 'user.message', text: '?????', createdAt: '2026-01-01T00:00:01.000Z'},
    {type: 'message.delta', text: '???', itemId: 'partial', phase: 'commentary', textComplete: true, createdAt: '2026-01-01T00:01:00.000Z'},
    {type: 'user.message', text: '\n# Files mentioned by the user:\n\n## image.png:\nC:/temp/image.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user\'s request.\n\n## My request:\n?????', createdAt: '2026-01-01T00:02:00.000Z'},
    {type: 'tool.started', itemId: 'check', toolName: 'exec_command', createdAt: '2026-01-01T00:03:00.000Z'},
    {type: 'tool.completed', itemId: 'check', status: 'ok', createdAt: '2026-01-01T00:03:01.000Z'},
    {type: 'turn.completed', turnId: 'original', status: 'completed', createdAt: end},
  ]});
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  try {
    await waitFor(() => frames.some(f => f.type === 'snapshot'), 'snapshot');
    const wire = wireEvents(frames);
    assert.deepEqual(textsOf(wire, 'user/message'), ['?????', '?????']);
    assert.deepEqual(wire.filter(e => e.type === 'turn/start').map(e => e.time), [Date.parse(begin)]);
    assert.deepEqual(wire.filter(e => e.type === 'turn/end').map(e => e.time), [Date.parse(end)]);
    assert.ok(wire.findIndex(e => e.type === 'tool/result') < wire.findIndex(e => e.type === 'turn/end'));
  } finally { void iter.return?.(); void eventsIter.return?.(); }
});

test('a missing terminal event does not charge idle time to the prior native turn', async () => {
  const priorStart = '2026-01-01T12:00:00.000Z';
  const priorActivity = '2026-01-01T12:19:26.000Z';
  const currentStart = '2026-01-01T12:28:14.000Z';
  const env = makeSandbox({historyEvents: [
    {type: 'turn.started', turnId: 'prior', createdAt: priorStart},
    {type: 'user.message', text: '旧轮次', createdAt: priorStart},
    {type: 'message.delta', turnId: 'prior', itemId: 'last-activity', text: '旧轮最后活动', createdAt: priorActivity},
    {type: 'turn.started', turnId: 'current', createdAt: currentStart},
    {type: 'user.message', text: '新轮次', createdAt: currentStart},
  ]});
  const eventsIter = await boot(env);
  const {iter, frames} = openFollow(env);
  try {
    await waitFor(() => frames.some(f => f.type === 'snapshot'), 'snapshot');
    const events = wireEvents(frames);
    const end = events.find(event => event.type === 'turn/end');
    // Replay boundary: the later turn proves this one ended, so it closes
    // completed (folds) — but the idle gap still must not be charged to it.
    assert.equal(end.data.reason.kind, 'completed');
    assert.equal(end.time, Date.parse(priorActivity));
    assert.equal(events.filter(event => event.type === 'turn/start').at(-1).time, Date.parse(currentStart));
  } finally { void iter.return?.(); void eventsIter.return?.(); }
});

// Overlapping cross-turn fixture: the previous turn's public commentary is
// already published (increments + completion snapshot, flushed before its
// tool), the turn completes, then a new turn starts (new user, its own
// public progress, its current tool). Only AFTER the new tool starts does
// a late copy of the old commentary arrive. The old text must stay exactly
// once, in the old turn; the new turn's progress/tool order must be intact;
// and a genuinely new unlabelled delta in the new turn must still render.
async function runLateOldCommentaryScenario(lateOldCommentary) {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-old' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-old', text: '旧轮问题' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '旧轮公开' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '进度' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '旧轮公开进度', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'tool.started', threadId: T, turnId: 'turn-old', itemId: 'tool-old', toolName: 'exec_command' });
    env.emitLocal({ type: 'tool.completed', threadId: T, turnId: 'turn-old', itemId: 'tool-old', status: 'ok' });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-old', status: 'completed' });
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-new' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-new', text: '新轮问题' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-new', itemId: 'c-new', phase: 'commentary', text: '新轮公开进度', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'tool.started', threadId: T, turnId: 'turn-new', itemId: 'tool-new', toolName: 'read_file' });
    env.emitLocal(lateOldCommentary(T));
    env.emitLocal({ type: 'message.delta', threadId: T, phase: 'commentary', text: '新轮补充进度' });
    env.emitLocal({ type: 'tool.completed', threadId: T, turnId: 'turn-new', itemId: 'tool-new', status: 'ok' });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-new', status: 'completed' });
    await waitFor(() => wireEvents(frames).filter((e) => e.type === 'turn/end').length >= 2, 'two turn ends');
    await tick(60);
    return { events: wireEvents(frames), frames };
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
}
function assertLateOldCommentaryScenario({ events, frames }, label) {
  const joined = textsOf(events, 'assistant/message').join('\n');
  assert.equal(countOccurrences(joined, '旧轮公开进度'), 1, `${label}: old commentary once, got: ${JSON.stringify(joined)}`);
  assert.equal(countOccurrences(joined, '新轮公开进度'), 1, `${label}: new commentary once, got: ${JSON.stringify(joined)}`);
  assert.equal(countOccurrences(joined, '新轮补充进度'), 1, `${label}: unlabelled new delta kept, got: ${JSON.stringify(joined)}`);
  const seqWithText = (needle) => events.find((e) => e.type === 'assistant/message' && JSON.stringify(e.data ?? {}).includes(needle))?.seq;
  const ends = events.filter((e) => e.type === 'turn/end');
  const newUserSeq = events.find((e) => e.type === 'user/message' && textsOf([e], 'user/message')[0] === '新轮问题')?.seq;
  const newToolSeq = events.find((e) => e.type === 'tool/call' && JSON.stringify(e.data ?? {}).includes('tool-new'))?.seq;
  const oldSeq = seqWithText('旧轮公开进度');
  const newSeq = seqWithText('新轮公开进度');
  assert.ok(oldSeq !== undefined && oldSeq < ends[0].seq, `${label}: old commentary stays in old turn (seq ${oldSeq} < end ${ends[0]?.seq})`);
  assert.ok(newUserSeq !== undefined && ends[0].seq < newUserSeq && newUserSeq < newSeq, `${label}: new user before new progress (end ${ends[0]?.seq} < user ${newUserSeq} < progress ${newSeq})`);
  assert.ok(newSeq !== undefined && newToolSeq !== undefined && newSeq < newToolSeq && newToolSeq < ends[1].seq, `${label}: new progress before current tool, tool before new end (${newSeq} < ${newToolSeq} < ${ends[1]?.seq})`);
  // The local entry coalesces same-item increments into one chunk, so the
  // original publication is one full-text chunk — exactly one may exist,
  // and it must arrive before the new turn's tool/call frame.
  const oldChunks = frames.filter((f) => f.type === 'assistant-stream' && f.frame?.chunk?.text === '旧轮公开进度');
  assert.equal(oldChunks.length, 1, `${label}: exactly one old full-text stream chunk, got ${oldChunks.length}`);
  const newToolFrameIdx = frames.findIndex((f) => f.type === 'event' && f.event?.type === 'tool/call' && JSON.stringify(f.event?.data ?? {}).includes('tool-new'));
  assert.ok(newToolFrameIdx >= 0 && frames.indexOf(oldChunks[0]) < newToolFrameIdx, `${label}: original old chunk precedes the new tool frame`);
}

test('late previous-turn commentary snapshot (history form, old turnId) after new-turn tool does not reappear under it', async () => {
  const result = await runLateOldCommentaryScenario((T) => ({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '旧轮公开进度', textComplete: true, createdAt: '2026-01-01T00:01:00.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:42' }));
  assertLateOldCommentaryScenario(result, 'turnId form');
});

test('late previous-turn commentary snapshot without turnId (same itemId) after new-turn tool does not reappear under it', async () => {
  const result = await runLateOldCommentaryScenario((T) => ({ type: 'message.delta', threadId: T, itemId: 'c-old', phase: 'commentary', text: '旧轮公开进度', textComplete: true, createdAt: '2026-01-01T00:01:00.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:42' }));
  assertLateOldCommentaryScenario(result, 'no-turnId form');
});

test('delayed history window landing after the new turn tool does not duplicate the previous turn commentary', async () => {
  const historyEvents = [
    { type: 'turn.started', threadId: 'codex-thread-1', turnId: 'turn-old', createdAt: '2026-01-01T00:00:00.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:20' },
    { type: 'user.message', threadId: 'codex-thread-1', text: '旧轮问题', createdAt: '2026-01-01T00:00:01.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:21' },
    { type: 'message.delta', threadId: 'codex-thread-1', turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '旧轮公开进度', textComplete: true, createdAt: '2026-01-01T00:00:02.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:22' },
    { type: 'tool.started', threadId: 'codex-thread-1', turnId: 'turn-old', itemId: 'tool-old', toolName: 'exec_command', createdAt: '2026-01-01T00:00:03.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:23' },
    { type: 'tool.completed', threadId: 'codex-thread-1', turnId: 'turn-old', itemId: 'tool-old', status: 'ok', createdAt: '2026-01-01T00:00:04.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:24' },
    { type: 'turn.completed', threadId: 'codex-thread-1', turnId: 'turn-old', status: 'completed', createdAt: '2026-01-01T00:00:05.000Z', eventId: 'history:codex-thread-1:rollout.jsonl:25' },
  ];
  const env = makeSandbox({ historyEvents, historyDelayMs: 1500 });
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  const T = env.threadId;
  try {
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-old' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-old', text: '旧轮问题' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '旧轮公开' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '进度' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-old', itemId: 'c-old', phase: 'commentary', text: '旧轮公开进度', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'tool.started', threadId: T, turnId: 'turn-old', itemId: 'tool-old', toolName: 'exec_command' });
    env.emitLocal({ type: 'tool.completed', threadId: T, turnId: 'turn-old', itemId: 'tool-old', status: 'ok' });
    env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'turn-old', status: 'completed' });
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-new' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-new', text: '新轮问题' });
    env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'turn-new', itemId: 'c-new', phase: 'commentary', text: '新轮公开进度', textComplete: true, textSnapshot: true });
    env.emitLocal({ type: 'tool.started', threadId: T, turnId: 'turn-new', itemId: 'tool-new', toolName: 'read_file' });
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'follow snapshot after delayed history');
    await tick(120);
    const events = wireEvents(frames);
    const joined = textsOf(events, 'assistant/message').join('\n');
    assert.equal(countOccurrences(joined, '旧轮公开进度'), 1, `old commentary once across delayed history, got: ${JSON.stringify(joined)}`);
    assert.equal(countOccurrences(joined, '新轮公开进度'), 1, `new commentary once, got: ${JSON.stringify(joined)}`);
    assert.deepEqual(textsOf(events, 'user/message'), ['旧轮问题', '新轮问题']);
    const seqWithText = (needle) => events.find((e) => e.type === 'assistant/message' && JSON.stringify(e.data ?? {}).includes(needle))?.seq;
    const newToolSeq = events.find((e) => e.type === 'tool/call' && JSON.stringify(e.data ?? {}).includes('tool-new'))?.seq;
    assert.ok(seqWithText('新轮公开进度') < newToolSeq, 'new progress ordered before current tool');
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

// Structured subagent receipts (server event.subagentReceipt): roundId is
// the true round.id string (identity), roundOrdinal is the rounds.rowid
// (ordering only), version is the resultVersion hash (identity only,
// never ordered). Duplicates and expired receipts drop whole; same-round
// updates with a new hash apply; an older round can never flip a newer
// round's card back. Legacy detail protocol is unchanged, and legacy
// notifications carrying the rowid as a numeric roundId (no roundOrdinal)
// still order by that value.
test('structured subagent receipts: rowid order + hash idempotency, no state回跳', async () => {
  const TASK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const TASK_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const CHILD_A = 'child-a';
  const H1 = '0a1b2c3d4e5f6071', H2 = '1b2c3d4e5f607182', H3 = '2c3d4e5f60718293';
  const CALL_A1 = 'subagent-notification:taskA:round-1';
  const CALL_A2 = 'subagent-notification:taskA:round-2';
  const env = makeSandbox();
  const T = env.threadId;
  await boot(env);
  const { iter, frames } = openFollow(env);
  const at = (s) => `2026-01-01T00:01:${String(s).padStart(2, '0')}.000Z`;
  const resultsFor = (callId) => wireEvents(frames)
    .filter((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === callId)
    .map((e) => e.data);
  const childState = (id) => env.sandbox.__cmcChildStates?.[id]?.state;
  try {
    env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'turn-r1', createdAt: at(0), eventId: 'ev-rc-ts' });
    env.emitLocal({ type: 'user.message', threadId: T, turnId: 'turn-r1', text: '看子代理结果', createdAt: at(1), eventId: 'ev-rc-user' });
    const emitReceipt = (n, { rowid, roundName, state, version, status = 'ok' }) => env.emitLocal({
      type: 'tool.completed', threadId: T, turnId: 'turn-r1',
      itemId: 'subagent-notification:taskA', status,
      detail: `子代理结果\n轮次：${roundName}\n收尾说明`,
      createdAt: at(n), eventId: `ev-rc-${n}`,
      subagentReceipt: { taskId: TASK_A, childId: CHILD_A, roundId: roundName, roundOrdinal: rowid, state, version },
    });

    // First terminal receipt for round rowid 101: settles ok, cache completed.
    emitReceipt(2, { rowid: 101, roundName: 'round-1', state: 'completed', version: H1 });
    await waitFor(() => resultsFor(CALL_A1).length === 1, 'first receipt result');
    assert.equal(resultsFor(CALL_A1)[0].error, undefined, 'completed receipt settles without error');
    assert.equal(childState(CHILD_A), 'completed');
    assert.equal(childState(TASK_A), 'completed', 'taskId cache entry follows the receipt');

    // Exact duplicate (fresh eventId, same round + same hash): dropped whole.
    emitReceipt(3, { rowid: 101, roundName: 'round-1', state: 'completed', version: H1 });
    await tick(300);
    assert.equal(resultsFor(CALL_A1).length, 1, 'duplicate receipt emits no second result');

    // Same round + same hash but a different claimed state: the hash is the
    // version identity, so this is the same processed version — dropped.
    emitReceipt(4, { rowid: 101, roundName: 'round-1', state: 'failed', version: H1 });
    await tick(300);
    assert.equal(resultsFor(CALL_A1).length, 1, 'already-processed version cannot re-enter');
    assert.equal(childState(CHILD_A), 'completed', 'processed-version replay cannot flip the card');

    // Same round, new hash: legitimate same-round update applies.
    emitReceipt(5, { rowid: 101, roundName: 'round-1', state: 'failed', version: H2 });
    await waitFor(() => resultsFor(CALL_A1).length === 2, 'same-round update');
    assert.equal(resultsFor(CALL_A1)[1].message.isError, true, 'failed update settles as error');
    assert.equal(childState(CHILD_A), 'failed');

    // Replay of the superseded hash: dropped (no state回跳).
    emitReceipt(6, { rowid: 101, roundName: 'round-1', state: 'completed', version: H1 });
    await tick(300);
    assert.equal(resultsFor(CALL_A1).length, 2, 'superseded version replay is dropped');
    assert.equal(childState(CHILD_A), 'failed', 'old version cannot flip the card back');

    // New round (identity round-2, ordinal 102) supersedes even when its
    // result hash equals an older round's hash (hash identity is scoped
    // to the current round).
    emitReceipt(7, { rowid: 102, roundName: 'round-2', state: 'interrupted', version: H1 });
    await waitFor(() => resultsFor(CALL_A2).length === 1, 'new-round receipt');
    assert.equal(resultsFor(CALL_A2)[0].error?.code, 'interrupted', 'interrupted receipt settles as stopped');
    assert.equal(childState(CHILD_A), 'interrupted');

    // Older round with a never-seen hash: still expired by ordinal.
    emitReceipt(8, { rowid: 101, roundName: 'round-1', state: 'completed', version: H3 });
    await tick(300);
    assert.equal(resultsFor(CALL_A1).length, 2, 'older-round receipt is dropped regardless of hash');
    assert.equal(childState(CHILD_A), 'interrupted', 'newer round survives an older-round replay');

    // Legacy protocol (no receipt field): detail/status path unchanged.
    env.emitLocal({
      type: 'tool.completed', threadId: T, turnId: 'turn-r1',
      itemId: 'subagent-notification:taskB', status: 'error',
      detail: '子代理结果\n轮次：round-1\n旧协议失败',
      createdAt: at(9), eventId: 'ev-rc-legacy',
    });
    await waitFor(() => resultsFor('subagent-notification:taskB:round-1').length === 1, 'legacy result');
    assert.equal(resultsFor('subagent-notification:taskB:round-1')[0].message.isError, true, 'legacy error status still settles as error');

    // Invalid receipt (non-terminal state): ignored as a receipt, legacy
    // fields settle the card, and no child-state dispatch happens.
    env.emitLocal({
      type: 'tool.completed', threadId: T, turnId: 'turn-r1',
      itemId: 'subagent-notification:taskC', status: 'ok',
      detail: '子代理结果\n轮次：round-1\n进行中',
      createdAt: at(10), eventId: 'ev-rc-invalid',
      subagentReceipt: { taskId: TASK_C, childId: 'child-c', roundId: 'round-3', roundOrdinal: 103, state: 'running', version: H3 },
    });
    await waitFor(() => resultsFor('subagent-notification:taskC:round-1').length === 1, 'invalid-receipt legacy result');
    assert.equal(resultsFor('subagent-notification:taskC:round-1')[0].error, undefined, 'invalid receipt falls back to legacy ok status');
    assert.equal(childState('child-c'), undefined, 'invalid receipt never dispatches child state');

    // Legacy notification (numeric rowid as roundId, no roundOrdinal):
    // parses onto the same ordinal scale — current-round duplicate drops,
    // older legacy ordinal expires against the applied round 102.
    const H4 = '3d4e5f60718293a4';
    env.emitLocal({
      type: 'tool.completed', threadId: T, turnId: 'turn-r1',
      itemId: 'subagent-notification:taskA', status: 'ok',
      detail: '子代理结果\n轮次：round-2\n旧格式重复',
      createdAt: at(11), eventId: 'ev-rc-legacy-102',
      subagentReceipt: { taskId: TASK_A, childId: CHILD_A, roundId: 102, state: 'completed', version: H1 },
    });
    await tick(300);
    assert.equal(resultsFor(CALL_A2).length, 1, 'legacy current-round duplicate is dropped');
    assert.equal(childState(CHILD_A), 'interrupted', 'legacy duplicate cannot flip the card');
    env.emitLocal({
      type: 'tool.completed', threadId: T, turnId: 'turn-r1',
      itemId: 'subagent-notification:taskA', status: 'ok',
      detail: '子代理结果\n轮次：round-1\n旧格式过期',
      createdAt: at(12), eventId: 'ev-rc-legacy-101',
      subagentReceipt: { taskId: TASK_A, childId: CHILD_A, roundId: 101, state: 'completed', version: H4 },
    });
    await tick(300);
    assert.equal(resultsFor(CALL_A2).length, 1, 'legacy older ordinal is expired');
    assert.equal(childState(CHILD_A), 'interrupted', 'newer round survives a legacy replay');
  } finally { try { iter.return?.(); } catch {} }
});

// --- Completed-turn folding: intermediate assistant text + tools fold into
// the process disclosure, the final answer stays independent. The wire
// contract upstream ui-chat folds by is: the LAST step's settled
// assistant-message is the answer only when it has reply text and NO
// tool-call blocks (latestAnswer); every earlier step then folds when the
// turn closes (foldedReplies='final', served by the adapter settings
// surface below). These tests pin the adapter side of that contract for
// explicit-phase (Codex) and unphased (Pi/ZCode/OpenCode gateway shapes)
// streams alike, live and from history.
function assistantStepsOf(events) {
  return events.filter((e) => e.type === 'assistant/message').map((e) => ({
    step: e.data.step, seq: e.seq,
    texts: Array.from((e.data.message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text)),
    tools: Array.from((e.data.message.content ?? []).filter((b) => b.type === 'tool-call').map((b) => b.name)),
  }));
}
function upstreamAnswerOf(events) {
  const steps = assistantStepsOf(events);
  if (!steps.length) return null;
  const last = steps.at(-1);
  const joined = last.texts.join('');
  if (!joined.trim() || last.tools.length) return null;
  return last;
}
async function runLiveTurn(seqEvents, { endCount = 1 } = {}) {
  const env = makeSandbox();
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    for (const ev of seqEvents) env.emitLocal({ threadId: env.threadId, ...ev });
    await waitFor(() => wireEvents(frames).filter((e) => e.type === 'turn/end').length >= endCount, 'turn end');
    await tick(80);
    return wireEvents(frames);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
}
const toolSeq = (events, needle) => events.find((e) => e.type === 'tool/call' && JSON.stringify(e.data ?? {}).includes(needle))?.seq;
const textStepSeq = (events, needle) => assistantStepsOf(events).find((s) => s.texts.join('').includes(needle))?.seq;

test('unphased intermediate texts and tools settle before a tool-free final step', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', text: '进度A', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool1', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'b1', text: '进度B', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool2', toolName: 'exec_command' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool2', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'c1', text: '最终答复', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  const answer = upstreamAnswerOf(events);
  assert.ok(answer, 'upstream recognises an answer step');
  assert.deepEqual(answer.texts, ['最终答复']);
  assert.deepEqual(answer.tools, [], 'answer step carries no tool-call block');
  const joined = textsOf(events, 'assistant/message').join('\n');
  for (const t of ['进度A', '进度B', '最终答复']) assert.equal(countOccurrences(joined, t), 1, `${t} exactly once`);
  assert.ok(textStepSeq(events, '进度A') < toolSeq(events, 'tool1') && toolSeq(events, 'tool1') < textStepSeq(events, '进度B'), 'progress A -> tool1 -> progress B in original order');
  assert.ok(textStepSeq(events, '进度B') < toolSeq(events, 'tool2') && toolSeq(events, 'tool2') < answer.seq, 'progress B -> tool2 -> final answer in original order');
});

test('explicit commentary/final_answer phases segment identically (Codex behaviour preserved)', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', phase: 'commentary', text: '进度A', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool1', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'b1', phase: 'commentary', text: '进度B', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool2', toolName: 'exec_command' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool2', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'c1', phase: 'final_answer', text: '最终答复', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  const answer = upstreamAnswerOf(events);
  assert.ok(answer, 'explicit final recognised as answer');
  assert.deepEqual(answer.texts, ['最终答复']);
  assert.deepEqual(answer.tools, []);
  assert.ok(textStepSeq(events, '进度A') < answer.seq && textStepSeq(events, '进度B') < answer.seq, 'both commentary steps fold before the answer');
});

test('explicit final split across consecutive items stays one answer step (no last-segment-only swallow)', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', phase: 'commentary', text: '进度A', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool1', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'c1', phase: 'final_answer', text: '最终第一段', textComplete: true },
    { type: 'message.delta', turnId: 't1', itemId: 'c2', phase: 'final_answer', text: '最终第二段', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  const answer = upstreamAnswerOf(events);
  assert.ok(answer, 'multi-item final recognised');
  assert.equal(answer.texts.join(''), '最终第一段最终第二段', 'both final items remain in the answer step');
  assert.deepEqual(answer.tools, []);
  assert.ok(textStepSeq(events, '进度A') < answer.seq, 'commentary folds before the final step');
});

test('unphased multi-item text with no tools is the sole answer, never folded away', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', text: '第一段', textComplete: true },
    { type: 'message.delta', turnId: 't1', itemId: 'b1', text: '第二段', textComplete: true },
    { type: 'message.delta', turnId: 't1', itemId: 'c1', text: '第三段', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  const steps = assistantStepsOf(events);
  assert.equal(steps.length, 1, 'one settled assistant step');
  const answer = upstreamAnswerOf(events);
  assert.ok(answer && answer.texts.join('') === '第一段第二段第三段', 'the only reply is the answer step, whole');
});

test('only a final text after a tool: final step is tool-free and the turn has an answer', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool1', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'c1', text: '最终答复', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  const answer = upstreamAnswerOf(events);
  assert.ok(answer && answer.texts.join('') === '最终答复' && answer.tools.length === 0, 'sole final reply recognised, tool-free');
});

test('turn with no final message preserves every text/tool exactly once for the expandable process', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', text: '进度A', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool1', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'b1', text: '进度B', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool2', toolName: 'exec_command' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool2', status: 'ok' },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  assert.equal(upstreamAnswerOf(events), null, 'no answer step is invented');
  const joined = textsOf(events, 'assistant/message').join('\n');
  assert.equal(countOccurrences(joined, '进度A'), 1);
  assert.equal(countOccurrences(joined, '进度B'), 1);
  assert.ok(toolSeq(events, 'tool1') && toolSeq(events, 'tool2'), 'both tool calls retained in order');
  assert.equal(events.find((e) => e.type === 'turn/end')?.data.reason.kind, 'completed');
});

test('aborted turn keeps its texts once and closes aborted (upstream keeps it open)', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', text: '进度A', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'tool.completed', turnId: 't1', itemId: 'tool1', status: 'ok' },
    { type: 'message.delta', turnId: 't1', itemId: 'b1', text: '未完成说明', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'interrupted' },
  ]);
  assert.equal(events.find((e) => e.type === 'turn/end')?.data.reason.kind, 'aborted');
  const joined = textsOf(events, 'assistant/message').join('\n');
  assert.equal(countOccurrences(joined, '进度A'), 1);
  assert.equal(countOccurrences(joined, '未完成说明'), 1);
});

test('error event closes the turn as error without leaking later text into it', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', phase: 'commentary', text: '进度A', textComplete: true },
    { type: 'error', turnId: 't1', message: '执行失败X' },
  ]);
  const end = events.find((e) => e.type === 'turn/end');
  assert.equal(end?.data.reason.kind, 'error');
  assert.equal(countOccurrences(textsOf(events, 'assistant/message').join('\n'), '进度A'), 1);
  assert.ok(!events.some((e) => e.seq > end.seq && e.type === 'assistant/message'), 'no assistant text settles after the error end');
});

test('final text after a tool that never completed still settles tool-free at turn close', async () => {
  const events = await runLiveTurn([
    { type: 'turn.started', turnId: 't1' },
    { type: 'user.message', turnId: 't1', text: '问题' },
    { type: 'message.delta', turnId: 't1', itemId: 'a1', text: '进度A', textComplete: true },
    { type: 'tool.started', turnId: 't1', itemId: 'tool1', toolName: 'read_file' },
    { type: 'message.delta', turnId: 't1', itemId: 'c1', text: '最终答复', textComplete: true },
    { type: 'turn.completed', turnId: 't1', status: 'completed' },
  ]);
  const answer = upstreamAnswerOf(events);
  assert.ok(answer && answer.texts.join('') === '最终答复' && answer.tools.length === 0, 'the only reply is never swallowed into the tool step');
  assert.equal(countOccurrences(textsOf(events, 'assistant/message').join('\n'), '进度A'), 1);
});

test('history recovery segments unphased turns exactly like live', async () => {
  const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, '0')}.000Z`;
  const T = 'codex-thread-1';
  const historyEvents = [
    { type: 'user.message', threadId: T, text: '问题', createdAt: at(1), eventId: 'h:1' },
    { type: 'turn.started', threadId: T, turnId: 't1', createdAt: at(2), eventId: 'h:2' },
    { type: 'message.delta', threadId: T, turnId: 't1', itemId: 'a1', text: '进度A', textComplete: true, createdAt: at(3), eventId: 'h:3' },
    { type: 'tool.started', threadId: T, turnId: 't1', itemId: 'tool1', toolName: 'read_file', createdAt: at(4), eventId: 'h:4' },
    { type: 'tool.completed', threadId: T, turnId: 't1', itemId: 'tool1', status: 'ok', createdAt: at(5), eventId: 'h:5' },
    { type: 'message.delta', threadId: T, turnId: 't1', itemId: 'b1', text: '进度B', textComplete: true, createdAt: at(6), eventId: 'h:6' },
    { type: 'tool.started', threadId: T, turnId: 't1', itemId: 'tool2', toolName: 'exec_command', createdAt: at(7), eventId: 'h:7' },
    { type: 'tool.completed', threadId: T, turnId: 't1', itemId: 'tool2', status: 'ok', createdAt: at(8), eventId: 'h:8' },
    { type: 'message.delta', threadId: T, turnId: 't1', itemId: 'c1', text: '最终答复', textComplete: true, createdAt: at(9), eventId: 'h:9' },
    { type: 'turn.completed', threadId: T, turnId: 't1', status: 'completed', createdAt: at(10), eventId: 'h:10' },
  ];
  const env = makeSandbox({ historyEvents });
  const eventsIter = await boot(env);
  const { iter, frames } = openFollow(env);
  try {
    await waitFor(() => frames.some((f) => f.type === 'snapshot'), 'snapshot');
    await tick(120);
    const events = wireEvents(frames);
    const answer = upstreamAnswerOf(events);
    assert.ok(answer && answer.texts.join('') === '最终答复' && answer.tools.length === 0, 'history final step recognised tool-free');
    assert.ok(textStepSeq(events, '进度A') < toolSeq(events, 'tool1') && toolSeq(events, 'tool1') < textStepSeq(events, '进度B') && textStepSeq(events, '进度B') < toolSeq(events, 'tool2') && toolSeq(events, 'tool2') < answer.seq, 'history order matches live order');
    const joined = textsOf(events, 'assistant/message').join('\n');
    for (const t of ['进度A', '进度B', '最终答复']) assert.equal(countOccurrences(joined, t), 1, `${t} once from history`);
  } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
});

test('settings surface serves ui-chat with foldedReplies=final and persists user choice', async () => {
  const env = makeSandbox();
  await boot(env).catch(() => {});
  const rpcCall = (endpoint, request) => env.rpc.call('/api', endpoint, { args: { request } }, undefined);
  const described = await rpcCall('settings/describe', {});
  assert.equal(described.ok, true, JSON.stringify(described));
  const namespaces = described.value.namespaces;
  const chat = namespaces.find((n) => n.ns === 'ui-chat');
  assert.ok(chat, 'ui-chat namespace served');
  assert.equal(chat.value.foldedReplies, 'final', 'default keeps only the final reply visible in a folded turn');
  assert.equal(chat.value.transcriptView, 'standard');
  assert.ok(namespaces.some((n) => n.ns === 'ui-settings-general'), 'welcome-notice namespace still served');
  const mutated = await rpcCall('settings/mutate', { namespace: 'ui-chat', ops: [{ op: 'set', path: ['foldedReplies'], value: 'all' }], expectedRevision: chat.revision });
  assert.equal(mutated.ok, true, JSON.stringify(mutated));
  assert.equal(mutated.value.value.foldedReplies, 'all', 'explicit user choice overrides the base default');
  const described2 = await rpcCall('settings/describe', {});
  assert.equal(described2.value.namespaces.find((n) => n.ns === 'ui-chat').value.foldedReplies, 'all', 'choice persists across describe');
  const bad = await rpcCall('settings/mutate', { namespace: 'ui-chat', ops: [{ op: 'set', path: ['foldedReplies'], value: 'bogus' }] });
  assert.equal(bad.ok, false, 'invalid preference value rejected');
});

