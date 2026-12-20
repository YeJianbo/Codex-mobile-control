// Workspace order / harness-switch scope / subagent classification:
// 1) Project order: server (adapter) order is authoritative. With no custom
//    drag order, projects rank by recent ORDINARY thread activity (subagent
//    and guardian rows never bump a project); a drag (insertBefore) persists
//    via existing storage and survives a fresh transport instance.
// 2) Harness A->B->A fast switch with out-of-order thread pages: the last
//    intent wins - no B-scope session/workspace frame lands after the final
//    A apply, and stored current harness stays A.
// 3) Subagent classification by metadata, never by title: parented subagent
//    rows carry origin=subagent (hidden from root list by the UI, still in
//    the parent catalog via parent linkage); guardian-style rows whose
//    gateway row carries subagent metadata without parentThreadId are also
//    classified subagent and kept out of the ordinary list, while ordinary
//    unnamed rows stay visible.
// Synthetic only, no real gateway. Transport path overridable via
// CMC_TRANSPORT_PATH for pre-merge TEMP-bundle verification.
// Run: node --test desktop/dsh-app/gateway-workspace-order.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const transportPath = process.env.CMC_TRANSPORT_PATH || path.join(here, 'gateway-transport.js');

function makeSandbox({ storage = new Map([['cmc.dsh.harness', 'codex']]), projects = [], threadsByAgent = {}, manual = false, nativeRows = null } = {}) {
  const sockets = [];
  const pendingThreads = [];
  const control = { manual, projects, threadsByAgent, nativeEnterCount: 0, nativeExitCount: 0, nativeExitDeferred: false, exitResolvers: [], threadRequests: [] };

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
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) }));
    }
  }
  const dshChat = {
    ticket: async () => ({ ticket: 'tk', port: 38457, secure: false, gatewaySession: 'g1' }),
    api: async (method, requestPath) => {
      const url = new URL(String(requestPath), 'http://127.0.0.1');
      if (url.pathname === '/api/projects') return { projects: control.projects };
      if (url.pathname === '/api/threads') {
        const agent = url.searchParams.get('agent') || '';
        if (control.manual) {
          return new Promise((resolve) => pendingThreads.push({ agent, resolve }));
        }
        control.threadRequests.push({ agent, project: url.searchParams.get('project'), limit: url.searchParams.get('limit') });
        let rows = control.threadsByAgent[agent] || [];
        const project = url.searchParams.get('project');
        if (project) rows = rows.filter((r) => r.projectPath === project);
        const limit = Number(url.searchParams.get('limit'));
        const hasMore = Number.isFinite(limit) && limit > 0 ? rows.length > limit : false;
        if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);
        return { threads: rows, hasMore };
      }
      if (url.pathname === '/health') return { capabilities: [] };
      return {};
    },
    onNativeEvent: () => () => {},
    onLocalCodexEvent: () => () => {},
    onLocalAgentEvent: () => () => {},
  };
  if (nativeRows !== null) {
    dshChat.nativeEnter = async () => { control.nativeEnterCount += 1; return { ok: true, value: { generation: control.nativeEnterCount, capabilities: [] } }; };
    dshChat.nativeExit = async () => {
      control.nativeExitCount += 1;
      if (control.nativeExitDeferred) await new Promise((resolve) => control.exitResolvers.push(resolve));
      return { ok: true, value: null };
    };
    dshChat.nativeCall = async (op) => (op === 'sessions' ? { ok: true, value: nativeRows } : { ok: true, value: null });
  }
  const listeners = new Map();
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams, TextEncoder,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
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
  vm.runInContext(fs.readFileSync(transportPath, 'utf8'), context, { filename: 'gateway-transport.js' });
  const resolvePendingThreads = (agent, rows) => {
    let resolved = 0;
    for (let i = pendingThreads.length - 1; i >= 0; i -= 1) {
      if (pendingThreads[i].agent === agent) {
        pendingThreads[i].resolve({ threads: rows, hasMore: false });
        pendingThreads.splice(i, 1);
        resolved += 1;
      }
    }
    return resolved;
  };
  return { sandbox, sockets, storage, control, pendingThreads, resolvePendingThreads, rpc: sandbox.__DSH_TRANSPORT__.rpc };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}
function pump(iterator, sink) {
  (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        sink.push(next.value);
      }
    } catch { /* aborted at test end */ }
  })();
}
async function openStream(env, endpoint) {
  const controller = new AbortController();
  const iterator = env.rpc.open('/api', endpoint, {}, controller.signal)[Symbol.asyncIterator]();
  return { iterator, controller };
}

const iso = (offsetSec) => new Date(Date.now() + offsetSec * 1000).toISOString();
const PROJECTS = [
  { id: 'p1', name: 'P1', path: '/p1' },
  { id: 'p2', name: 'P2', path: '/p2' },
  { id: 'p3', name: 'P3', path: '/p3' },
];
function codexRows() {
  return [
    { id: 't1', harness: 'codex', projectPath: '/p1', title: 'One', status: 'idle', updatedAt: iso(-300), createdAt: iso(-3600) },
    { id: 't2', harness: 'codex', projectPath: '/p2', title: 'Two', status: 'idle', updatedAt: iso(-200), createdAt: iso(-3600) },
    { id: 't3', harness: 'codex', projectPath: '/p3', title: 'Three', status: 'idle', updatedAt: iso(-100), createdAt: iso(-3600) },
    // Guardian-style row: subagent metadata present, no parent linkage. Its
    // very recent timestamp must not bump P2 in recency order nor list it.
    { id: 'g1', harness: 'codex', projectPath: '/p2', title: 'Guardian review', status: 'running', updatedAt: iso(-1), createdAt: iso(-60), subagent: {} },
    // Parented subagent of t1, also very recent: hidden from root list by
    // origin, but its activity must not bump P1 either.
    { id: 'c1', harness: 'codex', projectPath: '/p1', title: 'child', status: 'running', updatedAt: iso(-2), createdAt: iso(-120), subagent: { parentThreadId: 't1' } },
    // Ordinary unnamed row stays a normal visible session.
    { id: 't4', harness: 'codex', projectPath: '/p1', title: '', status: 'idle', updatedAt: iso(-400), createdAt: iso(-3600) },
  ];
}

test('workspace order: recency by ordinary activity, guardian/subagent excluded, drag persists across instances', async () => {
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const env = makeSandbox({ storage, projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ws = await openStream(env, 'workspace/follow');
  const first = await ws.iterator.next();
  assert.equal(first.value?.type, 'baseline');
  const orderOf = (items) => [...items].map((v) => String(v.workspaceId));
  assert.deepEqual(orderOf(first.value.value.items), ['p3', 'p2', 'p1'],
    'no custom order: recency from ordinary rows only (t3 newest), guardian/subagent activity ignored');

  const p2View = first.value.value.items.find((v) => v.workspaceId === 'p2');
  assert.ok(!p2View.sessionIds.includes('g1'), 'guardian row kept out of workspace sessionIds');
  assert.ok(p2View.sessionIds.includes('t2'), 'ordinary row listed');

  const drag = await env.rpc.call('/api', 'workspace/insertBefore', { workspaceId: 'p2', beforeWorkspaceId: 'p3' });
  assert.equal(drag.ok, true);
  assert.deepEqual(JSON.parse(storage.get('cmc.dsh.workspace-order') || '[]').slice(0, 3), ['p2', 'p3', 'p1'],
    'drag order persisted to existing storage');

  const env2 = makeSandbox({ storage, projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ws2 = await openStream(env2, 'workspace/follow');
  const first2 = await ws2.iterator.next();
  assert.deepEqual(orderOf(first2.value.value.items), ['p2', 'p3', 'p1'],
    'fresh instance restores persisted custom order');

  ws.controller.abort();
  ws2.controller.abort();
});

test('subagent classification: guardian/parented rows are not ordinary added sessions, unnamed ordinary stays', async () => {
  const env = makeSandbox({ projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ev = await openStream(env, '$events');
  const frames = [];
  pump(ev.iterator, frames);
  await waitFor(() => frames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === 't1'), 'ordinary added frame');
  await tick(250);
  ev.controller.abort();

  const addedIds = frames.filter((f) => f.event === 'api-session/added').map((f) => f.args?.[0]?.sessionId);
  assert.ok(addedIds.includes('t1'), 'ordinary session announced');
  assert.ok(addedIds.includes('t4'), 'ordinary unnamed session announced');
  assert.ok(!addedIds.includes('g1'), 'guardian row never announced as ordinary session');
  const child = frames.find((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === 'c1');
  assert.ok(child, 'parented subagent still announced for catalog lineage');
  assert.equal(child.args[0].origin, 'subagent', 'parented subagent summary carries origin=subagent');
  assert.equal(child.args[0].parentSessionId, 't1');
});

test('harness A->B->A fast switch: out-of-order late B page cannot overwrite final A scope', async () => {
  const rowsA = [
    { id: 'a1', harness: 'codex', projectPath: '/p1', title: 'A one', status: 'idle', pinnedIndex: 0, updatedAt: iso(-10), createdAt: iso(-3600) },
  ];
  const rowsB = [
    { id: 'b1', harness: 'agy', projectPath: '/p2', title: 'B one', status: 'idle', updatedAt: iso(-5), createdAt: iso(-3600) },
  ];
  const env = makeSandbox({ projects: PROJECTS, threadsByAgent: { codex: rowsA, agy: rowsB } });
  const ws = await openStream(env, 'workspace/follow');
  const wsFrames = [];
  pump(ws.iterator, wsFrames);
  const ev = await openStream(env, '$events');
  const evFrames = [];
  pump(ev.iterator, evFrames);
  await waitFor(() => wsFrames.some((f) => f.type === 'baseline'), 'initial baseline');

  env.control.manual = true;
  const dispatch = (harness) => env.sandbox.dispatchEvent(new CustomEvent('cmc:harness-change', { detail: { harness } }));
  dispatch('agy');
  await flush();
  dispatch('codex');
  await flush();

  // Final A page lands first, stale B page lands late (out of order).
  env.resolvePendingThreads('codex', rowsA);
  await flush();
  await tick(150);
  env.resolvePendingThreads('agy', rowsB);
  await flush();
  await tick(300);
  // Any follow-up fetches from the winning apply resolve too.
  env.resolvePendingThreads('codex', rowsA);
  env.resolvePendingThreads('agy', rowsB);
  await flush();
  await tick(300);

  const addedAfterSwitch = evFrames.filter((f) => f.event === 'api-session/added').map((f) => f.args?.[0]?.sessionId);
  assert.ok(!addedAfterSwitch.includes('b1'), `no B-scope session announced after final A switch (got ${addedAfterSwitch})`);
  assert.ok(addedAfterSwitch.includes('a1'), 'A session announced in final scope');

  const replaces = wsFrames.filter((f) => f.type === 'replace');
  assert.ok(replaces.length >= 1, 'workspace replace frame for final scope');
  const lastIds = replaces[replaces.length - 1].value.items.flatMap((v) => v.sessionIds);
  assert.ok(lastIds.includes('a1') && !lastIds.includes('b1'), 'last workspace replace is A scope');
  assert.ok(replaces[replaces.length - 1].value.pinnedSessionIds.includes('a1'), 'pinned preserved in final scope');
  assert.equal(env.storage.get('cmc.dsh.harness'), 'codex', 'stored current harness is final intent');

  ws.controller.abort();
  ev.controller.abort();
});

test('recency snapshot: user-opened workspace preferred, late incidental activity does not reorder the base list', async () => {
  const storage = new Map([
    ['cmc.dsh.harness', 'codex'],
    ['cmc.dsh.workspace-opened', JSON.stringify({ '/p1': Date.now() })],
  ]);
  const env = makeSandbox({ storage, projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ws = await openStream(env, 'workspace/follow');
  const frames = [];
  pump(ws.iterator, frames);
  await waitFor(() => frames.some((f) => f.type === 'baseline'), 'baseline');
  const baseOrder = [...frames.find((f) => f.type === 'baseline').value.items].map((v) => String(v.workspaceId));
  assert.deepEqual(baseOrder, ['p1', 'p3', 'p2'], 'user-opened P1 first, then ordinary recency');

  // Late ordinary activity makes P2 newest (future-dated synthetic row),
  // merged via an incidental project-expand fetch/upsert.
  env.control.threadsByAgent.codex = codexRows().map((r) => (r.id === 't2' ? { ...r, updatedAt: iso(3600) } : r));
  env.sandbox.dispatchEvent(new CustomEvent('cmc:project-expand', { detail: { path: '/p2' } }));
  await flush();
  await waitFor(() => frames.some((f) => f.type === 'upsert'), 'incidental upsert');

  // Incidental insertBefore seeds its base list from the snapshot taken
  // at the explicit baseline refresh, not from the mutated recency.
  const drag = await env.rpc.call('/api', 'workspace/insertBefore', { workspaceId: 'p3', beforeWorkspaceId: 'p1' });
  assert.equal(drag.ok, true);
  assert.deepEqual([...drag.value.workspaceIds].map(String), ['p3', 'p1', 'p2'],
    'drag seeding used the stable snapshot order');
  ws.controller.abort();
});

test('native exit await: superseded apply cannot overwrite the latest harness scope', async () => {
  const storage = new Map([
    ['cmc.dsh.harness', 'deepseek'],
    ['cmc.dsh.harness.memory', JSON.stringify({ codex: { sessionId: 'a1', workspaceId: 'p1' }, deepseek: { sessionId: 'd1', workspaceId: 'p1' } })],
  ]);
  const nativeRows = [{ sessionId: 'd1', title: 'Deep', cwd: '/p1', updatedAt: Date.now(), running: false }];
  const env = makeSandbox({
    storage, projects: PROJECTS, nativeRows,
    threadsByAgent: { codex: [{ id: 'c1', harness: 'codex', projectPath: '/p1', title: 'C', status: 'idle', updatedAt: iso(-5), createdAt: iso(-3600) }], deepseek: [] },
  });
  const ev = await openStream(env, '$events');
  const evFrames = [];
  pump(ev.iterator, evFrames);
  await waitFor(() => env.control.nativeEnterCount >= 1, 'native entered');
  await waitFor(() => evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === 'd1'), 'deepseek row announced');

  env.control.nativeExitDeferred = true;
  env.sandbox.dispatchEvent(new CustomEvent('cmc:harness-change', { detail: { harness: 'codex' } }));
  await waitFor(() => env.control.nativeExitCount >= 1, 'B apply reached delayed native exit');
  env.sandbox.dispatchEvent(new CustomEvent('cmc:harness-change', { detail: { harness: 'deepseek' } }));
  await flush();
  await tick(400);
  assert.ok(env.control.nativeEnterCount >= 2, 'latest deepseek apply re-entered native mode');

  // Release the superseded B apply's delayed exit; it must not mutate scope.
  for (const resolve of env.control.exitResolvers.splice(0)) resolve();
  await flush();
  await tick(400);
  assert.equal(storage.get('cmc.dsh.harness'), 'deepseek', 'latest scope not overwritten by stale exit');
  const memory = JSON.parse(storage.get('cmc.dsh.harness.memory') || '{}');
  assert.equal(memory.codex?.sessionId, 'a1', 'per-harness selection memory retained');
  assert.equal(memory.deepseek?.sessionId, 'd1');

  const ws = await openStream(env, 'workspace/follow');
  const first = await ws.iterator.next();
  const ids = first.value.value.items.flatMap((v) => [...v.sessionIds].map(String));
  assert.ok(ids.includes('d1') && !ids.includes('c1'), 'final workspace scope is deepseek native rows');
  ws.controller.abort();
  ev.controller.abort();
});

test('temp-dir and subagent-only projects never outrank real projects; temp-named real project unaffected; user-added temp exempt', async () => {
  const TEMP_PATH = 'C:\\Users\\tester\\AppData\\Local\\Temp\\cmc-demo';
  const projects = [
    { id: 'tmp1', name: 'Aaa Demo', path: TEMP_PATH },
    { id: 'subonly', name: 'Sub Only', path: '/subonly' },
    { id: 'p2', name: 'P2', path: '/p2' },
    { id: 'p1', name: 'P1', path: '/p1' },
    { id: 'realtemp', name: 'temp-app', path: '/work/temp-app' },
  ];
  const rows = [
    { id: 'tt1', harness: 'codex', projectPath: TEMP_PATH, title: 'Temp work', status: 'running', updatedAt: iso(-1), createdAt: iso(-60) },
    { id: 'rt1', harness: 'codex', projectPath: '/work/temp-app', title: 'Real', status: 'idle', updatedAt: iso(-50), createdAt: iso(-3600) },
    { id: 't1', harness: 'codex', projectPath: '/p1', title: 'One', status: 'idle', updatedAt: iso(-100), createdAt: iso(-3600) },
    { id: 't2', harness: 'codex', projectPath: '/p2', title: 'Two', status: 'idle', updatedAt: iso(-200), createdAt: iso(-3600) },
    { id: 'sg1', harness: 'codex', projectPath: '/subonly', title: 'Guardian', status: 'running', updatedAt: iso(-2), createdAt: iso(-60), subagent: {} },
    { id: 'sc1', harness: 'codex', projectPath: '/subonly', title: 'child', status: 'running', updatedAt: iso(-3), createdAt: iso(-120), subagent: { parentThreadId: 't1' } },
  ];
  const env = makeSandbox({ projects, threadsByAgent: { codex: rows } });
  const ws = await openStream(env, 'workspace/follow');
  const first = await ws.iterator.next();
  const orderOf = (items) => [...items].map((v) => String(v.workspaceId));
  assert.deepEqual(orderOf(first.value.value.items), ['realtemp', 'p1', 'p2', 'tmp1', 'subonly'],
    'system-temp (newest ordinary) and subagent-only projects rank after every real project; /work/temp-app is not demoted by name');

  // A project the user explicitly adds stays in its natural real-project
  // place even when its path is under the system temp root.
  const addedPath = 'C:\\Users\\tester\\AppData\\Local\\Temp\\mine';
  const created = await env.rpc.call('/api', 'workspace/create', { path: addedPath });
  assert.equal(created.ok, true);
  const ws2 = await openStream(env, 'workspace/follow');
  const second = await ws2.iterator.next();
  const order2 = orderOf(second.value.value.items);
  assert.ok(order2.includes(addedPath), 'user-added project remains listed and reachable');
  assert.ok(order2.indexOf(addedPath) < order2.indexOf('tmp1') && order2.indexOf(addedPath) < order2.indexOf('subonly'),
    'user-added project is exempt from temp demotion');
  ws.controller.abort();
  ws2.controller.abort();
});

test('insertBefore merges into the full persisted order: invisible projects keep relative positions', async () => {
  const storage = new Map([
    ['cmc.dsh.harness', 'codex'],
    // px/py are not in this scope's project list (other harness / not yet
    // loaded): a scope-local overwrite would drop them entirely.
    ['cmc.dsh.workspace-order', JSON.stringify(['p2', 'px', 'p1', 'py', 'p3'])],
  ]);
  const env = makeSandbox({ storage, projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ws = await openStream(env, 'workspace/follow');
  const first = await ws.iterator.next();
  assert.deepEqual([...first.value.value.items].map((v) => String(v.workspaceId)), ['p2', 'p1', 'p3'],
    'drag order applies to the visible subset');

  const drag = await env.rpc.call('/api', 'workspace/insertBefore', { workspaceId: 'p1', beforeWorkspaceId: 'p3' });
  assert.equal(drag.ok, true);
  assert.deepEqual(JSON.parse(storage.get('cmc.dsh.workspace-order') || '[]'), ['p2', 'px', 'py', 'p1', 'p3'],
    'drag persisted into the full order without dropping invisible px/py or reordering them');

  // Switching scopes: px/py are visible there now and keep their slots.
  const allProjects = [...PROJECTS, { id: 'px', name: 'PX', path: '/px' }, { id: 'py', name: 'PY', path: '/py' }];
  const env2 = makeSandbox({ storage, projects: allProjects, threadsByAgent: { codex: codexRows() } });
  const ws2 = await openStream(env2, 'workspace/follow');
  const first2 = await ws2.iterator.next();
  assert.deepEqual([...first2.value.value.items].map((v) => String(v.workspaceId)), ['p2', 'px', 'py', 'p1', 'p3'],
    'invisible projects regain their exact relative positions in the other scope');
  ws.controller.abort();
  ws2.controller.abort();
});

test('project lastActivityAt metadata ranks beyond-first-page project with no extra requests; live activity cannot jump the snapshot', async () => {
  // Sidecar projects() shape: lastActivityAt is the full-list latest
  // ORDINARY activity per project. P1's ordinary rows are absent from the
  // first-screen page (only a very recent subagent row is present), so
  // page-derived rank alone would make it subagent-only/demoted last.
  const projects = [
    { id: 'p1', name: 'P1', path: '/p1', lastActivityAt: iso(-100) },
    { id: 'p2', name: 'P2', path: '/p2' },
    { id: 'p3', name: 'P3', path: '/p3', lastActivityAt: 'not-a-date' },
  ];
  const rows = [
    { id: 't2', harness: 'codex', projectPath: '/p2', title: 'Two', status: 'idle', updatedAt: iso(-10), createdAt: iso(-3600) },
    { id: 't3', harness: 'codex', projectPath: '/p3', title: 'Three', status: 'idle', updatedAt: iso(-200), createdAt: iso(-3600) },
    { id: 'c1', harness: 'codex', projectPath: '/p1', title: 'child', status: 'running', updatedAt: iso(-1), createdAt: iso(-60), subagent: { parentThreadId: 't2' } },
  ];
  const env = makeSandbox({ projects, threadsByAgent: { codex: rows } });
  const ws = await openStream(env, 'workspace/follow');
  const frames = [];
  pump(ws.iterator, frames);
  await waitFor(() => frames.some((f) => f.type === 'baseline'), 'baseline');
  const baseOrder = [...frames.find((f) => f.type === 'baseline').value.items].map((v) => String(v.workspaceId));
  assert.deepEqual(baseOrder, ['p2', 'p1', 'p3'],
    'valid lastActivityAt counts as ordinary activity (max with first-screen/opened); invalid metadata ignored, page rank used');
  assert.ok(env.control.threadRequests.length > 0, 'first-screen thread read happened');
  assert.ok(env.control.threadRequests.every((r) => !r.project),
    'no per-project (N+1) thread requests were made for ranking');

  // Effective maximum: a user-open stamp newer than the metadata wins on
  // the next explicit baseline (openedAt is part of the same max).
  const envOpened = makeSandbox({
    storage: new Map([['cmc.dsh.harness', 'codex'], ['cmc.dsh.workspace-opened', JSON.stringify({ '/p3': Date.now() })]]),
    projects, threadsByAgent: { codex: rows },
  });
  const wsOpened = await openStream(envOpened, 'workspace/follow');
  const openedFirst = await wsOpened.iterator.next();
  assert.deepEqual([...openedFirst.value.value.items].map((v) => String(v.workspaceId)), ['p3', 'p2', 'p1'],
    'openedAt beats older lastActivityAt/first-screen timestamps in the effective maximum');
  wsOpened.controller.abort();

  // Live incidental activity makes P3 newest in the merged cache; the
  // frozen snapshot must still seed a drag (no live-refresh jump).
  env.control.threadsByAgent.codex = rows.map((r) => (r.id === 't3' ? { ...r, updatedAt: iso(3600) } : r));
  env.sandbox.dispatchEvent(new CustomEvent('cmc:project-expand', { detail: { path: '/p3' } }));
  await flush();
  await waitFor(() => frames.some((f) => f.type === 'upsert'), 'incidental upsert');
  const drag = await env.rpc.call('/api', 'workspace/insertBefore', { workspaceId: 'p1', beforeWorkspaceId: 'p2' });
  assert.equal(drag.ok, true);
  assert.deepEqual([...drag.value.workspaceIds].map(String), ['p1', 'p2', 'p3'],
    'drag seeding used the frozen snapshot order, not live recency');
  ws.controller.abort();
});

test('settings-seeded re-read adopts the durable drag order and pushes one order frame', async () => {
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const env = makeSandbox({ storage, projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ws = await openStream(env, 'workspace/follow');
  const frames = [];
  pump(ws.iterator, frames);
  await waitFor(() => frames.some((f) => f.type === 'baseline'), 'baseline');
  assert.deepEqual([...frames.find((f) => f.type === 'baseline').value.items].map((v) => String(v.workspaceId)), ['p3', 'p2', 'p1'],
    'first baseline uses recency before the durable seed lands');

  // Simulate the durable mirror seeding a drag order saved on a previous
  // port (fresh localStorage): storage gains the key, then the seed event.
  storage.set('cmc.dsh.workspace-order', JSON.stringify(['p2', 'p1', 'p3']));
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:settings-seeded'));
  await waitFor(() => frames.some((f) => f.type === 'order'), 'seeded order frame');
  assert.deepEqual([...frames.find((f) => f.type === 'order').workspaceIds].map(String), ['p2', 'p1', 'p3'],
    'seeded drag order adopted and pushed to the live workspace stream');
  ws.controller.abort();
});

test('settings-seeded without manual order recovers opened stamps once; repeat/abnormal seed events leave the snapshot unchanged', async () => {
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const env = makeSandbox({ storage, projects: PROJECTS, threadsByAgent: { codex: codexRows() } });
  const ws = await openStream(env, 'workspace/follow');
  const frames = [];
  pump(ws.iterator, frames);
  await waitFor(() => frames.some((f) => f.type === 'baseline'), 'baseline');
  assert.deepEqual([...frames.find((f) => f.type === 'baseline').value.items].map((v) => String(v.workspaceId)), ['p3', 'p2', 'p1'],
    'baseline before seeding uses thread recency only');

  // Seeding lands recovered open stamps (no manual drag order): one
  // explicit replace correction puts the opened project first.
  storage.set('cmc.dsh.workspace-opened', JSON.stringify({ '/p1': Date.now() }));
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:settings-seeded'));
  await waitFor(() => frames.some((f) => f.type === 'replace'), 'seeded replace frame');
  const replace = frames.find((f) => f.type === 'replace');
  assert.deepEqual([...replace.value.items].map((v) => String(v.workspaceId)), ['p1', 'p3', 'p2'],
    'recovered openedAt wins the frozen snapshot after seeding');

  // Stale/repeated seeded event with identical payloads: no churn.
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:settings-seeded'));
  await tick(250);
  assert.equal(frames.filter((f) => f.type === 'replace').length, 1, 'repeat seeded event with unchanged payloads pushes nothing');

  // Abnormal payloads: corrupt JSON in both keys must not touch state.
  storage.set('cmc.dsh.workspace-opened', '{broken');
  storage.set('cmc.dsh.workspace-order', '{broken');
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:settings-seeded'));
  await tick(250);
  assert.equal(frames.filter((f) => f.type === 'replace').length, 1, 'corrupt seeded payloads push no replace');
  assert.ok(!frames.some((f) => f.type === 'order'), 'corrupt seeded payloads push no order frame');

  // Snapshot is still the seeded one: incidental live activity (P2 made
  // newest) does not reseat it; a drag seeds from the frozen order.
  env.control.threadsByAgent.codex = codexRows().map((r) => (r.id === 't2' ? { ...r, updatedAt: iso(3600) } : r));
  env.sandbox.dispatchEvent(new CustomEvent('cmc:project-expand', { detail: { path: '/p2' } }));
  await flush();
  await waitFor(() => frames.some((f) => f.type === 'upsert'), 'incidental upsert');
  const drag = await env.rpc.call('/api', 'workspace/insertBefore', { workspaceId: 'p3', beforeWorkspaceId: 'p1' });
  assert.equal(drag.ok, true);
  assert.deepEqual([...drag.value.workspaceIds].map(String), ['p3', 'p1', 'p2'],
    'snapshot unchanged by repeat/abnormal seeded events and live activity');
  ws.controller.abort();
});

test('client patch preserves server workspace order (no recency re-sort, no project move arrows added)', async (t) => {
  const patchSource = fs.readFileSync(path.join(here, 'patches', 'workspace-pagination.mjs'), 'utf8');
  assert.ok(patchSource.includes('const recentRootGroups = rootGroups;'), 'patch emits server-order passthrough');
  assert.ok(!patchSource.includes('data-cmc-project-move'), 'no project up/down arrow affordance added');
  // Behavior on a prepared-bundle copy: the emitted bundle must not carry
  // the recency re-sort (the sort string remains only as an upgrade anchor
  // for bundles patched before this change).
  const { applyWorkspacePaginationPatch } = await import('./patches/workspace-pagination.mjs');
  const prepared = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-workspace', 'lib', 'client.js');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-workspace-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, 'client.js');
  fs.copyFileSync(prepared, copy);
  applyWorkspacePaginationPatch({ id: '@deepseek-ai/dsh-client-ui-workspace' }, copy);
  const patched = fs.readFileSync(copy, 'utf8');
  assert.ok(patched.includes('const recentRootGroups = rootGroups;'), 'patched bundle keeps server order');
  assert.ok(!patched.includes('sort((a, b) => b.updatedAt - a.updatedAt)'), 'patched bundle no longer re-sorts by session updatedAt');
  const headingAt = patched.indexOf('const cmcSectionHeading =');
  assert.ok(headingAt >= 0, 'section heading present');
  const heading = patched.slice(headingAt, headingAt + 16000);
  assert.ok(heading.includes('draggable: true'), 'heading remains draggable');
  assert.ok(!heading.includes('data-cmc-section-move-up') && !heading.includes('data-cmc-section-move-down'), 'no section move buttons render');
  assert.ok(!heading.includes('children: "↑"') && !heading.includes('children: "↓"'), 'no arrow-button placeholders render');
  assert.ok(patched.includes('cmc.dsh.sidebar-sections'), 'expanded-state persistence key retained');
});
