// Browser-behavior fixture for ui/workflow-studio.js. The page keeps its state
// in module scope, so every case imports a fresh copy against a new jsdom page
// and a stubbed gateway. Run races and phase expansion are exercised here
// because they only show up while responses overlap.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const source = fileURLToPath(new URL('../ui/workflow-studio.js', import.meta.url));

const workflow = {
  id: 'wf-1',
  title: '演示工作流',
  projectPath: 'F:/demo',
  permission: 'auto',
  goal: '',
  coordinator: {model: 'codex::m', effort: '', threadId: ''},
  executor: {model: 'codex::m', effort: ''},
  definition: {
    version: 1,
    title: '演示工作流',
    goal: '',
    steps: [{id: 's1', title: '步骤一', instruction: '做一件小事', acceptance: '', model: 'codex::m', effort: ''}],
  },
  createdAt: '2026-12-01T09:00:00Z',
  updatedAt: '2026-12-01T09:00:00Z',
};

const bootstrap = {
  models: [{id: 'codex::m', label: '模型 M', harness: 'codex', efforts: [], defaultEffort: ''}],
  projects: [{path: 'F:/demo', name: 'demo'}],
  defaults: {coordinator: {id: 'codex::m'}, executor: {id: 'codex::m'}},
  workflows: [{...workflow}],
  workflow: {...workflow},
  runs: [
    {id: 'run-slow', status: 'completed', goal: '慢速运行', createdAt: '2026-12-01T10:00:00Z'},
    {id: 'run-fast', status: 'completed', goal: '快速运行', createdAt: '2026-12-01T10:01:00Z'},
  ],
};

function runDetail(id, goal, status = 'completed') {
  return {
    id, workflowId: 'wf-1', status, goal, createdAt: '2026-12-01T10:00:00Z',
    nodes: [{nodeId: 'n1', ordinal: 1, title: '步骤一', instruction: '', acceptance: '', model: 'codex::m', status, output: ''}],
    progress: {done: status === 'completed' ? 1 : 0, total: 1},
    approvals: [],
  };
}

const threeSteps = {
  ...workflow,
  definition: {
    version: 1,
    title: '演示工作流',
    goal: '',
    steps: [
      {id: 's1', title: '定位', instruction: '找到问题', acceptance: '', model: 'codex::m', effort: ''},
      {id: 's2', title: '实现', instruction: '改代码', acceptance: '', model: 'codex::m', effort: ''},
      {id: 's3', title: '验证', instruction: '跑测试', acceptance: '', model: 'codex::m', effort: ''},
    ],
  },
};

// jsdom 没有 DataTransfer；拖拽处理器只用到 effectAllowed/setData/dropEffect。
function fakeDataTransfer() {
  return {effectAllowed: '', dropEffect: '', data: '', setData(_type, value) { this.data = value; }, getData() { return this.data; }};
}

function dragEvent(window, type, {transfer, clientY = 0} = {}) {
  const event = new window.Event(type, {bubbles: true, cancelable: true});
  if (transfer) {
    Object.defineProperty(event, 'dataTransfer', {value: transfer});
    Object.defineProperty(event, 'clientY', {value: clientY});
    Object.defineProperty(event, 'clientX', {value: 0});
  }
  return event;
}

// jsdom 不做布局，getBoundingClientRect 全 0；给目标节点一个稳定高度和位置，
// 让「上半段插前面 / 下半段插后面」这两个分支都能被测到。
function placeElement(element, {top = 0, height = 58} = {}) {
  element.getBoundingClientRect = () => ({top, bottom: top + height, height, left: 0, right: 200, width: 200});
  return element;
}

const nativeRun = {
  id: 'dwf-1',
  name: '夜间优化',
  status: 'running',
  createdAt: 1764554400000,
  progress: {done: 1, total: 3},
  phases: ['规划', '实现', '验证'],
  nodes: [
    {id: 1, kind: 'ask', phase: '规划', status: 'completed', actor: '规划器', tokens: 0},
    {id: 2, kind: 'ask', phase: '实现', status: 'running', actor: '实现者', tokens: 0},
    {id: 3, kind: 'ask', phase: '验证', status: 'failed', actor: '验证者', tokens: 0, error: '断言失败'},
  ],
  conclusion: null,
  error: null,
};

function page(url = 'http://127.0.0.1:25820/') {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><div id="scroll"><div id="app"><section data-workflow-studio></section></div></div></body></html>',
    {url, pretendToBeVisual: true},
  );
  const {window} = dom;
  window.document.head.innerHTML = '<meta name="local-token" content="tok">';
  if (!window.CSS) window.CSS = {};
  if (!window.CSS.escape) window.CSS.escape = (value) => String(value).replace(/["\\]/g, '\\$&');
  // jsdom exposes HTMLDialogElement but not the modal methods the run graph
  // uses. Keep the close event so focus-return paths remain exercised.
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    window.HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
      this.dispatchEvent(new window.Event('close'));
    };
  }
  return {dom, window};
}

function installGlobals(window) {
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true});
  Object.defineProperty(globalThis, 'localStorage', {value: window.localStorage, configurable: true});
  // 模块直接用全局 CSS.escape；浏览器里它与 window.CSS 是同一个对象。
  globalThis.CSS = window.CSS;
  globalThis.CustomEvent = window.CustomEvent;
  // 图组件用 AbortController 注册监听；jsdom 的 EventTarget 只接受同一 realm 的 signal。
  globalThis.AbortController = window.AbortController;
  globalThis.AbortSignal = window.AbortSignal;
}

function response(value, status = 200) {
  return {ok: status < 400, status, json: async () => value};
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return {promise, resolve};
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(check, label, limit = 120) {
  for (let index = 0; index < limit; index++) {
    if (check()) return;
    await tick();
  }
  throw Error('等待超时：' + label);
}

async function mount(window, handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = {url, body: init.body ? JSON.parse(init.body) : undefined};
    calls.push(call);
    return handler(call);
  };
  installGlobals(window);
  const module = await import('file://' + source.replace(/\\/g, '/') + '?case=' + Math.random());
  const host = window.document.querySelector('[data-workflow-studio]');
  module.bind(window.document.querySelector('#app'));
  return {host, calls};
}

test('a slow run-detail response cannot replace the record clicked afterwards', async () => {
  const {window} = page();
  const slow = deferred();
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-slow')) return slow.promise;
    if (call.url.includes('runId=run-fast')) return response(runDetail('run-fast', '快速运行'));
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-slow"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-slow"]').click();
  await waitFor(() => calls.some((call) => call.url.includes('runId=run-slow')), 'slow request');
  // 加载态必须落在被点的记录上，而不是等详情返回后才切换选中。
  assert.equal(host.querySelector('[data-wf-run-open="run-slow"]').getAttribute('aria-busy'), 'true');
  assert.match(host.querySelector('[data-wf-run-open="run-slow"]').textContent, /读取中/);

  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /快速运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'fast detail');
  assert.equal(host.querySelector('[data-wf-run-open="run-fast"]').getAttribute('aria-current'), 'true');

  slow.resolve(response(runDetail('run-slow', '慢速运行')));
  for (let index = 0; index < 5; index++) await tick();
  const detail = host.querySelector('[data-wf-run-detail]');
  assert.match(detail.textContent, /快速运行/);
  assert.doesNotMatch(detail.textContent, /慢速运行/);
  assert.equal(host.querySelector('[data-wf-run-open="run-fast"]').getAttribute('aria-current'), 'true');
  assert.equal(host.querySelector('[data-wf-run-open="run-slow"]').getAttribute('aria-current'), 'false');
  assert.equal(host.querySelector('[data-wf-run-open="run-slow"]').getAttribute('aria-busy'), 'false');
  window.close();
});

test('a failed run-detail read is visible in the run panel and keeps the loaded record', async () => {
  const {window} = page();
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) return response(runDetail('run-fast', '快速运行'));
    if (call.url.includes('runId=run-slow')) return response({error: '运行详情暂不可用'}, 503);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /快速运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'fast detail');
  host.querySelector('[data-wf-run-open="run-slow"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-slow"]').getAttribute('aria-busy') === 'false', 'failure settled');
  const detail = host.querySelector('[data-wf-run-detail]');
  // 失败信息要出现在运行面板里；旧记录仍保持选中，不因一次失败被清空。
  assert.match(detail.textContent, /运行详情暂不可用/);
  assert.match(detail.textContent, /快速运行/);
  assert.match(host.querySelector('[data-wf-run-open="run-slow"]').textContent, /读取失败/);
  assert.equal(host.querySelector('[data-wf-run-open="run-fast"]').getAttribute('aria-current'), 'true');
  window.close();
});

test('the run detail draws the backend graph, switches nodes and updates it in place', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', '快速运行', 'running');
  detail.nodes = [
    {nodeId: 'n1', ordinal: 1, title: '定位', model: 'codex::m', status: 'completed'},
    {nodeId: 'n2', ordinal: 2, title: '实现', model: 'codex::m', status: 'running'},
    {nodeId: 'n3', ordinal: 3, title: '验证', model: 'codex::m', status: 'pending'},
  ];
  detail.progress = {done: 1, total: 3};
  let detailReads = 0;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) {
      detailReads++;
      // 第一次是打开详情，之后是运行轮询：状态推进，但图实例不能重挂。
      return response(detailReads === 1 ? detail : {
        ...detail,
        progress: {done: 2, total: 3},
        nodes: detail.nodes.map((node) => node.nodeId === 'n2' ? {...node, status: 'completed'}
          : node.nodeId === 'n3' ? {...node, status: 'running'} : node),
      });
    }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-graph] .wrg'), 'run graph');
  const graphRoot = host.querySelector('[data-wf-run-graph] .wrg');
  const nodeButtons = () => [...host.querySelectorAll('[data-wf-run-graph] [data-wrg-node]')];
  assert.deepEqual(nodeButtons().map((node) => node.querySelector('.wrg-node-title').textContent), ['定位', '实现', '验证']);
  // 旧顺序定义显式转成相邻步骤的顺序边，没有额外的推断依赖。
  assert.deepEqual([...host.querySelectorAll('[data-wf-run-graph] .wrg-dependency-edge')]
    .map((edge) => edge.dataset.wrgDependency).sort(), ['n1>n2', 'n2>n3']);

  // 点第二个节点：详情跟着换，图不重挂、选中不丢。
  nodeButtons()[1].click();
  await waitFor(() => /实现/.test(host.querySelector('[data-wf-run-node]').textContent), 'node detail');
  assert.equal(host.querySelector('[data-wf-run-graph] .wrg'), graphRoot);
  assert.equal(nodeButtons()[1].getAttribute('aria-pressed'), 'true');

  // 轮询只更新节点状态：同一个图根节点和选中项都在。
  await waitFor(() => nodeButtons()[1].dataset.status === 'completed', 'polled status', 400);
  assert.equal(host.querySelector('[data-wf-run-graph] .wrg'), graphRoot);
  assert.equal(nodeButtons()[1].getAttribute('aria-pressed'), 'true');
  window.close();
});

test('a one-way handoff without replyTo reaches the run graph and clears on refresh', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', 'handoff run', 'running');
  detail.nodes = [
    {nodeId: 'n1', ordinal: 1, title: 'locate', model: 'codex::m', status: 'completed'},
    {nodeId: 'n2', ordinal: 2, title: 'verify', model: 'codex::m', status: 'running'},
    {nodeId: 'n3', ordinal: 3, title: 'accept', model: 'codex::m', status: 'pending'},
  ];
  detail.progress = {done: 1, total: 3};
  detail.messages = [{
    id: 'msg-1', from: 'n1', to: 'n2',
    text: 'handoff one <b>literal</b>', createdAt: '2026-12-10T10:00:00Z',
  }];
  const refreshGate = deferred();
  const emptyGate = deferred();
  let detailReads = 0;
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) {
      detailReads++;
      if (detailReads === 1) return response(detail);
      if (detailReads === 2) return refreshGate.promise;
      if (detailReads === 3) return emptyGate.promise;
      return response({...detail, status: 'completed', messages: []});
    }
    throw Error('unexpected request ' + call.url);
  });

  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-graph] .wrg'), 'run graph');

  const graphRoot = host.querySelector('[data-wf-run-graph] .wrg');
  const pills = () => [...host.querySelectorAll('[data-wf-run-graph] .wrg-message-pill')];
  const edges = () => [...host.querySelectorAll('[data-wf-run-graph] .wrg-message-edge')];
  // The initial backend record has no replyTo. It is a one-way handoff, so the
  // graph must show exactly one message edge and must not invent a reverse one.
  await waitFor(() => pills().length === 1, 'initial handoff');
  assert.equal(edges().length, 1);
  pills()[0].click();
  const dialog = host.querySelector('[data-wf-run-graph] .wrg-dialog');
  assert.equal(dialog.open, true);
  assert.match(dialog.querySelector('.wrg-dialog-route').textContent, /locate \u2192 verify/);
  assert.match(dialog.textContent, /handoff one <b>literal<\/b>/);
  assert.equal(dialog.querySelector('b'), null);
  assert.equal(dialog.querySelectorAll('.wrg-message-meta span').length, 1);
  dialog.close();

  // Keep the user's zoom across a later message-bearing refresh.
  [...host.querySelectorAll('[data-wf-run-graph] .wrg-zoom-button')]
    .find((button) => button.textContent === '+').click();
  const transform = host.querySelector('[data-wf-run-graph] .wrg-scene').style.transform;
  host.querySelector('[data-wf-run-graph] [data-wrg-node="n2"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-graph] [data-wrg-node="n2"]').getAttribute('aria-pressed') === 'true', 'node selection');

  await waitFor(() => calls.filter((call) => call.url.includes('runId=run-fast')).length >= 2, 'refresh request');
  refreshGate.resolve(response({
    ...detail,
    messages: [
      detail.messages[0],
      {id: 'msg-2', from: 'n2', to: 'n3', text: 'handoff two', createdAt: '2026-12-10T10:01:00Z'},
    ],
  }));
  await waitFor(() => pills().length === 2, 'refreshed handoffs');
  assert.equal(host.querySelector('[data-wf-run-graph] .wrg'), graphRoot);
  assert.equal(host.querySelector('[data-wf-run-graph] .wrg-scene').style.transform, transform);
  assert.equal(host.querySelector('[data-wf-run-graph] [data-wrg-node="n2"]').getAttribute('aria-pressed'), 'true');
  assert.equal(edges().length, 2);

  // The original one-way handoff remains, and the later one is rendered.
  pills()[0].click();
  assert.match(dialog.textContent, /handoff one/);
  assert.match(dialog.querySelector('.wrg-dialog-route').textContent, /locate \u2192 verify/);
  dialog.close();
  pills()[1].click();
  assert.match(dialog.textContent, /handoff two/);
  assert.match(dialog.querySelector('.wrg-dialog-route').textContent, /verify \u2192 accept/);
  dialog.close();

  // The next poll reports an empty message list; stale edges must disappear.
  await new Promise((resolve) => setTimeout(resolve, 1550));
  await waitFor(() => calls.filter((call) => call.url.includes('runId=run-fast')).length >= 3, 'empty refresh request');
  emptyGate.resolve(response({
    ...detail,
    status: 'completed',
    progress: {done: 3, total: 3},
    nodes: detail.nodes.map((node) => ({...node, status: 'completed'})),
    messages: [],
  }));
  await waitFor(() => pills().length === 0, 'cleared handoffs');
  assert.equal(edges().length, 0);
  assert.equal(host.querySelectorAll('[data-wf-run-graph] .wrg-legend-item')[1].hidden, true);
  window.close();
});

test('the run detail answers progress, current actor and real messages on the first screen', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', '首屏检查', 'running');
  detail.nodes = [
    {nodeId: 'n1', ordinal: 1, title: '定位', model: 'pi::ecnu/ecnu-max', status: 'completed', output: ''},
    {nodeId: 'n2', ordinal: 2, title: '实现', model: 'zcode::deepseek', effort: 'high', status: 'running', output: '改了三个文件'},
    {nodeId: 'n3', ordinal: 3, title: '验证', model: 'codex::m', status: 'failed', error: '断言失败', output: ''},
  ];
  detail.progress = {done: 1, total: 3};
  detail.activeNodeId = 'n2';
  detail.messages = [{
    id: 'msg-1', from: 'n1', to: 'n2',
    text: '定位结果：Settings.kt:42', createdAt: '2026-12-10T10:00:00Z',
  }];
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) return response(detail);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-graph] .wrg'), 'run graph');

  const panel = host.querySelector('[data-wf-run-detail]');
  // 谁在做什么：当前步骤名与它自己的 Harness、模型、思考强度。
  const now = panel.querySelector('.wf-run-now').textContent;
  assert.match(now, /正在执行：实现/);
  assert.match(now, /ZCode/);
  assert.match(now, /deepseek/);
  assert.match(now, /high/);
  // 进度：1/3 与失败步数。
  assert.match(panel.querySelector('.wf-run-progress').textContent, /1\/3 步/);
  assert.match(panel.querySelector('.wf-run-progress').textContent, /1 步失败/);
  // 协作消息独立成块，直接可见：真实节点名 + 正文 + 时间。
  const messages = panel.querySelector('[data-wf-run-messages] .wf-collab');
  assert.ok(messages, 'collaboration messages');
  assert.match(messages.querySelector('.wf-collab-head').textContent, /协作消息/);
  assert.match(messages.querySelector('.wf-collab-head').textContent, /1 条/);
  assert.match(messages.textContent, /定位/);
  assert.match(messages.textContent, /实现/);
  assert.match(messages.textContent, /Settings\.kt:42/);
  assert.match(messages.querySelector('time').textContent, /12\/10/);
  window.close();
});

test('a run failure reason stays on the first screen instead of hiding in a node', async () => {
  const {window} = page();
  const detail = {...runDetail('run-fast', '失败运行', 'failed'), error: '步骤 2 上游返回 429', activeNodeId: ''};
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) return response(detail);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-graph] .wrg'), 'run graph');
  const panel = host.querySelector('[data-wf-run-detail]');
  assert.match(panel.querySelector('[data-wf-run-head]').textContent, /上游返回 429/);
  // 终态不再显示“正在执行”，也不编造当前步骤。
  assert.equal(panel.querySelector('.wf-run-now').textContent, '');
  window.close();
});

test('native phases default by activity and survive a same-run refresh', async () => {
  const {window} = page();
  let detail = nativeRun;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    if (call.url === '/api/workflows?limit=40') {
      return response({runs: [{id: 'dwf-1', name: '夜间优化', status: 'running', createdAt: 1764554400000}]});
    }
    if (call.url === '/api/workflows/dwf-1') return response(detail);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="native"]'), 'native tab');
  host.querySelector('[data-wf-view="native"]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-native-phase]').length === 3, 'native phases');

  const phase = (title) => [...host.querySelectorAll('[data-wf-native-phase]')]
    .find((element) => element.querySelector('summary strong')?.textContent === title);
  assert.equal(phase('规划').open, false);
  assert.equal(phase('实现').open, true);
  assert.equal(phase('验证').open, true);

  // 用户展开一个默认收起的阶段，再收起一个默认展开的阶段；刷新同一条
  // 运行不应把这两个决定改回默认值。
  const scroll = window.document.querySelector('#scroll');
  scroll.scrollTop = 120;
  phase('规划').querySelector('summary').click();
  phase('实现').querySelector('summary').click();
  detail = {
    ...nativeRun,
    progress: {done: 1, total: 3},
    nodes: nativeRun.nodes.map((node) => node.id === 2 ? {...node, status: 'completed'} : node),
  };
  host.querySelector('[data-wf-native-refresh]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-native-phase]').length === 3, 'refreshed phases');
  assert.equal(phase('规划').open, true);
  assert.equal(phase('实现').open, false);
  assert.equal(phase('验证').open, true);
  assert.equal(host.querySelector('[data-wf-native-run="dwf-1"]').getAttribute('aria-current'), 'true');
  assert.equal(scroll.scrollTop, 120);
  window.close();
});

test('switching away from the native run then back starts from that run default again', async () => {
  const {window} = page();
  let detail = nativeRun;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    if (call.url === '/api/workflows?limit=40') {
      return response({runs: [
        {id: 'dwf-1', name: '夜间优化', status: 'running', createdAt: 1764554400000},
        {id: 'dwf-2', name: '另一条', status: 'completed', createdAt: 1764554000000},
      ]});
    }
    if (call.url === '/api/workflows/dwf-1') return response(detail);
    if (call.url === '/api/workflows/dwf-2') return response({
      ...nativeRun, id: 'dwf-2', name: '另一条', status: 'completed', phases: ['收尾'],
      nodes: [{id: 9, kind: 'ask', phase: '收尾', status: 'completed', actor: '收尾者'}],
    });
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="native"]'), 'native tab');
  host.querySelector('[data-wf-view="native"]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-native-phase]').length === 3, 'native phases');
  const phase = (title) => [...host.querySelectorAll('[data-wf-native-phase]')]
    .find((element) => element.querySelector('summary strong')?.textContent === title);
  phase('规划').querySelector('summary').click();
  assert.equal(phase('规划').open, true);
  host.querySelector('[data-wf-native-run="dwf-2"]').click();
  await waitFor(() => phase('收尾'), 'second run');
  host.querySelector('[data-wf-native-run="dwf-1"]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-native-phase]').length === 3, 'first run again');
  // 展开状态按「运行 + 阶段」记：切走再切回，这条运行自己的选择还在。
  assert.equal(phase('规划').open, true);
  window.close();
});

test('the step draft survives selecting a run and coming back', async () => {
  const {window} = page();
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) return response(runDetail('run-fast', '快速运行'));
    if (call.url.includes('runId=run-slow')) return response(runDetail('run-slow', '慢速运行'));
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-step-title]'), 'step editor');
  const instruction = host.querySelector('[data-step-instruction]');
  instruction.value = '还没保存的改动';
  instruction.dispatchEvent(new window.Event('input', {bubbles: true}));
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /快速运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'run detail');
  // 切到运行记录再切回来，编辑器里未保存的字段还在。
  host.querySelector('[data-wf-view="studio"]').click();
  assert.equal(host.querySelector('[data-step-instruction]').value, '还没保存的改动');
  window.close();
});

test('a failed coordinator read is shown inside the planner and the page stays usable', async () => {
  const {window} = page();
  let chatReads = 0;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) {
      chatReads++;
      // 第一次读协调器就是 503：编排、运行记录和操作按钮都该照常出现。
      return chatReads === 1
        ? response({error: '协调器对话暂不可用'}, 503)
        : response({
          threadId: 'th-1', status: 'idle', plan: null, approvals: [],
          messages: [{role: 'user', text: '原来的需求'}, {role: 'assistant', text: '收到'}],
        });
    }
    if (call.url.includes('/runs?')) return response({runs: bootstrap.runs});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-chat-error]'), 'planner read error');
  assert.match(host.querySelector('[data-wf-chat-error]').textContent, /协调器对话暂不可用/);
  // 错误只落在协调器区：选择器、步骤、开始按钮都还在，没被整页错误替换。
  assert.ok(host.querySelector('[data-wf-picker]'));
  assert.equal(host.querySelectorAll('[data-wf-graph-step]').length, 3);
  assert.ok(host.querySelector('[data-wf-run]'));
  assert.equal(host.querySelector('[data-wf-reload]'), null);
  // 首次没读到对话时只显示局部错误，不冒充“还没有对话”。
  assert.doesNotMatch(host.querySelector('[data-wf-thread]').textContent, /还没有对话/);
  assert.equal(host.querySelectorAll('[data-wf-suggest]').length, 0);

  const textarea = host.querySelector('[data-wf-chat-form] textarea');
  textarea.value = '还没发出的草稿';
  host.querySelector('[data-wf-chat-retry]').click();
  // chatError 在重试发起时就清掉了，等到消息真正读回来才断言恢复。
  await waitFor(() => /原来的需求/.test(host.querySelector('[data-wf-thread]').textContent), 'coordinator recovered');
  assert.equal(host.querySelector('[data-wf-chat-error]'), null);
  // 重试只重读协调器，未发送的草稿还在输入框里。
  assert.equal(textarea.value, '还没发出的草稿');
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '');
  window.close();
});

test('a failed coordinator refresh keeps the loaded chat, draft, plan and runs', async () => {
  const {window} = page();
  let chatBroken = false;
  let chatReads = 0;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) {
      chatReads++;
      return chatBroken
        ? response({error: '协调器对话暂不可用'}, 503)
        : response({
          threadId: 'th-1', status: 'idle', plan: null,
          messages: [{role: 'user', text: '保留的需求'}, {role: 'assistant', text: chatReads > 1 ? '重试后读回' : '继续'}],
          approvals: [{id: 'ap-1', title: '确认修改', detail: ''}],
        });
    }
    if (call.url.includes('/runs?')) {
      return response({runs: [{id: 'run-1', status: 'completed', goal: '既有运行', createdAt: '2026-12-01T10:00:00Z'}]});
    }
    if (call.url.includes('runId=run-1')) return response(runDetail('run-1', '既有运行'));
    if (call.url.includes('workflows/approve')) return response({});
    if (call.url.includes('workflows/generate')) return response({error: '生成暂时失败'}, 503);
    if (call.url.includes('workflows/save')) return response({...threeSteps});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]')?.getAttribute('aria-pressed') === 'true', 'recent run view');
  host.querySelector('[data-wf-view="studio"]').click();
  await waitFor(() => host.querySelector('[data-wf-chat-approve]'), 'chat approval');
  const textarea = host.querySelector('[data-wf-chat-form] textarea');
  textarea.value = '还没发出的草稿';
  textarea.dispatchEvent(new window.Event('input', {bubbles: true}));

  // 批准时顺带重读协调器；这次读失败，页面不能因此清空。
  chatBroken = true;
  host.querySelector('[data-wf-chat-approve]').click();
  await waitFor(() => host.querySelector('[data-wf-chat-error]'), 'refresh error');
  assert.match(host.querySelector('[data-wf-thread]').textContent, /保留的需求/);
  assert.equal(textarea.value, '还没发出的草稿');
  assert.equal(host.querySelectorAll('[data-wf-graph-step]').length, 3);
  assert.match(host.querySelector('[data-wf-runs]').textContent, /既有运行/);
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-1');
  assert.equal(host.querySelector('[data-wf-view="studio"]').getAttribute('aria-pressed'), 'true');

  // 一次真实的提交错误留在反馈行；它和读错误不是一回事。
  host.querySelector('[data-wf-generate]').click();
  await waitFor(() => host.querySelector('[data-wf-chat-feedback]').textContent.includes('生成暂时失败'), 'generate failure');
  chatBroken = false;
  host.querySelector('[data-wf-chat-retry]').click();
  // 等真正读回来：点击瞬间 chatError 已清，不能拿它判断重试落地。
  await waitFor(() => /重试后读回/.test(host.querySelector('[data-wf-thread]').textContent), 'refresh recovered');
  assert.equal(host.querySelector('[data-wf-chat-error]'), null);
  // 重试成功只清读错误，提交失败仍要说给用户。
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '生成暂时失败');
  assert.match(host.querySelector('[data-wf-thread]').textContent, /保留的需求/);
  window.close();
});

test('retrying an active coordinator after a poll failure resumes updates', async () => {
  const {window} = page();
  const idle = {threadId: '', status: 'idle', messages: [], approvals: [], plan: null};
  let reads = 0;
  const {host} = await mount(window, ({url}) => {
    if (url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (url.includes('/runs?')) return response({runs: []});
    if (url.includes('workflows/save')) return response(threeSteps);
    if (url.includes('workflows/chat')) return response({threadId: 'th-current'});
    if (url.includes('/chat?')) {
      switch (++reads) {
        case 1: return response(idle);
        case 2: return response({error: '协调器读取失败'}, 503);
        case 3: return response({...idle, threadId: 'th-current', status: 'running'});
        default: return response({...idle, threadId: 'th-current', status: 'completed', messages: [{role: 'assistant', text: '轮询已恢复'}]});
      }
    }
    throw Error('unexpected request ' + url);
  });
  await waitFor(() => host.querySelector('[data-wf-chat-form]'), 'chat form');
  const form = host.querySelector('[data-wf-chat-form]');
  form.querySelector('textarea').value = '运行协调器';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => host.querySelector('[data-wf-chat-retry]'), 'poll failure', 1500);
  host.querySelector('[data-wf-chat-retry]').click();
  await waitFor(() => host.querySelector('[data-wf-thread]').textContent.includes('轮询已恢复'), 'resumed updates', 1500);
  assert.equal(host.querySelector('[data-wf-chat-error]'), null);
  window.close();
});

test('a failed bootstrap still replaces the page with the reload error', async () => {
  const {window} = page();
  let bootstraps = 0;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return ++bootstraps === 1 ? response({error: '网关暂不可用'}, 503) : response(threeStepBootstrap());
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-reload]'), 'page error');
  // bootstrap 失败没有可用的页面结构，仍是整页错误加重试。
  assert.match(host.querySelector('[data-wf-view-panel="studio"]').textContent, /网关暂不可用/);
  assert.equal(host.querySelector('[data-wf-picker]'), null);
  assert.equal(host.querySelector('[data-wf-chat-error]'), null);
  assert.equal(host.querySelector('[data-wf-chat-retry]'), null);

  host.querySelector('[data-wf-reload]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'page recovered');
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-1');
  window.close();
});

// 应用计划的夹具：协调器已经给出两步计划，聊天里已有草稿内容。
const appliedPlan = {
  version: 1, title: '演示工作流', goal: '',
  steps: [
    {id: 's1', title: '第一步', instruction: '做第一件事', acceptance: '', model: 'codex::m', effort: ''},
    {id: 's9', title: '第二步', instruction: '做第二件事', acceptance: '', model: 'codex::m', effort: ''},
  ],
};

function planChat() {
  return {
    threadId: 'th-1', status: 'idle', approvals: [], plan: appliedPlan,
    messages: [{role: 'user', text: '拆成两步'}, {role: 'assistant', text: '计划已生成'}],
  };
}

test('a double-clicked apply sends one request and keeps the draft typed during the wait', async () => {
  const {window} = page();
  const applyGate = deferred();
  const applied = [];
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response(planChat());
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/apply')) { applied.push(call.body); return applyGate.promise; }
    if (call.url.includes('workflows/save')) return response({...threeSteps});
    if (call.url.includes('runs/start')) return response({id: 'run-x', status: 'running', nodes: [], progress: {done: 0, total: 2}, approvals: []});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-apply]')?.hidden === false, 'apply button');

  const apply = host.querySelector('[data-wf-apply]');
  apply.click();
  // 第二次用派发事件绕开 disabled 属性，直接验证提交锁本身。
  apply.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  await waitFor(() => applied.length === 1, 'apply request');
  assert.equal(apply.disabled, true);
  assert.equal(apply.textContent, '应用中…');

  // 应用在途时保存和开始不能拿页面上的旧定义再提交一次。
  host.querySelector('[data-wf-save]').dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  host.querySelector('[data-wf-run]').dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  // 等待期间用户继续编辑协调器输入：回执落地后应保留这份最新稿。
  const textarea = host.querySelector('[data-wf-chat-form] textarea');
  textarea.value = '等待期间补充的要求';
  textarea.dispatchEvent(new window.Event('input', {bubbles: true}));
  for (let index = 0; index < 5; index++) await tick();
  assert.equal(applied.length, 1);
  assert.equal(calls.some((call) => call.url.includes('workflows/save')), false);
  assert.equal(calls.some((call) => call.url.includes('runs/start')), false);

  applyGate.resolve(response({...threeSteps, definition: appliedPlan}));
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 2, 'applied steps');
  // 回执只更新定义，输入框里的最新草稿还在。
  assert.equal(host.querySelector('[data-wf-chat-form] textarea').value, '等待期间补充的要求');
  assert.equal(host.querySelector('[data-wf-apply]').disabled, false);
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].definition.steps.map((step) => step.id), ['s1', 's9']);
  window.close();
});

test('a failed apply unlocks and keeps the draft, and the next click applies again', async () => {
  const {window} = page();
  const applied = [];
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response(planChat());
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/apply')) {
      applied.push(call.body);
      return applied.length === 1
        ? response({error: '应用暂时失败'}, 503)
        : response({...threeSteps, definition: appliedPlan});
    }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-apply]')?.hidden === false, 'apply button');
  const textarea = host.querySelector('[data-wf-chat-form] textarea');
  textarea.value = '还没发出的草稿';
  textarea.dispatchEvent(new window.Event('input', {bubbles: true}));

  host.querySelector('[data-wf-apply]').click();
  await waitFor(() => host.querySelector('[data-wf-feedback]').textContent.includes('应用暂时失败'), 'apply failure');
  // 失败不重绘：还是同一个输入框，稿子还在，按钮重新可用。
  assert.equal(host.querySelector('[data-wf-chat-form] textarea'), textarea);
  assert.equal(textarea.value, '还没发出的草稿');
  assert.equal(host.querySelector('[data-wf-apply]').disabled, false);
  assert.equal(host.querySelectorAll('[data-wf-graph-step]').length, 3);
  assert.equal(calls.filter((call) => call.url.includes('workflows/apply')).length, 1);

  host.querySelector('[data-wf-apply]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 2, 'second apply');
  assert.equal(applied.length, 2);
  assert.equal(host.querySelector('[data-wf-chat-form] textarea').value, '还没发出的草稿');
  window.close();
});

function createBootstrap() {
  return {
    ...threeStepBootstrap(),
    // 目录里暂时只有 codex：新建页会显示“模型目录正在重连”的提示。
    models: [{id: 'codex::m', label: '模型 M', harness: 'codex', efforts: ['low'], defaultEffort: 'low'}],
  };
}

function createHandler({catalog} = {}) {
  const calls = [];
  return {
    calls,
    handler: (call) => {
      calls.push(call);
      if (call.url.includes('/bootstrap')) return response(createBootstrap());
      if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
      if (call.url.includes('/runs?')) return response({runs: []});
      if (call.url.includes('catalog?refresh=1')) {
        return catalog ? catalog(call) : response({
          models: [
            {id: 'codex::m', label: '模型 M', harness: 'codex', efforts: ['low', 'high'], defaultEffort: 'high'},
            {id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'},
            {id: 'antigravity::gemini', label: 'Gemini', harness: 'antigravity', efforts: [], defaultEffort: ''},
          ],
          defaults: {coordinator: {id: 'antigravity::gemini'}, executor: {id: 'zcode::ecnu-max'}},
        });
      }
      throw Error('unexpected request ' + call.url);
    },
  };
}

// 从工作流页进入新建页：目录读取的用例都从这张表单开始。
async function openCreatePage(host) {
  await waitFor(() => host.querySelector('[data-wf-new]'), 'new workflow button');
  host.querySelector('[data-wf-new]').click();
  await waitFor(() => host.querySelector('[data-wf-create-form]'), 'create form');
}

test('re-reading the model catalog updates only the create form options', async () => {
  const {window} = page();
  const catalogGate = deferred();
  const {calls, handler} = createHandler({catalog: () => catalogGate.promise});
  const {host} = await mount(window, handler);
  await openCreatePage(host);

  const form = host.querySelector('[data-wf-create-form]');
  const field = (name) => form.querySelector('[name="' + name + '"]');
  field('title').value = '用户起的名字';
  field('permission').value = 'full';
  field('coordinatorModel').value = 'codex::m';
  field('coordinatorEffort').value = 'low';

  host.querySelector('[data-wf-refresh-catalog]').click();
  await waitFor(() => calls.some((call) => call.url.includes('catalog?refresh=1')), 'catalog request');
  // 在途时按钮锁住，连点不再叠一条目录请求。
  const button = host.querySelector('[data-wf-refresh-catalog]');
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '读取中…');
  button.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  for (let index = 0; index < 3; index++) await tick();
  assert.equal(calls.filter((call) => call.url.includes('catalog?refresh=1')).length, 1);
  // 等待期间用户继续编辑名称。
  field('title').value = '等待期间改的名字';

  catalogGate.resolve(response({
    models: [
      {id: 'codex::m', label: '模型 M', harness: 'codex', efforts: ['low', 'high'], defaultEffort: 'high'},
      {id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'},
      {id: 'antigravity::gemini', label: 'Gemini', harness: 'antigravity', efforts: [], defaultEffort: ''},
    ],
    defaults: {coordinator: {id: 'antigravity::gemini'}, executor: {id: 'zcode::ecnu-max'}},
  }));
  await waitFor(() => !host.querySelector('[data-wf-refresh-catalog]').disabled, 'catalog settled');

  // 同一张表单：名称、权限、已选模型和档位都没被默认值覆盖。
  assert.equal(host.querySelector('[data-wf-create-form]'), form);
  assert.equal(field('title').value, '等待期间改的名字');
  assert.equal(field('permission').value, 'full');
  assert.equal(field('coordinatorModel').value, 'codex::m');
  assert.equal(field('coordinatorEffort').value, 'low');
  // 选项本身换成了新目录：AGY 进来了，提示消失；档位按新目录展开。
  // 分组顺序沿用 modelOptions 的 harness 排序（AGY、ZCode、Codex）。
  assert.deepEqual([...field('coordinatorModel').options].map((option) => option.value),
    ['antigravity::gemini', 'zcode::ecnu-max', 'codex::m']);
  assert.deepEqual([...field('coordinatorEffort').options].map((option) => option.value), ['', 'low', 'high']);
  assert.equal(host.querySelector('[data-wf-create-catalog-notice]').hidden, true);
  // 执行侧用户没动过，但已选值仍可用，就保持原样而不是跳到新默认。
  assert.equal(field('executorModel').value, 'codex::m');
  assert.equal(field('executorEffort').value, '');
  window.close();
});

test('a model missing from the refreshed catalog keeps its selected value', async () => {
  const {window} = page();
  const {handler} = createHandler({catalog: () => response({
    // 刷新后客户端选中的 codex 暂时掉线：只剩 AGY。
    models: [{id: 'antigravity::gemini', label: 'Gemini', harness: 'antigravity', efforts: [], defaultEffort: ''}],
    defaults: {coordinator: {id: 'antigravity::gemini'}, executor: {id: 'antigravity::gemini'}},
  })});
  const {host} = await mount(window, handler);
  await openCreatePage(host);
  const form = host.querySelector('[data-wf-create-form]');
  const field = (name) => form.querySelector('[name="' + name + '"]');
  field('coordinatorModel').value = 'codex::m';
  field('coordinatorEffort').value = 'low';

  host.querySelector('[data-wf-refresh-catalog]').click();
  await waitFor(() => !host.querySelector('[data-wf-refresh-catalog]').disabled, 'catalog settled');
  // 不可用的旧选择保留成显式选项，不静默换成 AGY。
  assert.equal(field('coordinatorModel').value, 'codex::m');
  assert.match(field('coordinatorModel').selectedOptions[0].textContent, /当前配置/);
  assert.equal(field('coordinatorEffort').value, 'low');
  assert.match(field('coordinatorEffort').selectedOptions[0].textContent, /当前配置/);
  window.close();
});

test('the recovered catalog populates a create form that had no model choices', async () => {
  const {window} = page();
  const {handler} = createHandler();
  const {host} = await mount(window, (call) => call.url.includes('/bootstrap')
    ? response({...createBootstrap(), models: [], defaults: null})
    : handler(call));
  await openCreatePage(host);
  const form = host.querySelector('[data-wf-create-form]');
  assert.equal(form.elements.coordinatorModel.value, '');
  form.elements.title.value = '目录恢复后的名称';
  host.querySelector('[data-wf-refresh-catalog]').click();
  await waitFor(() => !host.querySelector('[data-wf-refresh-catalog]').disabled, 'catalog settled');
  assert.equal(form.elements.coordinatorModel.value, 'antigravity::gemini');
  assert.equal(form.elements.executorModel.value, 'zcode::ecnu-max');
  assert.equal(form.elements.executorEffort.value, 'high');
  assert.equal(form.elements.title.value, '目录恢复后的名称');
  window.close();
});

test('a catalog read that lands after leaving the create page changes nothing', async () => {
  const {window} = page();
  const catalogGate = deferred();
  const {calls, handler} = createHandler({catalog: () => catalogGate.promise});
  const {host} = await mount(window, handler);
  await openCreatePage(host);
  host.querySelector('[data-wf-refresh-catalog]').click();
  await waitFor(() => calls.some((call) => call.url.includes('catalog?refresh=1')), 'catalog request');

  // 取消新建：回到工作流页面。
  host.querySelector('[data-wf-cancel-create]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'back to workflow');
  const before = host.querySelector('[data-wf-plan-summary]').textContent;

  catalogGate.resolve(response({
    models: [{id: 'antigravity::gemini', label: 'Gemini', harness: 'antigravity', efforts: [], defaultEffort: ''}],
    defaults: {coordinator: {id: 'antigravity::gemini'}, executor: {id: 'antigravity::gemini'}},
  }));
  for (let index = 0; index < 8; index++) await tick();
  // 旧目录既不能把页面切回新建，也不能改当前工作流的页面。
  assert.equal(host.querySelector('[data-wf-create-form]'), null);
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-1');
  assert.equal(host.querySelector('[data-wf-plan-summary]').textContent, before);
  window.close();
});

test('a failed catalog read keeps the create form and re-enables the button', async () => {
  const {window} = page();
  const {handler} = createHandler({catalog: () => response({error: '模型目录读取失败'}, 503)});
  const {host} = await mount(window, handler);
  await openCreatePage(host);
  const form = host.querySelector('[data-wf-create-form]');
  const title = form.querySelector('[name="title"]');
  title.value = '保留的名字';
  form.querySelector('[name="permission"]').value = 'full';

  host.querySelector('[data-wf-refresh-catalog]').click();
  await waitFor(() => host.querySelector('[data-wf-create-feedback]').textContent.includes('模型目录读取失败'), 'catalog failure');
  // 失败只写反馈行：表单、稿子和按钮都回到可用状态。
  assert.equal(host.querySelector('[data-wf-create-form]'), form);
  assert.equal(title.value, '保留的名字');
  assert.equal(form.querySelector('[name="permission"]').value, 'full');
  const button = host.querySelector('[data-wf-refresh-catalog]');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '重新读取模型');
  window.close();
});

test('a late create receipt cannot pull the page back after leaving the create form', async () => {
  const {window} = page();
  const createGate = deferred();
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/new')) return createGate.promise;
    throw Error('unexpected request ' + call.url);
  });
  await openCreatePage(host);
  const form = host.querySelector('[data-wf-create-form]');
  form.querySelector('[name="title"]').value = '会迟到的新流';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => calls.some((call) => call.url.includes('workflows/new')), 'create request');

  // 提交在途时用户点取消回到 wf-1。
  host.querySelector('[data-wf-cancel-create]').click();
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'back to workflow');
  const before = host.querySelector('.wf-header h1').textContent;

  createGate.resolve(response({...threeSteps, id: 'wf-created', title: '会迟到的新流'}));
  for (let index = 0; index < 8; index++) await tick();
  // 迟到成功不重开新建流、不改当前页面；记录留给正常列表刷新。
  assert.match(host.querySelector('.wf-header h1').textContent, new RegExp(before.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-1');
  assert.equal(host.querySelector('[data-wf-create-form]'), null);
  assert.equal(calls.filter((call) => call.url.includes('workflows/new')).length, 1);
  assert.equal(calls.some((call) => call.url.includes('workflowId=wf-created')), false);
  window.close();
});

test('a create form sends once while in flight and failing keeps the input retryable', async () => {
  const {window} = page();
  const createGate = deferred();
  const created = [];
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/new')) {
      created.push(call.body);
      // 第一次失败，第二次成功。
      return created.length === 1 ? createGate.promise : response({...threeSteps, id: 'wf-made', title: '重试成功'});
    }
    throw Error('unexpected request ' + call.url);
  });
  await openCreatePage(host);
  const form = host.querySelector('[data-wf-create-form]');
  form.querySelector('[name="title"]').value = '要创建的名字';
  form.querySelector('[name="permission"]').value = 'full';
  const submit = form.querySelector('button[type="submit"]');

  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  // 第二次用派发事件绕开 disabled 属性，验证在途锁本身。
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => created.length === 1, 'create request');
  for (let index = 0; index < 5; index++) await tick();
  assert.equal(created.length, 1);
  assert.equal(submit.disabled, true);

  createGate.resolve(response({error: '创建暂时失败'}, 503));
  await waitFor(() => form.querySelector('[data-wf-create-feedback]').textContent.includes('创建暂时失败'), 'create failure');
  // 失败留在当前表单：输入还在，按钮解锁可以重试。
  assert.equal(host.querySelector('[data-wf-create-form]'), form);
  assert.equal(form.querySelector('[name="title"]').value, '要创建的名字');
  assert.equal(form.querySelector('[name="permission"]').value, 'full');
  assert.equal(submit.disabled, false);

  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => created.length === 2, 'retry request');
  await waitFor(() => calls.some((call) => call.url.includes('workflowId=wf-made')), 'opened created workflow');
  assert.equal(created[1].title, '要创建的名字');
  assert.equal(created[1].permission, 'full');
  window.close();
});

const refreshedCatalog = {
  models: [
    {id: 'codex::m', label: '模型 M', harness: 'codex', efforts: ['low', 'high'], defaultEffort: 'high'},
    {id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'},
  ],
  defaults: {coordinator: {id: 'zcode::ecnu-max'}, executor: {id: 'zcode::ecnu-max'}},
};

test('refreshing models on an existing workflow updates options without touching drafts', async () => {
  const {window} = page();
  const {host, calls} = await mount(window, (call) => {
    // 已有协调器会话：threadId 非空，模型选择应保持禁用。
    if (call.url.includes('/bootstrap')) {
      return response(threeStepBootstrap({coordinator: {model: 'codex::m', effort: '', threadId: 'th-live'}}));
    }
    if (call.url.includes('/chat?')) {
      return response({
        threadId: 'th-live', status: 'idle', plan: null, approvals: [],
        messages: [{role: 'user', text: '既有需求'}, {role: 'assistant', text: '继续'}],
      });
    }
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('catalog?refresh=1')) return response(refreshedCatalog);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'studio');

  // 协调器草稿、步骤草稿、选中步骤和权限都带上用户改动。
  const chatDraft = host.querySelector('[data-wf-chat-form] textarea');
  chatDraft.value = '还没发出的协调器草稿';
  host.querySelector('[data-wf-graph-step="s2"]').click();
  const stepCard = () => host.querySelector('[data-step-id="s2"]');
  const stepDraft = stepCard().querySelector('[data-step-instruction]');
  stepDraft.value = '用户改过的第二步';
  stepDraft.dispatchEvent(new window.Event('input', {bubbles: true}));
  host.querySelector('[data-wf-permission]').value = 'full';
  const bootstraps = calls.filter((call) => call.url.includes('/bootstrap')).length;

  host.querySelector('[data-wf-refresh-models]').click();
  const button = host.querySelector('[data-wf-refresh-models]');
  await waitFor(() => calls.some((call) => call.url.includes('catalog?refresh=1')), 'catalog refresh');
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '读取中…');
  // 在途连点不会再发一条。
  button.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  await waitFor(() => button.disabled === false, 'catalog settled');

  // 走的是目录 GET，不是第二次 bootstrap。
  assert.equal(calls.filter((call) => call.url.includes('catalog?refresh=1')).length, 1);
  assert.equal(calls.filter((call) => call.url.includes('/bootstrap')).length, bootstraps);
  assert.equal(button.textContent, '刷新模型');

  // 草稿、选中步骤、权限都还在，步骤没有回到服务器旧指令。
  assert.equal(host.querySelector('[data-wf-chat-form] textarea').value, '还没发出的协调器草稿');
  assert.equal(stepCard().querySelector('[data-step-instruction]').value, '用户改过的第二步');
  assert.equal(stepCard().hidden, false);
  assert.equal(host.querySelector('[data-wf-graph-step="s2"]').getAttribute('aria-pressed'), 'true');
  assert.equal(host.querySelector('[data-wf-permission]').value, 'full');

  // 协调器有会话：模型仍禁用，当前选择保留；档位按新目录展开。
  const coordinatorModel = host.querySelector('[data-wf-coordinator-model]');
  assert.equal(coordinatorModel.disabled, true);
  assert.equal(coordinatorModel.value, 'codex::m');
  assert.deepEqual([...host.querySelector('[data-wf-executor-effort]').options].map((option) => option.value), ['', 'low', 'high']);
  // 托盘和计数跟着新目录走。
  assert.ok(host.querySelector('[data-wf-chip="zcode::ecnu-max"]'));
  assert.match(host.querySelector('[data-wf-tray-wrap] summary small').textContent, /^2 个可用/);
  window.close();
});

test('a model that dropped out of the refreshed catalog keeps its label', async () => {
  const {window} = page();
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    // 刷新后 codex 掉线，只剩 ZCode。
    if (call.url.includes('catalog?refresh=1')) {
      return response({
        models: [{id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'}],
        defaults: {coordinator: {id: 'zcode::ecnu-max'}, executor: {id: 'zcode::ecnu-max'}},
      });
    }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-refresh-models]'), 'refresh button');
  host.querySelector('[data-wf-refresh-models]').click();
  await waitFor(() => host.querySelector('[data-wf-refresh-models]').disabled === false, 'catalog settled');
  // 掉线模型保留显式标识，不静默换成目录里的第一个。
  const model = host.querySelector('[data-wf-executor-model]');
  assert.equal(model.value, 'codex::m');
  assert.match(model.selectedOptions[0].textContent, /当前配置/);
  window.close();
});

test('a catalog receipt that lands after switching workflows changes nothing', async () => {
  const {window} = page();
  const catalogGate = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap(), workflows: [{...threeSteps}, {...other}], runs: []});
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('catalog?refresh=1')) return catalogGate.promise;
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-refresh-models]'), 'refresh button');
  host.querySelector('[data-wf-refresh-models]').click();
  await waitFor(() => calls.some((call) => call.url.includes('catalog?refresh=1')), 'catalog request');

  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');
  const before = host.querySelector('[data-wf-plan-summary]').textContent;

  catalogGate.resolve(response(refreshedCatalog));
  for (let index = 0; index < 8; index++) await tick();
  // 旧流的目录回执不碰新流：不切页、不改托盘、不改选择器。
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-2');
  assert.equal(host.querySelector('[data-wf-plan-summary]').textContent, before);
  assert.equal(host.querySelector('[data-wf-chip="zcode::ecnu-max"]'), null);
  assert.equal(host.querySelector('[data-wf-refresh-models]').disabled, false);
  window.close();
});

test('a failed model refresh reports near the settings and stays retryable', async () => {
  const {window} = page();
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('catalog?refresh=1')) return response({error: '模型目录暂不可用'}, 503);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-refresh-models]'), 'refresh button');
  const instruction = host.querySelector('[data-step-id="s1"] [data-step-instruction]');
  instruction.value = '还没保存的步骤改动';

  host.querySelector('[data-wf-refresh-models]').click();
  await waitFor(() => host.querySelector('[data-wf-feedback]').textContent.includes('模型目录暂不可用'), 'refresh failure');
  // 错误落在编排区的设置反馈行，编辑内容和按钮都还在。
  assert.equal(host.querySelector('[data-step-id="s1"] [data-step-instruction]').value, '还没保存的步骤改动');
  const button = host.querySelector('[data-wf-refresh-models]');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '刷新模型');
  window.close();
});

test('a late reset receipt cannot pull the picker back to the workflow that started it', async () => {
  const {window} = page();
  window.confirm = () => true;
  const resetGate = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流',
    coordinator: {model: 'codex::m', effort: '', threadId: 'th-two'}};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap({coordinator: {model: 'codex::m', effort: '', threadId: 'th-one'}}),
          workflows: [{...threeSteps}, {...other}], runs: []});
    }
    if (call.url.includes('/chat?')) {
      return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    }
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/reset-chat')) return resetGate.promise;
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-reset-chat]')?.hidden === false, 'reset button');

  // 用户改过步骤和协调器输入，重置只该重启规划会话，不该动这些。
  const chatDraft = host.querySelector('[data-wf-chat-form] textarea');
  chatDraft.value = '还没发出的协调器草稿';
  host.querySelector('[data-wf-graph-step="s2"]').click();
  const stepDraft = host.querySelector('[data-step-id="s2"] [data-step-instruction]');
  stepDraft.value = '用户改过的第二步';
  host.querySelector('[data-wf-permission]').value = 'full';

  host.querySelector('[data-wf-reset-chat]').click();
  await waitFor(() => calls.some((call) => call.url.includes('workflows/reset-chat')), 'reset request');
  const before = calls.filter((call) => call.url.includes('workflows/reset-chat')).length;

  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');

  resetGate.resolve(response({...threeSteps, coordinator: {model: 'codex::m', effort: '', threadId: ''}}));
  for (let index = 0; index < 8; index++) await tick();
  // 迟到回执不改新页：不跳回 wf-1、不改标题、不重开模型选择。
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-2');
  assert.match(host.querySelector('.wf-header h1').textContent, /另一条工作流/);
  assert.equal(host.querySelector('[data-wf-coordinator-model]').disabled, true);
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '');
  assert.equal(calls.filter((call) => call.url.includes('workflows/reset-chat')).length, before);
  window.close();
});

test('a reset keeps drafts, selection and permission on the same page', async () => {
  const {window} = page();
  let confirmations = 0;
  window.confirm = () => { confirmations++; return true; };
  const resets = [];
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(threeStepBootstrap({coordinator: {model: 'codex::m', effort: '', threadId: 'th-live'}}));
    }
    if (call.url.includes('/chat?')) {
      return response({threadId: resets.length ? '' : 'th-live', status: 'idle',
        messages: resets.length ? [] : [{role: 'user', text: '旧对话'}], approvals: [], plan: null});
    }
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/reset-chat')) {
      resets.push(call.body);
      return response({...threeSteps, coordinator: {model: 'codex::m', effort: '', threadId: ''}});
    }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-reset-chat]')?.hidden === false, 'reset button');

  const chatDraft = host.querySelector('[data-wf-chat-form] textarea');
  chatDraft.value = '还没发出的协调器草稿';
  host.querySelector('[data-wf-graph-step="s3"]').click();
  const stepCard = () => host.querySelector('[data-step-id="s3"]');
  stepCard().querySelector('[data-step-instruction]').value = '第三步的草稿';
  host.querySelector('[data-wf-permission]').value = 'full';

  // 同一条流连点：第二次由派发事件绕开 disabled，验证提交锁本身。
  const reset = host.querySelector('[data-wf-reset-chat]');
  reset.click();
  reset.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  await waitFor(() => resets.length === 1, 'single reset');
  for (let index = 0; index < 5; index++) await tick();
  assert.equal(resets.length, 1);
  assert.equal(confirmations, 1);
  assert.equal(resets[0].workflowId, 'wf-1');

  await waitFor(() => host.querySelector('[data-wf-reset-chat]').hidden === true, 'session cleared');
  // 只重启规划会话：输入草稿、步骤草稿、选中步和权限都留着。
  assert.equal(host.querySelector('[data-wf-chat-form] textarea').value, '还没发出的协调器草稿');
  assert.equal(stepCard().querySelector('[data-step-instruction]').value, '第三步的草稿');
  assert.equal(stepCard().hidden, false);
  assert.equal(host.querySelector('[data-wf-graph-step="s3"]').getAttribute('aria-pressed'), 'true');
  assert.equal(host.querySelector('[data-wf-permission]').value, 'full');
  // 会话清掉后模型选择重新可用。
  assert.equal(host.querySelector('[data-wf-coordinator-model]').disabled, false);
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '已重置规划会话。');
  assert.doesNotMatch(host.querySelector('[data-wf-thread]').textContent, /旧对话/);
  window.close();
});

function threeStepBootstrap(extraWorkflow = {}) {
  return {
    ...bootstrap,
    workflow: {...threeSteps, ...extraWorkflow},
    workflows: [{...threeSteps, ...extraWorkflow}],
  };
}

function studioHandler(extraWorkflow = {}, saved = []) {
  return (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap(extraWorkflow));
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/save')) { saved.push(call.body); return response({...threeSteps, ...extraWorkflow}); }
    throw Error('unexpected request ' + call.url);
  };
}

test('desktop can reorder steps by dragging the graph nodes', async () => {
  const {window} = page();
  const {host, calls} = await mount(window, studioHandler());
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'graph nodes');

  const graphNodes = () => [...host.querySelectorAll('[data-wf-graph-step]')].map((node) => node.dataset.wfGraphStep);
  assert.deepEqual(graphNodes(), ['s1', 's2', 's3']);
  // 桌面拖柄在图节点上，单张编辑卡里不再有无效拖柄。
  assert.equal(host.querySelectorAll('[data-step-id] .wf-drag').length, 0);

  const transfer = fakeDataTransfer();
  const source = host.querySelector('[data-wf-graph-item="s3"]');
  source.dispatchEvent(dragEvent(window, 'dragstart', {transfer}));
  // 落点按整张节点（li）的矩形判断，所以 rect 设在 li 上。
  const target = placeElement(host.querySelector('[data-wf-graph-item="s1"]'), {top: 100});
  // 落在目标上半段 => 插到它前面。
  target.querySelector('[data-wf-graph-step="s1"]').dispatchEvent(dragEvent(window, 'dragover', {transfer, clientY: 110}));
  target.querySelector('[data-wf-graph-step="s1"]').dispatchEvent(dragEvent(window, 'drop', {transfer, clientY: 110}));
  source.dispatchEvent(dragEvent(window, 'dragend', {transfer}));
  await tick();

  // 拖到 s1 上半段 => 插到它前面；DOM 顺序、图顺序、编号一起变。
  assert.deepEqual(graphNodes(), ['s3', 's1', 's2']);
  assert.deepEqual([...host.querySelectorAll('[data-step-id]')].map((card) => card.dataset.stepId), ['s3', 's1', 's2']);
  assert.deepEqual([...host.querySelectorAll('.wf-step-no')].map((node) => node.textContent), ['01', '02', '03']);
  // 拖动的节点仍处选中，编辑器跟着它走。
  assert.equal(host.querySelector('[data-wf-graph-step="s3"]').getAttribute('aria-pressed'), 'true');
  assert.equal(host.querySelector('[data-step-id="s3"]').hidden, false);
  assert.equal(host.querySelectorAll('[data-step-id]:not([hidden])').length, 1);

  host.querySelector('[data-wf-save]').click();
  await waitFor(() => calls.some((call) => call.url.includes('workflows/save') && call.body?.definition), 'save request');
  const definition = calls.filter((call) => call.url.includes('workflows/save') && call.body?.definition).at(-1).body.definition;
  assert.deepEqual(definition.steps.map((step) => step.id), ['s3', 's1', 's2']);
  window.close();
});

test('move buttons stay in step with the graph and disable at the ends', async () => {
  const {window} = page();
  const saved = [];
  const {host} = await mount(window, studioHandler({}, saved));
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'graph nodes');

  const graphNodes = () => [...host.querySelectorAll('[data-wf-graph-step]')].map((node) => node.dataset.wfGraphStep);
  const selectedCard = () => host.querySelector('[data-step-id]:not([hidden])');
  const up = () => selectedCard().querySelector('[data-wf-step-up]');
  const down = () => selectedCard().querySelector('[data-wf-step-down]');

  // 首步：上移禁用；末步：下移禁用。
  host.querySelector('[data-wf-graph-step="s1"]').click();
  assert.equal(up().disabled, true);
  assert.equal(down().disabled, false);
  host.querySelector('[data-wf-graph-step="s3"]').click();
  assert.equal(up().disabled, false);
  assert.equal(down().disabled, true);

  // 用键盘可用的原生按钮下移首步。
  host.querySelector('[data-wf-graph-step="s1"]').click();
  down().click();
  await tick();
  assert.deepEqual(graphNodes(), ['s2', 's1', 's3']);
  assert.equal(host.querySelector('[data-wf-graph-step="s1"]').getAttribute('aria-pressed'), 'true');
  assert.equal(selectedCard().dataset.stepId, 's1');

  // 上移回原位，编号与图保持同步。
  up().click();
  await tick();
  assert.deepEqual(graphNodes(), ['s1', 's2', 's3']);
  assert.deepEqual([...host.querySelectorAll('.wf-step-no')].map((node) => node.textContent), ['01', '02', '03']);
  window.close();
});

test('reordering keeps every step draft and saves the graph order', async () => {
  const {window} = page();
  const saved = [];
  const {host, calls} = await mount(window, studioHandler({}, saved));
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'graph nodes');

  // 在三个编辑器里都留下未保存内容（一次只有一张可见卡，但数据都在 DOM 上）。
  for (const [id, text] of [['s1', '草稿一'], ['s2', '草稿二'], ['s3', '草稿三']]) {
    host.querySelector(`[data-wf-graph-step="${id}"]`).click();
    const field = host.querySelector(`[data-step-id="${id}"] [data-step-instruction]`);
    field.value = text;
    field.dispatchEvent(new window.Event('input', {bubbles: true}));
  }

  const transfer = fakeDataTransfer();
  const source = host.querySelector('[data-wf-graph-item="s2"]');
  source.dispatchEvent(dragEvent(window, 'dragstart', {transfer}));
  const target = placeElement(host.querySelector('[data-wf-graph-item="s3"]'), {top: 200});
  // 落在 s3 上半段 => 插到它前面，顺序不变；再用按钮把它推到最后。
  target.querySelector('[data-wf-graph-step="s3"]').dispatchEvent(dragEvent(window, 'dragover', {transfer, clientY: 210}));
  target.querySelector('[data-wf-graph-step="s3"]').dispatchEvent(dragEvent(window, 'drop', {transfer, clientY: 210}));
  source.dispatchEvent(dragEvent(window, 'dragend', {transfer}));
  await tick();
  // 拖 s2 到 s3 前面，顺序不变；再用按钮把它推到最后。
  assert.deepEqual([...host.querySelectorAll('[data-wf-graph-step]')].map((node) => node.dataset.wfGraphStep), ['s1', 's2', 's3']);
  host.querySelector('[data-wf-graph-step="s2"]').click();
  host.querySelector('[data-step-id="s2"] [data-wf-step-down]').click();
  await tick();

  const instructions = [...host.querySelectorAll('[data-step-id]')].map((card) => [card.dataset.stepId, card.querySelector('[data-step-instruction]').value]);
  assert.deepEqual(instructions, [['s1', '草稿一'], ['s3', '草稿三'], ['s2', '草稿二']]);

  host.querySelector('[data-wf-save]').click();
  await waitFor(() => calls.some((call) => call.url.includes('workflows/save') && call.body?.definition), 'save request');
  const payload = calls.filter((call) => call.url.includes('workflows/save') && call.body?.definition).at(-1).body.definition;
  assert.deepEqual(payload.steps.map((step) => [step.id, step.instruction]), [['s1', '草稿一'], ['s3', '草稿三'], ['s2', '草稿二']]);
  window.close();
});

test('double-clicking start sends one combined save and one run start', async () => {
  const {window} = page();
  const saveGate = deferred();
  const saves = [];
  const starts = [];
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('runs/start')) { starts.push(call.body); return response({id: 'run-new', status: 'running', goal: '', nodes: [], progress: {done: 0, total: 3}, approvals: []}); }
    if (call.url.includes('runs/detail')) return response({id: 'run-new', status: 'completed', goal: '', nodes: [], progress: {done: 3, total: 3}, approvals: []});
    if (call.url.includes('workflows/save')) { saves.push(call.body); return saveGate.promise; }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-run]'), 'run button');
  const start = host.querySelector('[data-wf-run]');
  // 第一次是真实点击；第二次用派发事件绕开 disabled 属性，直接验证提交锁本身。
  start.click();
  start.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
  await waitFor(() => saves.length === 1, 'combined save');
  assert.equal(start.disabled, true);
  assert.equal(start.textContent, '保存中…');
  for (let index = 0; index < 3; index++) await tick();
  assert.equal(saves.length, 1);
  assert.equal(starts.length, 0);

  saveGate.resolve(response({...threeSteps}));
  await waitFor(() => starts.length === 1, 'single start');
  for (let index = 0; index < 5; index++) await tick();
  // 定义、模型设置和本次权限都在同一条保存里提交，启动只有一次。
  assert.equal(saves.length, 1);
  assert.equal(saves[0].id, 'wf-1');
  assert.equal(saves[0].permission, 'auto');
  assert.equal(saves[0].executorModel, 'codex::m');
  assert.deepEqual(saves[0].definition.steps.map((step) => step.id), ['s1', 's2', 's3']);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].workflowId, 'wf-1');
  assert.equal(starts[0].permission, 'auto');
  window.close();
});

test('switching workflows while the save is pending cancels the queued start', async () => {
  const {window} = page();
  const saveGate = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流'};
  const saves = [];
  const starts = [];
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap(), workflows: [{...threeSteps}, {...other}]});
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('runs/start')) { starts.push(call.body); return response({id: 'run-old', status: 'running', goal: '', nodes: [], progress: {done: 0, total: 3}, approvals: []}); }
    if (call.url.includes('workflows/save')) { saves.push(call.body); return saveGate.promise; }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-run]'), 'run button');
  host.querySelector('[data-wf-run]').click();
  await waitFor(() => saves.length === 1, 'save request');

  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');

  // 保存回执迟到：只确认旧工作流已落盘，不启动、不覆盖新页面。
  saveGate.resolve(response({...threeSteps}));
  for (let index = 0; index < 8; index++) await tick();
  assert.equal(starts.length, 0);
  assert.equal(saves.length, 1);
  assert.match(host.querySelector('.wf-header h1').textContent, /另一条工作流/);
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-2');
  assert.equal(host.querySelector('[data-wf-view="studio"]').getAttribute('aria-pressed'), 'true');
  assert.equal(host.querySelector('[data-wf-run-status]').textContent, '尚未运行');
  assert.equal(host.querySelector('[data-wf-feedback]').textContent, '');
  window.close();
});

test('leaving the workflow page during a save cancels the pending start', async () => {
  const {window} = page();
  const saveGate = deferred();
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('workflows/save')) return saveGate.promise;
    if (call.url.includes('runs/start')) return response(runDetail('run-unexpected', 'Unintended run'));
    return studioHandler()(call);
  });
  await waitFor(() => host.querySelector('[data-wf-run]'), 'run button');
  host.querySelector('[data-wf-run]').click();
  await waitFor(() => calls.some((call) => call.url.includes('workflows/save')), 'save request');
  host.remove();
  saveGate.resolve(response({...threeSteps}));
  for (let index = 0; index < 4; index++) await tick();
  assert.equal(calls.some((call) => call.url.includes('runs/start')), false);
  window.close();
});

test('a start already sent belongs to the old workflow and cannot repaint the new one', async () => {
  const {window} = page();
  const startGate = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流'};
  const starts = [];
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap(), workflows: [{...threeSteps}, {...other}]});
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('runs/start')) { starts.push(call.body); return startGate.promise; }
    if (call.url.includes('workflows/save')) return response({...threeSteps});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-run]'), 'run button');
  host.querySelector('[data-wf-run]').click();
  await waitFor(() => starts.length === 1, 'start request');

  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');

  startGate.resolve(response({id: 'run-old', status: 'running', goal: '旧流运行', nodes: [], progress: {done: 0, total: 3}, approvals: []}));
  for (let index = 0; index < 8; index++) await tick();
  // 请求照常发给旧工作流，但回执不切视图、不把旧运行塞进新流程的页面。
  assert.equal(starts.length, 1);
  assert.equal(starts[0].workflowId, 'wf-1');
  assert.match(host.querySelector('.wf-header h1').textContent, /另一条工作流/);
  assert.equal(host.querySelector('[data-wf-view="studio"]').getAttribute('aria-pressed'), 'true');
  assert.equal(host.querySelector('[data-wf-run-status]').textContent, '尚未运行');
  assert.doesNotMatch(host.querySelector('[data-wf-run-detail]').textContent, /旧流运行/);
  window.close();
});

test('a late settings save never forwards the message to the workflow switched to', async () => {
  const {window} = page();
  const saveGate = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap(), workflows: [{...threeSteps}, {...other}]});
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/chat')) return response({threadId: 'th-wrong'});
    if (call.url.includes('workflows/save')) return saveGate.promise;
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'studio');
  const form = host.querySelector('[data-wf-chat-form]');
  form.querySelector('textarea').value = '帮我拆成三步';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => calls.some((call) => call.url.includes('workflows/save')), 'settings save');

  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');

  // 保存迟到：消息不再发给任何流程，尤其不能发给刚切过去的 wf-2。
  saveGate.resolve(response({...threeSteps}));
  for (let index = 0; index < 8; index++) await tick();
  assert.equal(calls.some((call) => call.url.includes('workflows/chat')), false);
  assert.match(host.querySelector('.wf-header h1').textContent, /另一条工作流/);
  assert.doesNotMatch(host.querySelector('[data-wf-thread]').textContent, /帮我拆成三步/);
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '');
  window.close();
});

test('one chat send per click while the request is in flight', async () => {
  const {window} = page();
  const chatGate = deferred();
  const chatCalls = [];
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/chat')) { chatCalls.push(call.body); return chatGate.promise; }
    if (call.url.includes('workflows/save')) return response({...threeSteps});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'studio');
  const form = host.querySelector('[data-wf-chat-form]');
  const textarea = form.querySelector('textarea');
  textarea.value = '帮我看下构建失败';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => chatCalls.length === 1, 'chat request');
  // 在途时按钮和 handler 用同一个判断，再提交一次不会产生第二个请求。
  assert.equal(textarea.disabled, true);
  assert.equal(form.querySelector('button[type="submit"]').disabled, true);
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  for (let index = 0; index < 3; index++) await tick();
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].workflowId, 'wf-1');
  // 发送前那次只写设置，不再额外补一条带定义的保存。
  assert.equal(calls.filter((call) => call.url.includes('workflows/save') && !call.body?.definition).length, 1);

  chatGate.resolve(response({error: '协调器暂时不可用'}, 503));
  await waitFor(() => host.querySelector('[data-wf-chat-feedback]').textContent, 'failure feedback');
  // 失败保留草稿，不清空用户输入。
  assert.equal(textarea.value, '帮我看下构建失败');
  assert.match(host.querySelector('[data-wf-chat-feedback]').textContent, /协调器暂时不可用/);
  window.close();
});

test('a late chat receipt cannot rewrite the workflow switched to', async () => {
  const {window} = page();
  const chatGate = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流', coordinator: {...threeSteps.coordinator, threadId: ''}};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap(), workflows: [{...threeSteps}, {...other}]});
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/chat')) return chatGate.promise;
    if (call.url.includes('workflows/save')) return response({...threeSteps});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'studio');
  const form = host.querySelector('[data-wf-chat-form]');
  form.querySelector('textarea').value = '先拆第一步';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => calls.some((call) => call.url.includes('workflows/chat')), 'chat request');

  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');
  const before = calls.length;

  chatGate.resolve(response({threadId: 'th-old'}));
  for (let index = 0; index < 8; index++) await tick();
  // 回执不改新流的协调器会话、不禁用模型选择、不起来回切换的轮询。
  assert.equal(host.querySelector('[data-wf-coordinator-model]').disabled, false);
  assert.equal(host.querySelector('[data-wf-reset-chat]').hidden, true);
  assert.equal(host.querySelector('[data-wf-chat-form] textarea').disabled, false);
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '');
  // 旧流的协调器会话没有被轮询：切流后没有新的 wf-1 会话请求。
  assert.equal(calls.slice(before).some((call) => call.url.includes('chat?workflowId=wf-1')), false);
  window.close();
});

test('a failed settings save keeps the coordinator draft and reports the failure', async () => {
  const {window} = page();
  const {host, calls} = await mount(window, (call) => call.url.includes('workflows/save')
    ? response({error: '设置暂时无法保存'}, 503)
    : studioHandler()(call));
  await waitFor(() => host.querySelector('[data-wf-chat-form]'), 'chat form');
  const form = host.querySelector('[data-wf-chat-form]');
  const textarea = form.querySelector('textarea');
  textarea.value = '保留这条消息';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => host.querySelector('[data-wf-chat-feedback]').textContent.includes('设置暂时无法保存'), 'save failure');
  assert.equal(textarea.value, '保留这条消息');
  assert.equal(textarea.disabled, false);
  assert.equal(calls.some((call) => call.url.includes('workflows/chat')), false);
  window.close();
});

test('an older chat poll cannot stop polling a newly selected workflow', async () => {
  const {window} = page();
  const oldPoll = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流'};
  const idle = {threadId: '', status: 'idle', messages: [], approvals: [], plan: null};
  let oldReads = 0;
  let newReads = 0;
  const {host} = await mount(window, ({url, body}) => {
    if (url.includes('/bootstrap')) return response({...threeStepBootstrap(), workflows: [threeSteps, other],
      workflow: url.includes('workflowId=wf-2') ? other : threeSteps, runs: []});
    if (url.includes('/chat?workflowId=wf-1')) return ++oldReads === 1 ? response(idle) : oldPoll.promise;
    if (url.includes('/chat?workflowId=wf-2')) return response(++newReads === 1 ? idle : {...idle, status: 'running'});
    if (url.includes('/runs?')) return response({runs: []});
    if (url.includes('workflows/save')) return response(body.id === 'wf-2' ? other : threeSteps);
    if (url.includes('workflows/chat')) return response({threadId: 'th-' + body.workflowId});
    throw Error('unexpected request ' + url);
  });
  const send = async () => {
    await waitFor(() => host.querySelector('[data-wf-chat-form]'), 'chat form');
    const form = host.querySelector('[data-wf-chat-form]');
    form.querySelector('textarea').value = '运行协调器';
    form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  };
  await send();
  await waitFor(() => oldReads === 2, 'first workflow is polling', 1500);
  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => newReads === 1, 'second workflow loaded');
  await send();
  await waitFor(() => newReads === 2, 'second workflow is polling', 1500);
  oldPoll.resolve(response({error: '旧轮询响应迟到'}, 503));
  await tick();
  assert.equal(host.querySelector('[data-wf-chat-form] textarea').disabled, true);
  assert.equal(host.querySelector('[data-wf-chat-feedback]').textContent, '');
  window.close();
});

test('an invalid definition is rejected before anything is persisted or started', async () => {
  const {window} = page();
  const {host, calls} = await mount(window, studioHandler());
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 3, 'graph nodes');
  const instruction = host.querySelector('[data-step-id="s1"] [data-step-instruction]');
  instruction.value = '';
  instruction.dispatchEvent(new window.Event('input', {bubbles: true}));
  host.querySelector('[data-wf-run]').click();
  await waitFor(() => host.querySelector('[data-wf-feedback]').textContent, 'validation feedback');
  assert.match(host.querySelector('[data-wf-feedback]').textContent, /第 1 步还没有任务内容/);
  assert.equal(calls.some((call) => call.url.includes('workflows/save')), false);
  assert.equal(calls.some((call) => call.url.includes('runs/start')), false);
  assert.equal(host.querySelector('[data-wf-run]').disabled, false);
  window.close();
});

test('the model tray still drags and clicks onto the selected step', async () => {
  const {window} = page();
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response({
      ...threeStepBootstrap(),
      models: [
        {id: 'codex::m', label: '模型 M', harness: 'codex', efforts: [], defaultEffort: ''},
        {id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'},
      ],
    });
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-graph-step="s2"]'), 'graph nodes');
  host.querySelector('[data-wf-graph-step="s2"]').click();
  const card = () => host.querySelector('[data-step-id="s2"]');

  // 点击托盘里的模型：选中步骤换模型并刷新思考强度。
  host.querySelector('[data-wf-chip="zcode::ecnu-max"]').click();
  assert.equal(card().querySelector('[data-step-model]').value, 'zcode::ecnu-max');
  assert.deepEqual([...card().querySelectorAll('[data-step-effort] option')].map((option) => option.value), ['', 'high']);

  // 从托盘拖到可见编辑卡：仍然可用，且不新增依赖。
  host.querySelector('[data-wf-graph-step="s2"]').click();
  const transfer = fakeDataTransfer();
  host.querySelector('[data-wf-chip="codex::m"]').dispatchEvent(dragEvent(window, 'dragstart', {transfer}));
  card().dispatchEvent(dragEvent(window, 'dragover', {transfer}));
  card().dispatchEvent(dragEvent(window, 'drop', {transfer}));
  await tick();
  assert.equal(card().querySelector('[data-step-model]').value, 'codex::m');
  window.close();
});

test('a stale run list from the previous workflow cannot replace the new list', async () => {
  const {window} = page();
  const oldList = deferred();
  const other = {...threeSteps, id: 'wf-2', title: '另一条工作流'};
  let wf1Lists = 0;
  const staleRun = {id: 'run-stale', status: 'completed', goal: '旧流运行', createdAt: '2026-12-01T10:00:00Z'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response(call.url.includes('workflowId=wf-2')
        ? {...threeStepBootstrap(), workflow: {...other}, workflows: [{...threeSteps}, {...other}], runs: []}
        : {...threeStepBootstrap(), workflows: [{...threeSteps}, {...other}], runs: [staleRun]});
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    // 第一次刷新（load 里那次）直接回来，第二次由手点刷新触发并挂起。
    if (call.url.includes('runs?workflowId=wf-1')) {
      return ++wf1Lists === 1 ? response({runs: [staleRun]}) : oldList.promise;
    }
    if (call.url.includes('runs?workflowId=wf-2')) {
      return response({runs: [{id: 'run-fresh', status: 'completed', goal: '新流运行', createdAt: '2026-12-02T10:00:00Z'}]});
    }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-stale"]'), 'old list');

  host.querySelector('[data-wf-runs-refresh]').click();
  await waitFor(() => wf1Lists >= 2, 'hung refresh');
  const picker = host.querySelector('[data-wf-picker]');
  picker.value = 'wf-2';
  picker.dispatchEvent(new window.Event('change', {bubbles: true}));
  await waitFor(() => /另一条工作流/.test(host.querySelector('.wf-header h1').textContent), 'second workflow');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fresh"]'), 'fresh list');

  oldList.resolve(response({runs: [staleRun]}));
  for (let index = 0; index < 8; index++) await tick();
  // 旧流的迟到列表不能盖掉新流：仍是 run-fresh，picker 仍是 wf-2。
  assert.ok(host.querySelector('[data-wf-run-open="run-fresh"]'));
  assert.equal(host.querySelector('[data-wf-run-open="run-stale"]'), null);
  assert.equal(host.querySelector('[data-wf-picker]').value, 'wf-2');
  window.close();
});

test('a stale stop receipt cannot overwrite the run selected afterwards', async () => {
  const {window} = page();
  const stopGate = deferred();
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (call.url.includes('runs/stop')) return stopGate.promise;
    if (call.url.includes('runId=run-slow')) return response(runDetail('run-slow', '慢速运行', 'running'));
    if (call.url.includes('runId=run-fast')) return response(runDetail('run-fast', '快速运行', 'running'));
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-slow"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-slow"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-slow"][aria-current="true"][aria-busy="false"]'), 'slow detail');

  host.querySelector('[data-wf-run-detail] [data-wf-stop]').click();
  await waitFor(() => calls.some((call) => call.url.includes('runs/stop')), 'stop request');
  // 停止在途时选中另一条运行。
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /快速运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'fast detail');

  stopGate.resolve(response({id: 'run-slow', workflowId: 'wf-1', status: 'stopped', goal: '慢速运行', nodes: [], progress: {done: 0, total: 1}, approvals: []}));
  for (let index = 0; index < 8; index++) await tick();
  // 迟到的停止回执只属于 run-slow，不能把当前选中的 run-fast 改成已停止。
  const detail = host.querySelector('[data-wf-run-detail]');
  assert.match(detail.textContent, /快速运行/);
  assert.doesNotMatch(detail.textContent, /已停止/);
  assert.equal(host.querySelector('[data-wf-run-open="run-fast"]').getAttribute('aria-current'), 'true');
  assert.equal(host.querySelector('[data-wf-run-open="run-slow"]').getAttribute('aria-current'), 'false');
  window.close();
});

test('a stale retry receipt cannot repaint the run selected afterwards', async () => {
  const {window} = page();
  const retryGate = deferred();
  const failed = runDetail('run-slow', '慢速运行', 'failed');
  failed.nodes[0].status = 'failed';
  failed.nodes[0].error = '步骤失败';
  failed.progress = {done: 0, total: 1};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (call.url.includes('runs/retry')) return retryGate.promise;
    if (call.url.includes('runId=run-slow')) return response(failed);
    if (call.url.includes('runId=run-fast')) return response(runDetail('run-fast', '快速运行', 'running'));
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-slow"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-slow"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-slow"][aria-current="true"][aria-busy="false"]'), 'failed run detail');
  await waitFor(() => host.querySelector('[data-wf-retry-node]'), 'retry button');

  host.querySelector('[data-wf-retry-node]').click();
  await waitFor(() => calls.some((call) => call.url.includes('runs/retry')), 'retry request');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /快速运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'fast detail');

  retryGate.resolve(response({...runDetail('run-slow', '慢速运行', 'running'), nodes: [], progress: {done: 0, total: 1}}));
  for (let index = 0; index < 8; index++) await tick();
  const detail = host.querySelector('[data-wf-run-detail]');
  assert.match(detail.textContent, /快速运行/);
  assert.doesNotMatch(detail.textContent, /慢速运行/);
  assert.equal(host.querySelector('[data-wf-run-open="run-fast"]').getAttribute('aria-current'), 'true');
  window.close();
});

test('reselecting the same run invalidates the earlier selection’s stop receipt', async () => {
  const {window} = page();
  const stopGate = deferred();
  const {host, calls} = await mount(window, ({url}) => {
    if (url.includes('/bootstrap')) return response(bootstrap);
    if (url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (url.includes('runs/stop')) return stopGate.promise;
    if (url.includes('runId=run-slow')) return response(runDetail('run-slow', '慢速运行', 'running'));
    if (url.includes('runId=run-fast')) return response(runDetail('run-fast', '快速运行'));
    throw Error('unexpected request ' + url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  const choose = async (id) => {
    host.querySelector('[data-wf-run-open="' + id + '"]').click();
    await waitFor(() => host.querySelector('[data-wf-run-open="' + id + '"][aria-current="true"][aria-busy="false"]'), id);
  };
  await choose('run-slow');
  host.querySelector('[data-wf-run-detail] [data-wf-stop]').click();
  await waitFor(() => calls.some(({url}) => url.includes('runs/stop')), 'stop request');
  await choose('run-fast');
  await choose('run-slow');
  stopGate.resolve(response(runDetail('run-slow', '过期的停止回执', 'stopped')));
  for (let index = 0; index < 5; index++) await tick();
  const detail = host.querySelector('[data-wf-run-detail]');
  assert.match(detail.textContent, /慢速运行/);
  assert.doesNotMatch(detail.textContent, /过期的停止回执/);
  window.close();
});

test('a run whose node is uncertain shows the original request note and a check action', async () => {
  const {window} = page();
  const detail = {
    ...runDetail('run-uncertain', '待确认运行', 'uncertain'),
    nodes: [{nodeId: 'n1', ordinal: 1, title: '唯一一步', instruction: '', acceptance: '', model: 'codex::m', status: 'uncertain', requestId: 'wf-old-request'}],
    progress: {done: 0, total: 1},
  };
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: [{id: 'run-uncertain', status: 'uncertain', goal: '待确认运行', createdAt: '2026-12-01T10:00:00Z'}]});
    if (call.url.includes('runId=run-uncertain')) return response(detail);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-uncertain"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-uncertain"]').click();
  await waitFor(() => /唯一一步/.test(host.querySelector('[data-wf-run-detail]').textContent), 'detail');
  const panel = host.querySelector('[data-wf-run-detail]');
  assert.match(panel.textContent, /原请求保留/);
  assert.match(panel.textContent, /核对并继续/);
  window.close();
});

test('a direct link opens its exact run after loading the linked workflow once', async () => {
  const {window} = page('http://127.0.0.1:25820/manage/?workflowId=wf-1&runId=run-target#workflows');
  const target = {...runDetail('run-target', '链接指向的运行'), workflowId: 'wf-1'};
  const active = {...runDetail('run-active', '默认活动运行', 'running'), workflowId: 'wf-1'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response({
        ...bootstrap,
        // 默认路由会打开第一条活动运行；直达链接必须优先于它。
        workflow: {...workflow},
        runs: [
          {id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'},
          {id: 'run-target', workflowId: 'wf-1', status: 'completed', goal: '链接指向的运行', createdAt: '2026-12-01T10:00:00Z'},
        ],
      });
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: [
      {id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'},
      {id: 'run-target', workflowId: 'wf-1', status: 'completed', goal: '链接指向的运行', createdAt: '2026-12-01T10:00:00Z'},
    ]});
    if (call.url.includes('runId=run-target') || call.url.includes('runId=run-active')) return response(target);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => /链接指向的运行/.test(host.querySelector('[data-wf-run-detail]')?.textContent || ''), 'linked run detail');
  // 一次加载目标工作流，然后复用运行详情；默认的第一条活动运行没有被打开。
  assert.equal(calls.filter((call) => call.url.includes('/bootstrap')).length, 1);
  assert.match(calls.find((call) => call.url.includes('/bootstrap')).url, /workflowId=wf-1/);
  assert.equal(calls.filter((call) => call.url.includes('runId=run-target')).length, 1);
  assert.equal(calls.filter((call) => call.url.includes('runId=run-active')).length, 0);
  assert.equal(host.querySelector('[data-wf-view="runs"]').getAttribute('aria-pressed'), 'true');
  assert.equal(host.querySelector('[data-wf-run-open="run-target"]').getAttribute('aria-current'), 'true');
  window.close();
});

test('a cross-workflow direct link is rejected and the default active run is kept', async () => {
  const {window} = page('http://127.0.0.1:25820/manage/?workflowId=wf-1&runId=run-foreign#workflows');
  const active = {...runDetail('run-active', '默认活动运行', 'running'), workflowId: 'wf-1'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response({
        ...bootstrap,
        // 目标不在当前列表里：确认归属只能读详情，且读到的 workflowId 不同。
        runs: [{id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'}],
      });
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: [{id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'}]});
    if (call.url.includes('runId=run-foreign')) return response({...runDetail('run-foreign', '外部运行'), workflowId: 'wf-2'});
    if (call.url.includes('runId=run-active')) return response(active);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => /默认活动运行/.test(host.querySelector('[data-wf-run-detail]')?.textContent || ''), 'fallback active run');
  assert.equal(calls.filter((call) => call.url.includes('runId=run-foreign')).length, 1);
  assert.doesNotMatch(host.querySelector('[data-wf-run-detail]').textContent, /外部运行/);
  window.close();
});

test('an invalid direct link falls back to the normal active-run path', async () => {
  const {window} = page('http://127.0.0.1:25820/manage/?workflowId=wf-1&runId=run-missing#workflows');
  const active = {...runDetail('run-active', '默认活动运行', 'running'), workflowId: 'wf-1'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response({
        ...bootstrap,
        runs: [{id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'}],
      });
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: [{id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'}]});
    if (call.url.includes('runId=run-missing')) return response({error: '运行不存在'}, 404);
    if (call.url.includes('runId=run-active')) return response(active);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => /默认活动运行/.test(host.querySelector('[data-wf-run-detail]')?.textContent || ''), 'fallback after missing run');
  assert.equal(calls.filter((call) => call.url.includes('runId=run-missing')).length, 1);
  assert.doesNotMatch(host.querySelector('[data-wf-run-detail]').textContent, /运行不存在/);
  window.close();
});

test('without query parameters the first active run is visible by default', async () => {
  const {window} = page();
  const active = {...runDetail('run-active', '默认活动运行', 'running'), workflowId: 'wf-1'};
  const {host, calls} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) {
      return response({
        ...bootstrap,
        runs: [{id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'}],
      });
    }
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: [{id: 'run-active', workflowId: 'wf-1', status: 'running', goal: '默认活动运行', createdAt: '2026-12-01T10:01:00Z'}]});
    if (call.url.includes('runId=run-active')) return response(active);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => /默认活动运行/.test(host.querySelector('[data-wf-run-detail]')?.textContent || ''), 'default active run');
  assert.equal(calls.find((call) => call.url.includes('/bootstrap')).url.includes('workflowId='), false);
  assert.equal(host.querySelector('[data-wf-view="runs"]').getAttribute('aria-pressed'), 'true');
  window.close();
});

test('a projectless create omits the project field instead of sending an empty path', async () => {
  const {window} = page();
  const created = [];
  const {host} = await mount(window, (call) => {
    // 没有任何已接入项目：新建页仍要能用。
    if (call.url.includes('/bootstrap')) return response({...bootstrap, projects: []});
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    if (call.url.includes('workflows/new')) {
      created.push(call.body);
      return response({...workflow, id: 'wf-free', projectPath: ''});
    }
    if (call.url.includes('/bootstrap?workflowId=wf-free')) return response({...bootstrap, projects: [], workflow: {...workflow, id: 'wf-free'}});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-new]'), 'new workflow button');
  host.querySelector('[data-wf-new]').click();
  await waitFor(() => host.querySelector('[data-wf-create-form]'), 'create form');
  const form = host.querySelector('[data-wf-create-form]');
  // 没有项目时不再拦住创建，也不显示“先添加项目”的错误提示。
  assert.equal(form.querySelector('[name="projectPath"]').required, false);
  assert.equal(form.querySelector('button[type="submit"]').disabled, false);
  assert.equal(host.querySelector('[data-wf-create-catalog-notice]') !== null, true);
  form.querySelector('[name="title"]').value = '无项目工作流';
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await waitFor(() => created.length === 1, 'create request');
  assert.equal(Object.hasOwn(created[0], 'projectPath'), false);
  assert.equal(created[0].title, '无项目工作流');
  window.close();
});

test('adjacent steps that share a parallel group render as one parallel block', async () => {
  const {window} = page();
  const parallel = {
    ...threeSteps,
    definition: {
      version: 1, title: '演示工作流', goal: '',
      steps: [
        {id: 's1', title: '定位', instruction: '找到问题', model: 'codex::m', parallelGroup: 'wave-1'},
        {id: 's2', title: '复现', instruction: '写出用例', model: 'codex::m', parallelGroup: 'wave-1'},
        {id: 's3', title: '修复', instruction: '改代码', model: 'codex::m'},
        {id: 's4', title: '验证', instruction: '跑测试', model: 'codex::m'},
      ],
    },
  };
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response({...threeStepBootstrap(), workflow: parallel, workflows: [parallel]});
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('/runs?')) return response({runs: []});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelectorAll('[data-wf-graph-step]').length === 4, 'graph nodes');
  // 并行块把同时开始的两步包在一起，顺序块仍是一条节点。
  const group = host.querySelector('[data-wf-graph-group="wave-1"]');
  assert.ok(group, 'parallel group');
  assert.match(group.querySelector('.wf-graph-group-label').textContent, /同时执行 2 步/);
  assert.deepEqual([...group.querySelectorAll('[data-wf-graph-step]')].map((node) => node.dataset.wfGraphStep), ['s1', 's2']);
  assert.equal(host.querySelectorAll('.wf-graph-group').length, 1);
  assert.equal(host.querySelectorAll('.wf-graph > li[data-wf-graph-item]').length, 2);
  // 编号仍按真实执行顺序连续。
  assert.deepEqual([...host.querySelectorAll('.wf-graph-order')].map((node) => node.textContent), ['1', '2', '3', '4']);
  window.close();
});

test('chat and collaboration messages render safe Markdown and never inject raw HTML', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', '消息格式', 'completed');
  detail.nodes = [
    {nodeId: 'n1', ordinal: 1, title: '定位', model: 'codex::m', status: 'completed'},
    {nodeId: 'n2', ordinal: 2, title: '实现', model: 'codex::m', status: 'completed'},
  ];
  detail.messages = [{
    id: 'msg-1', from: 'n1', to: 'n2', createdAt: '2026-12-10T10:00:00Z',
    text: '**结论**：改 `Settings.kt`\n\n- 第一项\n- 第二项\n\n```kt\nval x = 1\n```\n<script>alert(1)</script>',
  }];
  const chat = {
    threadId: 'th-1', status: 'completed', approvals: [], plan: null,
    messages: [
      {role: 'user', text: '用 **粗体** 说清楚\n\n1. 目标\n2. 验收'},
      {role: 'assistant', text: '收到，**按三步**做：\n\n- 定位\n- 实现\n\n<img src=x onerror=alert(1)>'},
    ],
  };
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response(chat);
    if (call.url.includes('runs?workflowId=')) return response({runs: [{id: 'run-fast', status: 'completed', goal: '消息格式', createdAt: '2026-12-10T10:00:00Z'}]});
    if (call.url.includes('runId=run-fast')) return response(detail);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-thread] .wf-msg-body'), 'chat bubbles');

  const thread = host.querySelector('[data-wf-thread]');
  for (const body of thread.querySelectorAll('.wf-msg-body')) {
    assert.equal(body.querySelector('script'), null);
    assert.equal(body.querySelector('img'), null);
    assert.equal(body.querySelector('[onerror]'), null);
  }
  assert.match(thread.querySelector('.wf-msg.user .wf-msg-body').innerHTML, /<strong>粗体<\/strong>/);
  assert.equal(thread.querySelectorAll('.wf-msg.user ol li').length, 2);
  assert.match(thread.querySelector('.wf-msg.assistant .wf-msg-body').innerHTML, /<strong>按三步<\/strong>/);
  assert.equal(thread.querySelectorAll('.wf-msg.assistant ul li').length, 2);

  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-messages] .wf-collab'), 'collaboration messages');
  const collab = host.querySelector('[data-wf-run-messages] .wf-collab');
  assert.match(collab.querySelector('.wf-msg-route').textContent, /定位/);
  assert.match(collab.querySelector('.wf-msg-route').textContent, /实现/);
  assert.equal(collab.querySelector('script'), null);
  assert.match(collab.querySelector('.wf-collab-body').innerHTML, /<strong>结论<\/strong>/);
  assert.equal(collab.querySelectorAll('ul li').length, 2);
  assert.equal(collab.querySelectorAll('pre code').length, 1);
  window.close();
});

test('the run detail closes back to the list without deleting the record', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', '要关闭的运行', 'completed');
  let detailReads = 0;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(bootstrap);
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: bootstrap.runs});
    if (call.url.includes('runId=run-fast')) { detailReads++; return response(detail); }
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-view="runs"]'), 'runs tab');
  host.querySelector('[data-wf-view="runs"]').click();
  await waitFor(() => host.querySelector('[data-wf-run-open="run-fast"]'), 'run list');
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /要关闭的运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'run detail');
  const readsBefore = detailReads;

  host.querySelector('[data-wf-run-close]').click();
  await tick();
  // 详情收起，列表和历史仍在这页；不会因此重新读一次详情。
  assert.doesNotMatch(host.querySelector('[data-wf-run-detail]').textContent, /要关闭的运行/);
  assert.ok(host.querySelector('[data-wf-run-open="run-fast"]'));
  assert.equal(host.querySelector('[data-wf-run-open="run-fast"]').getAttribute('aria-current'), 'false');
  assert.equal(detailReads, readsBefore);

  // 还能再打开同一条记录。
  host.querySelector('[data-wf-run-open="run-fast"]').click();
  await waitFor(() => /要关闭的运行/.test(host.querySelector('[data-wf-run-detail]').textContent), 'reopened run');
  window.close();
});

test('a plan reply keeps unrelated code fences as real code, not as JSON disclosure', async () => {
  const {window} = page();
  const plan = {version: 1, title: '演示', goal: '', steps: [{id: 's1', title: '定位', instruction: '找到问题'}]};
  const chat = {
    threadId: 'th-1', status: 'completed', approvals: [], plan: null,
    messages: [{role: 'assistant', text: '先看这个实现：\n\n```kotlin\nval x = 1\n```\n\n计划如下：\n\n```json\n'
      + JSON.stringify(plan, null, 2) + '\n```\n'}],
  };
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response(threeStepBootstrap());
    if (call.url.includes('/chat?')) return response(chat);
    if (call.url.includes('/runs?')) return response({runs: []});
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-thread] .wf-plan-card'), 'plan card');
  const thread = host.querySelector('[data-wf-thread]');
  // 计划卡来自 JSON 围栏；示例 kotlin 代码仍以代码块呈现。
  assert.match(thread.querySelector('.wf-plan-card').textContent, /演示/);
  assert.equal(thread.querySelectorAll('.wf-msg-body pre code').length, 1);
  assert.match(thread.textContent, /val x = 1/);
  assert.equal(thread.querySelectorAll('.wf-json').length, 1);
  window.close();
});

test('the header has one primary action and it follows the run lifecycle', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', '生命周期', 'running');
  detail.progress = {done: 2, total: 4};
  const runRow = {id: 'run-fast', status: 'running', goal: '生命周期', createdAt: '2026-12-01T10:00:00Z'};
  let detailReads = 0;
  let finished = false;
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response({...bootstrap, runs: [runRow]});
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: [finished ? {...runRow, status: 'completed'} : runRow]});
    if (call.url.includes('runId=run-fast')) {
      detailReads++;
      return response(finished ? {...detail, status: 'completed', progress: {done: 4, total: 4}} : detail);
    }
    throw Error('unexpected request ' + call.url);
  });
  // 页头只有一个主操作：运行中它是停止，不再同时出现开始按钮。
  await waitFor(() => host.querySelector('[data-wf-header-primary] [data-wf-stop]'), 'stop in header');
  assert.equal(host.querySelectorAll('[data-wf-run]').length, 0);
  // 页头这一个之外，运行详情自己的头部可以另有一个停止入口。
  assert.equal(host.querySelectorAll('[data-wf-header-primary] [data-wf-stop]').length, 1);
  const slot = host.querySelector('[data-wf-header-primary]');
  assert.equal(slot.dataset.mode, 'stop');
  // 状态行用真实运行状态与进度，不写“未运行”，也不重复计步。
  const status = host.querySelector('.wf-header-status').textContent;
  assert.match(status, /执行中/);
  assert.match(status, /2\/4 步/);
  assert.doesNotMatch(status, /未运行/);

  // 运行推进到终态后，同一个位置换回开始按钮。
  finished = true;
  await waitFor(() => host.querySelector('[data-wf-header-primary] [data-wf-run]'), 'run after completion', 600);
  assert.equal(slot.dataset.mode, 'run');
  assert.equal(host.querySelectorAll('[data-wf-header-primary] [data-wf-stop]').length, 0);
  assert.match(host.querySelector('.wf-header-status').textContent, /已完成/);
  assert.ok(detailReads >= 2);
  window.close();
});

test('the header stop still reaches the active run after its detail was closed', async () => {
  const {window} = page();
  const detail = runDetail('run-fast', '收起后停止', 'running');
  const runRow = {id: 'run-fast', status: 'running', goal: '收起后停止', createdAt: '2026-12-01T10:00:00Z'};
  const stops = [];
  const {host} = await mount(window, (call) => {
    if (call.url.includes('/bootstrap')) return response({...bootstrap, runs: [runRow]});
    if (call.url.includes('/chat?')) return response({threadId: '', status: 'idle', messages: [], approvals: [], plan: null});
    if (call.url.includes('runs?workflowId=')) return response({runs: [runRow]});
    if (call.url.includes('runs/stop')) { stops.push(call.body); return response({...detail, status: 'stopped'}); }
    if (call.url.includes('runId=run-fast')) return response(detail);
    throw Error('unexpected request ' + call.url);
  });
  await waitFor(() => host.querySelector('[data-wf-header-primary] [data-wf-stop]'), 'header stop');
  host.querySelector('[data-wf-run-close]').click();
  await tick();
  // 详情已收起，但页头仍给出停止：点它要先回到这条运行，再发停止。
  assert.equal(host.querySelector('[data-wf-header-primary]').dataset.mode, 'stop');
  host.querySelector('[data-wf-header-primary] [data-wf-stop]').click();
  await waitFor(() => stops.length === 1, 'stop request');
  assert.equal(stops[0].runId, 'run-fast');
  window.close();
});
