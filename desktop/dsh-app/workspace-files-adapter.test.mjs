// Targeted acceptance for the native right-rail file endpoints in the
// gateway adapter: workspaceFiles/list (real gateway project-files route
// through the bridge), workspaceFiles/changes (native watch-unsupported
// downgrade, never fake live frames), and the pre-existing read/stat
// preview-grant path (unchanged). The adapter is bundled with esbuild to a
// TEMP outfile so the repo's shared gateway-transport.js is not rewritten
// while other owners still edit adjacent sections.
// Run: node --test desktop/dsh-app/workspace-files-adapter.test.mjs
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let bundleText = '';

before(async () => {
  const result = await build({
    entryPoints: [path.join(here, 'gateway-adapter.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
  });
  bundleText = result.outputFiles[0].text;
});

function makeEnv() {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const apiCalls = [];
  const threadId = 'sess-1';
  const now = '2026-01-01T00:00:00.000Z';
  const row = { id: threadId, title: 'Fixture Session', harness: 'codex', projectPath: 'F:\\fixture', status: 'idle', createdAt: now, updatedAt: now };
  const grantCalls = [];
  const terminalCalls = { create: [], input: [], resize: [], stop: [] };
  const wsInstances = [];
  const dshChat = {
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (method, requestPath, body) => {
      apiCalls.push(requestPath);
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/models')) return { models: [], agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }] };
      if (requestPath === '/api/projects') return { projects: [{ id: 'proj-fixture', name: 'fixture', path: 'F:\\fixture' }] };
      if (requestPath.startsWith('/api/projects/proj-fixture/files')) {
        const q = new URLSearchParams(requestPath.split('?')[1] || '');
        const p = q.get('path') || '';
        if (p === 'top.txt') throw new Error('路径不是目录');
        if (p === 'src') return { files: [{ name: 'a.ts', kind: 'file', size: 42, path: 'src/a.ts' }] };
        return { files: [
          { name: 'src', kind: 'directory', path: 'src' },
          { name: 'top.txt', kind: 'file', size: 3, path: 'top.txt' },
        ] };
      }
      if (requestPath.startsWith('/api/threads')) return { threads: [row], hasMore: false };
      if (requestPath.startsWith('/api/terminal/history')) return { events: [{ commandId: 'gw-term-1', threadId: 'terminal:gw-term-1', stream: 'stdout', text: 'boot\n', status: 'running', createdAt: '2026-01-01T00:00:00.000Z' }] };
      if (requestPath === '/api/projects/proj-fixture/terminal/session' && method === 'POST') {
        terminalCalls.create.push(body || {});
        return { sessionId: 'gw-term-1', threadId: 'terminal:gw-term-1', cwd: 'F:\\fixture', shell: 'PowerShell', cols: body?.cols || 80, rows: body?.rows || 24, backend: 'pty' };
      }
      if (requestPath === '/api/terminal/sessions/gw-term-1/input' && method === 'POST') { terminalCalls.input.push(body || {}); return { ok: true }; }
      if (requestPath === '/api/terminal/sessions/gw-term-1/resize' && method === 'POST') { terminalCalls.resize.push(body || {}); return { ok: true }; }
      if (requestPath === '/api/terminal/sessions/gw-term-1/stop' && method === 'POST') { terminalCalls.stop.push(body || {}); return { ok: true }; }
      return {};
    },
    previewFileGrant: async (filePath) => {
      grantCalls.push(filePath);
      if (filePath.replaceAll('\\', '/').endsWith('/src/a.ts')) return { ok: true, kind: 'text', content: 'line1\nline2\n' };
      return { ok: false };
    },
    upload: async ({ kind }) => ({ id: `${kind}-${crypto.randomUUID()}`, name: 'x', mime: 'application/octet-stream', size: 1 }),
    localCodexEnter: async () => ({ ok: false, code: 'codex-local/not-installed', message: 'not installed' }),
    localCodexExit: async () => ({ ok: true, value: {} }),
    localCodexCall: async () => ({ ok: false, code: 'codex-local/test', message: 'not used' }),
    onLocalCodexEvent: () => () => {},
  };
  class FakeNode {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this._listeners = {}; this._text = ''; this.id = ''; this.parent = null; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  }
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { this.readyState = 1; wsInstances.push(this); queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) })); }
  }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob, TextEncoder, TextDecoder,
    WebSocket: FakeWebSocket,
    navigator: { platform: 'Win32' },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    location: { href: 'http://127.0.0.1:4173/' },
    document: {
      getElementById: () => null,
      createElement: (tag) => new FakeNode(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: new FakeNode('body'),
    },
    dshChat,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn)); },
    dispatchEvent(event) { for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event); return true; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(bundleText, context, { filename: 'gateway-adapter-bundle.js' });
  return { sandbox, apiCalls, grantCalls, terminalCalls, wsInstances, rpc: sandbox.__DSH_TRANSPORT__.rpc, threadId };
}

const call = (rpc, endpoint, request) => rpc.call('/api', endpoint, { args: { request } }, undefined);

test('workspaceFiles/list maps gateway entries and rejects non-directories with native codes', async () => {
  const env = makeEnv();
  const root = await call(env.rpc, 'workspaceFiles/list', { workspaceFileScopeId: env.threadId, path: '' });
  assert.equal(root.ok, true, JSON.stringify(root));
  assert.equal(root.value.path, '');
  assert.deepEqual(JSON.parse(JSON.stringify(root.value.entries)), [
    { name: 'src', type: 'directory' },
    { name: 'top.txt', type: 'file', size: 3 },
  ]);
  assert.equal(root.value.truncated, false);

  const sub = await call(env.rpc, 'workspaceFiles/list', { workspaceFileScopeId: env.threadId, path: 'src' });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  assert.deepEqual(JSON.parse(JSON.stringify(sub.value.entries)), [{ name: 'a.ts', type: 'file', size: 42 }]);
  assert.equal(sub.value.path, 'src');

  const notDir = await call(env.rpc, 'workspaceFiles/list', { workspaceFileScopeId: env.threadId, path: 'top.txt' });
  assert.equal(notDir.ok, false);
  assert.equal(notDir.error.code, 'workspace-file/not-directory');
});

test('workspaceFiles/list refuses paths outside the session workspace before calling the gateway', async () => {
  const env = makeEnv();
  const before = env.apiCalls.filter((p) => p.includes('/files')).length;
  const outside = await call(env.rpc, 'workspaceFiles/list', { workspaceFileScopeId: env.threadId, path: 'F:\\other\\x.ts' });
  assert.equal(outside.ok, false);
  assert.equal(outside.error.code, 'workspace-file/outside-workspace');
  assert.equal(env.apiCalls.filter((p) => p.includes('/files')).length, before, 'no gateway files call for outside paths');
});

test('workspaceFiles/changes fails with the native watch-unsupported downgrade code', async () => {
  const env = makeEnv();
  const iter = env.rpc.open('/api', 'workspaceFiles/changes', { args: { request: { workspaceFileScopeId: env.threadId, path: 'src/a.ts' } } }, new AbortController().signal)[Symbol.asyncIterator]();
  let caught = null;
  try {
    for (;;) { const next = await Promise.race([iter.next(), new Promise((r) => setTimeout(() => r('timeout'), 4000))]); if (next === 'timeout' || next.done) break; }
  } catch (e) { caught = e; }
  assert.ok(caught, 'changes stream must fail, not hang or fake frames');
  const codeText = String(caught.code || caught.message || caught);
  assert.ok(codeText.includes('session/out-of-scope') || codeText.includes('unsupported'), 'stream error is explicit, got: ' + codeText);
});

test('workspaceFiles/read still resolves through the preview grant (unchanged path)', async () => {
  const env = makeEnv();
  const res = await call(env.rpc, 'workspaceFiles/read', { workspaceFileScopeId: env.threadId, path: 'src/a.ts' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.text, 'line1\nline2');
  assert.ok(env.grantCalls.some((p) => p.replaceAll('\\', '/').endsWith('/fixture/src/a.ts')), 'grant received the resolved absolute path');
});

test('main chat:api allowlist admits the project files read exactly', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const match = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(match, 'chat api allowlist found');
  const allowlist = new Function('return [' + match[1] + ']')();
  const allowed = (p) => allowlist.some((pattern) => pattern.test(p));
  assert.equal(allowed('/api/projects/proj-fixture/files?path=src'), true);
  assert.equal(allowed('/api/projects/proj-fixture/file?path=src/a.ts'), false, 'single-file reads stay on the preview grant path');
  assert.equal(allowed('/api/terminal/history?limit=1000'), true);
  assert.ok(mainSource.includes('TERMINAL_SESSION_CREATE_ROUTE'), 'terminal create route guarded in main');
  assert.ok(mainSource.includes('TERMINAL_SESSION_ROUTE'), 'terminal session route guarded in main');
});

test('terminal environment and shells report the supported PTY capabilities', async () => {
  const env = makeEnv();
  const environment = await call(env.rpc, 'terminal/environment', { sessionId: env.threadId });
  assert.equal(environment.ok, true, JSON.stringify(environment));
  assert.equal(environment.value.cwd, 'F:\\fixture');
  assert.equal(environment.value.maxCols, 240);
  assert.equal(environment.value.maxRows, 80);
  const shells = await call(env.rpc, 'terminal/shells', { sessionId: env.threadId });
  assert.equal(shells.ok, true, JSON.stringify(shells));
  assert.deepEqual(JSON.parse(JSON.stringify(shells.value)).map((s) => s.path), ['powershell.exe']);
});

test('terminal lifecycle: create/list/attach snapshot+output+ack/resize/exit/close over the gateway PTY bridge', async () => {
  const env = makeEnv();
  // $events opens the gateway socket the adapter forwards terminal.output on.
  const eventsAbort = new AbortController();
  const eventsIter = env.rpc.open('/api', '$events', {}, eventsAbort.signal)[Symbol.asyncIterator]();
  const eventsFrames = [];
  const eventsReader = (async () => {
    try { for (;;) { const n = await eventsIter.next(); if (n.done) break; eventsFrames.push(n.value); } } catch {}
  })();
  const waitFrames = async (pred, label) => {
    const until = Date.now() + 10000;
    while (Date.now() < until) { if (pred()) return true; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out waiting for ' + label);
  };
  try {
    const created = await call(env.rpc, 'terminal/create', { sessionId: env.threadId, id: 'tab-1', cols: 100, rows: 30 });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.value.id, 'tab-1');
    assert.equal(created.value.state, 'running');
    assert.equal(created.value.shell.path, 'powershell.exe');
    assert.deepEqual(JSON.parse(JSON.stringify(env.terminalCalls.create)), [{ cols: 100, rows: 30 }]);
    const listed = await call(env.rpc, 'terminal/list', { sessionId: env.threadId });
    assert.deepEqual(JSON.parse(JSON.stringify(listed.value)).map((i) => i.id), ['tab-1']);

    await waitFrames(() => env.wsInstances.length > 0, 'gateway socket');
    const ws = env.wsInstances[0];
    const fireGateway = (event) => ws.onmessage({ data: JSON.stringify(event) });

    const uplinkQueue = [];
    let uplinkResolve = null;
    let uplinkClosed = false;
    const uplink = {
      next: () => uplinkQueue.length ? Promise.resolve({ value: uplinkQueue.shift(), done: false }) : new Promise((r) => { uplinkResolve = r; }),
      close: () => { uplinkClosed = true; if (uplinkResolve) { const r = uplinkResolve; uplinkResolve = null; r({ value: undefined, done: true }); } },
    };
    const pushCmd = (cmd) => {
      if (uplinkResolve) { const r = uplinkResolve; uplinkResolve = null; r({ value: cmd, done: false }); }
      else uplinkQueue.push(cmd);
    };
    const attachAbort = new AbortController();
    const attachIter = env.rpc.open('/api', 'terminal/attach', { args: { request: { sessionId: env.threadId, terminalId: 'tab-1' } } }, attachAbort.signal, uplink)[Symbol.asyncIterator]();
    const attachFrames = [];
    const attachReader = (async () => {
      try { for (;;) { const n = await attachIter.next(); if (n.done) break; attachFrames.push(n.value); } } catch {}
    })();
    await waitFrames(() => attachFrames.some((f) => f.type === 'snapshot'), 'attach snapshot');
    assert.equal(attachFrames[0].screen, 'boot\n');
    assert.equal(attachFrames[0].info.id, 'tab-1');
    assert.equal(attachFrames[0].writable, true);

    fireGateway({ type: 'terminal.output', threadId: 'terminal:gw-term-1', commandId: 'gw-term-1', stream: 'stdout', text: 'hello-output\n', status: 'running', createdAt: '2026-01-01T00:02:00.000Z' });
    await waitFrames(() => attachFrames.some((f) => f.type === 'output' && f.data === 'hello-output\n'), 'live output frame');
    const outputFrame = attachFrames.find((f) => f.type === 'output');
    assert.equal(outputFrame.sequence, 1);

    pushCmd({ type: 'write', sequence: 1, data: 'echo hi\r' });
    await waitFrames(() => attachFrames.some((f) => f.type === 'ack' && f.sequence === 1), 'write ack');
    assert.deepEqual(JSON.parse(JSON.stringify(env.terminalCalls.input)), [{ text: 'echo hi\r', appendNewline: false }]);

    pushCmd({ type: 'resize', sequence: 2, cols: 120, rows: 40 });
    await waitFrames(() => attachFrames.some((f) => f.type === 'ack' && f.sequence === 2), 'resize ack');
    assert.deepEqual(JSON.parse(JSON.stringify(env.terminalCalls.resize)), [{ cols: 120, rows: 40 }]);

    fireGateway({ type: 'terminal.output', threadId: 'terminal:gw-term-1', commandId: 'gw-term-1', stream: 'stdout', text: '[session exit 0]\n', status: 'completed', createdAt: '2026-01-01T00:03:00.000Z' });
    await waitFrames(() => attachFrames.some((f) => f.type === 'state' && f.info.state === 'exited' && f.writable === false), 'exited state frame');
    await Promise.race([attachReader, new Promise((r) => setTimeout(r, 2000))]);

    const closed = await call(env.rpc, 'terminal/close', { sessionId: env.threadId, terminalId: 'tab-1' });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(env.terminalCalls.stop.length, 1);
    const after = await call(env.rpc, 'terminal/list', { sessionId: env.threadId });
    assert.deepEqual(JSON.parse(JSON.stringify(after.value)), []);
  } finally {
    eventsAbort.abort();
    await eventsReader.catch(() => {});
    void eventsIter.return?.();
  }
});
