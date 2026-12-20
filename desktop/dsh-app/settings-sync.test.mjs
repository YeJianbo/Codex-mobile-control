// Settings sync: renderer-local namespaces (ui-theme / locale /
// ui-settings / ui-chat performanceUsage) really read, write and persist
// through the durable settings-store IPC (not per-origin localStorage,
// which the preview server's temporary ports would lose); the sidebar
// nav-visible key mirrors through the same store; plugin inventory /
// enable-disable endpoints serve the preview scan's registration ids.
// Run: node --test desktop/dsh-app/settings-sync.test.mjs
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

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSandbox({ store = null, storageSeed = {}, pluginState = null, brandedStorage = false } = {}) {
  const listeners = new Map();
  const storage = new Map([['cmc.dsh.harness', 'codex'], ...Object.entries(storageSeed)]);
  // The durable doc main would hold in userData/dsh-settings.json. Shared
  // across sandboxes to simulate restarts on a different preview port
  // (fresh localStorage, same IPC store).
  const durable = store ?? { doc: null, writes: [] };
  const pluginCalls = [];
  const dshChat = {
    ticket: async () => ({ ticket: 't', port: 1, secure: false }),
    api: async (requestPath) => {
      if (requestPath === '/health') return { capabilities: [] };
      if (requestPath.startsWith('/api/models')) return { models: [], agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }] };
      if (requestPath.startsWith('/api/threads')) return { threads: [], hasMore: false };
      if (requestPath === '/api/projects') return { projects: [] };
      return {};
    },
    upload: async ({ kind }) => ({ id: `${kind}-x`, name: 'x', mime: 'application/octet-stream', size: 1 }),
    settingsStoreGet: async () => durable.doc ?? { namespaces: {}, disabledPlugins: [], localStorage: {} },
    settingsStoreSet: async (doc) => { durable.writes.push(JSON.parse(JSON.stringify(doc))); durable.doc = JSON.parse(JSON.stringify(doc)); return true; },
    pluginInventory: async () => pluginState,
    pluginSetEnabled: async (id, enabled) => { pluginCalls.push([id, enabled]); return { ok: true, applied: pluginState?.applied === true && !pluginState.disabledPlugins?.includes(id) ? false : pluginState?.applied === true }; },
  };
  class FakeNode {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this._listeners = {}; this._text = ''; this.id = ''; this.parent = null; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  }
  // Native-like Storage (opt-in): prototype methods brand-check the
  // receiver and throw "Illegal invocation" otherwise — binding the
  // prototype method to Storage.prototype (the old mirror wrapper)
  // therefore broke every localStorage/sessionStorage write in Electron,
  // while the plain-object double below cannot reproduce that failure.
  class FakeStorage {
    constructor(seed = []) { this._map = new Map(seed); }
    getItem(k) { if (!(this instanceof FakeStorage)) throw new TypeError('Illegal invocation'); return this._map.get(k) ?? null; }
    setItem(k, v) { if (!(this instanceof FakeStorage)) throw new TypeError('Illegal invocation'); this._map.set(k, String(v)); }
    removeItem(k) { if (!(this instanceof FakeStorage)) throw new TypeError('Illegal invocation'); this._map.delete(k); }
  }
  const brandedLocal = brandedStorage ? new FakeStorage([['cmc.dsh.harness', 'codex'], ...Object.entries(storageSeed)]) : null;
  const brandedSession = brandedStorage ? new FakeStorage() : null;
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
    localStorage: brandedLocal ?? { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    ...(brandedStorage ? { sessionStorage: brandedSession, Storage: FakeStorage } : {}),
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
  const rpcCall = (endpoint, request) => sandbox.__DSH_TRANSPORT__.rpc.call('/api', endpoint, { args: { request } }, undefined);
  return { sandbox, storage, sessionStorage: brandedSession, StorageClass: brandedStorage ? FakeStorage : null, durable, pluginCalls, rpcCall };
}

test('describe serves renderer-local namespaces with upstream bases; host namespaces stay absent', async () => {
  const env = makeSandbox();
  const described = await env.rpcCall('settings/describe', {});
  assert.equal(described.ok, true, JSON.stringify(described));
  const byNs = Object.fromEntries(described.value.namespaces.map((n) => [n.ns, n]));
  assert.equal(byNs['ui-theme'].value.preference, 'system');
  assert.equal(byNs['ui-theme'].value.fontSize, 14);
  assert.equal(byNs['ui-theme'].value.codeFontSize, 11);
  assert.equal(byNs['ui-theme'].value.terminalFontSize, 13);
  assert.equal(byNs['locale'].value.preference, undefined, 'locale absence delegates to the browser');
  assert.equal(byNs['ui-settings'].value.enabled, true, 'new installs enable developer tools');
  assert.equal(byNs['ui-chat'].value.performanceUsage, 'detailed');
  assert.equal(byNs['ui-chat'].value.foldedReplies, 'final');
  for (const hostNs of ['agent-loop', 'bash-sandbox', 'pwsh-sandbox', 'subagent', 'web', 'web-search-deepseek', 'session-log-deepseek', 'llm-pi-ai', 'llm-deepseek', 'ui-settings-account']) {
    assert.equal(byNs[hostNs], undefined, `${hostNs} must stay absent (no renderer consumer / no backend)`);
  }
  const hostMutate = await env.rpcCall('settings/mutate', { namespace: 'agent-loop', ops: [{ op: 'set', path: ['maxParallelToolCalls'], value: 4 }] });
  assert.equal(hostMutate.ok, false, 'host-executed namespace refuses local writes');
});

test('theme/locale/developer-tools mutate validates, fences revisions, and unsets', async () => {
  const env = makeSandbox();
  const described = await env.rpcCall('settings/describe', {});
  const theme = described.value.namespaces.find((n) => n.ns === 'ui-theme');
  const okMutate = await env.rpcCall('settings/mutate', { namespace: 'ui-theme', ops: [{ op: 'set', path: ['preference'], value: 'dark' }, { op: 'set', path: ['fontSize'], value: 18 }], expectedRevision: theme.revision });
  assert.equal(okMutate.ok, true, JSON.stringify(okMutate));
  assert.equal(okMutate.value.value.preference, 'dark');
  assert.equal(okMutate.value.value.fontSize, 18);
  assert.equal(okMutate.value.revision, theme.revision + 1);
  const conflict = await env.rpcCall('settings/mutate', { namespace: 'ui-theme', ops: [{ op: 'set', path: ['preference'], value: 'light' }], expectedRevision: theme.revision });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'settings/conflict');
  const badEnum = await env.rpcCall('settings/mutate', { namespace: 'ui-theme', ops: [{ op: 'set', path: ['preference'], value: 'sepia' }] });
  assert.equal(badEnum.ok, false, 'unknown theme preference rejected');
  const badRange = await env.rpcCall('settings/mutate', { namespace: 'ui-theme', ops: [{ op: 'set', path: ['fontSize'], value: 99 }] });
  assert.equal(badRange.ok, false, 'font size outside the role range rejected');

  const localeSet = await env.rpcCall('settings/mutate', { namespace: 'locale', ops: [{ op: 'set', path: ['preference'], value: 'ja' }] });
  assert.equal(localeSet.ok, true, JSON.stringify(localeSet));
  assert.equal(localeSet.value.value.preference, 'ja');
  const localeBad = await env.rpcCall('settings/mutate', { namespace: 'locale', ops: [{ op: 'set', path: ['preference'], value: 'not a locale!' }] });
  assert.equal(localeBad.ok, false, 'malformed locale id rejected');
  const localeUnset = await env.rpcCall('settings/mutate', { namespace: 'locale', ops: [{ op: 'unset', path: ['preference'] }] });
  assert.equal(localeUnset.ok, true, JSON.stringify(localeUnset));
  assert.equal(localeUnset.value.value.preference, undefined, 'unset returns to browser delegation');
  assert.equal(localeUnset.value.user.preference, undefined);

  const devSet = await env.rpcCall('settings/mutate', { namespace: 'ui-settings', ops: [{ op: 'set', path: ['enabled'], value: false }] });
  assert.equal(devSet.ok, true, JSON.stringify(devSet));
  assert.equal(devSet.value.value.enabled, false);
  const devBad = await env.rpcCall('settings/mutate', { namespace: 'ui-settings', ops: [{ op: 'set', path: ['enabled'], value: 'yes' }] });
  assert.equal(devBad.ok, false, 'non-boolean developer-tools value rejected');
});

test('settings persist through the IPC store across a restart with fresh localStorage', async () => {
  const store = { doc: null, writes: [] };
  const first = makeSandbox({ store });
  const themeSet = await first.rpcCall('settings/mutate', { namespace: 'ui-theme', ops: [{ op: 'set', path: ['preference'], value: 'dark' }] });
  assert.equal(themeSet.ok, true, JSON.stringify(themeSet));
  const chatSet = await first.rpcCall('settings/mutate', { namespace: 'ui-chat', ops: [{ op: 'set', path: ['performanceUsage'], value: 'compact' }] });
  assert.equal(chatSet.ok, true, JSON.stringify(chatSet));
  assert.ok(store.writes.length >= 2, 'each mutate persisted through the IPC store before answering');
  assert.equal(store.doc.namespaces['ui-theme'].value.preference, 'dark');

  // New port, new origin storage: only the IPC doc carries over.
  const second = makeSandbox({ store });
  const described = await second.rpcCall('settings/describe', {});
  const byNs = Object.fromEntries(described.value.namespaces.map((n) => [n.ns, n]));
  assert.equal(byNs['ui-theme'].value.preference, 'dark', 'theme survives restart/port change');
  assert.equal(byNs['ui-chat'].value.performanceUsage, 'compact', 'chat usage survives restart/port change');
  assert.equal(byNs['ui-chat'].value.foldedReplies, 'final', 'unset fields keep deployment base');
});

test('sidebar nav-visible mirrors localStorage through the durable store', async () => {
  const store = { doc: { namespaces: {}, disabledPlugins: [], localStorage: { 'cmc.dsh.sidebar-nav-visible': '["cmc-usage"]' } }, writes: [] };
  const env = makeSandbox({ store });
  await tick(80);
  assert.equal(env.storage.get('cmc.dsh.sidebar-nav-visible'), '["cmc-usage"]', 'durable value seeds localStorage before the sidebar reads it');
  env.sandbox.localStorage.setItem('cmc.dsh.sidebar-nav-visible', '["cmc-activity"]');
  await tick(80);
  const last = store.writes.at(-1);
  assert.ok(last, 'mirror write persisted through the settings-store IPC');
  assert.equal(last.localStorage['cmc.dsh.sidebar-nav-visible'], '["cmc-activity"]');
  // Restart on a new port: fresh localStorage, same durable doc.
  const restarted = makeSandbox({ store });
  await tick(80);
  assert.equal(restarted.storage.get('cmc.dsh.sidebar-nav-visible'), '["cmc-activity"]', 'nav-visible survives restart/port change');
});

test('sidebar native panel keys mirror through the durable store (unpinned list, fixed panel, native more)', async () => {
  const seeded = {
    'cmc.dsh.sidebar-panels-unpinned': '["qqbot"]',
    'cmc.dsh.sidebar-fixed-panel-visible': '0',
    'cmc.dsh.sidebar-native-more-visible': '0',
  };
  const store = { doc: { namespaces: {}, disabledPlugins: [], localStorage: { ...seeded } }, writes: [] };
  const env = makeSandbox({ store });
  await tick(80);
  for (const [key, value] of Object.entries(seeded)) {
    assert.equal(env.storage.get(key), value, `${key} durable value seeds localStorage before the sidebar reads it`);
  }
  env.sandbox.localStorage.setItem('cmc.dsh.sidebar-panels-unpinned', '["qqbot","schedules"]');
  env.sandbox.localStorage.setItem('cmc.dsh.sidebar-fixed-panel-visible', '1');
  env.sandbox.localStorage.setItem('cmc.dsh.sidebar-native-more-visible', '1');
  await tick(80);
  const last = store.writes.at(-1);
  assert.ok(last, 'native-panel mirror writes persisted through the settings-store IPC');
  assert.equal(last.localStorage['cmc.dsh.sidebar-panels-unpinned'], '["qqbot","schedules"]');
  assert.equal(last.localStorage['cmc.dsh.sidebar-fixed-panel-visible'], '1');
  assert.equal(last.localStorage['cmc.dsh.sidebar-native-more-visible'], '1');
  // Restart on a new port: fresh localStorage, same durable doc.
  const restarted = makeSandbox({ store });
  await tick(80);
  assert.equal(restarted.storage.get('cmc.dsh.sidebar-panels-unpinned'), '["qqbot","schedules"]', 'unpinned list survives restart/port change');
  assert.equal(restarted.storage.get('cmc.dsh.sidebar-fixed-panel-visible'), '1', 'fixed panel visibility survives restart/port change');
  assert.equal(restarted.storage.get('cmc.dsh.sidebar-native-more-visible'), '1', 'native more visibility survives restart/port change');
});

test('bot display-names mirror through the same durable queue; seeded event fires for cold-start readers', async () => {
  const store = { doc: { namespaces: {}, disabledPlugins: [], localStorage: { 'cmc.dsh.bot-display-names': '{"codex":"阿平"}' } }, writes: [] };
  const env = makeSandbox({ store });
  let seededEvents = 0;
  env.sandbox.addEventListener('cmc:settings-seeded', () => { seededEvents++; });
  await tick(80);
  assert.equal(env.storage.get('cmc.dsh.bot-display-names'), '{"codex":"阿平"}', 'durable bot names seed localStorage');
  assert.ok(seededEvents >= 1, 'seeding completion should dispatch cmc:settings-seeded for cold-start readers');
  env.sandbox.localStorage.setItem('cmc.dsh.bot-display-names', '{"codex":"新名"}');
  await tick(80);
  const last = store.writes.at(-1);
  assert.ok(last, 'bot-name mirror write persisted through the settings-store IPC');
  assert.equal(last.localStorage['cmc.dsh.bot-display-names'], '{"codex":"新名"}');
  // Same serialized queue/doc as nav-visible: a nav write must not drop bot names.
  env.sandbox.localStorage.setItem('cmc.dsh.sidebar-nav-visible', '["cmc-usage"]');
  await tick(80);
  assert.equal(store.writes.at(-1).localStorage['cmc.dsh.bot-display-names'], '{"codex":"新名"}', 'nav write must not drop bot names from the doc');
  assert.equal(store.writes.at(-1).localStorage['cmc.dsh.sidebar-nav-visible'], '["cmc-usage"]');
  const restarted = makeSandbox({ store });
  await tick(80);
  assert.equal(restarted.storage.get('cmc.dsh.bot-display-names'), '{"codex":"新名"}', 'bot names survive restart/port change');
});

test('workspace drag order mirrors through the durable store across restart/port change', async () => {
  const store = { doc: { namespaces: {}, disabledPlugins: [], localStorage: { 'cmc.dsh.workspace-order': '["p2","p1","p3"]' } }, writes: [] };
  const env = makeSandbox({ store });
  await tick(80);
  assert.equal(env.storage.get('cmc.dsh.workspace-order'), '["p2","p1","p3"]', 'durable drag order seeds localStorage before the adapter reads it');
  env.sandbox.localStorage.setItem('cmc.dsh.workspace-order', '["p1","p2","p3"]');
  await tick(80);
  const last = store.writes.at(-1);
  assert.ok(last, 'drag write persisted through the settings-store IPC');
  assert.equal(last.localStorage['cmc.dsh.workspace-order'], '["p1","p2","p3"]');
  // Restart on a new port: fresh localStorage, same durable doc.
  const restarted = makeSandbox({ store });
  await tick(80);
  assert.equal(restarted.storage.get('cmc.dsh.workspace-order'), '["p1","p2","p3"]', 'drag order survives restart/port change');
});

test('sidebar section order mirrors through the durable store across restart/port change', async () => {
  const store = { doc: { namespaces: {}, disabledPlugins: [], localStorage: { 'cmc.dsh.sidebar-section-order': '["recent","pinned","active","projects"]' } }, writes: [] };
  const env = makeSandbox({ store });
  await tick(80);
  assert.equal(env.storage.get('cmc.dsh.sidebar-section-order'), '["recent","pinned","active","projects"]', 'durable section order seeds localStorage before the workspace reads it');
  env.sandbox.localStorage.setItem('cmc.dsh.sidebar-section-order', '["active","projects","pinned","recent"]');
  await tick(80);
  const last = store.writes.at(-1);
  assert.ok(last, 'section-order write persisted through the settings-store IPC');
  assert.equal(last.localStorage['cmc.dsh.sidebar-section-order'], '["active","projects","pinned","recent"]');
  // Restart on a new port: fresh localStorage, same durable doc.
  const restarted = makeSandbox({ store });
  await tick(80);
  assert.equal(restarted.storage.get('cmc.dsh.sidebar-section-order'), '["active","projects","pinned","recent"]', 'section order survives restart/port change');
});

test('native-like Storage prototype: caller receiver reaches the original method; only localStorage mirrors', async () => {
  const store = { doc: { namespaces: {}, disabledPlugins: [], localStorage: { 'cmc.dsh.bot-display-names': '{"codex":"阿平"}' } }, writes: [] };
  const env = makeSandbox({ store, brandedStorage: true });
  await tick(80);
  assert.equal(env.sandbox.localStorage.getItem('cmc.dsh.bot-display-names'), '{"codex":"阿平"}', 'durable bot names seed branded localStorage');
  // Non-mirrored key (harness switch catalog): the .bind(Storage.prototype)
  // wrapper threw "Illegal invocation" here and left the catalog null.
  env.sandbox.localStorage.setItem('cmc.dsh.harness.catalog', '{"current":"pi"}');
  assert.equal(env.sandbox.localStorage.getItem('cmc.dsh.harness.catalog'), '{"current":"pi"}', 'plain localStorage writes keep working through the prototype wrapper');
  // Mirrored Bot key on the localStorage receiver persists.
  env.sandbox.localStorage.setItem('cmc.dsh.bot-display-names', '{"codex":"新名"}');
  await tick(80);
  assert.equal(store.writes.at(-1).localStorage['cmc.dsh.bot-display-names'], '{"codex":"新名"}', 'Bot names mirror from the localStorage receiver');
  // sessionStorage shares the prototype: its writes/removals succeed
  // locally but must never mirror into (or pollute) the durable doc.
  env.sandbox.sessionStorage.setItem('cmc.dsh.bot-display-names', '{"codex":"会话名"}');
  env.sandbox.sessionStorage.setItem('cmc.dsh.harness.catalog', '{"current":"agy"}');
  await tick(80);
  assert.equal(env.sandbox.sessionStorage.getItem('cmc.dsh.bot-display-names'), '{"codex":"会话名"}', 'sessionStorage writes keep working');
  assert.equal(store.doc.localStorage['cmc.dsh.bot-display-names'], '{"codex":"新名"}', 'sessionStorage write must not overwrite the mirrored Bot names');
  env.sandbox.sessionStorage.removeItem('cmc.dsh.bot-display-names');
  await tick(80);
  assert.equal(store.doc.localStorage['cmc.dsh.bot-display-names'], '{"codex":"新名"}', 'sessionStorage removal must not drop the mirrored Bot names');
  // removeItem on the localStorage receiver mirrors the deletion.
  env.sandbox.localStorage.removeItem('cmc.dsh.bot-display-names');
  await tick(80);
  assert.equal(env.sandbox.localStorage.getItem('cmc.dsh.bot-display-names'), null);
  assert.equal(store.writes.at(-1).localStorage['cmc.dsh.bot-display-names'], undefined, 'localStorage removal mirrors');
  // Explicit prototype calls forward the receiver too, and sidebar-nav mirrors from localStorage.
  env.StorageClass.prototype.setItem.call(env.sandbox.localStorage, 'cmc.dsh.sidebar-nav-visible', '["cmc-usage"]');
  await tick(80);
  assert.equal(store.writes.at(-1).localStorage['cmc.dsh.sidebar-nav-visible'], '["cmc-usage"]', 'nav-visible mirrors via explicit localStorage receiver');
});

test('plugin inventory and enable/disable ride the preview scan registration ids', async () => {
  const pluginState = {
    packages: ['@deepseek-ai/dsh-client-modules', '@cmc/huddle', 'alias-pkg'],
    disabledPlugins: ['@cmc/huddle'],
    applied: false,
  };
  const env = makeSandbox({ pluginState });
  const inventory = await env.rpcCall('pluginInventory/list', {});
  assert.equal(inventory.ok, true, JSON.stringify(inventory));
  assert.equal(inventory.value.managementAvailable, true);
  const huddle = inventory.value.entries.find((e) => e.entryId === '@cmc/huddle');
  assert.equal(huddle.moduleName, '@cmc/huddle');
  assert.equal(huddle.enabled, false);
  assert.equal(huddle.fiberPhase, null);

  const plugins = await env.rpcCall('pluginManager/listPlugins', {});
  assert.equal(plugins.ok, true, JSON.stringify(plugins));
  const bootstrap = plugins.value.find((e) => e.entryId === '@deepseek-ai/dsh-client-modules');
  assert.equal(bootstrap.readOnlyReason, 'unaddressable', 'loader bootstrap is read-only');
  const alias = plugins.value.find((e) => e.entryId === 'alias-pkg');
  assert.equal(alias.patchId, 'alias-pkg', 'toggleable rows carry their registration id as patchId');

  const bundles = await env.rpcCall('pluginManager/listBundles', {});
  assert.equal(bundles.ok, true, JSON.stringify(bundles));
  const bundle = bundles.value.find((b) => b.name === '@cmc/huddle');
  assert.equal(bundle.enabled, false);
  assert.equal(bundle.installed, true);
  assert.equal(bundle.removable, false, 'install/remove/update stay unimplemented, never offered');
  assert.equal(bundle.rows[0].entryId, '@cmc/huddle');

  const enable = await env.rpcCall('pluginManager/setPluginEnabled', { id: '@cmc/huddle', enabled: true });
  assert.equal(enable.ok, true, JSON.stringify(enable));
  assert.equal(enable.value.changed, true);
  assert.equal(enable.value.application, 'restart-required', 'graph unchanged this boot is reported, not faked as applied');
  assert.equal(enable.value.restartReason, 'no-hmr');
  assert.deepEqual(env.pluginCalls, [['@cmc/huddle', true]]);

  const unknown = await env.rpcCall('pluginManager/setPluginEnabled', { id: '@nope/missing', enabled: true });
  assert.equal(unknown.ok, true, JSON.stringify(unknown));
  assert.equal(unknown.value.application, 'failed');
  assert.equal(unknown.value.error.code, 'unknown-plugin');

  const boot = await env.rpcCall('pluginManager/setPluginEnabled', { id: '@deepseek-ai/dsh-client-modules', enabled: false });
  assert.equal(boot.value.application, 'failed');
  assert.equal(boot.value.error.code, 'unaddressable');

  const badShape = await env.rpcCall('pluginManager/setPluginEnabled', { id: '@cmc/huddle', enabled: 'yes' });
  assert.equal(badShape.value.application, 'failed');
  assert.equal(badShape.value.error.code, 'invalid-spec');
});
