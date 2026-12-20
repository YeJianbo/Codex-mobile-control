// Stage-2 management plugins (@cmc/overview, @cmc/usage,
// @cmc/model-accounts, @cmc/assistant): scan/graph presence, TSX build
// sync (plugins-src lib == plugins-lib install), factory registration,
// desktop bridge vs browser fetch channels, gateway-offline local hints,
// main-process allowlist shapes, and the overlay-removal invariants
// (no WebContentsView overlay / MANAGEMENT_OVERLAY_KINDS / management*
// patches left; the cmc:open-session bridge survives as open-session.mjs).
// No real gateway, no Electron.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { scanPackages, buildGraph } from './preview-server.mjs';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');
const PLUGINS = [
  { id: '@cmc/overview', name: 'overview', exportKey: '__cmcOverview', getFn: 'overviewGet', getPath: 'state', label: '管理总览', offlineHint: '网关离线，总览暂时读不到；单聊不受影响' },
  { id: '@cmc/usage', name: 'usage', exportKey: '__cmcUsage', getFn: 'usageGet', getPath: 'quota-overview', label: '额度总览', offlineHint: '网关离线，额度暂时读不到；单聊不受影响' },
  { id: '@cmc/model-accounts', name: 'model-accounts', exportKey: '__cmcModelAccounts', getFn: 'accountsGet', getPath: 'model-accounts?editable=1', label: '模型账户', offlineHint: '网关离线，模型账户暂时读不到；单聊不受影响' },
  { id: '@cmc/assistant', name: 'assistant', exportKey: '__cmcAssistant', getFn: 'assistantGet', getPath: 'personal-assistant/tasks', label: 'Bot', offlineHint: '网关离线，统筹暂时不可用；单聊不受影响' },
];

class FakeCustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
}

function loadPlugin(name, env = {}) {
  const installed = path.join(pluginsLib, `@cmc__${name}`, 'lib', 'client.js');
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, JSON, Date, Math, Number, String, Array, Object, Promise, Error, Set, Map,
    CustomEvent: FakeCustomEvent,
  };
  sandbox.window = sandbox;
  sandbox.localStorage = env.localStorage ?? { getItem: () => null };
  const windowListeners = new Map();
  sandbox.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, []);
    windowListeners.get(type).push(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    windowListeners.set(type, (windowListeners.get(type) ?? []).filter((f) => f !== fn));
  };
  sandbox.dispatchEvent = (event) => {
    for (const fn of [...(windowListeners.get(event.type) ?? [])]) fn(event);
    return true;
  };
  const dispatchWindowEvent = (type, detail) => {
    sandbox.dispatchEvent({ type, detail });
  };
  if (env.dshChat) sandbox.dshChat = env.dshChat;
  if (env.fetch) sandbox.fetch = env.fetch;
  let registration;
  sandbox.__ModuleLoader__ = { load: (reg) => { registration = reg; } };
  const fakeReact = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({ current: initial ?? null }),
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
  const fakeJsx = {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
    Fragment: 'Fragment',
  };
  const require = (spec) => {
    if (spec === 'react') return fakeReact;
    if (spec === 'react/jsx-runtime') return fakeJsx;
    if (spec === 'react-dom') return { createPortal: (children) => children };
    throw new Error('意外依赖：' + spec);
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(installed, 'utf8'), sandbox);
  assert.ok(registration, `@cmc/${name} 工厂应注册`);
  const exports = registration.factory(require);
  return { exports, sandbox, registration, dispatchWindowEvent };
}

test('scanPackages/buildGraph 收录四个管理插件且排在 sidebar 之后', () => {
  const packages = scanPackages([pluginsLib]);
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  const sidebarAt = ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar');
  for (const plugin of PLUGINS) {
    assert.ok(ids.includes(plugin.id), plugin.id);
    assert.ok(sidebarAt < ids.indexOf(plugin.id), `${plugin.id} 应在 sidebar 之后`);
  }
});

test('TSX 构建链覆盖全部新插件且安装副本与源一致', async () => {
  const { listCmcTsxPlugins } = await import('./build-cmc-plugins.mjs');
  const tsxPlugins = listCmcTsxPlugins();
  for (const plugin of PLUGINS) assert.ok(tsxPlugins.includes(plugin.name), plugin.name);
  assert.ok(tsxPlugins.includes('huddle'), '既有 huddle 仍走通用构建链');
  for (const plugin of PLUGINS) {
    const srcLib = path.join(here, 'plugins-src', '@cmc', plugin.name, 'lib', 'client.js');
    const installed = path.join(pluginsLib, `@cmc__${plugin.name}`, 'lib', 'client.js');
    const body = fs.readFileSync(srcLib, 'utf8');
    assert.ok(body.includes('window.__ModuleLoader__.load'), `${plugin.name} 应为 ModuleLoader 格式`);
    assert.ok(body.includes('build-cmc-plugins.mjs'), `${plugin.name} 应由 TSX 构建链产出`);
    assert.ok(!body.includes('react_jsx_runtime.jsxs'), `${plugin.name} 不应再有手写 jsx runtime 调用残留`);
    assert.equal(fs.readFileSync(installed, 'utf8'), body, `${plugin.name} 安装副本应与源一致`);
    assert.ok(fs.existsSync(path.join(here, 'plugins-src', '@cmc', plugin.name, 'src', 'client.tsx')), `${plugin.name} 应有 TSX 源`);
  }
});

test('两插件工厂加载、注册 footer.action 入口并渲染标签（usage/assistant 走原生页签，另测）', () => {
  for (const plugin of PLUGINS.filter((p) => p.name !== 'usage' && p.name !== 'assistant')) {
    const { exports } = loadPlugin(plugin.name);
    assert.deepEqual(Array.from(exports.inject), ['slots', 'sidebarRight', 'sidebarRightTabs']);
    const seen = [], tabs = [], opened = [];
    const ctx = {
      sidebarRightTabs: { register: def => tabs.push(def) },
      sidebarRight: { openTab: kind => opened.push(kind) },
      slots: {
        inject: (name, factory) => { const reg = factory(); seen.push({ name, options: reg.options, component: reg.component }); },
        register: (options, component) => ({ options, component }),
      },
    };
    assert.doesNotThrow(() => exports.apply(ctx), plugin.name);
    assert.deepEqual(seen.map(slot => slot.name).sort(), ['sidebar.footer.action', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']);
    const kind = plugin.name === 'overview' ? 'cmcOverview' : 'cmcModelAccounts';
    assert.deepEqual(tabs.map(tab => tab.kind), [kind]);
    seen.find(slot => slot.name === 'sidebar.footer.action').component({}).props.onClick();
    assert.deepEqual(opened, [kind]);
    assert.equal(seen[0].name, 'sidebar.footer.action');
    const tree = seen[0].component({});
    assert.ok(JSON.stringify(tree).includes(plugin.label), `${plugin.name} 应渲染「${plugin.label}」`);
    assert.doesNotThrow(() => exports.apply({ slots: { inject: () => { throw new Error('no slot'); } } }), plugin.name);
  }
});

test('@cmc/usage 注册原生页签类型与正文/标题插槽，入口与 open-panel 同走 openTab', () => {
  const { exports, dispatchWindowEvent } = loadPlugin('usage');
  assert.deepEqual([...exports.inject], ['slots', 'sidebarRight', 'sidebarRightTabs']);
  const tabDefs = [];
  const injections = [];
  const opened = [];
  const ctx = {
    effect: (fn) => { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    sidebarRight: { openTab: (kind, options) => { opened.push({ kind, options }); } },
    sidebarRightTabs: { register: (def) => { tabDefs.push(def); return () => {}; } },
    slots: {
      inject: (name, factory) => { const reg = factory(); injections.push({ name, options: reg.options, component: reg.component }); return () => {}; },
      register: (options, component) => ({ options, component }),
    },
  };
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.equal(tabDefs.length, 2);
  const quota = tabDefs.find(def => def.id === '@cmc/usage/quota');
  assert.equal(quota.kind, 'cmcQuota');
  assert.equal(quota.title('sidebar://cmcQuota'), '额度总览');
  const stats = tabDefs.find(def => def.id === '@cmc/usage/statistics');
  assert.equal(stats.title('sidebar://cmcStatistics'), '用量统计');
  injections.find(i => i.options.id === 'cmc-statistics').component({}).props.onClick();
  assert.deepEqual(opened.pop(), {kind: 'cmcStatistics', options: undefined});
  const byName = Object.fromEntries(injections.filter(i => i.options.key === quota.id || i.options.id === 'cmc-usage').map((i) => [i.name, i]));
  assert.equal(byName['sidebar.right.pane.tab'].options.key, '@cmc/usage/quota');
  assert.equal(byName['sidebar.right.pane.tab.title'].options.key, '@cmc/usage/quota');
  assert.equal(byName['sidebar.footer.action'], undefined, '额度合并到用量统计，不重复占用左栏');
  // Huddle 的 cmc:open-panel kind:quota 同走一个入口；其它 kind 不打开。
  dispatchWindowEvent('cmc:open-panel', { kind: 'models' });
  assert.equal(opened.length, 0);
  dispatchWindowEvent('cmc:open-panel', { kind: 'quota' });
  assert.deepEqual(opened.at(-1), { kind: 'cmcStatistics', options: undefined });
  // 正文容器把受控 UsagePanel 挂上并给出刷新回调（数据态由容器自持）；
  // 面板内部控制左右内边距，避免正文贴齐 pane 右缘。
  const bodyTree = byName['sidebar.right.pane.tab'].component({});
  assert.equal(bodyTree.type, 'div');
  assert.equal(bodyTree.props.className, 'cmc-usage-right');
  assert.equal(bodyTree.props.style.minWidth, 0);
  assert.notEqual(bodyTree.props.style.position, 'fixed');
  const panelTree = bodyTree.props.children.find(child => child.type === exports.UsagePanel);
  assert.equal(panelTree.type, exports.UsagePanel);
  assert.ok('sources' in panelTree.props);
  assert.equal(typeof panelTree.props.onRefresh, 'function');
  assert.equal(typeof panelTree.props.onRefreshAll, 'function');
  const titleTree = byName['sidebar.right.pane.tab.title'].component({});
  assert.ok(JSON.stringify(titleTree).includes('额度总览'));
  // 无会话在屏时宿主 openTab 抛错：只失败返回 false，不上浮自制面板。
  const usage = exports.__cmcUsage;
  assert.equal(usage.openQuotaTab({ sidebarRight: { openTab: () => { throw new Error('sidebarRight: no session surface is mounted'); } } }), false);
  assert.equal(usage.openQuotaTab({}), false);
  // 刷新轮询决策：页签活动且服务端刷新中/刚触发待确认才轮询，耗尽走终态。
  const poll = usage.quotaPollDecision;
  assert.equal(usage.POLL_INTERVAL_MS, 3000);
  assert.equal(usage.POLL_MAX_ATTEMPTS, 20);
  assert.equal(poll({ active: true, anyRefreshing: true, pendingConfirm: false, exhausted: false, attempts: 0 }), 'poll');
  assert.equal(poll({ active: true, anyRefreshing: false, pendingConfirm: true, exhausted: false, attempts: 0 }), 'poll');
  assert.equal(poll({ active: false, anyRefreshing: true, pendingConfirm: true, exhausted: false, attempts: 0 }), 'idle');
  assert.equal(poll({ active: true, anyRefreshing: true, pendingConfirm: false, exhausted: true, attempts: 0 }), 'idle');
  assert.equal(poll({ active: true, anyRefreshing: false, pendingConfirm: false, exhausted: false, attempts: 0 }), 'idle');
  assert.equal(poll({ active: true, anyRefreshing: true, pendingConfirm: false, exhausted: false, attempts: 19 }), 'poll');
  assert.equal(poll({ active: true, anyRefreshing: true, pendingConfirm: false, exhausted: false, attempts: 20 }), 'exhausted');
});

test('@cmc/usage 源码与包声明：原生 Dock 接线、无 dialog 浮层、排在 sidebar-right 之后', () => {
  const src = fs.readFileSync(path.join(here, 'plugins-src', '@cmc', 'usage', 'src', 'client.tsx'), 'utf8');
  assert.ok(!src.includes('role="dialog"'), '不得再有自制 dialog 浮层');
  assert.ok(!src.includes('quotaFullscreenStyle'), '使用原生侧栏调宽');
  assert.ok(src.includes("from './UsagePanel'"), '接线层应挂兄弟的受控 UsagePanel');
  assert.ok(src.includes('sidebarRightTabs'), '应经 sidebarRightTabs 注册页签类型');
  assert.ok(src.includes('sidebarRight.openTab'), '应经原生 openTab 打开（不用 file 路由冒充）');
  assert.ok(!src.includes('dsh-resource://file'), '额度页不得借文件资源路由');
  const panelSrc = fs.readFileSync(path.join(here, 'plugins-src', '@cmc', 'usage', 'src', 'UsagePanel.tsx'), 'utf8');
  assert.ok(panelSrc.includes("padding: '8px 16px'"), '正文容器应给左右内边距避免贴齐右缘');
  assert.ok(src.includes('setTimeout') && src.includes('clearTimeout'), '刷新确认应延迟轮询且卸载清理');
  assert.ok(src.includes('visibilitychange'), '轮询应受浏览器可见性门控');
  const pkg = JSON.parse(fs.readFileSync(path.join(here, 'plugins-src', '@cmc', 'usage', 'package.json'), 'utf8'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'), '包声明应依赖 sidebar-right 插件');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'), '包声明应保留 sidebar 触发槽依赖');
  const packages = scanPackages([pluginsLib]);
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  assert.ok(ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar-right') < ids.indexOf('@cmc/usage'), '@cmc/usage 应排在 sidebar-right 之后');
});

test('@cmc/assistant 注册原生页签类型与正文/标题插槽，页脚与 open-panel 同走 openTab', () => {
  const { exports, dispatchWindowEvent } = loadPlugin('assistant');
  assert.deepEqual([...exports.inject], ['slots', 'sidebarRight', 'sidebarRightTabs']);
  const tabDefs = [];
  const injections = [];
  const opened = [];
  const ctx = {
    effect: (fn) => { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    sidebarRight: { openTab: (kind, options) => { opened.push({ kind, options }); } },
    sidebarRightTabs: { register: (def) => { tabDefs.push(def); return () => {}; } },
    slots: {
      inject: (name, factory) => { const reg = factory(); injections.push({ name, options: reg.options, component: reg.component }); return () => {}; },
      register: (options, component) => ({ options, component }),
    },
  };
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.equal(tabDefs.length, 1, '应只注册一个页签类型');
  assert.equal(tabDefs[0].id, '@cmc/assistant/right');
  assert.equal(tabDefs[0].kind, 'cmcAssistant');
  assert.equal(tabDefs[0].title('sidebar://cmcAssistant'), 'Bot');
  const byName = Object.fromEntries(injections.map((i) => [i.name, i]));
  assert.equal(byName['sidebar.right.pane.tab'].options.key, '@cmc/assistant/right');
  assert.equal(byName['sidebar.right.pane.tab.title'].options.key, '@cmc/assistant/right');
  assert.ok(byName['sidebar.footer.action'], '左侧页脚触发行仍注册（供侧栏布局插槽）');
  assert.equal(byName['sidebar.footer.action'].options.id, 'cmc-assistant');
  // 页脚触发行点击 → open-right 中继 → 原生 openTab（不渲染弹窗）。
  const triggerTree = byName['sidebar.footer.action'].component({});
  assert.ok(JSON.stringify(triggerTree).includes('Bot'));
  triggerTree.props.onClick();
  assert.deepEqual(opened, [{ kind: 'cmcAssistant', options: undefined }]);
  // cmc:open-panel assistant/coordinate 同走一个入口；其它 kind 不打开。
  dispatchWindowEvent('cmc:open-panel', { kind: 'workflows' });
  assert.equal(opened.length, 1);
  dispatchWindowEvent('cmc:open-panel', { kind: 'assistant' });
  assert.deepEqual(opened.at(-1), { kind: 'cmcAssistant', options: undefined });
  dispatchWindowEvent('cmc:open-panel', { kind: 'coordinate' });
  assert.equal(opened.length, 3);
  // 正文外壳：同一 React 实例容器，非全屏走窄栏壳，子节点含受控 AssistantPanel。
  const bodyTree = byName['sidebar.right.pane.tab'].component({});
  assert.equal(bodyTree.type, 'div');
  assert.ok(String(bodyTree.props.className).includes('cmc-assistant-right'));
  assert.notEqual(bodyTree.props.style.position, 'fixed');
  const panelEl = (Array.isArray(bodyTree.props.children) ? bodyTree.props.children : [bodyTree.props.children])
    .find((c) => c && c.type === exports.AssistantPanel);
  assert.ok(panelEl, '外壳应挂 AssistantPanel 正文');
  assert.equal(panelEl.props.onToggleFullscreen, undefined);
  const titleTree = byName['sidebar.right.pane.tab.title'].component({});
  assert.ok(JSON.stringify(titleTree).includes('Bot'));
  // 无会话在屏时宿主 openTab 抛错：只失败返回 false，不上浮自制面板。
  const assistant = exports.__cmcAssistant;
  assert.equal(assistant.openAssistantRightTab({ sidebarRight: { openTab: () => { throw new Error('sidebarRight: no session surface is mounted'); } } }), false);
  assert.equal(assistant.openAssistantRightTab({}), false);
});

test('@cmc/assistant 源码与包声明：原生 Dock 接线、无 portal/dialog/强制焦点、排在 sidebar-right 之后', () => {
  const src = fs.readFileSync(path.join(here, 'plugins-src', '@cmc', 'assistant', 'src', 'client.tsx'), 'utf8');
  assert.ok(!src.includes('createPortal'), '不得经 portal 居中弹窗');
  assert.ok(!src.includes('role="dialog"'), '不得再有自制 dialog 浮层');
  assert.ok(!src.includes('.focus('), '不得强制抢焦点');
  assert.ok(!src.includes('document.body'), '不得挂 body 顶层');
  assert.ok(src.includes('sidebarRightTabs'), '应经 sidebarRightTabs 注册页签类型');
  assert.ok(src.includes('sidebarRight.openTab'), '应经原生 openTab 打开');
  assert.ok(src.includes('cmc-assistant-right'), '外壳应以容器类驱动响应式');
  assert.ok(src.includes('@container cmc-assistant-right (min-width: 720px)'), '宽屏应列表+详情并列');
  assert.ok(src.includes('preservedDraft'), '草稿应跨页签切换保留');
  assert.ok(!src.includes('settingsStoreGet') && !src.includes('settingsStoreSet'), '插件不得手写 settingsStore 整文档读写（走 transport MIRRORED 队列）');
  assert.ok(src.includes('cmc:settings-seeded'), '应监听 transport 播种完成做冷启动重读');
  assert.ok(src.includes("label: '快捷启动'"), 'Bot 内工作流区页签应命名快捷启动');
  assert.ok(src.includes('暂无可启动的工作流'), '快捷区空态应写暂无可启动的工作流');
  assert.ok(!src.includes('暂无自动化'), '快捷区不应再以暂无自动化概括空态');
  assert.ok(src.includes("tab: 'automations'"), '顶部打开自动化应直达统一自动化定时任务页');
  const pkg = JSON.parse(fs.readFileSync(path.join(here, 'plugins-src', '@cmc', 'assistant', 'package.json'), 'utf8'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'), '包声明应依赖 sidebar-right 插件');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'), '包声明应保留 sidebar 触发槽依赖');
  assert.ok(pkg.dsh.client.external.includes('@deepseek-ai/dsh-client-ui-sidebar-right/client'), '包声明应含 sidebar-right 外部客户端');
  const installedPkg = JSON.parse(fs.readFileSync(path.join(pluginsLib, '@cmc__assistant', 'package.json'), 'utf8'));
  assert.deepEqual(installedPkg.dsh.client.inject, pkg.dsh.client.inject, '安装副本包声明应与源一致');
  const packages = scanPackages([pluginsLib]);
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  assert.ok(ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar-right') < ids.indexOf('@cmc/assistant'), '@cmc/assistant 应排在 sidebar-right 之后');
});

test('桌面走 dshChat.api、浏览器走同源 fetch + 配对 token（四插件一致）', async () => {
  for (const plugin of PLUGINS) {
    const calls = [];
    const desktop = loadPlugin(plugin.name, {
      dshChat: { api: async (method, p) => { calls.push({ method, path: p }); return {}; } },
    });
    await desktop.exports[plugin.exportKey][plugin.getFn](plugin.getPath);
    assert.deepEqual(calls, [{ method: 'GET', path: '/api/console-management/' + plugin.getPath }], plugin.name);

    const fetchCalls = [];
    const browser = loadPlugin(plugin.name, {
      localStorage: { getItem: (key) => key === 'cmc.token' ? 'paired-token' : null },
      fetch: async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, json: async () => ({}) }; },
    });
    await browser.exports[plugin.exportKey][plugin.getFn](plugin.getPath);
    assert.equal(fetchCalls.length, 1, plugin.name);
    assert.equal(fetchCalls[0].url, '/api/console-management/' + plugin.getPath, plugin.name);
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer paired-token', plugin.name);
  }
});

test('网关离线：四插件只在本面板报错，入口仍可渲染', async () => {
  for (const plugin of PLUGINS) {
    const offline = loadPlugin(plugin.name, {
      dshChat: { api: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); } },
    });
    const api = offline.exports[plugin.exportKey];
    await assert.rejects(() => api[plugin.getFn](plugin.getPath), undefined, plugin.name);
    assert.equal(api.errorText(new Error('connect ECONNREFUSED')), plugin.offlineHint, plugin.name);
    const panelName = Object.keys(api).find((k) => k.endsWith('Panel'));
    const tree = api[panelName]({});
    if (plugin.name === 'usage') {
      // UsagePanel 是受控展示组件，不自带页签标题；未传 sources 为骨架子组件，
      // 空数组走内联空态文案，直接断言空态证明入口可渲染。
      const emptyTree = api[panelName]({ sources: [] });
      assert.ok(JSON.stringify(emptyTree).includes('暂无额度数据'), plugin.name);
    } else {
      assert.ok(JSON.stringify(tree).includes(plugin.label), plugin.name);
    }
  }
});

test('归一化：总览/额度/模型账户/统筹各取所需字段', () => {
  const overview = loadPlugin('overview').exports.__cmcOverview;
  const summary = overview.normalizeState({
    version: '1.2.3', catalogSource: 'local',
    config: { provider: 'codex', model: 'gpt-x' },
    models: [{ enabled: true }, { enabled: false }, {}],
    providers: [1, 2], accounts: [1], events: [1, 2, 3], memoryMB: 512,
    gateway: { port: 38457 },
  });
  assert.equal(summary.model, 'codex / gpt-x');
  assert.equal(summary.modelsTotal, 3);
  assert.equal(summary.modelsEnabled, 2);
  assert.equal(summary.gatewayText, '127.0.0.1:38457');
  assert.deepEqual(
    overview.normalizeHealth({ agents: [{ id: 'zcode', status: 'running' }, { name: 'pi', available: false }, { nope: 1 }] }).map((r) => r.name),
    ['zcode', 'pi'],
  );
  assert.equal(overview.normalizeHealth([{ agent: 'claude', state: 'error', error: 'boom' }])[0].detail, 'boom');

  const usage = loadPlugin('usage').exports.__cmcUsage;
  const quota = usage.normalizeQuota({
    updatedAt: '2026-01-01T00:00:00Z',
    sources: [{ source: 'agy', label: 'Antigravity', refreshing: true, accounts: [{ label: 'a@x', active: true, windows: [{ name: '5h', remainingPercent: 42, resetsAt: '2026-01-02' }, { name: '7d', remainingPercent: null }] }] }],
  });
  assert.equal(quota.sources[0].refreshing, true);
  assert.equal(quota.sources[0].accounts[0].windows[0].remainingPercent, 42);
  assert.equal(quota.sources[0].accounts[0].windows[1].remainingPercent, null);

  const accounts = loadPlugin('model-accounts').exports.__cmcModelAccounts;
  const rows = accounts.normalizeAccounts({
    accounts: [
      { app: 'deepseek', name: 'DeepSeek Harness', installed: true, configured: true, provider: 'deepseek-official', baseURL: 'https://api.example', model: 'm1', apiMode: 'anthropic-messages', hasKey: true, providerChoices: ['deepseek-official', { id: 'ecnu', name: 'ECNU' }] },
      { app: 'hermes', installed: false, configured: false, error: '未找到本机助手安装' },
    ],
  });
  assert.equal(rows[0].baseUrl, 'https://api.example');
  assert.equal(rows[0].hasKey, true);
  assert.deepEqual(rows[0].providerChoices.map((c) => c.id), ['deepseek-official', 'ecnu']);
  assert.equal(rows[1].installed, false);
  assert.deepEqual(accounts.normalizeModels({ models: [{ id: 'm1' }, 'm2', { nope: 1 }] }), ['m1', 'm2']);
  assert.equal(accounts.normalizeOauth({ state: 'waiting', userCode: 'ABCD-1234' }).userCode, 'ABCD-1234');

  const assistant = loadPlugin('assistant').exports.__cmcAssistant;
  const tasks = assistant.normalizeTasks({ tasks: [{ id: 't1', title: '统筹一下', mode: 'coordinate', state: 'accepted', coordinatePrompt: 'secret-should-never-be-needed' }, { title: '无 id' }] });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].mode, 'coordinate');
  const detail = assistant.normalizeDetail({
    task: { id: 't1', state: 'idle' },
    receiptMissing: true,
    history: { events: [{ type: 'user.message', text: '你好' }, { type: 'message.delta', text: '回复' }, { type: 'turn.completed' }] },
    approvals: [{ id: 'ap1', title: '执行工具' }, { nope: 1 }],
  });
  assert.equal(detail.receiptMissing, true);
  assert.deepEqual(detail.messages.map((m) => m.role), ['user', 'assistant']);
  assert.deepEqual(detail.approvals.map((a) => a.id), ['ap1']);
  assert.match(assistant.newRequestId(), /^dot-[a-z0-9]+-[a-z0-9-]+$/);
});

test('ipc/chat.js chat:api 白名单只放行管理插件的精确读形状', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const match = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(match, '应找到白名单');
  const allowlist = new Function('return [' + match[1] + ']')();
  const allowed = (p) => allowlist.some((pattern) => pattern.test(p));
  for (const good of [
    '/api/console-management/state',
    '/api/console-management/harnesses/health',
    '/api/console-management/quota-overview',
    '/api/console-management/quota-overview?source=all',
    '/api/console-management/quota-overview?catalog=1',
    '/api/console-management/model-accounts',
    '/api/console-management/model-accounts?editable=1',
    '/api/console-management/model-accounts?editable=1&refresh=1',
    '/api/console-management/model-accounts/oauth',
    '/api/console-management/personal-assistant/tasks',
    '/api/console-management/personal-assistant/tasks/coord-1234',
  ]) assert.ok(allowed(good), good);
  for (const bad of [
    '/api/console-management/state/evil',
    '/api/console-management/state?x=1',
    '/api/console-management/harnesses/health/evil',
    '/api/console-management/quota-overview?source=evil',
    '/api/console-management/quota-overview/refresh',
    '/api/console-management/model-accounts?editable=1&evil=1',
    '/api/console-management/model-accounts/save',
    '/api/console-management/model-accounts/oauth/start',
    '/api/console-management/personal-assistant/tasks/x',
    '/api/console-management/personal-assistant/tasks/coord-1234/continue',
    '/api/console-management/personal-assistant/projects',
  ]) assert.ok(!allowed(bad), bad);

  // Write routes exist with strict validators in the handler.
  for (const routeConst of ['QUOTA_REFRESH_ROUTE', 'MODEL_ACCOUNT_ACTION_ROUTE', 'MODEL_OAUTH_ACTION_ROUTE', 'ASSISTANT_COORDINATE_ROUTE', 'ASSISTANT_TASK_ACTION_ROUTE']) {
    assert.ok(mainSource.includes(`const ${routeConst} = `), routeConst);
  }
  assert.ok(mainSource.includes("body.coordinate === true"), 'coordinate 写须带 coordinate:true');
  assert.ok(mainSource.includes("['deepseek', 'hermes'].includes(body.app)"), '模型账户 app 白名单');
});

test('双层叠层已下线：main 与 patches 无 MANAGEMENT_OVERLAY_KINDS / WebContentsView / management* 补丁', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'main.js'), 'utf8');
  for (const banned of ['MANAGEMENT_OVERLAY_KINDS', 'MANAGEMENT_NATIVE_KINDS', 'ensureManagementView', 'WebContentsView', 'management-ui.js', 'management-bridge.js', 'preload-management', 'openManagementSession', 'hideManagement', 'positionManagementView']) {
    assert.ok(!mainSource.includes(banned), `main.js 不应再含 ${banned}`);
  }
  assert.ok(mainSource.includes('MANAGEMENT_PANEL_KINDS'), '新入口应为面板分发');
  assert.ok(mainSource.includes("dispatchToDshRenderer('cmc:open-panel'"), '菜单/IPC 经 cmc:open-panel 打开插件面板');
  assert.ok(!fs.existsSync(path.join(here, '..', 'preload-management.js')), 'preload-management.js 应已删除');
  for (const gone of ['management.mjs', 'management-ui.js', 'management-bridge.js']) {
    assert.ok(!fs.existsSync(path.join(here, 'patches', gone)), `patches/${gone} 应已删除`);
  }
  const prepareSource = fs.readFileSync(path.join(here, 'prepare-assets.mjs'), 'utf8');
  assert.ok(!prepareSource.includes('patches/management'), 'prepare-assets 不应再引用 management 补丁');
  assert.ok(prepareSource.includes('buildCmcPlugins'), 'prepare-assets 应先构建 @cmc TSX 插件');
});

test('cmc:open-session 桥在 open-session.mjs 中保留且补丁可应用', async () => {
  const { applyOpenSessionPatch } = await import('./patches/open-session.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-open-session-'));
  try {
    const file = path.join(dir, 'client.js');
    fs.writeFileSync(file, 'ctx.uiConversation.events.register(workflowRunDefinition);');
    assert.equal(applyOpenSessionPatch({ id: '@deepseek-ai/dsh-client-ui-workflow-run' }, file), true);
    const patched = fs.readFileSync(file, 'utf8');
    assert.ok(patched.includes('cmc:open-session'), '监听应已注入');
    assert.ok(patched.includes('ctx.uiWorkspace.openSession'), '应桥到 uiWorkspace');
    assert.equal(applyOpenSessionPatch({ id: '@deepseek-ai/dsh-client-ui-workflow-run' }, file), false, '幂等：重复应用不重复注入');
    assert.equal(applyOpenSessionPatch({ id: '@deepseek-ai/dsh-client-ui-chat' }, file), false, '其它模块不动');
    // 已安装的 workflow-run bundle 应已含监听（先前构建产物）。
    const installed = fs.readFileSync(path.join(pluginsLib, '@deepseek-ai__dsh-client-ui-workflow-run', 'lib', 'client.js'), 'utf8');
    assert.ok(installed.includes('cmc:open-session'), '安装副本应含 open-session 监听');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model-accounts 5s OAuth 轮询在页面隐藏时跳过（源与安装副本一致）', () => {
  const src = fs.readFileSync(path.join(here, 'plugins-src', '@cmc', 'model-accounts', 'src', 'client.tsx'), 'utf8');
  assert.match(
    src,
    /setInterval\(\(\) => \{ if \(!document\.hidden\) void load\(false\); \}, 5000\)/,
    '隐藏时跳过 5s 轮询 tick',
  );
  const lib = fs.readFileSync(path.join(pluginsLib, '@cmc__model-accounts', 'lib', 'client.js'), 'utf8');
  assert.match(
    lib,
    /setInterval\(\(\) => \{\s+if \(!document\.hidden\) void load\(false\);\s+\}, (?:5e3|5000)\)/,
    '构建产物应含同样的隐藏守卫（esbuild 输出 5e3）',
  );
});

test('copyLocalPlugins 把四个新插件拷进目标 plugins-lib 并可扫描', async (t) => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-mgmt-prepare-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const { copyLocalPlugins } = await import('./prepare-assets.mjs');
  copyLocalPlugins(target);
  const found = scanPackages([target]).map((p) => p.id);
  for (const plugin of PLUGINS) assert.ok(found.includes(plugin.id), plugin.id);
});
