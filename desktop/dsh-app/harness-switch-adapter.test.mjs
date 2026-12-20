// Targeted regression for harness-switch sidebar presentation:
// switching scope must not blank the sidebar while the target page is
// still loading. Other-scope summary removals are deferred until the new
// page is ready, then removals + additions + workspace replace go out
// back-to-back. Bundles the adapter to memory (write:false) so the
// shared gateway-transport.js is never rewritten by this test.
// Run: node --test desktop/dsh-app/harness-switch-adapter.test.mjs
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (predicate()) return; await tick(10); }
  assert.fail('timed out waiting for ' + label);
}

function makeEnv() {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', 'codex']]);
  const now = '2026-01-01T00:00:00.000Z';
  const codexRow = { id: 'sess-codex-1', title: 'Codex Session', harness: 'codex', projectPath: 'F:\\fixture-a', status: 'idle', createdAt: now, updatedAt: now, pinnedIndex: 1 };
  const piRow = { id: 'sess-pi-1', title: 'Pi Session', harness: 'pi', projectPath: 'F:\\fixture-b', status: 'idle', createdAt: now, updatedAt: now };
  let releasePi;
  const piGate = new Promise((resolve) => { releasePi = resolve; });
  // Mutable authoritative thread settings (GET events `settings`) for the
  // model-sync regression: tests move this the way Android/official Codex
  // model switches move the server-side thread settings.
  const threadSettings = { model: 'gpt-6.3-astra', effort: 'medium', actualModel: '' };
  const sockets = [];
  const dshChat = {
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (method, requestPath) => {
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/models')) return {
        models: [
          { model: 'gpt-fixture', harness: 'codex', available: true },
          { model: 'gpt-6.3-astra', harness: 'codex', available: true },
          { model: 'gpt-6.2-sol', harness: 'codex', available: true },
          { model: 'pi::fixture-1', harness: 'pi', available: true },
        ],
        backends: [
          { agent: 'codex', name: 'Codex', installed: true, available: true },
          { agent: 'pi', name: 'Pi', installed: true, available: true },
        ],
        pending: [], source: 'fixture',
      };
      if (requestPath === '/api/sidebar/pins') return { pinned: [codexRow.id] };
      if (/^\/api\/threads\/[^/]+\/events\?/.test(requestPath)) {
        return { events: [], hasMore: false, settings: { ...threadSettings } };
      }
      if (requestPath === '/api/projects') return { projects: [
        { id: 'proj-a', name: 'fixture-a', path: 'F:\\fixture-a' },
        { id: 'proj-b', name: 'fixture-b', path: 'F:\\fixture-b' },
      ] };
      if (requestPath.startsWith('/api/threads')) {
        const agent = new URLSearchParams(requestPath.split('?')[1] || '').get('agent') || '';
        if (agent === 'pi') {
          await piGate;
          return { threads: [piRow], hasMore: false, sidebarRevision: 'fixture-pi' };
        }
        return { threads: [codexRow], hasMore: false, sidebarRevision: 'fixture-codex' };
      }
      return {};
    },
    previewFileGrant: async () => ({ ok: false }),
    upload: async ({ kind }) => ({ id: `${kind}-${crypto.randomUUID()}`, name: 'x', mime: 'application/octet-stream', size: 1 }),
    localCodexEnter: async () => ({ ok: false, code: 'codex-local/not-installed', message: 'not installed' }),
    localCodexExit: async () => ({ ok: true, value: {} }),
    localCodexCall: async () => ({ ok: false, code: 'codex-local/test', message: 'not used' }),
    localAgentEnter: async () => ({ ok: false, code: 'agent-local/not-installed', message: 'not installed' }),
    localAgentExit: async () => ({ ok: true, value: {} }),
    localAgentCall: async () => ({ ok: false, code: 'agent-local/test', message: 'not used' }),
    onLocalCodexEvent: () => () => {},
    onLocalAgentEvent: () => () => {},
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
    constructor() { this.readyState = 1; sockets.push(this); queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) })); }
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
  return {
    sandbox, rpc: sandbox.__DSH_TRANSPORT__.rpc, codexRow, piRow,
    releasePi: () => releasePi(),
    threadSettings,
    sockets,
    emitGateway: (event) => { sockets.at(-1)?.onmessage?.({ data: JSON.stringify(event) }); },
  };
}

function collect(rpc, endpoint, payload, signal) {
  const frames = [];
  const iter = rpc.open('/api', endpoint, payload, signal)[Symbol.asyncIterator]();
  const reader = (async () => {
    try { for (;;) { const n = await iter.next(); if (n.done) break; frames.push(n.value); } } catch {}
  })();
  return { frames, iter, reader };
}

test('harness switch defers other-scope removals until the new page is ready, then swaps atomically', async () => {
  const env = makeEnv();
  const eventsAbort = new AbortController();
  const events = collect(env.rpc, '$events', {}, eventsAbort.signal);
  const wsAbort = new AbortController();
  const ws = collect(env.rpc, 'workspace/follow', {}, wsAbort.signal);
  try {
    await waitFor(() => events.frames.some((f) => f.type === 'emit' && f.event === 'api-session/added' && f.args?.[0]?.sessionId === env.codexRow.id), 'codex session announced');
    await waitFor(() => ws.frames.some((f) => f.type === 'baseline'), 'workspace baseline');
    const removedBefore = events.frames.filter((f) => f.event === 'api-session/removed').length;

    env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'pi' } }));
    await tick(400);
    // Pi page still gated: no removal of the codex summary may have been
    // emitted yet (that early removal blanked the sidebar for the fetch).
    assert.equal(events.frames.filter((f) => f.event === 'api-session/removed' && f.args?.[0] === env.codexRow.id).length, 0, 'no removal while pi page is pending');

    env.releasePi();
    await waitFor(() => events.frames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === env.piRow.id), 'pi session announced after release');
    const removedIdx = events.frames.findIndex((f) => f.event === 'api-session/removed' && f.args?.[0] === env.codexRow.id);
    const addedIdx = events.frames.findIndex((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === env.piRow.id);
    assert.ok(removedIdx >= 0, 'codex summary removed after pi page landed');
    assert.ok(addedIdx > removedIdx, 'removal precedes pi addition in the same swap');
    await waitFor(() => ws.frames.filter((f) => f.type === 'replace').length >= 1, 'workspace replace after swap');
    const replace = ws.frames.filter((f) => f.type === 'replace').at(-1);
    const itemPaths = (replace?.value?.items || []).map((i) => i.path);
    assert.ok(itemPaths.some((p) => String(p).includes('fixture-b')), 'replacement snapshot carries the pi project');
  } finally {
    wsAbort.abort();
    eventsAbort.abort();
    await Promise.race([Promise.allSettled([events.reader, ws.reader]), tick(1500)]);
    void events.iter.return?.();
    void ws.iter.return?.();
  }
});

function latestModelSelection(frames, sessionId) {
  let found;
  for (const frame of frames) {
    for (const change of frame?.changes || []) {
      if (change.key === 'modelSelection' && frame.sessionId === sessionId) found = change.val;
    }
  }
  return found;
}

test('model sync: remote turn/model.changed/reconnect update the open session actual model without clobbering a fresh local pick', async () => {
  const env = makeEnv();
  const id = env.codexRow.id;
  const eventsAbort = new AbortController();
  const events = collect(env.rpc, '$events', {}, eventsAbort.signal);
  const controlAbort = new AbortController();
  const control = collect(env.rpc, 'session/control', {}, controlAbort.signal);
  const followAbort = new AbortController();
  const follow = collect(env.rpc, 'session/follow', { args: { request: { address: { sessionId: id } } } }, followAbort.signal);
  const future = (ms) => new Date(Date.now() + ms).toISOString();
  const pick = async (model, reasoningEffort) => {
    const result = await env.rpc.call('/api', 'session/selectModel', {
      args: { sessionId: id, provider: 'codex', model, reasoningEffort },
    });
    assert.ok(JSON.stringify(result).includes(model), 'selectModel should succeed: ' + JSON.stringify(result));
  };
  try {
    // Opened session seeds lastUsed from authoritative thread settings.
    await waitFor(() => latestModelSelection(control.frames, id)?.lastUsed?.model === 'gpt-6.3-astra' && latestModelSelection(control.frames, id)?.lastUsed?.reasoningEffort === 'medium', 'seeded lastUsed astra/medium');

    // Explicit local next-turn pick (uncommitted), echoing the current actual.
    await pick('gpt-6.3-astra', 'medium');
    await waitFor(() => latestModelSelection(control.frames, id)?.next?.model === 'gpt-6.3-astra', 'next becomes the local pick');

    // Android/official side switches the thread settings and starts a turn:
    // settings now say sol/high and turn.started arrives (no model fields).
    // The stale next must not keep shadowing the actual running model.
    env.threadSettings.model = 'gpt-6.2-sol';
    env.threadSettings.effort = 'high';
    env.emitGateway({ type: 'turn.started', threadId: id, turnId: 'turn-remote-1', createdAt: future(60000) });
    await waitFor(() => latestModelSelection(control.frames, id)?.lastUsed?.model === 'gpt-6.2-sol' && latestModelSelection(control.frames, id)?.lastUsed?.reasoningEffort === 'high', 'remote turn syncs lastUsed to sol/high');
    await waitFor(() => !latestModelSelection(control.frames, id)?.next, 'stale next cleared once actual moved');

    // Reverse switch back: astra/medium running again.
    env.threadSettings.model = 'gpt-6.3-astra';
    env.threadSettings.effort = 'medium';
    env.emitGateway({ type: 'turn.started', threadId: id, turnId: 'turn-remote-2', createdAt: future(120000) });
    await waitFor(() => latestModelSelection(control.frames, id)?.lastUsed?.model === 'gpt-6.3-astra' && latestModelSelection(control.frames, id)?.lastUsed?.reasoningEffort === 'medium', 'reverse switch syncs lastUsed back to astra/medium');

    // Fresh explicit local pick survives a sync dated BEFORE the pick
    // (stale catch-up must not overwrite the uncommitted choice).
    await pick('gpt-6.2-sol', 'high');
    await waitFor(() => latestModelSelection(control.frames, id)?.next?.model === 'gpt-6.2-sol', 'fresh local pick recorded');
    env.emitGateway({ type: 'turn.started', threadId: id, turnId: 'turn-remote-3', createdAt: new Date(Date.now() - 60000).toISOString() });
    await tick(600);
    assert.equal(latestModelSelection(control.frames, id)?.next?.model, 'gpt-6.2-sol', 'fresh uncommitted pick preserved');
    assert.equal(latestModelSelection(control.frames, id)?.lastUsed?.model, 'gpt-6.3-astra', 'actual stays authoritative');

    // model.changed to the picked model consumes the pick and moves actual.
    env.threadSettings.model = 'gpt-6.2-sol';
    env.threadSettings.effort = 'high';
    env.emitGateway({ type: 'model.changed', threadId: id, toModel: 'gpt-6.2-sol', toEffort: 'high', createdAt: future(180000) });
    await waitFor(() => latestModelSelection(control.frames, id)?.lastUsed?.model === 'gpt-6.2-sol' && !latestModelSelection(control.frames, id)?.next, 'model.changed consumes pick and moves actual');

    // Reconnect: settings moved while down (astra/low); the 'connected'
    // resync for followed sessions must land it without a remount.
    env.threadSettings.model = 'gpt-6.3-astra';
    env.threadSettings.effort = 'low';
    const socket = env.sockets.at(-1);
    assert.ok(socket?.onclose, 'captured gateway socket');
    socket.onclose({ code: 1006, reason: 'test drop' });
    await waitFor(() => latestModelSelection(control.frames, id)?.lastUsed?.model === 'gpt-6.3-astra' && latestModelSelection(control.frames, id)?.lastUsed?.reasoningEffort === 'low', 'reconnect syncs settings astra/low');

    // Isolation: no modelSelection projection ever lands on another session.
    assert.equal(latestModelSelection(control.frames, env.piRow.id), undefined);
  } finally {
    followAbort.abort();
    controlAbort.abort();
    eventsAbort.abort();
    await Promise.race([Promise.allSettled([events.reader, control.reader, follow.reader]), tick(1500)]);
    void events.iter.return?.();
    void control.iter.return?.();
    void follow.iter.return?.();
  }
});
