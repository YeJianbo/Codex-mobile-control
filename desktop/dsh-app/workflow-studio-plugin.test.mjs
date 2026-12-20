// @cmc/workflow-studio 无头验证：扫描/拓扑、preview-server 服务、工厂注册、
// 桌面 bridge 与浏览器 fetch 两条通道、归一化（进度按节点实算）、
// main 进程 chat:api 工作流白名单的正反例。不连真实网关、不发模型消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {scanPackages, buildGraph, startPreviewServer} from './preview-server.mjs';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');
const installedClient = path.join(pluginsLib, '@cmc__workflow-studio', 'lib', 'client.js');
const sourceClient = path.join(here, 'plugins-src', '@cmc', 'workflow-studio', 'lib', 'client.js');

test('scanPackages/buildGraph 收录 @cmc/workflow-studio 且排在 sidebar 之后', () => {
  const packages = scanPackages([pluginsLib]);
  assert.ok(packages.find((p) => p.id === '@cmc/workflow-studio'), 'scanPackages 应发现 @cmc/workflow-studio');
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  assert.ok(ids.includes('@cmc/workflow-studio'));
  assert.ok(ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar') < ids.indexOf('@cmc/workflow-studio'), 'sidebar 先行，footer slot 已定义');
  assert.ok(ids.indexOf('@cmc/activity') < ids.indexOf('@cmc/workflow-studio'), '排在活动插件之后（order 50）');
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
  assert.ok(index.includes('@cmc/workflow-studio'), 'boot graph 应包含插件');
  const entry = started.graph.entries.find((e) => e.id === '@cmc/workflow-studio');
  const bundle = await fetch(new URL(entry.url, started.url));
  assert.equal(bundle.status, 200);
  const body = await bundle.text();
  assert.ok(body.includes('@cmc/workflow-studio'));
  assert.ok(body.includes('sidebar.footer.action'));
  assert.ok(body.includes('sidebar.right.pane.tab'), '右侧页签正文插槽进 bundle');
  assert.ok(body.includes('cmcAutomation'), '右侧页签 kind 进 bundle');
  assert.ok(!body.includes('styles.popover') && body.includes('rightShell'), '无悬浮框、走右侧壳');
  assert.ok(body.includes('runs/detail'));
});

function loadPlugin(env = {}) {
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, JSON, Date, Math, Number, String, Array, Object, Promise, Error, Set, Map,
  };
  sandbox.window = sandbox;
  sandbox.CustomEvent = env.CustomEvent ?? class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  sandbox.localStorage = env.localStorage ?? {getItem: () => null};
  sandbox.dispatchEvent = () => true;
  if (env.dshChat) sandbox.dshChat = env.dshChat;
  if (env.fetch) sandbox.fetch = env.fetch;
  let registration;
  sandbox.__ModuleLoader__ = {load: (reg) => { registration = reg; }};
  const fakeReact = env.react ?? {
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
  assert.equal(registration.id, '@cmc/workflow-studio');
  const exports = registration.factory(require);
  return {exports, sandbox};
}

test('工厂加载并注册 footer.action 入口，坏环境也不抛进 loader', () => {
  const {exports} = loadPlugin();
  assert.equal(exports.inject[0], 'slots');
  const seen = [];
  const ctx = {
    slots: {
      inject: (name, factory) => {
        const reg = factory();
        seen.push({name, options: reg.options, component: reg.component});
      },
      register: (options, component) => ({options, component}),
    },
  };
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.equal(seen.length, 3, '页脚入口 + 右侧页签正文/标题两个键控插槽');
  assert.equal(seen[0].name, 'sidebar.footer.action');
  assert.equal(seen[0].options.id, 'cmc-workflow-studio');
  assert.deepEqual(seen.slice(1).map((s) => s.name), ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']);
  assert.ok(seen.slice(1).every((s) => s.options.key === '@cmc/workflow-studio/right'), '右侧页签键控单例 id');
  const tree = seen[0].component({});
  assert.ok(JSON.stringify(tree).includes('自动化'), '入口已升级为自动化（id 保留 cmc-workflow-studio）');
  assert.doesNotThrow(() => exports.apply({slots: {inject: () => { throw new Error('no slot'); }}}));
});

test('桌面走 dshChat.api（GET 读 / POST 动作），浏览器走同源 fetch + token', async () => {
  const calls = [];
  const desktop = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        return {ok: true};
      },
    },
  });
  const api = desktop.exports.__cmcWorkflowStudio.studioApi;
  await api('GET', 'workflows');
  await api('GET', 'runs?workflowId=wf-1&limit=20');
  await api('GET', 'runs/detail?runId=run-1');
  await api('POST', 'runs/approve', {runId: 'run-1', approvalId: 'a1', decision: 'accept'});
  await api('POST', 'runs/retry', {runId: 'run-1', nodeId: 'n1'});
  await api('POST', 'runs/stop', {runId: 'run-1'});
  await api('GET', 'dag/catalog');
  await api('GET', 'dag/runs');
  await api('GET', 'dag/detail?runId=run-9');
  await api('POST', 'dag/start', {parentId: 'p1', requestId: 'dag-start-1', title: 't', wakeOn: 'all', nodes: []});
  await api('POST', 'dag/stop', {runId: 'run-9'});
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), [
    'GET /api/console-management/workflow-studio/workflows',
    'GET /api/console-management/workflow-studio/runs?workflowId=wf-1&limit=20',
    'GET /api/console-management/workflow-studio/runs/detail?runId=run-1',
    'POST /api/console-management/workflow-studio/runs/approve',
    'POST /api/console-management/workflow-studio/runs/retry',
    'POST /api/console-management/workflow-studio/runs/stop',
    'GET /api/console-management/workflow-studio/dag/catalog',
    'GET /api/console-management/workflow-studio/dag/runs',
    'GET /api/console-management/workflow-studio/dag/detail?runId=run-9',
    'POST /api/console-management/workflow-studio/dag/start',
    'POST /api/console-management/workflow-studio/dag/stop',
  ]);
  assert.deepEqual(calls[3].body, {runId: 'run-1', approvalId: 'a1', decision: 'accept'});

  const fetchCalls = [];
  const browser = loadPlugin({
    localStorage: {getItem: (key) => key === 'cmc.token' ? 'paired-token' : null},
    fetch: async (url, init) => {
      fetchCalls.push({url, init});
      return {ok: true, json: async () => ({workflows: []})};
    },
  });
  await browser.exports.__cmcWorkflowStudio.studioApi('GET', 'runs/detail?runId=run-1');
  assert.equal(fetchCalls[0].url, '/api/console-management/workflow-studio/runs/detail?runId=run-1');
  assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer paired-token');
  assert.ok(!fetchCalls[0].url.includes('paired-token'), 'token 不进 URL');
});

test('归一化：无 id 条目过滤、进度按节点实算、审批问题解析、重试资格', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  assert.deepEqual(
    api.normalizeWorkflows({workflows: [{id: 'wf-1', title: '夜间审查'}, {title: '无 id'}]}).map((w) => w.id),
    ['wf-1'],
  );
  const detail = api.normalizeRunDetail({
    id: 'run-1', workflowId: 'wf-1', status: 'running', goal: '审查',
    nodes: [
      {nodeId: 'n1', ordinal: 1, title: '扫描', status: 'completed', threadId: 'sess-1'},
      {nodeId: 'n2', ordinal: 2, title: '修复', status: 'running', model: 'codex::x', activity: '改 src/a.ts'},
      {nodeId: 'n3', ordinal: 3, title: '验证', status: 'failed'},
      {id: 'n4', title: '无 nodeId 字段只剩 id 时的条目', status: 'pending'},
    ],
    approvals: [{id: 'a1', title: '需要确认', detail: JSON.stringify({questions: [{id: 'q1', question: '选哪个？'}]})}],
    messages: [{id: 'm1', from: 'n1', to: 'n2', text: '交接', createdAt: '2026-01-01T00:00:00Z'}],
  });
  assert.equal(detail.progress.total, 4);
  assert.equal(detail.progress.done, 1);
  assert.equal(detail.failedCount, 1);
  assert.equal(api.activeNodes(detail)[0].nodeId, 'n2');
  assert.equal(api.activeNodes(detail)[0].activity, '改 src/a.ts');
  assert.equal(api.parseApprovalQuestions(detail.approvals[0])[0].id, 'q1');
  assert.equal(api.canRetryNode(detail, detail.nodes[2]), false, '活跃运行不可重试');
  const settled = api.normalizeRunDetail({...detail, status: 'failed'});
  assert.equal(api.canRetryNode(settled, settled.nodes[2]), true);
  assert.equal(api.normalizeRunDetail({}), null);
  assert.equal(api.normalizeRunDetail(null), null);
});

test('ipc/chat.js chat:api 白名单只放行工作流固定读路径与三种动作', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const listMatch = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(listMatch, '应找到白名单');
  const allowlist = new Function('return [' + listMatch[1] + ']')();
  const allowed = (path) => allowlist.some((pattern) => pattern.test(path));
  assert.ok(allowed('/api/console-management/workflow-studio/workflows'));
  assert.ok(allowed('/api/console-management/workflow-studio/runs?workflowId=wf-1&limit=20'));
  assert.ok(allowed('/api/console-management/workflow-studio/runs/detail?runId=run-1'));
  assert.ok(allowed('/api/console-management/workflow-studio/orchestration?limit=12'), 'Dot 编排快照只读');
  assert.ok(allowed('/api/console-management/workflow-studio/orchestration'), '编排快照无参数');
  assert.ok(allowed('/api/console-management/workflow-studio/dag/catalog'), 'dag catalog 只读');
  assert.ok(allowed('/api/console-management/workflow-studio/dag/runs'), 'dag runs 只读');
  assert.ok(allowed('/api/console-management/workflow-studio/dag/detail?runId=run-1'), 'dag detail 只读');
  assert.ok(!allowed('/api/console-management/workflow-studio/dag/start'), 'dag start 不得走 GET 白名单');
  assert.ok(!allowed('/api/console-management/workflow-studio/dag/stop'), 'dag stop 不得走 GET 白名单');
  assert.ok(!allowed('/api/console-management/workflow-studio/dag/catalog?refresh=1'), 'dag catalog 固定形状');
  assert.ok(!allowed('/api/console-management/workflow-studio/dag/detail?runId=../../etc'), 'dag detail id charset');
  assert.ok(!allowed('/api/console-management/workflow-studio/dag/evil'), 'dag 未知子路径');
  const dagStartRoute = eval(mainSource.match(/const DAG_START_ROUTE = (\/.+?\/);/)[1]);
  const dagStopRoute = eval(mainSource.match(/const DAG_STOP_ROUTE = (\/.+?\/);/)[1]);
  assert.ok(dagStartRoute.test('/api/console-management/workflow-studio/dag/start'));
  assert.ok(dagStopRoute.test('/api/console-management/workflow-studio/dag/stop'));
  assert.ok(!dagStartRoute.test('/api/console-management/workflow-studio/dag/start/evil'));
  assert.ok(!dagStopRoute.test('/api/console-management/workflow-studio/dag/runs'));
  const dagValidate = new Function(mainSource.match(/\/\/ dag-validate:start([\s\S]*?)\/\/ dag-validate:end/)[1] + '; return {validateDagStartBody, validateDagStopBody};')();
  const dagBody = (mutate) => {
    const body = {parentId: 'p1', requestId: 'dag-start-123', title: '夜间审查', wakeOn: 'all', nodes: [
      {id: 'n1', type: 'agent', dependsOn: [], text: '扫描\n仓库', model: 'm1', effort: 'high', contextMode: 'selective', paths: ['src/a.ts']},
      {id: 'n2', type: 'barrier', dependsOn: ['n1'], mode: 'all_success'},
    ]};
    if (mutate) mutate(body);
    return body;
  };
  assert.equal(dagValidate.validateDagStartBody(dagBody()), true);
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.parentId = 'thread:abc.123'; })), true, '父 id 可含冒号与点（按服务端返回字段）');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'build', dependsOn: ['n1']}; })), true, 'build 形状过桥接（父会话可用性服务端复核）');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'build', dependsOn: ['n1'], command: 'npm run build'}; })), false, 'build 禁 command 键');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'verify', dependsOn: ['n1'], text: '跑一下'}; })), false, 'verify 禁 text 键（只选类型）');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[0].command = 'npm run build'; })), false, '禁 command');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1].cwd = 'C:/x'; })), false, '禁 cwd');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[0].env = {}; })), false, '禁 env');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.permission = 'full'; })), false, 'start 禁多余键');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[0].dependsOn = ['n2']; })), false, '成环拒绝');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { delete b.nodes[0].model; })), false, 'agent 必须选模型');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[0].text = '/goal 做事'; })), false, 'agent 任务禁 /goal 开头');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1].dependsOn = ['missing']; })), false, '未知前置拒绝');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1].dependsOn = []; })), false, 'barrier 至少一个前置');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'handoff', dependsOn: ['n1'], summary: '交接摘要'}; })), true, 'handoff 纯摘要');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'handoff', dependsOn: ['n1'], summary: '交接摘要', model: 'm1'}; })), false, 'handoff 禁模型');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'handoff', dependsOn: ['n1']}; })), false, 'handoff 必须摘要');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'condition', dependsOn: [], condition: {field: 'success', equals: true}}; })), false, 'condition 恰一前置（零）');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'condition', dependsOn: ['n1'], condition: {field: 'status', equals: 'succeeded'}}; })), true, 'condition status 等于字符串');
  assert.equal(dagValidate.validateDagStartBody(dagBody((b) => { b.nodes[1] = {id: 'n2', type: 'condition', dependsOn: ['n1'], condition: {field: 'exitCode', gt: 0}}; b.nodes.push({id: 'n3', type: 'diff', dependsOn: ['n1']}); b.nodes[1].dependsOn = ['n1', 'n3']; })), false, 'condition 恰一前置（多）');
  assert.equal(dagValidate.validateDagStopBody({runId: 'run-1'}), true);
  assert.equal(dagValidate.validateDagStopBody({runId: 'dag:1.2'}), true, 'runId 宽松长度（与服务端一致）');
  assert.equal(dagValidate.validateDagStopBody({runId: 'run-1', extra: 1}), false);
  // 前端 buildDagStartBody 的全类型输出必须能过桥接验参（两端白名单对齐）。
  const dagApi = loadPlugin().exports.__cmcWorkflowStudio;
  const dagCatalogAll = dagApi.normalizeDagCatalog({
    parents: [{id: 'parent-1', title: 'P', projectPath: '', commandTypes: ['build', 'test', 'verify']}],
    models: [{model: 'm1', name: 'M', reasoningEfforts: ['high']}],
    types: ['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test', 'verify'],
  });
  const mkNode = (key, type, patch = {}) => Object.assign(dagApi.createDagNode(key, type), patch);
  const allTypesDraft = {title: '全类型', parentId: 'parent-1', wakeOn: 'all', nodes: [
    mkNode('n1', 'agent', {label: 'A', text: '做\n事', model: 'm1', effort: 'high', contextMode: 'selective', pathsText: 'src/a.ts'}),
    mkNode('n2', 'diff', {label: 'D', text: '看差异', pathsText: 'src/b.ts', dependsOn: ['n1']}),
    mkNode('n3', 'barrier', {label: 'B', mode: 'all_settled', dependsOn: ['n2']}),
    mkNode('n4', 'condition', {label: 'C', conditionField: 'diffStat.filesChanged', conditionGt: '2', dependsOn: ['n3']}),
    mkNode('n5', 'handoff', {label: 'H', summary: '交接摘要', pathsText: 'src/c.ts', dependsOn: ['n4']}),
    mkNode('n6', 'build', {label: '构建', dependsOn: ['n5']}),
    mkNode('n7', 'test', {label: '测试', dependsOn: ['n6']}),
    mkNode('n8', 'verify', {label: '校验', dependsOn: ['n7']}),
  ]};
  assert.deepEqual(JSON.parse(JSON.stringify(dagApi.validateDagDraft(allTypesDraft, dagCatalogAll))), {});
  assert.equal(dagValidate.validateDagStartBody({...dagApi.buildDagStartBody(allTypesDraft), requestId: 'dag-start-12345678'}), true, 'builder 输出过桥接验参');
  const reusedDraft = dagApi.draftFromDagRun(dagApi.normalizeDagDetail({run: {...dagApi.buildDagStartBody(allTypesDraft), id: 'dag-old', status: 'blocked'}}), dagCatalogAll);
  assert.equal(reusedDraft.title, '全类型', '再用草稿标题不加副本');
  assert.equal(dagValidate.validateDagStartBody({...dagApi.buildDagStartBody(reusedDraft), requestId: 'dag-start-87654321'}), true, '再用草稿重跑体过桥接验参');
  for (const bad of [
    '/api/console-management/workflow-studio/workflows/new',
    '/api/console-management/workflow-studio/runs',
    '/api/console-management/workflow-studio/runs/detail?runId=../../etc',
    '/api/console-management/workflow-studio/chat?workflowId=wf-1',
    '/api/console-management/workflow-studio/runs/start',
    '/api/console-management/activity/evil',
  ]) {
    assert.ok(!allowed(bad), bad);
  }
  const routeMatch = mainSource.match(/const WORKFLOW_RUN_ACTION_ROUTE = (\/.+?\/);/);
  assert.ok(routeMatch, '应找到动作路由');
  const actionRoute = eval(routeMatch[1]);
  for (const ok of ['stop', 'retry', 'approve', 'continue']) {
    assert.ok(actionRoute.test(`/api/console-management/workflow-studio/runs/${ok}`), ok);
  }
  for (const bad of ['start', 'approve/evil', 'STOP']) {
    assert.ok(!actionRoute.test(`/api/console-management/workflow-studio/runs/${bad}`), bad);
  }
  // 动作 handler 的 body 校验必须存在且按动作分形（stop 单字段等）。
  assert.ok(mainSource.includes("target.endsWith('/stop')"), 'stop 分形校验');
  assert.ok(mainSource.includes("target.endsWith('/continue')"), 'continue 分形校验（三字段+稳定 requestId）');
  assert.ok(mainSource.includes("['accept', 'decline'].includes(body.decision)"), 'approve decision 枚举');
});

test('ipc/chat.js chat:api 定时任务精确接入：列表/targets 读与新建/编辑/删除/立即执行写形状', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const listMatch = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(listMatch, '应找到白名单');
  const allowlist = new Function('return [' + listMatch[1] + ']')();
  const allowed = (path) => allowlist.some((pattern) => pattern.test(path));
  // GET /api/automations：无参数或单个 harness 枚举（与服务端 automationHarness 同表）
  assert.ok(allowed('/api/automations'));
  for (const harness of ['codex', 'claude', 'antigravity', 'agy-desktop', 'grok', 'deepseek', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp']) {
    assert.ok(allowed('/api/automations?harness=' + harness), harness);
  }
  assert.ok(!allowed('/api/automations?harness=evil'), '未知 harness 拒绝');
  assert.ok(!allowed('/api/automations?foo=1'), '未知 query 拒绝');
  assert.ok(!allowed('/api/automations?harness=codex&q=x'), '列表不带多余参数');
  assert.ok(!allowed('/api/automations/targets'), 'targets 不走列表白名单，由专用校验接管');
  assert.ok(!allowed('/api/automations/gateway-11111111-2222-4333-8444-555555555555'), '单项 GET 不放行');

  const auto = new Function(mainSource.match(/\/\/ automation-validate:start([\s\S]*?)\/\/ automation-validate:end/)[1]
    + '; return {validateAutomationTargetsPath, validateAutomationEditBody, validateAutomationSchedule, validateAutomationRunBody};')();
  // GET /api/automations/targets：参数任意顺序、各自至多一次，值域同服务端 query 模式。
  for (const ok of [
    '/api/automations/targets',
    '/api/automations/targets?harness=agy-desktop&q=',
    '/api/automations/targets?harness=codex&q=%E4%BC%9A%E8%AF%9D',
    '/api/automations/targets?q=abc&limit=60&harness=zcode',
    '/api/automations/targets?limit=500',
    '/api/automations/targets?q=a+b',
  ]) {
    assert.equal(auto.validateAutomationTargetsPath(ok), true, ok);
  }
  for (const bad of [
    '/api/automations/targets?harness=evil',
    '/api/automations/targets?limit=0',
    '/api/automations/targets?limit=501',
    '/api/automations/targets?limit=12x',
    '/api/automations/targets?foo=1',
    '/api/automations/targets?harness=codex&harness=zcode',
    '/api/automations/targets?limit=60&limit=61',
    '/api/automations/targets?harness',
    '/api/automations/targets?q=a&&limit=1',
    '/api/automations/targets?q=%ZZ',
    '/api/automations/targets?q=a b',
    '/api/automations/targets?q=a#frag',
    '/api/automations/targets?q=' + 'a'.repeat(201),
    '/api/automations/targets2?q=x',
    '/api/automations/target',
  ]) {
    assert.equal(auto.validateAutomationTargetsPath(bad), false, bad);
  }

  // 写路由 id 形状：Codex 原生/gateway- 与 zcode:/deepseek: 前缀（编码或原文冒号皆可）。
  const createRoute = eval(mainSource.match(/const AUTOMATION_CREATE_ROUTE = (\/.+?\/);/)[1]);
  const itemRoute = eval(mainSource.match(/const AUTOMATION_ITEM_ROUTE = (\/.+?\/);/)[1]);
  const runRoute = eval(mainSource.match(/const AUTOMATION_RUN_ROUTE = (\/.+?\/);/)[1]);
  assert.ok(createRoute.test('/api/automations'));
  assert.ok(!createRoute.test('/api/automations/'));
  assert.ok(!createRoute.test('/api/automations/gateway-x'));
  for (const ok of ['gateway-11111111-2222-4333-8444-555555555555', 'mobile-11111111-2222-4333-8444-555555555555', 'dxo-xd3', 'zcode%3Anative-task', 'zcode:native-task', 'deepseek%3Aabc-123']) {
    assert.ok(itemRoute.test('/api/automations/' + ok), ok);
    assert.ok(runRoute.test('/api/automations/' + ok + '/run'), ok + '/run');
  }
  for (const bad of ['', 'a/b', 'a b', 'a%2Fb', 'a'.repeat(201)]) {
    assert.ok(!itemRoute.test('/api/automations/' + bad), bad || '(空)');
  }
  assert.ok(!runRoute.test('/api/automations/gateway-x/run/evil'));
  assert.ok(!runRoute.test('/api/automations/gateway-x/runx'));

  // POST/PATCH body 镜像服务端 automationEdit（strict）+ 调度超精细校验。
  const editBody = (mutate) => {
    const body = {name: '夜间检查', prompt: '看一下\n进度', threadId: 'codex-11111111-2222-4333-8444-555555555555', schedule: {frequency: 'MINUTELY', interval: 5}};
    if (mutate) mutate(body);
    return body;
  };
  assert.equal(auto.validateAutomationEditBody(editBody()), true);
  assert.equal(auto.validateAutomationEditBody({status: 'PAUSED'}), true, '仅改启停的 PATCH 体');
  assert.equal(auto.validateAutomationEditBody(editBody((b) => { b.model = 'zcode::provider/model-1'; b.effort = ''; })), true, 'zcode 模型+空 effort（保留会话默认强度）');
  assert.equal(auto.validateAutomationEditBody(editBody((b) => { b.schedule = {frequency: 'ONCE', interval: 1, at: Date.now() + 3600000}; })), true, '一次性');
  assert.equal(auto.validateAutomationEditBody(editBody((b) => { b.schedule = {frequency: 'WEEKLY', interval: 1, hour: 9, minute: 30, days: ['MO', 'FR']}; })), true, '每周');
  assert.equal(auto.validateAutomationEditBody(editBody((b) => { b.schedule = {frequency: 'DAILY', interval: 2}; })), true, '间隔-only 日程（服务端遗留接受）');
  for (const bad of [
    {},
    {status: 'COMPLETED'},
    {unknown: 1},
    editBody((b) => { b.name = '   '; }),
    editBody((b) => { b.name = 'x'.repeat(201); }),
    editBody((b) => { b.prompt = '  '; }),
    editBody((b) => { b.threadId = 'bad id'; }),
    editBody((b) => { b.threadId = ''; }),
    editBody((b) => { b.model = 'has space'; }),
    editBody((b) => { b.effort = 'x'.repeat(101); }),
    editBody((b) => { b.schedule = {frequency: 'ONCE', interval: 2, at: Date.now() + 1000}; }),
    editBody((b) => { b.schedule = {frequency: 'ONCE', interval: 1}; }),
    editBody((b) => { b.schedule = {frequency: 'HOURLY', interval: 1, hour: 9, minute: 0}; }),
    editBody((b) => { b.schedule = {frequency: 'WEEKLY', interval: 1, hour: 9, minute: 0}; }),
    editBody((b) => { b.schedule = {frequency: 'DAILY', interval: 1, hour: 24, minute: 0}; }),
    editBody((b) => { b.schedule = {frequency: 'DAILY', interval: 0}; }),
    editBody((b) => { b.schedule = {frequency: 'DAILY', interval: 1, hour: 9}; }),
    editBody((b) => { b.schedule = {frequency: 'MINUTELY', interval: 1, at: 123}; }),
    editBody((b) => { b.schedule = {frequency: 'DAILY', interval: 1, hour: 9, minute: 0, days: ['MO']}; }),
    editBody((b) => { b.schedule = {frequency: 'DAILY', interval: 1, timeZone: 'Asia/Shanghai'}; }),
  ]) {
    assert.equal(auto.validateAutomationEditBody(bad), false, JSON.stringify(bad).slice(0, 80));
  }

  // POST /run body：精确两字段，requestId 必须是 uuid，expectedUpdatedAt 非负整数。
  const runBody = (patch = {}) => ({requestId: '11111111-2222-4333-8444-555555555555', expectedUpdatedAt: 1712345678901, ...patch});
  assert.equal(auto.validateAutomationRunBody(runBody()), true);
  assert.equal(auto.validateAutomationRunBody(runBody({expectedUpdatedAt: 0})), true);
  assert.equal(auto.validateAutomationRunBody({requestId: 'not-a-uuid', expectedUpdatedAt: 1}), false);
  assert.equal(auto.validateAutomationRunBody(runBody({expectedUpdatedAt: -1})), false);
  assert.equal(auto.validateAutomationRunBody(runBody({expectedUpdatedAt: 1.5})), false);
  assert.equal(auto.validateAutomationRunBody(runBody({extra: 1})), false);
  assert.equal(auto.validateAutomationRunBody({requestId: '11111111-2222-4333-8444-555555555555'}), false);

  // handler 接线：读走专用 targets 校验，写按方法+路由分派（DELETE 不带 body 转发）。
  assert.ok(mainSource.includes("method === 'GET' && validateAutomationTargetsPath(target)"), 'targets GET 接线');
  assert.ok(mainSource.includes("(method === 'POST' && AUTOMATION_CREATE_ROUTE.test(target))"), '新建接线');
  assert.ok(mainSource.includes("(method === 'PATCH' && AUTOMATION_ITEM_ROUTE.test(target))"), '编辑接线');
  assert.ok(mainSource.includes("method === 'DELETE' && AUTOMATION_ITEM_ROUTE.test(target)"), '删除接线');
  assert.ok(mainSource.includes("method === 'POST' && AUTOMATION_RUN_ROUTE.test(target)"), '立即执行接线');
  assert.ok(mainSource.includes('validateAutomationEditBody(body)'), '编辑 body 校验接线');
  assert.ok(mainSource.includes('validateAutomationRunBody(body)'), '执行 body 校验接线');
});

test('copyLocalPlugins 把 workflow-studio 源拷进目标 plugins-lib', async (t) => {
  const os = await import('node:os');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-workflow-studio-prepare-'));
  t.after(() => fs.rmSync(target, {recursive: true, force: true}));
  const {copyLocalPlugins} = await import('./prepare-assets.mjs');
  copyLocalPlugins(target);
  const copied = path.join(target, '@cmc__workflow-studio', 'lib', 'client.js');
  assert.ok(fs.existsSync(copied));
  assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(sourceClient, 'utf8'));
  assert.ok(scanPackages([target]).some((p) => p.id === '@cmc/workflow-studio'));
});

const flushAsync = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

test('定向打开归一 + 详情一键去协作台：事件形状精确、无 run 不派发', () => {
  const {exports, sandbox} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v)); // vm realm 对象与本 realm 原型不同，先转纯 JSON 再深比
  assert.deepEqual(plain(api.normalizeWorkflowOpenDetail({kind: 'workflows', workflowId: 'wf-1', runId: 'run-1'})), {workflowId: 'wf-1', runId: 'run-1'});
  assert.deepEqual(plain(api.normalizeWorkflowOpenDetail({kind: 'workflows'})), {workflowId: '', runId: ''});
  assert.deepEqual(plain(api.normalizeWorkflowOpenDetail(null)), {workflowId: '', runId: ''});
  assert.deepEqual(plain(api.normalizeWorkflowOpenDetail('nope')), {workflowId: '', runId: ''});
  assert.deepEqual(plain(api.normalizeWorkflowOpenDetail({runId: 42, workflowId: 'wf-1'})), {workflowId: 'wf-1', runId: ''});
  const sent = [];
  sandbox.dispatchEvent = (event) => { sent.push(event); return true; };
  api.openHuddleForRun({id: 'run-1', workflowId: 'wf-1', status: 'running'});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'cmc-huddle:open');
  assert.deepEqual(plain(sent[0].detail), {groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1'});
  api.openHuddleForRun({runId: 'run-2'});
  assert.deepEqual(plain(sent[1].detail), {groupId: 'workflow:run-2', runId: 'run-2'});
  api.openHuddleForRun({});
  api.openHuddleForRun(null);
  assert.equal(sent.length, 2, '无 run 号不得派发协作台打开（不误开别组）');
});

test('面板监听 cmc:open-panel：带 runId 直接读 runs/detail 精确打开，无参/异 kind 不读详情', async () => {
  const calls = [];
  const effects = [];
  const listeners = {};
  const react = {
    useState: (initial) => [typeof initial === 'function' ? undefined : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: (fn) => { effects.push(fn); },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
  const {exports, sandbox} = loadPlugin({
    react,
    dshChat: {api: async (method, p) => {
      calls.push(method + ' ' + p);
      if (p.includes('run-bad')) throw new Error('运行不存在');
      return {id: 'run-9', workflowId: 'wf-9', status: 'running', goal: '夜间审查', nodes: []};
    }},
  });
  sandbox.addEventListener = (type, fn) => { listeners[type] = fn; };
  sandbox.removeEventListener = () => {};
  exports.__cmcWorkflowStudio.WorkflowStudioPanel({});
  assert.ok(effects.length >= 1, '应捕获监听 effect');
  effects[0](); // 面板内第一个 effect 即 open-panel 监听注册
  assert.equal(typeof listeners['cmc:open-panel'], 'function');
  const openPanel = listeners['cmc:open-panel'];
  // 无参泛打开：只开面板，不读任何详情
  openPanel({detail: {kind: 'workflows'}});
  await flushAsync();
  assert.deepEqual(calls, [], '无参不得读 runs/detail');
  // 异 kind 不响应
  openPanel({detail: {kind: 'assistant'}});
  await flushAsync();
  assert.deepEqual(calls, []);
  // 带回执 run：不等列表，直接 runs/detail 精确读本次运行（并行第二 run 也只读自己）
  openPanel({detail: {kind: 'workflows', workflowId: 'wf-9', runId: 'run-9'}});
  await flushAsync();
  assert.deepEqual(calls, ['GET /api/console-management/workflow-studio/runs/detail?runId=run-9']);
  // 详情失败：只尝试本次 run 并留在详情区报错，不回退读别的运行
  openPanel({detail: {kind: 'workflows', workflowId: 'wf-bad', runId: 'run-bad'}});
  await flushAsync();
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('runs/detail?runId=run-bad'));
  assert.ok(!calls.some((c) => c.includes('runs?workflowId=')), '定向打开不依赖列表定位');
});

const dagCatalogFixture = () => ({
  parents: [
    {id: 'parent-1', title: '主会话一', projectPath: 'F:/work', commandTypes: ['verify', 'build', 'build', 'evil']},
    {title: '无 id 父会话'},
  ],
  models: [
    {model: 'provider::model-1', name: '模型一', reasoningEfforts: ['low', 'high', 'high', 42]},
    {name: '无 model'},
  ],
  types: ['build', 'agent', 'barrier', 'condition', 'unknown-type'],
});

test('dag catalog 归一：父会话/模型过滤、强度去重、类型按规范序且只留服务端给出', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const catalog = api.normalizeDagCatalog(dagCatalogFixture());
  assert.deepEqual(plain(catalog.parents), [{id: 'parent-1', title: '主会话一', projectPath: 'F:/work', commandTypes: ['build', 'verify']}]);
  assert.deepEqual(plain(catalog.models), [{model: 'provider::model-1', name: '模型一', reasoningEfforts: ['low', 'high']}]);
  assert.deepEqual(plain(catalog.types), ['agent', 'condition', 'barrier', 'build']);
  assert.deepEqual(plain(api.normalizeDagCatalog(null)), {parents: [], models: [], types: []});
  assert.equal(api.statusLabel('succeeded'), '成功');
  assert.equal(api.statusLabel('blocked'), '已阻塞');
});

test('dag runs/detail 归一：{run} 包装、节点批次/证据/等待/租约、进度按 succeeded 实算', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const run = {
    id: 'dag-run-1', title: '夜间审查', parentId: 'parent-1', projectPath: 'F:/work', status: 'running', batchId: 'batch-7',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:05:00Z',
    nodes: [
      {id: 'n1', type: 'agent', label: '扫描', dependsOn: [], status: 'succeeded', batchId: 'batch-7', summary: '扫完', evidence: {files: 3}, leasePaths: ['src/a.ts']},
      {id: 'n2', type: 'build', dependsOn: ['n1'], status: 'running', waitingReason: '等待扫描'},
      {id: 'n3', type: 'verify', dependsOn: ['n2'], status: 'queued'},
    ],
  };
  const detail = api.normalizeDagDetail({run});
  assert.equal(detail.id, 'dag-run-1');
  assert.equal(detail.batchId, 'batch-7');
  assert.deepEqual(JSON.parse(JSON.stringify(detail.progress)), {done: 1, total: 3});
  assert.equal(detail.nodes[0].evidence, '{"files":3}');
  assert.deepEqual(JSON.parse(JSON.stringify(detail.nodes[0].leasePaths)), ['src/a.ts']);
  assert.equal(detail.nodes[1].waitingReason, '等待扫描');
  assert.equal(api.normalizeDagDetail(run).id, 'dag-run-1', '直接 Run 对象也兼容');
  assert.deepEqual(api.normalizeDagRuns({runs: [run, {title: '无 id'}]}).map((r) => r.id), ['dag-run-1']);
  assert.equal(api.normalizeDagDetail({}), null);
  assert.equal(api.normalizeDagDetail(null), null);
});

test('dag 草稿校验与请求体：分类型字段白名单、条件/汇合/上下文、环与强度校验', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const catalog = api.normalizeDagCatalog({
    parents: [{id: 'parent-1', title: '主会话', projectPath: ''}],
    models: [{model: 'm1', name: '模型一', reasoningEfforts: ['low', 'high']}],
    types: ['agent', 'diff', 'condition', 'barrier', 'handoff'],
  });
  const node = (patch) => ({...api.createDagNode(patch.key, patch.type || 'agent'), ...patch});
  const draft = {
    title: ' 夜间审查 ', parentId: 'parent-1', wakeOn: 'each',
    nodes: [
      node({key: 'n1', label: '扫描', text: '扫描仓库', model: 'm1', effort: 'high', contextMode: 'selective', pathsText: 'src/a.ts\n src/b.ts '}),
      node({key: 'n2', type: 'barrier', label: '汇合', mode: 'any_success', dependsOn: ['n1']}),
      node({key: 'n3', type: 'handoff', label: '交接', summary: '交给判定', text: '不该发送', model: 'm1', effort: 'high', contextMode: 'selective', dependsOn: ['n2']}),
      node({key: 'n4', type: 'condition', label: '判定', conditionField: 'exitCode', conditionGt: '0', dependsOn: ['n3']}),
    ],
  };
  assert.deepEqual(plain(api.validateDagDraft(draft, catalog)), {});
  assert.deepEqual(plain(api.buildDagStartBody(draft)), {
    parentId: 'parent-1', title: '夜间审查', wakeOn: 'each',
    nodes: [
      {id: 'n1', type: 'agent', dependsOn: [], label: '扫描', model: 'm1', effort: 'high', text: '扫描仓库', contextMode: 'selective', paths: ['src/a.ts', 'src/b.ts']},
      {id: 'n2', type: 'barrier', dependsOn: ['n1'], label: '汇合', mode: 'any_success'},
      {id: 'n3', type: 'handoff', dependsOn: ['n2'], label: '交接', summary: '交给判定' },
      {id: 'n4', type: 'condition', dependsOn: ['n3'], label: '判定', condition: {field: 'exitCode', gt: 0}},
    ],
  });
  const bodyText = JSON.stringify(api.buildDagStartBody(draft));
  for (const forbidden of ['"command"', '"cwd"', '"env"']) assert.ok(!bodyText.includes(forbidden), forbidden);
  const errsOf = (mutate) => {
    const copy = JSON.parse(JSON.stringify(draft));
    mutate(copy);
    return api.validateDagDraft(copy, catalog);
  };
  assert.ok(errsOf((d) => { d.nodes[0].dependsOn = ['n2']; })['dag-node-n1-depends'], '成环');
  assert.ok(errsOf((d) => { d.nodes[0].dependsOn = ['n1']; })['dag-node-n1-depends'], '自依赖');
  assert.ok(errsOf((d) => { d.nodes[0].pathsText = ''; })['dag-node-n1-paths'], 'selective 无路径');
  assert.ok(errsOf((d) => { d.nodes[0].model = ''; })['dag-node-n1-effort'], '强度无模型');
  assert.ok(errsOf((d) => { d.nodes[0].model = ''; })['dag-node-n1-model'], 'agent 必须选模型（无默认模型占位）');
  assert.ok(errsOf((d) => { d.nodes[0].text = '/goal 做事'; })['dag-node-n1-text'], '任务禁 /goal 开头');
  assert.ok(errsOf((d) => { d.nodes[2].summary = ''; })['dag-node-n3-summary'], 'handoff 必须摘要');
  assert.ok(errsOf((d) => { d.nodes[3].dependsOn = []; })['dag-node-n4-depends'], 'condition 恰一前置（零）');
  assert.ok(errsOf((d) => { d.nodes[3].dependsOn = ['n1', 'n3']; })['dag-node-n4-depends'], 'condition 恰一前置（多）');
  assert.ok(errsOf((d) => { d.nodes[1].dependsOn = []; })['dag-node-n2-depends'], 'barrier 至少一前置');
  assert.deepEqual(plain(errsOf((d) => { d.nodes[3].conditionField = 'status'; d.nodes[3].conditionEquals = 'succeeded'; })), {}, 'condition status 草稿合法');
  assert.ok(errsOf((d) => { d.nodes[0].effort = 'max'; })['dag-node-n1-effort'], '强度不在目录');
  assert.ok(errsOf((d) => { d.parentId = 'ghost'; }).parentId, '父会话不在目录');
  assert.ok(errsOf((d) => { d.nodes[3].conditionGt = ''; })['dag-node-n4-condition'], '数值条件无值');
  assert.ok(errsOf((d) => { d.nodes[0].text = ' '; })['dag-node-n1-text'], 'agent 无任务');
  const noBuild = api.normalizeDagCatalog({parents: catalog.parents, models: catalog.models, types: ['agent']});
  assert.ok(api.validateDagDraft({...draft, nodes: [node({key: 'n1', type: 'build'})]}, noBuild)['dag-node-n1-type'], '目录隐藏的类型不可选');
  assert.equal(api.createDagDraft(catalog).parentId, 'parent-1', '默认选第一个父会话');
  assert.equal(api.createDagDraft(catalog).nodes[0].model, 'm1', 'agent 默认首个真实模型（展示实际值）');
  assert.equal(api.DAG_ACTIVE_RUN.has('running'), true);
  assert.equal(api.DAG_ACTIVE_RUN.has('blocked'), false, 'blocked 是终态不轮询');
  assert.deepEqual(plain(api.dagPathsFromText(' a.ts\r\n\n b.ts ')), ['a.ts', 'b.ts']);
});

test('dag Huddle 精确批次跳转：batch:<id> 组、无批次不派发', () => {
  const {exports, sandbox} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const sent = [];
  sandbox.dispatchEvent = (event) => { sent.push(event); return true; };
  assert.equal(api.openHuddleForDagRun({id: 'dag-run-1', batchId: 'batch-7'}), true);
  assert.equal(sent[0].type, 'cmc-huddle:open');
  assert.deepEqual(plain(sent[0].detail), {groupId: 'batch:batch-7', batchId: 'batch-7', runId: 'dag-run-1'});
  assert.equal(api.openHuddleForDagBatch('batch-8', 'dag-run-1'), true);
  assert.deepEqual(plain(sent[1].detail), {groupId: 'batch:batch-8', batchId: 'batch-8', runId: 'dag-run-1'});
  assert.equal(api.openHuddleForDagRun({id: 'dag-run-2'}), false);
  assert.equal(api.openHuddleForDagRun(null), false);
  assert.equal(sent.length, 2, '无批次不得派发');
  assert.equal(api.dagBatchGroupId(''), '');
});

test('DagComposer 表单语义：label/for 与具名控件、必填、依赖区随节点出现', () => {
  const react = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: () => {}, useCallback: (fn) => fn, useMemo: (fn) => fn(),
  };
  const {exports} = loadPlugin({react});
  const catalog = exports.__cmcWorkflowStudio.normalizeDagCatalog({
    parents: [{id: 'parent-1', title: '主会话', projectPath: 'F:/work'}],
    models: [{model: 'm1', name: '模型一', reasoningEfforts: ['high']}],
    types: ['agent', 'barrier'],
  });
  const tree = exports.__cmcWorkflowStudio.DagComposer({catalog, catalogError: '', busy: false, onReload: () => {}, onStart: () => {}});
  const text = JSON.stringify(tree);
  for (const needle of ['dag-title', 'dagTitle', 'dag-parent', '父会话', 'dag-wake-each', 'dag-wake-all', 'dag-node-n1-type', 'dag-node-n1-text', 'dag-node-n1-model', '新建编排', '运行编排']) {
    assert.ok(text.includes(needle), needle);
  }
  assert.ok(!text.includes('dag-node-n1-depends-n1'), '单节点不渲染前置勾选');
  assert.ok(!text.includes('默认模型'), '去掉默认模型占位');
  assert.ok(text.includes('"value":"m1"'), '模型默认首项展示实际值');
  const loading = exports.__cmcWorkflowStudio.DagComposer({catalog: null, catalogError: '网关离线', busy: false, onReload: () => {}, onStart: () => {}});
  assert.ok(JSON.stringify(loading).includes('重新读取'));
  const reused = exports.__cmcWorkflowStudio.draftFromDagRun({
    id: 'dag-old', title: '夜间审查', parentId: 'parent-1', wakeOn: 'each', status: 'blocked',
    nodes: [
      {id: 'n1', type: 'agent', label: '扫描', text: '扫描', model: 'm1', effort: 'high', contextMode: 'selective', paths: ['src/a.ts'], status: 'succeeded'},
      {id: 'n2', type: 'handoff', label: '交接', summary: '交接摘要', dependsOn: ['n1'], status: 'succeeded'},
    ],
  }, catalog);
  const editTree = exports.__cmcWorkflowStudio.DagComposer({catalog, catalogError: '', busy: false, onReload: () => {}, onStart: () => {}, initialDraft: reused, heading: '编辑编排'});
  const editText = JSON.stringify(editTree);
  assert.ok(editText.includes('编辑编排'), '再用时标题为编辑编排');
  assert.ok(editText.includes('夜间审查'), '再用草稿带入原标题');
  assert.ok(editText.includes('dag-node-n2-summary'), '再用草稿带入 handoff 摘要');
  assert.ok(editText.includes('dag-node-n2-depends-n1'), '再用草稿带入依赖勾选');
});

test('dag 再用草稿映射：标题原样、父会话/参数/依赖保留、坏 id 重编号、status 条件', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const catalog = api.normalizeDagCatalog({
    parents: [{id: 'thread:x.1', title: '主会话', projectPath: ''}],
    models: [{model: 'm1', name: '模型一', reasoningEfforts: ['high']}],
    types: ['agent', 'diff', 'condition', 'barrier', 'handoff'],
  });
  const run = {
    id: 'dag-old', title: '夜间审查', parentId: 'thread:x.1', wakeOn: 'each', status: 'blocked', batchId: 'batch-1',
    nodes: [
      {id: 'n1', type: 'agent', label: '扫描', text: '扫描仓库', model: 'm1', effort: 'high', contextMode: 'selective', paths: ['src/a.ts'], status: 'succeeded', summary: '执行结果不应进草稿任务'},
      {id: 'n2', type: 'handoff', label: '交接', summary: '交接摘要', dependsOn: ['n1'], status: 'succeeded'},
      {id: 'n3', type: 'barrier', label: '汇合', mode: 'any_success', dependsOn: ['n2'], status: 'blocked'},
      {id: 'bad id!', type: 'condition', label: '判定', condition: {field: 'status', equals: 'succeeded'}, dependsOn: ['n3'], status: 'blocked'},
    ],
  };
  const draft = api.draftFromDagRun(api.normalizeDagDetail({run}), catalog);
  assert.equal(draft.title, '夜间审查', '标题不加副本后缀');
  assert.equal(draft.parentId, 'thread:x.1', '父会话含冒号点原样带入');
  assert.equal(draft.wakeOn, 'each', '运行带 wakeOn 时草稿保留（服务端当前不回则默认整批）');
  assert.deepEqual(draft.nodes.map((n) => n.key), ['n1', 'n2', 'n3', 'n4'], '坏 id 重编号为 n4');
  assert.equal(draft.nodes[0].model, 'm1');
  assert.equal(draft.nodes[0].effort, 'high');
  assert.equal(draft.nodes[0].contextMode, 'selective');
  assert.equal(draft.nodes[0].pathsText, 'src/a.ts');
  assert.equal(draft.nodes[1].summary, '交接摘要');
  assert.deepEqual(plain(draft.nodes[1].dependsOn), ['n1']);
  assert.equal(draft.nodes[2].mode, 'any_success');
  assert.equal(draft.nodes[3].conditionField, 'status');
  assert.equal(draft.nodes[3].conditionEquals, 'succeeded');
  assert.deepEqual(plain(draft.nodes[3].dependsOn), ['n3']);
  assert.deepEqual(plain(api.validateDagDraft(draft, catalog)), {}, '映射草稿可直接重跑校验');
  const rebuilt = api.buildDagStartBody(draft);
  assert.deepEqual(plain(rebuilt.nodes[1]), {id: 'n2', type: 'handoff', dependsOn: ['n1'], label: '交接', summary: '交接摘要'});
  assert.deepEqual(plain(rebuilt.nodes[3].condition), {field: 'status', equals: 'succeeded'});
  const empty = api.draftFromDagRun(null, catalog);
  assert.equal(empty.nodes.length, 1);
  assert.equal(empty.nodes[0].model, 'm1');
});

test('dag 命令预设：仅当前父会话 commandTypes 可选、直白标签、切换父会话保留草稿并校验禁用节点', () => {
  const react = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: () => {}, useCallback: (fn) => fn, useMemo: (fn) => fn(),
  };
  const {exports} = loadPlugin({react});
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const catalog = api.normalizeDagCatalog({
    parents: [
      {id: 'p1', title: '有预设', projectPath: '', commandTypes: ['test', 'build']},
      {id: 'p2', title: '无字段', projectPath: ''},
      {id: 'p3', title: '仅校验', projectPath: '', commandTypes: ['verify']},
    ],
    models: [{model: 'm1', name: '模型一', reasoningEfforts: ['high']}],
    types: ['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test', 'verify'],
  });
  assert.deepEqual(plain(catalog.parents[0].commandTypes), ['build', 'test'], 'commandTypes 按规范序去重过滤');
  assert.deepEqual(plain(catalog.parents[1].commandTypes), [], '缺字段归一为空（不展示预设）');
  assert.deepEqual(plain(api.dagTypesForParent(catalog, 'p1')), ['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test']);
  assert.deepEqual(plain(api.dagTypesForParent(catalog, 'p2')), ['agent', 'diff', 'condition', 'barrier', 'handoff']);
  assert.deepEqual(plain(api.dagTypesForParent(catalog, 'p3')), ['agent', 'diff', 'condition', 'barrier', 'handoff', 'verify']);
  assert.deepEqual(plain(api.dagTypesForParent(catalog, 'ghost')), ['agent', 'diff', 'condition', 'barrier', 'handoff'], '未知父会话只给基础类型');
  const noUnion = api.normalizeDagCatalog({parents: [{id: 'p1', commandTypes: ['build']}], models: [], types: ['agent']});
  assert.deepEqual(plain(api.dagTypesForParent(noUnion, 'p1')), ['agent'], '目录 types 未给出的预设也不展示');
  const mk = (patch) => ({...api.createDagNode(patch.key, patch.type || 'agent'), ...patch});
  const draft = {
    title: '带构建', parentId: 'p1', wakeOn: 'all',
    nodes: [
      mk({key: 'n1', label: '扫描', text: '扫描', model: 'm1'}),
      mk({key: 'n2', type: 'build', label: '构建', dependsOn: ['n1']}),
    ],
  };
  assert.deepEqual(plain(api.validateDagDraft(draft, catalog)), {}, '当前父会话有 build 预设时合法');
  assert.deepEqual(plain(api.buildDagStartBody(draft).nodes[1]), {id: 'n2', type: 'build', dependsOn: ['n1'], label: '构建'}, '预设节点只发类型与依赖');
  const switched = {...draft, parentId: 'p2'};
  const errs = api.validateDagDraft(switched, catalog);
  assert.ok(errs['dag-node-n2-type'], '切换到无预设父会话后 build 节点被校验拦截');
  assert.equal(errs['dag-node-n1-type'], undefined, '其他类型保持稳定不受影响');
  assert.equal(switched.nodes[1].label, '构建', '切换父会话不丢草稿内容');
  assert.deepEqual(plain(switched.nodes[1].dependsOn), ['n1']);
  const treeOk = api.DagComposer({catalog, catalogError: '', busy: false, onReload: () => {}, onStart: () => {}, initialDraft: draft, heading: '编辑编排'});
  const okText = JSON.stringify(treeOk);
  assert.ok(okText.includes('npm run build'), '直白标签 npm run build');
  assert.ok(!okText.includes('npm run verify'), '当前父会话没有的预设不展示');
  assert.ok(!okText.includes('npm run build（不可用）'), '可用预设不带不可用标记');
  const treeBad = api.DagComposer({catalog, catalogError: '', busy: false, onReload: () => {}, onStart: () => {}, initialDraft: switched, heading: '编辑编排'});
  const badText = JSON.stringify(treeBad);
  assert.ok(badText.includes('npm run build（不可用）'), '失效预设选项保留但标记不可用');
  assert.ok(badText.includes('"disabled":true'), '失效预设选项被禁用');
  assert.ok(badText.includes('构建'), '失效节点草稿内容保留可见');
});

test('dag 自动验收节点：归一保留标记、详情徽标、再用剔除旧自动节点保留选项且请求体过桥接验参', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const catalog = api.normalizeDagCatalog({
    parents: [{id: 'p1', title: 'P', projectPath: '', commandTypes: ['build', 'test']}],
    models: [{model: 'm1', name: 'M', reasoningEfforts: ['high']}],
    types: ['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test', 'verify'],
  });
  const run = {id: 'dag-accept-1', title: '验收', parentId: 'p1', status: 'succeeded', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], status: 'succeeded', model: 'm1', text: '做事一'},
    {id: 'b', type: 'agent', dependsOn: [], status: 'succeeded', model: 'm1', text: '做事二'},
    {id: 'acceptance-diff', type: 'diff', dependsOn: ['a', 'b'], status: 'succeeded', autoAcceptance: true, summary: 'diff: 2 files (+3/-1)'},
    {id: 'acceptance-build', type: 'build', dependsOn: ['acceptance-diff'], status: 'succeeded', autoAcceptance: true},
    {id: 'acceptance-test', type: 'test', dependsOn: ['acceptance-build'], status: 'succeeded', autoAcceptance: true},
    {id: 'acceptance-handoff', type: 'handoff', dependsOn: ['acceptance-test'], status: 'succeeded', autoAcceptance: true, summary: '自动验收包\nnpm run build acceptance-build: succeeded exitCode=0 12ms'},
    {id: 'note', type: 'handoff', dependsOn: ['b'], status: 'succeeded', summary: '显式交接'},
  ]};
  const detail = api.normalizeDagDetail({run});
  assert.equal(detail.nodes[0].autoAcceptance, undefined, '普通节点不带自动标记');
  assert.deepEqual(detail.nodes.slice(2, 6).map((n) => n.autoAcceptance), [true, true, true, true]);
  assert.equal(detail.nodes[6].autoAcceptance, undefined, '显式交接节点不带自动标记');
  assert.ok(JSON.stringify(api.dagNodeDetail(detail, detail.nodes[2], {openDagBatch: () => {}})).includes('自动验收'), '详情节点行显示自动验收徽标');
  assert.ok(!JSON.stringify(api.dagNodeDetail(detail, detail.nodes[0], {openDagBatch: () => {}})).includes('自动验收'), '普通节点不显示徽标');
  const draft = api.draftFromDagRun(detail, catalog);
  assert.deepEqual(draft.nodes.map((n) => n.key), ['a', 'b', 'note'], '再用草稿剔除全部旧自动验收节点，显式节点保持');
  assert.equal(draft.autoAccept, true, '自动验收选项保留为默认勾选，由服务端重新生成验收链');
  assert.equal(draft.nodes.find((n) => n.key === 'note').summary, '显式交接', '显式交接摘要不改写');
  assert.ok(!JSON.stringify(draft).includes('exitCode=0'), '旧验收包正文不进草稿、不当作新证据');
  const body = {...api.buildDagStartBody(draft), requestId: 'dag-start-accept-1'};
  assert.deepEqual(body.nodes.map((n) => n.type), ['agent', 'agent', 'handoff']);
  assert.equal(body.autoAccept, true, '保留的选项随重跑请求发送');
  assert.ok(!JSON.stringify(body).includes('"autoAcceptance"'), '自动标记不发送给服务端（只发类型与依赖）');
  assert.ok(!JSON.stringify(body).includes('"command"'));
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const dagValidate = new Function(mainSource.match(/\/\/ dag-validate:start([\s\S]*?)\/\/ dag-validate:end/)[1] + '; return {validateDagStartBody};')();
  assert.equal(dagValidate.validateDagStartBody(body), true, 'autoAccept=true 的重跑体过桥接验参');
  const offBody = {...api.buildDagStartBody({...draft, autoAccept: false}), requestId: 'dag-start-accept-2'};
  assert.equal(offBody.autoAccept, false, '取消勾选发送 autoAccept=false');
  assert.equal(dagValidate.validateDagStartBody(offBody), true, 'autoAccept=false 过桥接验参');
  assert.equal(dagValidate.validateDagStartBody({...body, autoAccept: 'no'}), false, '非布尔 autoAccept 被桥接拒绝');
  assert.deepEqual(plain(api.validateDagDraft(draft, catalog)), {}, '再用草稿合法');
  assert.equal(api.createDagDraft(catalog).autoAccept, true, '新建草稿默认勾选自动验收');
});

test('dag 多代理表单：自动验收默认勾选并列明可用 npm 预设，取消勾选后不列清单，单代理不显示', () => {
  const react = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: () => {}, useCallback: (fn) => fn, useMemo: (fn) => fn(),
  };
  const {exports} = loadPlugin({react});
  const api = exports.__cmcWorkflowStudio;
  const catalog = api.normalizeDagCatalog({
    parents: [
      {id: 'p1', title: '有预设', projectPath: '', commandTypes: ['build', 'test']},
      {id: 'p2', title: '无预设', projectPath: ''},
    ],
    models: [{model: 'm1', name: '模型一', reasoningEfforts: ['high']}],
    types: ['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test', 'verify'],
  });
  const agent = (key) => ({...api.createDagNode(key, 'agent', 'm1'), label: key, text: '做事', model: 'm1'});
  const render = (draft) => JSON.stringify(api.DagComposer({catalog, catalogError: '', busy: false, onReload: () => {}, onStart: () => {}, initialDraft: draft, heading: '新建编排'}));
  const multi = {title: '多代理', parentId: 'p1', wakeOn: 'all', autoAccept: true, nodes: [agent('n1'), agent('n2')]};
  const multiText = render(multi);
  assert.ok(multiText.includes('"id":"dag-auto-accept"'), '多代理表单显示自动验收勾选框');
  assert.ok(multiText.includes('自动验收'));
  assert.ok(multiText.includes('"checked":true'), '默认勾选');
  assert.ok(multiText.includes('将运行 npm run build、npm run test'), '列明该父会话实际将运行的可用 npm 预设');
  const offText = render({...multi, autoAccept: false});
  assert.ok(offText.includes('"checked":false'), '取消勾选状态可见');
  assert.ok(!offText.includes('最后生成验收交接'), '取消勾选后不列验收链将运行清单');
  const singleText = render({...multi, nodes: [agent('n1')]});
  assert.ok(!singleText.includes('dag-auto-accept'), '单代理表单不显示自动验收（老单任务形状）');
  const noPresetText = render({...multi, parentId: 'p2'});
  assert.ok(noPresetText.includes('无可用 npm 预设'), '父会话无可用预设时明示，不静默当作会运行');
  assert.ok(noPresetText.includes('"checked":true'), '无预设时仍默认勾选差异与交接链');
});

const plainJson = (v) => JSON.parse(JSON.stringify(v));

test('自动化门面：触发器改名自动化且保留插件 id，普通入口默认定时任务、深链强制工作流', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  assert.equal(api.tabForOpenDetail({kind: 'workflows'}), 'automations', '普通入口进定时任务页签');
  assert.equal(api.tabForOpenDetail(null), 'automations');
  assert.equal(api.tabForOpenDetail({kind: 'workflows', runId: 'run-1'}), 'workflows', '带 runId 强制工作流');
  assert.equal(api.tabForOpenDetail({kind: 'workflows', workflowId: 'wf-1'}), 'workflows', '带 workflowId 强制工作流');
  assert.equal(api.tabForOpenDetail({kind: 'workflows', tab: 'automations'}), 'automations', '显式 tab 优先（无深链 id 时）');
  assert.equal(api.tabForOpenDetail({kind: 'workflows', tab: 'workflows', runId: 'run-1'}), 'workflows');
  const tree = api.WorkflowStudioPanel({});
  assert.ok(JSON.stringify(tree).includes('自动化'), '侧栏入口显示自动化');
});

test('automationApi 通道：桌面 bridge.api 直连 /api/automations 最大形状，浏览器同源 fetch + token', async () => {
  const calls = [];
  const desktop = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        return {ok: true};
      },
    },
  });
  const api = desktop.exports.__cmcWorkflowStudio.automationApi;
  await api('GET', '');
  await api('GET', '?harness=zcode');
  await api('GET', '/targets?limit=60&q=' + encodeURIComponent('会话'));
  const createBody = {name: '夜间检查', prompt: '看进度', threadId: 'codex-t1', status: 'ACTIVE', schedule: {frequency: 'DAILY', interval: 1, hour: 9, minute: 30}};
  await api('POST', '', createBody);
  await api('PATCH', '/' + encodeURIComponent('zcode:native-1'), {status: 'PAUSED'});
  await api('DELETE', '/' + encodeURIComponent('gateway-1111'));
  await api('POST', '/' + encodeURIComponent('deepseek:abc-1') + '/run', {requestId: '11111111-2222-4333-8444-555555555555', expectedUpdatedAt: 1700000000000});
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), [
    'GET /api/automations',
    'GET /api/automations?harness=zcode',
    'GET /api/automations/targets?limit=60&q=%E4%BC%9A%E8%AF%9D',
    'POST /api/automations',
    'PATCH /api/automations/zcode%3Anative-1',
    'DELETE /api/automations/gateway-1111',
    'POST /api/automations/deepseek%3Aabc-1/run',
  ]);
  assert.deepEqual(plainJson(calls[3].body), plainJson(createBody));
  assert.equal(calls[4].body.status, 'PAUSED', 'PATCH 启停只发 status');
  assert.equal(calls[5].body, undefined, 'DELETE 不带 body');

  const fetchCalls = [];
  const browser = loadPlugin({
    localStorage: {getItem: (key) => key === 'cmc.token' ? 'paired-token' : null},
    fetch: async (url, init) => {
      fetchCalls.push({url, init});
      return {ok: true, json: async () => ({automations: []})};
    },
  });
  await browser.exports.__cmcWorkflowStudio.automationApi('GET', '/targets?limit=60');
  assert.equal(fetchCalls[0].url, '/api/automations/targets?limit=60');
  assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer paired-token');
  assert.ok(!fetchCalls[0].url.includes('paired-token'), 'token 不进 URL');
});

test('定时任务归一：四来源字段统一、rrule 只认简单形状、筛选与状态标签、targets/models/errors', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const payload = {
    automations: [
      {id: 'gateway-uuid-1', name: '托管任务', prompt: '查', status: 'ACTIVE', kind: 'heartbeat', threadId: 't-gw', threadTitle: '会话G', threadPath: 'F:/gw', rrule: 'FREQ=DAILY;INTERVAL=1;BYHOUR=9;BYMINUTE=30;BYSECOND=0', nextRunAt: 1760000000000, lastRunAt: null, updatedAt: 1750000000000, harness: 'claude', scheduler: 'gateway', schedule: {frequency: 'DAILY', interval: 1, hour: 9, minute: 30}},
      {id: 'zcode:native-1', name: 'ZCode 任务', prompt: '跑', status: 'PAUSED', threadId: 'zcode-s1', threadTitle: 'Z会话', threadPath: 'F:/z', rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;BYHOUR=8;BYMINUTE=0;BYSECOND=0', nextRunAt: null, updatedAt: 1755000000000, model: 'zcode::p/m1', effort: 'high'},
      {id: 'deepseek:abc', name: 'DSH 任务', prompt: '问', status: 'ACTIVE', threadId: 'deepseek-s2', rrule: 'ONCE=2026-12-20T01:30:00.000Z', nextRunAt: 1766000000000, updatedAt: 1752000000000, canPause: false},
      {id: 'dxo-complex', name: '复杂调度', prompt: 'x', status: 'ACTIVE', threadId: 't-cx', rrule: 'FREQ=WEEKLY;INTERVAL=1;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0', updatedAt: 1751000000000},
      {id: 'once-done', name: '已结束', prompt: 'x', status: 'COMPLETED', ended: true, threadId: 't-end', rrule: 'ONCE=2026-01-01T00:00:00.000Z', updatedAt: 1740000000000},
      {name: '无 id'},
    ],
    errors: [{harness: 'zcode', message: '原生列表失败'}, {harness: 'codex'}],
  };
  const rows = api.normalizeAutomations(payload);
  assert.deepEqual(rows.map((r) => r.id), ['gateway-uuid-1', 'zcode:native-1', 'deepseek:abc', 'dxo-complex', 'once-done']);
  assert.deepEqual(plainJson(rows[0].schedule), {frequency: 'DAILY', interval: 1, hour: 9, minute: 30});
  assert.deepEqual(plainJson(rows[1].schedule), {frequency: 'WEEKLY', interval: 2, hour: 8, minute: 0, days: ['MO', 'FR']});
  assert.equal(rows[1].harness, 'zcode');
  assert.equal(rows[1].model, 'zcode::p/m1');
  assert.equal(rows[2].schedule.frequency, 'ONCE');
  assert.equal(rows[2].canPause, false, 'deepseek 无暂停接口');
  assert.equal(rows[3].schedule, null, '带 BYMONTHDAY 的复杂调度不解析（编辑保留原样）');
  assert.equal(api.automationStatusLabel(rows[3]), '已启用');
  assert.equal(api.automationStatusLabel(rows[4]), '已结束');
  assert.deepEqual(api.filterAutomations(rows, 'ACTIVE').map((r) => r.id), ['gateway-uuid-1', 'deepseek:abc', 'dxo-complex']);
  assert.deepEqual(api.filterAutomations(rows, 'PAUSED').map((r) => r.id), ['zcode:native-1']);
  assert.deepEqual(api.filterAutomations(rows, 'ENDED').map((r) => r.id), ['once-done']);
  assert.equal(api.filterAutomations(rows, 'all').length, 5);
  assert.ok(api.scheduleTextFor(rows[0]).includes('每天 09:30'));
  assert.ok(api.scheduleTextFor(rows[1]).includes('每 2 周'));
  assert.ok(api.scheduleTextFor(rows[2]).startsWith('一次性'), 'ONCE 人读文案');
  assert.equal(api.normalizeAutomationSourceErrors(payload).length, 1, '无 message 的错误行丢弃');
  assert.deepEqual(
    plainJson(api.normalizeAutomationTargets({threads: [{id: 't1', title: '会话一', projectPath: 'F:/w', harness: 'codex'}, {title: '无 id'}]})),
    [{id: 't1', title: '会话一', projectPath: 'F:/w', harness: 'codex'}],
  );
  assert.deepEqual(
    plainJson(api.normalizeAutomationModels({models: [{model: 'zcode::p/m1', displayName: '模型一', harness: 'zcode', supportedReasoningEfforts: [{reasoningEffort: 'high'}, 'low', 'high', 42]}]})),
    [{model: 'zcode::p/m1', displayName: '模型一', harness: 'zcode', supportedReasoningEfforts: ['high', 'low']}],
  );
  // rrule 解析边界：原生 cron 表达式/带 UNTIL 一律复杂保留
  assert.equal(api.parseAutomationRrule('0 9 * * *'), null);
  assert.equal(api.parseAutomationRrule('FREQ=DAILY;INTERVAL=1;UNTIL=20261231T000000Z'), null);
  assert.equal(api.parseAutomationRrule('FREQ=MINUTELY;INTERVAL=15;BYSECOND=30'), null, '非零秒复杂保留');
  assert.deepEqual(plainJson(api.parseAutomationRrule('RRULE:FREQ=HOURLY;INTERVAL=3')), {frequency: 'HOURLY', interval: 3});
});

test('定时任务保存体：新建全量、编辑只发变更、复杂调度与原生限制不误覆盖，且全过 main.js 桥接验参', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const bridge = new Function(mainSource.match(/\/\/ automation-validate:start([\s\S]*?)\/\/ automation-validate:end/)[1]
    + '; return {validateAutomationEditBody, validateAutomationRunBody, validateAutomationTargetsPath};')();
  const draftFor = (patch) => ({...api.automationDraftFromTask(null), name: '夜间检查', prompt: '看进度', threadId: 'codex-t1', ...patch});
  const created = api.buildAutomationSaveBody(null, draftFor({frequency: 'DAILY', interval: '1', time: '09:30'}));
  assert.deepEqual(plainJson(created), {
    name: '夜间检查', prompt: '看进度', threadId: 'codex-t1', status: 'ACTIVE',
    schedule: {frequency: 'DAILY', interval: 1, hour: 9, minute: 30},
  });
  assert.equal(bridge.validateAutomationEditBody(plainJson(created)), true, '新建体过桥接验参');
  const weeklyZcode = api.buildAutomationSaveBody(null, draftFor({
    frequency: 'WEEKLY', interval: '1', time: '08:00', days: ['FR', 'MO'], model: 'zcode::p/m1', effort: 'high', threadId: 'zcode-s1',
  }));
  assert.deepEqual(plainJson(weeklyZcode.schedule), {frequency: 'WEEKLY', interval: 1, hour: 8, minute: 0, days: ['MO', 'FR']});
  assert.equal(weeklyZcode.model, 'zcode::p/m1');
  assert.equal(weeklyZcode.effort, 'high');
  assert.equal(bridge.validateAutomationEditBody(plainJson(weeklyZcode)), true, '每周 zcode 新建体过桥接验参');
  const noModelWeekly = api.buildAutomationSaveBody(null, draftFor({frequency: 'WEEKLY', interval: '1', time: '08:00', days: []}));
  assert.equal(noModelWeekly.schedule, null, '无星期时 schedule 不成形（表单校验先拦）');

  const task = api.normalizeAutomations({automations: [{
    id: 'gateway-1', name: '旧名', prompt: '旧提示', status: 'ACTIVE', threadId: 't-old', threadTitle: '旧会话', threadPath: 'F:/old',
    rrule: 'FREQ=MINUTELY;INTERVAL=15', updatedAt: 1750000000000, harness: 'claude',
  }]})[0];
  const sameDraft = api.automationDraftFromTask(task);
  assert.deepEqual(plainJson(api.buildAutomationSaveBody(task, sameDraft)), {}, '未改动编辑不发体（面板跳过请求，不发空 PATCH）');
  const renamed = api.buildAutomationSaveBody(task, {...sameDraft, name: '新名'});
  assert.deepEqual(plainJson(renamed), {name: '新名'}, '仅改名只发 name，调度不重发');
  assert.equal(bridge.validateAutomationEditBody(plainJson(renamed)), true);
  const rescheduled = api.buildAutomationSaveBody(task, {...sameDraft, interval: '30'});
  assert.deepEqual(plainJson(rescheduled), {schedule: {frequency: 'MINUTELY', interval: 30}});
  const retargeted = api.buildAutomationSaveBody(task, {...sameDraft, threadId: 't-new'});
  assert.deepEqual(plainJson(retargeted), {threadId: 't-new'}, '托管任务可改绑，调度不重发');

  const zcodeTask = api.normalizeAutomations({automations: [{
    id: 'zcode:native-1', name: 'Z', prompt: 'p', status: 'ACTIVE', threadId: 'zcode-s1', threadPath: 'F:/z',
    rrule: 'FREQ=DAILY;INTERVAL=1;BYHOUR=9;BYMINUTE=0;BYSECOND=0', updatedAt: 1750000000000, model: 'zcode::p/m1', effort: 'low',
  }]})[0];
  const zDraft = api.automationDraftFromTask(zcodeTask);
  assert.deepEqual(plainJson(api.buildAutomationSaveBody(zcodeTask, {...zDraft, threadId: 'zcode-other'})), {}, 'zcode 原生不发 threadId（不可改绑）');
  const effortOnly = api.buildAutomationSaveBody(zcodeTask, {...zDraft, effort: 'high'});
  assert.deepEqual(plainJson(effortOnly), {model: 'zcode::p/m1', effort: 'high'}, '只改强度也必须带 model 同发（服务端要求）');
  assert.equal(bridge.validateAutomationEditBody(plainJson(effortOnly)), true, '带 model 的强度 PATCH 过桥接验参');

  const deepseekTask = api.normalizeAutomations({automations: [{
    id: 'deepseek:abc', name: 'D', prompt: 'p', status: 'ACTIVE', threadId: 'deepseek-s1', threadPath: '',
    rrule: 'FREQ=DAILY;INTERVAL=1;BYHOUR=9;BYMINUTE=0;BYSECOND=0', updatedAt: 1750000000000, canPause: false,
  }]})[0];
  const dDraft = api.automationDraftFromTask(deepseekTask);
  assert.deepEqual(plainJson(api.buildAutomationSaveBody(deepseekTask, {...dDraft, status: 'PAUSED', threadId: 'deepseek-other'})), {}, 'deepseek 不发 status（无暂停接口）、不发 threadId');

  const complexTask = api.normalizeAutomations({automations: [{
    id: 'dxo-1', name: 'C', prompt: 'p', status: 'ACTIVE', threadId: 't-cx', threadPath: 'F:/c',
    rrule: 'FREQ=WEEKLY;INTERVAL=1;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0', updatedAt: 1750000000000,
  }]})[0];
  const cDraft = api.automationDraftFromTask(complexTask);
  assert.equal(cDraft.preserveSchedule, true);
  assert.deepEqual(plainJson(api.buildAutomationSaveBody(complexTask, {...cDraft, name: 'C2', frequency: 'DAILY', time: '10:00'})), {name: 'C2'}, '复杂调度只发名称，绝不覆盖 schedule');

  // 草稿校验
  assert.ok(api.validateAutomationDraft({...draftFor({}), name: ''}).name);
  assert.ok(api.validateAutomationDraft(draftFor({threadId: ''})).threadId);
  assert.ok(api.validateAutomationDraft(draftFor({frequency: 'WEEKLY', time: '09:00', days: []})).days);
  assert.ok(api.validateAutomationDraft(draftFor({frequency: 'ONCE', atLocal: ''})).atLocal);
  assert.ok(api.validateAutomationDraft(draftFor({effort: 'high'})).effort, 'effort 无 model 先拦');
  assert.deepEqual(plainJson(api.validateAutomationDraft(draftFor({frequency: 'DAILY', time: '09:00'}))), {});

  // 立即运行体：uuid + expectedUpdatedAt，过桥接验参；newUuid 形状合规
  const runBody = api.runNowBodyFor(task, api.newUuid());
  assert.match(runBody.requestId, /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);
  assert.equal(runBody.expectedUpdatedAt, 1750000000000);
  assert.equal(bridge.validateAutomationRunBody(plainJson(runBody)), true);
  assert.equal(bridge.validateAutomationTargetsPath('/api/automations/targets?limit=60&q=%E4%BC%9A%E8%AF%9D'), true, 'targets 查询形状与桥接一致');
});

test('AutomationComposer 表单语义：新建字段、每周星期、复杂调度只读保留、zcode 才有模型强度', () => {
  const react = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: () => {}, useCallback: (fn) => fn, useMemo: (fn) => fn(),
  };
  const {exports} = loadPlugin({react});
  const api = exports.__cmcWorkflowStudio;
  const targets = [
    {id: 'codex-t1', title: '代码会话', projectPath: 'F:/work', harness: 'codex'},
    {id: 'zcode-s1', title: 'Z 会话', projectPath: 'F:/z', harness: 'zcode'},
  ];
  const models = [{model: 'zcode::p/m1', displayName: '模型一', harness: 'zcode', supportedReasoningEfforts: ['high', 'low']}];
  const noop = () => {};
  const created = api.AutomationComposer({
    targets, targetsError: '', models, initialTask: null, busy: false,
    onCancel: noop, onSubmit: noop, onSearchTargets: noop, onNeedModels: noop,
  });
  const createdText = JSON.stringify(created);
  for (const needle of ['auto-name', 'auto-prompt', 'auto-target', 'auto-target-search', '搜索会话', 'auto-status', 'auto-frequency', 'auto-interval', 'auto-time', '新建任务', '代码会话']) {
    assert.ok(createdText.includes(needle), needle);
  }
  assert.ok(!createdText.includes('auto-model'), '未选 zcode 目标时不显示模型（codex/托管走会话模型）');
  assert.ok(!createdText.includes('auto-at'), '默认每天不显示一次性时间');

  const weeklyTask = api.normalizeAutomations({automations: [{
    id: 'zcode:native-1', name: '每周任务', prompt: 'p', status: 'ACTIVE', threadId: 'zcode-s1', threadTitle: 'Z 会话', threadPath: 'F:/z',
    rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=30;BYSECOND=0', updatedAt: 1750000000000, model: 'zcode::p/m1', effort: 'high',
  }]})[0];
  const weeklyText = JSON.stringify(api.AutomationComposer({
    targets, targetsError: '', models, initialTask: weeklyTask, busy: false,
    onCancel: noop, onSubmit: noop, onSearchTargets: noop, onNeedModels: noop,
  }));
  assert.ok(weeklyText.includes('auto-day-MO') && weeklyText.includes('auto-day-FR'), '每周回填星期勾选');
  assert.ok(weeklyText.includes('"value":"09:30"'), '回填运行时间');
  assert.ok(weeklyText.includes('auto-model') && weeklyText.includes('模型一'), 'zcode 编辑显示模型列表');
  assert.ok(weeklyText.includes('auto-effort'), '选中模型后显示强度');
  assert.ok(weeklyText.includes('原生任务不能改绑会话'), 'zcode 原生目标锁定提示');

  const complexTask = api.normalizeAutomations({automations: [{
    id: 'dxo-1', name: '复杂', prompt: 'p', status: 'ACTIVE', threadId: 't9', threadTitle: '会话九', threadPath: 'F:/x',
    rrule: 'FREQ=WEEKLY;INTERVAL=1;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0', updatedAt: 1750000000000,
  }]})[0];
  const complexText = JSON.stringify(api.AutomationComposer({
    targets, targetsError: '', models, initialTask: complexTask, busy: false,
    onCancel: noop, onSubmit: noop, onSearchTargets: noop, onNeedModels: noop,
  }));
  assert.ok(complexText.includes('复杂调度保持不变'), '复杂调度明示保留');
  assert.ok(complexText.includes('BYMONTHDAY=1'), '复杂调度原文只读展示');
  assert.ok(complexText.includes('"disabled":true'), '复杂调度时频率控件禁用');
});

test('AutomationList 紧凑列表：项目/下次运行、启停/编辑/立即运行/删除二次确认、deepseek 与已结束的动作裁剪', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const noop = () => {};
  const baseProps = {
    loadingError: '', sourceErrors: [], filter: 'all', onFilterChange: noop,
    busyIds: {}, confirmDeleteId: '', actionError: '', notice: '',
    onRefresh: noop, onCreate: noop, onToggle: noop, onEdit: noop, onRun: noop,
    onAskDelete: noop, onCancelDelete: noop, onConfirmDelete: noop,
    composerMounted: false, composerOpen: false, composerTask: null, composerNonce: 0,
    targets: null, targetsError: '', models: [], composerBusy: false,
    onSearchTargets: noop, onNeedModels: noop, onComposerSubmit: noop, onComposerCancel: noop,
  };
  const tasks = api.normalizeAutomations({automations: [
    {id: 'gateway-1', name: '夜间检查', prompt: 'p', status: 'ACTIVE', threadId: 't1', threadTitle: '会话一', threadPath: 'F:/work', rrule: 'FREQ=DAILY;INTERVAL=1;BYHOUR=9;BYMINUTE=30;BYSECOND=0', nextRunAt: Date.now() + 3600000, lastRunAt: Date.now() - 86400000, updatedAt: 1750000000000},
    {id: 'deepseek:abc', name: 'DSH 任务', prompt: 'p', status: 'ACTIVE', threadId: 'deepseek-s1', threadPath: 'F:/dsh', rrule: 'FREQ=HOURLY;INTERVAL=2', nextRunAt: Date.now() + 7200000, updatedAt: 1750000000000, canPause: false},
    {id: 'once-done', name: '已结束任务', prompt: 'p', status: 'COMPLETED', ended: true, threadId: 't3', threadPath: 'F:/done', rrule: 'ONCE=2026-01-01T00:00:00.000Z', updatedAt: 1740000000000},
  ]});
  const text = JSON.stringify(api.AutomationList({...baseProps, tasks}));
  for (const needle of ['夜间检查', 'F:/work', '下次运行', '新建', '状态筛选', '已启用', '已结束']) {
    assert.ok(text.includes(needle), needle);
  }
  // 刷新已统一到面板标题栏图标钮（刷新自动化），列表工具条不再放文字「刷新」钮；重新读取仅在错误态出现。
  assert.ok(!text.includes('"children":"刷新"'), '列表内不再渲染文字刷新钮（标题栏图标钮负责刷新）');
  assert.ok(text.includes('cmc-wf-task') && text.includes('cmc-wf-state'), '定时任务行用工作行卡与状态徽章');
  assert.ok(text.includes('"children":"暂停"'), '启用中任务可暂停');
  assert.ok(text.includes('"children":"立即运行"'), '非结束任务可立即运行');
  assert.ok(text.includes('"children":"编辑"') && text.includes('"children":"删除"'));
  assert.equal(text.split('"children":"暂停"').length - 1, 1, 'deepseek 任务（canPause=false）不渲染启停按钮');

  const confirming = JSON.stringify(api.AutomationList({...baseProps, tasks: [tasks[0]], confirmDeleteId: 'gateway-1'}));
  assert.ok(confirming.includes('删除这个任务？') && confirming.includes('确认删除'), '删除行内二次确认');
  assert.ok(!confirming.includes('"children":"立即运行"'), '确认态收起其他动作');

  const endedOnly = JSON.stringify(api.AutomationList({...baseProps, tasks: [tasks[2]]}));
  assert.ok(!endedOnly.includes('"children":"编辑"'), '已结束任务不可编辑');
  assert.ok(!endedOnly.includes('"children":"立即运行"'), '已结束任务不可立即运行');
  assert.ok(!endedOnly.includes('"children":"暂停"'), '已结束任务不可启停');
});

test('apply 注册原生右侧页签单例并中继深链：未挂载先预置目标、页脚回默认页签', () => {
  const listeners = {};
  const {exports, sandbox} = loadPlugin();
  sandbox.addEventListener = (type, fn) => { (listeners[type] ||= []).push(fn); };
  sandbox.dispatchEvent = (event) => { for (const fn of listeners[event.type] || []) fn(event); return true; };
  const api = exports.__cmcWorkflowStudio;
  const seen = [];
  const registered = [];
  const opened = [];
  const ctx = {
    slots: {
      inject: (name, factory) => { const reg = factory(); seen.push({name, options: reg.options, component: reg.component}); },
      register: (options, component) => ({options, component}),
    },
    sidebarRightTabs: {register: (def) => { registered.push(def); return def; }},
    sidebarRight: {openTab: (kind) => opened.push(kind)},
  };
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.deepEqual(plainJson(exports.inject), ['slots', 'sidebarRight', 'sidebarRightTabs']);
  assert.equal(registered.length, 1, '页签类型只注册一次（单例）');
  assert.equal(registered[0].id, '@cmc/workflow-studio/right');
  assert.equal(registered[0].kind, 'cmcAutomation');
  assert.equal(registered[0].priority, 'extension');
  assert.equal(registered[0].title(), '自动化');
  assert.equal(api.automationTabDefinition().kind, api.AUTOMATION_TAB_KIND);
  const bodyEntry = seen.find((s) => s.name === 'sidebar.right.pane.tab');
  const titleEntry = seen.find((s) => s.name === 'sidebar.right.pane.tab.title');
  assert.equal(bodyEntry.component, api.AutomationRightBody, '正文插槽即右侧外壳');
  assert.equal(bodyEntry.options.key, api.AUTOMATION_TAB_ID);
  assert.equal(titleEntry.component, api.AutomationRightTabTitle);
  assert.ok(JSON.stringify(titleEntry.component({})).includes('自动化'), '页签标题静态自动化');
  assert.equal(typeof listeners['cmc:open-panel']?.[0], 'function', 'apply 阶段注册 open-panel 中继（未挂载也能接住）');
  assert.equal(typeof listeners[api.AUTOMATION_OPEN_RIGHT_EVENT]?.[0], 'function');
  // 未挂载深链：中继先预置页签/目标，再经 open-right 打开原生页签
  listeners['cmc:open-panel'][0]({detail: {kind: 'workflows', workflowId: 'wf-9', runId: 'run-9'}});
  assert.deepEqual(opened, ['cmcAutomation'], '深链打开原生页签');
  assert.equal(api.preservedAutomationTab(), 'workflows', '深链预置工作流页签');
  assert.deepEqual(plainJson(api.consumePreservedOpenTarget()), {workflowId: 'wf-9', runId: 'run-9'}, '深链目标预置待正文冷挂载消费');
  // 普通打开（无深链 id）：回默认定时任务且清掉预置目标
  api.rememberAutomationOpenDetail({kind: 'workflows', workflowId: 'wf-1', runId: 'r1'});
  listeners['cmc:open-panel'][0]({detail: {kind: 'workflows'}});
  assert.equal(api.preservedAutomationTab(), 'automations', '普通打开默认定时任务');
  assert.equal(api.consumePreservedOpenTarget(), null);
  // 页脚 open-right{tab:automations}：聚焦同一页签
  const before = opened.length;
  listeners[api.AUTOMATION_OPEN_RIGHT_EVENT][0]({detail: {tab: 'automations'}});
  assert.equal(opened.length, before + 1);
  assert.equal(opened[opened.length - 1], 'cmcAutomation');
  // 异 kind 不响应
  listeners['cmc:open-panel'][0]({detail: {kind: 'assistant'}});
  assert.equal(opened.length, before + 1);
});

test('页脚触发器只派发 open-right 回默认页签：无请求、无悬浮框状态', () => {
  const sent = [];
  const {exports, sandbox} = loadPlugin();
  sandbox.dispatchEvent = (event) => { sent.push(event); return true; };
  const api = exports.__cmcWorkflowStudio;
  api.rememberAutomationOpenDetail({kind: 'workflows', workflowId: 'wf-1', runId: 'r1'});
  const tree = api.WorkflowStudioTrigger({});
  const text = JSON.stringify(tree);
  assert.ok(text.includes('自动化'));
  assert.ok(!text.includes('aria-expanded') && !text.includes('popover'), '触发器不再带悬浮框展开状态');
  assert.equal(tree.props.onClick.constructor.name, 'Function');
  tree.props.onClick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'cmc-workflow-studio:open-right');
  assert.deepEqual(plainJson(sent[0].detail), {tab: 'automations'}, '普通打开默认定时任务页签');
  assert.equal(api.preservedAutomationTab(), 'automations');
  assert.equal(api.consumePreservedOpenTarget(), null, '页脚普通打开清掉上一深链预置');
});

test('右侧外壳：嵌入原生侧栏，不拦截 Esc', () => {
  const effects = [];
  const docListeners = {};
  const react = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({current: initial ?? null}),
    useEffect: (fn) => { effects.push(fn); },
    useCallback: (fn) => fn, useMemo: (fn) => fn(),
  };
  const {exports, sandbox} = loadPlugin({react});
  sandbox.addEventListener = () => {};
  sandbox.document = {addEventListener: (type, fn) => { docListeners[type] = fn; }, removeEventListener: () => {}};
  const api = exports.__cmcWorkflowStudio;
  const tree = api.AutomationRightBody({});
  assert.ok(!JSON.stringify(tree).includes('popover'), '外壳无悬浮框');
  assert.notEqual(tree.props.style.position, 'fixed');
  assert.equal(tree.props.style.overflowY, 'hidden');
  assert.equal(tree.props.className, 'cmc-workflow-studio-right');
  assert.equal(tree.props.children.type, api.WorkflowStudioPanel);
  for (const fn of effects) fn();
  assert.equal(docListeners.keydown, undefined);
});

test('面板门控：未激活零请求、只拉当前页签数据、冷挂载深链精确打开目标 run', async () => {
  const runPanel = async (active, preset) => {
    const calls = [];
    const effects = [];
    const react = {
      useState: (initial) => [typeof initial === 'function' ? undefined : initial, () => {}],
      useRef: (initial) => ({current: initial ?? null}),
      useEffect: (fn) => { effects.push(fn); },
      useCallback: (fn) => fn, useMemo: (fn) => fn(),
    };
    const {exports, sandbox} = loadPlugin({
      react,
      dshChat: {api: async (method, p) => {
        calls.push(method + ' ' + p);
        if (p.startsWith('/api/automations/targets')) return {threads: [], hasMore: false};
        if (p.startsWith('/api/automations')) return {automations: [], errors: [], models: []};
        if (p.includes('runs/detail')) return {id: 'run-9', workflowId: 'wf-9', status: 'running', goal: '夜间审查', nodes: []};
        if (p.includes('dag/catalog')) return {parents: [], models: [], types: []};
        if (p.includes('dag/')) return {runs: []};
        if (p.includes('runs?')) return {runs: []};
        if (p.includes('workflows')) return {workflows: []};
        return {};
      }},
    });
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    sandbox.document = {hidden: true, addEventListener: () => {}, removeEventListener: () => {}};
    const api = exports.__cmcWorkflowStudio;
    if (preset) preset(api);
    api.WorkflowStudioPanel({active});
    const cleanups = effects.map((fn) => fn());
    await flushAsync();
    for (const fn of cleanups) if (typeof fn === 'function') fn();
    return calls;
  };
  assert.deepEqual(await runPanel(false), [], '页签不可见（active=false）不发任何请求');
  const autoCalls = await runPanel(true);
  assert.ok(autoCalls.includes('GET /api/automations'), '定时任务页拉列表');
  assert.ok(autoCalls.some((c) => c.startsWith('GET /api/automations/targets')), '定时任务页拉 targets');
  assert.ok(!autoCalls.some((c) => c.includes('workflow-studio')), '定时任务页不拉工作流/DAG（无未选中页面请求）');
  const wfCalls = await runPanel(true, (api) => api.rememberAutomationOpenDetail({kind: 'workflows', tab: 'workflows'}));
  assert.ok(wfCalls.some((c) => c.includes('workflow-studio/workflows')), '工作流页拉工作流列表');
  assert.ok(wfCalls.some((c) => c.includes('dag/runs')), '工作流页拉编排运行');
  assert.ok(!wfCalls.some((c) => c.startsWith('GET /api/automations')), '工作流页不拉定时任务');
  const deepCalls = await runPanel(true, (api) => api.rememberAutomationOpenDetail({kind: 'workflows', workflowId: 'wf-9', runId: 'run-9'}));
  assert.ok(deepCalls.includes('GET /api/console-management/workflow-studio/runs/detail?runId=run-9'), '冷挂载深链精确读目标 run');
  assert.ok(deepCalls.some((c) => c.includes('workflow-studio/workflows')), '深链进工作流页并拉其列表');
  assert.ok(!deepCalls.some((c) => c.startsWith('GET /api/automations')), '深链工作流页不拉定时任务');
});

test('面板两行头部：首行「自动化」标题栏（灰摘要+刷新图标钮），次行页签，工作流新建编排在工具条', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcWorkflowStudio;
  const noop = () => {};
  const headerButtons = (tree) => (tree.props.children[0].props.children || []).filter((c) => c && typeof c === 'object' && c.props && c.props['aria-label']);
  // 普通打开（默认定时任务页签）：第一行是「自动化」标题栏，第二行才是定时任务/工作流页签
  const autoTree = api.WorkflowStudioPanel({onToggleFullscreen: noop});
  assert.equal(autoTree.props.children[0].type, 'header', '面板首行是自动化标题栏');
  assert.equal(autoTree.props.children[0].props.style.padding, '8px 16px', '标题栏与协作台同为 8px 16px');
  assert.equal(autoTree.props.children[1].props.role, 'tablist', '页签单独第二行');
  const autoText = JSON.stringify(autoTree);
  assert.ok(autoText.includes('"children":"自动化"'), '标题栏显示自动化工具名');
  assert.ok(!autoText.includes('重新读取'), '头部不放重新读取（错误态在列表区，见 AutomationList）');
  assert.ok(!autoText.includes('新建编排'), '定时任务页签不显示工作流的新建编排');
  assert.ok(!autoText.includes('全屏自动化'));
  assert.ok(!autoText.includes('"aria-label":"全屏"'), '不发出与宿主同名的裸全屏 aria-label');
  assert.ok(autoText.includes('"aria-label":"刷新自动化"'), '标题栏刷新图标钮带可访问名');
  // 标题栏图标钮：刷新均为 28px 图标按钮（SVG 图标组件在 children），WfRefreshIcon 不带 props
  const autoBtns = headerButtons(autoTree);
  const autoRefresh = autoBtns.find((b) => b.props['aria-label'] === '刷新自动化');
  assert.ok(autoRefresh, '定时任务页标题栏也有刷新图标钮');
  assert.equal(autoRefresh.props.className, 'cmc-wf-icon-btn');
  assert.equal(autoRefresh.props.children.type, api.WfRefreshIcon);
  assert.deepEqual(plainJson(autoRefresh.props.children.props), {}, 'WfRefreshIcon 无 props');
  api.rememberAutomationOpenDetail({kind: 'workflows', tab: 'workflows'});
  const wfTree = api.WorkflowStudioPanel({onToggleFullscreen: noop, fullscreen: true});
  assert.equal(wfTree.props.children[0].type, 'header');
  assert.equal(wfTree.props.children[1].props.role, 'tablist', '工作流页签仍在单独第二行');
  const tabChildren = wfTree.props.children[1].props.children;
  const labels = tabChildren.map((c) => (typeof c?.props?.children === 'string' ? c.props.children : (c?.props?.['aria-label'] || '')));
  assert.deepEqual(plainJson(labels), ['定时任务', '工作流'], '次行只含定时任务/工作流两个页签（操作不在页签行）');
  const wfBtns = headerButtons(wfTree);
  assert.ok(!wfBtns.some(b => b.props['aria-label'] === '还原自动化'));
  const wfRefresh = wfBtns.find((b) => b.props['aria-label'] === '刷新自动化');
  assert.ok(wfRefresh, '工作流页标题栏有刷新图标钮');
  assert.equal(wfRefresh.props.children.type, api.WfRefreshIcon);
  const wfText = JSON.stringify(wfTree);
  assert.ok(wfText.includes('"children":"自动化"'), '工作流页同样显示自动化标题栏');
  assert.ok(wfText.includes('"children":"新建编排"'), '新建编排在工作流内容区工具条（不在页签行）');
});

test('运行记录标题独占全宽首行：徽章（与标题不同时）/状态/时间在第二行；已保存项宽屏按钮靠右', () => {
  const src = fs.readFileSync(sourceClient, 'utf8');
  // runs 与 dag runs 共用同一首行标题形态：strong 块级全宽在首行，状态行在第二行容器内
  assert.equal(src.split('display: "block", width: "100%"').length - 1 >= 2, true, '两处运行列表标题均块级全宽独占首行');
  assert.ok(src.includes('run.workflowTitle && run.workflowTitle !== run.title'), 'workflowTitle 与标题相同时不重复显示徽章');
  assert.ok(src.includes('cmc-wf-saved-item'), '已保存工作流项带 saved-item 类');
  assert.ok(src.includes('@container cmc-workflow-studio-right (min-width: 480px)'), '宽度足够时已保存项操作靠右的容器查询');
  assert.ok(src.includes('.cmc-wf-saved-item .cmc-wf-task-actions { margin-top: 0; margin-inline-start: auto;'), '480px 以上启动按钮靠右同行');
});
