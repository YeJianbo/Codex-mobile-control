// @cmc/assistant（Dot）工作流启动闭环无头验证：已保存工作流列表归一、
// runs/start 精确三字段请求体与稳定 requestId（mock transport 按 ID 幂等，
// 同 ID 重发不新建 run）、启动回执归一、失败/离线文案区分、既有导航事件
// （工作流 cmc:open-panel、协作台 cmc-huddle:open）。不连真实网关、不发
// 任何生产任务；普通 Dot 聊天路径不触发 runs/start。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const here = import.meta.dirname;
const pluginsLib = path.join(here, 'plugins-lib');
const installedClient = path.join(pluginsLib, '@cmc__assistant', 'lib', 'client.js');
const sourceClient = path.join(here, 'plugins-src', '@cmc', 'assistant', 'lib', 'client.js');

// 插件在 vm 沙箱内构造的对象与测试 realm 原型不同，deepStrictEqual 会拒；
// 比较前统一过一遍 JSON，字段集合/值仍是严格断言。
const plain = (v) => JSON.parse(JSON.stringify(v));

class FakeCustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
}

function loadPlugin(env = {}) {
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, JSON, Date, Math, Number, String, Array, Object, Promise, Error, Set, Map,
    CustomEvent: FakeCustomEvent,
  };
  sandbox.window = sandbox;
  sandbox.localStorage = env.localStorage ?? { getItem: () => null };
  const dispatched = [];
  const listeners = new Map();
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    if (listeners.has(type)) listeners.set(type, listeners.get(type).filter((f) => f !== fn));
  };
  sandbox.dispatchEvent = (event) => {
    dispatched.push(event);
    for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
    return true;
  };
  if (env.dshChat) sandbox.dshChat = env.dshChat;
  if (env.fetch) sandbox.fetch = env.fetch;
  let registration;
  sandbox.__ModuleLoader__ = { load: (reg) => { registration = reg; } };
  const fakeReact = env.react ?? {
    useState: (initial) => [typeof initial === 'function' ? undefined : initial, () => {}],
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
  vm.runInContext(fs.readFileSync(installedClient, 'utf8'), sandbox);
  assert.ok(registration, '@cmc/assistant 工厂应注册');
  const exports = registration.factory(require);
  return { exports, sandbox, dispatched };
}

test('安装副本与 TSX 构建产物一致', () => {
  assert.equal(fs.readFileSync(installedClient, 'utf8'), fs.readFileSync(sourceClient, 'utf8'));
});

test('已保存工作流归一：只留 id/title/projectPath，坏行丢弃', () => {
  const { exports } = loadPlugin();
  const api = exports.__cmcAssistant;
  const rows = api.normalizeWorkflows({
    workflows: [
      { id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a', goal: '不应保留', steps: [1] },
      { id: 42, title: '坏编号' },
      { title: '无编号' },
      null,
      { id: 'wf-2', projectPath: '' },
    ],
  });
  assert.deepEqual(plain(rows), [
    { id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a' },
    { id: 'wf-2', title: '工作流', projectPath: '' },
  ]);
  assert.deepEqual(plain(api.normalizeWorkflows(null)), []);
  assert.deepEqual(plain(api.normalizeWorkflows({})), []);
});

test('runs/start 请求体精确三字段且回带绑定项目；requestId 符合 main 白名单形状', () => {
  const { exports } = loadPlugin();
  const api = exports.__cmcAssistant;
  const body = api.workflowStartBody({ id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a' }, 'wf-start-fixed-1');
  assert.deepEqual(Object.keys(body).sort(), ['expectedProjectPath', 'requestId', 'workflowId']);
  assert.deepEqual(plain(body), { workflowId: 'wf-1', requestId: 'wf-start-fixed-1', expectedProjectPath: 'C:/proj-a' });
  const projectless = api.workflowStartBody({ id: 'wf-2', title: '工作流', projectPath: '' }, 'wf-start-fixed-2');
  assert.equal(projectless.expectedProjectPath, '');
  for (let i = 0; i < 5; i++) {
    assert.match(api.newWorkflowStartRequestId(), /^wf-start-[a-z0-9]+-[a-z0-9-]+$/);
    assert.match(api.newWorkflowStartRequestId(), /^[\w-]{8,160}$/);
  }
});

test('mock transport：仅显式启动 POST 一次，同 ID 重发回同一 run 不新建，列表走既有 GET 路由', async () => {
  const calls = [];
  const runsByRequestId = new Map();
  let runSeq = 0;
  const { exports } = loadPlugin({
    dshChat: {
      api: async (method, p, body) => {
        calls.push({ method, path: p, body });
        if (method === 'GET' && p === '/api/console-management/workflow-studio/workflows') {
          return { workflows: [{ id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a' }] };
        }
        if (method === 'POST' && p === '/api/console-management/workflow-studio/runs/start') {
          if (!runsByRequestId.has(body.requestId)) {
            runSeq++;
            runsByRequestId.set(body.requestId, { id: `run-${runSeq}`, workflowId: body.workflowId, status: 'running', goal: '每日构建', projectPath: body.expectedProjectPath, createdAt: '2026-01-01T00:00:00Z' });
          }
          return runsByRequestId.get(body.requestId);
        }
        throw new Error('意外请求 ' + method + ' ' + p);
      },
    },
  });
  const api = exports.__cmcAssistant;
  // 列表读取（GET）只走既有路由，不含 POST
  const list = api.normalizeWorkflows(await api.assistantGet('workflow-studio/workflows'));
  assert.deepEqual(plain(list), [{ id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a' }]);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, '读取列表不得启动任何运行');

  // 普通 Dot 聊天提交走 personal-assistant/tasks，不与 runs/start 混用
  calls.length = 0;
  await assert.rejects(() => api.assistantApi('POST', 'personal-assistant/tasks', { coordinate: true, text: '看看在跑什么', requestId: 'dot-chat-1' }));
  assert.ok(calls.every((c) => !String(c.path).includes('runs/start')), 'Dot 聊天不隐式启动工作流');

  calls.length = 0;
  const workflow = list[0];
  const first = await api.requestWorkflowStart(workflow, 'wf-start-mock-1');
  assert.deepEqual(plain(first), { id: 'run-1', workflowId: 'wf-1', status: 'running', title: '每日构建', projectPath: 'C:/proj-a' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/console-management/workflow-studio/runs/start');
  assert.deepEqual(plain(calls[0].body), { workflowId: 'wf-1', requestId: 'wf-start-mock-1', expectedProjectPath: 'C:/proj-a' });

  // 同一 requestId 显式重试（失败回执的重试路径）：mock 服务端按 ID 幂等回同一 run
  const again = await api.requestWorkflowStart(workflow, 'wf-start-mock-1');
  assert.equal(again.id, 'run-1');
  assert.equal(runSeq, 1, '同 ID 不得新建第二个运行');
});

test('启动回执归一：真实 run 可定位，缺编号回 null', () => {
  const { exports } = loadPlugin();
  const api = exports.__cmcAssistant;
  assert.deepEqual(plain(
    api.normalizeStartReceipt({ id: 'run-9', workflowId: 'wf-1', status: 'waiting_approval', goal: '每日构建', projectPath: 'C:/p', nodes: [{ instruction: '不应转发' }] })),
    { id: 'run-9', workflowId: 'wf-1', status: 'waiting_approval', title: '每日构建', projectPath: 'C:/p' },
  );
  assert.deepEqual(plain(
    api.normalizeStartReceipt({ runId: 'run-10', status: 'running' })),
    { id: 'run-10', workflowId: '', status: 'running', title: '', projectPath: '' },
  );
  assert.equal(api.normalizeStartReceipt({ status: 'running' }), null);
  assert.equal(api.normalizeStartReceipt(null), null);
  assert.equal(api.normalizeStartReceipt('nope'), null);
});

test('启动失败文案：超时保留待确认语义，离线只影响工作流区', () => {
  const { exports } = loadPlugin();
  const api = exports.__cmcAssistant;
  assert.equal(api.workflowErrorText(new Error('请求超时，结果待确认，请刷新任务查看，勿重复提交')), '结果待确认；重试不会新建第二个运行');
  assert.equal(api.workflowErrorText(new Error('connect ECONNREFUSED 127.0.0.1')), '网关离线，工作流暂时不可用；Dot 对话不受影响');
  assert.equal(api.workflowErrorText(new Error('工作流绑定的项目已变更')), '工作流绑定的项目已变更');
  assert.equal(api.workflowErrorText(null), '请求失败');
  // 既有 Dot 离线文案不变（管理插件套件断言此字符串）
  assert.equal(api.errorText(new Error('connect ECONNREFUSED')), '网关离线，统筹暂时不可用；单聊不受影响');
});

test('一键导航派发既有事件：无参泛打开不变，带回执 run 精确携带 {workflowId,runId}', () => {
  const { exports, dispatched } = loadPlugin();
  const api = exports.__cmcAssistant;
  // 顶部全局入口（无参）：保持原样，工作流只带 kind、协作台不带 detail
  api.openWorkflows();
  api.openHuddle();
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].type, 'cmc:open-panel');
  assert.deepEqual(plain(dispatched[0].detail), { kind: 'workflows' });
  assert.equal(dispatched[1].type, 'cmc-huddle:open');
  assert.equal(dispatched[1].detail, undefined, '无参协作台不得带 detail');
  // 成功回执：工作流带 {kind,workflowId,runId}，协作台带 workflow:<runId> 组目标
  dispatched.length = 0;
  api.openWorkflows({ workflowId: 'wf-1', runId: 'run-1' });
  api.openHuddle({ workflowId: 'wf-1', runId: 'run-1' });
  assert.deepEqual(plain(dispatched[0].detail), { kind: 'workflows', workflowId: 'wf-1', runId: 'run-1' });
  assert.equal(dispatched[1].type, 'cmc-huddle:open');
  assert.deepEqual(plain(dispatched[1].detail), { groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1' });
  // 只有 runId：组可推导，workflowId 缺省不硬塞
  dispatched.length = 0;
  api.openWorkflows({ runId: 'run-2' });
  api.openHuddle({ runId: 'run-2' });
  assert.deepEqual(plain(dispatched[0].detail), { kind: 'workflows', runId: 'run-2' });
  assert.deepEqual(plain(dispatched[1].detail), { groupId: 'workflow:run-2', runId: 'run-2' });
  // 失败回执形状（runId 空）：退回无参泛导航，不谎报精确目标
  dispatched.length = 0;
  api.openWorkflows({ workflowId: 'wf-1', runId: '' });
  api.openHuddle({ workflowId: 'wf-1', runId: '' });
  assert.deepEqual(plain(dispatched[0].detail), { kind: 'workflows' });
  assert.equal(dispatched[1].detail, undefined);
  // 快捷区顶部「打开自动化」：直达统一自动化定时任务页，不带 run 目标
  dispatched.length = 0;
  api.openAutomations();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'cmc:open-panel');
  assert.deepEqual(plain(dispatched[0].detail), { kind: 'workflows', tab: 'automations' });
});

test('浏览器通道：同前缀 fetch 启动请求带配对 token', async () => {
  const fetchCalls = [];
  const { exports } = loadPlugin({
    localStorage: { getItem: (key) => key === 'cmc.token' ? 'paired-token' : null },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return { ok: true, json: async () => ({ id: 'run-7', workflowId: 'wf-1', status: 'running' }) };
    },
  });
  const api = exports.__cmcAssistant;
  const receipt = await api.requestWorkflowStart({ id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a' }, 'wf-start-browser-1');
  assert.equal(receipt.id, 'run-7');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/console-management/workflow-studio/runs/start');
  assert.equal(fetchCalls[0].init.method, 'POST');
  assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer paired-token');
  assert.deepEqual(plain(JSON.parse(fetchCalls[0].init.body)), { workflowId: 'wf-1', requestId: 'wf-start-browser-1', expectedProjectPath: 'C:/proj-a' });
});

// 最小有状态 hooks 替身：槽位按调用顺序（view=0、workflows=11，见 AssistantPanel hook 顺序），
// setter 支持函数式更新，同一棵树上的闭包与真实 React 一样共享 ref 槽。
function makeStatefulReact() {
  const hooks = [];
  let cursor = 0;
  return {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = hooks[idx];
      return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; }];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = { current: initial ?? null };
      return hooks[idx];
    },
    useEffect: () => { cursor++; },
    useCallback: (fn) => { cursor++; return fn; },
    useMemo: (fn) => { cursor++; return fn(); },
    __begin: () => { cursor = 0; },
    __setSlot: (idx, value) => { hooks[idx] = { value }; },
  };
}

// 会运行 effect（仅挂载时跑一次并保留监听）的替身：状态槽仍按调用顺序，
// effect 单独计数，不挪动既有状态槽位。给 Bot 改名/Harness 跟随用例用。
function makeEffectReact() {
  const hooks = [];
  const effects = [];
  let cursor = 0;
  let effectCursor = 0;
  return {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = hooks[idx];
      return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; }];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = { current: initial ?? null };
      return hooks[idx];
    },
    useEffect(fn) {
      const idx = effectCursor++;
      if (!(idx in effects)) { effects[idx] = true; fn(); }
    },
    useCallback: (fn) => { cursor++; return fn; },
    useMemo: (fn) => { cursor++; return fn(); },
    __begin: () => { cursor = 0; effectCursor = 0; },
  };
}

function findButtons(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => findButtons(n, out)); return out; }
  if (node.props && node.props.type === 'button') out.push(node);
  for (const v of Object.values(node.props || {})) findButtons(v, out);
  return out;
}

const flushAsync = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

test('并行启动两工作流：同一工作流在途不重复发，不同工作流请求号/回执不串台', async () => {
  const calls = [];
  const pending = [];
  const react = makeStatefulReact();
  const { exports, dispatched } = loadPlugin({
    react,
    dshChat: {
      api: (method, p, body) => {
        calls.push({ method, path: p, body });
        return new Promise((resolve) => pending.push({ body, resolve }));
      },
    },
  });
  const render = () => { react.__begin(); return exports.AssistantPanel({}); };
  render(); // 先建全部 hook 槽
  react.__setSlot(0, 'workflows'); // view：切到工作流视图才渲染启动行
  react.__setSlot(11, [ // workflows
    { id: 'wf-1', title: '每日构建', projectPath: 'C:/proj-a' },
    { id: 'wf-2', title: '夜间审查', projectPath: 'C:/proj-b' },
  ]);
  const tree = render();
  const startButtons = findButtons(tree).filter((b) => b.props.children === '启动');
  assert.equal(startButtons.length, 2);
  startButtons[0].props.onClick();
  startButtons[1].props.onClick();
  await flushAsync();
  const startCalls = calls.filter((c) => String(c.path).includes('runs/start'));
  assert.equal(startCalls.length, 2, '两个不同工作流各发一次');
  assert.deepEqual(startCalls.map((c) => c.body.workflowId), ['wf-1', 'wf-2']);
  assert.notEqual(startCalls[0].body.requestId, startCalls[1].body.requestId, '请求令牌不得串台共用');
  for (const c of startCalls) assert.match(c.body.requestId, /^wf-start-/);
  // 同一工作流在途时用同一棵树的闭包再点：不得重复发送（ref 在途登记同步生效）
  startButtons[0].props.onClick();
  await flushAsync();
  assert.equal(calls.filter((c) => String(c.path).includes('runs/start')).length, 2, '在途重复点击不重发');
  // 先让 wf-2 回执（乱序完成）：只解开 wf-2 的在途标记，wf-1 仍显示启动中
  const byWorkflow = (id) => pending.find((p) => p.body.workflowId === id);
  byWorkflow('wf-2').resolve({ id: 'run-2', workflowId: 'wf-2', status: 'running', goal: '夜间审查', projectPath: 'C:/proj-b' });
  await flushAsync();
  const midButtons = findButtons(render()).filter((b) => ['启动', '启动中…'].includes(b.props.children));
  assert.equal(midButtons.length, 2);
  assert.equal(midButtons[0].props.children, '启动中…');
  assert.equal(midButtons[0].props.disabled, true);
  assert.equal(midButtons[1].props.children, '启动');
  assert.equal(midButtons[1].props.disabled, false);
  // 再让 wf-1 回执：两条成功回执并存，各自带自己服务端发的 run
  byWorkflow('wf-1').resolve({ id: 'run-1', workflowId: 'wf-1', status: 'waiting_approval', goal: '每日构建', projectPath: 'C:/proj-a' });
  await flushAsync();
  const finalTree = render();
  const text = JSON.stringify(finalTree);
  assert.ok(text.includes('run-1') && text.includes('run-2'), '两条回执并存');
  // 快捷区顶部常驻「打开自动化」在前，两条回执按钮在后（wf-2 在前、wf-1 在后）。
  const viewButtons = findButtons(finalTree).filter((b) => b.props.children === '打开自动化');
  assert.equal(viewButtons.length, 3, '顶部常驻一个 + 两条回执各一个打开自动化主动作');
  dispatched.length = 0;
  viewButtons[0].props.onClick();
  assert.deepEqual(plain(dispatched.at(-1).detail), { kind: 'workflows', tab: 'automations' }, '顶部按钮直达定时任务页');
  viewButtons[1].props.onClick();
  assert.deepEqual(plain(dispatched.at(-1).detail), { kind: 'workflows', workflowId: 'wf-2', runId: 'run-2' });
  viewButtons[2].props.onClick();
  assert.deepEqual(plain(dispatched.at(-1).detail), { kind: 'workflows', workflowId: 'wf-1', runId: 'run-1' });
  const huddleButtons = findButtons(finalTree).filter((b) => b.props.children === '协作台');
  assert.equal(huddleButtons.length, 2);
  huddleButtons[1].props.onClick();
  assert.deepEqual(plain(dispatched.at(-1).detail), { groupId: 'workflow:run-1', runId: 'run-1', workflowId: 'wf-1' });
});

test('快捷启动区：页签命名、空态文案与顶部打开自动化常驻（空列表时定时任务仍可进入）', () => {
  const react = makeStatefulReact();
  const { exports, dispatched } = loadPlugin({
    react,
    dshChat: { api: async () => ({}) },
  });
  const render = () => { react.__begin(); return exports.AssistantPanel({}); };
  render(); // 先建全部 hook 槽
  react.__setSlot(0, 'workflows'); // view：快捷区才渲染列表/空态
  react.__setSlot(11, []); // workflows：无可启动工作流（定时任务在统一自动化页，不在此区列表）
  const tree = render();
  const text = JSON.stringify(tree);
  assert.ok(text.includes('快捷启动'), '区内页签应命名快捷启动，与统一自动化页分工');
  assert.ok(text.includes('暂无可启动的工作流'), '空态只描述本区可启动列表');
  assert.ok(!text.includes('暂无自动化'), '不应再以暂无自动化概括（定时任务实际存在）');
  const topButtons = findButtons(tree).filter((b) => b.props.children === '打开自动化');
  assert.equal(topButtons.length, 1, '空列表时顶部打开自动化仍常驻');
  dispatched.length = 0;
  topButtons[0].props.onClick();
  assert.equal(dispatched.at(-1).type, 'cmc:open-panel');
  assert.deepEqual(plain(dispatched.at(-1).detail), { kind: 'workflows', tab: 'automations' });
});

test('编排归一：可接续优先于等待审批与执行中，同层最近更新在前，坏行丢弃', () => {
  const { exports } = loadPlugin();
  const api = exports.__cmcAssistant;
  const row = (runId, over) => ({
    runId, workflowId: 'wf-' + runId, title: '运行' + runId, projectPath: 'C:/p', status: 'failed', active: false,
    updatedAt: '2026-01-01T00:00:00Z', progress: { done: 1, total: 3 },
    blocker: { nodeId: 'n2', ordinal: 2, title: '修复', status: 'failed', kind: 'failed' },
    next: { nodeId: 'n3', ordinal: 3, title: '验证', status: 'pending' },
    continuation: { action: 'none', nodeId: '', reason: '没有可接续的步骤', keepsRequestId: false },
    ...over,
  });
  const runs = api.normalizeOrchestration({ runs: [
    row('run-live', { status: 'running', active: true, updatedAt: '2026-01-03T00:00:00Z', blocker: { nodeId: 'n2', ordinal: 2, title: '修复', status: 'running', kind: 'running' } }),
    row('run-retry-old', { updatedAt: '2026-01-01T00:00:00Z', continuation: { action: 'retry', nodeId: 'n2', reason: '从「修复」继续', keepsRequestId: false } }),
    row('run-approval', { status: 'waiting_approval', updatedAt: '2026-01-02T00:00:00Z', blocker: { nodeId: 'n2', ordinal: 2, title: '修复', status: 'waiting_approval', kind: 'approval' } }),
    row('run-retry-new', { updatedAt: '2026-01-02T12:00:00Z', continuation: { action: 'retry', nodeId: 'n2', reason: '从「修复」继续', keepsRequestId: true } }),
    { title: '无编号坏行' },
    null,
  ] });
  assert.deepEqual(plain(runs.map((r) => r.runId)), ['run-retry-new', 'run-retry-old', 'run-approval', 'run-live']);
  assert.deepEqual(plain(runs[0].blocker), { nodeId: 'n2', ordinal: 2, title: '修复', status: 'failed', kind: 'failed' });
  assert.deepEqual(plain(runs[0].progress), { done: 1, total: 3 });
  assert.equal(runs[0].continuation.keepsRequestId, true);
  assert.deepEqual(plain(api.normalizeOrchestration(null)), []);
  assert.deepEqual(plain(api.normalizeOrchestration({})), []);
  assert.equal(api.runStatusLabel('waiting_approval'), '等待确认');
  assert.equal(api.runStatusLabel(''), '状态未知');
});

test('runs/continue 请求体精确三字段，读取编排只 GET 不启动', async () => {
  const calls = [];
  const continuations = new Map();
  const { exports } = loadPlugin({
    dshChat: {
      api: async (method, p, body) => {
        calls.push({ method, path: p, body });
        if (method === 'GET' && p === '/api/console-management/workflow-studio/orchestration?limit=12') return { runs: [] };
        if (method === 'POST' && p === '/api/console-management/workflow-studio/runs/continue') {
          if (!continuations.has(body.requestId)) continuations.set(body.requestId, { id: body.runId, status: 'running' });
          return continuations.get(body.requestId);
        }
        throw new Error('意外请求 ' + method + ' ' + p);
      },
    },
  });
  const api = exports.__cmcAssistant;
  const payload = await api.assistantGet('workflow-studio/orchestration?limit=12');
  assert.deepEqual(plain(api.normalizeOrchestration(payload)), []);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, '读取编排不得派发任何接续');
  const run = { runId: 'run-1', workflowId: 'wf-1', title: '每日构建', projectPath: 'C:/p', status: 'failed', active: false, updatedAt: '', progress: { done: 0, total: 0 }, blocker: null, next: null, continuation: { action: 'retry', nodeId: 'n2', reason: '从「修复」继续', keepsRequestId: false } };
  const body = api.workflowContinueBody(run, 'wf-start-cont-1');
  assert.deepEqual(Object.keys(body).sort(), ['nodeId', 'requestId', 'runId']);
  assert.deepEqual(plain(body), { runId: 'run-1', nodeId: 'n2', requestId: 'wf-start-cont-1' });
  await api.requestWorkflowContinue(run, 'wf-start-cont-1');
  await api.requestWorkflowContinue(run, 'wf-start-cont-1');
  assert.equal(continuations.size, 1, '同 requestId 重发回同一接续，不新建');
  assert.equal(calls.filter((c) => String(c.path).includes('runs/continue')).length, 2);
});

test('原生右侧页签：定义与 openTab 单例，无会话失败只返回 false 不开浮层', () => {
  const { exports } = loadPlugin();
  const api = exports.__cmcAssistant;
  const def = api.assistantTabDefinition();
  assert.equal(def.id, '@cmc/assistant/right');
  assert.equal(def.kind, 'cmcAssistant');
  assert.equal(def.priority, 'extension');
  assert.equal(def.title('sidebar://cmcAssistant'), 'Bot');
  const opened = [];
  assert.equal(api.openAssistantRightTab({ sidebarRight: { openTab: (kind) => opened.push(kind) } }), true);
  assert.deepEqual(opened, ['cmcAssistant'], '重复打开只聚焦同一原生页签');
  assert.equal(api.openAssistantRightTab({ sidebarRight: { openTab: () => { throw new Error('sidebarRight: no session surface is mounted'); } } }), false);
  assert.equal(api.openAssistantRightTab({}), false);
});

test('Bot 显示名：Codex 默认徐俊平、其余本身名、自定义按 Harness 独立且可恢复', () => {
  const storage = new Map([
    ['cmc.dsh.harness.catalog', JSON.stringify({ current: 'codex', items: [{ id: 'codex', label: 'Codex' }, { id: 'pi', label: 'Pi' }] })],
  ]);
  const storageLike = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const { exports } = loadPlugin({ localStorage: storageLike });
  const api = exports.__cmcAssistant;
  assert.equal(api.BOT_NAME_STORAGE_KEY, 'cmc.dsh.bot-display-names');
  assert.equal(api.defaultBotDisplayName('codex'), '徐俊平');
  assert.equal(api.defaultBotDisplayName('codex', 'Codex'), '徐俊平', 'Codex 默认名不被目录标签覆盖');
  assert.equal(api.defaultBotDisplayName('pi'), 'Pi');
  assert.equal(api.defaultBotDisplayName('pi', 'Pi'), 'Pi');
  assert.equal(api.defaultBotDisplayName('deepseek'), 'DeepSeek Harness');
  assert.equal(api.defaultBotDisplayName('custom-x'), 'custom-x', '未知 Harness 默认本身名（原 id）');
  assert.equal(api.defaultBotDisplayName(''), '');
  assert.deepEqual(plain(api.normalizeBotDisplayNames('{" codex ":" 阿平 ","pi":"","bad":123}')), { codex: '阿平' });
  assert.deepEqual(plain(api.normalizeBotDisplayNames(null)), {});
  assert.deepEqual(plain(api.normalizeBotDisplayNames('[1]')), {});
  assert.equal(api.resolveBotDisplayName('codex', { codex: '阿平' }, 'Codex'), '阿平');
  assert.equal(api.resolveBotDisplayName('codex', {}, 'Codex'), '徐俊平');
  assert.equal(api.resolveBotDisplayName('pi', { codex: '阿平' }, 'Pi'), 'Pi', 'Codex 的自定义名不得串到 Pi');
  assert.equal(api.resolveBotDisplayName('', { codex: '阿平' }), '');
  const names = { codex: '阿平', pi: '小派' };
  assert.deepEqual(plain(api.deleteBotDisplayName('codex', names)), { pi: '小派' });
  assert.deepEqual(plain(names), { codex: '阿平', pi: '小派' }, '恢复默认不得改入参表');
  plain(api.writeBotDisplayNames({ codex: '阿平', pi: ' 小派 ' }, storageLike));
  assert.equal(storage.get(api.BOT_NAME_STORAGE_KEY), JSON.stringify({ codex: '阿平', pi: '小派' }));
  assert.deepEqual(plain(api.readBotDisplayNames(storageLike)), { codex: '阿平', pi: '小派' });
  plain(api.persistBotDisplayNames({ codex: '持久名' }));
  assert.deepEqual(plain(api.readBotDisplayNames(storageLike)), { codex: '持久名' }, 'persist 只写本地键（transport MIRRORED 队列负责落 durable 文档）');
  assert.deepEqual(plain(api.currentHarnessInfo()), { id: 'codex', label: 'Codex' });
  assert.equal(api.harnessIdFromDetail({ current: 'pi' }), 'pi');
  assert.equal(api.harnessIdFromDetail({ harness: 'agy' }), 'agy');
  assert.equal(api.harnessIdFromDetail({ current: 'codex', rejected: 'pi' }), 'codex');
  assert.equal(api.harnessIdFromDetail(null), '');
});

test('Bot 内联改名：保存落本机存储、取消不写、恢复默认回该 Harness 默认名，跟随 cmc:harness 且草稿不丢', async () => {
  const storage = new Map([
    ['cmc.dsh.harness.catalog', JSON.stringify({ current: 'codex', items: [{ id: 'codex', label: 'Codex', available: true }, { id: 'pi', label: 'Pi', available: true }] })],
    ['cmc.dsh.bot-display-names', JSON.stringify({ pi: '小派' })],
  ]);
  const storageLike = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const react = makeEffectReact();
  const { exports, sandbox } = loadPlugin({
    react,
    localStorage: storageLike,
    dshChat: { api: async () => ({}) },
  });
  const render = () => { react.__begin(); return exports.AssistantPanel({}); };
  const findByText = (tree, text) => findButtons(tree).find((b) => b.props.children === text);
  const findNodes = (node, type, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((n) => findNodes(n, type, out)); return out; }
    if (node.type === type) out.push(node);
    for (const v of Object.values(node.props || {})) findNodes(v, type, out);
    return out;
  };
  const storedNames = () => plain(JSON.parse(storage.get('cmc.dsh.bot-display-names') || '{}'));

  let tree = render();
  assert.ok(JSON.stringify(tree).includes('徐俊平'), 'Codex 未自定义时标题旁显默认名徐俊平');
  assert.ok(JSON.stringify(tree).includes('"Bot"'), '标题保留 Bot');
  // 输入草稿在改名前写好，之后切换 Harness 也不丢
  const composer = findNodes(tree, 'textarea').find((t) => t.props.id === 'cmc-assistant-coordinate-input');
  composer.props.onChange({ target: { value: '别丢的草稿' } });

  // 改名 -> 保存：只写 codex 的键，pi 的既有自定义名保留
  findByText(tree, '改名').props.onClick();
  tree = render();
  let input = findNodes(tree, 'input')[0];
  assert.equal(input.props.value, '徐俊平');
  input.props.onChange({ target: { value: '阿平' } });
  tree = render();
  assert.ok(findByText(tree, '保存'), '编辑态应有保存');
  findByText(tree, '保存').props.onClick();
  await flushAsync();
  assert.deepEqual(storedNames(), { pi: '小派', codex: '阿平' });
  tree = render();
  assert.ok(JSON.stringify(tree).includes('阿平'));

  // 改名 -> 取消：不写存储，显示回到已保存名
  findByText(tree, '改名').props.onClick();
  tree = render();
  input = findNodes(tree, 'input')[0];
  input.props.onChange({ target: { value: '误改' } });
  tree = render();
  findByText(tree, '取消').props.onClick();
  tree = render();
  assert.ok(JSON.stringify(tree).includes('阿平') && !JSON.stringify(tree).includes('误改'));
  assert.deepEqual(storedNames(), { pi: '小派', codex: '阿平' });

  // 改名 -> 恢复默认：删 codex 自定义名，回徐俊平，pi 不动
  findByText(tree, '改名').props.onClick();
  tree = render();
  findByText(tree, '恢复默认').props.onClick();
  await flushAsync();
  tree = render();
  assert.ok(JSON.stringify(tree).includes('徐俊平'));
  assert.deepEqual(storedNames(), { pi: '小派' });

  // 跟随 cmc:harness 到 pi：显 pi 自己的自定义名；协调草稿仍在
  sandbox.dispatchEvent(new sandbox.CustomEvent('cmc:harness', { detail: { current: 'pi' } }));
  tree = render();
  const text = JSON.stringify(tree);
  assert.ok(text.includes('小派'), '切到 Pi 应显 Pi 的自定义名');
  assert.ok(!text.includes('徐俊平'));
  const composerAfter = findNodes(tree, 'textarea').find((t) => t.props.id === 'cmc-assistant-coordinate-input');
  assert.equal(composerAfter.props.value, '别丢的草稿', 'Harness 切换不丢草稿');
  // 意图事件同样跟随回 codex
  sandbox.dispatchEvent(new sandbox.CustomEvent('cmc:harness-change', { detail: { harness: 'codex' } }));
  tree = render();
  assert.ok(JSON.stringify(tree).includes('徐俊平'));
});

test('Bot 显示名冷启动：transport 播种本地键后经 cmc:settings-seeded 重新读取（插件不直连 settingsStore）', async () => {
  const storage = new Map([
    ['cmc.dsh.harness.catalog', JSON.stringify({ current: 'codex', items: [{ id: 'codex', label: 'Codex', available: true }] })],
  ]);
  const storageLike = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const react = makeEffectReact();
  const { exports, sandbox } = loadPlugin({
    react,
    localStorage: storageLike,
    dshChat: { api: async () => ({}) },
  });
  const render = () => { react.__begin(); return exports.AssistantPanel({}); };
  let tree = render();
  assert.ok(JSON.stringify(tree).includes('徐俊平'), '播种到达前先显默认名');
  // transport 的 MIRRORED 播种直接写 localStorage 并派发完成事件（此处模拟其落点，不经插件手写 store）。
  storageLike.setItem('cmc.dsh.bot-display-names', JSON.stringify({ codex: '播种名' }));
  sandbox.dispatchEvent(new sandbox.CustomEvent('cmc:settings-seeded'));
  tree = render();
  assert.ok(JSON.stringify(tree).includes('播种名'), '播种完成后应重新读取到 durable 姓名');
});

test('Bot 嵌入原生侧栏，不覆盖聊天', () => {
  const { exports } = loadPlugin();
  const body = exports.AssistantRightBody({});
  assert.notEqual(body.props.style.position, 'fixed');
  assert.doesNotMatch(JSON.stringify(body), /全屏Bot|还原Bot/);
});
