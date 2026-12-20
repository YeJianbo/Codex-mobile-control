// @cmc/activity 无头验证：扫描/拓扑、preview-server 服务、工厂加载、
// 桌面 bridge 与浏览器 fetch 两条只读通道、网关离线时仅弹层报错、
// main 进程 chat:api 白名单的正反例。不连真实网关、不启动 Electron。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {scanPackages, buildGraph, startPreviewServer} from './preview-server.mjs';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');
const installedClient = path.join(pluginsLib, '@cmc__activity', 'lib', 'client.js');
const sourceClient = path.join(here, 'plugins-src', '@cmc', 'activity', 'lib', 'client.js');

test('scanPackages/buildGraph 收录 @cmc/activity 且排在 sidebar 之后', () => {
  const packages = scanPackages([pluginsLib]);
  const mine = packages.find((p) => p.id === '@cmc/activity');
  assert.ok(mine, 'scanPackages 应发现 @cmc/activity');
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  assert.ok(ids.includes('@cmc/activity'));
  assert.ok(ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar') < ids.indexOf('@cmc/activity'), 'sidebar 先行，footer slot 已定义');
  const entry = graph.entries.find((e) => e.id === '@cmc/activity');
  assert.match(entry.url, /^plugins\/\?\?@cmc\/activity\/client\.js&rev=/);
  // 既有插件集合不回退：数量只多这一个（与提交前基线由 git 另行核对，这里只断言关键模块在列）。
  for (const id of ['@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-workflow-run']) {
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
  assert.ok(index.includes('@cmc/activity'), 'boot graph 应包含插件');
  const entry = started.graph.entries.find((e) => e.id === '@cmc/activity');
  const bundle = await fetch(new URL(entry.url, started.url));
  assert.equal(bundle.status, 200);
  const body = await bundle.text();
  assert.ok(body.includes('@cmc/activity'));
  assert.ok(body.includes('sidebar.footer.action'));
});

function loadPlugin(env = {}) {
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, JSON, Date, Math, Number, String, Array, Object, Promise, Error, Set, Map,
  };
  sandbox.window = sandbox;
  sandbox.localStorage = env.localStorage ?? {getItem: () => null};
  const events = new EventTarget();
  sandbox.CustomEvent = CustomEvent;
  sandbox.addEventListener = events.addEventListener.bind(events);
  sandbox.dispatchEvent = events.dispatchEvent.bind(events);
  if (env.dshChat) sandbox.dshChat = env.dshChat;
  if (env.fetch) sandbox.fetch = env.fetch;
  let registration;
  sandbox.__ModuleLoader__ = {load: (reg) => { registration = reg; }};
  const fakeReact = {
    useState: (initial) => [typeof initial === 'function' ? undefined : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
  const fakeJsx = {
    jsx: (type, props) => ({type, props}),
    jsxs: (type, props) => ({type, props}),
    Fragment: 'Fragment',
  };
  const require = (spec) => {
    if (spec === 'react') return fakeReact;
    if (spec === 'react/jsx-runtime') return fakeJsx;
    throw new Error('意外依赖：' + spec);
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(installedClient, 'utf8'), sandbox);
  assert.ok(registration, '工厂应注册');
  assert.equal(registration.id, '@cmc/activity');
  const exports = registration.factory(require);
  return {exports, sandbox};
}

test('工厂加载并注册 footer.action 入口，坏环境也不抛进 loader', () => {
  const {exports} = loadPlugin();
  assert.deepEqual(Array.from(exports.inject), ['slots', 'sidebarRight', 'sidebarRightTabs']);
  const seen = [], tabs = [], opened = [];
  const ctx = {
    sidebarRightTabs: { register: def => tabs.push(def) },
    sidebarRight: { openTab: kind => opened.push(kind) },
    slots: {
      inject: (name, factory) => {
        const reg = factory();
        seen.push({name, options: reg.options, component: reg.component});
      },
      register: (options, component) => ({options, component}),
    },
  };
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.deepEqual(seen.map(slot => slot.name).sort(), ['sidebar.footer.action', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']);
  const kind = 'cmcActivity';
  assert.deepEqual(tabs.map(tab => tab.kind), [kind]);
  seen.find(slot => slot.name === 'sidebar.footer.action').component({}).props.onClick();
  assert.deepEqual(opened, [kind]);
  assert.equal(seen[0].name, 'sidebar.footer.action');
  assert.equal(seen[0].options.id, 'cmc-activity');
  // 组件可渲染出「活动」入口（hooks 用桩，不跑 effect）。
  const tree = seen[0].component({});
  assert.ok(JSON.stringify(tree).includes('活动'));
  // slots 不可用时 apply 只记录日志、不抛。
  assert.doesNotThrow(() => exports.apply({slots: {inject: () => { throw new Error('no slot'); }}}));
});

test('桌面走 dshChat.api 白名单通道，浏览器走同源 fetch + 配对 token', async () => {
  const calls = [];
  const desktop = loadPlugin({
    dshChat: {
      api: async (method, path) => {
        calls.push({method, path});
        return {projects: [], counts: {running: 0}, peerGrants: [], readAt: 1};
      },
    },
  });
  const payload = await desktop.exports.__cmcActivity.activityGet('activity');
  assert.deepEqual(calls, [{method: 'GET', path: '/api/console-management/activity'}]);
  assert.equal(payload.readAt, 1);

  const fetchCalls = [];
  const browser = loadPlugin({
    localStorage: {getItem: (key) => key === 'cmc.token' ? 'paired-token' : null},
    fetch: async (url, init) => {
      fetchCalls.push({url, init});
      return {ok: true, json: async () => ({projects: []})};
    },
  });
  await browser.exports.__cmcActivity.activityGet('activity/detail?source=studio&id=run-1');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/console-management/activity/detail?source=studio&id=run-1');
  assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer paired-token');
  assert.ok(!fetchCalls[0].url.includes('paired-token'), 'token 不进 URL');
});

test('网关离线：查询失败只在弹层报错，组件仍可渲染入口', async () => {
  const offline = loadPlugin({
    dshChat: {api: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); }},
  });
  await assert.rejects(() => offline.exports.__cmcActivity.activityGet('activity'));
  assert.equal(offline.exports.__cmcActivity.errorText(new Error('connect ECONNREFUSED')), '网关离线，暂时读不到活动');
  const tree = offline.exports.__cmcActivity.ActivityPanel({});
  assert.ok(JSON.stringify(tree).includes('活动'));
});

test('normalizeActivity 过滤无 id 条目并保留实测 token', () => {
  const {exports} = loadPlugin();
  const out = exports.__cmcActivity.normalizeActivity({
    projects: [{project: 'alpha', projectPath: 'F:/alpha', entries: [
      {source: 'studio', id: 'run-1', title: '夜间审查', status: 'running', tokens: 12000, updatedAt: 5},
      {source: 'zcode', title: '无 id', status: 'running'},
      {source: 'thread', id: 'sess-1', title: '会话', status: 'running', tokens: 0},
    ]}],
    peerGrants: [{id: 'g1'}, {nope: true}],
    readAt: 9,
  });
  assert.equal(out.projects.length, 1);
  assert.deepEqual(out.projects[0].entries.map((e) => e.id), ['run-1', 'sess-1']);
  assert.equal(out.projects[0].entries[0].tokens, 12000);
  assert.equal(out.projects[0].entries[1].tokens, null);
  assert.deepEqual(out.peerGrants.map((g) => g.id), ['g1']);
});

test('copyLocalPlugins 把 plugins-src 拷进目标 plugins-lib', async (t) => {
  const os = await import('node:os');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-activity-prepare-'));
  t.after(() => fs.rmSync(target, {recursive: true, force: true}));
  const {copyLocalPlugins} = await import('./prepare-assets.mjs');
  copyLocalPlugins(target);
  const copied = path.join(target, '@cmc__activity', 'lib', 'client.js');
  assert.ok(fs.existsSync(copied));
  assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(sourceClient, 'utf8'));
  assert.ok(scanPackages([target]).some((p) => p.id === '@cmc/activity'));
});

test('ipc/chat.js chat:api 白名单只放行三条 activity 只读路径', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const match = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(match, '应找到白名单');
  const allowlist = new Function('return [' + match[1] + ']')();
  const allowed = (path) => allowlist.some((pattern) => pattern.test(path));
  assert.ok(allowed('/api/console-management/activity'));
  assert.ok(allowed('/api/console-management/activity/detail?source=zcode&id=run-1'));
  assert.ok(allowed('/api/console-management/activity/detail?source=thread&id=sess_1'));
  assert.ok(allowed('/api/console-management/activity/peer-grant?grantId=9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f'));
  // Stage 2: @cmc/overview reads the exact state shape (see management-plugins.test.mjs).
  assert.ok(allowed('/api/console-management/state'));
  for (const bad of [
    '/api/console-management/activity/',
    '/api/console-management/activity/evil',
    '/api/console-management/activity/detail?source=evil&id=x',
    '/api/console-management/activity/detail?id=x&source=zcode',
    '/api/console-management/activity/peer-grant?grantId=../../etc',
    '/api/console-management/activity?source=zcode',
  ]) {
    assert.ok(!allowed(bad), bad);
  }
});
