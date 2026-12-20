// Stage-4 preview-server plugin loading: multi-root scanning
// (builtin plugins-lib + plugins-cmc/user external dirs), dependency
// completeness pruning with readable warnings (never black-screens boot),
// hot rescan via refresh(), traversal guard, and main.js allowlist shapes
// for the cordis-host /api/dsh-plugins/* surface.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { scanPackages, pruneUnsatisfiablePlugins, buildGraph, parseDisabledPluginNames, extractPluginRoutes, startPreviewServer } from './preview-server.mjs';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');

function writePlugin(root, dirName, { id, external = [], body, bundleId, pkgName, clientFile = 'lib/client.js', clientEntry, serverFiles } = {}) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(path.dirname(path.join(dir, clientFile)), { recursive: true });
  const exportsMap = { './client': clientEntry || { default: './' + clientFile }, './package.json': './package.json' };
  if (serverFiles) exportsMap['.'] = { default: './lib/index.js' };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: pkgName || id,
    version: '0.1.0',
    type: 'module',
    exports: exportsMap,
    dsh: { client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-sidebar'], external } },
  }));
  fs.writeFileSync(path.join(dir, clientFile), body ?? `window.__ModuleLoader__.load({id:${JSON.stringify(bundleId || id)},factory:()=>({})});`);
  for (const [rel, content] of Object.entries(serverFiles || {})) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

function fixtureRoots(t) {
  const builtin = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-builtin-'));
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-extra-'));
  t.after(() => { fs.rmSync(builtin, { recursive: true, force: true }); fs.rmSync(extra, { recursive: true, force: true }); });
  writePlugin(builtin, 'base', { id: '@fixture/base', external: [] });
  writePlugin(extra, 'good', { id: '@fixture/good', external: ['react', 'react/jsx-runtime', '@fixture/base/client'] });
  writePlugin(extra, 'missing', { id: '@fixture/missing', external: ['@vendor/not-installed/client'] });
  writePlugin(extra, 'cascade', { id: '@fixture/cascade', external: ['@fixture/missing/client'] });
  return { builtin, extra };
}

test('scanPackages 多根扫描：内置优先、外部根标记、环境变量根', (t) => {
  const { builtin, extra } = fixtureRoots(t);
  const found = scanPackages([builtin], { extraRoots: [extra], env: {} });
  const byId = new Map(found.map((p) => [p.id, p]));
  assert.ok(byId.get('@fixture/base') && byId.get('@fixture/base').externalRoot === false);
  assert.equal(byId.get('@fixture/good').externalRoot, true);
  assert.equal(byId.get('@fixture/missing').externalRoot, true);

  const viaEnv = scanPackages([], { env: { CMC_DSH_PLUGIN_DIRS: extra } });
  assert.ok(viaEnv.some((p) => p.id === '@fixture/good' && p.externalRoot === true), 'CMC_DSH_PLUGIN_DIRS 展开为外部根');

  // Duplicate id: builtin wins over external (first-found order).
  writePlugin(extra, 'base-shadow', { id: '@fixture/base', external: [] });
  const deduped = scanPackages([builtin], { extraRoots: [extra], env: {} });
  assert.equal(deduped.filter((p) => p.id === '@fixture/base').length, 1);
  assert.equal(deduped.find((p) => p.id === '@fixture/base').externalRoot, false);
});

test('pruneUnsatisfiablePlugins 剔除缺失依赖插件并级联，react 系外部不误杀', (t) => {
  const { builtin, extra } = fixtureRoots(t);
  const scanned = scanPackages([builtin], { extraRoots: [extra], env: {} });
  const { packages, warnings } = pruneUnsatisfiablePlugins(scanned);
  const ids = packages.map((p) => p.id);
  assert.ok(ids.includes('@fixture/base'));
  assert.ok(ids.includes('@fixture/good'), 'react/jsx-runtime 与内置包外部均可满足');
  assert.ok(!ids.includes('@fixture/missing'));
  assert.ok(!ids.includes('@fixture/cascade'), '级联剔除依赖被剔除插件的外部插件');
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((w) => w.id === '@fixture/missing' && w.external === '@vendor/not-installed/client' && /excluded/.test(w.reason)));
  assert.ok(warnings.some((w) => w.id === '@fixture/cascade' && w.external === '@fixture/missing/client'));
});

test('startPreviewServer：坏插件不进入 boot graph 且不阻断启动；refresh 热重扫生效', async (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-server-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  writePlugin(extra, 'good', { id: '@fixture/good', external: ['react'] });
  writePlugin(extra, 'missing', { id: '@fixture/missing', external: ['@vendor/not-installed/client'] });
  const warnings = [];
  const started = await startPreviewServer({
    distDir: path.join(here, 'dist'),
    roots: [pluginsLib],
    pluginRoots: [extra],
    transportPath: path.join(here, 'gateway-transport.js'),
    port: 0,
    onWarning: (w) => warnings.push(w),
  });
  t.after(() => started.close());

  assert.ok(started.graph.entries.some((e) => e.id === '@fixture/good'));
  assert.ok(!started.graph.entries.some((e) => e.id === '@fixture/missing'), '缺失依赖插件不得进启动图（防 loader.await 毒屏）');
  assert.ok(started.pluginWarnings.some((w) => w.id === '@fixture/missing'));
  assert.ok(warnings.some((w) => w.id === '@fixture/missing'));
  const index1 = await (await fetch(started.url)).text();
  assert.ok(index1.includes('@fixture/good'));
  assert.ok(!index1.includes('@fixture/missing'));

  // 热重扫：新增插件后 refresh() 应交换 graph/servedIndex/byId。
  writePlugin(extra, 'late', { id: '@fixture/late', external: ['react/jsx-runtime'] });
  const refreshed = started.refresh();
  assert.ok(refreshed.graph.entries.some((e) => e.id === '@fixture/late'));
  assert.ok(started.graph.entries.some((e) => e.id === '@fixture/late'), '结果对象的 graph 应反映重扫');
  assert.ok(started.packages.includes('@fixture/late'));
  const index2 = await (await fetch(started.url)).text();
  assert.ok(index2.includes('@fixture/late'));

  // 静态目录边界：穿越请求不返回文件内容。
  const traversal = await fetch(new URL('/plugins/@fixture/late/../../package.json', started.url));
  assert.ok([400, 404].includes(traversal.status), `穿越应被拒，实际 ${traversal.status}`);
});

test('原生插件别名安装：图行 id 取 bundle 注册 id，包名仍可满足 external', (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-alias-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  // Standard DSH alias layout (e.g. dsh-our-free-model): the directory and
  // the bundle registration use the bare name, package.json carries the
  // scoped publisher name. The loader fails arrival when the graph row id
  // differs from the registration id, so the row must key on the bundle id.
  writePlugin(extra, 'alias-pkg', { id: 'alias-pkg', pkgName: '@vendor/alias-pkg', external: [] });
  writePlugin(extra, 'consumer', { id: '@fixture/consumer', external: ['@vendor/alias-pkg/client'] });
  const scanned = scanPackages([], { extraRoots: [extra], env: {} });
  const aliased = scanned.find((p) => p.name === '@vendor/alias-pkg');
  assert.ok(aliased, '别名包应被扫描到');
  assert.equal(aliased.id, 'alias-pkg', '图行 id 应为 bundle 注册 id 而非 package.json 名');
  const { packages, warnings } = pruneUnsatisfiablePlugins(scanned);
  assert.ok(packages.some((p) => p.id === 'alias-pkg'));
  assert.ok(packages.some((p) => p.id === '@fixture/consumer'), '按包名声明的 external 应被满足，不得误剪');
  assert.equal(warnings.length, 0);
  const graph = buildGraph(packages);
  const order = graph.entries.map((e) => e.id);
  assert.ok(order.indexOf('alias-pkg') < order.indexOf('@fixture/consumer'), '按包名解析的依赖应排在消费者之前');
});

test('原生插件标准入口：browser 条件导出优先、根目录即包目录也可扫描', (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-cond-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  const dir = writePlugin(extra, 'cond-pkg', {
    id: '@fixture/cond',
    clientEntry: { types: './lib/client.d.ts', node: './lib/client.node.js', browser: './lib/client.js', default: './lib/client.node.js' },
  });
  fs.writeFileSync(path.join(dir, 'lib', 'client.node.js'), 'window.__ModuleLoader__.load({id:"@fixture/cond-node",factory:()=>({})});');
  const fromRoot = scanPackages([dir], { env: {} });
  assert.equal(fromRoot.length, 1, '根即包目录应被扫描');
  assert.ok(fromRoot[0].clientPath.endsWith(path.join('lib', 'client.js')), `web 平台应选 browser 导出，实际 ${fromRoot[0].clientPath}`);
  assert.equal(fromRoot[0].id, '@fixture/cond');
});

test('profile patch disabled 名单：解析顶层与 insert 子项，扫描时排除并报告', (t) => {
  const patch = [
    '- id: keep-me',
    '  name: "@fixture/keep"',
    '  config:',
    '    models:',
    '      - id: some-model',
    '        name: some-model',
    '- id: off-top',
    "  name: '@fixture/off'",
    '  disabled: true',
    '- insert:',
    '    - id: off-child',
    "      name: 'bare-off'",
    '      disabled: true',
    '    - id: on-child',
    "      name: 'bare-on'",
    '- id: off-by-id-only',
    '  disabled: true',
    '',
  ].join('\n');
  assert.deepEqual(parseDisabledPluginNames(patch).sort(), ['@fixture/off', 'bare-off', 'off-by-id-only']);

  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-disabled-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  writePlugin(extra, 'off', { id: '@fixture/off' });
  writePlugin(extra, 'on', { id: 'bare-on' });
  // The profile disables only the cordis row id; the package's own bundle
  // patch ties that row id to its (bare) package specifier.
  const mappedDir = writePlugin(extra, 'mapped', { id: 'mapped-pkg', pkgName: '@vendor/mapped-pkg' });
  fs.writeFileSync(path.join(mappedDir, 'cordis.patch.yml'), "- insert:\n    - id: off-by-id-only\n      name: 'mapped-pkg'\n      config: {}\n");
  const skips = [];
  const scanned = scanPackages([], {
    extraRoots: [extra],
    env: {},
    disabledNames: parseDisabledPluginNames(patch),
    onSkip: (record) => skips.push(record),
  });
  assert.deepEqual(scanned.map((p) => p.id), ['bare-on']);
  assert.ok(skips.some((s) => s.id === '@fixture/off' && /disabled/.test(s.reason)), '禁用排除应经 onSkip 报告原因');
});

test('符号链接包目录（pnpm 布局）可 following 扫描，循环链接不死循环', (t) => {
  const backing = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-link-target-'));
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-link-root-'));
  t.after(() => {
    fs.rmSync(backing, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
  });
  writePlugin(backing, 'linked', { id: '@fixture/linked' });
  try {
    fs.symlinkSync(path.join(backing, 'linked'), path.join(extra, 'linked-pkg'), 'junction');
    // A self-referential link must terminate via the realpath guard.
    fs.symlinkSync(extra, path.join(extra, 'loop'), 'junction');
  } catch (error) {
    t.skip(`当前平台不可建 junction：${error.message}`);
    return;
  }
  const scanned = scanPackages([], { extraRoots: [extra], env: {} });
  assert.ok(scanned.some((p) => p.id === '@fixture/linked'), '链接指向的包应被发现');
});

test('startPreviewServer：别名图行可取 bundle、包根 assets 可取、穿越仍被拒', async (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-alias-server-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  const dir = writePlugin(extra, 'alias-pkg', { id: 'alias-pkg', pkgName: '@vendor/alias-pkg', external: ['react'] });
  // Hand-written packages keep assets at the package root, not beside lib/.
  fs.mkdirSync(path.join(dir, 'assets', 'icons'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'icons', 'logo.svg'), '<svg>alias</svg>');
  const started = await startPreviewServer({
    distDir: path.join(here, 'dist'),
    roots: [pluginsLib],
    pluginRoots: [extra],
    transportPath: path.join(here, 'gateway-transport.js'),
    port: 0,
  });
  t.after(() => started.close());

  const entry = started.graph.entries.find((e) => e.id === 'alias-pkg');
  assert.ok(entry, '图行应以 bundle 注册 id 出现（alias-pkg）');
  assert.ok(!started.graph.entries.some((e) => e.id === '@vendor/alias-pkg'), '不得以包名另起一行（loader 到达会失败）');
  const bundle = await (await fetch(new URL(entry.url.replace(/^\.\//, ''), started.url))).text();
  assert.ok(bundle.includes('alias-pkg'), 'combo bundle 应为别名包本体');
  const asset = await fetch(new URL('/plugins/alias-pkg/assets/icons/logo.svg', started.url));
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), '<svg>alias</svg>');
  const traversal = await fetch(new URL('/plugins/alias-pkg/assets/../package.json', started.url));
  assert.ok([400, 404].includes(traversal.status), `包根 assets 穿越应被拒，实际 ${traversal.status}`);
});

const NATIVE_SERVER_FILES = {
  'lib/index.js': 'export {};\n',
  'lib/shared/protocol.js': "export const BIND_STATE_PATH = '/qqbot/im-qqbot/bind';\nexport const BIND_MANUAL_PATH = '/qqbot/im-qqbot/bind/manual';\n",
  'lib/setup/routes.js': [
    "import { BIND_STATE_PATH, BIND_MANUAL_PATH } from '../shared/protocol.js';",
    'export function register(webServer) {',
    "  webServer.register({ kind: 'exact', path: BIND_STATE_PATH, handler: () => {} });",
    "  webServer.register({ kind: 'exact', path: BIND_MANUAL_PATH, handler: () => {} });",
    "  webServer.register({ kind: 'prefix', path: '/api/fixture-free', handler: () => {} });",
    "  webServer.register({ kind: 'exact', path: '/api/fixture-free/events', handler: () => {} });",
    "  webServer.register({ kind: 'prefix', path: '/cmc/dsh', handler: () => {} });",
    '}',
    '',
  ].join('\n'),
};

test('extractPluginRoutes 从服务端注册提取路由（常量与字面量），cmc 桥路由不进转发允许名单', (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-routes-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  const dir = writePlugin(extra, 'native-srv', { id: '@fixture/native-srv', serverFiles: NATIVE_SERVER_FILES });
  const routes = extractPluginRoutes(dir, { clientPath: path.join(dir, 'lib', 'client.js') });
  assert.deepEqual(routes, [
    { kind: 'exact', path: '/api/fixture-free/events' },
    { kind: 'exact', path: '/qqbot/im-qqbot/bind' },
    { kind: 'exact', path: '/qqbot/im-qqbot/bind/manual' },
    { kind: 'prefix', path: '/api/fixture-free' },
    { kind: 'prefix', path: '/cmc/dsh' },
  ]);

  const scanned = scanPackages([], { extraRoots: [extra], env: {} });
  const record = scanned.find((p) => p.id === '@fixture/native-srv');
  assert.ok(record, '带服务端半身的原生包应被扫描');
  assert.equal(record.routes.length, 5, '外部包记录应携带提取出的路由允许名单');
});

function startFakeUpstream(t, label) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    hits.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (label === 'always404') return json(404, { error: 'not here' });
    // Mirrors the real qqbot bind-route trust rule: a present Origin must
    // match the Host authority; absent Origin (shell relay) passes.
    if (req.url === '/qqbot/im-qqbot/bind') {
      if (req.headers.origin) return json(403, { error: 'forbidden' });
      return json(200, { phase: 'bound', appId: 'fixture' });
    }
    if (req.url === '/qqbot/im-qqbot/bind/manual' && req.method === 'POST') return json(200, { ok: true, echo: JSON.parse(body || '{}') });
    if (req.url === '/api/fixture-free/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.end('data: {"n":1}\n\n');
      return;
    }
    if (req.url.startsWith('/api/fixture-free/')) return json(200, { upstream: label, url: req.url });
    return json(404, { error: 'not here' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => server.close());
      resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('原生插件服务端半身同源转发：允许名单、标记剥离、显式错误、多宿主回退', async (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-proxy-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  writePlugin(extra, 'native-srv', { id: '@fixture/native-srv', serverFiles: NATIVE_SERVER_FILES });
  const upstream = await startFakeUpstream(t, 'main');
  const upstream404 = await startFakeUpstream(t, 'always404');
  let targets = [upstream.url];
  const started = await startPreviewServer({
    distDir: path.join(here, 'dist'),
    roots: [pluginsLib],
    pluginRoots: [extra],
    transportPath: path.join(here, 'gateway-transport.js'),
    port: 0,
    nativePluginProxy: { resolveTargets: async () => targets },
  });
  t.after(() => started.close());
  const origin = started.url.replace(/\/$/, '');
  const pageFetch = (pathname, init = {}) => fetch(new URL(pathname, started.url), { ...init, headers: { Origin: origin, ...(init.headers || {}) } });

  assert.ok(started.pluginRoutes.some((r) => r.id === '@fixture/native-srv' && r.kind === 'exact' && r.path === '/qqbot/im-qqbot/bind'), '启动图应带原生插件允许名单');

  // 允许名单内 GET：转发到宿主且剥离浏览器标记/凭据头，Host 改写为宿主 authority。
  const bound = await pageFetch('/qqbot/im-qqbot/bind');
  assert.equal(bound.status, 200);
  assert.deepEqual(await bound.json(), { phase: 'bound', appId: 'fixture' });
  const hit = upstream.hits.at(-1);
  assert.equal(hit.headers.origin, undefined, 'Origin 不得转发给宿主');
  assert.equal(hit.headers.authorization, undefined, 'Authorization 不得转发（bridge token 永不出 main 进程）');
  assert.equal(hit.headers.cookie, undefined, 'Cookie 不得转发');
  assert.equal(hit.headers['sec-fetch-site'], undefined, 'Sec-Fetch-Site 不得转发');
  assert.equal(hit.headers.host, new URL(upstream.url).host, 'Host 应为宿主 authority');

  // 无同源标记的请求拒绝，且不触达宿主。
  const hitsBefore = upstream.hits.length;
  const forged = await fetch(new URL('/qqbot/im-qqbot/bind', started.url));
  assert.equal(forged.status, 403);
  assert.equal((await forged.json()).code, 'native-plugin/forbidden-origin');
  assert.equal(upstream.hits.length, hitsBefore);

  // POST 凭据提交类路由：方法与请求体如实转发（用户在插件面板内主动触发）。
  const manual = await pageFetch('/qqbot/im-qqbot/bind/manual', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appId: 'fixture-app' }) });
  assert.equal(manual.status, 200);
  assert.deepEqual((await manual.json()).echo, { appId: 'fixture-app' });

  // 前缀路由与 SSE exact 路由均可达。
  const prefixed = await pageFetch('/api/fixture-free/models?x=1');
  assert.equal(prefixed.status, 200);
  assert.equal((await prefixed.json()).upstream, 'main');
  const events = await pageFetch('/api/fixture-free/events');
  assert.match(events.headers.get('content-type') || '', /text\/event-stream/);
  assert.ok((await events.text()).includes('"n":1'));

  // 非允许名单路径与桥路径绝不转发。
  const hitsBefore2 = upstream.hits.length;
  const evil = await pageFetch('/qqbot/im-qqbot/bind/evil');
  assert.ok([400, 404].includes(evil.status), `exact 之外的子路径不得转发，实际 ${evil.status}`);
  const bridge = await pageFetch('/cmc/dsh/state');
  assert.ok([400, 404].includes(bridge.status), `桥路径不得经预览服转发，实际 ${bridge.status}`);
  assert.equal(upstream.hits.length, hitsBefore2);

  // 多宿主：首个宿主 404（未注册该插件）时回退到下一个存活宿主。
  targets = [upstream404.url, upstream.url];
  const fallback = await pageFetch('/qqbot/im-qqbot/bind');
  assert.equal(fallback.status, 200, '404 应回退到下一个存活宿主');
  assert.equal(upstream404.hits.length, 1, '首宿主应被尝试一次');
  assert.deepEqual(await fallback.json(), { phase: 'bound', appId: 'fixture' });

  // 无宿主在跑：显式 503，不假成功；全部不可达：显式 502。
  targets = [];
  const noHost = await pageFetch('/qqbot/im-qqbot/bind');
  assert.equal(noHost.status, 503);
  assert.equal((await noHost.json()).code, 'native-plugin/host-unavailable');
  targets = ['http://127.0.0.1:1'];
  const dead = await pageFetch('/qqbot/im-qqbot/bind');
  assert.equal(dead.status, 502);
  assert.equal((await dead.json()).code, 'native-plugin/host-unreachable');
});

test('scanPackages 禁用只作用于外部包：内置关键插件不受 disabledNames 影响', (t) => {
  const { builtin, extra } = fixtureRoots(t);
  const scanned = scanPackages([builtin], {
    extraRoots: [extra],
    env: {},
    disabledNames: ['@fixture/base', '@fixture/good', '@deepseek-ai/dsh-client-modules'],
  });
  const ids = scanned.map((p) => p.id);
  assert.ok(ids.includes('@fixture/base'), '内置包不得被 disabledNames 禁用（保护启动集）');
  assert.ok(!ids.includes('@fixture/good'), '外部包仍可被禁用');
});

test('startPreviewServer refresh({disabledNames})：外部插件可启停、上游禁用保留、内置恒在', async (t) => {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-preview-toggle-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  writePlugin(extra, 'togglable', { id: '@fixture/togglable', external: ['react'] });
  writePlugin(extra, 'upstream-off', { id: '@fixture/upstream-off', external: ['react'] });
  const started = await startPreviewServer({
    distDir: path.join(here, 'dist'),
    roots: [pluginsLib],
    pluginRoots: [extra],
    transportPath: path.join(here, 'gateway-transport.js'),
    port: 0,
    disabledNames: ['@fixture/togglable'],
    baseDisabledNames: ['@fixture/upstream-off'],
  });
  t.after(() => started.close());

  assert.equal(started.refresh.length, 1, 'refresh 必须声明参数（调用方按 arity 探测后传 disabledNames）');
  assert.ok(!started.packages.includes('@fixture/togglable'), '启动时用户禁用集应排除该外部插件');
  assert.ok(!started.packages.includes('@fixture/upstream-off'), '启动时上游禁用集应排除该外部插件');
  assert.ok(started.packages.includes('@deepseek-ai/dsh-client-modules'), '内置引导插件恒在');

  // 再启用：用户集清空后该插件回来，上游禁用项仍保留。
  const enabled = started.refresh({ disabledNames: [] });
  assert.ok(enabled.packages.includes('@fixture/togglable'), 'refresh 空用户集应重新启用外部插件');
  assert.ok(started.packages.includes('@fixture/togglable'), '结果对象 packages 应反映重扫');
  assert.ok(!started.packages.includes('@fixture/upstream-off'), '上游禁用项必须跨 refresh 保留');

  // 再次禁用（含误指内置引导 id）：外部插件退出图，内置引导不受影响。
  started.refresh({ disabledNames: ['@fixture/togglable', '@deepseek-ai/dsh-client-modules'] });
  assert.ok(!started.packages.includes('@fixture/togglable'), '再次禁用应退出启动图');
  assert.ok(started.packages.includes('@deepseek-ai/dsh-client-modules'), '指向内置引导的禁用不得生效');
  assert.ok(started.graph.entries.some((e) => e.id === '@deepseek-ai/dsh-client-modules'), '图内引导行保持');
});

test('main.js 白名单只放行 dsh-plugins 的精确形状', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const match = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(match);
  const allowlist = new Function('return [' + match[1] + ']')();
  const allowed = (p) => allowlist.some((pattern) => pattern.test(p));
  assert.ok(allowed('/api/dsh-plugins/tools'));
  for (const bad of [
    '/api/dsh-plugins/tools/echo/call',
    '/api/dsh-plugins/tools/../state',
    '/api/dsh-plugins/evil',
    '/api/dsh-plugins/tools?x=1',
  ]) assert.ok(!allowed(bad), bad);

  const routeMatch = mainSource.match(/const DSH_PLUGIN_CALL_ROUTE = (\/.+?\/);/);
  assert.ok(routeMatch, '应声明 DSH_PLUGIN_CALL_ROUTE');
  const callRoute = new Function('return ' + routeMatch[1])();
  assert.ok(callRoute.test('/api/dsh-plugins/tools/echo_plugin/call'));
  assert.ok(callRoute.test('/api/dsh-plugins/tools/my-tool.v2/call'));
  for (const bad of [
    '/api/dsh-plugins/tools/call',
    '/api/dsh-plugins/tools/../call',
    '/api/dsh-plugins/tools/echo/call/extra',
    '/api/dsh-plugins/evil/call',
  ]) assert.ok(!callRoute.test(bad), bad);
  assert.ok(mainSource.includes("key === 'args'"), 'call body 只允许 {args}');
});

test('main.js 把原生 DSH desktop profile 装进插件根并传 disabled 名单', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'main.js'), 'utf8');
  // The one explicit upstream install location (DSH_HOME-aware), never a
  // blind home-directory scan.
  assert.ok(mainSource.includes("'profiles', 'desktop'"), '应定位 desktop profile');
  assert.ok(mainSource.includes("path.join(nativeProfileDir, 'node_modules')"), '插件根应含 profile node_modules');
  assert.ok(mainSource.includes('disabledNames'), '应把 patch disabled 名单传给 preview server');
  assert.ok(mainSource.includes('parseDisabledPluginNames'), '应解析 profile cordis.patch.yml');
  assert.ok(mainSource.includes('nativePluginProxy'), '应把原生插件服务端转发器传给 preview server');
  assert.ok(mainSource.includes('resolveNativePluginProxyTargets'), '转发目标应来自原生宿主端点发现（不启动宿主）');
  assert.ok(mainSource.includes("'dsh-settings.json'"), '启动时应读取设置 IPC 的持久化文档');
  assert.ok(mainSource.includes('userDisabledPlugins'), '应把用户 disabledPlugins 并入启动禁用集');
  assert.ok(mainSource.includes('baseDisabledNames: upstreamDisabledNames'), '上游禁用项应作为保留基底传入（refresh 不可再启用）');
});
