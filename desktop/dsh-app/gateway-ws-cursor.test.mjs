// Gateway WS replay cursor (review item 1, Desktop): the transport must
// remember the most recent SERVER eventId as a SINGLE string cursor
// (EventHub stamps eventId at the top level of every published/replayed
// frame; control frames carry none; 512 is the per-id character limit the
// server enforces, not a collection size) and resend it as an encoded
// ?lastEventId= on reconnect. The cursor is scoped to the ticket identity
// (endpoint scheme://127.0.0.1:port plus the main-process gatewaySession
// generation when present): any scope change clears it first, a finished
// transport instance (page reload / full reset) starts empty, and frames
// or close callbacks from a superseded socket are dropped whole so they
// can never refill or tear down the new scope. No real gateway, synthetic
// frames only.
// Run (rebuilds the transport first): node --test desktop/dsh-app/gateway-ws-cursor.test.mjs
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

before(() => {
  execFileSync(process.execPath, [path.join(here, 'build-transport.mjs')], { stdio: 'pipe' });
});

function makeSandbox() {
  const sockets = [];
  const ticketState = { current: { ticket: 'tk+/=&?', port: 38457, secure: false } };
  const listeners = new Map();

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.style = {};
      this._listeners = {};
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
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = String(url);
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) }));
    }
  }

  const dshChat = {
    ticket: async () => ticketState.current,
    api: async (method, requestPath) => {
      if (String(requestPath).startsWith('/api/threads')) return { threads: [], hasMore: false };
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
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams, TextEncoder,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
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
  return { sandbox, sockets, ticketState, rpc: sandbox.__DSH_TRANSPORT__.rpc };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}
async function nextFrame(iterator) {
  return Promise.race([
    iterator.next(),
    tick(3000).then(() => { throw new Error('stream frame timeout'); }),
  ]);
}
async function openEvents(env, socketCount) {
  const controller = new AbortController();
  const iterator = env.rpc.open('/api', '$events', {}, controller.signal)[Symbol.asyncIterator]();
  const first = await nextFrame(iterator);
  assert.equal(first.value?.type, 'ready');
  await waitFor(() => env.sockets.length >= socketCount, `socket #${socketCount}`);
  return { iterator, controller, socket: env.sockets[socketCount - 1] };
}
function sendFrame(socket, frame) {
  socket.onmessage?.({ data: JSON.stringify(frame) });
}
function closeSocket(socket) {
  socket.readyState = 3;
  socket.onclose?.();
}
const urlOf = (socket) => new URL(socket.url);

test('reconnect sends the last top-level server eventId, legally encoded; nested/oversized ids never become the cursor', async () => {
  const env = makeSandbox();
  const first = await openEvents(env, 1);
  assert.equal(urlOf(first.socket).searchParams.get('ticket'), 'tk+/=&?');
  assert.equal(urlOf(first.socket).searchParams.get('lastEventId'), null, 'first connect has no cursor');

  sendFrame(first.socket, { type: 'warning', eventId: 'ev-first' });
  const special = 'ev&=+ %/?#ü';
  sendFrame(first.socket, { type: 'warning', eventId: special, replayed: true });
  // Envelope discipline: only the TOP-LEVEL string eventId counts.
  sendFrame(first.socket, { type: 'warning', data: { eventId: 'nested-only' } });
  sendFrame(first.socket, { type: 'warning', eventId: 12345 });
  sendFrame(first.socket, { type: 'warning', eventId: '' });
  // Over the server's 512-char cursor limit: sending this back would get
  // the upgrade closed (1008), so it must never become the cursor.
  sendFrame(first.socket, { type: 'warning', eventId: 'x'.repeat(600) });

  closeSocket(first.socket);
  first.controller.abort();
  const second = await openEvents(env, 2);
  const reconnected = urlOf(second.socket);
  assert.equal(reconnected.searchParams.get('lastEventId'), special, 'last sendable top-level id survives');
  assert.equal(reconnected.searchParams.get('ticket'), 'tk+/=&?', 'encoded id must not split other params');
  assert.ok(!second.socket.url.includes('ev&='), 'raw id must be percent-encoded in the URL');

  // Only the last id is ever consumed: after 600 more frames the single
  // string cursor is exactly the last sendable id (no FIFO is kept).
  for (let i = 0; i < 600; i += 1) sendFrame(second.socket, { type: 'warning', eventId: `ev-${i}` });
  closeSocket(second.socket);
  second.controller.abort();
  const third = await openEvents(env, 3);
  assert.equal(urlOf(third.socket).searchParams.get('lastEventId'), 'ev-599');
  third.controller.abort();
  await third.iterator.return?.();
});

test('gateway identity switch clears the cursor and a stale socket cannot pollute the new scope', async () => {
  const env = makeSandbox();
  const first = await openEvents(env, 1);
  sendFrame(first.socket, { type: 'warning', eventId: 'old-gateway-ev' });

  closeSocket(first.socket);
  first.controller.abort();
  // Same renderer, different gateway endpoint (port moved): the ticket's
  // identity differs, so the old cursor must be gone from the URL.
  env.ticketState.current = { ticket: 'tk2', port: 40001, secure: false };
  const second = await openEvents(env, 2);
  assert.equal(urlOf(second.socket).port, '40001');
  assert.equal(urlOf(second.socket).searchParams.get('lastEventId'), null, 'identity switch clears the cursor');

  // Late frames from the superseded socket are dropped whole: they reach
  // neither conversion nor the new scope's cursor.
  sendFrame(first.socket, { type: 'warning', eventId: 'stale-poison' });
  sendFrame(second.socket, { type: 'warning', eventId: 'new-gateway-ev' });
  sendFrame(first.socket, { type: 'warning', eventId: 'stale-poison-2' });

  closeSocket(second.socket);
  second.controller.abort();
  const third = await openEvents(env, 3);
  assert.equal(urlOf(third.socket).searchParams.get('lastEventId'), 'new-gateway-ev');

  // Scheme is part of the identity too: same port over wss is another gateway.
  closeSocket(third.socket);
  third.controller.abort();
  env.ticketState.current = { ticket: 'tk3', port: 40001, secure: true };
  const fourth = await openEvents(env, 4);
  assert.equal(urlOf(fourth.socket).protocol, 'wss:');
  assert.equal(urlOf(fourth.socket).searchParams.get('lastEventId'), null, 'scheme switch clears the cursor');
  fourth.controller.abort();
  await fourth.iterator.return?.();
});

test('a fresh transport instance (full reset / page reload) starts with an empty cursor; source contract for the 512 bound and WS-boundary recording', async () => {
  const env = makeSandbox();
  const first = await openEvents(env, 1);
  assert.equal(urlOf(first.socket).searchParams.get('lastEventId'), null, 'in-memory cursor dies with the instance');
  first.controller.abort();
  await first.iterator.return?.();

  const source = fs.readFileSync(path.join(here, 'gateway-adapter.ts'), 'utf8');
  const cursorSource = fs.readFileSync(path.join(here, 'adapter', 'gateway-cursor.ts'), 'utf8');
  const policySource = fs.readFileSync(path.join(here, 'adapter', 'reconnect-policy.ts'), 'utf8');
  assert.ok(!source.includes('gatewayEventIds') && !cursorSource.includes('gatewayEventIds'), 'cursor is a single string, not a collected FIFO');
  assert.match(cursorSource, /this\.cursor = eventId/, 'remember overwrites the one cursor');
  assert.match(cursorSource, /MAX_GATEWAY_EVENT_ID_LENGTH = 512/, '512 is the single-id character limit (server cursor cap)');
  assert.match(cursorSource, /eventId\.length > MAX_GATEWAY_EVENT_ID_LENGTH/, 'unsendable ids never replace the cursor');
  assert.match(policySource, /\[800, 2000, 5000, 12000, 30000\]/, 'bounded backoff chain lives in the reconnect policy module');
  assert.match(policySource, /WS_STABLE_SOCKET_MS = 30000/, 'stability window lives in the reconnect policy module');
  assert.ok(source.includes('eventCursor = new GatewayEventCursor()'), 'adapter delegates cursor state to the cursor module');
  assert.ok(source.includes('wsReconnect = new WsReconnectPolicy()'), 'adapter delegates backoff state to the policy module');
  assert.match(source, /if \(this\.ws !== ws\) return[\s\S]{0,400}const wasConnected/, 'stale socket onclose returns before touching shared state');
  assert.match(source, /url\.searchParams\.set\('lastEventId', lastEventId\)/, 'reconnect URL carries the cursor');
  // Recording happens exactly once, at the WS boundary, before dispatch:
  // local sidecar events enter onGatewayEvent directly and must never
  // write the gateway cursor.
  assert.equal((source.match(/rememberGatewayEventId\(event\)/g) || []).length, 1);
  assert.match(source, /this\.rememberGatewayEventId\(event\)\n\s+void this\.onGatewayEvent\(event\)/, 'record synchronously before fire-and-forget dispatch');
  assert.match(source, /if \(this\.ws !== ws\) return/, 'stale socket frames dropped whole');
});

test('same-origin gatewaySession generation change clears the cursor; absent generation falls back to endpoint scope; stale socket close cannot tear down the new scope', async () => {
  const env = makeSandbox();
  env.ticketState.current = { ticket: 't1', port: 38457, secure: false, gatewaySession: 'gen-1' };
  const first = await openEvents(env, 1);
  sendFrame(first.socket, { type: 'warning', eventId: 'gen1-ev' });
  closeSocket(first.socket);
  first.controller.abort();

  const second = await openEvents(env, 2);
  assert.equal(urlOf(second.socket).searchParams.get('lastEventId'), 'gen1-ev', 'same generation keeps the cursor');
  sendFrame(second.socket, { type: 'warning', eventId: 'gen1-ev2' });

  // Late close from the superseded socket: must not fail the new scope's
  // queues, clear its cursor, or start a competing reconnect chain. The
  // user.message frame must still reach the second scope's $events queue.
  const pending = nextFrame(second.iterator);
  first.socket.onclose?.();
  sendFrame(second.socket, { type: 'user.message', threadId: 't-1', eventId: 'gen1-ev3', createdAt: '2026-01-01T00:00:00.000Z', text: 'hi' });
  const frame = await pending;
  assert.equal(frame.done, false);
  assert.equal(frame.value?.event, 'api-session/activity', 'stale onclose must not fail the new queue');

  closeSocket(second.socket);
  second.controller.abort();
  const third = await openEvents(env, 3);
  assert.equal(urlOf(third.socket).searchParams.get('lastEventId'), 'gen1-ev3', 'stale onclose did not clear the cursor');

  // Same origin, new credential generation (token rotation): cleared.
  sendFrame(third.socket, { type: 'warning', eventId: 'gen1-ev4' });
  closeSocket(third.socket);
  third.controller.abort();
  env.ticketState.current = { ticket: 't2', port: 38457, secure: false, gatewaySession: 'gen-2' };
  const fourth = await openEvents(env, 4);
  assert.equal(urlOf(fourth.socket).searchParams.get('lastEventId'), null, 'generation change at same origin clears the cursor');
  sendFrame(fourth.socket, { type: 'warning', eventId: 'gen2-ev' });
  closeSocket(fourth.socket);
  fourth.controller.abort();

  // Preview/legacy compatibility: no generation field -> endpoint-only
  // scope (a scope change from gen-2, so it clears — the safe direction),
  // then stable across reconnects under that fallback.
  env.ticketState.current = { ticket: 't3', port: 38457, secure: false };
  const fifth = await openEvents(env, 5);
  assert.equal(urlOf(fifth.socket).searchParams.get('lastEventId'), null, 'missing generation is a different scope: cleared');
  sendFrame(fifth.socket, { type: 'warning', eventId: 'endpoint-ev' });
  closeSocket(fifth.socket);
  fifth.controller.abort();
  const sixth = await openEvents(env, 6);
  assert.equal(urlOf(sixth.socket).searchParams.get('lastEventId'), 'endpoint-ev', 'endpoint-only scope keeps the cursor when generation stays absent');
  sixth.controller.abort();
  await sixth.iterator.return?.();
});

test('main-process gatewaySessionFor mints a new opaque generation on same-port credential change, without exposing token material', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'main.js'), 'utf8').replaceAll('\r\n', '\n');
  const start = mainSource.indexOf('let gatewaySessionGeneration');
  const fnStart = mainSource.indexOf('function gatewaySessionFor(');
  assert.ok(start >= 0 && fnStart > start, 'main.js 应包含 gatewaySession 生成器');
  const end = mainSource.indexOf('\n}\n', fnStart);
  assert.ok(end > fnStart, '应能截取 gatewaySessionFor 函数体');
  const sandbox = { crypto: { createHash, randomUUID } };
  vm.createContext(sandbox);
  vm.runInContext(mainSource.slice(start, end + 2), sandbox);
  assert.equal(typeof sandbox.gatewaySessionFor, 'function');
  const gen = (token, port = 38457, secure = false) => sandbox.gatewaySessionFor({ token, https: { enabled: secure } }, port);

  const g1 = gen('secret-token-A');
  assert.match(g1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'generation is an opaque random id');
  assert.ok(!g1.includes('secret-token-A'), 'generation carries no token material');
  assert.equal(gen('secret-token-A'), g1, 'same credential keeps the same generation');
  const g2 = gen('secret-token-B');
  assert.notEqual(g2, g1, 'token rotation at the same port mints a new generation');
  assert.equal(gen('secret-token-B'), g2);
  assert.notEqual(gen('secret-token-B', 38457, true), g2, 'https toggle changes the generation');
  assert.notEqual(gen('secret-token-B', 40001, true), gen('secret-token-B', 38457, true), 'port change changes the generation');

  // The IPC ticket replies with the generation but never token/fingerprint material.
  const chatSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8').replaceAll('\r\n', '\n');
  const handlerStart = chatSource.indexOf("ipcMain.handle('chat:ticket'");
  assert.ok(handlerStart >= 0, '应找到 chat:ticket handler');
  const handlerEnd = chatSource.indexOf('\n  });', handlerStart);
  const handler = chatSource.slice(handlerStart, handlerEnd);
  assert.ok(handler.includes('gatewaySession: gatewaySessionFor(config, gatewayPort)'), 'ticket 应回传 gatewaySession');
  assert.ok(!handler.includes('.token'), 'ticket handler 不得把 token 带进返回值');
  assert.ok(!handler.includes('Fingerprint'), 'ticket handler 不得把凭据指纹带进返回值');
});
