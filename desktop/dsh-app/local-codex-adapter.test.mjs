// Renderer-level test for the gateway adapter's local Codex direct scope.
// Loads the built gateway-transport.js in a vm sandbox with a fake
// `window.dshChat` localCodex bridge: no gateway socket writes, no sidecar
// process, no model calls. The fake send emits the user.message echo
// (text + attachment refs, like the real sidecar publishes after
// turn/start acceptance) before resolving.
// Run (rebuilds the transport first): node --test desktop/dsh-app/local-codex-adapter.test.mjs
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

function makeSandbox({ failSend = false, pinnedFixture = null, sendFault = null, subagentFixture = null, remoteFixture = null, modelsResponses = null, storedHarness = 'codex', historyProvider = null, imageBitmapSize = null } = {}) {
  const listeners = new Map();
  const storage = new Map(storedHarness === null ? [] : [['cmc.dsh.harness', storedHarness]]);
  const apiCalls = [];
  const codexCalls = [];
  const agentCalls = [];
  let agentGeneration = 0;
  const uploads = [];
  const enters = [];
  const exits = [];
  let codexEventCb = null;
  let generation = 0;
  let wsMade = 0;
  let liveRunning = false;
  // Host-side busy authority (mirrors desktopLocalTransport queue-mode:
  // an active turn makes send fail codex-local/busy before any start).
  let hostBusy = false;
  const successfulSends = [];
  const threadId = 'codex-thread-1';
  const now = '2026-01-01T00:00:00.000Z';
  const row = { id: threadId, title: 'Codex 直连会话', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };

  const emitLocal = (event) => {
    if (event?.type === 'turn.started') liveRunning = true;
    else if (event?.type === 'turn.completed') liveRunning = false;
    codexEventCb?.({ type: 'event', generation, event });
  };

  const dshChat = {
    previewFileGrant: async (target) => target === 'F:/fixture/report.json'
      ? { ok: true, kind: 'text', content: '{\n  "pass": 1447\n}\n' }
      : { ok: false },
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (method, requestPath) => {
      apiCalls.push(requestPath);
      if (requestPath === '/health') return { capabilities: [] };
      if (pinnedFixture && requestPath === '/api/sidebar/pins') {
        if (pinnedFixture.pinsFails) throw new Error('gateway pins unavailable');
        if (pinnedFixture.pinsBadShape) return { error: 'unauthorized' };
        return { pinned: pinnedFixture.pinIds };
      }
      if (pinnedFixture && requestPath.startsWith('/api/threads') && requestPath.includes('include=')) return { threads: pinnedFixture.pinRows || [], hasMore: false };
      if (requestPath.startsWith('/api/models')) {
        if (modelsResponses?.length) {
          const next = modelsResponses.shift();
          if (next instanceof Error) throw next;
          return next;
        }
        return { models: [], agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }] };
      }
      if (subagentFixture && requestPath.startsWith(`/api/threads/${subagentFixture.childId}/events?`)) {
        return { events: [{ type: 'user.message', threadId: subagentFixture.childId, text: 'Gateway child history', eventId: 'gateway-child-history', createdAt: now }], hasMore: false };
      }
      if (subagentFixture && requestPath.startsWith('/api/subagents/tasks/')) return { task: subagentFixture.task() };
      if (subagentFixture && requestPath.startsWith('/api/threads') && requestPath.includes('subagents=history')) return subagentFixture.history;
      if (subagentFixture && requestPath.startsWith('/api/threads') && requestPath.includes(`include=${subagentFixture.childId}`)) return { threads: [subagentFixture.childRow()], hasMore: false };
      if (subagentFixture && requestPath.startsWith('/api/threads') && requestPath.includes('subagents=running')) return { threads: subagentFixture.runningRows(), hasMore: false };
      // Remote-MCP fixture: children hanging off a virtual parent (no
      // thread row ever resolves for it) and one off the real Codex parent.
      if (remoteFixture) {
        for (const child of remoteFixture.children) {
          if (requestPath.startsWith(`/api/threads/${child.id}/events?`)) {
            return { events: [{ type: 'user.message', threadId: child.id, text: 'Remote history ' + child.id, eventId: 'remote-history-' + child.id, createdAt: now }], hasMore: false };
          }
          if (requestPath.startsWith('/api/threads') && requestPath.includes(`include=${child.id}`)) return { threads: [child.row()], hasMore: false };
        }
        if (requestPath.startsWith('/api/threads') && requestPath.includes(`include=${remoteFixture.virtualParentId}`)) return { threads: [], hasMore: false };
      }
      if (requestPath.startsWith('/api/threads')) return { threads: [], hasMore: false };
      if (requestPath === '/api/projects') return { projects: [] };
      return {};
    },
    upload: async ({ kind, name, mime, data }) => {
      const id = kind === 'image' ? `${crypto.randomUUID()}.png` : crypto.randomUUID();
      const result = { id, name, mime, size: data?.length ?? 0 };
      uploads.push({ kind, name, mime, bytes: data?.length ?? 0, result });
      return result;
    },
    localCodexEnter: async () => {
      enters.push('codex');
      generation += 1;
      return { ok: true, value: { generation, protocol: 'desktop-local-stdio-v1', writeEnabled: true } };
    },
    localCodexExit: async () => { exits.push('codex'); return { ok: true, value: {} }; },
    // Minimal AgentHost stubs so a scope switch to a local-agent harness
    // actually enters that sidecar (used to prove queued Codex entries
    // are never sent through it).
    localAgentEnter: async (harness) => { agentCalls.push([harness, 'enter', {}]); agentGeneration += 1; return { ok: true, value: { generation: agentGeneration } }; },
    localAgentExit: async (harness) => { agentCalls.push([harness, 'exit', {}]); return { ok: true, value: {} }; },
    localAgentCall: async (harness, method, params = {}) => {
      agentCalls.push([harness, method, params]);
      if (method === 'list') return { ok: true, value: { threads: [], hasMore: false, nextCursor: null } };
      if (method === 'models') return { ok: true, value: { models: [], source: 'fixture' } };
      if (method === 'projects') return { ok: true, value: { projects: [] } };
      return { ok: true, value: {} };
    },
    onLocalAgentEvent: () => () => {},
    localCodexCall: async (method, params = {}) => {
      codexCalls.push([method, params]);
      switch (method) {
        case 'list': {
          if (pinnedFixture) {
            if (Number(params?.limit) >= 500) return { ok: true, value: { threads: pinnedFixture.scanRows || [], total: (pinnedFixture.scanRows || []).length, hasMore: false, nextCursor: null } };
            if (params?.cursor) return { ok: true, value: { threads: [], total: 0, hasMore: false, nextCursor: null } };
            return { ok: true, value: { threads: pinnedFixture.recentRows, total: pinnedFixture.recentRows.length, hasMore: false, nextCursor: null } };
          }
          return { ok: true, value: { threads: [{ ...row, status: liveRunning ? 'running' : 'idle' }], total: 1, hasMore: false, nextCursor: null } };
        }
        case 'projects': return { ok: true, value: { projects: [{ id: 'proj-1', name: 'fixture', path: 'F:\\fixture', trusted: true }] } };
        case 'models': return { ok: true, value: { models: [{ model: 'gpt-fixture', harness: 'codex', available: true, supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium' }], source: 'fixture' } };
        case 'open':
          if (params.threadId !== threadId) return { ok: false, code: 'codex-local/unsupported-thread', message: '该会话不属于本机 Codex' };
          return { ok: true, value: { thread: row, status: row.status, settings: { model: 'gpt-fixture', effort: 'medium' }, subscribed: false } };
        case 'history': {
          if (historyProvider) {
            const all = historyProvider();
            const want = Math.max(1, Number(params?.turns) || 10);
            let remaining = want;
            let start = 0;
            for (let i = all.length - 1; i >= 0; i--) {
              if (all[i].type === 'user.message' && --remaining === 0) { start = i; break; }
            }
            const selected = all.slice(start);
            const lastStart = selected.map((e) => e.type).lastIndexOf('turn.started');
            const lastComplete = selected.map((e) => e.type).lastIndexOf('turn.completed');
            const status = lastStart > lastComplete ? 'running' : 'idle';
            return { ok: true, value: { threadId, hasMore: selected.length < all.length, status, settings: { model: 'gpt-fixture', effort: 'medium' }, events: selected } };
          }
          return {
            ok: true,
            value: {
              threadId,
              hasMore: false,
              settings: { model: 'gpt-fixture', effort: 'medium' },
              events: [
                { type: 'user.message', threadId, text: '旧问题', createdAt: now, eventId: 'ev-u1' },
                { type: 'message.delta', threadId, text: '旧回答', itemId: 'msg-1', createdAt: now, eventId: 'ev-a1' },
                { type: 'turn.completed', threadId, turnId: 'turn-1', status: 'completed', createdAt: now, eventId: 'ev-t1' },
              ],
            },
          };
        }
        case 'subscribe': return { ok: true, value: { thread: row, subscribed: true } };
        case 'unsubscribe': return { ok: true, value: { threadId: params.threadId, subscribed: false } };
        case 'create': {
          const newId = 'codex-new';
          return { ok: true, value: { threadId: newId, thread: { ...row, id: newId, title: params.initialText ? String(params.initialText).slice(0, 40) : '新对话' }, turnId: 'turn-new', model: params.model } };
        }
        case 'send': {
          if (hostBusy) return { ok: false, code: 'codex-local/busy', message: '当前任务仍在运行，消息等待下一轮' };
          const fault = typeof sendFault === 'function' ? sendFault(params) : null;
          if (fault) return fault;
          if (failSend) return { ok: false, code: 'codex-local/uncertain', message: '本机 Codex send 结果待确认：模拟失败。请先查看该会话，不要重复发送' };
          successfulSends.push(params);
          // Echo before resolving: pendingEchoes must already hold reqId.
          emitLocal({ type: 'user.message', threadId: params.threadId, text: params.text, ...(params.images?.length ? { images: params.images } : {}), ...(params.files?.length ? { files: params.files } : {}), requestId: params.requestId, createdAt: new Date().toISOString(), eventId: 'ev-echo-1' });
          return { ok: true, value: { threadId: params.threadId, turnId: 'turn-2', delivery: 'start' } };
        }
        case 'cancel': return { ok: true, value: { threadId: params.threadId, status: 'interrupted' } };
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
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams, TextEncoder,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    ...(imageBitmapSize ? { createImageBitmap: async () => ({ width: imageBitmapSize[0], height: imageBitmapSize[1], close() {} }) } : {}),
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
    sandbox, apiCalls, codexCalls, agentCalls, enters, exits, uploads, successfulSends,
    setHostBusy: (v) => { hostBusy = v === true; },
    setSendFault: (fn) => { sendFault = fn; },
    get wsMade() { return wsMade; },
    emitLocal,
    rpc: sandbox.__DSH_TRANSPORT__.rpc,
    threadId,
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
async function bootCodex(env) {
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  await waitFor(() => env.codexCalls.some(([m]) => m === 'list'), 'codex list');
  const listed = await call(env.rpc, 'session/list', {});
  assert.equal(listed.ok, true);
  assert.equal(listed.value.items[0].sessionId, env.threadId);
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
const ATT_IMAGE_ID = '11111111-2222-4333-8444-555555555555.png';
const ATT_IMAGE_ID_2 = '22222222-2222-4333-8444-555555555555.png';
// A queued prompt must stay unresolved (no fake accepted) until the host
// actually accepts it; only a real submission settles ok.
async function assertStillPending(promise, label) {
  const probe = await Promise.race([
    promise.then((v) => ({ settled: true, value: v })),
    tick(80).then(() => ({ settled: false })),
  ]);
  assert.equal(probe.settled, false, `${label} must stay pending while queued`);
}

test('local codex plain prompt and attachment prompt reach the sidecar once; bubbles carry text/image/file by requestId', async () => {
  const env = makeSandbox();
  const { rpc } = env;
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  const wsBefore = env.wsMade;

  const plain = await call(rpc, 'session/prompt', { address: { sessionId: env.threadId }, requestId: 'req-plain-1', content: [{ type: 'text', text: '你好' }] });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const plainBubble = await nextUserFrame(followIter);
  assert.equal(plainBubble.data.content[0].text, '你好');
  assert.equal(plainBubble.data.source.rpcId, 'req-plain-1');

  // File receipt via the background carrier hook.
  const uploadResp = await env.sandbox.__DSH_FILE_UPLOAD__.fetch('api/session/uploadFileBinary?sessionId=codex-thread-1&name=notes.txt', { body: new env.sandbox.Blob(['hello']) });
  const uploadJson = JSON.parse(await uploadResp.text());
  assert.equal(uploadJson.ok, true);
  const fileUpload = env.uploads.find(u => u.kind === 'file');
  assert.ok(fileUpload);

  const prompted = await call(rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-att-1',
    content: [
      { type: 'text', text: '看附件' },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'shot.png' } },
      { type: 'file', receiptId: uploadJson.value.receiptId },
    ],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  const sends = env.codexCalls.filter(([m]) => m === 'send');
  assert.equal(sends.length, 2, 'plain + attachment, exactly one direct send each');
  const attSend = sends[1][1];
  assert.deepEqual(JSON.parse(JSON.stringify(attSend.images)), [{ id: ATT_IMAGE_ID, name: 'shot.png' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(attSend.files)), [{ id: fileUpload.result.id, name: 'notes.txt', mime: 'application/octet-stream', size: 5 }]);
  assert.equal(attSend.requestId, 'req-att-1');
  assert.equal(env.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway queue write');
  assert.equal(env.wsMade, wsBefore, 'no gateway socket write');

  const bubble = await nextUserFrame(followIter);
  assert.equal(bubble.data.source.rpcId, 'req-att-1', 'bubble linked by stable requestId');
  assert.equal(bubble.data.content.find(p => p.type === 'image')?.attachment.attachmentId, ATT_IMAGE_ID, 'sent bubble shows the image');
  assert.equal(bubble.data.content.find(p => p.type === 'file')?.attachment.attachmentId, fileUpload.result.id, 'sent bubble shows the file');
  await followIter.return?.();
  await eventsIter.return?.();
});

// Runs one inline-image prompt (base64 data part) and returns the image
// attachment projected onto the sent bubble.
async function inlineImageBubbleAttachment(env, followIter, requestId) {
  const prompted = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId,
    content: [
      { type: 'text', text: '看大图' },
      { type: 'image', data: 'aGVsbG8=', mediaType: 'image/png', name: 'big.png' },
    ],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  const bubble = await nextUserFrame(followIter);
  return bubble.data.content.find(p => p.type === 'image')?.attachment;
}

test('message image thumbnails clamp raw capture size into the layout box and keep original dimensions', async () => {
  for (const [rawW, rawH, thumbW, thumbH] of [[4000, 3000, 640, 480], [600, 4000, 72, 480]]) {
    const env = makeSandbox({ imageBitmapSize: [rawW, rawH] });
    const eventsIter = await bootCodex(env);
    const followIter = await openFollow(env);
    const attachment = await inlineImageBubbleAttachment(env, followIter, `req-thumb-${rawW}x${rawH}`);
    const upload = env.uploads.find(u => u.kind === 'image');
    assert.ok(upload, 'inline image staged through the bridge upload');
    assert.equal(attachment.attachmentId, upload.result.id, 'bubble keeps the gateway image id');
    assert.equal(attachment.bytes, 5, 'bubble keeps the real byte count');
    assert.equal(attachment.width, thumbW, `${rawW}x${rawH} clamps width to ${thumbW}`);
    assert.equal(attachment.height, thumbH, `${rawW}x${rawH} clamps height to ${thumbH}`);
    assert.equal(attachment.originalWidth, rawW, 'original width retained for full-size preview');
    assert.equal(attachment.originalHeight, rawH, 'original height retained for full-size preview');
    await followIter.return?.();
    await eventsIter.return?.();
  }
});

test('message image with unknown (zero) capture size reserves a placeholder thumbnail box', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  const attachment = await inlineImageBubbleAttachment(env, followIter, 'req-thumb-unknown');
  assert.equal(attachment.width, 480, 'zero size must not collapse the timeline row');
  assert.equal(attachment.height, 360);
  assert.equal(attachment.originalWidth, undefined, 'no fabricated original dimensions');
  assert.equal(attachment.bytes, 5, 'byte count still real');
  await followIter.return?.();
  await eventsIter.return?.();
});

test('local codex user.message carrying only upload attachments projects image parts', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  const now = new Date().toISOString();
  // Rollout history carries gateway uploads as local-path attachments with
  // no structured images field; the wire projection must still emit the
  // image part (resolved by the shell through the attachment bridge).
  env.emitLocal({ type: 'user.message', threadId: env.threadId, text: '看图', createdAt: now, eventId: 'ev-att-hist', attachments: [{ name: '截图.png', path: `C:\\fixture\\uploads\\${ATT_IMAGE_ID}` }] });
  const bubble = await nextUserFrame(followIter);
  assert.equal(bubble.data.content.find(p => p.type === 'image')?.attachment.attachmentId, ATT_IMAGE_ID, 'upload attachment basename becomes the shell attachment id');
  assert.equal(bubble.data.content.find(p => p.type === 'text')?.text, '看图');
  await followIter.return?.();
  await eventsIter.return?.();
});

test('local codex attachments-only prompt sends through the sidecar', async () => {
  const env = makeSandbox();
  await bootCodex(env);
  const prompted = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-att-only-1',
    content: [{ type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  const send = env.codexCalls.find(([m]) => m === 'send');
  assert.equal(send[1].text, '');
  assert.deepEqual(JSON.parse(JSON.stringify(send[1].images)), [{ id: ATT_IMAGE_ID, name: 'a.png' }]);
});

test('local codex unresolvable attachment fails before any sidecar/gateway write; retry never resends', async () => {
  const env = makeSandbox();
  await bootCodex(env);
  const wsBefore = env.wsMade;
  const bad = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-bad-1',
    content: [{ type: 'text', text: 'x' }, { type: 'file', receiptId: 'gw-receipt-999-nope' }],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'attachment/missing-receipt');
  assert.equal(env.codexCalls.filter(([m]) => m === 'send').length, 0, 'no direct write attempted');
  assert.equal(env.wsMade, wsBefore, 'no gateway socket write');

  const request = { address: { sessionId: env.threadId }, requestId: 'req-dup-1', content: [{ type: 'text', text: '你好' }] };
  assert.equal((await call(env.rpc, 'session/prompt', request)).ok, true);
  assert.equal((await call(env.rpc, 'session/prompt', request)).ok, true);
  assert.equal(env.codexCalls.filter(([m]) => m === 'send').length, 1, 'success retry did not resend');

  const env2 = makeSandbox({ failSend: true });
  await bootCodex(env2);
  const request2 = { address: { sessionId: env2.threadId }, requestId: 'req-dup-2', content: [{ type: 'text', text: '不要重发' }] };
  const first = await call(env2.rpc, 'session/prompt', request2);
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'codex-local/uncertain');
  const uncertainRetry = await call(env2.rpc, 'session/prompt', request2);
  assert.equal(uncertainRetry.ok, false, 'uncertain retry must return the original uncertain result, never fake accepted');
  assert.equal(uncertainRetry.error.code, 'codex-local/uncertain');
  assert.equal(uncertainRetry.error.message, first.error.message);
  assert.equal(env2.codexCalls.filter(([m]) => m === 'send').length, 1, 'uncertain attempt never resent');
  assert.equal(env2.apiCalls.filter(p => p.includes('/queue')).length, 0, 'no gateway fallback after attempted direct write');
});

test('local codex queued attachment prompt drains through the sidecar with refs intact; prompt stays pending until host accepts', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  await openFollow(env);
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-9', createdAt: new Date().toISOString(), eventId: 'ev-ts9' });
  await tick(50);
  const controlAbort = new AbortController();
  const control = env.rpc.open('/api', 'session/control', {}, controlAbort.signal)[Symbol.asyncIterator]();
  assert.equal((await nextFrame(control)).value.type, 'baseline');
  env.setHostBusy(true);
  const queuedPromise = call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-q-att-1',
    content: [{ type: 'text', text: '排队附件' }, { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }],
  });
  await assertStillPending(queuedPromise, 'queued attachment prompt');
  let queuedInbox;
  for (let i = 0; i < 8; i++) {
    const {value} = await nextFrame(control);
    queuedInbox = value.changes?.find(change => change.key === 'inbox')?.val?.['next-turn']?.[0];
    if (queuedInbox) break;
  }
  assert.equal(queuedInbox?.source.rpcId, 'req-q-att-1');
  assert.equal(queuedInbox?.content.find(part => part.type === 'image')?.attachment.attachmentId, ATT_IMAGE_ID);
  controlAbort.abort();
  assert.equal(env.successfulSends.length, 0, 'host busy: nothing submitted yet');
  env.setHostBusy(false);
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-9', status: 'completed', createdAt: new Date().toISOString(), eventId: 'ev-tc9' });
  const queued = await queuedPromise;
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(env.successfulSends.length, 1, 'drained exactly once after host accepted');
  assert.deepEqual(JSON.parse(JSON.stringify(env.successfulSends[0].images)), [{ id: ATT_IMAGE_ID, name: 'a.png' }]);
  assert.equal(env.successfulSends[0].requestId, 'req-q-att-1');
  await eventsIter.return?.();
});

test('local codex stale running projection does not park a two-image prompt: host send decides', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  // Adapter-side running=true (turn.started) while the host is actually
  // idle: the prompt must go straight to the host send, not into the
  // in-memory queue marked accepted.
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-stale', createdAt: new Date().toISOString(), eventId: 'ev-ts-stale' });
  await tick(50);
  const prompted = await call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-stale-2img',
    content: [
      { type: 'text', text: '两张图' },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'one.png' } },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID_2, name: 'two.png' } },
    ],
  });
  assert.equal(prompted.ok, true, JSON.stringify(prompted));
  assert.equal(env.successfulSends.length, 1, 'sent directly despite stale running projection');
  assert.deepEqual(JSON.parse(JSON.stringify(env.successfulSends[0].images)), [
    { id: ATT_IMAGE_ID, name: 'one.png' },
    { id: ATT_IMAGE_ID_2, name: 'two.png' },
  ]);
  assert.equal(env.successfulSends[0].requestId, 'req-stale-2img');
  const bubble = await nextUserFrame(followIter);
  assert.equal(bubble.data.source.rpcId, 'req-stale-2img', 'bubble linked by stable requestId');
  assert.deepEqual(JSON.parse(JSON.stringify(bubble.data.content.filter(p => p.type === 'image').map(p => p.attachment.attachmentId))), [ATT_IMAGE_ID, ATT_IMAGE_ID_2]);
  await followIter.return?.();
  await eventsIter.return?.();
});

test('local codex busy queue re-drives without a completion event and preserves attachments/requestId', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  env.setHostBusy(true);
  const queuedPromise = call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-busy-retry-1',
    content: [
      { type: 'text', text: '忙时排队' },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID_2, name: 'b.png' } },
    ],
  });
  await assertStillPending(queuedPromise, 'busy prompt');
  assert.equal(env.successfulSends.length, 0);
  // Host frees up; NO turn.completed / hydration event arrives. The
  // bounded retry must re-drive the queued head on its own.
  env.setHostBusy(false);
  const queued = await queuedPromise;
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(env.successfulSends.length, 1, 'exactly one real submission after re-drive');
  assert.deepEqual(JSON.parse(JSON.stringify(env.successfulSends[0].images)), [
    { id: ATT_IMAGE_ID, name: 'a.png' },
    { id: ATT_IMAGE_ID_2, name: 'b.png' },
  ]);
  assert.equal(env.successfulSends[0].requestId, 'req-busy-retry-1');
  assert.ok(env.codexCalls.filter(([m]) => m === 'send').length >= 2, 'host was asked again by the retry');
  await tick(120);
  assert.equal(env.successfulSends.length, 1, 'no duplicate submission after settle');
  await eventsIter.return?.();
});

test('local codex definite failure of queued head settles failed and does not block the next entry', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  env.setHostBusy(true);
  const firstPromise = call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-head-fail-1',
    content: [{ type: 'text', text: '会被拒' }],
  });
  await tick(30);
  const secondPromise = call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-next-ok-1',
    content: [{ type: 'text', text: '下一条' }, { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }],
  });
  await assertStillPending(firstPromise, 'head prompt');
  await assertStillPending(secondPromise, 'next prompt');
  env.setHostBusy(false);
  env.setSendFault((params) => params.requestId === 'req-head-fail-1'
    ? { ok: false, code: 'codex-local/rejected', message: '本机 Codex 拒绝了该消息' }
    : null);
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-x', status: 'completed', createdAt: new Date().toISOString(), eventId: 'ev-tcx' });
  const first = await firstPromise;
  assert.equal(first.ok, false, 'definite failure must settle the held prompt as failed (recoverable draft)');
  assert.equal(first.error.code, 'codex-local/rejected');
  const second = await secondPromise;
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(env.successfulSends.length, 1, 'only the next entry was submitted');
  assert.equal(env.successfulSends[0].requestId, 'req-next-ok-1');
  assert.deepEqual(JSON.parse(JSON.stringify(env.successfulSends[0].images)), [{ id: ATT_IMAGE_ID, name: 'a.png' }]);
  await eventsIter.return?.();
});

test('local codex queued uncertain outcome is never resent; same-requestId retry answered without a new send', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  env.setHostBusy(true);
  const request = {
    address: { sessionId: env.threadId }, requestId: 'req-q-uncertain-1',
    content: [{ type: 'text', text: '不确定不要重发' }, { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } }],
  };
  const queuedPromise = call(env.rpc, 'session/prompt', request);
  await assertStillPending(queuedPromise, 'uncertain-bound prompt');
  env.setHostBusy(false);
  env.setSendFault((params) => params.requestId === 'req-q-uncertain-1'
    ? { ok: false, code: 'codex-local/uncertain', message: '本机 Codex send 结果待确认' }
    : null);
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-u', status: 'completed', createdAt: new Date().toISOString(), eventId: 'ev-tcu' });
  const queued = await queuedPromise;
  assert.equal(queued.ok, false);
  assert.equal(queued.error.code, 'codex-local/uncertain');
  const sendsBefore = env.codexCalls.filter(([m]) => m === 'send').length;
  const retry = await call(env.rpc, 'session/prompt', request);
  assert.equal(retry.ok, false, 'queued uncertain retry returns the original uncertain result');
  assert.equal(retry.error.code, 'codex-local/uncertain');
  await tick(150);
  assert.equal(env.codexCalls.filter(([m]) => m === 'send').length, sendsBefore, 'uncertain queued attempt never resent');
  assert.equal(env.successfulSends.length, 0);
  await eventsIter.return?.();
});

test('local codex concurrent prompts with same pending requestId share one result and one submission', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  env.setHostBusy(true);
  const request = {
    address: { sessionId: env.threadId }, requestId: 'req-dup-pending-1',
    content: [
      { type: 'text', text: '只发一次' },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID, name: 'a.png' } },
      { type: 'image', attachment: { attachmentId: ATT_IMAGE_ID_2, name: 'b.png' } },
    ],
  };
  const p1 = call(env.rpc, 'session/prompt', request);
  const p2 = call(env.rpc, 'session/prompt', request);
  const p3 = call(env.rpc, 'session/prompt', request);
  await assertStillPending(p1, 'first duplicate prompt');
  await assertStillPending(p2, 'second duplicate prompt');
  await assertStillPending(p3, 'third duplicate prompt');
  assert.equal(env.successfulSends.length, 0);
  env.setHostBusy(false);
  const results = await Promise.all([p1, p2, p3]);
  assert.ok(results.every((r) => r.ok === true), JSON.stringify(results));
  assert.equal(env.successfulSends.length, 1, 'one shared submission for all duplicates');
  assert.equal(env.successfulSends[0].requestId, 'req-dup-pending-1');
  assert.deepEqual(JSON.parse(JSON.stringify(env.successfulSends[0].images)), [
    { id: ATT_IMAGE_ID, name: 'a.png' },
    { id: ATT_IMAGE_ID_2, name: 'b.png' },
  ]);
  const again = await call(env.rpc, 'session/prompt', request);
  assert.equal(again.ok, true, 'sequential retry after settle returns the accepted result');
  assert.equal(env.successfulSends.length, 1, 'settled retry did not resend');
  await eventsIter.return?.();
});

test('local codex queued prompt is never sent cross-harness after a scope switch; it resumes in its own scope', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  env.setHostBusy(true);
  const queuedPromise = call(env.rpc, 'session/prompt', {
    address: { sessionId: env.threadId }, requestId: 'req-scope-1',
    content: [{ type: 'text', text: '等我回来' }],
  });
  await assertStillPending(queuedPromise, 'scope-bound prompt');
  const codexSendsAtSwitch = env.codexCalls.filter(([m]) => m === 'send').length;
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'pi' } }));
  await waitFor(() => env.agentCalls.some(([, m]) => m === 'enter'), 'pi sidecar enter');
  await tick(60);
  env.setHostBusy(false);
  await tick(1300); // bounded retry fires while the pi scope owns the shell
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'no cross-harness send through the AgentHost sidecar');
  assert.equal(env.successfulSends.length, 0, 'codex entry not submitted while away');
  assert.equal(env.codexCalls.filter(([m]) => m === 'send').length, codexSendsAtSwitch, 'no codex send while codex scope is inactive');
  await assertStillPending(queuedPromise, 'prompt while pi scope is active');
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'codex' } }));
  const queued = await queuedPromise;
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(env.successfulSends.length, 1, 'submitted once back in the codex scope');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'still no AgentHost send');
  await eventsIter.return?.();
});

// An old pinned session outside the recent window (and outside every
// collapsed project page) must still appear in the pinned section: the
// adapter matches the authoritative pinned IDs and merges only those
// rows, never the whole archive and never another harness's rows.
test('local codex pinned rows beyond the recent window merge by pinned id without archive or cross-harness rows', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const base = { harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const oldPin = { ...base, id: 'codex-old-pin', title: '旧置顶', pinnedIndex: 1 };
  const recentPin = { ...base, id: 'codex-recent-pin', title: '近期置顶', pinnedIndex: 2 };
  const recentPlain = { ...base, id: 'codex-recent-plain', title: '近期普通' };
  const oldPlain = { ...base, id: 'codex-old-plain', title: '旧普通' };
  const crossRow = { ...base, id: 'pi-other-1', title: '别的助手', harness: 'pi' };
  const env = makeSandbox({
    pinnedFixture: {
      pinIds: [oldPin.id, recentPin.id],
      pinRows: [oldPin, recentPin, crossRow],
      recentRows: [recentPin, recentPlain],
      scanRows: [recentPin, recentPlain, oldPin, oldPlain],
    },
  });
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  await waitFor(() => env.codexCalls.some(([m]) => m === 'list'), 'codex list');
  await waitFor(() => env.apiCalls.some(p => p.includes('/api/sidebar/pins')), 'pinned ids read');
  const wsIter = env.rpc.open('/api', 'workspace/follow', {}, new AbortController().signal)[Symbol.asyncIterator]();
  const baseline = await nextFrame(wsIter);
  assert.equal(baseline.value.type, 'baseline');
  assert.deepEqual([...baseline.value.value.pinnedSessionIds], [oldPin.id, recentPin.id]);
  const listed = await call(env.rpc, 'session/list', {});
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const ids = listed.value.items.map(item => item.sessionId);
  assert.ok(ids.includes(oldPin.id), 'old pinned session is listed');
  assert.ok(!ids.includes(oldPlain.id), 'old unpinned session stays out of the list');
  assert.ok(!ids.includes(crossRow.id), 'cross-harness page-mate never merges');
  await wsIter.return?.();
  await eventsIter.return?.();
});

test('local codex pinned rows fall back to the sidecar scan when the gateway pins read fails', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const base = { harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const oldPin = { ...base, id: 'codex-old-pin', title: '旧置顶', pinnedIndex: 1 };
  const recentPlain = { ...base, id: 'codex-recent-plain', title: '近期普通' };
  const oldPlain = { ...base, id: 'codex-old-plain', title: '旧普通' };
  const env = makeSandbox({
    pinnedFixture: {
      pinsFails: true,
      pinIds: [],
      pinRows: [],
      recentRows: [recentPlain],
      scanRows: [recentPlain, oldPin, oldPlain],
    },
  });
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  await waitFor(() => env.codexCalls.some(([m]) => m === 'list'), 'codex list');
  await waitFor(() => env.codexCalls.some(([m, p]) => m === 'list' && Number(p?.limit) >= 500), 'sidecar pinned scan');
  const wsIter = env.rpc.open('/api', 'workspace/follow', {}, new AbortController().signal)[Symbol.asyncIterator]();
  const baseline = await nextFrame(wsIter);
  assert.equal(baseline.value.type, 'baseline');
  assert.deepEqual([...baseline.value.value.pinnedSessionIds], [oldPin.id]);
  const listed = await call(env.rpc, 'session/list', {});
  const ids = listed.value.items.map(item => item.sessionId);
  assert.ok(ids.includes(oldPin.id), 'scanned pinned session is listed');
  assert.ok(!ids.includes(oldPlain.id), 'scanned unpinned sessions stay out of the list');
  await wsIter.return?.();
  await eventsIter.return?.();
});


test('a Codex session discovered after the sidebar baseline enters its workspace', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const row = { id: 'codex-thread-1', title: 'Initial', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const pin = { ...row, id: 'late-pin', title: 'Late pin', pinnedIndex: 0 };
  const fixture = { pinIds: [], pinRows: [], recentRows: [row], scanRows: [] };
  const env = makeSandbox({ pinnedFixture: fixture });
  const eventsIter = await bootCodex(env);
  const sidebarAbort = new AbortController();
  const sidebar = env.rpc.open('/api', 'workspace/follow', {}, sidebarAbort.signal)[Symbol.asyncIterator]();
  const baseline = (await nextFrame(sidebar)).value;
  assert.equal(baseline.type, 'baseline');
  assert.ok(baseline.value.items.some(item => item.sessionIds.includes(row.id)));
  assert.ok(!baseline.value.items.some(item => item.sessionIds.includes(pin.id)));
  fixture.recentRows = [row, pin];
  env.emitLocal({ type: 'turn.started', threadId: row.id, turnId: 'delta-refresh' });
  try {
    let updated;
    for (let i = 0; i < 6; i++) {
      const next = (await nextFrame(sidebar)).value;
      if (next.type === 'replace') { updated = next.value; break; }
    }
    assert.ok(updated?.items.some(item => item.sessionIds.includes(row.id) && item.sessionIds.includes(pin.id)));
    assert.ok(updated?.pinnedSessionIds.includes(pin.id));
  } finally {
    sidebarAbort.abort();
    void eventsIter.return?.();
    void sidebar.return?.();
  }
});

// --- Same-item text delta coalescing at the localCodex entry (16ms) ---
// Collect follow frames until `doneWhen` matches (reusing one pending
// next() so no frame is lost to racing), or the deadline passes.
async function collectUntil(iterator, doneWhen, timeoutMs = 6000) {
  const frames = [];
  const deadline = Date.now() + timeoutMs;
  let pending = iterator.next();
  while (Date.now() < deadline) {
    const res = await Promise.race([pending, tick(50).then(() => null)]);
    if (res === null) continue;
    if (res.done) break;
    frames.push(res.value);
    if (doneWhen(frames)) break;
    pending = iterator.next();
  }
  return frames;
}
const streamTextsOf = (frames) => frames
  .filter((f) => f.type === 'assistant-stream' && f.frame?.chunk?.type === 'text-delta')
  .map((f) => f.frame.chunk.text);
const assistantTextsOf = (frames) => frames
  .filter((f) => f.type === 'event' && f.event?.type === 'assistant/message')
  .map((f) => ((f.event.data?.message?.content || f.event.message?.content || f.event.data?.content || []).filter((p) => p.type === 'text').map((p) => p.text).join('')));
const hasTurnEnd = (frames) => frames.some((f) => f.type === 'event' && f.event?.type === 'turn/end');

test('local codex same-item delta burst coalesces into one stream chunk with order intact', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const follow = await openFollow(env);
  const now = new Date().toISOString();
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-burst', createdAt: now, eventId: 'ev-b-ts' });
  const expected = Array.from({ length: 50 }, (_, i) => `w${i} `).join('');
  for (let i = 0; i < 50; i++) {
    env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-burst', text: `w${i} `, createdAt: now, eventId: `ev-b-${i}` });
  }
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-burst', status: 'completed', createdAt: now, eventId: 'ev-b-tc' });
  const frames = await collectUntil(follow, hasTurnEnd);
  const streamTexts = streamTextsOf(frames);
  assert.ok(streamTexts.length <= 2, `burst must coalesce to ~1 stream chunk, got ${streamTexts.length}`);
  assert.equal(streamTexts.join(''), expected, 'streamed text must be complete and in order');
  const assistantTexts = assistantTextsOf(frames);
  assert.equal(assistantTexts.at(-1), expected, 'committed assistant text must equal the full burst');
  await follow.return?.();
  await eventsIter.return?.();
});

test('local codex buffered deltas flush before a tool boundary in arrival order', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const follow = await openFollow(env);
  const now = new Date().toISOString();
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-boundary', createdAt: now, eventId: 'ev-tb-ts' });
  for (const text of ['A1', 'A2', 'A3']) {
    env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-boundary', text, createdAt: now, eventId: `ev-tb-${text}` });
  }
  env.emitLocal({ type: 'tool.started', threadId: env.threadId, itemId: 'call-boundary', toolName: 'exec_command', title: 'shell', command: 'echo hi', createdAt: now, eventId: 'ev-tb-s' });
  env.emitLocal({ type: 'tool.completed', threadId: env.threadId, itemId: 'call-boundary', toolName: 'exec_command', status: 'ok', detail: 'hi', createdAt: now, eventId: 'ev-tb-c' });
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-boundary', status: 'completed', createdAt: now, eventId: 'ev-tb-tc' });
  const frames = await collectUntil(follow, hasTurnEnd);
  assert.deepEqual(streamTextsOf(frames), ['A1A2A3']);
  const chunkAt = frames.findIndex((f) => f.type === 'assistant-stream' && f.frame?.chunk?.type === 'text-delta');
  const toolAt = frames.findIndex((f) => f.type === 'event' && f.event?.type === 'tool/call');
  assert.ok(chunkAt >= 0 && toolAt > chunkAt, `text chunk must precede tool/call (chunk=${chunkAt} tool=${toolAt})`);
  await follow.return?.();
  await eventsIter.return?.();
});

test('local codex snapshot delta flushes buffer first and never duplicates text', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const follow = await openFollow(env);
  const now = new Date().toISOString();
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-snap', createdAt: now, eventId: 'ev-sn-ts' });
  env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-snap', text: 'abc', createdAt: now, eventId: 'ev-sn-1' });
  env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-snap', text: 'abcdef', textComplete: true, createdAt: now, eventId: 'ev-sn-2' });
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-snap', status: 'completed', createdAt: now, eventId: 'ev-sn-tc' });
  const frames = await collectUntil(follow, hasTurnEnd);
  assert.equal(streamTextsOf(frames).join(''), 'abcdef', 'buffered prefix + snapshot suffix must join without duplication');
  assert.equal(assistantTextsOf(frames).at(-1), 'abcdef');
  await follow.return?.();
  await eventsIter.return?.();
});

test('local codex interleaved items keep arrival order and never merge across items', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const follow = await openFollow(env);
  const now = new Date().toISOString();
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-interleave', createdAt: now, eventId: 'ev-il-ts' });
  env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-a', text: 'A1', createdAt: now, eventId: 'ev-il-a1' });
  env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-b', text: 'B1', createdAt: now, eventId: 'ev-il-b1' });
  env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-a', text: 'A2', createdAt: now, eventId: 'ev-il-a2' });
  env.emitLocal({ type: 'turn.completed', threadId: env.threadId, turnId: 'turn-interleave', status: 'completed', createdAt: now, eventId: 'ev-il-tc' });
  const frames = await collectUntil(follow, hasTurnEnd);
  assert.deepEqual(streamTextsOf(frames), ['A1', 'B1', 'A2']);
  await follow.return?.();
  await eventsIter.return?.();
});

test('local codex buffered deltas flush on harness switch instead of being lost or sent cross-harness', async () => {
  const env = makeSandbox();
  const eventsIter = await bootCodex(env);
  const follow = await openFollow(env);
  const now = new Date().toISOString();
  env.emitLocal({ type: 'turn.started', threadId: env.threadId, turnId: 'turn-switch', createdAt: now, eventId: 'ev-sw-ts' });
  env.emitLocal({ type: 'message.delta', threadId: env.threadId, itemId: 'msg-switch', text: 'keep-me', createdAt: now, eventId: 'ev-sw-1' });
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'pi' } }));
  const frames = await collectUntil(follow, (fs) => streamTextsOf(fs).join('').includes('keep-me'), 3000);
  assert.equal(streamTextsOf(frames).join(''), 'keep-me', 'buffered text must flush on scope exit, not vanish');
  assert.equal(env.agentCalls.filter(([, m]) => m === 'send').length, 0, 'no cross-harness send');
  await follow.return?.();
  await eventsIter.return?.();
});


test('DSH workspace text preview reads authorized JSON in pages and rejects invalid paths', async () => {
  const env = makeSandbox();
  const events = await bootCodex(env);
  const args = { workspaceFileScopeId: env.threadId, path: 'report.json' };
  const preview = (endpoint, fields, signal) => env.rpc.call('/api', 'workspaceFiles/' + endpoint, { args: fields }, signal);
  try {
    const first = await preview('read', { ...args, range: { offset: 1, limit: 2 } });
    assert.equal(first.ok, true, first.error?.message);
    assert.equal(first.value.absolutePath, 'F:\\fixture\\report.json');
    assert.equal(first.value.text, '{\n  "pass": 1447');
    assert.equal(first.value.lines, 2);
    assert.equal(first.value.eof, false);
    const next = await preview('read', { ...args, path: '/F:/fixture/report.json', range: { offset: 3 } });
    assert.equal(next.value.text, '}');
    assert.equal(next.value.eof, true);
    const stat = await preview('stat', args);
    assert.equal(stat.value.version, first.value.version);
    assert.equal(stat.value.version, next.value.version);
    assert.equal(stat.value.bytes, 19);
    assert.equal((await preview('read', { ...args, path: '../report.json' })).error.code, 'gateway/bad-request');
    assert.equal((await preview('read', { ...args, path: 'F:/unapproved/report.json' })).error.code, 'workspace-file/unavailable');
    assert.equal((await preview('read', { ...args, workspaceFileScopeId: 'claude-unknown' })).error.code, 'session/out-of-scope');
    assert.equal((await preview('read', { ...args, range: { offset: 0 } })).error.code, 'gateway/bad-request');
  } finally {
    await events.return();
  }
});

test('starting cross-harness child leads the header catalog as live, then flips to running', async () => {
  const childId = 'pi-child-1';
  const taskId = 'd45b4956-c1c6-464c-b7d3-f8316c6b8347';
  const parentId = 'codex-thread-1';
  const childTs = '2026-01-01T01:00:00.000Z';
  let taskState = 'starting';
  const finishedRows = [5, 4, 3, 2, 1].map((i) => ({
    id: `codex-child-old-${i}`, title: `旧子代理 ${i}`, harness: 'codex', projectPath: 'F:\\fixture',
    status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    subagent: { parentThreadId: parentId },
  }));
  const childRow = () => ({
    id: childId, title: 'Pi 子代理', harness: 'pi', projectPath: 'F:\\fixture',
    status: 'idle', createdAt: childTs, updatedAt: childTs,
    subagent: { parentThreadId: parentId, nickname: 'Pi 子代理' },
  });
  const env = makeSandbox({
    subagentFixture: {
      childId,
      // The gateway running scope omits the still-idle starting child;
      // it is reachable only through the include read once the task poll
      // binds the child id.
      runningRows: () => [],
      childRow,
      history: { threads: finishedRows, total: 196, hasMore: true, nextCursor: 'cursor-1' },
      task: () => ({ id: taskId, parentId, childId, model: 'pi::model-1', state: taskState }),
    },
  });
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  const controlAbort = new AbortController();
  const control = env.rpc.open('/api', 'session/control', {}, controlAbort.signal)[Symbol.asyncIterator]();
  const eventFrames = [];
  const controlFrames = [];
  const collect = async (iter, sink) => { for (;;) { const frame = await iter.next(); if (frame.done) return; sink.push(frame.value); } };
  void collect(eventsIter, eventFrames).catch(() => {});
  void collect(control, controlFrames).catch(() => {});
  const catalogOf = () => {
    for (let i = controlFrames.length - 1; i >= 0; i--) {
      const val = controlFrames[i]?.changes?.find((c) => c.key === 'subagentCatalog')?.val;
      if (Array.isArray(val)) return val;
    }
    return undefined;
  };
  const childOf = () => catalogOf()?.find((e) => e.id === childId);
  const childSummary = () => {
    for (let i = eventFrames.length - 1; i >= 0; i--) {
      const f = eventFrames[i];
      if (f?.event === 'api-session/added' && f.args?.[0]?.sessionId === childId) return f.args[0];
    }
    return undefined;
  };
  const at = (s) => `2026-01-01T02:00:0${s}.000Z`;
  const waitCatalog = async (pred, label) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (pred()) return;
      await tick(10);
    }
    throw new Error(`${label}; apiCalls=${JSON.stringify(env.apiCalls.filter((p) => p.includes('subagents') || p.includes('tasks/')))} catalog=${JSON.stringify(catalogOf())} summary=${JSON.stringify(childSummary())}`);
  };
  try {
    env.emitLocal({ type: 'turn.started', threadId: parentId, turnId: 'turn-sub-1', createdAt: at(0), eventId: 'ev-sub-ts' });
    env.emitLocal({ type: 'tool.started', threadId: parentId, itemId: 'call-sub-start', toolName: 'cross_harness_start', input: { model: 'pi::model-1', text: '做 Huddle' }, createdAt: at(1), eventId: 'ev-sub-toolstart' });
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-sub-start', status: 'ok', detail: JSON.stringify({ taskId, state: 'starting' }), createdAt: at(2), eventId: 'ev-sub-toolok' });
    await waitCatalog(() => childOf()?.activity === 'starting', 'starting child in the header catalog');
    const startingCatalog = catalogOf();
    assert.equal(startingCatalog[0].id, childId, 'starting child leads the catalog, ahead of finished history');
    assert.equal(startingCatalog.slice(1).map((e) => e.id).join(','), finishedRows.map((r) => r.id).join(','), 'finished history keeps its paged window after the live child');
    assert.equal(childSummary()?.running, true, 'starting child summary counts as live, not as finished history');
    assert.equal(env.sandbox.window.__cmcSubagentPages?.[parentId]?.total, 196, 'history total stays a finished-only fallback');
    taskState = 'running';
    env.emitLocal({ type: 'tool.started', threadId: parentId, itemId: 'call-sub-status', toolName: 'cross_harness_status', input: { taskId }, createdAt: at(3), eventId: 'ev-sub-statusstart' });
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-sub-status', status: 'ok', detail: JSON.stringify({ taskId, childId, state: 'running' }), createdAt: at(4), eventId: 'ev-sub-statusok' });
    await waitCatalog(() => childOf()?.activity === 'running', 'child flips to running in the header catalog');
    assert.equal(catalogOf()[0].id, childId);
    assert.equal(childSummary()?.running, true);
    const childAbort = new AbortController();
    try {
      const childFollow = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: childId } } } }, childAbort.signal)[Symbol.asyncIterator]();
      const { value } = await nextFrame(childFollow);
      assert.equal(value.type, 'snapshot');
      assert.ok(JSON.stringify(value.records).includes('Gateway child history'));
      assert.ok(env.apiCalls.some(url => url.startsWith(`/api/threads/${childId}/events?`)));
      assert.ok(!env.codexCalls.some(([method, params]) => ['history', 'subscribe'].includes(method) && params.threadId === childId));
      await childFollow.return();
    } finally { childAbort.abort(); }
  } finally {
    // Terminal receipt unregisters the task poll so its timers cannot keep
    // the test process alive after the assertions (or a failure).
    try {
      env.emitLocal({ type: 'tool.started', threadId: parentId, itemId: 'call-sub-done', toolName: 'cross_harness_status', input: { taskId }, createdAt: at(5), eventId: 'ev-sub-donestart' });
      env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-sub-done', status: 'ok', detail: JSON.stringify({ taskId, childId, state: 'completed' }), createdAt: at(6), eventId: 'ev-sub-doneok' });
    } catch { /* cleanup only */ }
    await tick(80);
    controlAbort.abort();
    // Do not await iterator return: a FrameQueue generator suspended in
    // its waiter promise cannot settle return() until another frame
    // arrives, which would hang the suite after the assertions.
    void followIter.return?.().catch(() => {});
    void eventsIter.return?.().catch(() => {});
  }
});

test('subagent catalog meta: linked row projects harness/model/effort (prefix-stripped); finished rows without meta show harness only', async () => {
  const parentId = 'codex-thread-1';
  const childId = 'pi-meta-child';
  const taskId = 'meta-task-linked';
  const ts = '2026-01-01T01:00:00.000Z';
  let taskState = 'running';
  const childRow = () => ({
    id: childId, title: 'Meta Pi 子代理', harness: 'pi', projectPath: 'F:\\fixture',
    status: 'running', createdAt: ts, updatedAt: ts,
    subagent: { parentThreadId: parentId, nickname: 'Meta Pi', model: 'pi::provider/model-1', effort: 'high' },
  });
  const finishedRows = [
    { id: 'codex-old-meta', title: '旧子代理甲', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z', subagent: { parentThreadId: parentId, model: 'codex::gpt-5-sol', effort: 'medium' } },
    { id: 'codex-old-plain', title: '旧子代理乙', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:02.000Z', subagent: { parentThreadId: parentId } },
  ];
  const env = makeSandbox({
    subagentFixture: {
      childId,
      runningRows: () => [childRow()],
      childRow,
      history: { threads: finishedRows, total: 2, hasMore: false },
      task: () => ({ id: taskId, parentId, childId, model: 'pi::provider/model-1', state: taskState }),
    },
  });
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  const controlAbort = new AbortController();
  const control = env.rpc.open('/api', 'session/control', {}, controlAbort.signal)[Symbol.asyncIterator]();
  const controlFrames = [];
  void (async () => { for (;;) { const f = await control.next(); if (f.done) return; controlFrames.push(f.value); } })().catch(() => {});
  const catalogOf = () => {
    for (let i = controlFrames.length - 1; i >= 0; i--) {
      const val = controlFrames[i]?.changes?.find((c) => c.key === 'subagentCatalog')?.val;
      if (Array.isArray(val)) return val;
    }
    return undefined;
  };
  const entryOf = (id) => catalogOf()?.find((e) => e.id === id);
  const waitEntry = async (pred, label) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) { if (pred()) return; await tick(10); }
    throw new Error(`${label}; catalog=${JSON.stringify(catalogOf())}`);
  };
  const at = (s) => `2026-01-01T02:00:0${s}.000Z`;
  try {
    env.emitLocal({ type: 'tool.started', threadId: parentId, itemId: 'call-meta-start', toolName: 'cross_harness_start', input: { model: 'pi::provider/model-1', text: '查资料' }, createdAt: at(0), eventId: 'ev-meta-start' });
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-meta-start', status: 'ok', detail: JSON.stringify({ taskId, childId, state: 'running' }), createdAt: at(1), eventId: 'ev-meta-ok' });
    await waitEntry(() => entryOf(childId)?.activity === 'running', 'linked child in catalog');
    const child = entryOf(childId);
    assert.equal(child.harness, 'Pi');
    assert.equal(child.model, 'model-1', 'provider/harness prefixes stripped from the model name');
    assert.equal(child.effort, 'high');
    await waitEntry(() => entryOf('codex-old-meta') && entryOf('codex-old-plain'), 'finished rows in catalog');
    const oldMeta = entryOf('codex-old-meta');
    assert.equal(oldMeta.harness, 'Codex');
    assert.equal(oldMeta.model, '5 Sol');
    assert.equal(oldMeta.effort, 'medium');
    const oldPlain = entryOf('codex-old-plain');
    assert.equal(oldPlain.harness, 'Codex');
    assert.equal(oldPlain.model, undefined, 'no reported model: field absent, parent model never substituted');
    assert.equal(oldPlain.effort, undefined);
  } finally {
    taskState = 'completed';
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-meta-done', status: 'ok', detail: JSON.stringify({ taskId, childId, state: 'completed' }), createdAt: at(2), eventId: 'ev-meta-done' });
    await tick(80);
    controlAbort.abort();
    void followIter.return?.().catch(() => {});
    void eventsIter.return?.().catch(() => {});
  }
});

test('subagent catalog meta: native collab spawn detail teaches scheduling model/effort; unlearned rows never borrow the parent model', async () => {
  const parentId = 'codex-thread-1';
  const childId = 'native-meta-child';
  const taskId = 'meta-task-native';
  const ts = '2026-01-01T01:00:00.000Z';
  let taskState = 'running';
  const childRow = () => ({
    id: childId, title: 'Native 子代理', harness: 'codex', projectPath: 'F:\\fixture',
    status: 'running', createdAt: ts, updatedAt: ts,
    subagent: { parentThreadId: parentId, nickname: 'Native Meta' },
  });
  const finishedRows = [
    { id: 'codex-old-plain2', title: '旧子代理丙', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:03.000Z', subagent: { parentThreadId: parentId } },
  ];
  const env = makeSandbox({
    subagentFixture: {
      childId,
      runningRows: () => [childRow()],
      childRow,
      history: { threads: finishedRows, total: 1, hasMore: false },
      task: () => ({ id: taskId, parentId, childId, model: 'gpt-5-codex', state: taskState }),
    },
  });
  const eventsIter = await bootCodex(env);
  const followIter = await openFollow(env);
  const controlAbort = new AbortController();
  const control = env.rpc.open('/api', 'session/control', {}, controlAbort.signal)[Symbol.asyncIterator]();
  const controlFrames = [];
  void (async () => { for (;;) { const f = await control.next(); if (f.done) return; controlFrames.push(f.value); } })().catch(() => {});
  const catalogOf = () => {
    for (let i = controlFrames.length - 1; i >= 0; i--) {
      const val = controlFrames[i]?.changes?.find((c) => c.key === 'subagentCatalog')?.val;
      if (Array.isArray(val)) return val;
    }
    return undefined;
  };
  const entryOf = (id) => catalogOf()?.find((e) => e.id === id);
  const waitEntry = async (pred, label) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) { if (pred()) return; await tick(10); }
    throw new Error(`${label}; catalog=${JSON.stringify(catalogOf())}`);
  };
  const at = (s) => `2026-01-01T02:00:0${s}.000Z`;
  try {
    env.emitLocal({ type: 'tool.started', threadId: parentId, itemId: 'call-native-spawn', toolName: 'spawn_agent', detail: JSON.stringify({ action: 'spawn_agent', model: 'gpt-5-codex', reasoningEffort: 'low', receiverThreadIds: [childId] }), createdAt: at(0), eventId: 'ev-native-spawn-start' });
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-native-spawn', toolName: 'spawn_agent', status: 'ok', detail: JSON.stringify({ action: 'spawn_agent', agentsStates: [{ threadId: childId, status: 'running' }], model: 'gpt-5-codex', reasoningEffort: 'low' }), createdAt: at(1), eventId: 'ev-native-spawn-ok' });
    // Binding/fetch trigger reused from the receipt path (synthetic).
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-native-status', status: 'ok', detail: JSON.stringify({ taskId, childId, state: 'running' }), createdAt: at(2), eventId: 'ev-native-status' });
    await waitEntry(() => entryOf(childId)?.activity === 'running', 'native child in catalog');
    const child = entryOf(childId);
    assert.equal(child.harness, 'Codex');
    assert.equal(child.model, '5 Codex', 'spawn-specified model learned from the collab detail');
    assert.equal(child.effort, 'low');
    await waitEntry(() => entryOf('codex-old-plain2'), 'finished plain row in catalog');
    const plain = entryOf('codex-old-plain2');
    assert.equal(plain.harness, 'Codex');
    assert.equal(plain.model, undefined, 'unlearned row keeps model absent instead of borrowing the parent/spawn values');
    assert.equal(plain.effort, undefined);
  } finally {
    taskState = 'completed';
    env.emitLocal({ type: 'tool.completed', threadId: parentId, itemId: 'call-native-done', status: 'ok', detail: JSON.stringify({ taskId, childId, state: 'completed' }), createdAt: at(3), eventId: 'ev-native-done' });
    await tick(80);
    controlAbort.abort();
    void followIter.return?.().catch(() => {});
    void eventsIter.return?.().catch(() => {});
  }
});

test('remote MCP explicit open: strict gemini-remote parent grants same-harness only; real/orphan parents keep the old rule', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const virtualChildId = 'pi-remote-child-1';
  const realChildId = 'pi-real-child-1';
  const orphanChildId = 'pi-orphan-child-1';
  const virtualParentId = 'gemini-remote:' + 'a'.repeat(64);
  const mkRow = (id, title, parentThreadId) => ({
    id, title, harness: 'pi', projectPath: 'F:\\fixture', status: 'completed',
    createdAt: now, updatedAt: now, subagent: { parentThreadId },
  });
  const env = makeSandbox({
    remoteFixture: {
      virtualParentId,
      children: [
        { id: virtualChildId, row: () => mkRow(virtualChildId, '远程 Pi 任务', virtualParentId) },
        { id: realChildId, row: () => mkRow(realChildId, '真实父级 Pi 子代理', 'codex-thread-1') },
        { id: orphanChildId, row: () => mkRow(orphanChildId, '未知父级 Pi 子代理', 'unknown-parent-1') },
      ],
    },
  });
  const eventsIter = await bootCodex(env);
  const pageOf = (sessionId) => call(env.rpc, 'session/page', { address: { sessionId } });
  const remoteOpen = (sessionId, harness) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 4000);
    const handler = (event) => {
      if (event?.detail?.sessionId !== sessionId) return;
      clearTimeout(timer);
      env.sandbox.removeEventListener('cmc:remote-mcp-open-ack', handler);
      resolve(event.detail);
    };
    env.sandbox.addEventListener('cmc:remote-mcp-open-ack', handler);
    env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:remote-mcp-open', { detail: { sessionId, harness, requestId: 'test-' + sessionId } }));
  });
  try {
    // 无授权：虚拟父级的子会话在 Codex 作用域不可见（旧规则 fail-closed）。
    const denied = await pageOf(virtualChildId);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'session/out-of-scope');
    // 真实父级（codex-thread-1 就在行缓存里）：登记授权被适配器拒绝，旧规则不变。
    const realAck = await remoteOpen(realChildId, 'pi');
    assert.equal(realAck?.ok, false);
    assert.equal(realAck?.error, 'parent-resolved');
    // 普通未知父级（孤儿行）：严格父标识不匹配 → 无授权，且不为该父打 include。
    const orphanCallsBefore = env.apiCalls.length;
    const orphanAck = await remoteOpen(orphanChildId, 'pi');
    assert.equal(orphanAck?.ok, false);
    assert.equal(orphanAck?.error, 'parent-not-remote');
    assert.ok(!env.apiCalls.slice(orphanCallsBefore).some((url) => url.includes('include=unknown-parent-1')), '非远程父级不额外解析父行');
    // 严格虚拟父级：授权成立（先校验已解析子行 parent，不为虚拟父打 include），
    // 但授权本身不跨助手——留在 Codex 作用域仍不可见。
    const callsBeforeVirtualGrant = env.apiCalls.length;
    const ack = await remoteOpen(virtualChildId, 'pi');
    assert.equal(ack?.ok, true, JSON.stringify(ack));
    assert.ok(!env.apiCalls.slice(callsBeforeVirtualGrant).some((url) => url.includes('include=gemini-remote')), '虚拟父标识不是真实线程，不打 include');
    assert.ok(env.apiCalls.slice(callsBeforeVirtualGrant).some((url) => url.includes('include=' + virtualChildId)), '只解析被选中的子行');
    const stillDenied = await pageOf(virtualChildId);
    assert.equal(stillDenied.ok, false, '授权不能把 Pi 会话放进 Codex 作用域');
    assert.equal(stillDenied.error.code, 'session/out-of-scope');
    // 切到 Pi 后：虚拟父级子会话可读真实历史并进入 Pi 列表；真实父级子会话仍不可见。
    env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'pi' } }));
    await waitFor(() => {
      try { return JSON.parse(env.sandbox.localStorage.getItem('cmc.dsh.harness.catalog') || 'null')?.current === 'pi'; }
      catch { return false; }
    }, 'pi harness publish');
    await tick(80);
    const realInPi = await pageOf(realChildId);
    assert.equal(realInPi.ok, false, '真实父级的跨助手子会话在 Pi 作用域仍走旧规则');
    const orphanInPi = await pageOf(orphanChildId);
    assert.equal(orphanInPi.ok, false, '普通未知父级子会话在 Pi 作用域仍不可见（无授权）');
    assert.equal(orphanInPi.error.code, 'session/out-of-scope');
    const opened = await pageOf(virtualChildId);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.ok(JSON.stringify(opened.value.records).includes('Remote history ' + virtualChildId), '加载的是网关里该子会话的真实历史');
    assert.ok(env.apiCalls.some((url) => url.startsWith(`/api/threads/${virtualChildId}/events?`)));
    const listed = await call(env.rpc, 'session/list', {});
    assert.equal(listed.ok, true);
    assert.ok(listed.value.items.some((item) => item.sessionId === virtualChildId), '显式打开后进入 Pi 列表');
    assert.ok(!listed.value.items.some((item) => item.sessionId === realChildId), '真实父级子会话不混入 Pi 列表');
    assert.ok(!listed.value.items.some((item) => item.sessionId === orphanChildId), '未知父级子会话不混入 Pi 列表');
  } finally {
    void eventsIter.return?.().catch(() => {});
  }
});

test('local codex pinned fill falls back to the sidecar scan when the pins reply has no pinned array', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const base = { harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const oldPin = { ...base, id: 'codex-old-pin', title: '旧置顶', pinnedIndex: 1 };
  const recentPlain = { ...base, id: 'codex-recent-plain', title: '近期普通' };
  const oldPlain = { ...base, id: 'codex-old-plain', title: '旧普通' };
  const env = makeSandbox({
    pinnedFixture: {
      pinsBadShape: true,
      pinIds: [],
      pinRows: [],
      recentRows: [recentPlain],
      scanRows: [recentPlain, oldPin, oldPlain],
    },
  });
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  await waitFor(() => env.codexCalls.some(([m, p]) => m === 'list' && Number(p?.limit) >= 500), 'sidecar pinned scan after bad pins shape');
  const wsIter = env.rpc.open('/api', 'workspace/follow', {}, new AbortController().signal)[Symbol.asyncIterator]();
  const baseline = await nextFrame(wsIter);
  assert.equal(baseline.value.type, 'baseline');
  assert.deepEqual([...baseline.value.value.pinnedSessionIds], [oldPin.id]);
  const listed = await call(env.rpc, 'session/list', {});
  const ids = listed.value.items.map(item => item.sessionId);
  assert.ok(ids.includes(oldPin.id), 'scanned pinned session is listed');
  assert.ok(!ids.includes(oldPlain.id), 'scanned unpinned sessions stay out of the list');
  await wsIter.return?.();
  await eventsIter.return?.();
});

test('desktop chat bridge allowlist admits the pinned-id read (exact GET shape only)', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const match = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(match, 'chat api allowlist found');
  const allowlist = new Function('return [' + match[1] + ']')();
  const allowed = (p) => allowlist.some((pattern) => pattern.test(p));
  assert.equal(allowed('/api/sidebar/pins'), true, 'pinned id read reaches the gateway');
  assert.equal(allowed('/api/sidebar/pins/extra'), false, 'no subpath rides the pinned read');
  assert.equal(allowed('/api/sidebar/pins?x=1'), false, 'no query rides the pinned read');
});

// Cold start: the gateway partial directory still has backends loading
// (pending harness ids, models not ready), so the first publish can only
// name Codex. The adapter must not stamp that partial catalog, and its
// bounded retry must republish the full harness list (including a
// backend with availability but no models yet) with no switch or reload.
test('harness catalog pending at cold start republishes completed backends without a switch', async () => {
  const piModel = { model: 'pi::fixture-1', harness: 'pi', available: false };
  const piReady = { model: 'pi::fixture-1', harness: 'pi', available: true };
  const env = makeSandbox({
    modelsResponses: [
      {
        models: [piModel],
        backends: [
          { agent: 'pi', name: 'Pi', installed: true, available: false },
          { agent: 'zcode', name: 'ZCode', installed: true, available: false },
        ],
        pending: ['pi', 'zcode'],
        source: 'local-agents',
      },
      {
        models: [piModel],
        backends: [
          { agent: 'pi', name: 'Pi', installed: true, available: false },
          { agent: 'zcode', name: 'ZCode', installed: true, available: false },
        ],
        pending: ['pi', 'zcode'],
        source: 'local-agents',
      },
      {
        models: [piReady],
        backends: [
          { agent: 'pi', name: 'Pi', installed: true, available: true },
          { agent: 'zcode', name: 'ZCode', installed: true, available: true },
        ],
        pending: [],
        source: 'local-agents',
      },
    ],
  });
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  const catalogReply = await call(env.rpc, 'session/modelCatalog', {});
  assert.equal(catalogReply.ok, true, JSON.stringify(catalogReply));
  await waitFor(() => env.apiCalls.some(p => p.startsWith('/api/models')), 'first partial catalog read');
  const readItems = () => {
    try { return JSON.parse(env.sandbox.localStorage.getItem('cmc.dsh.harness.catalog') || 'null')?.items || []; }
    catch { return []; }
  };
  // zcode has a backend but no models in either response; it must still
  // appear once its backend reports available.
  await waitFor(() => {
    const items = readItems();
    const pi = items.find(i => i.id === 'pi');
    const zcode = items.find(i => i.id === 'zcode');
    return pi?.available === true && zcode?.available === true;
  }, 'pending backends republished as available');
  const items = readItems();
  assert.ok(items.some(i => i.id === 'codex' && i.available === true), 'codex stays available');
  assert.ok(env.apiCalls.filter(p => p.startsWith('/api/models')).length >= 2, 'retry reread the directory');
  await eventsIter.return?.();
});

// Startup degradation: the first gateway directory read is rejected
// (gateway not yet accepting), so the local Codex group must still serve
// the read, the Codex-only result must not be cached as complete, and
// the bounded retry must republish the full harness list once the
// gateway answers - with no switch, reload, or cache clear.
test('harness catalog first read rejected during startup degradation recovers by retry', async () => {
  const piReady = { model: 'pi::fixture-1', harness: 'pi', available: true };
  const env = makeSandbox({
    modelsResponses: [
      new Error('gateway degraded at startup'),
      {
        models: [],
        backends: [{ agent: 'pi', name: 'Pi', installed: true, available: false }],
        pending: ['pi'],
        source: 'local-agents',
      },
      {
        models: [piReady],
        backends: [{ agent: 'pi', name: 'Pi', installed: true, available: true }],
        pending: [],
        source: 'local-agents',
      },
    ],
  });
  const eventsIter = env.rpc.open('/api', '$events', {}, new AbortController().signal)[Symbol.asyncIterator]();
  await nextFrame(eventsIter);
  await waitFor(() => env.enters.includes('codex'), 'codex enter');
  const catalogReply = await call(env.rpc, 'session/modelCatalog', {});
  assert.equal(catalogReply.ok, true, JSON.stringify(catalogReply));
  assert.ok(catalogReply.value.groups.some((g) => g.id === 'codex'), 'local codex group serves the degraded read');
  const readItems = () => {
    try { return JSON.parse(env.sandbox.localStorage.getItem('cmc.dsh.harness.catalog') || 'null')?.items || []; }
    catch { return []; }
  };
  await waitFor(() => readItems().some(i => i.id === 'pi' && i.available === true), 'recovered catalog republishes pi');
  assert.ok(env.apiCalls.filter(p => p.startsWith('/api/models')).length >= 3, 'rejected read was retried until recovery');
  await eventsIter.return?.();
});

// Fresh profile (no stored harness): the $events baseline can resolve
// before the catalog publish selects Codex. That publish must bootstrap
// the scope itself - page fetch, pin fill and summary restore - because
// no later stream baseline re-runs on its own. Asserted on $events
// frames alone, with no session/list call to mask a missing bootstrap.
test('cold start without stored harness bootstraps scope and pins when publish selects codex', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const base = { harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const oldPin = { ...base, id: 'codex-old-pin', title: '旧置顶', pinnedIndex: 1 };
  const recentPin = { ...base, id: 'codex-recent-pin', title: '近期置顶', pinnedIndex: 2 };
  const recentPlain = { ...base, id: 'codex-recent-plain', title: '近期普通' };
  const env = makeSandbox({
    storedHarness: null,
    modelsResponses: [{
      models: [{ model: 'gpt-fixture', harness: 'codex', available: true }],
      backends: [{ agent: 'codex', name: 'Codex', installed: true, available: true }],
      pending: [],
      source: 'local-agents',
    }],
    pinnedFixture: {
      pinIds: [oldPin.id, recentPin.id],
      pinRows: [oldPin, recentPin],
      recentRows: [recentPin, recentPlain],
      scanRows: [recentPin, recentPlain, oldPin],
    },
  });
  const frames = [];
  const eventsAbort = new AbortController();
  const eventsIter = env.rpc.open('/api', '$events', {}, eventsAbort.signal)[Symbol.asyncIterator]();
  const reader = (async () => {
    try { for (;;) { const next = await eventsIter.next(); if (next.done) break; frames.push(next.value); } }
    catch { /* closed at test end */ }
  })();
  const wsAbort = new AbortController();
  const wsIter = env.rpc.open('/api', 'workspace/follow', {}, wsAbort.signal)[Symbol.asyncIterator]();
  try {
    await tick(120);
    const catalogReply = await call(env.rpc, 'session/modelCatalog', {});
    assert.equal(catalogReply.ok, true, JSON.stringify(catalogReply));
    const addedFor = (id) => frames.filter((f) => f.type === 'emit' && f.event === 'api-session/added' && f.args?.[0]?.sessionId === id);
    await waitFor(() => addedFor(oldPin.id).length > 0, 'old pinned session announced by cold-start bootstrap');
    assert.ok(addedFor(recentPin.id).length > 0, 'recent pinned session announced');
    const baseline = await nextFrame(wsIter);
    assert.equal(baseline.value.type, 'baseline');
    assert.deepEqual([...baseline.value.value.pinnedSessionIds], [oldPin.id, recentPin.id]);
  } finally {
    // The background reader is parked in iterator.next(); return() alone
    // cannot interrupt it. Abort first, let the reader settle, then
    // return both iterators (same pattern as sidebarAbort above).
    wsAbort.abort();
    void wsIter.return?.();
    eventsAbort.abort();
    await reader.catch(() => {});
    await eventsIter.return?.().catch(() => {});
  }
});

test('re-follow catch-up converts unseen tail when the fetched window slid past journal origins', async () => {
  const threadId = 'codex-thread-1';
  const at = (n) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + n * 1000).toISOString();
  const turnEvents = (n, answer) => [
    { type: 'turn.started', threadId, turnId: `turn-${n}`, createdAt: at(n * 10), eventId: `ev-t${n}-s` },
    { type: 'user.message', threadId, text: `问题${n}`, createdAt: at(n * 10 + 1), eventId: `ev-t${n}-u` },
    { type: 'message.delta', threadId, text: answer, itemId: `msg-${n}`, turnId: `turn-${n}`, createdAt: at(n * 10 + 2), eventId: `ev-t${n}-a` },
    { type: 'turn.completed', threadId, turnId: `turn-${n}`, status: 'completed', createdAt: at(n * 10 + 3), eventId: `ev-t${n}-c` },
  ];
  let full = [...turnEvents(1, '回答1'), ...turnEvents(2, '回答2')];
  const env = makeSandbox({ historyProvider: () => full });
  const eventsIter = await bootCodex(env);
  const abort1 = new AbortController();
  const it1 = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, abort1.signal)[Symbol.asyncIterator]();
  const opening1 = await nextFrame(it1);
  assert.equal(opening1.value.type, 'snapshot');
  assert.ok(JSON.stringify(opening1.value.records).includes('回答2'), 'initial snapshot carries turn 2');
  abort1.abort();
  await tick(80);
  // While away, turns 3..12 complete (turn 12 carries the final answer).
  // The catch-up window (still 10 turns) now starts at turn 3, so the
  // journal's earliest strong origins fall outside the fetched window.
  for (let n = 3; n <= 12; n++) full = [...full, ...turnEvents(n, n === 12 ? '最终回复LASTFINAL' : `回答${n}`)];
  full = [...full, ...turnEvents(13, '进行中回答').slice(0, 3)]; // turn 13 started, not completed
  const abort2 = new AbortController();
  const it2 = env.rpc.open('/api', 'session/follow', { args: { request: { address: { sessionId: env.threadId } } } }, abort2.signal)[Symbol.asyncIterator]();
  const opening2 = await nextFrame(it2);
  assert.equal(opening2.value.type, 'snapshot');
  const recordsText = JSON.stringify(opening2.value.records);
  assert.ok(recordsText.includes('最终回复LASTFINAL'), 'catch-up tail converts the final answer after window slide');
  assert.equal(recordsText.split('回答2').length - 1, 1, 'earlier journal turn appears exactly once after catch-up');
  const recs = opening2.value.records.map((r) => r.event);
  const finalIdx = recs.findIndex((e) => JSON.stringify(e).includes('最终回复LASTFINAL'));
  const endIdx = recs.findIndex((e, i) => i > finalIdx && e.type === 'turn/end');
  const startAfterIdx = recs.findIndex((e, i) => i > endIdx && e.type === 'turn/start');
  assert.ok(finalIdx >= 0 && endIdx > finalIdx, 'final turn closes after its final answer in the same catch-up');
  assert.equal(recs[endIdx].time, Date.parse(at(123)), 'turn end time frozen at the native completion time');
  assert.ok(startAfterIdx > endIdx, 'new turn starts after the completed turn closes (not mistakenly closed)');
  assert.ok(!recs.slice(startAfterIdx).some((e) => e.type === 'turn/end'), `new turn stays open after catch-up (not mistakenly closed); tail=${JSON.stringify(recs.slice(startAfterIdx).map((e) => ({ t: e.type, turn: e.data?.turn, time: e.time })))}`);
  abort2.abort();
  void it1.return?.().catch(() => {});
  void it2.return?.().catch(() => {});
  void eventsIter.return?.().catch(() => {});
});

