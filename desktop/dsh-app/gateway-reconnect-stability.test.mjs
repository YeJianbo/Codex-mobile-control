// Gateway WS transient-drop stability: a brief abnormal close (1006) of a
// connected socket must NOT fail the live $events queues. The host then
// keeps its last valid snapshot, no sidebar replay storm follows, and the
// same $events iterator resumes on the reconnected socket. Only when the
// bounded reconnect chain is exhausted (real communication failure) may
// the queues fail. Synthetic sockets only, no real gateway, no rebuild:
// the transport under test is taken as-is (CMC_TRANSPORT_PATH overrides
// the built gateway-transport.js for pre-merge verification).
// Run: node --test desktop/dsh-app/gateway-reconnect-stability.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const transportPath = process.env.CMC_TRANSPORT_PATH || path.join(here, 'gateway-transport.js');

function makeSandbox(options = {}) {
  const sockets = [];
  const ticketState = { fail: false, current: { ticket: 'tk', port: 38457, secure: false } };
  const listeners = new Map();
  const socketMode = { mode: 'open' }; // 'open' | 'closeBeforeConnected'

  // Deterministic fake clock for bundle timers (reconnect backoff).
  let now = 0;
  let timerSeq = 0;
  const timers = new Map();
  const fakeSetTimeout = (fn, delay = 0, ...args) => {
    const id = ++timerSeq;
    timers.set(id, { fn, at: now + Math.max(0, Number(delay) || 0), args });
    return { id, unref() {}, ref() {}, refresh() {} };
  };
  const fakeClearTimeout = (handle) => {
    const id = typeof handle === 'object' && handle !== null ? handle.id : handle;
    timers.delete(id);
  };
  // Fake Date sharing the fake timer clock, so socket lifetimes can be
  // aged past the stability window without real waiting.
  const fakeBase = Date.now();
  class FakeDate extends Date {
    static now() { return fakeBase + now; }
    constructor(...args) { super(...(args.length ? args : [fakeBase + now])); }
  }
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      let due = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!due || t.at < due.t.at || (t.at === due.t.at && id < due.id))) due = { id, t };
      }
      if (!due) break;
      timers.delete(due.id);
      now = Math.max(now, due.t.at);
      due.t.fn(...due.t.args);
    }
    now = target;
  };

  class FakeNode {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this._listeners = {}; }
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
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      this.url = String(url);
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => {
        if (socketMode.mode === 'closeBeforeConnected') {
          this.readyState = 3;
          this.onclose?.({ code: 1006, reason: 'synthetic handshake drop' });
        } else {
          this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) });
        }
      });
    }
  }

  const threadRowsState = { rows: [] };
  const dshChat = {
    ticket: async () => {
      if (ticketState.fail) throw new Error('synthetic ticket failure');
      return ticketState.current;
    },
    api: async (method, requestPath) => {
      if (String(requestPath).startsWith('/api/threads')) return { threads: threadRowsState.rows, hasMore: false };
      if (requestPath === '/api/projects') return { projects: [] };
      if (requestPath === '/health') return { capabilities: [] };
      return {};
    },
    onNativeEvent: () => () => {},
    onLocalCodexEvent: () => () => {},
    onLocalAgentEvent: () => () => {},
  };

  const sandbox = {
    console,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date: FakeDate, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams, TextEncoder,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    localStorage: { getItem: (key) => (key === 'cmc.dsh.harness' ? options.harness || null : null), setItem: () => {}, removeItem: () => {} },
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
  const code = fs.readFileSync(transportPath, 'utf8');
  vm.runInContext(code, context, { filename: 'gateway-transport.js' });
  return { sandbox, sockets, ticketState, threadRowsState, socketMode, advance, rpc: sandbox.__DSH_TRANSPORT__.rpc };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}
function sendFrame(socket, frame) {
  socket.onmessage?.({ data: JSON.stringify(frame) });
}
function closeSocket(socket, code = 1006, reason = 'synthetic drop') {
  socket.readyState = 3;
  socket.onclose?.({ code, reason });
}
async function settleState(promise, ms = 300) {
  return Promise.race([
    promise.then((v) => ({ state: 'resolved', value: v }), (e) => ({ state: 'rejected', error: e })),
    tick(ms).then(() => ({ state: 'pending' })),
  ]);
}
async function openEvents(env, socketCount) {
  const controller = new AbortController();
  const iterator = env.rpc.open('/api', '$events', {}, controller.signal)[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value?.type, 'ready');
  await waitFor(() => env.sockets.length >= socketCount, `socket #${socketCount}`);
  return { iterator, controller, socket: env.sockets[socketCount - 1] };
}

test('transient 1006 close retains $events queue and resumes on reconnected socket', async () => {
  const env = makeSandbox();
  const { iterator, controller, socket } = await openEvents(env, 1);

  closeSocket(socket, 1006, 'synthetic transient drop');
  const pending = iterator.next();
  const during = await settleState(pending, 250);
  assert.equal(during.state, 'pending', '$events must not fail on a transient close');

  env.advance(800);
  await flush();
  await waitFor(() => env.sockets.length >= 2, 'reconnect socket');

  sendFrame(env.sockets[1], { type: 'user.message', threadId: 't-1', createdAt: new Date().toISOString() });
  const resumed = await settleState(pending, 3000);
  assert.equal(resumed.state, 'resolved', 'same $events iterator resumes after reconnect');
  assert.equal(resumed.value?.value?.event, 'api-session/activity');

  controller.abort();
});

test('handshake drop before connected also retains queue until a later attempt connects', async () => {
  const env = makeSandbox();
  const { iterator, controller, socket } = await openEvents(env, 1);

  closeSocket(socket, 1006, 'synthetic drop');
  await flush(); // let the settled connecting promise clear, as real 800ms timers would
  env.socketMode.mode = 'closeBeforeConnected';
  env.advance(800);
  await flush();
  await waitFor(() => env.sockets.length >= 2, 'handshake-dropped socket');

  const pending = iterator.next();
  const during = await settleState(pending, 250);
  assert.equal(during.state, 'pending', 'queue survives handshake-drop retries');

  env.socketMode.mode = 'open';
  env.advance(2000);
  await flush();
  await waitFor(() => env.sockets.length >= 3, 'recovered socket');
  sendFrame(env.sockets[2], { type: 'user.message', threadId: 't-2', createdAt: new Date().toISOString() });
  const resumed = await settleState(pending, 3000);
  assert.equal(resumed.state, 'resolved');

  controller.abort();
});

test('initial ticket failure starts the reconnect chain and recovers on the same iterator', async () => {
  const env = makeSandbox();
  env.ticketState.fail = true;
  const controller = new AbortController();
  const iterator = env.rpc.open('/api', '$events', {}, controller.signal)[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value?.type, 'ready');
  await flush(); // initial ensureSocket attempt failed inside the transport

  const pending = iterator.next();
  env.advance(800);
  await flush();
  const during = await settleState(pending, 200);
  assert.equal(during.state, 'pending', 'queue retained while initial retries run');
  assert.equal(env.sockets.length, 0, 'no socket while ticket fails');

  env.ticketState.fail = false;
  env.advance(2000);
  await flush();
  await waitFor(() => env.sockets.length >= 1, 'recovered socket after ticket restore');
  sendFrame(env.sockets[0], { type: 'user.message', threadId: 't-3', createdAt: new Date().toISOString() });
  const resumed = await settleState(pending, 3000);
  assert.equal(resumed.state, 'resolved', 'same $events iterator resumes after initial-failure recovery');
  assert.equal(resumed.value?.value?.event, 'api-session/activity');

  controller.abort();
});

test('reconnect exhaustion (real failure) eventually fails the $events queue', async () => {
  const env = makeSandbox();
  const { iterator, controller, socket } = await openEvents(env, 1);

  env.ticketState.fail = true;
  closeSocket(socket, 1006, 'synthetic drop');
  await flush(); // let the settled connecting promise clear, as real 800ms timers would
  const pending = iterator.next();
  pending.catch(() => {});

  env.advance(800);
  await flush();
  const early = await settleState(pending, 200);
  assert.equal(early.state, 'pending', 'queue retained while reconnect attempts remain');

  for (const step of [2000, 5000, 12000, 30000, 30000]) {
    env.advance(step);
    await flush();
  }
  const exhausted = await settleState(pending, 1000);
  assert.equal(exhausted.state, 'rejected', 'queue fails only after reconnect exhaustion');
  assert.match(String(exhausted.error?.message || exhausted.error), /gateway ws closed/);

  controller.abort();
});

test('short-lived flap escalates backoff and exhausts instead of hot-looping at the first delay', async () => {
  const env = makeSandbox();
  const { iterator, controller, socket } = await openEvents(env, 1);
  const pending = iterator.next();
  pending.catch(() => {});

  // First drop: fast 800ms retry (transient recovery preserved).
  closeSocket(socket, 1006, 'synthetic drop');
  await settleState(pending, 250);
  env.advance(800);
  await flush();
  await waitFor(() => env.sockets.length >= 2, 'first reconnect socket');

  // Second socket dies immediately: it received `connected`, so the old
  // code reset the attempt counter and retried at 800ms forever. The
  // escalated 2000ms delay must apply instead.
  closeSocket(env.sockets[1], 1006, 'synthetic flap');
  env.advance(800);
  await flush();
  assert.equal(env.sockets.length, 2, 'no hot-loop retry before the escalated delay elapses');
  env.advance(1200);
  await flush();
  await waitFor(() => env.sockets.length >= 3, 'escalated reconnect socket');

  // Keep flapping through the remaining delays; the bounded chain must
  // exhaust and fail the queue rather than loop forever.
  let idx = 2;
  for (const step of [5000, 12000, 30000]) {
    closeSocket(env.sockets[idx], 1006, 'synthetic flap');
    env.advance(step);
    await flush();
    idx += 1;
    await waitFor(() => env.sockets.length >= idx + 1, `flap reconnect socket #${idx + 1}`);
  }
  closeSocket(env.sockets[idx], 1006, 'synthetic flap');
  const exhausted = await settleState(pending, 1000);
  assert.equal(exhausted.state, 'rejected', 'queue fails after flap exhaustion, not an endless hot loop');
  assert.match(String(exhausted.error?.message || exhausted.error), /gateway ws closed/);

  controller.abort();
});

// Mirror of the upstream @deepseek-ai/dsh-api-gateway frame gate
// (isRemoteJsonValue): nested undefined / non-finite numbers make the
// whole $events generation throw and the connection controller loop in
// `connecting` while the gateway WS itself stays open.
function isLosslessJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isLosslessJson(item, ancestors));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Reflect.ownKeys(value).every((key) => typeof key === 'string' && isLosslessJson(value[key], ancestors));
  } finally { ancestors.delete(value); }
}

test('untitled thread summary frame is lossless-JSON clean for the upstream $events parser', async () => {
  const env = makeSandbox({ harness: 'codex' });
  env.threadRowsState.rows = [{ id: 't-untitled', status: 'idle', updatedAt: '2026-12-12T00:00:00.000Z', harness: 'codex' }];
  const controller = new AbortController();
  const iterator = env.rpc.open('/api', '$events', {}, controller.signal)[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value?.type, 'ready');

  let added;
  for (let i = 0; i < 5 && !added; i++) {
    const step = await settleState(iterator.next(), 3000);
    assert.equal(step.state, 'resolved', 'expected the background added frame');
    if (step.value?.value?.event === 'api-session/added') added = step.value.value;
  }
  assert.ok(added, 'background pass must announce the untitled thread');
  assert.equal(isLosslessJson(added.args), true, 'added args must pass upstream isRemoteJsonValue (no nested undefined)');

  controller.abort();
});

test('a socket that survived the stability window resets backoff to the first delay', async () => {
  const env = makeSandbox();
  const { iterator, controller, socket } = await openEvents(env, 1);

  // Age the fake clock past the stability window while connected, then
  // drop: this close is a fresh transient, so the 800ms first delay applies.
  env.advance(31000);
  closeSocket(socket, 1006, 'synthetic drop after long stability');
  const pending = iterator.next();
  pending.catch(() => {});
  await settleState(pending, 250);
  env.advance(800);
  await flush();
  await waitFor(() => env.sockets.length >= 2, 'first-delay reconnect after stable socket');

  controller.abort();
});
