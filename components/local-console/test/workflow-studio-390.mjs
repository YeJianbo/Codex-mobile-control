// Real-browser measurement of the workflow page at phone width. Chrome's
// DevTools protocol gives clientWidth/scrollWidth that jsdom cannot compute;
// the fixture is the same shape as the real ZCode database: named phases and
// one 85-node phase.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';

const ui = path.resolve('dist');
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 25964;

const page = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="local-token" content="tok">
<style>
body{margin:0;background:#f4f6f2;font:14px/1.5 system-ui}
:root{--border:#d8ded6;--muted:#6c776f;--green:#255c45;--text:#1f2822;--paper:#f7f8f4}
#app{max-width:1180px;margin:0 auto;padding:12px}
</style>
<link rel="stylesheet" href="/workflow-studio.css">
<script type="module">
// 真实控制台里 app.js 路由到工作流页时会调用 bind；这个独立夹具自己挂载。
import '/workflow-studio.js';
window.workflowStudioBind?.(document.querySelector('#app'));
</script>
</head><body><div id="app"><section data-workflow-studio></section></div></body></html>`;

const server = (await import('node:http')).createServer((request, response) => {
  const name = request.url.split('?')[0];
  if (name === '/') { response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); response.end(page); return; }
  const file = path.join(ui, name);
  if (!fs.existsSync(file)) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, {'Content-Type': name.endsWith('.css') ? 'text/css' : 'text/javascript'});
  fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const phases = ['问题定位', '接口设计', '双端实现', '回归验证', '收尾'];
const nodes = [];
let ordinal = 0;
for (const phase of phases) {
  const count = phase === '双端实现' ? 85 : 3;
  for (let index = 0; index < count; index++) {
    nodes.push({
      id: ++ordinal, kind: index === 0 ? 'world-run' : 'ask',
      actor: index === 0 ? null : `${phase}子代理 ${index}`,
      phase,
      status: phase === '回归验证' ? 'failed' : phase === '双端实现' ? 'running' : 'completed',
      tokens: index % 3 ? 1200 : 0, error: phase === '回归验证' && index === 1 ? '断言失败：窄屏下横向溢出' : null,
    });
  }
}
const workflow = {
  id: 'wf-fixture', title: '夜间界面优化', projectPath: 'F:/demo', permission: 'auto', goal: '',
  coordinator: {model: 'zcode::ecnu-max', effort: '', threadId: ''},
  executor: {model: 'zcode::ecnu-max', effort: ''},
  definition: {version: 1, title: '夜间界面优化', goal: '', steps: [
    {id: 's1', title: '定位状态栏遮挡', instruction: '复现标题被状态栏挡住', acceptance: '标题完整可见', model: 'zcode::ecnu-max', effort: ''},
    {id: 's2', title: '重写工具栏', instruction: '调整工具栏布局', acceptance: '不遮挡内容', model: 'zcode::ecnu-max', effort: ''},
    {id: 's3', title: '回归验证', instruction: '复跑窄屏用例', acceptance: '全部通过', model: 'zcode::ecnu-max', effort: ''},
  ]},
  createdAt: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:00:00Z',
};

const fixture = `
window.__calls=[];
window.__saveBodies=[];
window.fetch=async(url,init={})=>{
  window.__calls.push(url);
  if (url.includes('/workflows/save') && init.body) window.__saveBodies.push(init.body);
  const data=(value)=>({ok:true,status:200,json:async()=>value});
  if(url.includes('/bootstrap'))return data(${JSON.stringify({
    models: [{id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'}],
    projects: [{path: 'F:/demo', name: 'demo'}],
    defaults: null, workflows: [workflow], workflow, runs: [
      {id: 'run-a', status: 'completed', goal: '夜间界面优化', createdAt: '2026-12-01T10:00:00Z'},
      {id: 'run-b', status: 'failed', goal: '状态栏复验', createdAt: '2026-12-01T10:05:00Z'},
    ],
  })});
  if(url.includes('/chat?'))return data({status:'idle',messages:[],approvals:[],plan:null,threadId:''});
  if(url.includes('/workflows/save'))return data(${JSON.stringify(workflow)});
  if(url.includes('/runs?'))return data({runs:[
    {id:'run-a',status:'completed',goal:'夜间界面优化',createdAt:'2026-12-01T10:00:00Z'},
    {id:'run-b',status:'failed',goal:'状态栏复验',createdAt:'2026-12-01T10:05:00Z'}]});
  if(url.includes('runs/detail'))return data(${JSON.stringify({
    id: 'run-b', status: 'failed', goal: '状态栏复验', createdAt: '2026-12-01T10:05:00Z',
    nodes: [
      {nodeId: 'n1', ordinal: 1, title: '定位状态栏遮挡', instruction: '', acceptance: '', model: 'zcode::ecnu-max', status: 'completed', output: '已确认'},
      {nodeId: 'n2', ordinal: 2, title: '重写工具栏', instruction: '', acceptance: '', model: 'zcode::ecnu-max', status: 'failed', error: '布局断言失败'},
      {nodeId: 'n3', ordinal: 3, title: '回归验证', instruction: '', acceptance: '', model: 'zcode::ecnu-max', status: 'skipped'},
    ],
    progress: {done: 1, total: 3}, approvals: [],
    messages: [
      {id: 'msg-390-1', from: 'n1', to: 'n2', text: '定位结果：工具栏挡住了第三行标题，改前先量状态栏高度', createdAt: '2026-12-01T10:06:00Z'},
    ],
  })});
  if(url==='/api/workflows?limit=40')return data({runs:[
    {id:'dwf-1',name:'夜间界面优化',status:'running',createdAt:1764554400000},
    {id:'dwf-2',name:'状态栏复验',status:'completed',createdAt:1764554000000},
  ]});
  if(url==='/api/workflows/dwf-1')return data(${JSON.stringify({
    id: 'dwf-1', name: '夜间界面优化', status: 'running', createdAt: 1764554400000,
    progress: {done: 4, total: nodes.length}, phases, nodes,
  })});
  if(url==='/api/workflows/dwf-2')return data(${JSON.stringify({
    id: 'dwf-2', name: '状态栏复验', status: 'completed', createdAt: 1764554000000,
    progress: {done: 2, total: 2}, phases: ['单阶段'], conclusion: '通过',
    nodes: [{id: 1, kind: 'ask', phase: '单阶段', actor: '验证者', status: 'completed'}],
  })});
  throw Error('unexpected '+url);
};
`;

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-chrome-'));
const chromeProcess = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--user-data-dir=' + userData,
  '--remote-debugging-port=9333',
  '--window-size=390,900',
  'about:blank',
], {stdio: ['ignore', 'pipe', 'pipe']});

async function cdpTargets() {
  for (let index = 0; index < 100; index++) {
    try {
      const list = await fetch('http://127.0.0.1:9333/json/list').then((r) => r.json());
      if (list.length) return list;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw Error('Chrome 未启动');
}

const targets = await cdpTargets();
const target = targets.find((item) => item.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0;
const pending = new Map();
const events = [];
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const {resolve, reject} = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(Error(message.error.message)); else resolve(message.result);
  } else if (message.method) {
    events.push(message);
  }
};
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, {resolve, reject});
  ws.send(JSON.stringify({id, method, params}));
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await call('Page.enable');
await call('Runtime.enable');
await call('Emulation.setDeviceMetricsOverride', {width: 390, height: 900, deviceScaleFactor: 2, mobile: true});
await call('Page.addScriptToEvaluateOnNewDocument', {source: fixture});
await call('Page.navigate', {url: 'http://127.0.0.1:' + port + '/'});
await sleep(1800);

const evaluate = async (expression) => {
  const result = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
  if (result.exceptionDetails) throw Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''));
  return result.result.value;
};

const report = {};
report.studio = await evaluate(`(() => {
  const doc = document.scrollingElement;
  return {clientWidth: doc.clientWidth, scrollWidth: doc.scrollWidth, overflow: doc.scrollWidth - doc.clientWidth};
})()`);

// 运行记录：切换两条记录，然后打开原生页面，展开 85 节点阶段。
await evaluate(`document.querySelector('[data-wf-view="runs"]').click()`);
await sleep(300);
report.runs = await evaluate(`(() => {
  document.querySelector('[data-wf-run-open="run-b"]').click();
  const doc = document.scrollingElement;
  return {clientWidth: doc.clientWidth, scrollWidth: doc.scrollWidth, overflow: doc.scrollWidth - doc.clientWidth};
})()`);
await sleep(400);
report.runsDetail = await evaluate(`(() => {
  const doc = document.scrollingElement;
  const graph = document.querySelector('[data-wf-run-detail] [data-wf-run-graph] .wrg-canvas');
  const pressed = [...document.querySelectorAll('[data-wf-run-detail] [data-wrg-node][aria-pressed="true"]')];
  return {overflow: doc.scrollWidth - doc.clientWidth, graphOverflow: graph.scrollWidth - graph.clientWidth,
    nodes: graph.querySelectorAll('[data-wrg-node]').length,
    selected: pressed.length,
    selectedTitle: pressed[0]?.querySelector('.wrg-node-title')?.textContent || '',
    // 节点的状态呈现来自后端 status，图内不再维护第二个状态表。
    statuses: [...graph.querySelectorAll('[data-wrg-node]')].map((node) => node.dataset.wrgStatus),
    nodeCards: document.querySelectorAll('[data-wf-run-detail] .wf-node').length,
    stepEditors: document.querySelectorAll('[data-step-id]:not([hidden])').length,
    // 首屏三件事：进度、谁在做、真实消息入口。宽度在 390 下都不能溢出。
    headText: document.querySelector('[data-wf-run-detail] [data-wf-run-head]')?.textContent || '',
    progressOverflow: (() => {
      const bar = document.querySelector('.wf-run-progress');
      return bar ? bar.scrollWidth - bar.clientWidth : -1;
    })(),
    nowOverflow: (() => {
      const now = document.querySelector('.wf-run-now');
      return now ? now.scrollWidth - now.clientWidth : -1;
    })(),
    messagesOverflow: (() => {
      const box = document.querySelector('.wf-collab');
      return box ? box.scrollWidth - box.clientWidth : -1;
    })()};
})()`);

// 真实消息入口：默认折叠，展开后按方向与时间显示正文，不重复渲染。
report.runMessages = await evaluate(`(() => {
  const box = document.querySelector('[data-wf-run-detail] .wf-collab');
  if (!box) return {present: false};
  return {present: true, heading: box.querySelector('.wf-collab-head')?.textContent || '',
    route: box.querySelector('.wf-msg-route')?.textContent || '',
    text: box.querySelector('.wf-collab-body')?.textContent || '',
    bodies: box.querySelectorAll('.wf-collab-body').length,
    overflow: box.scrollWidth - box.clientWidth};
})()`);
report.nodeOutput = await evaluate(`(async () => {
  const pressed = [...document.querySelectorAll('[data-wf-run-detail] [data-wrg-node]')]
    .find((node) => node.getAttribute('aria-pressed') !== 'true');
  pressed.click();
  await new Promise((resolve) => setTimeout(resolve, 120));
  const card = document.querySelector('[data-wf-run-detail] .wf-node');
  const disclosure = card?.querySelector('.wf-node details');
  const beforeOpen = disclosure?.open === true;
  if (disclosure) disclosure.open = true;
  const doc = document.scrollingElement;
  return {title: card?.querySelector('b')?.textContent || '',
    hasDisclosure: Boolean(disclosure), openedByDefault: beforeOpen,
    output: disclosure?.querySelector('.wf-md')?.textContent || '',
    overflow: doc.scrollWidth - doc.clientWidth};
})()`);

await evaluate(`document.querySelector('[data-wf-view="native"]').click()`);
await sleep(900);
report.nativeCollapsed = await evaluate(`(() => {
  const doc = document.scrollingElement;
  return {overflow: doc.scrollWidth - doc.clientWidth, phases: document.querySelectorAll('[data-wf-native-phase]').length,
    open: document.querySelectorAll('[data-wf-native-phase][open]').length,
    nodes: document.querySelectorAll('.wf-phase-nodes>li').length};
})()`);

report.nativeExpanded = await evaluate(`(() => {
  // 「双端实现」是运行中阶段，默认已经展开；先收起点开，再从收起状态展开，
  // 两步都量宽度，确保 85 个节点在场时也不溢出。
  const phase = [...document.querySelectorAll('[data-wf-native-phase]')]
    .find((element) => element.querySelector('summary strong').textContent === '双端实现');
  const openedByDefault = phase.open;
  phase.querySelector('summary').click();
  const afterCollapse = phase.open;
  phase.querySelector('summary').click();
  const doc = document.scrollingElement;
  return {overflow: doc.scrollWidth - doc.clientWidth, openedByDefault, afterCollapse, open: phase.open,
    nodes: phase.querySelectorAll('.wf-phase-nodes>li').length,
    visibleNodes: document.querySelectorAll('.wf-phase-nodes>li').length};
})()`);
await sleep(300);
report.nativeExpanded.nestedScroller = await evaluate(`(() => {
  const body = document.querySelector('[data-wf-native-detail]');
  return {scrollable: body.scrollHeight > body.clientHeight + 1, style: getComputedStyle(body).overflowY};
})()`);

// 展开后再点另一个阶段，确认页面滚到底仍可交互（懒加载不是虚拟列表的死角）。
report.nativeScroll = await evaluate(`(() => {
  const doc = document.scrollingElement;
  doc.scrollTop = doc.scrollHeight;
  const phase = [...document.querySelectorAll('[data-wf-native-phase]')]
    .find((element) => element.querySelector('summary strong').textContent === '收尾');
  const rect = phase.getBoundingClientRect();
  return {scrollTop: doc.scrollTop, maxScroll: doc.scrollHeight - doc.clientHeight,
    lastPhaseVisible: rect.top < 900, overflowAfterScroll: doc.scrollWidth - doc.clientWidth};
})()`);

// Enter 选步骤：图节点是 button，键盘操作应和点击一样只切一个编辑器。
await evaluate(`document.querySelector('[data-wf-view="runs"]').click()`);
await sleep(200);
await evaluate(`document.querySelector('[data-wf-run-open="run-b"]').click()`);
await sleep(500);
const enterSetup = await evaluate(`(() => {
  const nodes = [...document.querySelectorAll('[data-wf-run-detail] [data-wrg-node]')];
  const target = nodes.find((node) => !node.getAttribute('aria-pressed').includes('true'));
  target.focus();
  return {focused: document.activeElement === target, title: target.querySelector('.wrg-node-title').textContent, count: nodes.length};
})()`);
await call('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13});
await call('Input.dispatchKeyEvent', {type: 'char', text: '\r', unmodifiedText: '\r', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13});
await call('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13});
await sleep(250);
report.enterSelectsStep = await evaluate(`(() => ({
  focusedTitle: ${JSON.stringify(enterSetup.title)},
  pressed: [...document.querySelectorAll('[data-wf-run-detail] [data-wrg-node][aria-pressed="true"]')].map((node) => node.querySelector('.wrg-node-title').textContent),
  editorCount: document.querySelectorAll('[data-wf-run-detail] .wf-node').length,
  editorTitle: document.querySelector('[data-wf-run-detail] .wf-node b')?.textContent || '',
  stepEditors: document.querySelectorAll('[data-step-id]:not([hidden])').length,
}))()`);

// ── 编排页：390px 下的按钮与草稿，桌面宽度下的真实 HTML5 拖排序 ──
await evaluate(`document.querySelector('[data-wf-view="studio"]').click()`);
await sleep(300);
report.studioNarrow = await evaluate(`(() => {
  const doc = document.scrollingElement;
  const card = document.querySelector('[data-step-id]:not([hidden])');
  const tools = card.querySelector('.wf-step-tools');
  const head = card.querySelector('.wf-step-head').getBoundingClientRect();
  const buttons = [...tools.querySelectorAll('button')].map((button) => ({
    label: button.getAttribute('aria-label'), disabled: button.disabled,
    width: Math.round(button.getBoundingClientRect().width),
    height: Math.round(button.getBoundingClientRect().height),
  }));
  return {overflow: doc.scrollWidth - doc.clientWidth, dragHandles: document.querySelectorAll('.wf-drag').length,
    toolsInsideCard: tools.getBoundingClientRect().right <= head.right + 1,
    buttons, graphNodes: document.querySelectorAll('[data-wf-graph-item]').length,
    graphDraggable: [...document.querySelectorAll('[data-wf-graph-item]')].every((item) => item.querySelector('.wf-graph-node').draggable)};
})()`);

// 触屏/键盘路径：选中中间步，点下移再点上移，顺序应回来；首末按钮禁用。
report.buttonsReorder = await evaluate(`(() => {
  const ids = () => [...document.querySelectorAll('[data-wf-graph-item]')].map((item) => item.dataset.wfGraphItem);
  const before = ids();
  document.querySelector('[data-wf-graph-step="s2"]').click();
  const card = document.querySelector('[data-step-id]:not([hidden])');
  const firstDisabled = (() => { document.querySelector('[data-wf-graph-step="s1"]').click(); return document.querySelector('[data-step-id]:not([hidden]) [data-wf-step-up]').disabled; })();
  const lastDisabled = (() => { document.querySelector('[data-wf-graph-step="s3"]').click(); return document.querySelector('[data-step-id]:not([hidden]) [data-wf-step-down]').disabled; })();
  document.querySelector('[data-wf-graph-step="s2"]').click();
  document.querySelector('[data-step-id="s2"] [data-wf-step-down]').click();
  const moved = ids();
  const selectedAfterMove = document.querySelector('[data-wf-graph-step][aria-pressed="true"]').dataset.wfGraphStep;
  const editorsShown = document.querySelectorAll('[data-step-id]:not([hidden])').length;
  document.querySelector('[data-step-id="s2"] [data-wf-step-up]').click();
  return {before, moved, selectedAfterMove, editorsShown, restored: ids(), firstDisabled, lastDisabled};
})()`);

// 多步未保存草稿：三张卡都写内容，再做一次拖动排序。
await evaluate(`(() => {
  for (const [id, text] of [['s1', '草稿一'], ['s2', '草稿二'], ['s3', '草稿三']]) {
    document.querySelector('[data-wf-graph-step="' + id + '"]').click();
    const field = document.querySelector('[data-step-id="' + id + '"] [data-step-instruction]');
    field.value = text;
    field.dispatchEvent(new Event('input', {bubbles: true}));
  }
})()`);

async function dragNode(fromId, toId, where) {
  const box = await evaluate(`(() => {
    const rect = document.querySelector('[data-wf-graph-step="${fromId}"]').getBoundingClientRect();
    const target = document.querySelector('[data-wf-graph-step="${toId}"]').getBoundingClientRect();
    return {from: {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2},
      to: {x: target.left + target.width / 2, y: target.top + ${where === 'before' ? 'target.height * 0.25' : 'target.height * 0.75'}}};
  })()`);
  // 合成鼠标事件不会产生 HTML5 拖放；必须让 CDP 拦截原生拖拽，再用它返回的
  // data 派发 dragEnter/dragOver/drop，页面收到的才是真的 DataTransfer。
  await call('Input.setInterceptDrags', {enabled: true});
  await call('Input.dispatchMouseEvent', {type: 'mousePressed', x: box.from.x, y: box.from.y, button: 'left', clickCount: 1});
  await call('Input.dispatchMouseEvent', {type: 'mouseMoved', x: box.from.x + 14, y: box.from.y, button: 'left', buttons: 1});
  let dragData = null;
  for (let attempt = 0; attempt < 40 && !dragData; attempt++) {
    await sleep(100);
    const event = events.filter((item) => item.method === 'Input.dragIntercepted').at(-1);
    dragData = event?.params?.data || null;
  }
  if (!dragData) throw Error('原生拖拽未启动：' + fromId);
  await call('Input.dispatchDragEvent', {type: 'dragEnter', x: box.to.x, y: box.to.y, data: dragData});
  await call('Input.dispatchDragEvent', {type: 'dragOver', x: box.to.x, y: box.to.y, data: dragData});
  await call('Input.dispatchDragEvent', {type: 'drop', x: box.to.x, y: box.to.y, data: dragData});
  await call('Input.dispatchMouseEvent', {type: 'mouseReleased', x: box.to.x, y: box.to.y, button: 'left', buttons: 0});
  await call('Input.setInterceptDrags', {enabled: false});
  await sleep(350);
}

// 切回桌面宽度做真实拖拽。
await call('Emulation.setDeviceMetricsOverride', {width: 1280, height: 900, deviceScaleFactor: 1, mobile: false});
await sleep(300);
const orderBeforeDrag = await evaluate(`[...document.querySelectorAll('[data-wf-graph-item]')].map((item) => item.dataset.wfGraphItem)`);
await dragNode('s3', 's1', 'before');
report.desktopDrag = await evaluate(`(() => {
  const cards = [...document.querySelectorAll('[data-step-id]')];
  return {before: ${JSON.stringify(orderBeforeDrag)},
    graph: [...document.querySelectorAll('[data-wf-graph-item]')].map((item) => item.dataset.wfGraphItem),
    dom: cards.map((card) => card.dataset.stepId),
    numbers: [...document.querySelectorAll('.wf-step-no')].map((node) => node.textContent),
    drafts: cards.map((card) => [card.dataset.stepId, card.querySelector('[data-step-instruction]').value]),
    selected: document.querySelector('[data-wf-graph-step][aria-pressed="true"]')?.dataset.wfGraphStep || '',
    editorsShown: document.querySelectorAll('[data-step-id]:not([hidden])').length,
    overflow: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
  };
})()`);

// 保存一次，确认出站定义与图一致（夹具记录 save 的请求体）。
report.savedOrder = await evaluate(`(async () => {
  document.querySelector('[data-wf-save]').click();
  await new Promise((resolve) => setTimeout(resolve, 2500));
  // saveDefinition 先发一次设置、再发一次定义；只取带 definition 的那次。
  const rows = window.__saveBodies.map((body) => JSON.parse(body)).filter((body) => body.definition);
  const last = rows.at(-1) || null;
  return {allSaves: window.__saveBodies.length, saves: rows.length,
    order: last ? last.definition.steps.map((step) => step.id) : [],
    instructions: last ? last.definition.steps.map((step) => step.instruction) : [],
    feedback: document.querySelector('[data-wf-feedback]')?.textContent || ''};
})()`);

console.log(JSON.stringify(report, null, 2));
ws.close();
chromeProcess.kill();
server.close();
await sleep(300);
fs.rmSync(userData, {recursive: true, force: true});
