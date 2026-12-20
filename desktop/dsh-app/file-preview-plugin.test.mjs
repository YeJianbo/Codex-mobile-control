// @cmc/file-preview 无头验证：扫描/拓扑、preview-server 服务、
// 原生 openResource 地址构造（cwd 内相对化 / cwd 外绝对保留 / workingDirectory
// 投影兜底 / 行号）、无效路径与无挂载会话的同步拒绝，以及
// gateway-adapter 中继只派发事件、transport 产物不再含自制面板。
// 字节授权仍由既有 workspaceFiles/read RPC 测试覆盖
// （local-codex-adapter.test.mjs 的 DSH workspace text preview 用例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { scanPackages, buildGraph, startPreviewServer } from './preview-server.mjs';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');
const installedClient = path.join(pluginsLib, '@cmc__file-preview', 'lib', 'client.js');
const sourceClient = path.join(here, 'plugins-src', '@cmc', 'file-preview', 'lib', 'client.js');
const attachmentsTs = fs.readFileSync(path.join(here, 'adapter', 'attachments.ts'), 'utf8');
const transportJs = fs.readFileSync(path.join(here, 'gateway-transport.js'), 'utf8');

test('scanPackages/buildGraph 收录 @cmc/file-preview 且声明服务依赖', () => {
  const packages = scanPackages([pluginsLib]);
  const fp = packages.find((p) => p.id === '@cmc/file-preview');
  assert.ok(fp, 'scanPackages 应发现 @cmc/file-preview');
  // 启动图为扫描序；服务可用性由导出 inject 在 apply 时由 Cordis 保证，
  // 这里只断言包声明的插件依赖齐全（缺一会被 pruneUnsatisfiablePlugins 剔除）。
  assert.deepEqual(fp.decl.inject, [
    '@deepseek-ai/dsh-client-ui-sidebar-right',
    '@deepseek-ai/dsh-api-session-controller',
  ]);
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  for (const id of ['@cmc/file-preview', '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-api-session-controller']) {
    assert.ok(ids.includes(id), id);
  }
});

test('plugins-lib 安装副本与 plugins-src 源一致', () => {
  assert.equal(fs.readFileSync(installedClient, 'utf8'), fs.readFileSync(sourceClient, 'utf8'));
});

test('preview-server 服务启动图与插件包', async (t) => {
  const started = await startPreviewServer({
    distDir: path.join(here, 'dist'),
    roots: [pluginsLib],
    transportPath: path.join(here, 'gateway-transport.js'),
    port: 0,
  });
  t.after(() => started.close());
  const index = await (await fetch(started.url)).text();
  assert.ok(index.includes('@cmc/file-preview'), 'boot graph 应包含插件');
  const entry = started.graph.entries.find((e) => e.id === '@cmc/file-preview');
  const bundle = await fetch(new URL(entry.url, started.url));
  assert.equal(bundle.status, 200);
  const body = await bundle.text();
  assert.ok(body.includes('cmc:open-file-preview'));
  assert.ok(body.includes('dsh-resource://file/'));
  assert.ok(body.includes('openResource'));
});

function loadPlugin(env = {}) {
  const listeners = new Map();
  class CustomEventFake {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  }
  const sandbox = {
    console,
    encodeURIComponent, decodeURIComponent, JSON, Date, Math, Number, String, Array, Object, Promise, Error, Set, Map,
    CustomEvent: CustomEventFake,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  sandbox.removeEventListener = (type, fn) => { listeners.get(type)?.delete(fn); };
  sandbox.dispatchEvent = (event) => {
    for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
    return true;
  };
  let registration;
  sandbox.__ModuleLoader__ = { load: (reg) => { registration = reg; } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(sourceClient, 'utf8'), sandbox, { filename: 'file-preview-client.js' });
  assert.ok(registration, '插件应通过 __ModuleLoader__ 注册');
  const mod = registration.factory(() => ({}));
  const calls = [];
  const acks = [];
  sandbox.addEventListener('cmc:open-file-preview-ack', (e) => acks.push(e.detail));
  const sessionId = env.sessionId === undefined ? 'sess-1' : env.sessionId;
  const ctx = {
    sidebarRight: {
      mounted: { getSnapshot: () => sessionId || undefined },
      openResource: (address, options) => { calls.push({ address, options }); },
    },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: { cwd: env.cwd } } }) },
      binding: () => env.binding,
    },
    effect: (fn) => { fn(); return () => {}; },
  };
  mod.apply(ctx);
  const open = (detail) => {
    const before = acks.length;
    sandbox.dispatchEvent(new sandbox.CustomEvent('cmc:open-file-preview', { detail }));
    return acks.length > before ? acks[acks.length - 1] : undefined;
  };
  return { mod, calls, acks, open, sandbox };
}

test('cwd 内绝对路径相对化后走原生 openResource', () => {
  const env = loadPlugin({ cwd: 'F:\\proj' });
  const ack = env.open({ path: 'F:\\proj\\docs\\note.md', requestId: 'r1' });
  assert.equal(ack.ok, true);
  assert.equal(ack.requestId, 'r1');
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].address, 'dsh-resource://file/session/sess-1/docs/note.md');
  assert.equal(env.calls[0].options, undefined);
});

test('cwd 外绝对路径保留绝对地址，空格分段被编码', () => {
  const env = loadPlugin({ cwd: 'F:\\proj' });
  const ack = env.open({ path: 'F:\\other\\my note.md' });
  assert.equal(ack.ok, true);
  assert.equal(env.calls[0].address, 'dsh-resource://file/session/sess-1/F:/other/my%20note.md');
});

test('相对路径经 workingDirectory 投影解析后相对化', () => {
  const env = loadPlugin({
    cwd: 'F:\\proj',
    binding: { session: { projections: { faceOf: () => ({ getSnapshot: () => 'F:\\proj' }) } } },
  });
  const ack = env.open({ path: 'docs\\note.md' });
  assert.equal(ack.ok, true);
  assert.equal(env.calls[0].address, 'dsh-resource://file/session/sess-1/docs/note.md');
});

test('行号透传 params，无效行号不带 options', () => {
  const env = loadPlugin({ cwd: 'F:\\proj' });
  assert.equal(env.open({ path: 'F:\\proj\\a.md', line: 7 }).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(env.calls[0].options)), { params: { line: 7 } });
  assert.equal(env.open({ path: 'F:\\proj\\a.md', line: 0 }).ok, true);
  assert.equal(env.calls[1].options, undefined);
});

test('无效路径与无挂载会话同步拒绝且不调用 openResource', () => {
  const env = loadPlugin({ cwd: 'F:\\proj' });
  for (const detail of [
    { path: '../evil.md' },
    { path: 'F:\\proj\\..\\evil.md' },
    { path: '' },
    { path: 42 },
    { path: 'x'.repeat(1025) },
    {},
  ]) {
    const ack = env.open(detail);
    assert.equal(ack.ok, false, JSON.stringify(detail).slice(0, 60));
  }
  assert.equal(env.calls.length, 0);

  const unmounted = loadPlugin({ cwd: 'F:\\proj', sessionId: null });
  const ack = unmounted.open({ path: 'F:\\proj\\docs\\note.md' });
  assert.equal(ack.ok, false);
  assert.equal(ack.error, 'no-mounted-session');
  assert.equal(unmounted.calls.length, 0);
});

test('文件地址助手与上游 ui-chat 语义一致', () => {
  const env = loadPlugin({ cwd: 'F:\\proj' });
  const h = env.mod.__cmcFilePreview;
  assert.equal(h.sessionFileAddress('s1', 'F:\\a\\b.md'), 'dsh-resource://file/session/s1/F:/a/b.md');
  assert.equal(h.fileAddressFor('s1', 'F:\\proj', 'F:\\proj\\x.md'), 'dsh-resource://file/session/s1/x.md');
  assert.equal(h.fileAddressFor('s1', undefined, 'rel/x.md'), 'dsh-resource://file/session/s1/rel/x.md');
  assert.equal(h.resolveWorkspacePath('F:\\proj', 'a.md'), 'F:\\proj\\a.md');
  assert.equal(h.resolveWorkspacePath(undefined, 'a.md'), 'a.md');
  assert.deepEqual(JSON.parse(JSON.stringify(env.mod.inject)), ['sidebarRight', 'sessions']);
});

test('adapter 中继把引用行号透传给原生预览（file: 的 #L 与纯路径 :line）', () => {
  execFileSync(process.execPath, [path.join(here, 'build-transport.mjs')], { stdio: 'pipe' });
  const documentHandlers = new Map();
  class FakeNode {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this._listeners = {}; this._text = ''; this.id = ''; this.parent = null; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    querySelectorAll() { return []; }
  }
  class FakeWebSocket { static OPEN = 1; constructor() { this.readyState = 1; } }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, JSON, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Error, TypeError, Symbol, Number, String, Boolean, RegExp, Uint8Array, ArrayBuffer, Blob, Response, URL, URLSearchParams,
    AbortController, AbortSignal, crypto: globalThis.crypto, CustomEvent: globalThis.CustomEvent, Event: globalThis.Event, btoa: globalThis.btoa, atob: globalThis.atob,
    WebSocket: FakeWebSocket,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { href: 'http://127.0.0.1:4173/' },
    document: {
      addEventListener(type, fn) { if (!documentHandlers.has(type)) documentHandlers.set(type, []); documentHandlers.get(type).push(fn); },
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: (tag) => new FakeNode(tag),
      body: new FakeNode('body'),
    },
    dshChat: {
      ticket: async () => ({ ticket: 't', port: 1, secure: false }),
      api: async (method, requestPath) => {
        if (requestPath === '/health') return { capabilities: [] };
        if (requestPath.startsWith('/api/models')) return { models: [], agents: [{ agent: 'codex', id: 'codex', name: 'Codex' }] };
        if (requestPath.startsWith('/api/threads')) return { threads: [], hasMore: false };
        return {};
      },
      localCodexEnter: async () => ({ ok: false, code: 'codex-local/not-installed', message: 'not installed' }),
      localCodexCall: async () => ({ ok: false, code: 'x', message: 'x' }),
      onLocalCodexEvent: () => () => {},
    },
    _listeners: {},
  };
  sandbox.addEventListener = (type, fn) => { (sandbox._listeners[type] ??= []).push(fn); };
  sandbox.removeEventListener = (type, fn) => { sandbox._listeners[type] = (sandbox._listeners[type] || []).filter((f) => f !== fn); };
  sandbox.dispatchEvent = (event) => { for (const fn of [...(sandbox._listeners[event.type] ?? [])]) fn(event); return true; };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const opened = [];
  sandbox.addEventListener('cmc:open-file-preview', (event) => {
    opened.push(event.detail);
    sandbox.dispatchEvent(new sandbox.CustomEvent('cmc:open-file-preview-ack', { detail: { requestId: event.detail.requestId, ok: true } }));
  });
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(here, 'gateway-transport.js'), 'utf8'), context, { filename: 'gateway-transport.js' });
  const clickHandlers = documentHandlers.get('click') || [];
  assert.ok(clickHandlers.length > 0, 'file preview click relay installed');
  const click = (target) => {
    const state = { prevented: false };
    const event = { target, preventDefault: () => { state.prevented = true; }, stopPropagation: () => {}, stopImmediatePropagation: () => {} };
    for (const fn of [...clickHandlers]) fn(event);
    return state;
  };
  const anchorTarget = (href) => ({
    closest: (sel) => sel === 'a[href]' ? { getAttribute: (n) => n === 'href' ? href : null, dataset: {} } : null,
  });
  const buttonTarget = (title) => {
    const button = { className: 'x _fileLink_y', getAttribute: (n) => n === 'title' ? title : null, closest: (sel) => sel === '[data-tool]' ? {} : null };
    return { closest: (sel) => sel === 'button' ? button : null };
  };
  assert.equal(click(anchorTarget('file:///F:/proj/a.ts#L7')).prevented, true);
  assert.deepEqual(JSON.parse(JSON.stringify(opened.at(-1))), { path: 'F:/proj/a.ts', requestId: opened.at(-1).requestId, line: 7 });
  assert.equal(click(anchorTarget('F:\\proj\\a.ts:42')).prevented, true);
  assert.equal(opened.at(-1).path, 'F:\\proj\\a.ts');
  assert.equal(opened.at(-1).line, 42);
  assert.equal(click(buttonTarget('F:\\proj\\b.ts#L3')).prevented, true);
  assert.equal(opened.at(-1).path, 'F:\\proj\\b.ts');
  assert.equal(opened.at(-1).line, 3);
  assert.equal(click(anchorTarget('F:\\proj\\a.ts')).prevented, true);
  assert.equal(opened.at(-1).line, undefined, 'no line param when the citation has none');
  // Range citations resolve to their start line (single-line dock param).
  assert.equal(click(anchorTarget('file:///F:/proj/a.ts#L7-L9')).prevented, true);
  assert.equal(opened.at(-1).path, 'F:/proj/a.ts');
  assert.equal(opened.at(-1).line, 7, 'fragment range takes the start line');
  assert.equal(click(anchorTarget('F:\\proj\\a.ts:7-9')).prevented, true);
  assert.equal(opened.at(-1).path, 'F:\\proj\\a.ts');
  assert.equal(opened.at(-1).line, 7, 'suffix range takes the start line');
  assert.equal(click(anchorTarget('F:\\proj\\a.ts:L5')).prevented, true);
  assert.equal(opened.at(-1).line, 5, 'L-prefixed suffix line');
  assert.equal(click(anchorTarget('F:\\proj\\a.ts:9-7')).prevented, true);
  assert.equal(opened.at(-1).path, 'F:\\proj\\a.ts', 'inverted range still opens the file');
  assert.equal(opened.at(-1).line, undefined, 'inverted range carries no line');
});

test('adapter 中继只派发原生事件，自制面板已移除', () => {
  assert.ok(attachmentsTs.includes("requestWithAck('cmc:open-file-preview'"));
  assert.ok(!attachmentsTs.includes("createElement('aside')"), '不得再建自制预览面板');
  assert.ok(!attachmentsTs.includes('openPreviewPanel'), '旧面板入口应移除');
  assert.ok(!attachmentsTs.includes('previewFileGrant(filePath)'), '中继不得绕过插件直读授权结果渲染');
  assert.ok(transportJs.includes('cmc:open-file-preview'));
  assert.ok(!transportJs.includes("createElement(\"aside\")"), 'transport 产物不得含自制面板');
  assert.ok(!transportJs.includes('cmcPreviewBody'), 'transport 产物不得含旧面板正文');
});
