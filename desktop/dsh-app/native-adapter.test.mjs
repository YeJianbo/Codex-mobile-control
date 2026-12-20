// Renderer-level test for the gateway adapter's native DSH passthrough.
// Loads the built gateway-transport.js in a vm sandbox with a fake Electron
// bridge (`window.dshChat`): no gateway, no native Host, no model calls.
// Run (rebuilds the transport first): node --test desktop/dsh-app/native-adapter.test.mjs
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

function makeSandbox({ harness = 'deepseek', nativeEnterResult, nativeOps = {}, localCodexEnter } = {}) {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', harness]]);
  const apiCalls = [];
  const nativeCalls = [];
  let nativeEventCb = null;
  let nativeExitCount = 0;

  const dshChat = {
    ...(localCodexEnter ? { localCodexEnter } : {}),
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (method, requestPath) => {
      apiCalls.push(requestPath);
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/threads')) return { threads: [], hasMore: false };
      if (requestPath === '/api/projects') return { projects: [] };
      if (requestPath.startsWith('/api/models')) return { models: [], agents: [] };
      return {};
    },
    nativeEnter: async () => {
      nativeCalls.push(['enter']);
      return nativeEnterResult ?? { ok: true, value: { generation: 3, capabilities: ['sessions', 'page', 'follow', 'prompt', 'cancel', 'models', 'create', 'goal', 'compact'] } };
    },
    nativeExit: async () => { nativeExitCount += 1; return { ok: true, value: {} }; },
    nativeCall: async (op, payload) => {
      nativeCalls.push([op, payload]);
      if (nativeOps[op]) return nativeOps[op](payload);
      switch (op) {
        case 'sessions': return { ok: true, value: [{ sessionId: 'ns1', updatedAt: 1000, running: false, blank: false, cwd: 'F:/fixture', title: '原生会话' }] };
        case 'prompt': return { ok: true, value: { accepted: true } };
        case 'cancel': return { ok: true, value: { cancelled: true } };
        default: return { ok: false, code: 'native/test', message: `op ${op} not faked` };
      }
    },
    nativeFollowOpen: async (followId, sessionId) => {
      nativeCalls.push(['followOpen', { followId, sessionId }]);
      queueMicrotask(() => nativeEventCb?.({
        type: 'frame', generation: 3, followId, sessionId, kind: 'snapshot',
        frame: { type: 'snapshot', header: { id: sessionId, cwd: 'F:/fixture' }, cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: { title: '原生会话' } }, assistantStream: { revision: 0 } },
      }));
      return { ok: true, value: {} };
    },
    nativeFollowClose: (followId) => { nativeCalls.push(['followClose', { followId }]); },
    onNativeEvent: (cb) => { nativeEventCb = cb; return () => { nativeEventCb = null; }; },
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
      this.removed = false;
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
    click() { for (const fn of this._listeners.click ?? []) fn(); }
    findAll(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) c.findAll(pred, out); return out; }
  }
  const documentStub = {
    getElementById: () => null,
    createElement: (tag) => new FakeNode(tag),
    body: new FakeNode('body'),
  };

  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event,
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
  return {
    sandbox, apiCalls, nativeCalls,
    get nativeExitCount() { return nativeExitCount; },
    emitNative(payload) { nativeEventCb?.(payload); },
    rpc: sandbox.__DSH_TRANSPORT__.rpc,
  };
}

const call = (rpc, endpoint, request) => rpc.call('/api', endpoint, { args: { request } }, undefined);

test('gateway-only Codex installation lists sessions without warning or repeated sidecar probes', async () => {
  let enters = 0;
  const env = makeSandbox({ harness: 'codex', localCodexEnter: async () => {
    enters++;
    return { ok: false, code: 'codex-local/not-installed', message: '当前安装使用网关连接 Codex' };
  } });
  const errors = [];
  env.sandbox.addEventListener('cmc:native-error', event => errors.push(event.detail.message));
  assert.equal((await call(env.rpc, 'session/list', {})).ok, true);
  assert.equal((await call(env.rpc, 'session/list', {})).ok, true);
  assert.ok(env.apiCalls.some(p => p.startsWith('/api/threads')));
  assert.equal(enters, 1);
  assert.deepEqual(errors, []);
});

test('deepseek scope delegates list/prompt/cancel/follow to native; leaving the scope exits native mode', async () => {
  const env = makeSandbox({ harness: 'deepseek' });
  const { rpc } = env;

  const listed = await call(rpc, 'session/list', {});
  assert.equal(listed.ok, true);
  assert.equal(listed.value.items[0].sessionId, 'ns1');
  assert.ok(env.nativeCalls.some(([op]) => op === 'enter'));
  assert.ok(env.nativeCalls.some(([op]) => op === 'sessions'));
  assert.equal(env.apiCalls.filter((p) => p.startsWith('/api/threads')).length, 0, 'gateway thread list must not serve the native scope');

  const prompted = await call(rpc, 'session/prompt', { address: { sessionId: 'ns1' }, requestId: 'r-native-1', content: [{ type: 'text', text: '你好' }] });
  assert.equal(prompted.ok, true);
  const promptOp = env.nativeCalls.find(([op]) => op === 'prompt');
  assert.equal(promptOp[1].sessionId, 'ns1');
  assert.equal(promptOp[1].requestId, 'r-native-1');
  assert.equal(JSON.stringify(promptOp[1].content), JSON.stringify([{ type: 'text', text: '你好' }]));

  const cancelled = await call(rpc, 'session/cancel', { sessionId: 'ns1' });
  assert.equal(cancelled.ok, true);
  assert.ok(env.nativeCalls.some(([op]) => op === 'cancel'));

  // Follow: opening snapshot, then increments; a stale-generation frame is dropped.
  const controller = new AbortController();
  const stream = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: 'ns1' } } } }, controller.signal);
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value.type, 'snapshot');
  assert.equal(first.value.header.id, 'ns1');
  const followOpen = env.nativeCalls.find(([op]) => op === 'followOpen');
  env.emitNative({ type: 'frame', generation: 2, followId: followOpen[1].followId, sessionId: 'ns1', kind: 'event', frame: { type: 'event', event: { seq: 99, type: 'stale' } } });
  env.emitNative({ type: 'frame', generation: 3, followId: followOpen[1].followId, sessionId: 'ns1', kind: 'event', frame: { type: 'event', event: { seq: 2, type: 'turn/start', data: { turn: 1 } } } });
  const second = await iterator.next();
  assert.equal(second.value.type, 'event');
  assert.equal(second.value.event.seq, 2, 'stale-generation frame must not be delivered');
  await iterator.return?.();

  // Leaving the deepseek scope exits native mode before the gateway takes over.
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'codex' } }));
  const deadline = Date.now() + 5000;
  while (env.nativeExitCount === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(env.nativeExitCount >= 1, 'switching away must exit native mode (detach all)');

  const gatewayListed = await call(rpc, 'session/list', {});
  assert.equal(gatewayListed.ok, true);
  assert.ok(env.apiCalls.some((p) => p.startsWith('/api/threads')), 'codex scope serves from the gateway again');
});

test('native enter failure surfaces the readable host error and never falls back silently', async () => {
  const env = makeSandbox({
    harness: 'deepseek',
    nativeEnterResult: { ok: false, code: 'native-dsh/unavailable', message: '原生 DSH 未启动：未发现本机 DSH Host，请先打开 DSH 桌面端，再选择 DeepSeek Harness' },
  });
  const result = await call(env.rpc, 'session/cancel', { sessionId: 'ns1' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'native-dsh/unavailable');
  assert.match(result.error.message, /原生 DSH 未启动/);
  assert.equal(env.nativeCalls.filter(([op]) => op === 'cancel').length, 0, 'cancel must not be attempted against a dead host');
});

test('native approval/question cards answer only on explicit click, via bridge endpoints', async () => {
  const env = makeSandbox({
    harness: 'deepseek',
    nativeOps: {
      approvalAnswer: async () => ({ ok: true, value: {} }),
      questionAnswer: async () => ({ ok: true, value: {} }),
    },
  });
  await call(env.rpc, 'session/list', {}); // enters native mode
  const body = env.sandbox.document.body;
  const buttons = () => body.findAll((n) => n.tagName === 'button');

  env.emitNative({ type: 'interaction', event: { kind: 'approval.requested', requestId: 'ap1', sessionId: 'ns1', toolName: 'pwsh', reason: 'run a command' } });
  assert.ok(buttons().some((b) => b.textContent === '允许一次'));
  assert.ok(buttons().some((b) => b.textContent === '拒绝'));
  assert.equal(env.nativeCalls.filter(([op]) => op === 'approvalAnswer').length, 0, 'nothing is answered automatically');
  const allow = buttons().find((b) => b.textContent === '允许一次');
  allow.click();
  await new Promise((r) => setTimeout(r, 20));
  const answer = env.nativeCalls.find(([op]) => op === 'approvalAnswer');
  assert.deepEqual({ requestId: answer[1].requestId, decision: answer[1].decision }, JSON.parse(JSON.stringify({ requestId: 'ap1', decision: 'allow' })));

  env.emitNative({ type: 'interaction', event: { kind: 'question.requested', requestId: 'q1', sessionId: 'ns1', questions: [{ id: 'choice', question: '选哪个？', options: [{ label: '是' }, { label: '否' }] }] } });
  buttons().find((b) => b.textContent === '否').click();
  buttons().find((b) => b.textContent === '提交回答').click();
  await new Promise((r) => setTimeout(r, 20));
  const answered = env.nativeCalls.find(([op]) => op === 'questionAnswer');
  assert.equal(answered[1].requestId, 'q1');
  assert.equal(JSON.stringify(answered[1].answers), JSON.stringify([{ id: 'choice', selected: ['否'] }]));

  env.emitNative({ type: 'interaction', event: { kind: 'approval.resolved', requestId: 'ap1', sessionId: 'ns1' } });
  assert.equal(buttons().some((b) => b.textContent === '允许一次'), false, 'resolved removes the card');
});
