// Renderer-level test for the gateway adapter's local AgentHost direct
// scopes (claude/antigravity CLI/grok/hermes/opencode/zcode/pi/
// commandcode/acp; agy-desktop stays on the gateway native channel).
// Loads the built
// gateway-transport.js in a vm sandbox with a fake `window.dshChat`
// localAgent bridge: no gateway socket writes, no sidecar process, no
// model calls. The fake send emits the user.message echo before resolving
// so the pendingEchoes/requestId link is exercised end to end.
// Run (rebuilds the transport first): node --test desktop/dsh-app/local-agent-adapter.test.mjs
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HARNESSES = ['claude', 'antigravity', 'grok', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp'];

before(() => {
  execFileSync(process.execPath, [path.join(here, 'build-transport.mjs')], { stdio: 'pipe' });
});

function makeSandbox({ harness = 'pi', failSend = false, failCode = 'agent-local/uncertain', enterResult = null, uploadFails = false, gatewayRows = [], extraAgentRows = [], historyEvents = null } = {}) {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', harness]]);
  const apiCalls = [];
  const apiBodies = [];
  const agentCalls = [];
  const uploads = [];
  const enters = [];
  const exits = [];
  let agentEventCb = null;
  let generation = 0;
  let wsMade = 0;
  let liveRunning = false;
  const threadId = `${harness}-1`;
  const modelId = `${harness}::model-1`;
  const now = '2026-01-01T00:00:00.000Z';
  const row = { id: threadId, title: '直连会话', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };

  const emitLocal = (event) => {
    if (event?.type === 'turn.started') liveRunning = true;
    else if (event?.type === 'turn.completed') liveRunning = false;
    agentEventCb?.({ type: 'event', harness, generation, event });
  };

  const dshChat = {
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (method, requestPath, body) => {
      apiCalls.push(requestPath);
      apiBodies.push(body);
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/models')) {
        return {
          models: [
            { model: `${harness}::gateway-stale`, harness, available: true },
            { model: 'codex::gpt-x', harness: 'codex', available: true },
          ],
          agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }],
        };
      }
      if (requestPath.startsWith('/api/threads?limit=1')) {
        if (requestPath.includes('include=antigravity-desktop-1')) {
          return { threads: [{ id: 'antigravity-desktop-1', title: 'AGY 桌面会话', harness: 'agy-desktop', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now }], hasMore: false };
        }
        if (requestPath.includes('include=gemini-child-1')) {
          return { threads: [{ id: 'gemini-child-1', title: '委派子会话', harness: 'gemini', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now, subagent: { parentThreadId: threadId } }], hasMore: false };
        }
      }
      if (requestPath.startsWith('/api/threads')) return { threads: gatewayRows, hasMore: false };
      return {};
    },
    upload: async ({ kind, name, mime, data }) => {
      if (uploadFails) throw new Error('connect ECONNREFUSED 127.0.0.1:4100');
      const id = kind === 'image' ? `${crypto.randomUUID()}.png` : crypto.randomUUID();
      const result = { id, name, mime, size: data?.length ?? 0 };
      uploads.push({ kind, name, mime, bytes: data?.length ?? 0, result });
      return result;
    },
    localAgentEnter: async (entered) => {
      enters.push(entered);
      if (enterResult) return enterResult;
      generation += 1;
      return { ok: true, value: { generation, protocol: 'desktop-local-agent-stdio-v1', methods: ['list', 'send'], writeEnabled: true, agents: [entered] } };
    },
    localAgentExit: async (exited) => { exits.push(exited); return { ok: true, value: {} }; },
    localAgentCall: async (calledHarness, method, params = {}) => {
      agentCalls.push([calledHarness, method, params]);
      switch (method) {
        case 'list': return { ok: true, value: { threads: [{ ...row, status: liveRunning ? 'running' : 'idle' }, ...extraAgentRows], total: 1 + extraAgentRows.length, hasMore: false, nextCursor: null } };
        case 'projects': return { ok: true, value: { projects: [{ id: 'proj-1', name: 'fixture', path: 'F:\\fixture', trusted: true }] } };
        case 'models': return { ok: true, value: { models: [{ model: modelId, harness: calledHarness, available: true, supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium' }], source: 'agent-host' } };
        case 'open': {
          if (params.threadId === 'antigravity-desktop-1' || params.threadId === 'gemini-child-1') {
            return { ok: false, code: 'agent-local/unsupported-thread', message: '该会话不属于本边车的助手' };
          }
          return { ok: true, value: { thread: row, status: row.status, settings: { model: modelId, effort: 'medium' }, subscribed: false } };
        }
        case 'history': return {
          ok: true,
          value: {
            threadId,
            hasMore: false,
            settings: { model: modelId, effort: 'medium' },
            events: historyEvents ?? [
              { type: 'user.message', threadId, text: '旧问题', createdAt: now, eventId: 'ev-u1' },
              { type: 'message.delta', threadId, text: '旧回答', itemId: 'msg-1', createdAt: now, eventId: 'ev-a1' },
              { type: 'turn.completed', threadId, turnId: 'turn-1', status: 'completed', createdAt: now, eventId: 'ev-t1' },
            ],
          },
        };
        case 'subscribe': return { ok: true, value: { thread: row, subscribed: true } };
        case 'unsubscribe': return { ok: true, value: { threadId: params.threadId, subscribed: false } };
        case 'create': {
          const newId = `${calledHarness}-new`;
          return { ok: true, value: { threadId: newId, thread: { ...row, id: newId, title: params.initialText ? String(params.initialText).slice(0, 40) : '新对话' }, model: params.model } };
        }
        case 'send': {
          if (failSend) return { ok: false, code: failCode, message: '本机助手 send 结果待确认：模拟失败。请先查看该会话，不要重复发送' };
          // Echo before resolving: pendingEchoes must already hold reqId.
          emitLocal({ type: 'user.message', threadId: params.threadId, text: params.text, ...(params.images?.length ? { images: params.images } : {}), ...(params.files?.length ? { files: params.files } : {}), requestId: params.requestId, createdAt: new Date().toISOString(), eventId: 'ev-echo-1' });
          return { ok: true, value: { threadId: params.threadId, delivery: 'start' } };
        }
        case 'cancel': return { ok: true, value: { threadId: params.threadId, status: 'interrupted' } };
        case 'respond': return { ok: true, value: { approvalId: params.approvalId, decision: params.decision || 'accept', threadId: params.threadId } };
        default: return { ok: false, code: 'agent-local/test', message: `method ${method} not faked` };
      }
    },
    onLocalAgentEvent: (cb) => { agentEventCb = cb; return () => { agentEventCb = null; }; },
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

  class FakeWebSocket {
    static OPEN = 1;
    constructor() {
      wsMade += 1;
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
  return {
    sandbox, apiCalls, apiBodies, agentCalls, enters, exits, uploads,
    get wsMade() { return wsMade; },
    get generation() { return generation; },
    emitLocal,
    rpc: sandbox.__DSH_TRANSPORT__.rpc,
    threadId, modelId,
  };
}

const call = (rpc, endpoint, request) => rpc.call('/api', endpoint, { args: { request } }, undefined);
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
    tick(3000).then(() => { throw new Error('follow frame timeout'); }),
  ]);
}

for (const harness of HARNESSES) {
  test(`local agent ${harness}: enter/list/models/history/follow/prompt/cancel/approval/create, no gateway writes`, async () => {
    const env = makeSandbox({ harness });
    const { rpc } = env;
    const buttons = () => env.sandbox.document.body.findAll((n) => n.tagName === 'button');

    // Boot entry: $events ensures the entered harness before listing.
    const eventsController = new AbortController();
    const eventsStream = rpc.open('/api', '$events', {}, eventsController.signal);
    const eventsIter = eventsStream[Symbol.asyncIterator]();
    const ready = await nextFrame(eventsIter);
    assert.equal(ready.value.type, 'ready');
    await waitFor(() => env.enters.includes(harness), `${harness} enter`);
    await waitFor(() => env.agentCalls.some(([, m]) => m === 'list'), `${harness} list`);
    assert.equal(env.apiCalls.filter((p) => p.startsWith('/api/threads?limit=') && !p.includes('subagents=running')).length, 0, 'gateway thread list must not serve the direct scope (running-subagent scope fetch excluded)');

    const listed = await call(rpc, 'session/list', {});
    assert.equal(listed.ok, true);
    assert.equal(listed.value.items[0].sessionId, env.threadId);

    const catalog = await call(rpc, 'session/modelCatalog', {});
    assert.equal(catalog.ok, true);
    const group = catalog.value.groups.find((g) => g.id === harness);
    assert.ok(group, `${harness} model group present`);
    assert.equal(JSON.stringify(group.models.map((m) => m.id)), JSON.stringify([env.modelId]), 'gateway stale same-harness model is filtered out');

    // Follow: history through the sidecar, opening snapshot from local rows.
    const followController = new AbortController();
    const follow = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, followController.signal);
    const followIter = follow[Symbol.asyncIterator]();
    const opening = await nextFrame(followIter);
    assert.equal(opening.value.type, 'snapshot');
    assert.equal(opening.value.header.id, env.threadId);
    assert.ok(opening.value.records.some((r) => r.event?.type === 'user/message'), 'history user message converted');
    assert.ok(env.agentCalls.some(([, m]) => m === 'history'), 'history via sidecar');
    assert.ok(env.agentCalls.some(([, m]) => m === 'subscribe'), 'follow subscribes via sidecar');

    // Prompt: stable requestId, echo linked before send resolves.
    const prompted = await call(rpc, 'session/prompt', { address: { sessionId: env.threadId }, requestId: 'req-stable-1', content: [{ type: 'text', text: '你好' }] });
    assert.equal(prompted.ok, true);
    const sendCall = env.agentCalls.find(([, m]) => m === 'send');
    assert.equal(sendCall[0], harness);
    assert.equal(sendCall[2].requestId, 'req-stable-1');
    assert.equal(sendCall[2].threadId, env.threadId);
    assert.equal(sendCall[2].text, '你好');
    let echoFrame;
    for (let i = 0; i < 5; i++) {
      echoFrame = await nextFrame(followIter);
      if (echoFrame.value.event?.type === 'user/message') break;
    }
    assert.equal(echoFrame.value.type, 'event');
    assert.equal(echoFrame.value.event.type, 'user/message');
    assert.equal(echoFrame.value.event.data.source.rpcId, 'req-stable-1', 'pending echo linked by stable requestId');

    // Approval: nothing answered until click; answer goes through respond.
    env.emitLocal({ type: 'approval.requested', threadId: env.threadId, approvalId: 'agent-ap-1', approvalType: 'command', title: '执行工具', detail: JSON.stringify({ command: 'dir' }) });
    assert.ok(buttons().some((b) => b.textContent === '允许一次'));
    assert.ok(buttons().some((b) => b.textContent === '拒绝'));
    assert.equal(env.agentCalls.filter(([, m]) => m === 'respond').length, 0, 'nothing answered automatically');
    buttons().find((b) => b.textContent === '允许一次').click();
    await tick(30);
    const respondCall = env.agentCalls.find(([, m]) => m === 'respond');
    assert.equal(respondCall[2].approvalId, 'agent-ap-1');
    assert.equal(respondCall[2].decision, 'accept');
    assert.equal(respondCall[2].threadId, env.threadId);

    // Question: single-answer shape {qid:{answers:[text]}}.
    env.emitLocal({ type: 'approval.requested', threadId: env.threadId, approvalId: 'agent-q-1', approvalType: 'question', title: '需要你的回答', detail: JSON.stringify({ questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '是' }, { label: '否' }] }] }) });
    buttons().find((b) => b.textContent === '否').click();
    buttons().find((b) => b.textContent === '提交回答').click();
    await tick(30);
    const questionRespond = env.agentCalls.filter(([, m]) => m === 'respond').at(-1);
    assert.equal(JSON.stringify(questionRespond[2].answers), JSON.stringify({ q1: { answers: ['否'] } }));
    // Resolved from another client dismisses a fresh card without a click.
    env.emitLocal({ type: 'approval.requested', threadId: env.threadId, approvalId: 'agent-ap-2', approvalType: 'command', title: '执行工具', detail: '' });
    assert.ok(buttons().some((b) => b.textContent === '允许一次'));
    env.emitLocal({ type: 'approval.resolved', threadId: env.threadId, approvalId: 'agent-ap-2', decision: 'decline' });
    assert.equal(buttons().some((b) => b.textContent === '允许一次'), false, 'resolved removes the card');

    const cancelled = await call(rpc, 'session/cancel', { sessionId: env.threadId });
    assert.equal(cancelled.ok, true);
    assert.ok(env.agentCalls.some(([, m, p]) => m === 'cancel' && p.threadId === env.threadId));

    const created = await call(rpc, 'session/create', { cwd: 'F:\\fixture' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.ok(created.value.sessionId.startsWith('gw-'), `click registers a pending create only: ${created.value.sessionId}`);
    assert.equal(env.agentCalls.filter(([, m]) => m === 'create').length, 0, 'click must not write an empty sidecar session');
    const promptedNew = await call(rpc, 'session/prompt', { address: { sessionId: created.value.sessionId }, requestId: 'req-new-1', content: [{ type: 'text', text: '第一条' }] });
    assert.equal(promptedNew.ok, true, JSON.stringify(promptedNew));
    const createCalls = env.agentCalls.filter(([, m]) => m === 'create');
    assert.equal(createCalls.length, 1, 'first prompt creates the sidecar session exactly once');
    assert.equal(createCalls[0][2].cwd, 'F:\\fixture');
    assert.equal(createCalls[0][2].model, env.modelId);
    assert.equal(createCalls[0][2].initialText, '第一条');

    assert.equal(env.apiCalls.filter((p) => p.includes('/queue')).length, 0, 'no gateway queue write');
    await followIter.return?.();
    await eventsIter.return?.();

    // Leaving the scope exits this harness's sidecar.
    env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'codex' } }));
    await waitFor(() => env.exits.includes(harness), `${harness} exit on switch`);
  });
}

test('local agent write failure surfaces uncertain and never crosses to the gateway', async () => {
  const env = makeSandbox({ harness: 'pi', failSend: true });
  const { rpc } = env;
  const eventsController = new AbortController();
  const eventsIter = rpc.open('/api', '$events', {}, eventsController.signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('pi'), 'pi enter');
  await waitFor(() => env.wsMade >= 1 || env.agentCalls.some(([, m]) => m === 'list'), 'boot socket/list settled');
  const wsBefore = env.wsMade;
  const result = await call(rpc, 'session/prompt', { address: { sessionId: env.threadId }, requestId: 'req-fail-1', content: [{ type: 'text', text: '不要重发' }] });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'agent-local/uncertain');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 1, 'send attempted exactly once');
  assert.equal(env.apiCalls.filter((p) => p.includes('/queue')).length, 0, 'no gateway queue fallback');
  assert.equal(env.wsMade, wsBefore, 'no gateway socket write attempted');
  await eventsIter.return?.();
});

test('switching into a local harness enters the sidecar before listing', async () => {
  const env = makeSandbox({ harness: 'pi' });
  const { rpc } = env;
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'codex' } }));
  await tick(50);
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'pi' } }));
  await waitFor(() => env.enters.includes('pi'), 'pi enter on switch');
  await waitFor(() => env.agentCalls.some(([, m]) => m === 'list'), 'pi list on switch');
  const listed = await call(rpc, 'session/list', {});
  assert.equal(listed.ok, true);
  assert.equal(listed.value.items[0].sessionId, 'pi-1');
});

test('queue-mode prompt waits for turn completion, then drains through the sidecar exactly once', async () => {
  const env = makeSandbox({ harness: 'pi' });
  const { rpc } = env;
  const eventsIter = rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('pi'), 'pi enter');
  const followIter = rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(followIter);
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-2', createdAt: new Date().toISOString(), eventId: 'ev-ts2' });
  await tick(50);
  const queuedPromise = call(rpc, 'session/prompt', { address: { sessionId: env.threadId }, requestId: 'req-q1', content: [{ type: 'text', text: '排队消息' }] });
  const probe = await Promise.race([queuedPromise.then((v) => ({ settled: true, value: v })), tick(80).then(() => ({ settled: false }))]);
  assert.equal(probe.settled, false, 'queued prompt stays pending until the host accepts it');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'queued prompt not sent while running');
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-2', status: 'completed', createdAt: new Date().toISOString(), eventId: 'ev-tc2' });
  const queued = await queuedPromise;
  assert.equal(queued.ok, true, JSON.stringify(queued));
  await waitFor(() => env.agentCalls.some(([, m]) => m === 'send'), 'queued prompt drained');
  await tick(30);
  const sends = env.agentCalls.filter(([, m]) => m === 'send');
  assert.equal(sends.length, 1, 'drained exactly once');
  assert.equal(sends[0][2].requestId, 'req-q1');
  await followIter.return?.();
  await eventsIter.return?.();
});

test('local agent not-installed enter leaves the gateway serving reads', async () => {
  const env = makeSandbox({
    harness: 'pi',
    enterResult: { ok: false, code: 'agent-local/not-installed', message: '当前安装使用网关连接该助手' },
  });
  const errors = [];
  env.sandbox.addEventListener('cmc:native-error', (e) => errors.push(e.detail.message));
  const result = await call(env.rpc, 'session/list', {});
  assert.equal(result.ok, true);
  assert.ok(env.enters.includes('pi'));
  assert.equal(env.agentCalls.filter(([, m]) => m === 'list').length, 0, 'no sidecar list after failed enter');
  assert.deepEqual(errors, [], 'not-installed stays silent (gateway scope)');
});

const ATT_IMAGE_ID = '11111111-2222-4333-8444-555555555555.png';
async function bootAgent(env, harness = 'pi') {
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes(harness), `${harness} enter`);
  await waitFor(() => env.agentCalls.some(([, m]) => m === 'list'), `${harness} list`);
  const listed = await call(env.rpc, 'session/list', {});
  assert.equal(listed.ok, true);
  return eventsIter;
}
async function openFollow(env) {
  const iter = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const opening = await nextFrame(iter);
  assert.equal(opening.value.type, 'snapshot');
  return iter;
}
async function nextUserFrame(iter) {
  for (let i = 0; i < 8; i++) {
    const frame = await nextFrame(iter);
    if (frame.value.event?.type === 'user/message') return frame.value.event;
  }
  assert.fail('no user/message frame');
}

test('local agent attachment prompt: inline image + file receipt reach the sidecar once, bubble carries both, no gateway write', async () => {
  const env = makeSandbox({ harness: 'pi' });
  const { rpc } = env;
  const eventsIter = await bootAgent(env);
  const followIter = await openFollow(env);
  const wsBefore = env.wsMade;

  // File upload through the background carrier hook populates a receipt.
  const uploadResp = await env.sandbox.__DSH_FILE_UPLOAD__.fetch('api/session/uploadFileBinary?sessionId=pi-1&name=doc.pdf', { body: new env.sandbox.Blob(['hello']) });
  const uploadJson = JSON.parse(await uploadResp.text());
  assert.equal(uploadJson.ok, true);
  const fileReceipt = uploadJson.value.receiptId;
  const fileUpload = env.uploads.find(u => u.kind === 'file');
  assert.ok(fileUpload, 'file bytes went through the bridge upload');

  const pngB64 = btoa(String.fromCharCode(137, 80, 78, 71, 13, 10, 26, 10));
  const prompted = await call(rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-att-1',
    content: [
      { type: 'text', text: '看附件' },
      { type: 'image', data: pngB64, mediaType: 'image/png', name: 'shot.png' },
      { type: 'file', receiptId: fileReceipt },
    ],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  const imageUpload = env.uploads.find(u => u.kind === 'image');
  assert.ok(imageUpload, 'inline image data uploaded through the bridge');
  const sends = env.agentCalls.filter(([, m]) => m === 'send');
  assert.equal(sends.length, 1, 'exactly one direct send');
  assert.deepEqual(JSON.parse(JSON.stringify(sends[0][2].images)), [{ id: imageUpload.result.id, name: 'shot.png' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(sends[0][2].files)), [{ id: fileUpload.result.id, name: 'doc.pdf', mime: 'application/octet-stream', size: 5 }]);
  assert.equal(sends[0][2].requestId, 'req-att-1');
  assert.equal(env.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway queue write');
  assert.equal(env.wsMade, wsBefore, 'no gateway socket write');

  const bubble = await nextUserFrame(followIter);
  assert.equal(bubble.data.source.rpcId, 'req-att-1', 'bubble linked by stable requestId');
  const imagePart = bubble.data.content.find(p => p.type === 'image');
  const filePart = bubble.data.content.find(p => p.type === 'file');
  assert.equal(imagePart.attachment.attachmentId, imageUpload.result.id, 'sent bubble shows the image');
  assert.equal(filePart.attachment.attachmentId, fileUpload.result.id, 'sent bubble shows the file');
  assert.equal(filePart.attachment.name, 'doc.pdf');
  await followIter.return?.();
  await eventsIter.return?.();
});

test('local agent attachments-only prompt (attachment ids, no text) sends through the sidecar', async () => {
  const env = makeSandbox({ harness: 'claude' });
  await bootAgent(env, 'claude');
  const prompted = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-att-only-1',
    content: [{ type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  const send = env.agentCalls.find(([, m]) => m === 'send');
  assert.equal(send[2].text, '');
  assert.deepEqual(JSON.parse(JSON.stringify(send[2].images)), [{ id: ATT_IMAGE_ID, name: 'a.png' }]);
});

test('local agent unresolvable attachment fails before any sidecar send or gateway write', async () => {
  const env = makeSandbox({ harness: 'pi' });
  await bootAgent(env);
  const wsBefore = env.wsMade;
  const result = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-att-bad-1',
    content: [{ type: 'text', text: 'x' }, { type: 'file', receiptId: 'gw-receipt-999-nope' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'attachment/missing-receipt');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'no direct write attempted');
  assert.equal(env.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway fallback write');
  assert.equal(env.wsMade, wsBefore, 'no gateway socket write');
});

test('local agent retry with same requestId never resends (success and uncertain)', async () => {
  const env = makeSandbox({ harness: 'pi' });
  await bootAgent(env);
  const content = [{ type: 'text', text: '你好' }, { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }];
  const request = { address: { sessionId: env.threadId }, requestId: 'req-dup-1', content };
  assert.equal((await call(env.rpc, 'session/prompt', request)).ok, true);
  assert.equal((await call(env.rpc, 'session/prompt', request)).ok, true);
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 1, 'success retry did not resend');

  const env2 = makeSandbox({ harness: 'pi', failSend: true });
  await bootAgent(env2);
  const request2 = { address: { sessionId: env2.threadId }, requestId: 'req-dup-2', content };
  const first = await call(env2.rpc, 'session/prompt', request2);
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'agent-local/uncertain');
  const retry = await call(env2.rpc, 'session/prompt', request2);
  assert.equal(retry.ok, false, 'uncertain retry must return the original uncertain result, never fake accepted');
  assert.equal(retry.error.code, 'agent-local/uncertain');
  assert.equal(retry.error.message, first.error.message);
  assert.equal(env2.agentCalls.filter(([, m]) => m === 'send').length, 1, 'uncertain attempt never resent');
  assert.equal(env2.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway fallback after attempted direct write');
});

test('local agent queued attachment prompt drains through the sidecar with refs intact', async () => {
  const env = makeSandbox({ harness: 'grok' });
  const eventsIter = await bootAgent(env, 'grok');
  await openFollow(env);
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-9', createdAt: new Date().toISOString(), eventId: 'ev-ts9' });
  await tick(50);
  const queuedPromise = call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-q-att-1',
    content: [{ type: 'text', text: '排队附件' }, { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }],
  });
  const probe = await Promise.race([queuedPromise.then((v) => ({ settled: true, value: v })), tick(80).then(() => ({ settled: false }))]);
  assert.equal(probe.settled, false, 'queued attachment prompt stays pending until drained');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'not sent while running');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'not sent while running');
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-9', status: 'completed', createdAt: new Date().toISOString(), eventId: 'ev-tc9' });
  await waitFor(() => env.agentCalls.some(([, m]) => m === 'send'), 'queued attachment drained');
  const sends = env.agentCalls.filter(([, m]) => m === 'send');
  assert.equal(sends.length, 1, 'drained exactly once');
  assert.deepEqual(JSON.parse(JSON.stringify(sends[0][2].images)), [{ id: ATT_IMAGE_ID, name: 'a.png' }]);
  assert.equal(sends[0][2].requestId, 'req-q-att-1');
  assert.equal((await queuedPromise).ok, true, 'held prompt settles ok only after the host accepted it');
  await eventsIter.return?.();
});

test('agy-desktop scope stays on the gateway native channel, never the antigravity CLI sidecar', async () => {
  const env = makeSandbox({ harness: 'agy-desktop' });
  const result = await call(env.rpc, 'session/prompt', {
    address: { sessionId: 'antigravity-desktop-1' }, requestId: 'req-agy-desktop-1',
    content: [{ type: 'text', text: '写给桌面会话' }],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(env.enters, [], 'agy-desktop never enters a localAgent sidecar');
  assert.equal(env.agentCalls.length, 0, 'no sidecar method is queried');
  const queueBody = env.apiBodies.find((b) => b?.id === 'req-agy-desktop-1');
  assert.ok(queueBody, 'gateway queue write carries the caller requestId unchanged');
  assert.equal(queueBody.text, '写给桌面会话');
});

test('antigravity CLI scope pre-selects the gateway for a desktop mirror and never writes it via the sidecar', async () => {
  const env = makeSandbox({ harness: 'antigravity' });
  await bootAgent(env, 'antigravity');
  const result = await call(env.rpc, 'session/prompt', {
    address: { sessionId: 'antigravity-desktop-1' }, requestId: 'req-mirror-1',
    content: [{ type: 'text', text: '不要落到 CLI 执行器' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/out-of-scope', 'desktop mirror is out of the CLI scope, chosen before any write');
  assert.equal(env.agentCalls.filter(([, m]) => ['send', 'create', 'cancel'].includes(m)).length, 0, 'no sidecar write attempted');
  assert.equal(env.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway write retry in the wrong scope');
});

test('cross-harness subagent child keeps gateway routing while the desktop sidecar is open', async () => {
  const env = makeSandbox({ harness: 'pi' });
  const eventsIter = await bootAgent(env);
  const wsBefore = env.wsMade;
  const prompted = await call(env.rpc, 'session/prompt', {
    address: { sessionId: 'gemini-child-1' }, requestId: 'req-child-1',
    content: [{ type: 'text', text: '给子会话' }],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'sidecar never sends to the subagent host');
  assert.equal(env.wsMade, wsBefore, 'gateway queue path needs no socket write');
  const queueBody = env.apiBodies.find((b) => b?.id === 'req-child-1');
  assert.ok(queueBody, 'gateway queue write carries the caller requestId unchanged');
  const followIter = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: 'gemini-child-1' } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const opening = await nextFrame(followIter);
  assert.equal(opening.value.type, 'snapshot');
  assert.equal(env.agentCalls.filter(([, m, p]) => (m === 'history' || m === 'subscribe') && p.threadId === 'gemini-child-1').length, 0, 'sidecar never queried for subagent history/subscribe');
  await followIter.return?.();
  await eventsIter.return?.();
});

test('zcode writer_occupied from the host surfaces verbatim and is never resent via the gateway', async () => {
  const env = makeSandbox({ harness: 'zcode', failSend: true, failCode: 'writer_occupied' });
  await bootAgent(env, 'zcode');
  const wsBefore = env.wsMade;
  const result = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-z-occ-1',
    content: [{ type: 'text', text: '桌面正在运行的那条会话' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'writer_occupied');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 1, 'sidecar send attempted exactly once');
  assert.equal(env.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway retry after the host guard');
  assert.equal(env.wsMade, wsBefore, 'no gateway socket write attempted');
});

test('desktop reasoning blocks split by itemId, splice same-item deltas, and separate glued legacy headings', async () => {
  const env = makeSandbox({ harness: 'pi' });
  const eventsIter = await bootAgent(env, 'pi');
  const followIter = await openFollow(env);
  const now = () => new Date().toISOString();
  const reasoning = (itemId, text, n) => ({ type: 'reasoning.summary', threadId: env.threadId, turnId: 'turn-r1', itemId, text, createdAt: now(), eventId: `ev-r${n}` });
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-r1', createdAt: now(), eventId: 'ev-rts' });
  await tick(30);
  // One block streamed as token deltas under one itemId: splices seamlessly.
  env.emitLocal(reasoning('turn-r1:reasoning:m1:thinking:0', '**Assessing ', 1));
  env.emitLocal(reasoning('turn-r1:reasoning:m1:thinking:0', 'root status**', 2));
  // Next independent summary block (new Pi contentIndex -> new itemId).
  env.emitLocal(reasoning('turn-r1:reasoning:m1:thinking:1', '**Preparing the full gateway**', 3));
  // Tool interleaving keeps its position between reasoning blocks.
  env.emitLocal({ type: 'tool.started', threadId: env.threadId, turnId: 'turn-r1', itemId: 'call-r1', toolName: 'bash', title: 'bash', input: { command: 'ls' }, createdAt: now(), eventId: 'ev-rt1' });
  await tick(30);
  // Same-item parts in the proven glued form regain their paragraph break.
  env.emitLocal(reasoning('rs-a', '**Checking release changes**', 4));
  env.emitLocal(reasoning('rs-a', '**Reviewing transport queries**', 5));
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-r1', status: 'completed', createdAt: now(), eventId: 'ev-rtc' });
  const contents = [];
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && contents.length < 4) {
    let frame;
    try { frame = await nextFrame(followIter); } catch { break; }
    if (frame.value.event?.type === 'assistant/message') contents.push(...frame.value.event.data.message.content);
  }
  await followIter.return?.();
  await eventsIter.return?.();
  const shape = contents.map((c) => c.type === 'tool-call' ? `tool:${c.name}` : `${c.type}:${c.text}`);
  assert.deepEqual(shape, [
    'reasoning:**Assessing root status**',
    'reasoning:**Preparing the full gateway**',
    'tool:bash',
    'reasoning:**Checking release changes**\n\n**Reviewing transport queries**',
  ]);
});

test('gateway offline during a direct attachment upload surfaces the offline hint; plain text still sends', async () => {
  const env = makeSandbox({ harness: 'pi', uploadFails: true });
  const { rpc } = env;
  await bootAgent(env);
  const pngB64 = btoa(String.fromCharCode(137, 80, 78, 71, 13, 10, 26, 10));
  const withAttachment = await call(rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-offline-att-1',
    content: [
      { type: 'text', text: '看图' },
      { type: 'image', data: pngB64, mediaType: 'image/png', name: 'shot.png' },
    ],
  });
  assert.equal(withAttachment.ok, false);
  assert.equal(withAttachment.error.code, 'attachment/gateway-offline');
  assert.equal(withAttachment.error.message, '网关离线，附件上传暂不可用（纯文本对话不受影响）');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'no sidecar write attempted for the failed attachment prompt');

  // The background carrier hook surfaces the same hint instead of failing silently.
  const uploadResp = await env.sandbox.__DSH_FILE_UPLOAD__.fetch('api/session/uploadFileBinary?sessionId=pi-1&name=doc.pdf', { body: new env.sandbox.Blob(['hello']) });
  const uploadJson = JSON.parse(await uploadResp.text());
  assert.equal(uploadJson.ok, false);
  assert.equal(uploadJson.error.message, '网关离线，附件上传暂不可用（纯文本对话不受影响）');

  // Plain-text direct conversation is unaffected by the gateway being offline.
  const plaintext = await call(rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-offline-text-1',
    content: [{ type: 'text', text: '纯文本照常' }],
  });
  assert.equal(plaintext.ok, true, JSON.stringify(plaintext));
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 1, 'plain text reached the sidecar exactly once');
});

test('stage-4 dsh-plugins RPC fallback forwards verbatim and leaves unknown endpoints unsupported', async () => {
  const env = makeSandbox({ harness: 'pi' });
  const forwarded = await call(env.rpc, 'dsh-plugins/tools/echo_plugin/call', { text: 'hi' });
  assert.equal(forwarded.ok, true, JSON.stringify(forwarded));
  const at = env.apiCalls.indexOf('/api/dsh-plugins/tools/echo_plugin/call');
  assert.ok(at >= 0, 'dsh-plugins/* endpoint forwarded to the cordis-host HTTP surface');
  assert.deepEqual(JSON.parse(JSON.stringify(env.apiBodies[at])), { args: { text: 'hi' } });

  const apiBefore = env.apiCalls.length;
  const unsupported = await call(env.rpc, 'bogus/thing', {});
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error.message, /unsupported endpoint bogus\/thing/);
  assert.equal(env.apiCalls.length, apiBefore, 'non-plugin unknown endpoints never reach the gateway bridge');
});

test('pi scope: cross-harness child merged from the sidecar stays subagent-classified, ordinary pi session listed', async () => {
  const parentId = 'codex-thread-1';
  const childId = 'pi-child-x';
  const now = '2026-01-01T00:00:00.000Z';
  const gatewayChild = {
    id: childId, title: 'Pi 子代理', harness: 'pi', projectPath: 'F:\\fixture', status: 'running',
    createdAt: now, updatedAt: now, subagent: { parentThreadId: parentId, nickname: 'Pi 子代理' },
  };
  const parentRow = { id: parentId, title: 'Codex 父会话', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const sidecarChild = { id: childId, title: 'Pi 子代理', projectPath: 'F:\\fixture', status: 'running', createdAt: now, updatedAt: now };
  const env = makeSandbox({
    harness: 'pi',
    gatewayRows: [parentRow, gatewayChild],
    extraAgentRows: [sidecarChild],
  });
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('pi'), 'pi enter');
  // Gateway page (with subagent linkage) merges at boot; the SDK-level
  // session/list then merges the sidecar rows over them.
  await waitFor(() => env.apiCalls.some((p) => p.includes('agent=pi')), 'gateway pi page fetch');
  const listed = await call(env.rpc, 'session/list', {});
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const ids = listed.value.items.map((s) => s.sessionId);
  assert.ok(ids.includes(env.threadId), 'ordinary pi session listed');
  assert.ok(!ids.includes(childId), `cross-harness child must not leak into the ordinary pi list (got ${ids})`);
  void eventsIter.return?.().catch(() => {});
});

// --- Completed-turn folding per local harness (pi/zcode/opencode share the
// adapter convert() path but enter through their own sidecar scopes; their
// gateway text events carry no phase, so intermediate progress texts must
// settle in earlier steps and the trailing text in a tool-free final step
// — the exact wire shape upstream ui-chat folds by (latestAnswer +
// foldedReplies=final). Exercised live and through history recovery.
function collectFollow(env) {
  const iter = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, new AbortController().signal)[Symbol.asyncIterator]();
  const frames = [];
  const pump = (async () => { try { for (;;) { const n = await iter.next(); if (n.done) break; frames.push(n.value); } } catch { /* closed at test end */ } })();
  return { iter, frames, pump };
}
function wireOf(frames) {
  const out = [];
  for (const f of frames) {
    if (f.type === 'snapshot') {
      for (const r of f.records ?? []) if (r.type === 'event') out.push(r.event);
    } else if (f.type === 'event') out.push(f.event);
  }
  return out;
}
function foldedAnswerOf(events) {
  const assistants = events.filter((e) => e.type === 'assistant/message');
  const last = assistants.at(-1);
  if (!last) return null;
  const blocks = last.data.message.content ?? [];
  const texts = Array.from(blocks.filter((b) => b.type === 'text').map((b) => b.text));
  const tools = Array.from(blocks.filter((b) => b.type === 'tool-call').map((b) => b.name));
  if (!texts.join('').trim() || tools.length) return null;
  return { seq: last.seq, step: last.data.step, texts, tools };
}
function foldTextSeq(events, needle) {
  return events.find((e) => e.type === 'assistant/message' && (e.data.message.content ?? []).some((b) => b.type === 'text' && b.text.includes(needle)))?.seq;
}
function foldToolSeq(events, needle) {
  return events.find((e) => e.type === 'tool/call' && JSON.stringify(e.data ?? {}).includes(needle))?.seq;
}
function assertFoldedTurn(events, harness, label) {
  const answer = foldedAnswerOf(events);
  assert.ok(answer, `${harness} ${label}: upstream recognises a tool-free answer step`);
  assert.deepEqual(answer.texts, ['最终答复'], `${harness} ${label}: only the trailing text is the answer`);
  assert.deepEqual(answer.tools, []);
  const joined = events.filter((e) => e.type === 'assistant/message').flatMap((e) => (e.data.message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text)).join('\n');
  for (const t of ['进度A', '进度B', '最终答复']) assert.equal(joined.split(t).length - 1, 1, `${harness} ${label}: ${t} exactly once`);
  assert.ok(foldTextSeq(events, '进度A') < foldToolSeq(events, 'ftool1'), `${harness} ${label}: progress A before first tool`);
  assert.ok(foldToolSeq(events, 'ftool1') < foldTextSeq(events, '进度B'), `${harness} ${label}: progress B after first tool`);
  assert.ok(foldTextSeq(events, '进度B') < foldToolSeq(events, 'ftool2'), `${harness} ${label}: progress B before second tool`);
  assert.ok(foldToolSeq(events, 'ftool2') < answer.seq, `${harness} ${label}: intermediate steps all settle before the answer step`);
}
const foldLiveSequence = (T) => [
  { type: 'turn.started', threadId: T, turnId: 'fold-1' },
  { type: 'user.message', threadId: T, turnId: 'fold-1', text: '问题' },
  { type: 'message.delta', threadId: T, turnId: 'fold-1', itemId: 'fa', text: '进度A', textComplete: true },
  { type: 'tool.started', threadId: T, turnId: 'fold-1', itemId: 'ftool1', toolName: 'read_file' },
  { type: 'tool.completed', threadId: T, turnId: 'fold-1', itemId: 'ftool1', status: 'ok' },
  { type: 'message.delta', threadId: T, turnId: 'fold-1', itemId: 'fb', text: '进度B', textComplete: true },
  { type: 'tool.started', threadId: T, turnId: 'fold-1', itemId: 'ftool2', toolName: 'exec_command' },
  { type: 'tool.completed', threadId: T, turnId: 'fold-1', itemId: 'ftool2', status: 'ok' },
  { type: 'message.delta', threadId: T, turnId: 'fold-1', itemId: 'fc', text: '最终答复', textComplete: true },
  { type: 'turn.completed', threadId: T, turnId: 'fold-1', status: 'completed' },
];

for (const harness of ['pi', 'zcode', 'opencode']) {
  test(`local agent ${harness}: unphased intermediate text + tools fold before tool-free final (live)`, async () => {
    const env = makeSandbox({ harness });
    const eventsIter = await bootAgent(env, harness);
    const { iter, frames } = collectFollow(env);
    try {
      await waitFor(() => frames.some((f) => f.type === 'snapshot'), `${harness} snapshot`);
      for (const ev of foldLiveSequence(env.threadId)) env.emitLocal(ev);
      await waitFor(() => wireOf(frames).some((e) => e.type === 'turn/end'), `${harness} turn end`);
      await tick(80);
      assertFoldedTurn(wireOf(frames), harness, 'live');
    } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
  });

  test(`local agent ${harness}: history recovery segments the same unphased turn (history)`, async () => {
    const at = (s) => `2026-01-01T00:01:${String(s).padStart(2, '0')}.000Z`;
    const T = `${harness}-1`;
    const historyEvents = [
      { type: 'user.message', threadId: T, turnId: 'fold-1', text: '问题', createdAt: at(1), eventId: 'fh:1' },
      { type: 'turn.started', threadId: T, turnId: 'fold-1', createdAt: at(2), eventId: 'fh:2' },
      { type: 'message.delta', threadId: T, turnId: 'fold-1', itemId: 'fa', text: '进度A', textComplete: true, createdAt: at(3), eventId: 'fh:3' },
      { type: 'tool.started', threadId: T, turnId: 'fold-1', itemId: 'ftool1', toolName: 'read_file', createdAt: at(4), eventId: 'fh:4' },
      { type: 'tool.completed', threadId: T, turnId: 'fold-1', itemId: 'ftool1', status: 'ok', createdAt: at(5), eventId: 'fh:5' },
      { type: 'message.delta', threadId: T, turnId: 'fold-1', itemId: 'fb', text: '进度B', textComplete: true, createdAt: at(6), eventId: 'fh:6' },
      { type: 'tool.started', threadId: T, turnId: 'fold-1', itemId: 'ftool2', toolName: 'exec_command', createdAt: at(7), eventId: 'fh:7' },
      { type: 'tool.completed', threadId: T, turnId: 'fold-1', itemId: 'ftool2', status: 'ok', createdAt: at(8), eventId: 'fh:8' },
      { type: 'message.delta', threadId: T, turnId: 'fold-1', itemId: 'fc', text: '最终答复', textComplete: true, createdAt: at(9), eventId: 'fh:9' },
      { type: 'turn.completed', threadId: T, turnId: 'fold-1', status: 'completed', createdAt: at(10), eventId: 'fh:10' },
    ];
    const env = makeSandbox({ harness, historyEvents });
    const eventsIter = await bootAgent(env, harness);
    const { iter, frames } = collectFollow(env);
    try {
      await waitFor(() => frames.some((f) => f.type === 'snapshot'), `${harness} history snapshot`);
      await tick(120);
      assertFoldedTurn(wireOf(frames), harness, 'history');
    } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
  });
}

test('local agent pi/zcode/opencode: sole final reply stays the answer; aborted turn keeps texts once', async () => {
  for (const harness of ['pi', 'zcode', 'opencode']) {
    const env = makeSandbox({ harness });
    const eventsIter = await bootAgent(env, harness);
    const { iter, frames } = collectFollow(env);
    try {
      await waitFor(() => frames.some((f) => f.type === 'snapshot'), `${harness} snapshot`);
      const T = env.threadId;
      env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'only-1' });
      env.emitLocal({ type: 'user.message', threadId: T, turnId: 'only-1', text: '问题' });
      env.emitLocal({ type: 'tool.started', threadId: T, turnId: 'only-1', itemId: 'otool', toolName: 'read_file' });
      env.emitLocal({ type: 'tool.completed', threadId: T, turnId: 'only-1', itemId: 'otool', status: 'ok' });
      env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'only-1', itemId: 'oc', text: '唯一答复', textComplete: true });
      env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'only-1', status: 'completed' });
      await waitFor(() => wireOf(frames).filter((e) => e.type === 'turn/end').length >= 2, `${harness} first turn end`);
      await tick(60);
      let events = wireOf(frames);
      const answer = foldedAnswerOf(events);
      assert.ok(answer && answer.texts.join('') === '唯一答复' && answer.tools.length === 0, `${harness}: sole final reply is the tool-free answer step`);
      // Aborted second turn: progress text survives exactly once, turn closes aborted.
      env.emitLocal({ type: 'turn.started', threadId: T, turnId: 'abort-1' });
      env.emitLocal({ type: 'user.message', threadId: T, turnId: 'abort-1', text: '再问' });
      env.emitLocal({ type: 'message.delta', threadId: T, turnId: 'abort-1', itemId: 'aa', text: '中止前进度', textComplete: true });
      env.emitLocal({ type: 'turn.completed', threadId: T, turnId: 'abort-1', status: 'interrupted' });
      await waitFor(() => wireOf(frames).filter((e) => e.type === 'turn/end').length >= 3, `${harness} aborted turn end`);
      await tick(60);
      events = wireOf(frames);
      const ends = events.filter((e) => e.type === 'turn/end');
      assert.equal(ends.at(-1)?.data.reason.kind, 'aborted', `${harness}: aborted turn closes aborted`);
      const joined = events.filter((e) => e.type === 'assistant/message').flatMap((e) => (e.data.message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text)).join('\n');
      assert.equal(joined.split('中止前进度').length - 1, 1, `${harness}: aborted progress text exactly once`);
      assert.equal(joined.split('唯一答复').length - 1, 1, `${harness}: sole reply still exactly once after abort`);
    } finally { try { iter.return?.(); } catch {} try { eventsIter.return?.(); } catch {} }
  }
});
