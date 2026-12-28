// @cmc/huddle 无头验证：扫描/拓扑、preview-server 服务、工厂注册、
// 桌面 bridge 与浏览器 fetch 两条通道、fixture 归一（两个工作流 + 一个
// 独立 Agent + 一个跨项目 Huddle 的隔离/计数/待审批范围）、监看上限、
// 事件游标合并、/huddle 与 /delegate 命令解析、离线隔离，以及 main 进程
// chat:api 精确白名单与各写路由的正反例。不连真实网关、不发模型消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {scanPackages, buildGraph, startPreviewServer} from './preview-server.mjs';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');
const installedClient = path.join(pluginsLib, '@cmc__huddle', 'lib', 'client.js');
const sourceClient = path.join(here, 'plugins-src', '@cmc', 'huddle', 'lib', 'client.js');

// 验收 fixture：两个 workflow、一个独立 Agent、一个跨项目 Huddle、
// 分属不同组与全局的待审批各一（外加一条无组审批）。
const FIXTURE = {
  revision: 7,
  groups: [
    {
      groupId: 'workflow:run-1', kind: 'workflow', title: '夜间审查', status: 'running',
      memberAgentIds: ['workflow:run-1:n1', 'workflow:run-1:n2'],
      members: [
        {agentId: 'workflow:run-1:n1', harness: 'codex', workspace: 'F:/alpha', projectName: 'alpha', model: 'codex::gpt-5', role: '实现者', currentTask: '改 src/a.ts', status: 'running', groupId: 'workflow:run-1', startedAt: '2026-01-01T00:00:00Z', waitingSince: null, updatedAt: '2026-01-01T01:00:00Z'},
        {agentId: 'workflow:run-1:n2', harness: 'pi', workspace: 'F:/alpha', projectName: 'alpha', model: 'pi::ecnu-max', role: '审查者', currentTask: '', status: 'waiting_approval', groupId: 'workflow:run-1', startedAt: '2026-01-01T00:00:00Z', waitingSince: '2026-01-01T01:05:00Z', updatedAt: '2026-01-01T01:05:00Z'},
      ],
      grantIds: [], steps: {done: 1, total: 3, running: 1, waiting: 1, failed: 0}, updatedAt: '2026-01-01T01:05:00Z',
    },
    {
      groupId: 'workflow:run-2', kind: 'workflow', title: '发版检查', status: 'running',
      memberAgentIds: ['workflow:run-2:n1'],
      members: [
        {agentId: 'workflow:run-2:n1', sessionId: 'sess-w2', harness: 'zcode', workspace: 'F:/beta', projectName: 'beta', model: 'zcode::glm', role: '', currentTask: '跑测试', status: 'running', groupId: 'workflow:run-2', startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z'},
      ],
      grantIds: [], steps: {done: 0, total: 2, running: 1, waiting: 0, failed: 0}, updatedAt: '2026-01-01T01:00:00Z',
    },
    {
      groupId: 'huddle:room-1', kind: 'huddle', title: '跨项目联调', status: 'running',
      memberAgentIds: ['sess-alpha-1', 'sess-beta-1'],
      members: [
        {agentId: 'sess-alpha-1', sessionId: 'sess-alpha-1', harness: 'codex', workspace: 'F:/alpha', projectName: 'alpha', model: 'codex::gpt-5', role: '前端', currentTask: '对接口', status: 'running', groupId: 'huddle:room-1', startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z'},
        {agentId: 'sess-beta-1', sessionId: 'sess-beta-1', harness: 'pi', workspace: 'F:/beta', projectName: 'beta', model: 'pi::ecnu-max', role: '后端', currentTask: '', status: 'idle', groupId: 'huddle:room-1', startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z'},
      ],
      grantIds: ['grant-1'], updatedAt: '2026-01-01T01:00:00Z',
    },
  ],
  soloAgents: [
    {agentId: 'sess-solo-1', sessionId: 'sess-solo-1', harness: 'opencode', workspace: 'F:/gamma', projectName: 'gamma', model: 'opencode::x', role: '', currentTask: '写脚本', status: 'running', groupId: null, startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z'},
    {title: '无 agentId 的条目应被过滤', status: 'running'},
  ],
  pendingInteractions: [
    {requestId: 'req-wf1', kind: 'approval', agentId: 'workflow:run-1:n2', groupId: 'workflow:run-1', projectName: 'alpha', summary: '允许改配置？', createdAt: '2026-01-01T01:05:00Z'},
    {requestId: 'req-huddle', kind: 'question', agentId: 'sess-beta-1', groupId: 'huddle:room-1', projectName: 'beta', summary: '选哪个接口版本？', createdAt: '2026-01-01T01:06:00Z', questions: [{id: 'q1', question: '选哪个接口版本？'}]},
    {requestId: 'req-solo', kind: 'approval', agentId: 'sess-solo-1', groupId: null, projectName: 'gamma', summary: '允许执行？', createdAt: '2026-01-01T01:07:00Z'},
    {kind: 'approval', summary: '无 requestId 的条目应被过滤'},
  ],
  // counts 故意缺失：归一应按实测列表算运行数（6 个 Agent 中 4 个 running + 1 个 waiting_approval 计入活跃口径在下按实现断言）。
};

// vm realm 造的对象与本 realm 原型不同，跨 realm 值统一转纯 JSON 再深比较。
const plain = (v) => JSON.parse(JSON.stringify(v));

test('scanPackages/buildGraph 收录 @cmc/huddle 且排在 sidebar 之后', () => {
  const packages = scanPackages([pluginsLib]);
  assert.ok(packages.find((p) => p.id === '@cmc/huddle'), 'scanPackages 应发现 @cmc/huddle');
  const graph = buildGraph(packages);
  const ids = graph.entries.map((e) => e.id);
  assert.ok(ids.includes('@cmc/huddle'));
  assert.ok(ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar') < ids.indexOf('@cmc/huddle'), 'sidebar 先行，footer slot 已定义');
  for (const id of ['@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-client-ui-sidebar', '@cmc/activity', '@cmc/workflow-studio']) {
    assert.ok(ids.includes(id), id);
  }
  assert.ok(ids.indexOf('@deepseek-ai/dsh-client-ui-sidebar-right') < ids.indexOf('@cmc/huddle'), 'sidebar-right 先行，右侧页签插槽已定义');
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
  assert.ok(index.includes('@cmc/huddle'), 'boot graph 应包含插件');
  const entry = started.graph.entries.find((e) => e.id === '@cmc/huddle');
  const bundle = await fetch(new URL(entry.url, started.url));
  assert.equal(bundle.status, 200);
  const body = await bundle.text();
  assert.ok(body.includes('@cmc/huddle'));
  assert.ok(body.includes('sidebar.footer.action'));
  assert.ok(body.includes('/api/console-management/huddle/'));
  assert.ok(body.includes('cmc:open-session'));
});

function huddleSources() {
  const dir = path.join(here, 'plugins-src', '@cmc', 'huddle', 'src');
  return fs.readdirSync(dir).filter(file => /\.tsx?$/.test(file))
    .map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
}

function loadPlugin(env = {}) {
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, JSON, Date, Math, Number, String, Array, Object, Promise, Error, Set, Map,
    TextEncoder, TextDecoder, AbortController, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.localStorage = env.localStorage ?? {getItem: () => null};
  sandbox.dispatchEvent = () => true;
  if (env.sandbox) Object.assign(sandbox, env.sandbox);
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
    if (spec === 'react-dom') return {createPortal: (children, container) => ({__portalChildren: children, __portalContainer: container})};
    throw new Error('意外依赖：' + spec);
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(installedClient, 'utf8'), sandbox);
  assert.ok(registration, '工厂应注册');
  assert.equal(registration.id, '@cmc/huddle');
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
  assert.equal(seen.length, 3, 'footer 入口 + 右侧面板正文/标题三个插槽（无悬浮回执通道）');
  assert.equal(seen[0].name, 'sidebar.footer.action');
  assert.equal(seen[1].name, 'sidebar.right.pane.tab');
  assert.equal(seen[1].options.key, '@cmc/huddle/right');
  assert.equal(seen[2].name, 'sidebar.right.pane.tab.title');
  assert.equal(seen[2].options.key, '@cmc/huddle/right');
  assert.ok(!seen.some((s) => s.name === 'shell.overlay'), '不再注册悬浮回执通道');
  assert.deepEqual(plain(exports.inject), ['slots', 'inputTriggers', 'sidebarRight', 'sidebarRightTabs']);
  assert.equal(seen[0].name, 'sidebar.footer.action');
  assert.equal(seen[0].options.id, 'cmc-huddle');
  assert.equal(seen[0].options.order, 10, '页脚横排首位，靠后会被侧栏宽度裁掉');
  const tree = seen[0].component({});
  assert.ok(JSON.stringify(tree).includes('协作台'));
  assert.ok(JSON.stringify(tree).includes('nowrap'), '触发器横排不换行挤压');
  assert.doesNotThrow(() => exports.apply({slots: {inject: () => { throw new Error('no slot'); }}}));
});

test('桌面走 dshChat.api（状态/事件/消息/建房/成员/解散/角色/审批/delegate），浏览器走同源 fetch + token', async () => {
  const calls = [];
  const desktop = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        return {ok: true};
      },
    },
  });
  const api = desktop.exports.__cmcHuddle.huddleApi;
  await api('GET', 'state');
  await api('GET', 'groups/huddle%3Aroom-1/events?limit=50&cursor=ev-9');
  await api('POST', 'groups/huddle%3Aroom-1/message', {toAgentId: 'sess-beta-1', text: 'hi', requestId: 'cmc-huddle-msg-1'});
  await api('POST', 'groups', {title: '新房', memberAgentIds: ['sess-solo-1']});
  await api('PATCH', 'groups/huddle%3Aroom-1/members', {add: ['sess-solo-1']});
  await api('DELETE', 'groups/huddle%3Aroom-1');
  await api('POST', 'agents/sess-solo-1/role', {role: '实现者'});
  await api('POST', 'interactions/req-1/respond', {decision: 'accept'});
  await api('POST', '/api/cross-harness/tasks', {parentId: 'sess-1', model: 'pi/ecnu-max', text: '做事', clientRequestId: 'cmc-huddle-msg-2'});
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), [
    'GET /api/console-management/huddle/state',
    'GET /api/console-management/huddle/groups/huddle%3Aroom-1/events?limit=50&cursor=ev-9',
    'POST /api/console-management/huddle/groups/huddle%3Aroom-1/message',
    'POST /api/console-management/huddle/groups',
    'PATCH /api/console-management/huddle/groups/huddle%3Aroom-1/members',
    'DELETE /api/console-management/huddle/groups/huddle%3Aroom-1',
    'POST /api/console-management/huddle/agents/sess-solo-1/role',
    'POST /api/console-management/huddle/interactions/req-1/respond',
    'POST /api/cross-harness/tasks',
  ]);
  assert.deepEqual(calls[2].body, {toAgentId: 'sess-beta-1', text: 'hi', requestId: 'cmc-huddle-msg-1'});

  const fetchCalls = [];
  const browser = loadPlugin({
    localStorage: {getItem: (key) => key === 'cmc.token' ? 'paired-token' : null},
    fetch: async (url, init) => {
      fetchCalls.push({url, init});
      return {ok: true, json: async () => ({groups: []})};
    },
  });
  await browser.exports.__cmcHuddle.huddleApi('GET', 'state');
  assert.equal(fetchCalls[0].url, '/api/console-management/huddle/state');
  assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer paired-token');
  assert.ok(!fetchCalls[0].url.includes('paired-token'), 'token 不进 URL');
});

test('fixture 归一：两工作流 + 独立 + 跨项目 Huddle，计数实算、待审批按组隔离', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(FIXTURE);
  assert.equal(snap.revision, 7);
  assert.deepEqual(plain(snap.groups.map((g) => g.groupId)), ['workflow:run-1', 'workflow:run-2', 'huddle:room-1']);
  assert.deepEqual(plain(snap.soloAgents.map((a) => a.agentId)), ['sess-solo-1'], '无 id 条目过滤');
  assert.equal(snap.agents.length, 6);
  assert.equal(snap.groups[0].steps.done, 1);
  assert.equal(snap.groups[0].steps.total, 3);
  assert.equal(snap.groups[2].kind, 'huddle');
  assert.deepEqual(plain(snap.groups[2].grantIds), ['grant-1']);
  // counts 缺失时实算：running 3（n1、run-2:n1、sess-alpha-1、sess-solo-1 中状态为 running 的）+ waiting_approval 计入活跃口径。
  assert.equal(snap.counts.running, 5);
  assert.equal(snap.counts.pendingInteractions, 3);
  // 隔离：全局看到全部三条；仅当前组只看到本组（另一工作流与无组审批不串组）。
  assert.deepEqual(plain(api.filterPending(snap.pendingInteractions, 'global', '').map((p) => p.requestId)), ['req-wf1', 'req-huddle', 'req-solo']);
  assert.deepEqual(plain(api.filterPending(snap.pendingInteractions, 'group', 'workflow:run-1').map((p) => p.requestId)), ['req-wf1']);
  assert.deepEqual(plain(api.filterPending(snap.pendingInteractions, 'group', 'workflow:run-2').map((p) => p.requestId)), []);
  assert.deepEqual(plain(api.filterPending(snap.pendingInteractions, 'group', 'huddle:room-1').map((p) => p.requestId)), ['req-huddle']);
  assert.deepEqual(plain(api.filterPending(snap.pendingInteractions, 'group', '').map((p) => p.requestId)), []);
  // 问题题目结构保留给 RightInspector 表单。
  assert.equal(snap.pendingInteractions[1].questions[0].id, 'q1');
  // 服务端给了 counts 时用服务端的，不实算覆盖。
  const withCounts = api.normalizeSnapshot({...FIXTURE, counts: {running: 9, pendingInteractions: 8}});
  assert.equal(withCounts.counts.running, 9);
  assert.equal(withCounts.counts.pendingInteractions, 8);
});

test('监看面板最多四路且只认真实存在的 Agent；真实会话判定拒绝 workflow 合成 id', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(FIXTURE);
  const panels = api.panelAgents(snap, [
    'workflow:run-1:n1', 'workflow:run-1:n2', 'workflow:run-2:n1',
    'sess-alpha-1', 'sess-beta-1', 'sess-solo-1', '不存在的-agent',
  ]);
  assert.equal(panels.length, 4, '最多四路');
  assert.deepEqual(plain(panels.map((a) => a.agentId)), ['workflow:run-1:n1', 'workflow:run-1:n2', 'workflow:run-2:n1', 'sess-alpha-1']);
  assert.equal(api.MAX_PANELS, 4);
  assert.equal(api.isRealSession(panels[0]), false, 'workflow 节点无真实会话时不可回单聊/delegate');
  assert.equal(api.isRealSession(snap.groups[1].members[0]), true);
  assert.equal(api.isRealSession(null), false);
  assert.equal(api.panelAgents(null, ['x']).length, 0);
});

test('事件页归一与合并：游标字段兼容、按 id 去重、时间升序、文本上限', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const page1 = api.normalizeEventsPage({
    events: [
      {id: 'e2', groupId: 'huddle:room-1', kind: 'peer_message', fromAgentId: 'sess-alpha-1', toAgentId: 'sess-beta-1', text: '第二条', createdAt: '2026-01-01T01:00:02Z'},
      {id: 'e1', groupId: 'huddle:room-1', kind: 'peer_message', from: 'sess-beta-1', text: '第一条', createdAt: '2026-01-01T01:00:01Z'},
    ],
    nextCursor: 'e2',
  });
  assert.equal(page1.nextCursor, 'e2');
  assert.deepEqual(plain(page1.events.map((e) => e.id)), ['e2', 'e1'], '页内保持服务端顺序，排序在合并时发生');
  const page2 = api.normalizeEventsPage({
    messages: [
      {id: 'e2', text: '第二条（增量同 id 应去重）', createdAt: '2026-01-01T01:00:02Z'},
      {id: 'e3', text: '更早的一条', createdAt: '2026-01-01T00:59:00Z'},
      {id: 'e4', text: '无时间', createdAt: ''},
    ],
    cursor: null,
  });
  assert.equal(page2.nextCursor, null);
  const merged = api.mergeEvents(page1.events, page2.events);
  assert.deepEqual(plain(merged.map((e) => e.id)), ['e3', 'e1', 'e2', 'e4']);
  assert.equal(merged.find((e) => e.id === 'e2').text, '第二条（增量同 id 应去重）');
  const long = api.normalizeEventsPage({events: [{id: 'x', text: '字'.repeat(9000), createdAt: ''}]});
  assert.equal(long.events[0].text.length, 8000);
  assert.deepEqual(plain(api.normalizeEventsPage(null)), {events: [], nextCursor: null});
});

test('/huddle 与 /delegate 命令解析', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  assert.deepEqual(plain(api.parseCommand('/huddle @workflow:run-1:n2 把接口贴我')), {kind: 'huddle', toAgentId: 'workflow:run-1:n2', text: '把接口贴我'});
  assert.deepEqual(plain(api.parseCommand('/delegate pi/ecnu-max 跑一遍冒烟')), {kind: 'delegate', model: 'pi/ecnu-max', text: '跑一遍冒烟'});
  assert.deepEqual(plain(api.parseCommand('/delegate 只有模型没任务')), {kind: 'invalid', reason: '用法：/delegate harness/model 任务'});
  assert.equal(api.parseCommand('/delegate ecnu-max 干活').kind, 'invalid', 'delegate 目标须含 harness/');
  assert.equal(api.parseCommand('/huddle 没目标').kind, 'invalid');
  assert.equal(api.parseCommand('/unknown x').kind, 'invalid');
  assert.deepEqual(plain(api.parseCommand('普通消息')), {kind: 'message', text: '普通消息'});
  assert.equal(api.parseCommand('   '), null);
  // 问答回传结构与网关 respondSchema 一致：{answers: {qid: {answers: [text]}}}。
  assert.deepEqual(plain(api.wrapAnswers({q1: '选 v2'})), {q1: {answers: ['选 v2']}});
  // 回执只报排队/发送状态，不把内部消息/事件/任务编号直接展示给用户。
  assert.equal(api.receiptText({message: {messageId: 'm-1', state: 'queued'}, event: {id: 'e-1'}}), '已排队（queued）');
  assert.equal(api.receiptText({event: {id: 'e-2'}}), '已发送');
  assert.equal(api.receiptText({task: {id: 'task-9'}}), '已发送');
  assert.equal(api.receiptText({message: {state: 'queued'}}), '已排队（queued）');
  assert.ok(!api.receiptText({message: {messageId: 'm-secret'}}).includes('m-secret'));
});

test('网关离线：查询失败只在本插件报错，入口与面板仍可渲染', async () => {
  const offline = loadPlugin({
    dshChat: {api: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); }},
  });
  await assert.rejects(() => offline.exports.__cmcHuddle.huddleApi('GET', 'state'));
  assert.match(offline.exports.__cmcHuddle.errorText(new Error('connect ECONNREFUSED')), /网关离线/);
  assert.match(offline.exports.__cmcHuddle.errorText(new Error('HTTP 404')), /未就绪/);
  const tree = offline.exports.__cmcHuddle.HuddlePanel({});
  assert.ok(JSON.stringify(tree).includes('协作台'));
});

function loadWithSlashSource(calls) {
  let captured;
  const dispatched = [];
  const loaded = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        if (method === 'GET' && path.endsWith('/huddle/state')) return FIXTURE;
        return {ok: true, message: {messageId: 'm-1', state: 'queued'}, task: {id: 'task-1'}};
      },
    },
  });
  loaded.sandbox.dispatchEvent = (event) => { dispatched.push(event.type); return true; };
  const ctx = {
    slots: {
      inject: () => {},
      register: (options, component) => ({options, component}),
    },
    inputTriggers: {
      registerSource: (src) => { captured = src; return () => {}; },
    },
  };
  loaded.exports.apply(ctx);
  assert.ok(captured, 'inputTriggers 源应注册');
  return {source: captured, api: loaded.exports.__cmcHuddle, dispatched, sandbox: loaded.sandbox};
}

test('composer 斜杠源：完整 /huddle 与 /delegate 接管，其余原样放行且不发模型', async () => {
  const calls = [];
  const {source, api, dispatched} = loadWithSlashSource(calls);
  assert.equal(source.trigger, '/');
  assert.equal(source.name, 'huddle');
  const enter = (line, sessionId = 'sess-alpha-1', attachments = 0) =>
    source.matchEnter({sessionId}, line, {aborted: false}, {attachments});

  // 普通消息 / 其他 slash / 残缺命令 / 带附件：不接管、不发任何请求（原路径不变）。
  for (const [line, att] of [
    ['普通聊天文本', 0],
    ['/goal 把测试跑完', 0],
    ['/huddle @sess-beta-1', 0],
    ['/huddle 没目标', 0],
    ['/delegate 没有斜杠的模型 干活', 0],
    ['/delegate pi/ecnu-max 带附件的任务', 2],
  ]) {
    calls.length = 0;
    assert.equal(await enter(line, 'sess-alpha-1', att), undefined, line);
    assert.equal(calls.length, 0, line + ' 不应产生请求');
  }

  // 完整 /huddle：接管、查组后发群消息；绝不走 threads 提交路径。
  calls.length = 0;
  dispatched.length = 0;
  api.composerCardStore.length = 0;
  assert.equal(await enter('/huddle @sess-beta-1 接口对齐了'), 'handled');
  assert.deepEqual(dispatched, ['cmc-huddle:card', 'cmc-huddle:open'], '回执入存储并主动打开原生右侧页签');
  assert.deepEqual(plain(calls.map((c) => c.method + ' ' + c.path)), [
    'GET /api/console-management/huddle/state',
    'POST /api/console-management/huddle/groups/huddle%3Aroom-1/message',
  ]);
  assert.ok(!calls.some((c) => c.path.includes('/threads/')), '命令文本不能进模型提交路径');
  assert.equal(api.composerCardStore[0].status, 'ok');
  assert.match(api.composerCardStore[0].title, /\/huddle @sess-beta-1/);

  // 完整 /delegate：parentId 为当前 composer 会话本身。
  calls.length = 0;
  dispatched.length = 0;
  assert.equal(await enter('/delegate pi/ecnu-max 跑一遍冒烟'), 'handled');
  assert.deepEqual(dispatched, ['cmc-huddle:card', 'cmc-huddle:open'], 'delegate 回执同样主动打开右侧页签');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/cross-harness/tasks');
  assert.equal(calls[0].body.parentId, 'sess-alpha-1');
  assert.equal(calls[0].body.model, 'pi/ecnu-max');

  // solo 会话 /huddle：接管但群聊不可达，回执卡明确报错且不发消息。
  calls.length = 0;
  assert.equal(await enter('/huddle @sess-beta-1 在吗', 'sess-solo-1'), 'handled');
  assert.ok(!calls.some((c) => c.path.includes('/message')), 'solo 不能发组消息');
  assert.equal(api.composerCardStore[0].status, 'error');
  assert.match(api.composerCardStore[0].body, /不在任何协作组/);
});

test('状态流订阅：浏览器解析 SSE 快照且退订即中止；桌面走桥接转发', async () => {
  const snapshots = [];
  const statuses = [];
  let signal;
  const enc = new TextEncoder();
  const browser = loadPlugin({
    fetch: async (_url, init) => {
      signal = init.signal;
      let sent = false;
      return {
        ok: true, status: 200,
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) return {done: true};
              sent = true;
              return {done: false, value: enc.encode('data: {"revision":1}\n\ndata: {"revision":2}\n\n')} ;
            },
          }),
        },
      };
    },
  });
  const unsub = browser.exports.__cmcHuddle.subscribeHuddleStream({
    onSnapshot: (p) => snapshots.push(p.revision),
    onStatus: (live) => statuses.push(live),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(snapshots, [1, 2]);
  assert.ok(statuses.includes(true));
  unsub();
  assert.equal(signal.aborted, true, '退订即 abort 上游');

  let emit;
  let stopped = 0;
  const desktopSnapshots = [];
  const desktop = loadPlugin({
    dshChat: {
      api: async () => ({}),
      huddleStreamStart: async () => ({ok: true}),
      huddleStreamStop: async () => { stopped += 1; return {ok: true}; },
      onHuddleStreamEvent: (cb) => { emit = cb; return () => {}; },
      onHuddleStreamEnd: () => () => {},
    },
  });
  const unsub2 = desktop.exports.__cmcHuddle.subscribeHuddleStream({
    onSnapshot: (p) => desktopSnapshots.push(p.revision),
    onStatus: () => {},
  });
  await new Promise((r) => setTimeout(r, 5));
  emit('{"revision":5}');
  assert.deepEqual(desktopSnapshots, [5]);
  unsub2();
  assert.equal(stopped, 1, '退订调用主进程 stream-stop');
});

test('tailLines 与 normalizeChanges：尾部活动过滤碎片、改动按路径去重且 diff 优先', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const lines = api.tailLines([
    {type: 'user.message', text: '帮我修登录'},
    {type: 'message.delta', text: '碎片'},
    {type: 'tool.started', toolName: 'apply_patch', detail: 'src/a.ts'},
    {type: 'tool.output', text: '输出碎片'},
    {type: 'file.changed', files: ['src/a.ts', 'src/b.ts']},
    {type: 'message.completed', text: '改完了'},
  ]);
  assert.deepEqual(plain(lines), ['你：帮我修登录', 'apply_patch src/a.ts', '改 src/a.ts, src/b.ts', '改完了']);
  const changes = api.normalizeChanges([
    {type: 'tool.started', files: ['src/a.ts'], activityGroupId: 'g1', eventId: 'e1'},
    {type: 'file.changed', files: ['src/a.ts', 'src/b.ts'], activityGroupId: 'g1', eventId: 'e2', diff: 'diff --git a/src/a.ts'},
    {type: 'tool.completed', files: ['src/b.ts'], activityGroupId: 'g2', eventId: 'e3'},
  ]);
  assert.deepEqual(plain(changes.map((c) => c.path)), ['src/a.ts', 'src/b.ts']);
  assert.equal(changes.find((c) => c.path === 'src/a.ts').diff, 'diff --git a/src/a.ts', '同路径有 diff 的条目优先');
  assert.equal(changes.find((c) => c.path === 'src/b.ts').groupId, 'g1');
  assert.deepEqual(plain(api.normalizeChanges(null)), []);
  assert.deepEqual(plain(api.tailLines(null)), []);
  // tailEntries 按 eventId 去重（tap 与初始拉取合并靠它防 replay 重复行）。
  const entries = api.tailEntries([
    {eventId: 'e1', type: 'message.completed', text: '一'},
    {eventId: 'e1', type: 'message.completed', text: '一'},
    {eventId: 'e2', type: 'message.completed', text: '二'},
  ]);
  assert.deepEqual(plain(entries.map((e) => e.id)), ['e1', 'e2']);
  const single = api.tailEntryForEvent({eventId: 'e9', type: 'tool.started', toolName: 'shell', detail: 'npm test'});
  assert.equal(single.id, 'e9');
  assert.equal(single.text, 'shell npm test');
  assert.equal(api.tailEntryForEvent({type: 'message.delta', text: '碎片'}), null);
});

test('适配器被动 tap 接线：.sessionTail 发布在去重之后、退订不碰 follow 队列', () => {
  const adapter = fs.readFileSync(path.join(here, 'gateway-adapter.ts'), 'utf8');
  assert.ok(adapter.includes("from './session-tail.mjs'"), '适配器导入订阅中心');
  assert.ok(adapter.includes('tailHub = new SessionTailHub()'));
  assert.ok(adapter.includes('this.tailHub.publish(threadId, event)'), 'tap 在 onGatewayEvent 双源漏斗上');
  assert.ok(adapter.includes('.sessionTail'), '窄接口只导出 subscribe/snapshot');
  const publishAt = adapter.indexOf('this.tailHub.publish(threadId, event)');
  const suppressAt = adapter.indexOf('this.agent.localAgentOwnsRow(row, this.agent.localAgentHarness)) return');
  assert.ok(publishAt > suppressAt && suppressAt >= 0, 'tap 在本地源抑制（防双投递）之后');
  const hub = fs.readFileSync(path.join(here, 'session-tail.mjs'), 'utf8');
  assert.ok(!/followQueues\s*\.(add|delete|clear)/.test(hub), '订阅中心不触碰 follow 所有权');
  assert.ok(!hub.includes('localUnsubscribe') && !hub.includes('localAgentUnsubscribe'), '订阅中心不触发上游退订');
  const transport = path.join(here, 'gateway-transport.js');
  if (fs.existsSync(transport)) {
    assert.ok(fs.readFileSync(transport, 'utf8').includes('.sessionTail'), '构建产物含窄接口');
  }
});

test('PanelTail 与命令回执在无 effect 环境可渲染（右栏内文流）', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const tail = api.PanelTail({sessionId: 'sess-alpha-1'});
  assert.ok(JSON.stringify(tail).includes('暂无尾部活动'));
  api.pushComposerCard({sessionId: 'sess-alpha-1', kind: 'huddle', title: '/huddle @x', body: '回执', status: 'ok'});
  const tree = JSON.stringify(api.HuddleConsole({}));
  assert.ok(tree.includes('/huddle @x'), '命令回执在右侧面板内正常文流渲染');
  assert.ok(tree.includes('关闭回执'), '回执条目保留关闭入口');
});

test('无悬浮回执：收到命令主动打开页签，回执只在右栏内且可关闭，折叠时走原生页脚入口', () => {
  const {exports, sandbox} = loadPlugin();
  const api = exports.__cmcHuddle;
  assert.equal(api.HUDDLE_OPEN_EVENT, 'cmc-huddle:open');
  assert.equal(api.ComposerCardsOverlay, undefined, '悬浮回执组件已移除');
  assert.equal(api.isSidebarCollapsed, undefined, '折叠悬浮入口的宿主标记判定已移除');
  assert.equal(api.isRightPanelOpen, undefined, '右侧悬浮入口判定已移除');
  const source = huddleSources();
  assert.ok(!source.includes('shell.overlay'), '源码不再注册悬浮回执通道');
  assert.ok(!source.includes('ComposerCardsOverlay'), '源码无悬浮回执组件');
  assert.ok(!source.includes('data-sidebar-collapsed'), '源码无折叠悬浮入口实现');
  // 收到命令：push 入存储并主动打开同一原生右侧页签（card 事件先于 open，供已挂载面板订阅）。
  const dispatched = [];
  sandbox.dispatchEvent = (event) => { dispatched.push(event.type); return true; };
  api.composerCardStore.length = 0;
  const card = api.pushComposerCard({sessionId: 'sess-alpha-1', kind: 'huddle', title: '/huddle @sess-beta-1', body: '已排队', status: 'ok'});
  assert.deepEqual(dispatched, ['cmc-huddle:card', 'cmc-huddle:open']);
  // 右栏内文流可见该回执；关闭后从存储与文流同时消失，且关闭不重开面板。
  dispatched.length = 0;
  assert.ok(JSON.stringify(api.HuddleConsole({})).includes('/huddle @sess-beta-1'));
  api.dismissComposerCard(card.id);
  assert.deepEqual(dispatched, ['cmc-huddle:card'], '关闭回执只通知订阅刷新，不打开面板');
  assert.equal(api.composerCardStore.length, 0);
  assert.ok(!JSON.stringify(api.HuddleConsole({})).includes('/huddle @sess-beta-1'), '关闭后回执从右栏文流消失');
  // 折叠时打开入口：只保留左下原生页脚入口（sidebar.footer.action），无悬浮按钮。
  assert.ok(JSON.stringify(api.HuddlePanel({})).includes('协作台'));
  dispatched.length = 0;
  assert.doesNotThrow(() => api.openHuddlePanel());
  assert.deepEqual(dispatched, ['cmc-huddle:open']);
});

test('无弹窗无遮罩：源码与产物不含 dialog/portal/强制聚焦，界面随侧栏调宽', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const source = huddleSources();
  const bundle = fs.readFileSync(installedClient, 'utf8');
  for (const needle of ['createPortal', 'portalToBody', 'isInsideHuddleDialog', 'dialogTopStyle', 'role="dialog"', "shell.overlay", 'showModal', 'data-cmc-huddle-dialog']) {
    assert.ok(!source.includes(needle), '源码不应含 ' + needle);
    assert.ok(!bundle.includes(needle), '产物不应含 ' + needle);
  }
  for (const code of [source, bundle]) {
    const focusLines = code.split('\n').filter(line => line.includes('.focus('));
    assert.equal(focusLines.length, 1);
    assert.match(focusLines[0], /getElementById.{2}cmc-huddle-view-tab-.{4,6}next.{2}\.focus\(\)/);
    assert.match(code, /onKeyDown.{1,6}onViewTabKeyDown/);
  }
  assert.equal(api.portalToBody, undefined);
  assert.equal((source.match(/addEventListener\(HUDDLE_OPEN_EVENT/g) || []).length, 1, 'open 只在注册阶段监听一次，无重复监听');
  assert.equal((source.match(/addEventListener\(HUDDLE_OPEN_FULL_EVENT/g) || []).length, 1, 'open-full 只在注册阶段监听一次');
  assert.doesNotMatch(source, /huddleFullscreenStyle|全屏协作台|还原协作台/);
});

test('窄栏单列详情返回、宽屏列表+详情：容器查询断点与状态筛选入口齐备', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  assert.ok(api.RIGHT_PANEL_CSS.includes('@container cmc-huddle-right (min-width: 720px)'), '宽屏断点走容器查询');
  assert.ok(api.RIGHT_PANEL_CSS.includes('[data-cmc-huddle-detail-open="true"]'), '窄栏详情替换列表');
  assert.ok(api.RIGHT_PANEL_CSS.includes('.cmc-huddle-detail-back'), '详情有返回入口');
  assert.equal(api.styles.detailPane.overflowY, 'auto');
  assert.equal(api.styles.listPane.overflowY, 'auto');
  const tree = JSON.stringify(api.HuddleConsole({}));
  assert.ok(tree.includes('状态筛选'), '状态筛选在列表上方');
  assert.ok(tree.includes('全部状态') && tree.includes('执行中') && tree.includes('等待中') && tree.includes('已结束'));
  assert.ok(tree.includes('返回列表'), '窄栏详情返回按钮存在');
  assert.ok(!tree.includes('全屏协作台'));
});

const CATALOG_FIXTURE = {
  models: [
    {model: 'pi::ecnu-max', displayName: 'ECNU Max', harness: 'pi', available: true, defaultReasoningEffort: 'high'},
    {model: 'codex::gpt-5', harness: 'codex', available: true},
    {model: 'pi::ecnu-max', harness: 'pi', available: true},
    {model: 'zcode::glm', harness: 'zcode', available: false},
    {model: 'grok::x', harness: 'grok', available: true, dispatch: {available: false}},
    {model: 'opencode::opencode-go/deepseek-v4.1-flash', available: true},
    {displayName: '无 model 的条目', available: true},
  ],
};
const HANDOFF_RECEIPT = {
  requestId: 'cmc-huddle-handoff-1', state: 'queued', sourceThreadId: 'sess-alpha-1',
  sourceHarness: 'codex', targetModel: 'pi::ecnu-max', projectPath: 'F:/alpha',
  taskId: 'task-7', childId: 'sess-new-1', selectedItemIds: ['a', 'b'],
  omittedItemIds: ['c'], omittedCount: 3, coveredFrom: 'a', coveredTo: 'b', budgetBytes: 64000,
  createdAt: '2026-01-01T01:00:00Z', updatedAt: '2026-01-01T01:00:01Z',
};

test('专用接续：目录归一（不依赖活跃目标）、请求体与回执状态、只走 handoff-continue', async () => {
  const calls = [];
  let receiptState = 'queued';
  const loaded = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        return {handoff: {...HANDOFF_RECEIPT, state: receiptState}};
      },
    },
  });
  const api = loaded.exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(FIXTURE);
  const targets = api.normalizeModelCatalog(CATALOG_FIXTURE, snap);
  assert.deepEqual(plain(targets.map((t) => t.model)), [
    'pi::ecnu-max', 'codex::gpt-5', 'opencode::opencode-go/deepseek-v4.1-flash',
  ], '按 model 去重、过滤 unavailable 与无 model 条目');
  const pi = targets[0];
  assert.equal(pi.effort, 'high');
  assert.equal(pi.harness, 'pi');
  assert.ok(pi.activeLabel.length > 0, '同型号活动目标只作标注（首个匹配的活动 Agent）');
  assert.equal(targets[2].harness, 'opencode', 'harness 缺失时由 model 前缀推导');
  // 无活跃 Agent 也能列目录（snapshot 为 null 不影响）。
  assert.equal(api.normalizeModelCatalog(CATALOG_FIXTURE, null).length, 3);
  assert.equal(api.normalizeModelCatalog(null, snap).length, 0);

  const body = api.buildHandoffBody('sess-alpha-1', pi, '', 'cmc-huddle-handoff-1');
  assert.deepEqual(plain(body), {
    sourceThreadId: 'sess-alpha-1', targetModel: 'pi::ecnu-max',
    requestId: 'cmc-huddle-handoff-1', effort: 'high',
  }, '无接续说明时不带 continuationText');
  const withText = api.buildHandoffBody('sess-alpha-1', pi, ' 接口对齐到 v2 ', 'cmc-huddle-handoff-1');
  assert.equal(withText.continuationText, '接口对齐到 v2');
  const bound = api.buildHandoffBody('sess-alpha-1', pi, '继续', 'req-9', 'hash-1', 64000);
  assert.equal(bound.previewHash, 'hash-1');
  assert.equal(bound.budgetBytes, 64000, '发送绑定预览的实际预算');

  const receipt = await api.submitHandoffContinue(body);
  assert.equal(receipt.state, 'queued');
  assert.equal(receipt.taskId, 'task-7');
  assert.equal(receipt.childId, 'sess-new-1');
  assert.equal(receipt.selectedCount, 2);
  assert.equal(receipt.omittedCount, 3);
  assert.deepEqual(plain(calls.map((c) => c.method + ' ' + c.path)), ['POST /api/cross-harness/handoff-continue']);
  assert.ok(!calls.some((c) => c.path === '/api/cross-harness/tasks'), '接续不再走普通 delegate');

  receiptState = 'running';
  const polled = await api.fetchHandoffReceipt('cmc-huddle-handoff-1');
  assert.equal(polled.state, 'running');
  assert.equal(calls[1].method + ' ' + calls[1].path, 'GET /api/cross-harness/handoffs/cmc-huddle-handoff-1');

  assert.equal(api.handoffStateLabel('queued').terminal, false);
  assert.match(api.handoffStateLabel('queued').label, /已排队/);
  assert.equal(api.handoffStateLabel('completed').terminal, true);
  assert.match(api.handoffStateLabel('uncertain').label, /未知/);
  assert.equal(api.handoffStateLabel('bogus').terminal, false);
  assert.equal(api.parseHandoffReceipt(null), null);
  assert.equal(api.parseHandoffReceipt({}), null);
  // 同 Harness 目标剔除（服务端同样拒绝）；源 Harness 未知时不误过滤。
  assert.deepEqual(plain(api.filterHandoffTargets(targets, 'pi').map((t) => t.model)), [
    'codex::gpt-5', 'opencode::opencode-go/deepseek-v4.1-flash',
  ]);
  assert.equal(api.filterHandoffTargets(targets, '').length, 3);
  // 预览绑定哈希进提交体。
  const boundBody = api.buildHandoffBody('sess-alpha-1', pi, '继续', 'req-9', 'abc123hash');
  assert.equal(boundBody.previewHash, 'abc123hash');
});

test('源会话归一：已结束+有项目+非子会话，选中空闲 Agent 带入', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const out = api.normalizeSourceThreads({
    threads: [
      {id: 't-running', title: '运行中', status: 'running', projectPath: 'F:/a', harness: 'codex'},
      {id: 't-idle', title: '旧会话', status: 'idle', projectPath: 'F:/beta', harness: 'pi', updatedAt: '2026-01-02'},
      {id: 't-sub', title: '子会话', status: 'idle', projectPath: 'F:/beta', subagent: {parentThreadId: 't-idle'}},
      {id: 't-noproj', title: '无项目', status: 'idle'},
      {id: 't-readonly', title: '只读', status: 'idle', projectPath: 'F:/a', readOnly: true},
      {id: 't-cloud', title: '云端', status: 'idle', projectPath: 'F:/a', source: 'cloudCodex'},
      {id: 't-weird', title: '怪状态', status: 'thinking', projectPath: 'F:/x'},
      {title: '无 id', status: 'idle', projectPath: 'F:/x'},
      {id: 't-idle', title: '重复', status: 'idle', projectPath: 'F:/beta'},
    ],
  });
  assert.deepEqual(plain(out.map((o) => o.id)), ['t-idle']);
  assert.equal(out[0].projectName, 'beta');
  const extra = api.sourceOptionFromAgent({
    agentId: 'sess-solo', sessionId: 'sess-solo', harness: 'zcode', workspace: 'F:/gamma',
    projectName: 'gamma', model: 'zcode::glm', role: '', currentTask: '', status: 'idle', groupId: '',
  });
  assert.equal(extra.id, 'sess-solo');
  const merged = api.normalizeSourceThreads({threads: []}, extra);
  assert.deepEqual(plain(merged.map((o) => o.id)), ['sess-solo'], '空列表时选中空闲 Agent 也带入');
  assert.equal(api.sourceOptionFromAgent({agentId: 'a', sessionId: 's', status: 'running'}), null, '运行中不带入');
  assert.equal(api.sourceOptionFromAgent(null), null);
  assert.deepEqual(plain(api.normalizeSourceThreads(null)), []);
});

test('真实预览只读：只调 handoff-preview、不派发任何任务', async () => {
  const calls = [];
  const loaded = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        return {
          preview: {
            context: 'Cross-harness context handoff.\n\n[Historical user; user_message; item=u1] 老问题',
            selectedItemIds: ['u1', 'a1'], omittedItemIds: ['x'], omittedCount: 1,
            itemCount: 3, budgetBytes: 64000, coveredFrom: 'u1', coveredTo: 'a1',
            contextHash: 'hash-1', previewHash: 'hash-1',
            sourceThreadId: 'sess-1', sourceHarness: 'codex', targetModel: 'pi::ecnu-max',
          },
        };
      },
    },
  });
  const api = loaded.exports.__cmcHuddle;
  const preview = await api.fetchHandoffPreview('sess-1', 'pi::ecnu-max');
  assert.equal(preview.previewHash, 'hash-1');
  assert.equal(preview.itemCount, 3);
  assert.match(preview.context, /老问题/);
  assert.deepEqual(plain(calls.map((c) => c.method + ' ' + c.path)), ['POST /api/cross-harness/handoff-preview']);
  assert.deepEqual(plain(calls[0].body), {sourceThreadId: 'sess-1', targetModel: 'pi::ecnu-max'});
  assert.ok(!calls.some((c) => c.path.includes('/tasks') || c.path.includes('handoff-continue')), '预览绝不派发');
  assert.equal(api.parseHandoffPreview({}), null);
  assert.equal(api.parseHandoffPreview({preview: {context: 42}}), null);
});

test('打开目标子会话：切来源作用域→等 ack→带父绑定打开；失败如实返回', async () => {
  const listeners = new Map();
  const dispatched = [];
  const store = new Map([['cmc.dsh.harness', 'codex']]);
  const emitter = {
    addEventListener: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener: (name, fn) => { listeners.get(name)?.delete(fn); },
    dispatchEvent: (event) => {
      dispatched.push(event);
      const fns = [...(listeners.get(event.type) || [])];
      for (const fn of fns) fn(event);
      // harness-change 落定回执（模拟适配器 applyHarness 后的 cmc:harness）。
      if (event.type === 'cmc:harness-change') {
        store.set('cmc.dsh.harness', event.detail.harness);
        setTimeout(() => emitter.dispatchEvent(new CustomEvent('cmc:harness', {detail: {current: event.detail.harness}})), 0);
      }
      if (event.type === 'cmc:open-session') {
        setTimeout(() => emitter.dispatchEvent(new CustomEvent('cmc:open-session-ack', {
          detail: {requestId: event.detail.requestId, ok: true, sessionId: event.detail.sessionId},
        })), 0);
      }
      return true;
    },
  };
  const loaded = loadPlugin({
    localStorage: {getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, v)},
    sandbox: emitter,
  });
  const api = loaded.exports.__cmcHuddle;
  const result = await api.openHandoffChildSession({
    childId: 'sess-child-1', sourceThreadId: 'sess-1', sourceHarness: 'pi',
  });
  assert.deepEqual(plain(result), {ok: true});
  const kinds = dispatched.map((e) => e.type);
  assert.ok(kinds.includes('cmc:harness-change'), '先切来源 Harness');
  const open = dispatched.find((e) => e.type === 'cmc:open-session');
  assert.equal(open.detail.sessionId, 'sess-child-1');
  assert.equal(open.detail.parentSessionId, 'sess-1', '带父绑定打开子会话');
  assert.equal(open.detail.harness, 'pi');
  assert.ok(open.detail.requestId, '带 requestId 等 ack');
  assert.ok(kinds.indexOf('cmc:harness-change') < kinds.indexOf('cmc:open-session'), '切换落定后才打开');
  // 已在目标作用域则不重复切换。
  dispatched.length = 0;
  const again = await api.openHandoffChildSession({childId: 'sess-child-1', sourceThreadId: 'sess-1', sourceHarness: 'pi'});
  assert.equal(again.ok, true);
  assert.ok(!dispatched.some((e) => e.type === 'cmc:harness-change'), '已在目标作用域不重切');
  // 无子会话编号如实失败。
  const missing = await api.openHandoffChildSession({childId: '', sourceThreadId: 'sess-1', sourceHarness: 'pi'});
  assert.equal(missing.ok, false);
  assert.match(missing.error, /尚无目标会话编号/);
});

test('提交状态机：无回执也可查询、409 与网络未知分流、过期预览响应丢弃', async () => {
  let behavior = 'ok';
  const loaded = loadPlugin({
    dshChat: {
      api: async (method, path) => {
        if (behavior === 'conflict') throw new Error('来源历史已变化，请重新预览');
        if (behavior === 'timeout') throw new Error('connect ECONNREFUSED 127.0.0.1');
        if (behavior === 'missing') throw new Error('接续记录不存在');
        if (path.includes('/handoffs/')) return {handoff: {...HANDOFF_RECEIPT, state: 'running'}};
        return {handoff: HANDOFF_RECEIPT};
      },
    },
  });
  const api = loaded.exports.__cmcHuddle;
  const body = {sourceThreadId: 'sess-1', targetModel: 'pi::ecnu-max', requestId: 'req-1'};
  behavior = 'conflict';
  const conflict = await api.attemptHandoffSubmit(body);
  assert.equal(conflict.kind, 'conflict', '409 预览过期分流（可同键重预览）');
  behavior = 'timeout';
  const unknown = await api.attemptHandoffSubmit(body);
  assert.equal(unknown.kind, 'unknown', '网络失败归未知（必须先查询）');
  behavior = 'ok';
  const ok = await api.attemptHandoffSubmit(body);
  assert.equal(ok.kind, 'recorded');
  assert.equal(ok.receipt.state, 'queued');
  // 无回执时凭已提交请求号仍可查（查询按钮的可见性条件）。
  assert.equal(api.canQueryHandoff(null, 'req-1'), true);
  assert.equal(api.canQueryHandoff(null, ''), false);
  assert.equal(api.canQueryHandoff(ok.receipt, ''), true);
  behavior = 'missing';
  assert.equal((await api.attemptHandoffQuery('req-1')).kind, 'missing', '404 才可释放未知锁');
  behavior = 'timeout';
  assert.equal((await api.attemptHandoffQuery('req-1')).kind, 'unknown');
  behavior = 'ok';
  const polled = await api.attemptHandoffQuery('req-1');
  assert.equal(polled.kind, 'recorded');
  assert.equal(polled.receipt.state, 'running');
  // 过期预览：令牌/源/目标任一变化都判过期。
  const captured = {token: 3, sourceId: 'sess-1', targetModel: 'pi::ecnu-max'};
  assert.equal(api.isStaleHandoffPreview(captured, 3, 'sess-1', 'pi::ecnu-max'), false);
  assert.equal(api.isStaleHandoffPreview(captured, 4, 'sess-1', 'pi::ecnu-max'), true, '新预览令牌后旧响应作废');
  assert.equal(api.isStaleHandoffPreview(captured, 3, 'sess-2', 'pi::ecnu-max'), true, '源变了旧响应作废');
  assert.equal(api.isStaleHandoffPreview(captured, 3, 'sess-1', 'codex::gpt-5'), true, '目标变了旧响应作废');
  assert.equal(api.classifyHandoffSubmitError('来源历史已变化，请重新预览'), 'conflict');
  assert.equal(api.classifyHandoffSubmitError('网关请求超时'), 'unknown');
});

test('solo-only 快照（父任务实测形态）：无组但独立运行与计数归一正常', () => {
  const {exports} = loadPlugin();
  const snap = exports.__cmcHuddle.normalizeSnapshot({
    revision: 1,
    groups: [],
    soloAgents: [
      {agentId: 'sess-1', sessionId: 'sess-1', harness: 'codex', model: 'codex::gpt-5', status: 'running', currentTask: '写脚本'},
      {agentId: 'sess-2', sessionId: 'sess-2', harness: 'pi', model: 'pi::ecnu-max', status: 'running', currentTask: '跑测试'},
      {agentId: 'sess-3', sessionId: 'sess-3', harness: 'zcode', model: 'zcode::glm', status: 'idle', currentTask: ''},
    ],
    pendingInteractions: [],
  });
  assert.equal(snap.groups.length, 0);
  assert.equal(snap.soloAgents.length, 3);
  assert.equal(snap.counts.running, 2);
  // 目录目标不要求活跃 Agent：无快照活动目标时目录仍可列出。
  assert.equal(exports.__cmcHuddle.normalizeModelCatalog({models: [{model: 'x::y', available: true}]}, snap).length, 1);
  assert.equal(exports.__cmcHuddle.normalizeModelCatalog({models: [{model: 'x::y', available: true}]}, null).length, 1);
});

test('main/preload 接好 huddle 流的受控转发（不在 chat:api 上挂流）', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  assert.ok(mainSource.includes("ipcMain.handle('huddle:stream-start'"));
  assert.ok(mainSource.includes("ipcMain.handle('huddle:stream-stop'"));
  assert.ok(mainSource.includes("require('../dsh-app/huddle-stream.js')"));
  assert.ok(mainSource.includes('/api/console-management/huddle/stream'));
  const preload = fs.readFileSync(path.join(here, '..', 'preload.js'), 'utf8');
  for (const needle of ['huddleStreamStart', 'huddleStreamStop', 'onHuddleStreamEvent', 'onHuddleStreamEnd']) {
    assert.ok(preload.includes(needle), needle);
  }
});

test('远程 MCP 任务页归一：缺 sessionId 只留进度、数字时间兼容、缺 taskId 丢弃', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const page = api.normalizeRemoteMcpTasks({
    tasks: [
      {taskId: 't-1', sessionId: 'pi-child-1', harness: 'pi', model: 'pi::m-1', effort: 'high', title: '跑测试', status: 'running', updatedAt: '2026-01-01T01:00:00Z'},
      {taskId: 't-2', harness: 'codex', model: 'gpt-x', title: '', status: 'starting', updatedAt: 1767225600000},
      {sessionId: '无 taskId 应丢弃', harness: 'pi'},
      {taskId: 't-3', childId: 'zcode-child-1', harness: 'zcode', model: '', title: '', status: '', updatedAt: ''},
    ],
    hasMore: true,
    nextCursor: 'cur|1',
  });
  assert.equal(page.hasMore, true);
  assert.equal(page.nextCursor, 'cur|1');
  assert.deepEqual(plain(page.tasks), [
    {taskId: 't-1', sessionId: 'pi-child-1', harness: 'pi', model: 'pi::m-1', effort: 'high', title: '跑测试', status: 'running', updatedAt: '2026-01-01T01:00:00Z'},
    {taskId: 't-2', sessionId: '', harness: 'codex', model: 'gpt-x', effort: '', title: '', status: 'starting', updatedAt: '2026-01-01T00:00:00.000Z'},
    {taskId: 't-3', sessionId: 'zcode-child-1', harness: 'zcode', model: '', effort: '', title: '', status: 'unknown', updatedAt: ''},
  ]);
  assert.deepEqual(plain(api.normalizeRemoteMcpTasks(null)), {tasks: [], hasMore: false, nextCursor: null});
  assert.equal(api.displayModelName('pi::provider/m-1'), 'm-1', '展示模型名去掉 harness/provider 前缀');
  assert.equal(api.displayModelName('gpt-x'), 'gpt-x');
  assert.equal(api.displayModelName(''), '');
  assert.equal(api.statusLabel('starting'), '启动中');
  assert.equal(api.statusLabel('failed'), '失败');
  assert.equal(api.REMOTE_MCP_PAGE, 20, '默认最新 20 条一页');
});

test('远程 MCP 任务走桌面 dshChat.api 的 paged GET 路径', async () => {
  const calls = [];
  const plugin = loadPlugin({
    dshChat: {
      api: async (method, path, body) => { calls.push({method, path, body}); return {tasks: [], hasMore: false}; },
    },
  });
  await plugin.exports.__cmcHuddle.huddleApi('GET', 'remote-mcp-tasks?limit=20');
  await plugin.exports.__cmcHuddle.huddleApi('GET', 'remote-mcp-tasks?limit=20&cursor=' + encodeURIComponent('cur|1'));
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), [
    'GET /api/console-management/huddle/remote-mcp-tasks?limit=20',
    'GET /api/console-management/huddle/remote-mcp-tasks?limit=20&cursor=cur%7C1',
  ]);
});

test('远程 MCP 显式打开编排：Codex 里点 Pi 任务先切 Pi、登记授权再 open-session；同助手不重复切换', async () => {
  const store = new Map([
    ['cmc.dsh.harness.catalog', JSON.stringify({current: 'codex'})],
    ['cmc.dsh.harness', 'codex'],
  ]);
  const {exports, sandbox} = loadPlugin({
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  });
  const api = exports.__cmcHuddle;
  const order = [];
  const listeners = new Map();
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  sandbox.removeEventListener = (type, fn) => { listeners.get(type)?.delete(fn); };
  sandbox.dispatchEvent = (event) => {
    for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
    return true;
  };
  const emit = (type, detail) => sandbox.dispatchEvent(new sandbox.CustomEvent(type, {detail}));
  // 模拟适配器与 open-session 补丁：切换落定、授权 ack、导航 ack 都是异步回的。
  sandbox.addEventListener('cmc:harness-change', (e) => {
    order.push('switch:' + e.detail.harness);
    queueMicrotask(() => {
      store.set('cmc.dsh.harness.catalog', JSON.stringify({current: e.detail.harness}));
      store.set('cmc.dsh.harness', e.detail.harness);
      emit('cmc:harness', {current: e.detail.harness});
    });
  });
  sandbox.addEventListener('cmc:remote-mcp-open', (e) => {
    order.push(`grant:${e.detail.sessionId}@${e.detail.harness}`);
    queueMicrotask(() => emit('cmc:remote-mcp-open-ack', {sessionId: e.detail.sessionId, harness: e.detail.harness, requestId: e.detail.requestId, ok: true}));
  });
  sandbox.addEventListener('cmc:open-session', (e) => {
    order.push(`open:${e.detail.sessionId}@${e.detail.harness}`);
    assert.equal(e.detail.remoteMcp, true);
    queueMicrotask(() => emit('cmc:open-session-ack', {requestId: e.detail.requestId, ok: true, sessionId: e.detail.sessionId}));
  });

  const opened = await api.openRemoteMcpSession({sessionId: 'pi-child-1', harness: 'pi'});
  assert.deepEqual(plain(opened), {ok: true});
  assert.deepEqual(order, ['switch:pi', 'grant:pi-child-1@pi', 'open:pi-child-1@pi'], '必须先切助手、再登记授权、最后打开会话');
  assert.equal(api.currentHarnessId(), 'pi');

  order.length = 0;
  const again = await api.openRemoteMcpSession({sessionId: 'pi-child-1', harness: 'pi'});
  assert.equal(again.ok, true);
  assert.deepEqual(order, ['grant:pi-child-1@pi', 'open:pi-child-1@pi'], '已在目标助手时不重复切换');

  order.length = 0;
  const noSession = await api.openRemoteMcpSession({sessionId: '', harness: 'pi'});
  assert.equal(noSession.ok, false);
  assert.deepEqual(order, [], '无会话编号不发任何切换/打开事件');
});

test('main.js 白名单放行 remote-mcp-tasks 定形分页 GET，拒绝其余形状与写路径', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const listMatch = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(listMatch, '应找到白名单');
  const allowlist = new Function('return [' + listMatch[1] + ']')();
  const allowed = (path) => allowlist.some((pattern) => pattern.test(path));
  assert.ok(allowed('/api/console-management/huddle/remote-mcp-tasks?limit=20'));
  assert.ok(allowed('/api/console-management/huddle/remote-mcp-tasks?limit=20&cursor=cur%7C1'));
  assert.ok(allowed('/api/console-management/huddle/remote-mcp-tasks?limit=100&cursor=2026-01-01T00%3A00-task-1'));
  for (const bad of [
    '/api/console-management/huddle/remote-mcp-tasks',
    '/api/console-management/huddle/remote-mcp-tasks?limit=20&extra=1',
    '/api/console-management/huddle/remote-mcp-tasks?limit=abc',
    '/api/console-management/huddle/remote-mcp-tasks?limit=9999',
    '/api/console-management/huddle/remote-mcp-tasks?cursor=cur-1',
    '/api/console-management/huddle/remote-mcp-tasks/evil?limit=20',
    '/api/console-management/huddle/remote-mcp-tasks?limit=20&cursor=../../etc/passwd',
  ]) {
    assert.ok(!allowed(bad), bad);
  }
});

test('copyLocalPlugins 把 huddle 源拷进目标 plugins-lib', async (t) => {
  const os = await import('node:os');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-huddle-prepare-'));
  t.after(() => fs.rmSync(target, {recursive: true, force: true}));
  const {copyLocalPlugins} = await import('./prepare-assets.mjs');
  copyLocalPlugins(target);
  const copied = path.join(target, '@cmc__huddle', 'lib', 'client.js');
  assert.ok(fs.existsSync(copied));
  assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(sourceClient, 'utf8'));
  assert.ok(scanPackages([target]).some((p) => p.id === '@cmc/huddle'));
});

test('ipc/chat.js chat:api 只读白名单放行 huddle 状态与定形事件页，拒绝其余形状', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const listMatch = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(listMatch, '应找到白名单');
  const allowlist = new Function('return [' + listMatch[1] + ']')();
  const allowed = (path) => allowlist.some((pattern) => pattern.test(path));
  assert.ok(allowed('/api/console-management/huddle/state'));
  assert.ok(allowed('/api/console-management/huddle/groups/huddle:room-1/events?limit=50'));
  assert.ok(allowed('/api/console-management/huddle/groups/huddle:room-1/tasks'));
  assert.ok(allowed('/api/console-management/huddle/groups/huddle%3Aroom-1/blind-rounds'));
  assert.ok(allowed('/api/console-management/huddle/groups/huddle:room-1/policies'));
  assert.ok(allowed('/api/console-management/huddle/proposals?status=pending'));
  assert.ok(allowed('/api/console-management/huddle/approval-rules?groupId=huddle%3Aroom-1'));
  assert.ok(!allowed('/api/console-management/huddle/proposals?status=evil'));
  assert.ok(!allowed('/api/console-management/huddle/groups/huddle:room-1/tasks?extra=1'));
  assert.ok(allowed('/api/console-management/huddle/groups/workflow:run-1:n2/events?limit=20&cursor=ev-9'));
  assert.ok(allowed('/api/console-management/huddle/groups/workflow:run-1:n2/events?limit=20&cursor=msg%3A7'), '编码后的游标放行');
  assert.ok(allowed('/api/console-management/huddle/groups/huddle%3Aroom-1/events?limit=50&cursor=ev-9'), '客户端 encodeURIComponent 后的组 id（%3A）放行');
  for (const bad of [
    '/api/console-management/huddle/state?x=1',
    '/api/console-management/huddle/groups',
    '/api/console-management/huddle/groups/huddle:room-1/events',
    '/api/console-management/huddle/groups/huddle:room-1/events?cursor=ev-9',
    '/api/console-management/huddle/groups/huddle:room-1/events?limit=50&cursor=../../etc',
    '/api/console-management/huddle/groups/huddle:room-1/message',
    '/api/console-management/huddle/interactions/req-1/respond',
    '/api/console-management/huddle/state/evil',
    '/api/console-management/activity',
  ]) {
    // activity 本就在白名单内（既有插件），此处只断言 huddle 的拒绝集；
    // activity 的放行由其既有测试覆盖，故从拒绝集剔除。
    if (bad === '/api/console-management/activity') continue;
    assert.ok(!allowed(bad), bad);
  }
  assert.ok(allowed('/api/console-management/activity'), '既有 activity 白名单不回退');
  // 专用接续只读回执 + 模型目录既有放行。
  assert.ok(allowed('/api/cross-harness/handoffs/cmc-huddle-handoff-1'));
  assert.ok(allowed('/api/models?agents=all&partial=1'), '模型目录既有白名单');
  assert.ok(allowed('/api/cross-harness/models'), '跨 Harness 目标目录（与 validateTargetModel 同 catalog）');
  assert.ok(allowed('/api/cross-harness/models?refresh=1'));
  assert.ok(!allowed('/api/cross-harness/models?x=1'));
  assert.ok(!allowed('/api/cross-harness/models/evil'));
  for (const bad of [
    '/api/cross-harness/handoffs/',
    '/api/cross-harness/handoffs/a/b',
    '/api/cross-harness/handoffs/req-1?x=1',
    '/api/cross-harness/handoff-continue',
    '/api/cross-harness/handoff-preview',
  ]) {
    assert.ok(!allowed(bad), bad + ' 不在只读白名单（POST 走专用写路由）');
  }
});

test('main.js 写路由精确匹配 + body 形态校验存在', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const routeOf = (name) => {
    const m = mainSource.match(new RegExp('const ' + name + ' = (/[^;]+/);'));
    assert.ok(m, name);
    return eval(m[1]);
  };
  const groups = routeOf('HUDDLE_GROUPS_ROUTE');
  const group = routeOf('HUDDLE_GROUP_ROUTE');
  const members = routeOf('HUDDLE_MEMBERS_ROUTE');
  const message = routeOf('HUDDLE_MESSAGE_ROUTE');
  const role = routeOf('HUDDLE_ROLE_ROUTE');
  const respond = routeOf('HUDDLE_RESPOND_ROUTE');
  const delegate = routeOf('CROSS_HARNESS_TASK_ROUTE');
  const handoffRoute = routeOf('CROSS_HANDOFF_ROUTE');
  const handoffPreviewRoute = routeOf('CROSS_HANDOFF_PREVIEW_ROUTE');
  assert.ok(groups.test('/api/console-management/huddle/groups'));
  assert.ok(group.test('/api/console-management/huddle/groups/huddle:room-1'));
  assert.ok(members.test('/api/console-management/huddle/groups/workflow:run-1/members'));
  assert.ok(message.test('/api/console-management/huddle/groups/huddle%3Aroom-1/message'), '编码后的组 id 放行');
  assert.ok(respond.test('/api/console-management/huddle/interactions/desktop-question%3Aabc/respond'), '编码后的请求 id 放行');
  assert.ok(role.test('/api/console-management/huddle/agents/workflow:run-1:n2/role'));
  assert.ok(respond.test('/api/console-management/huddle/interactions/req-1/respond'));
  assert.ok(delegate.test('/api/cross-harness/tasks'));
  assert.ok(handoffRoute.test('/api/cross-harness/handoff-continue'));
  assert.ok(handoffPreviewRoute.test('/api/cross-harness/handoff-preview'));
  assert.ok(!handoffPreviewRoute.test('/api/cross-harness/handoff-continue'));
  assert.ok(!handoffRoute.test('/api/cross-harness/handoffs/cmc-huddle-handoff-1'), '回执 GET 不走写路由');
  for (const bad of [
    '/api/console-management/huddle/groups/evil/extra',
    '/api/console-management/huddle/groups/huddle:room-1/message/evil',
    '/api/console-management/huddle/groups/huddle:room-1/members/x',
    '/api/console-management/huddle/agents/a/role/evil',
    '/api/console-management/huddle/interactions//respond',
    '/api/cross-harness/tasks/evil',
    '/api/cross-harness/peer/send',
  ]) {
    assert.ok(!groups.test(bad) && !group.test(bad) && !members.test(bad) && !message.test(bad)
      && !role.test(bad) && !respond.test(bad) && !delegate.test(bad) && !handoffRoute.test(bad), bad);
  }
  // 关键 body 校验（与 handler 同源文本断言，防止校验被删后路由仍放行）。
  for (const needle of [
    "target.endsWith('/stop')", // 既有工作流校验不回退
    "['accept', 'decline'].includes(body.decision)",
    'body.text.length <= 8000',
    'body.role.length <= 80',
    'body.title.length <= 120',
    'body.memberAgentIds.length <= 16',
    'value.answers.length === 1',
    'body.parentId',
    'body.budgetBytes >= 4096',
    'body.previewHash',
    "method === 'POST' && CROSS_HANDOFF_PREVIEW_ROUTE.test(target)",
    'body.continuationText.length <= 20000',
    '/^\\/goal\\s/i.test(body.text)',
  ]) {
    assert.ok(mainSource.includes(needle), needle);
  }
  assert.ok(mainSource.includes("method === 'PATCH' && HUDDLE_MEMBERS_ROUTE.test(target)"), 'PATCH 成员路由按方法门控');
  assert.ok(mainSource.includes("method === 'DELETE' && HUDDLE_GROUP_ROUTE.test(target)"), 'DELETE 解散按方法门控');
  assert.ok(mainSource.includes("method === 'POST' && CROSS_HANDOFF_ROUTE.test(target)"), 'POST 接续按方法门控');
});

const flushAsync = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

test('定向打开归一：无参/坏形状泛打开，runId 推导 workflow:<runId>，显式 groupId 原样保留', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  assert.equal(api.normalizeHuddleOpenDetail(undefined), null);
  assert.equal(api.normalizeHuddleOpenDetail(null), null);
  assert.equal(api.normalizeHuddleOpenDetail('workflow:run-1'), null);
  assert.equal(api.normalizeHuddleOpenDetail({}), null);
  assert.equal(api.normalizeHuddleOpenDetail({workflowId: 'wf-1'}), null, '只有 workflowId 无组无 run 不构成目标');
  assert.deepEqual(plain(api.normalizeHuddleOpenDetail({runId: 'run-1'})), {groupId: 'workflow:run-1', runId: 'run-1', workflowId: ''});
  assert.deepEqual(plain(api.normalizeHuddleOpenDetail({groupId: 'workflow:run-2', runId: 'run-2', workflowId: 'wf-2'})), {groupId: 'workflow:run-2', runId: 'run-2', workflowId: 'wf-2'});
  assert.deepEqual(plain(api.normalizeHuddleOpenDetail({groupId: 'huddle:room-1'})), {groupId: 'huddle:room-1', runId: '', workflowId: ''});
  assert.equal(api.workflowRunGroupId('run-9'), 'workflow:run-9');
  assert.equal(api.PENDING_GROUP_WAIT_MS, 15000);
});

test('resolvePendingGroup：并行两组精确命中、迟到快照先等待后命中、过期已结束不误选别组', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const full = api.normalizeSnapshot(FIXTURE); // workflow:run-1 + workflow:run-2 + huddle:room-1 并存
  const target1 = api.normalizeHuddleOpenDetail({groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1'});
  const target2 = api.normalizeHuddleOpenDetail({runId: 'run-2'});
  assert.equal(api.resolvePendingGroup(full, target1, 0), 'found');
  assert.equal(api.resolvePendingGroup(full, target2, 0), 'found', '并行第二组按自己的 run 精确命中');
  // 迟到/过期快照：只含别组时不算命中（绝不误选），限时内等待、到期判缺失
  const withoutRun1 = api.normalizeSnapshot({...JSON.parse(JSON.stringify(FIXTURE)), groups: FIXTURE.groups.filter((g) => g.groupId !== 'workflow:run-1')});
  assert.equal(withoutRun1.groups.length, 2);
  assert.equal(api.resolvePendingGroup(withoutRun1, target1, 0), 'waiting');
  assert.equal(api.resolvePendingGroup(withoutRun1, target1, api.PENDING_GROUP_WAIT_MS - 1), 'waiting');
  assert.equal(api.resolvePendingGroup(withoutRun1, target1, api.PENDING_GROUP_WAIT_MS), 'missing');
  assert.equal(api.resolvePendingGroup(withoutRun1, target1, api.PENDING_GROUP_WAIT_MS + 60000), 'missing');
  // 晚到快照：先等待的那份之后到达含目标组的快照即命中
  assert.equal(api.resolvePendingGroup(full, target1, 1000), 'found');
  // 无快照时同样限时：未到期等、到期缺失（不无限等）
  assert.equal(api.resolvePendingGroup(null, target1, 0), 'waiting');
  assert.equal(api.resolvePendingGroup(null, target1, api.PENDING_GROUP_WAIT_MS), 'missing');
});

test('定向打开派发：openHuddlePanel 带目标派发 detail，无参保持原无 detail 行为', () => {
  const {exports, sandbox} = loadPlugin();
  const api = exports.__cmcHuddle;
  const sent = [];
  sandbox.dispatchEvent = (event) => { sent.push(event); return true; };
  api.openHuddlePanel();
  assert.equal(sent[0].type, 'cmc-huddle:open');
  assert.equal(sent[0].detail, undefined);
  api.openHuddlePanel({runId: 'run-1', workflowId: 'wf-1'});
  assert.deepEqual(plain(sent[1].detail), {groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1'});
  api.openHuddlePanel({workflowId: 'wf-1'}); // 无组无 run：退回泛打开
  assert.equal(sent[2].detail, undefined);
});

test('注册阶段统一打开契约：页签未挂载时 Dot 派发 cmc-huddle:open 也被接住并缓存冷开目标', async () => {
  const calls = [];
  const listeners = {};
  const dispatched = [];
  const openedTabs = [];
  const {exports} = loadPlugin({
    dshChat: {api: async (method, p) => {
      calls.push(method + ' ' + p);
      return JSON.parse(JSON.stringify(FIXTURE));
    }},
    sandbox: {
      addEventListener: (type, fn) => { listeners[type] = fn; },
      removeEventListener: (type) => { delete listeners[type]; },
      dispatchEvent: (event) => {
        dispatched.push(event.type);
        if (event.type === 'cmc-huddle:open-right' && listeners['cmc-huddle:open-right']) listeners['cmc-huddle:open-right']({});
        return true;
      },
    },
  });
  const api = exports.__cmcHuddle;
  const ctx = {
    slots: {inject: () => {}, register: (options, component) => ({options, component})},
    sidebarRightTabs: {register: () => () => {}},
    sidebarRight: {openTab: (kind) => { openedTabs.push(kind); }, mounted: {getSnapshot: () => 'sess-alpha-1'}},
  };
  exports.apply(ctx);
  await flushAsync();
  assert.equal(typeof listeners['cmc-huddle:open'], 'function', '注册阶段监听统一打开事件（页签未挂载也能接住）');
  assert.equal(typeof listeners['cmc-huddle:open-full'], 'function', '注册阶段监听全屏别名事件');
  assert.equal(calls.length, 0, '中继不拉取状态，状态由页签内控制台自己加载');
  // 冷开：页签从未挂载，Dot 直接派发带确切组——中继先缓存目标再真正 openTab，不再丢失。
  listeners['cmc-huddle:open']({detail: {groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1'}});
  await flushAsync();
  assert.deepEqual(openedTabs, ['cmcHuddle'], '冷开真正打开原生页签');
  assert.deepEqual(dispatched, ['cmc-huddle:open-right']);
  assert.deepEqual(plain(api.getRightDirectedTarget()), {groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1'});
  assert.equal(calls.length, 0, '定向打开不在外壳监听里拉取（页签内控制台自带加载）');
  listeners['cmc-huddle:open']({detail: {runId: 'run-9', workflowId: 'wf-9'}});
  await flushAsync();
  assert.deepEqual(plain(api.getRightDirectedTarget()), {groupId: 'workflow:run-9', runId: 'run-9', workflowId: 'wf-9'}, '仅 runId 时推导 workflow 组');
  // 无参泛打开：同样进右侧页签，不清既有定向目标、不拉取状态。
  listeners['cmc-huddle:open']({detail: undefined});
  listeners['cmc-huddle:open']({});
  // 旧「完整协作台」入口与带 fullscreen 的定向打开：只打开同一页签，不另开窗口。
  listeners['cmc-huddle:open-full']({});
  listeners['cmc-huddle:open']({detail: {groupId: 'workflow:run-9', runId: 'run-9', workflowId: 'wf-9', fullscreen: true}});
  await flushAsync();
  assert.equal(calls.length, 0, '无参/全屏打开不额外拉取');
  assert.deepEqual(dispatched, [
    'cmc-huddle:open-right', 'cmc-huddle:open-right', 'cmc-huddle:open-right',
    'cmc-huddle:open-right', 'cmc-huddle:open-right', 'cmc-huddle:open-right',
  ]);
  assert.equal(api.getRightDirectedTarget()?.groupId, 'workflow:run-9');
  assert.equal(api.getRightDirectedTarget()?.fullscreen, undefined);
  assert.equal(openedTabs.length, 6, '每次打开都真正落在原生页签上');
});

const rawAgent = (over = {}) => ({
  agentId: 'sess-x', sessionId: 'sess-x', harness: 'codex', workspace: 'F:/alpha', projectName: 'alpha',
  model: 'codex::gpt-5', role: '实现者', currentTask: '改接口', status: 'running', groupId: null,
  startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z', ...over,
});

test('normalizeAgent 新字段：真实字段透传归一，缺失不建键，坏形状丢弃不伪造', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const full = api.normalizeAgent(rawAgent({
    name: '前端子代理', effort: 'high',
    activity: {kind: 'tool', label: '改 src/a.ts', status: 'running', updatedAt: '2026-01-01T01:05:00Z'},
    files: ['src/a.ts', 'src/b.ts', 'src/a.ts'],
    initiator: {kind: 'session', label: '主会话标题', sessionId: 'sess-parent', harness: 'codex'},
  }));
  assert.deepEqual(plain(full), {
    agentId: 'sess-x', sessionId: 'sess-x', harness: 'codex', workspace: 'F:/alpha', projectName: 'alpha',
    model: 'codex::gpt-5', role: '实现者', currentTask: '改接口', status: 'running', groupId: '',
    startedAt: '', waitingSince: '', updatedAt: '2026-01-01T01:00:00Z',
    name: '前端子代理', effort: 'high',
    activity: {kind: 'tool', label: '改 src/a.ts', status: 'running', updatedAt: '2026-01-01T01:05:00Z'},
    files: ['src/a.ts', 'src/b.ts'],
    initiator: {kind: 'session', label: '主会话标题', sessionId: 'sess-parent', harness: 'codex'},
  });
  // 缺失：不建可选键（普通独立 Agent 不长出虚构字段）
  const bare = api.normalizeAgent(rawAgent());
  assert.deepEqual(plain(Object.keys(bare).sort()), [
    'agentId', 'currentTask', 'groupId', 'harness', 'model', 'projectName', 'role',
    'sessionId', 'startedAt', 'status', 'updatedAt', 'waitingSince', 'workspace',
  ]);
  // 坏形状：空标签动作、空文件表、非字符串 effort 一律不建；字符串动作容错为 label
  const bad = api.normalizeAgent(rawAgent({name: '  ', effort: 3, activity: {kind: 'tool', label: ''}, files: [], initiator: null}));
  assert.equal(bad.name, undefined);
  assert.equal(bad.effort, undefined);
  assert.equal(bad.activity, undefined);
  assert.equal(bad.files, undefined);
  assert.equal(bad.initiator, undefined);
  assert.deepEqual(plain(api.normalizeAgent(rawAgent({activity: '跑测试'})).activity), {kind: '', label: '跑测试', updatedAt: ''});
  assert.deepEqual(plain(api.normalizeAgent(rawAgent({files: [42, null, {path: 'x.ts'}, 'y.ts', 'x.ts']})).files), ['x.ts', 'y.ts']);
  // initiator 未知 kind 归一为 unknown（label 原样保留供上层决定显式未知）
  assert.deepEqual(plain(api.normalizeAgent(rawAgent({initiator: {kind: 'weird', label: '某来源'}})).initiator), {kind: 'unknown', label: '某来源'});
  assert.deepEqual(plain(api.normalizeAgent(rawAgent({initiator: {}})).initiator), {kind: 'unknown', label: ''});
});

test('展示行纯函数：名称优先、参数行拼真实字段、发起方不猜、文件摘要前两项+总数', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const named = api.normalizeAgent(rawAgent({name: '前端子代理', effort: 'high'}));
  assert.equal(api.agentLabel(named), '前端子代理 · sess-x');
  // 无真实短名时从任务内容提取（优先于角色名），不再默认拿角色或编号充名。
  assert.equal(api.agentLabel(api.normalizeAgent(rawAgent())), '改接口 · sess-x');
  assert.equal(api.agentLabel(api.normalizeAgent(rawAgent({role: ''}))), '改接口 · sess-x');
  assert.equal(api.agentMetaLine(named), 'codex · gpt-5 · 思考强度 high · alpha');
  assert.equal(api.agentMetaLine(api.normalizeAgent(rawAgent({projectName: ''}))), 'codex · gpt-5');
  assert.equal(api.activityText(api.normalizeAgent(rawAgent({activity: {kind: 'tool', label: '改 src/a.ts', updatedAt: 't'}}))), '改 src/a.ts');
  assert.equal(api.activityText(api.normalizeAgent(rawAgent({activity: {kind: 'exec', label: '运行命令', status: 'ok', updatedAt: 't'}}))), '运行命令 · 已完成');
  assert.equal(api.activityText(api.normalizeAgent(rawAgent())), '');
  // 父身份：只认 initiator 对象；无对象=独立 Agent 不显示；unknown 显式未知；空 label 不编造名字
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent())), '');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'session', label: '主会话标题', sessionId: 'sess-p'}}))), '由 主会话标题 发起');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'workflow', label: '夜间审查'}}))), '由 夜间审查 发起');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'remote_mcp', label: '远程审查任务'}}))), '由 远程审查任务 发起');
  // 与 Gateway 实际 wire 对齐：unknown 的标签就是「独立会话」明确标记，不写成被未知来源发起
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'unknown', label: '独立会话'}}))), '独立会话');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'unknown', label: ''}}))), '独立会话');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'session', label: ''}}))), '由 父会话 发起');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'workflow', label: ''}}))), '由 工作流 发起');
  assert.equal(api.initiatorText(api.normalizeAgent(rawAgent({initiator: {kind: 'remote_mcp', label: ''}}))), '由 远程 MCP 发起');
  assert.equal(api.filesSummary(['a.ts']), 'a.ts');
  assert.equal(api.filesSummary(['a.ts', 'b.ts']), 'a.ts、b.ts');
  assert.equal(api.filesSummary(['a.ts', 'b.ts', 'c.ts', 'd.ts']), 'a.ts、b.ts 等 4 个文件');
});

test('resolveFocusedAgentId：定向等待不偷别组、有组限本组、独立所选保留、无选择沿用默认', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(FIXTURE); // run-1(A) / run-2(B) / room / solo 并存
  const A1 = 'workflow:run-1:n1';
  const B1 = 'workflow:run-2:n1';
  // 定向等 A：焦点即便在 B 也只能落 A 首成员；目标缺失则清空，绝不偷 B
  assert.equal(api.resolveFocusedAgentId(snap, '', B1, 'workflow:run-1'), A1);
  assert.equal(api.resolveFocusedAgentId(snap, '', B1, 'workflow:run-9'), '');
  assert.equal(api.resolveFocusedAgentId(snap, 'workflow:run-2', B1, 'workflow:run-9'), '');
  // 已选 B 组：无焦点或焦点在 A 都落 B 首成员（不取 groups[0]）
  assert.equal(api.resolveFocusedAgentId(snap, 'workflow:run-2', '', ''), B1);
  assert.equal(api.resolveFocusedAgentId(snap, 'workflow:run-2', A1, ''), B1);
  assert.equal(api.resolveFocusedAgentId(snap, 'workflow:run-2', B1, ''), B1);
  // 独立所选成员保留（组选择已清空时或 even 组选中时点了独立行）
  assert.equal(api.resolveFocusedAgentId(snap, '', 'sess-solo-1', ''), 'sess-solo-1');
  assert.equal(api.resolveFocusedAgentId(snap, 'workflow:run-2', 'sess-solo-1', ''), 'sess-solo-1');
  // 无选择无焦点：沿用原默认首组首成员
  assert.equal(api.resolveFocusedAgentId(snap, '', '', ''), A1);
  assert.equal(api.resolveFocusedAgentId(snap, '', '已消失', ''), A1);
  // 0 组：只有独立 Agent；定向缺失仍清空
  const soloSnap = api.normalizeSnapshot({groups: [], soloAgents: [rawAgent()], agents: [rawAgent()]});
  assert.equal(api.resolveFocusedAgentId(soloSnap, '', '', ''), 'sess-x');
  assert.equal(api.resolveFocusedAgentId(soloSnap, '', 'sess-x', 'workflow:run-1'), '');
  assert.equal(api.resolveFocusedAgentId(null, '', 'sess-x', ''), '');
});

test('mock SSE 快照变更：同 agentId 改动作/文件/状态/父级实时可见，两组不串、0 组独立不丢', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const mkGroup = (groupId, agent) => ({
    groupId, kind: 'workflow', title: groupId, status: 'running',
    memberAgentIds: [agent.agentId], members: [agent], grantIds: [],
    steps: {done: 0, total: 2, running: 1, waiting: 0, failed: 0}, updatedAt: '2026-01-01T01:00:00Z',
  });
  const a1v1 = rawAgent({agentId: 'workflow:run-1:n1', sessionId: 'workflow:run-1:n1', groupId: 'workflow:run-1', activity: {kind: 'tool', label: '读 src/a.ts', status: 'running', updatedAt: 't1'}, files: ['src/a.ts'], currentTask: '扫描'});
  const a2 = rawAgent({agentId: 'workflow:run-2:n1', sessionId: 'sess-w2', groupId: 'workflow:run-2', files: ['other/be.ts'], currentTask: '跑测试'});
  const frame1 = {revision: 1, groups: [mkGroup('workflow:run-1', a1v1), mkGroup('workflow:run-2', a2)], soloAgents: [], agents: [a1v1, a2]};
  const snap1 = api.normalizeSnapshot(frame1);
  const got1 = snap1.groups[0].members[0];
  assert.equal(api.activityText(got1), '读 src/a.ts');
  assert.deepEqual(plain(got1.files), ['src/a.ts']);
  assert.equal(got1.initiator, undefined, '首帧无 initiator 不得长出父级');
  // 同一 agentId 的下一帧 SSE：动作、文件、状态、思考强度、发起方全部变化
  const a1v2 = {...a1v1, status: 'waiting_approval', effort: 'max', activity: {kind: 'tool', label: '改 src/b.ts', status: 'waiting_approval', updatedAt: 't2'}, files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], initiator: {kind: 'session', label: 'Dot 主会话', sessionId: 'sess-dot'}};
  const snap2 = api.normalizeSnapshot({revision: 2, groups: [mkGroup('workflow:run-1', a1v2), mkGroup('workflow:run-2', a2)], soloAgents: [], agents: [a1v2, a2]});
  const got2 = snap2.groups[0].members[0];
  assert.equal(api.activityText(got2), '改 src/b.ts');
  assert.equal(got2.status, 'waiting_approval');
  assert.equal(got2.effort, 'max');
  assert.equal(api.filesSummary(got2.files), 'src/a.ts、src/b.ts 等 3 个文件');
  assert.equal(api.initiatorText(got2), '由 Dot 主会话 发起');
  assert.equal(api.agentMetaLine(got2), 'codex · gpt-5 · 思考强度 max · alpha');
  // 并行第二组同帧不受影响：文件/动作不串组
  const other = snap2.groups[1].members[0];
  assert.deepEqual(plain(other.files), ['other/be.ts']);
  assert.equal(api.activityText(other), '');
  assert.equal(api.initiatorText(other), '');
  // 0 组：独立 Agent 新字段照常归一可见
  const soloSnap = api.normalizeSnapshot({revision: 3, groups: [], soloAgents: [a1v2], agents: [a1v2]});
  assert.equal(soloSnap.groups.length, 0);
  assert.equal(api.activityText(soloSnap.soloAgents[0]), '改 src/b.ts');
});

test('原生右侧页签注册：页签类型/键控插槽/openTab 中继与挂载会话读取', () => {
  const listeners = {};
  const {exports, sandbox} = loadPlugin({sandbox: {
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name) => { delete listeners[name]; },
  }});
  const api = exports.__cmcHuddle;
  const tabDefs = [];
  const opened = [];
  const seen = [];
  const ctx = {
    slots: {
      inject: (name, factory) => { const reg = factory(); seen.push({name, options: reg.options, component: reg.component}); },
      register: (options, component) => ({options, component}),
    },
    sidebarRightTabs: {register: (def) => { tabDefs.push(def); return () => {}; }},
    sidebarRight: {
      openTab: (kind) => { opened.push(kind); },
      mounted: {getSnapshot: () => 'sess-alpha-1'},
    },
  };
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.equal(tabDefs.length, 1, '页签类型只注册一次');
  assert.equal(tabDefs[0].id, '@cmc/huddle/right');
  assert.equal(tabDefs[0].kind, 'cmcHuddle');
  assert.equal(tabDefs[0].priority, 'extension');
  assert.equal(tabDefs[0].title('sidebar://cmcHuddle'), '协作台');
  assert.equal(api.HUDDLE_TAB_ID, '@cmc/huddle/right');
  assert.equal(api.HUDDLE_TAB_KIND, 'cmcHuddle');
  assert.equal(api.currentMountedSessionId(), 'sess-alpha-1', '正文经 mounted getter 读当前会话');
  // cmc-huddle:open-right 事件 → ctx.sidebarRight.openTab 原生打开（不用浮层兜底）
  assert.equal(typeof listeners['cmc-huddle:open-right'], 'function');
  listeners['cmc-huddle:open-right']({});
  assert.deepEqual(opened, ['cmcHuddle']);
  // 冷开：正文尚未渲染时 Dot 派发带 groupId 的 open，中继先把目标缓存进模块状态。
  assert.equal(typeof listeners['cmc-huddle:open'], 'function', '注册阶段已监听 open（未挂载也能接住）');
  listeners['cmc-huddle:open']({detail: {groupId: 'workflow:cold-1', runId: 'cold-1', workflowId: 'wf-cold'}});
  assert.deepEqual(plain(api.getRightDirectedTarget()), {groupId: 'workflow:cold-1', runId: 'cold-1', workflowId: 'wf-cold'}, 'groupId 冷开目标已缓存，页签挂载首帧读取');
  assert.equal(api.openHuddleRightTab(ctx), true);
  assert.deepEqual(opened, ['cmcHuddle', 'cmcHuddle']);
  // 无挂载会话时宿主 openTab 抛错：只失败返回 false，不上浮
  assert.equal(api.openHuddleRightTab({sidebarRight: {openTab: () => { throw new Error('no session surface is mounted'); }}}), false);
  assert.equal(api.openHuddleRightTab({}), false);
  // openHuddleRightPanel 只派发既有窗口事件（弹窗顶栏入口同路）
  const dispatched = [];
  sandbox.dispatchEvent = (e) => { dispatched.push(e.type); return true; };
  api.openHuddleRightPanel();
  assert.deepEqual(dispatched, ['cmc-huddle:open-right']);
  // 正文/标题插槽组件可渲染：标题静态，dot 正文头含协作台与真入口按钮
  const bodyEntry = seen.find((s) => s.name === 'sidebar.right.pane.tab');
  const titleEntry = seen.find((s) => s.name === 'sidebar.right.pane.tab.title');
  assert.ok(JSON.stringify(titleEntry.component({})).includes('协作台'));
  const bodyTree = JSON.stringify(bodyEntry.component({}));
  assert.ok(bodyTree.includes('cmc-huddle-right'), '正文是原生右侧页签外壳');
  assert.ok(!bodyTree.includes('data-cmc-huddle-fullscreen'));
  assert.ok(bodyTree.includes('@container cmc-huddle-right (min-width: 720px)'), '窄/宽布局走容器查询');
  // 页签内控制台（真实 React 下由外壳渲染）：标题栏与视图齐备，无「完整协作台」。
  const consoleTree = JSON.stringify(api.HuddleConsole({}));
  assert.ok(consoleTree.includes('协作台'));
  assert.ok(consoleTree.includes('刷新协作台'), '刷新按钮带可达名称');
  assert.ok(!consoleTree.includes('全屏协作台'));
  assert.ok(!consoleTree.includes('完整协作台'));
  assert.ok(consoleTree.includes('代理') && consoleTree.includes('通信') && consoleTree.includes('待审批'), '视图标签齐备');
  assert.ok(consoleTree.includes('cmc-huddle-view-panel-agents') && consoleTree.includes('cmc-huddle-view-panel-comm') && consoleTree.includes('cmc-huddle-view-panel-pending'), '视图面板齐备');
});

test('右侧作用域：组优先/工作流组/同项目/无挂载四态，成员排序与等待/时间行只用真字段', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(FIXTURE);
  const inGroup = api.resolveRightScope(snap, 'sess-alpha-1');
  assert.equal(inGroup.scope, 'group');
  assert.equal(inGroup.group.groupId, 'huddle:room-1');
  assert.equal(inGroup.currentAgent.agentId, 'sess-alpha-1');
  assert.deepEqual(plain(inGroup.members.map((m) => m.agentId)), ['sess-alpha-1', 'sess-beta-1']);
  const inWorkflow = api.resolveRightScope(snap, 'sess-w2');
  assert.equal(inWorkflow.scope, 'group');
  assert.equal(inWorkflow.group.groupId, 'workflow:run-2');
  const solo = api.resolveRightScope(snap, 'sess-solo-1');
  assert.equal(solo.scope, 'project');
  assert.equal(solo.group, null);
  assert.deepEqual(plain(solo.members.map((m) => m.agentId)), ['sess-solo-1']);
  const unknown = api.resolveRightScope(snap, 'no-such-session');
  assert.equal(unknown.scope, 'none');
  assert.deepEqual(plain(unknown.members), []);
  assert.equal(api.resolveRightScope(snap, '').scope, 'none', '无挂载会话不偷别的组');
  // 定向目标钉组：挂载会话是成员才保留本会话标记，不在组里不冒充；目标组缺失即空作用域。
  const directedOther = api.resolveRightScope(snap, 'sess-w2', 'huddle:room-1');
  assert.equal(directedOther.scope, 'group');
  assert.equal(directedOther.directed, true);
  assert.equal(directedOther.group.groupId, 'huddle:room-1');
  assert.equal(directedOther.currentAgent, null, '挂载会话不在定向组内不得冒充本会话');
  const directedOwn = api.resolveRightScope(snap, 'sess-alpha-1', 'huddle:room-1');
  assert.equal(directedOwn.currentAgent.agentId, 'sess-alpha-1');
  const directedMissingScope = api.resolveRightScope(snap, 'sess-alpha-1', 'workflow:nope');
  assert.equal(directedMissingScope.scope, 'none');
  assert.equal(directedMissingScope.directed, true);
  assert.deepEqual(plain(directedMissingScope.members), []);
  // agentId 直接命中（mounted 返回 agentId 形态）同样进组
  assert.equal(api.resolveRightScope(snap, 'workflow:run-1:n2').group.groupId, 'workflow:run-1');
  // 排序：等待 > 执行 > 待命，同级最近更新在前
  const idle = api.normalizeAgent(rawAgent({agentId: 'a-idle', sessionId: 'a-idle', status: 'idle', updatedAt: '2026-01-01T03:00:00Z'}));
  const waiting = api.normalizeAgent(rawAgent({agentId: 'a-wait', sessionId: 'a-wait', status: 'waiting_approval', updatedAt: '2026-01-01T01:00:00Z'}));
  const runningOld = api.normalizeAgent(rawAgent({agentId: 'a-run-old', sessionId: 'a-run-old', status: 'running', updatedAt: '2026-01-01T01:00:00Z'}));
  const runningNew = api.normalizeAgent(rawAgent({agentId: 'a-run-new', sessionId: 'a-run-new', status: 'running', updatedAt: '2026-01-01T02:00:00Z'}));
  assert.deepEqual(plain(api.sortRightAgents([idle, runningOld, waiting, runningNew]).map((a) => a.agentId)),
    ['a-wait', 'a-run-new', 'a-run-old', 'a-idle']);
  // 等待原因：待审批摘要 > 热动作标签 > 空（不猜）
  const waitAgent = api.normalizeAgent(rawAgent({
    status: 'waiting_approval', waitingSince: '2026-01-01T01:05:00Z',
    activity: {kind: 'approval', label: '等待审批', status: 'waiting_approval', updatedAt: '2026-01-01T01:05:00Z'},
  }));
  assert.equal(api.waitingText(waitAgent, {summary: '允许改配置？'}), '允许改配置？');
  assert.equal(api.waitingText(waitAgent, null), '等待审批');
  assert.equal(api.waitingText(api.normalizeAgent(rawAgent({status: 'running', activity: {kind: 'tool', label: '读文件', status: 'running', updatedAt: 't'}})), null), '');
  // 时间行只拼真实时间戳：有开始/等待/更新才出现对应段
  const timed = api.agentTimeText(waitAgent);
  assert.ok(timed.includes('等待自 '), timed);
  assert.ok(timed.includes('更新 '), timed);
  assert.ok(!timed.includes('开始 '), '无 startedAt 不得长出开始段');
  const bareTimed = api.agentTimeText(api.normalizeAgent(rawAgent()));
  assert.ok(bareTimed.startsWith('更新 '), bareTimed);
});

test('会话用量归一：只保留真实数字字段，格式化与用量行不伪造缺失项', async () => {
  const calls = [];
  const {exports} = loadPlugin({dshChat: {api: async (method, path) => {
    calls.push(method + ' ' + path);
    return {tokens: {total: 42, input: 'bad', cached: 7}};
  }}});
  const api = exports.__cmcHuddle;
  assert.deepEqual(plain(api.normalizeSessionUsage({tokens: {total: 123456, input: 1000, output: 2500, reasoning: 300, context: 8000, contextWindow: 128000, cached: 5, cacheWrite: 9}})),
    {total: 123456, input: 1000, output: 2500, reasoning: 300, context: 8000, contextWindow: 128000});
  assert.equal(api.normalizeSessionUsage({}), null);
  assert.equal(api.normalizeSessionUsage({tokens: {total: '9'}}), null, '非数字不建键');
  assert.equal(api.normalizeSessionUsage(null), null);
  assert.deepEqual(plain(api.normalizeSessionUsage({tokens: {total: 0}})), {total: 0}, '真 0 保留但不冒充缺失');
  assert.equal(api.formatTokenCount(999), '999');
  assert.equal(api.formatTokenCount(1000), '1k');
  assert.equal(api.formatTokenCount(1500), '1.5k');
  assert.equal(api.formatTokenCount(123456), '123k');
  assert.equal(api.formatTokenCount(-1), '');
  assert.equal(api.usageLine({total: 123456, input: 1000, output: 2500, context: 8000, contextWindow: 128000}), '总量 123k · 输入 1k · 输出 2.5k · 上下文 8k/128k');
  assert.equal(api.usageLine({output: 10}), '输出 10');
  assert.equal(api.usageLine(null), '');
  assert.deepEqual(plain(await api.fetchSessionUsage('sess-x')), {total: 42});
  assert.deepEqual(calls, ['GET /api/usage?threadId=sess-x&tokensOnly=1']);
  assert.equal(await api.fetchSessionUsage('bad/id'), null, '坏会话编号不发请求');
  assert.equal(calls.length, 1);
});

test('右侧未读：本机已读游标只数发给当前会话/广播的他人消息，关闭推进、坏存储容错', () => {
  const store = new Map();
  const {exports} = loadPlugin({localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  }});
  const api = exports.__cmcHuddle;
  const ev = (id, fromAgentId, toAgentId, createdAt) => ({id, groupId: 'g', kind: 'peer_message', fromAgentId, toAgentId, text: 'x', generation: 1, createdAt});
  const events = [
    ev('e0', 'other', 'me', '2026-01-01T00:00:00Z'),
    ev('e1', 'other', 'me', '2026-01-01T01:00:00Z'),
    ev('e2', 'me', 'other', '2026-01-01T02:00:00Z'),
    ev('e3', 'other', 'someone-else', '2026-01-01T03:00:00Z'),
    ev('e4', 'other', '', '2026-01-01T04:00:00Z'),
  ];
  assert.equal(api.countUnreadRightEvents(events, null, 'me'), 0, '无基线不把历史全算未读');
  assert.equal(api.countUnreadRightEvents(events, {id: 'e1', createdAt: '2026-01-01T01:00:00Z'}, 'me'), 1, '仅游标后的广播计入，自己发的与发给别人的不计');
  assert.equal(api.countUnreadRightEvents(events, {id: 'e0', createdAt: '2026-01-01T00:00:00Z'}, 'me'), 2);
  assert.equal(api.countUnreadRightEvents(events, {id: 'e9', createdAt: '2026-01-01T09:00:00Z'}, ''), 0, '无当前 Agent 不计数');
  assert.deepEqual(plain(api.latestEventCursor(events)), {id: 'e4', createdAt: '2026-01-01T04:00:00Z'});
  assert.equal(api.latestEventCursor([]), null);
  assert.equal(api.readRightSeenCursor('g'), null);
  api.writeRightSeenCursor('g', {id: 'e4', createdAt: '2026-01-01T04:00:00Z'});
  assert.deepEqual(plain(api.readRightSeenCursor('g')), {id: 'e4', createdAt: '2026-01-01T04:00:00Z'});
  store.set('cmc-huddle-right-seen:bad', 'not-json{');
  assert.equal(api.readRightSeenCursor('bad'), null, '坏存储容错为无基线');
  api.writeRightSeenCursor('', {id: 'e4', createdAt: '2026-01-01T04:00:00Z'});
  assert.equal(store.has('cmc-huddle-right-seen:'), false, '空组不落键');
});

// ---- Batch H（Huddle 2.0 第一阶段）：batch 组、终态保留、租约/工件、介入动作、四视图 ----

const BATCH_FIXTURE = {
  revision: 11,
  groups: [
    {
      groupId: 'batch:b-1', kind: 'batch', title: '批量审查', status: 'running',
      memberAgentIds: ['batch:b-1:t1', 'batch:b-1:t2'],
      members: [
        {
          agentId: 'batch:b-1:t1', taskId: 'task-1', harness: 'pi', workspace: 'F:/alpha', projectName: 'alpha',
          model: 'pi::ecnu-max', effort: 'high', role: '实现者', currentTask: '改接口', status: 'running',
          groupId: 'batch:b-1', startedAt: '2026-01-01T00:00:00Z', waitingSince: null, updatedAt: '2026-01-01T01:00:00Z',
          writeLeases: [{leaseId: 'lease-1', scopeKey: 'scope-alpha', holderTaskId: 'task-1', holderLabel: '批量审查 · t1', path: 'src/a.ts', kind: 'file', acquiredAt: '2026-01-01T01:00:00Z', expiresAt: '2026-01-01T02:00:00Z'}],
        },
        {
          agentId: 'batch:b-1:t2', taskId: 'task-2', harness: 'codex', workspace: 'F:/alpha', projectName: 'alpha',
          model: 'codex::gpt-5', role: '', currentTask: '', status: 'waiting_lease',
          groupId: 'batch:b-1', startedAt: '2026-01-01T00:00:00Z', waitingSince: '2026-01-01T01:01:00Z', updatedAt: '2026-01-01T01:01:00Z',
          waitingReason: 'waiting_lease', dependsOn: ['task-1', 'batch:b-1:t1', 'task-1'], dependencyMode: 'all',
          leaseConflict: {leaseId: 'lease-1', holderTaskId: 'task-1', holderLabel: '批量审查 · t1', path: 'src/a.ts', kind: 'file', expiresAt: '2026-01-01T02:00:00Z'},
        },
        {
          agentId: 'batch:b-1:t3', taskId: 'task-3', harness: 'zcode', workspace: 'F:/alpha', projectName: 'alpha',
          model: 'zcode::glm', role: '', currentTask: '', status: 'idle',
          groupId: 'batch:b-1', startedAt: '2026-01-01T00:00:00Z', waitingSince: null, updatedAt: '2026-01-01T01:02:00Z',
          terminalState: 'completed', resultSummary: '已完成接口改造', changedFiles: ['src/a.ts', 'src/b.ts'],
          endedAt: '2026-01-01T01:02:00Z', durationMs: 125000,
        },
        {
          agentId: 'batch:b-1:t4', taskId: 'task-4', harness: 'pi', workspace: 'F:/alpha', projectName: 'alpha',
          model: 'pi::ecnu-max', role: '', currentTask: '', status: 'error',
          groupId: 'batch:b-1', startedAt: '2026-01-01T00:00:00Z', waitingSince: null, updatedAt: '2026-01-01T01:03:00Z',
          terminalState: 'failed', resultSummary: '测试失败：登录用例', changedFiles: [],
          endedAt: '2026-01-01T01:03:00Z', durationMs: 65000,
        },
      ],
      grantIds: [],
      steps: {done: 1, total: 4, running: 1, waiting: 1, queued: 0, failed: 1},
      writeLeases: [{leaseId: 'lease-1', scopeKey: 'scope-alpha', holderTaskId: 'task-1', holderLabel: '批量审查 · t1', path: 'src/a.ts', kind: 'file', acquiredAt: '2026-01-01T01:00:00Z', expiresAt: '2026-01-01T02:00:00Z'}],
      artifacts: [
        {scopeKey: 'scope-alpha', artifactId: 'api-contract', revision: 3, producerTaskId: 'task-1', summary: '接口契约 v3', files: ['src/api.ts'], contracts: ['POST /login'], breaking: true, updatedAt: '2026-01-01T01:00:00Z'},
        {scopeKey: 'scope-alpha', revision: 1, producerTaskId: 'task-1', summary: '无 artifactId 应丢弃', files: [], contracts: [], breaking: false, updatedAt: ''},
      ],
      updatedAt: '2026-01-01T01:03:00Z',
    },
    {
      groupId: 'workflow:run-9', kind: 'workflow', title: '夜间审查', status: 'running',
      memberAgentIds: ['wf-queue-1', 'wf-queue-2'],
      members: [
        {agentId: 'wf-queue-2', taskId: 'task-q2', harness: 'pi', workspace: 'F:/beta', projectName: 'beta', model: 'pi::ecnu-max', role: '', currentTask: '', status: 'idle', groupId: 'workflow:run-9', startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z', waitingReason: 'queued', queuePosition: 1, dependsOn: ['task-q1'], dependencyMode: 'any'},
        {agentId: 'wf-queue-1', taskId: 'task-q1', harness: 'codex', workspace: 'F:/beta', projectName: 'beta', model: 'codex::gpt-5', role: '', currentTask: '', status: 'idle', groupId: 'workflow:run-9', startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z', waitingReason: 'queued', queuePosition: 0},
      ],
      grantIds: [], steps: {done: 0, total: 2, running: 0, waiting: 0, queued: 2, failed: 0}, updatedAt: '2026-01-01T01:00:00Z',
    },
  ],
  soloAgents: [
    {agentId: 'sess-solo-9', sessionId: 'sess-solo-9', harness: 'opencode', workspace: 'F:/gamma', projectName: 'gamma', model: 'opencode::x', role: '', currentTask: '写脚本', status: 'running', groupId: null, startedAt: null, waitingSince: null, updatedAt: '2026-01-01T01:00:00Z', writeLeases: [{leaseId: 'lease-solo', scopeKey: 'scope-gamma', holderTaskId: '', holderLabel: '', path: 'tools/run.sh', kind: 'file', acquiredAt: '', expiresAt: ''}]},
  ],
  pendingInteractions: [
    {requestId: 'req-batch', kind: 'question', agentId: 'batch:b-1:t2', groupId: 'batch:b-1', projectName: 'alpha', summary: '等租约时先审哪份契约？', createdAt: '2026-01-01T01:01:00Z', questions: [{id: 'q1', question: '选哪份契约？'}]},
  ],
  // counts 故意缺失：终态节点（t3 completed/idle、t4 failed/error）不得计入运行数。
};

test('Batch H 归一：batch 组、queued 步数、组租约/工件与成员新字段透传，终态不进活跃集', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(BATCH_FIXTURE);
  assert.equal(snap.groups[0].kind, 'batch');
  assert.equal(api.kindLabel('batch'), '批次');
  assert.equal(snap.groups[0].steps.queued, 0);
  assert.equal(snap.groups[1].steps.queued, 2, 'workflow 组 queued 步数透传');
  assert.equal(api.stepsQuotaText(snap.groups[1]), '0/2 步 · 0 执行中 · 0 等待中 · 2 排队中 · 0 失败');
  // 终态保留在 members 展示，但 memberAgentIds 只含活跃集（t3/t4 不在内）。
  assert.deepEqual(plain(snap.groups[0].memberAgentIds), ['batch:b-1:t1', 'batch:b-1:t2']);
  assert.deepEqual(plain(snap.groups[0].members.map((m) => m.agentId)), ['batch:b-1:t1', 'batch:b-1:t2', 'batch:b-1:t3', 'batch:b-1:t4']);
  assert.deepEqual(plain(api.activeMembers(snap.groups[0]).map((m) => m.agentId)), ['batch:b-1:t1', 'batch:b-1:t2']);
  assert.deepEqual(plain(api.terminalMembers(snap.groups[0]).map((m) => m.agentId)), ['batch:b-1:t3', 'batch:b-1:t4']);
  const t1 = snap.groups[0].members[0];
  assert.equal(t1.taskId, 'task-1');
  assert.equal(t1.writeLeases[0].path, 'src/a.ts');
  const t2 = snap.groups[0].members[1];
  assert.equal(t2.waitingReason, 'waiting_lease');
  assert.deepEqual(plain(t2.dependsOn), ['task-1', 'batch:b-1:t1'], 'dependsOn 去重保序');
  assert.equal(t2.dependencyMode, 'all');
  assert.equal(t2.leaseConflict.holderLabel, '批量审查 · t1');
  const t3 = snap.groups[0].members[2];
  assert.equal(t3.terminalState, 'completed');
  assert.equal(api.agentStatusText(t3), '已完成', 'completed 的 status=idle 不得显示成待命');
  assert.equal(t3.resultSummary, '已完成接口改造');
  assert.deepEqual(plain(api.agentChangedFiles(t3)), ['src/a.ts', 'src/b.ts']);
  assert.equal(api.formatDurationMs(t3.durationMs), '2分5秒');
  assert.equal(api.isTerminalAgent(t3), true);
  assert.equal(api.isTerminalAgent(t1), false);
  // 组级工件/租约：无 artifactId 条目丢弃，breaking 与 contracts 保留。
  assert.equal(snap.groups[0].artifacts.length, 1);
  assert.equal(api.artifactSummaryText(snap.groups[0].artifacts[0]), 'api-contract@3 · 契约 POST /login · 接口契约 v3 · 含破坏性变更');
  assert.equal(snap.groups[0].writeLeases[0].leaseId, 'lease-1');
  // 计数实算排除终态：活跃运行口径 = t1(running)；t2 waiting_lease 计入、排队 idle 不计、终态不计、solo running 计入 → 3。
  assert.equal(snap.counts.running, 3);
  assert.deepEqual(plain(snap.soloAgents.map((a) => a.agentId)), ['sess-solo-9']);
  // 展示排序：workflow 与 batch 在 Huddle 之前（同级保原序）。
  const mixed = api.normalizeSnapshot(FIXTURE).groups.concat(snap.groups);
  assert.deepEqual(plain(api.sortGroupsForDisplay(mixed).map((g) => g.groupId)), [
    'workflow:run-1', 'workflow:run-2', 'workflow:run-9', 'batch:b-1', 'huddle:room-1',
  ]);
});

test('Batch H 坏形状：未知 waitingReason/terminalState、负数排队位/耗时、无路径冲突一律不建键', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const bad = api.normalizeAgent(rawAgent({
    waitingReason: 'whatever', terminalState: 'done', queuePosition: -1, durationMs: -5,
    dependsOn: 'task-1', leaseConflict: {holderLabel: '无路径占用方'}, writeLeases: [{path: ''}, {path: 'src/ok.ts'}],
  }));
  assert.equal(bad.waitingReason, undefined);
  assert.equal(bad.terminalState, undefined);
  assert.equal(bad.queuePosition, undefined);
  assert.equal(bad.durationMs, undefined);
  assert.equal(bad.dependsOn, undefined);
  assert.equal(bad.leaseConflict, undefined);
  assert.deepEqual(plain(bad.writeLeases.map((w) => w.path)), ['src/ok.ts'], '空路径租约条目丢弃');
  const zero = api.normalizeAgent(rawAgent({queuePosition: 0, durationMs: 0, waitingReason: 'queued'}));
  assert.equal(zero.queuePosition, 0, '队首 0 是真实值，保留');
  assert.equal(zero.durationMs, 0);
  assert.equal(api.queueText(zero), '排队第 1 位');
  assert.equal(api.formatDurationMs(0), '0ms');
  assert.equal(api.formatDurationMs(1500), '1.5s');
  assert.equal(api.formatDurationMs(60000), '1分');
  assert.equal(api.formatDurationMs(undefined), '');
  assert.equal(api.waitingReasonLabel('waiting_dependency'), '等待依赖');
  assert.equal(api.terminalStateLabel('skipped'), '已跳过');
  assert.equal(api.eventKindLabel('handoff'), '交接');
  assert.equal(api.eventKindLabel('status'), '状态');
  assert.equal(api.eventKindLabel('peer_message'), '消息');
});

test('Batch H 资源聚合：租约去重、冲突与排队列表只认真实快照字段（终态除外）', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const snap = api.normalizeSnapshot(BATCH_FIXTURE);
  const leases = api.collectWriteLeases(snap);
  // lease-1 在组级与 t1 成员级重复出现 → 只留一条；solo 的 lease-solo 另算。
  assert.deepEqual(plain(leases.map((x) => x.lease.leaseId)), ['lease-1', 'lease-solo']);
  assert.equal(leases[0].holderLabel, '批量审查 · t1');
  const conflicts = api.collectLeaseConflicts(snap);
  assert.deepEqual(plain(conflicts.map((c) => c.agent.agentId)), ['batch:b-1:t2']);
  assert.equal(conflicts[0].conflict.path, 'src/a.ts');
  assert.equal(api.blockingText(snap.groups[0].members[1]), '等待租约 · 冲突：src/a.ts（批量审查 · t1 占用）');
  assert.equal(api.dependencyText(snap.groups[0].members[1]), '实现者 · batch:b-1:t2 依赖 task-1、batch:b-1:t1（全部满足）'.replace('实现者 · batch:b-1:t2', api.agentLabel(snap.groups[0].members[1])));
  assert.equal(api.dependencyText(snap.groups[1].members[0]), api.agentLabel(snap.groups[1].members[0]) + ' 依赖 task-q1（任一满足）');
  // 排队按 queuePosition 升序（0 基 → 展示 1 基），终态不进排队列表。
  assert.deepEqual(plain(api.collectQueuedAgents(snap).map((a) => a.agentId)), ['wf-queue-1', 'wf-queue-2']);
  assert.equal(api.queueText(api.collectQueuedAgents(snap)[0]), '排队第 1 位');
  assert.equal(api.waitingText(snap.groups[1].members[0], null), '排队中');
  // 空快照如实为空，不伪造租约/冲突/排队。
  const empty = api.normalizeSnapshot({revision: 0, groups: [], soloAgents: [], pendingInteractions: []});
  assert.deepEqual(plain(api.collectWriteLeases(empty)), []);
  assert.deepEqual(plain(api.collectLeaseConflicts(empty)), []);
  assert.deepEqual(plain(api.collectQueuedAgents(empty)), []);
});

test('Batch H 介入动作：请求体白名单、steer 必填文本、501 未接通与成功/失败如实分流', async () => {
  const calls = [];
  let behavior = 'ok';
  const loaded = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        if (behavior === 'unsupported') throw new Error('agent_action_not_supported');
        if (behavior === 'fail') throw new Error('connect ECONNREFUSED 127.0.0.1');
        return {ok: true, agentId: 'batch:b-1:t1', action: body?.action || 'pause', result: null};
      },
    },
  });
  const api = loaded.exports.__cmcHuddle;
  assert.deepEqual(plain(api.buildAgentActionBody('steer', ' 先停下改契约 ')), {action: 'steer', text: '先停下改契约'});
  assert.deepEqual(plain(api.buildAgentActionBody('pause')), {action: 'pause'}, '无文本不带 text 键');
  assert.deepEqual(plain(api.buildAgentActionBody('cancel', '  ')), {action: 'cancel'}, '空白文本不带键');
  assert.equal(api.buildAgentActionBody('bogus', 'x'), null, '未知动作拒绝');
  assert.equal(api.buildAgentActionBody('STEER', 'x'), null, '动作大小写敏感');
  // 可用动作按状态：终态只 retry，运行中 steer/pause/cancel，错误 retry/cancel。
  const running = api.normalizeAgent(rawAgent({agentId: 'a-run', status: 'running'}));
  assert.deepEqual(plain(api.availableAgentActions(running)), ['steer', 'pause', 'cancel']);
  const done = api.normalizeAgent(rawAgent({agentId: 'a-done', status: 'idle', terminalState: 'completed'}));
  assert.deepEqual(plain(api.availableAgentActions(done)), ['retry']);
  const errored = api.normalizeAgent(rawAgent({agentId: 'a-err', status: 'error'}));
  assert.deepEqual(plain(api.availableAgentActions(errored)), ['retry', 'cancel']);
  const waiting = api.normalizeAgent(rawAgent({agentId: 'a-wait', status: 'waiting_lease', waitingReason: 'waiting_dependency'}));
  assert.deepEqual(plain(api.availableAgentActions(waiting)), ['steer', 'resume', 'cancel']);
  // 服务端显式 availableActions 优先：空数组=无动作，子集原样保留不按本地状态补按钮。
  const serverNone = api.normalizeAgent(rawAgent({agentId: 'a-srv-none', status: 'running', availableActions: []}));
  assert.deepEqual(plain(serverNone.availableActions), [], '显式空数组保留为空数组');
  assert.deepEqual(plain(api.availableAgentActions(serverNone)), [], '运行中也不给本地推导动作');
  const serverSubset = api.normalizeAgent(rawAgent({agentId: 'a-srv-sub', status: 'running', availableActions: ['pause', 'bogus', 'pause', 'cancel']}));
  assert.deepEqual(plain(serverSubset.availableActions), ['pause', 'cancel'], '白名单过滤+去重，保留服务端顺序');
  assert.deepEqual(plain(api.availableAgentActions(serverSubset)), ['pause', 'cancel']);
  const serverMissing = api.normalizeAgent(rawAgent({agentId: 'a-srv-missing', status: 'running'}));
  assert.equal(serverMissing.availableActions, undefined, '缺字段不建键');
  assert.deepEqual(plain(api.availableAgentActions(serverMissing)), ['steer', 'pause', 'cancel'], '旧服务端缺字段按现有规则推导');
  const serverBadShape = api.normalizeAgent(rawAgent({agentId: 'a-srv-bad', status: 'running', availableActions: 'pause'}));
  assert.equal(serverBadShape.availableActions, undefined, '非数组按缺字段处理');
  assert.deepEqual(plain(api.availableAgentActions(serverBadShape)), ['steer', 'pause', 'cancel']);

  const ok = await api.performAgentAction('batch:b-1:t1', 'pause');
  assert.deepEqual(plain(ok), {ok: true, unsupported: false, message: '已执行暂停'});
  assert.deepEqual(plain(calls.map((c) => c.method + ' ' + c.path)), ['POST /api/console-management/huddle/agents/batch%3Ab-1%3At1/action']);
  assert.deepEqual(plain(calls[0].body), {action: 'pause'});

  calls.length = 0;
  const steerNoText = await api.performAgentAction('batch:b-1:t1', 'steer', '   ');
  assert.equal(steerNoText.ok, false);
  assert.match(steerNoText.message, /steer.*需要|需要先填写/);
  assert.equal(calls.length, 0, 'steer 无说明不发请求');

  behavior = 'unsupported';
  const unsupported = await api.performAgentAction('batch:b-1:t1', 'cancel');
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.unsupported, true, '501 未接通明确标注，不假装已执行');
  assert.match(unsupported.message, /501|未接通/);

  behavior = 'fail';
  const failed = await api.performAgentAction('batch:b-1:t1', 'cancel');
  assert.equal(failed.ok, false);
  assert.equal(failed.unsupported, false);
  assert.match(failed.message, /网关离线/);
  behavior = 'ok';
});

test('Batch H 浏览器通道 501：error 码与服务端 message 一并透出，介入结果仍判未接通', async () => {
  const loaded = loadPlugin({
    fetch: async () => ({
      ok: false, status: 501,
      json: async () => ({error: 'agent_action_not_supported', message: 'Agent 介入动作尚未配置底层适配器', agentId: 'x', action: 'pause'}),
    }),
  });
  const api = loaded.exports.__cmcHuddle;
  await assert.rejects(
    () => api.huddleApi('POST', 'agents/x/action', {action: 'pause'}),
    (e) => /agent_action_not_supported/.test(e.message) && /尚未配置/.test(e.message) && /501|尚未配置/.test(e.message),
  );
  const outcome = await api.performAgentAction('x', 'pause');
  assert.equal(outcome.unsupported, true);
  assert.match(outcome.message, /501/);
});

test('Batch H 桌面白名单放行 agent action 精确路由，拒绝多余形状且校验动作枚举', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const m = mainSource.match(new RegExp('const HUDDLE_AGENT_ACTION_ROUTE = (/[^;]+/);'));
  assert.ok(m, '应定义 HUDDLE_AGENT_ACTION_ROUTE');
  // eslint-disable-next-line no-eval
  const route = eval(m[1]);
  assert.ok(route.test('/api/console-management/huddle/agents/batch:b-1:t1/action'));
  assert.ok(route.test('/api/console-management/huddle/agents/batch%3Ab-1%3At1/action'), '编码后的 agent id 放行');
  assert.ok(route.test('/api/console-management/huddle/agents/sess-1/action'));
  for (const bad of [
    '/api/console-management/huddle/agents/batch:b-1:t1/action/evil',
    '/api/console-management/huddle/agents/batch:b-1:t1/role',
    '/api/console-management/huddle/agents//action',
    '/api/console-management/huddle/groups/batch:b-1/action',
    '/api/console-management/huddle/agents/batch:b-1:t1/actions',
  ]) {
    assert.ok(!route.test(bad), bad);
  }
  for (const needle of [
    "method === 'POST' && HUDDLE_AGENT_ACTION_ROUTE.test(target)",
    "['steer', 'pause', 'resume', 'retry', 'cancel'].includes(body.action)",
    'body.text.length <= 8000',
    '协作台介入请求格式无效',
  ]) {
    assert.ok(mainSource.includes(needle), needle);
  }
});

test('Batch H 四视图与介入控件：Agent/工作流/通信/资源齐备，终态卡只给重试', () => {
  // esbuild 产物把非 ASCII 转义为 \\uXXXX，中文文案断言查 TSX 原文、结构断言查产物视图键。
  const bundle = fs.readFileSync(installedClient, 'utf8');
  const source = huddleSources();
  for (const needle of ['agents', 'workflow', 'comm', 'resources', 'split', 'remote', 'pending']) {
    assert.ok(bundle.includes(`"${needle}"`), '产物含视图键 ' + needle);
  }
  for (const needle of [
    '代理', '工作流视图', '通信 · ', '资源视图',
    '依赖拓扑', '阻塞原因', '共享工件', '活跃写入租约', '租约冲突', '排队成员',
    '任务类型', '并发设置',
    '已结束成员', '等待依赖', '排队第', 'key={agent.agentId}',
  ]) {
    assert.ok(source.includes(needle), needle);
  }
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const running = api.normalizeAgent(rawAgent({agentId: 'a-run', status: 'running', name: '运行成员'}));
  const runningTree = JSON.stringify(api.AgentActionControls({agent: running, disabled: false, busyAction: '', onAction: () => {}}));
  assert.ok(runningTree.includes('引导') && runningTree.includes('暂停') && runningTree.includes('取消'), '运行中成员可引导/暂停/取消');
  assert.ok(runningTree.includes('运行成员'), '控件带成员可达名称');
  assert.ok(!runningTree.includes('重试'), '运行中不给重试');
  const done = api.normalizeAgent(rawAgent({agentId: 'a-done', status: 'idle', terminalState: 'completed'}));
  const doneTree = JSON.stringify(api.AgentActionControls({agent: done, disabled: false, busyAction: '', onAction: () => {}}));
  assert.ok(doneTree.includes('重试'), '终态成员可重试');
  assert.ok(!doneTree.includes('暂停') && !doneTree.includes('引导'), '终态成员不再给运行中动作');
  // 服务端显式动作：空数组不渲染任何按钮，子集只渲染服务端给的动作（不按本地状态补）。
  const serverNone = api.normalizeAgent(rawAgent({agentId: 'a-srv-none', status: 'running', availableActions: []}));
  const noneTree = JSON.stringify(api.AgentActionControls({agent: serverNone, disabled: false, busyAction: '', onAction: () => {}}));
  assert.ok(!noneTree.includes('暂停') && !noneTree.includes('引导') && !noneTree.includes('取消') && !noneTree.includes('重试'), '服务端空动作不渲染按钮');
  const serverSubset = api.normalizeAgent(rawAgent({agentId: 'a-srv-sub', status: 'running', availableActions: ['pause', 'cancel']}));
  const subsetTree = JSON.stringify(api.AgentActionControls({agent: serverSubset, disabled: false, busyAction: '', onAction: () => {}}));
  assert.ok(subsetTree.includes('暂停') && subsetTree.includes('取消'), '服务端子集动作照单渲染');
  assert.ok(!subsetTree.includes('引导') && !subsetTree.includes('重试'), '不补本地推导动作');
  // 主弹窗入口仍在（四视图重构不丢页脚/折叠/右侧入口基础行为）。
  const panelTree = JSON.stringify(api.HuddlePanel({}));
  assert.ok(panelTree.includes('协作台'));
});

test('并发设置：归一三维与计数、纯正整数校验、只传三字段保存与折叠表单渲染', async () => {
  const calls = [];
  const loaded = loadPlugin({
    dshChat: {
      api: async (method, path, body) => {
        calls.push({method, path, body});
        return {concurrency: {policy: {globalMax: 12, perParentMax: 4, defaultPerHarness: 3, perHarness: {pi: 5}}, activeCount: 3, queuedCount: 2, active: {total: 9}, queued: {total: 8}}};
      },
    },
  });
  const api = loaded.exports.__cmcHuddle;
  const view = api.normalizeConcurrency({concurrency: {policy: {globalMax: 12, perParentMax: 4, defaultPerHarness: 3}, activeCount: 3, queuedCount: 2, active: {total: 9}, queued: {total: 8}}});
  assert.deepEqual(plain(view), {policy: {globalMax: 12, perParentMax: 4, defaultPerHarness: 3}, activeCount: 3, queuedCount: 2}, '计数优先 activeCount/queuedCount');
  const fallbackCounts = api.normalizeConcurrency({concurrency: {policy: {}, active: {total: 7}, queued: {total: 1}}});
  assert.deepEqual(plain(fallbackCounts), {policy: {globalMax: 10, perParentMax: 5, defaultPerHarness: 5}, activeCount: 7, queuedCount: 1}, '上限缺失回落约定默认 10/5/5，计数回落 total');
  assert.deepEqual(plain(api.normalizeConcurrency({concurrency: {policy: {globalMax: 0, perParentMax: -1, defaultPerHarness: 1.5}}}).policy), {globalMax: 10, perParentMax: 5, defaultPerHarness: 5}, '非正整数上限不透传');
  assert.equal(api.normalizeConcurrency(null), null);
  assert.equal(api.normalizeConcurrency({}), null);
  assert.deepEqual(plain(api.parseConcurrencyForm({globalMax: '10', perParentMax: ' 5 ', defaultPerHarness: '5'})), {ok: true, body: {globalMax: 10, perParentMax: 5, defaultPerHarness: 5}}, '合法三维归一为精确三字段体');
  for (const [values, field] of [
    [{globalMax: '0', perParentMax: '5', defaultPerHarness: '5'}, 'globalMax'],
    [{globalMax: '10', perParentMax: '-1', defaultPerHarness: '5'}, 'perParentMax'],
    [{globalMax: '10', perParentMax: '5', defaultPerHarness: '1.5'}, 'defaultPerHarness'],
    [{globalMax: '', perParentMax: '5', defaultPerHarness: '5'}, 'globalMax'],
    [{globalMax: '100001', perParentMax: '5', defaultPerHarness: '5'}, 'globalMax'],
    [{globalMax: '十', perParentMax: '5', defaultPerHarness: '5'}, 'globalMax'],
  ]) {
    const parsed = api.parseConcurrencyForm(values);
    assert.equal(parsed.ok, false, JSON.stringify(values));
    assert.equal(parsed.field, field, JSON.stringify(values));
    assert.match(parsed.message, /正整数/);
  }
  const fetched = await api.fetchConcurrencyPolicy();
  assert.equal(fetched.activeCount, 3);
  const saved = await api.saveConcurrencyPolicy({globalMax: 20, perParentMax: 6, defaultPerHarness: 4});
  assert.equal(saved.policy.globalMax, 12, '保存后以 POST 回包为显示值');
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), [
    'GET /api/cross-harness/concurrency',
    'POST /api/cross-harness/concurrency-policy',
  ]);
  assert.deepEqual(plain(calls[1].body), {globalMax: 20, perParentMax: 6, defaultPerHarness: 4}, '保存只传三维上限');
  const tree = JSON.stringify(api.ConcurrencySettings({}));
  for (const needle of ['并发设置', '全局上限', '单父会话上限', '单 Harness 默认上限', '保存']) {
    assert.ok(tree.includes(needle), needle);
  }
  assert.ok(tree.includes('"details"'), '折叠区为原生 details');
});

test('main.js 并发桥接：GET 精确放行 concurrency，POST 只放三维正整数策略', () => {
  const mainSource = fs.readFileSync(path.join(here, '..', 'ipc', 'chat.js'), 'utf8');
  const listMatch = mainSource.match(/const CHAT_API_ALLOWLIST = \[([\s\S]*?)\];/);
  assert.ok(listMatch, '应找到只读白名单');
  const allowlist = new Function('return [' + listMatch[1] + ']')();
  const allowed = (path) => allowlist.some((pattern) => pattern.test(path));
  assert.ok(allowed('/api/cross-harness/concurrency'), '并发读精确放行');
  for (const bad of [
    '/api/cross-harness/concurrency-policy',
    '/api/cross-harness/concurrency?x=1',
    '/api/cross-harness/concurrency/evil',
    '/api/cross-harness/concurrencys',
  ]) {
    assert.ok(!allowed(bad), bad + ' 不在只读白名单');
  }
  const m = mainSource.match(new RegExp('const CROSS_HARNESS_CONCURRENCY_POLICY_ROUTE = (/[^;]+/);'));
  assert.ok(m, '应定义 CROSS_HARNESS_CONCURRENCY_POLICY_ROUTE');
  // eslint-disable-next-line no-eval
  const route = eval(m[1]);
  assert.ok(route.test('/api/cross-harness/concurrency-policy'));
  assert.ok(!route.test('/api/cross-harness/concurrency-policy/evil'));
  assert.ok(!route.test('/api/cross-harness/concurrency'));
  for (const needle of [
    "method === 'POST' && CROSS_HARNESS_CONCURRENCY_POLICY_ROUTE.test(target)",
    "['globalMax', 'perParentMax', 'defaultPerHarness'].includes(key)",
    'value >= 1 && value <= 100000',
    '并发设置请求格式无效',
  ]) {
    assert.ok(mainSource.includes(needle), needle);
  }
});

// ---- 派发模板过滤、真实命名与诚实状态（图二问题：卡片拿模板/审批当名字与在做什么）----

const DISPATCH_TEMPLATE = [
  '项目目录：F:/Code/Codex-mobile-control/codex',
  '',
  '本轮权限（父会话实际授予）：',
  '- 审批：完全授权：常规读写与命令无需再次确认',
  '- 写入：按本任务授权执行',
  '',
  '按分工执行，保留其他人的改动。再委派、部署、重启或发布须有父任务明确授权。',
  '按约定格式回报结果、文件位置、实际验证与阻塞。',
  '',
  '本轮任务：',
  '彻底重写界面。统一 DSH 原生右侧栏，所有入口进同一页签。',
].join('\n');

test('派发模板过滤：项目目录/权限行整行剔除，从「本轮任务」后提取真实标题', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  assert.ok(api.extractTaskTitle(DISPATCH_TEMPLATE).startsWith('彻底重写界面'), api.extractTaskTitle(DISPATCH_TEMPLATE));
  assert.equal(api.cleanTaskText('项目目录：F:/x\n本轮权限（父会话实际授予）：\n- 审批：完全授权'), '', '只有模板时不凑标题');
  assert.equal(api.extractTaskTitle(''), '');
  assert.equal(api.extractTaskTitle(null), '');
  const agent = api.normalizeAgent(rawAgent({
    currentTask: DISPATCH_TEMPLATE,
    activity: {kind: 'tool', label: DISPATCH_TEMPLATE, status: 'running', updatedAt: 't'},
  }));
  assert.ok(api.agentTaskTitle(agent).startsWith('彻底重写界面'), api.agentTaskTitle(agent));
  assert.equal(api.agentDoingText(agent), api.agentTaskTitle(agent), '活动标签是模板时回落真实任务，不把模板当实时工作');
  assert.ok(!api.agentDoingText(agent).includes('项目目录'));
  assert.ok(!api.agentDoingText(agent).includes('本轮权限'));
  assert.equal(api.agentTaskTitle(api.normalizeAgent(rawAgent({currentTask: '改 src/a.ts'}))), '改 src/a.ts');
});

test('子代理命名：网关真实短名/label 优先，审批/路径/UUID 一律不充名', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const named = api.normalizeAgent(rawAgent({name: '接口联调子代理', currentTask: '改接口'}));
  assert.equal(api.agentDisplayName(named), '接口联调子代理');
  assert.ok(api.agentLabel(named).startsWith('接口联调子代理 · '));
  const labelled = api.normalizeAgent(rawAgent({name: '', label: '发版检查', currentTask: ''}));
  assert.equal(labelled.name, '发版检查');
  assert.equal(api.agentDisplayName(labelled), '发版检查');
  const approvalNamed = api.normalizeAgent(rawAgent({name: '审批', currentTask: '修登录页'}));
  assert.equal(approvalNamed.name, undefined);
  assert.equal(api.agentDisplayName(approvalNamed), '修登录页');
  assert.ok(!api.agentLabel(approvalNamed).startsWith('审批'));
  const templateNamed = api.normalizeAgent(rawAgent({name: DISPATCH_TEMPLATE, currentTask: ''}));
  assert.equal(api.agentDisplayName(templateNamed), '彻底重写界面');
  const pathNamed = api.normalizeAgent(rawAgent({name: 'F:/alpha/src/a.ts', currentTask: '', role: ''}));
  assert.equal(pathNamed.name, undefined);
  assert.equal(api.agentDisplayName(pathNamed), '');
  assert.ok(api.agentLabel(pathNamed).startsWith('codex 会话'), api.agentLabel(pathNamed));
  const uuidNamed = api.normalizeAgent(rawAgent({name: '123e4567-e89b-1234-a456-426614174000', currentTask: '', role: '审查者'}));
  assert.equal(uuidNamed.name, undefined);
  assert.equal(api.agentDisplayName(uuidNamed), '审查者');
  assert.equal(api.isBadAgentName('待审批'), true);
  assert.equal(api.isBadAgentName('本轮权限（父会话实际授予）'), true);
  assert.equal(api.isBadAgentName('夜间审查'), false);
  const withParent = api.normalizeAgent(rawAgent({initiator: {kind: 'session', label: '主会话标题', sessionId: 'sess-parent'}}));
  assert.equal(api.parentSessionIdOf(withParent), 'sess-parent');
  const wfParent = api.normalizeAgent(rawAgent({initiator: {kind: 'workflow', label: '夜间审查'}}));
  assert.equal(api.parentSessionIdOf(wfParent), '');
});

test('无信息显示诚实状态，状态筛选按运行/等待/结束分层', () => {
  const {exports} = loadPlugin();
  const api = exports.__cmcHuddle;
  const bare = api.normalizeAgent(rawAgent({currentTask: '', role: '', activity: undefined}));
  assert.equal(api.agentDoingText(bare), '');
  assert.equal(api.agentTaskInfoText(bare), '执行中 · 暂无任务信息');
  const running = api.normalizeAgent(rawAgent({agentId: 'a-run', status: 'running'}));
  const waiting = api.normalizeAgent(rawAgent({agentId: 'a-wait', status: 'waiting_approval'}));
  const queued = api.normalizeAgent(rawAgent({agentId: 'a-q', status: 'idle', waitingReason: 'queued'}));
  const ended = api.normalizeAgent(rawAgent({agentId: 'a-end', status: 'idle', terminalState: 'completed'}));
  const idle = api.normalizeAgent(rawAgent({agentId: 'a-idle', status: 'idle'}));
  const all = [running, waiting, queued, ended, idle];
  assert.deepEqual(plain(api.filterAgentsByStatus(all, 'all').map((a) => a.agentId)), ['a-run', 'a-wait', 'a-q', 'a-end', 'a-idle']);
  assert.deepEqual(plain(api.filterAgentsByStatus(all, 'running').map((a) => a.agentId)), ['a-run']);
  assert.deepEqual(plain(api.filterAgentsByStatus(all, 'waiting').map((a) => a.agentId)), ['a-wait', 'a-q']);
  assert.deepEqual(plain(api.filterAgentsByStatus(all, 'ended').map((a) => a.agentId)), ['a-end']);
  assert.equal(api.agentMatchesStatusFilter(ended, 'running'), false, '终态不混入运行筛选');
});

test('定向打开忽略 fullscreen 旗标，旧 open-full 保留原生页签入口', () => {
  const {exports, sandbox} = loadPlugin();
  const api = exports.__cmcHuddle;
  assert.deepEqual(plain(api.normalizeHuddleOpenDetail({groupId: 'workflow:run-1', runId: 'run-1', fullscreen: true})),
    {groupId: 'workflow:run-1', runId: 'run-1', workflowId: ''});
  assert.deepEqual(plain(api.normalizeHuddleOpenDetail({groupId: 'workflow:run-1', runId: 'run-1', fullscreen: false})),
    {groupId: 'workflow:run-1', runId: 'run-1', workflowId: ''}, 'false 不写入旗标');
  const dispatched = [];
  sandbox.dispatchEvent = (e) => { dispatched.push(e.type); return true; };
  api.openHuddleFullPanel();
  api.openHuddleRightPanel();
  assert.deepEqual(dispatched, ['cmc-huddle:open-full', 'cmc-huddle:open-right']);
  assert.equal(api.HUDDLE_OPEN_FULL_EVENT, 'cmc-huddle:open-full');
});

test('main.js Agent Hive 写路由：严格校验 body 键名、范围与危险降级字段', async () => {
  const chatPath = path.join(here, '..', 'ipc', 'chat.js');
  const mod = {exports: {}};
  const fakeRequire = (spec) => {
    if (spec === 'node:fs') return fs;
    if (spec === 'node:http') return {};
    if (spec === 'node:https') return {};
    if (spec === '../dsh-app/huddle-stream.js') return {createHuddleStreamSession: () => ({})};
    if (spec.startsWith('../dsh-app/android-')) return () => undefined;
    throw new Error('意外依赖：' + spec);
  };
  vm.runInNewContext(fs.readFileSync(chatPath, 'utf8'), {require: fakeRequire, module: mod, exports: mod.exports, URLSearchParams, Set, Map, JSON, Number, Array, Object, String, Boolean, Error});
  let handler;
  const forwarded = [];
  mod.exports.registerChatIpc({
    ipcMain: {handle: (ch, fn) => { if (ch === 'chat:api') handler = fn; }},
    isChatSender: () => true,
    installKey: '',
    gatewayConfigOrThrow: () => ({}),
    gatewaySessionFor: () => ({}),
    gatewayRequest: async (method, target, body) => { forwarded.push({method, target, body}); return {ok: true}; },
    readWorkspacePreview: () => {},
    openManagement: () => {},
    convertOfficePreview: () => {},
  });
  const call = (method, target, body) => handler({}, {method, path: target, body});

  // 群播 @mentions 正例 + 反例
  await call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/message', {
    text: '请评审', requestId: 'req-hive-001', mentions: ['a1', 'a2'], rootAskId: 'ask-1', parentAskId: 'ask-0',
  });
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/message', {
    text: '请评审', requestId: 'req-hive-002', mentions: Array.from({length: 17}, (_, i) => 'a' + i),
  }), /格式无效/);
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/message', {
    text: '请评审', requestId: 'req-hive-003', extraField: 1,
  }), /格式无效/);

  // 看板创建 / 认领 / 结项
  await call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks', {
    tasks: [{taskId: 't1', title: '补单测', files: ['src/a.ts']}],
  });
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks', {
    tasks: [],
  }), /格式无效/);
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks', {
    tasks: [{title: '缺校验', extra: true}],
  }), /格式无效/);
  await call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks/t1/claim', {
    assigneeAgentId: 'agent:1', expectedRevision: 1, files: ['src/a.ts'],
  });
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks/t1/claim', {
    assigneeAgentId: 'agent:1', expectedRevision: 0,
  }), /格式无效/);
  await call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks/t1/complete', {
    expectedRevision: 2, files: ['src/a.ts'], status: 'done',
  });
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/tasks/t1/complete', {
    status: 'invalid',
  }), /格式无效/);

  // 盲答轮次
  await call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/blind-rounds', {
    prompt: '独立分析根因', participantIds: ['a1', 'a2'],
  });
  await assert.rejects(() => call('POST', '/api/console-management/huddle/groups/huddle%3Ar1/blind-rounds', {
    prompt: '  ',
  }), /格式无效/);

  // 席位五档权限
  await call('PATCH', '/api/console-management/huddle/groups/huddle%3Ar1/members/agent%3A1/policy', {tier: 'readonly'});
  await assert.rejects(() => call('PATCH', '/api/console-management/huddle/groups/huddle%3Ar1/members/agent%3A1/policy', {tier: 'godmode'}), /格式无效/);
  await assert.rejects(() => call('PATCH', '/api/console-management/huddle/groups/huddle%3Ar1/members/agent%3A1/policy', {tier: 'readonly', extra: 1}), /格式无效/);

  // 建房提案审批 + 撤销审批规则
  await call('POST', '/api/console-management/huddle/proposals/prop-1/decide', {decision: 'approved'});
  await assert.rejects(() => call('POST', '/api/console-management/huddle/proposals/prop-1/decide', {decision: 'maybe'}), /格式无效/);
  await call('DELETE', '/api/console-management/huddle/approval-rules/rule-1', {});
  await assert.rejects(() => call('DELETE', '/api/console-management/huddle/approval-rules/rule-1', {force: true}), /格式无效/);

  // 审批作用域扩展
  await call('POST', '/api/console-management/huddle/interactions/req-1/respond', {
    decision: 'accept', scope: 'group', isDangerous: false, isOutOfBounds: false, pattern: 'git status',
  });
  await assert.rejects(() => call('POST', '/api/console-management/huddle/interactions/req-1/respond', {
    decision: 'accept', scope: 'forever',
  }), /格式无效/);
  await assert.rejects(() => call('POST', '/api/console-management/huddle/interactions/req-1/respond', {
    decision: 'accept', isDangerous: 'yes',
  }), /格式无效/);

  assert.equal(forwarded.length, 9);
});
