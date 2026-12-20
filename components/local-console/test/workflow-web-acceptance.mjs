// Real-browser acceptance for the two web surfaces this change touches.
//
//  A. Workflow Studio page: header hierarchy, glass layers, parallel groups,
//     selected-step detail, collaboration messages and a 390px column.
//  B. The gateway chat page's workflow dock: a live row above the composer,
//     dismissal without stopping, automatic disappearance once finished, and
//     the header entry that keeps history reachable.
//
// Screenshots land in .tmp/wf-acceptance-<stamp>/ for visual review.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const consoleDist = path.join(repo, 'components', 'local-console', 'dist');
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const shots = path.join(repo, '.tmp', 'wf-acceptance-' + stamp);
fs.mkdirSync(shots, {recursive: true});

const STEPS = [
  {id: 's1', title: '定位状态栏遮挡', instruction: '复现标题被状态栏挡住', acceptance: '标题完整可见', model: 'zcode::ecnu-max', parallelGroup: 'wave-1'},
  {id: 's2', title: '导出窄屏截图', instruction: '在 390 宽抓图', acceptance: '无横向溢出', model: 'zcode::ecnu-max', parallelGroup: 'wave-1'},
  {id: 's3', title: '重写工具栏', instruction: '调整工具栏布局', acceptance: '不遮挡内容', model: 'zcode::ecnu-max'},
  {id: 's4', title: '回归验证', instruction: '复跑窄屏用例', acceptance: '全部通过', model: 'zcode::ecnu-max'},
];
const workflow = {
  id: 'wf-accept', title: '夜间界面优化', projectPath: '', permission: 'auto', goal: '',
  coordinator: {model: 'zcode::ecnu-max', effort: '', threadId: ''},
  executor: {model: 'zcode::ecnu-max', effort: ''},
  definition: {version: 1, title: '夜间界面优化', goal: '', steps: STEPS},
  createdAt: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:00:00Z',
};
const runDetail = {
  id: 'run-1', workflowId: 'wf-accept', status: 'running', goal: '夜间界面优化', createdAt: '2026-12-01T10:00:00Z',
  nodes: STEPS.map((step, index) => ({
    nodeId: step.id, ordinal: index + 1, title: step.title, instruction: step.instruction,
    acceptance: step.acceptance, model: step.model, parallelGroup: step.parallelGroup,
    threadId: index < 3 ? 'fixture-' + step.id : '',
    status: index < 2 ? 'completed' : index === 2 ? 'running' : 'pending',
    output: index === 0 ? '**结论**：标题被状态栏覆盖\n\n- 复现路径已确认\n- 需要重排顶部间距' : '',
  })),
  progress: {done: 2, total: 4},
  messages: [
    {id: 'm1', from: 's1', to: 's3', text: '**定位结果**：工具栏挡住了第三行标题。\n\n- 容器高度 44\n- 建议改用 `grid`', createdAt: '2026-12-01T10:06:00Z'},
    {id: 'm2', from: 's2', to: 's3', text: '390 宽截图已导出，**无横向溢出**。', createdAt: '2026-12-01T10:07:00Z'},
  ],
};

const studioHandler = `
window.__calls=[];
window.fetch=async(url,init={})=>{
  window.__calls.push(url);
  const data=(value)=>({ok:true,status:200,json:async()=>value});
  if(url.includes('/bootstrap'))return data(${JSON.stringify({
    models: [{id: 'zcode::ecnu-max', label: 'ECNU Max', harness: 'zcode', efforts: ['high'], defaultEffort: 'high'}],
    projects: [],
    defaults: null,
    workflows: [workflow],
    workflow,
    runs: [{id: 'run-1', status: 'running', goal: '夜间界面优化', createdAt: '2026-12-01T10:00:00Z'}],
  })});
  if(url.includes('/chat?'))return data({status:'idle',threadId:'th-1',approvals:[],plan:null,messages:[
    {role:'user',text:'把顶部布局 **重新排一遍**，验收标准：\\n\\n1. 标题不被挡住\\n2. 390 宽不溢出'},
    {role:'assistant',text:'收到。我会分四步：\\n\\n- **定位** 遮挡来源\\n- **并行** 抓图与导出\\n- **重写** 工具栏\\n- **回归** 窄屏用例\\n\\n关键代码：\\n\\n\\u0060\\u0060\\u0060kotlin\\nSurface(modifier = Modifier.padding(top = 24.dp))\\n\\u0060\\u0060\\u0060'}
  ]});
  if(url.includes('/runs?'))return data({runs:[{id:'run-1',status:'running',goal:'夜间界面优化',createdAt:'2026-12-01T10:00:00Z'}]});
  if(url.includes('runs/detail'))return data(${JSON.stringify(runDetail)});
  if(url.includes('actor-session?')&&url.includes('nodeId=s1'))return data({threadId:'fixture-s1',status:'completed',events:[{type:'message.delta',text:'**标题处理完成**'}]});
  throw Error('unexpected '+url);
};`;

const page = (body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="local-token" content="tok">
<style>
:root{--border:#dfe7e2;--muted:#64776b;--green:#275a44;--text:#1c2a23;--paper:#f6f9f7;--surface:#fff}
body{margin:0;background:#eff4f0;font:14px/1.5 Inter,"Segoe UI","Microsoft YaHei",sans-serif;color:#1c2a23}
#app{max-width:1240px;margin:0 auto;padding:22px 22px 60px}
</style>
<link rel="stylesheet" href="/workflow-studio.css">
<script type="module">import '/workflow-studio.js';window.workflowStudioBind?.(document.querySelector('#app'));</script>
</head><body><div id="app">${body}</div></body></html>`;

const studioPage = page('<section data-workflow-studio></section>');

const dockPage = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/console.css">
<script type="module">
import {createThreadWorkflows} from '/console-workflows.js';
import {marked} from '/marked.js';
import DOMPurify from '/purify.js';
marked.use({renderer:{html:token=>String(token?.text??token?.raw??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}});
const md=text=>{const node=document.createElement('div');node.innerHTML=DOMPurify.sanitize(marked.parse(String(text||''),{gfm:true,breaks:true}));return node;};
const state={connected:true,page:'chat',threadId:'thread-1',capabilities:['workflow-thread-activity']};
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n;};
const button=(label,fn,cls)=>{const n=el('button',cls||'text-button',label);n.onclick=fn;return n;};
let stage='running';
const rows=()=>[{id:'wf-accept',title:'夜间界面优化',runId:'run-1',status:stage,nodes:[
  {nodeId:'s1',title:'定位状态栏遮挡',status:'completed'},
  {nodeId:'s2',title:'导出窄屏截图',status:'completed'},
  {nodeId:'s3',title:'重写工具栏',status:stage==='running'?'running':'completed'},
  {nodeId:'s4',title:'回归验证',status:stage==='running'?'pending':'completed'},
]}];
window.fetch=async(url)=>{const data=(value)=>({ok:true,status:200,json:async()=>value});
  if(url.includes('thread-activity'))return data({workflows:rows()});
  if(url.includes('/view?'))return data({id:'wf-accept',title:'夜间界面优化',projectPath:'',runId:'run-1',
    status:stage,error:'',
    nodes:${JSON.stringify(runDetail.nodes.map((n) => ({...n, threadId: 'th-' + n.nodeId})))},
    messages:${JSON.stringify(runDetail.messages)}});
  if(url.includes('actor-session'))return data({threadId:'th-s3',status:'running',hasMore:false,events:[
    {type:'user.message',text:'重写工具栏，**不要挡住**第三行标题'},
    {type:'message.delta',text:'已用 **grid** 重排顶部间距。',textComplete:true}]});
  throw Error('unexpected '+url);};
window.__workflows=createThreadWorkflows({api:(url)=>fetch(url).then(r=>r.json()),run:fn=>fn(),el,button,toast:()=>{},errorMessage:e=>e.message,getState:()=>state,markdownNode:md});
window.__workflows.render();
window.__finish=()=>{stage='completed';window.__workflows.changed({threadId:'thread-1'});};
</script></head><body>
<div class="chat-header"><div class="thread-title-row"><h1>夜间界面优化</h1><span class="muted">F:/demo</span></div>
  <div class="chat-header-actions"><button id="conversationParentBack" hidden></button><button id="conversationAgents" hidden></button></div></div>
<div class="conversation-scroll" style="padding:20px 26px;max-width:880px;margin:0 auto">
  <div class="conversation"><div class="markdown"><p>把顶部布局 <strong>重新排一遍</strong>，验收标准：</p><ol><li>标题不被挡住</li><li>390 宽不溢出</li></ol></div></div>
</div>
<div class="composer-wrap" style="max-width:880px;margin:0 auto;padding:0 16px 16px">
  <div id="goalDock" hidden></div>
  <div class="composer" id="composer"><textarea id="prompt" rows="1" placeholder="向 Codex 描述任务"></textarea></div>
</div>
</body></html>`;

const server = (await import('node:http')).createServer((request, response) => {
  const name = request.url.split('?')[0];
  if (name === '/' || name === '/studio') {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end(studioPage);
    return;
  }
  if (name === '/dock') {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end(dockPage);
    return;
  }
  const roots = [
    {base: consoleDist, type: (file) => file.endsWith('.css') ? 'text/css' : 'text/javascript'},
    {base: path.join(repo, 'server', 'public'), type: (file) => file.endsWith('.css') ? 'text/css' : 'text/javascript'},
  ];
  // The gateway serves marked/purify out of its own install tree, not public/.
  const vendor = {
    '/marked.js': path.join(repo, 'server', 'node_modules', 'marked', 'lib', 'marked.esm.js'),
    '/purify.js': path.join(repo, 'server', 'node_modules', 'dompurify', 'dist', 'purify.es.mjs'),
  };
  if (vendor[name] && fs.existsSync(vendor[name])) {
    response.writeHead(200, {'Content-Type': 'text/javascript'});
    fs.createReadStream(vendor[name]).pipe(response);
    return;
  }
  for (const root of roots) {
    const file = path.join(root.base, name);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      response.writeHead(200, {'Content-Type': root.type(name)});
      fs.createReadStream(file).pipe(response);
      return;
    }
  }
  response.writeHead(404);
  response.end();
});
const port = 25977;
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-accept-'));
const profile = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--user-data-dir=' + userData, '--remote-debugging-port=0', 'about:blank',
], {stdio: 'ignore', windowsHide: true});
const list = await (async () => {
  for (let index = 0; index < 100; index++) {
    try {
      const [debugPort] = fs.readFileSync(path.join(userData, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
      const rows = await fetch('http://127.0.0.1:' + debugPort + '/json/list').then((response) => response.json());
      if (rows.length) return rows;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw Error('Chrome did not start');
})();
const target = list.find((row) => row.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
};
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, (message) => message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result));
  ws.send(JSON.stringify({id, method, params}));
});
const evaluate = async (expression) => {
  const result = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
  if (result.exceptionDetails) throw Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''));
  return result.result.value;
};
const shot = async (name) => {
  const result = await call('Page.captureScreenshot', {format: 'png'});
  fs.writeFileSync(path.join(shots, name), Buffer.from(result.data, 'base64'));
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const metrics = (width) => call('Emulation.setDeviceMetricsOverride', {width, height: 960, deviceScaleFactor: 2, mobile: width < 760});
const navigate = async (url) => { await call('Page.navigate', {url}); await sleep(1500); };

await call('Page.enable');
await call('Runtime.enable');
await call('Page.addScriptToEvaluateOnNewDocument', {source: studioHandler});
await metrics(1280);
await navigate('http://127.0.0.1:' + port + '/');

const report = {};
report.initialRun = await evaluate(`(() => {
  const panel = document.querySelector('[data-wf-view-panel="runs"]');
  const timeline = panel.querySelector('[data-wf-zcode-timeline]');
  const fallback = panel.querySelector('[data-wf-run-graph]');
  const roster = panel.querySelector('.wf-zcode-roster');
  return {visible: !panel.hidden, zcodeRendered: Boolean(timeline?.firstElementChild), fallbackHidden: fallback?.hidden, rosterCollapsed: !roster?.open};
})()`);
await shot('workflow-initial.png');
report.actorSession = await evaluate(`(async () => {
  const pill = [...document.querySelectorAll('[data-wf-zcode-timeline] button[data-agent-open]')]
    .find((node) => node.textContent.includes('定位状态栏遮挡'));
  pill?.click();
  await new Promise(resolve => setTimeout(resolve, 80));
  const result = document.querySelector('[data-wf-zcode-session] .wf-msg-body strong');
  return {selected: document.querySelector('[data-wf-run-node]').textContent.includes('定位状态栏遮挡'), markdown: result?.textContent || '', requested: window.__calls.some(url => url.includes('actor-session?') && url.includes('nodeId=s1'))};
})()`);
if (!report.actorSession.selected || !report.actorSession.requested || report.actorSession.markdown !== '标题处理完成') {
  throw Error('ZCode 节点未打开对应的会话');
}
await shot('workflow-actor-session.png');
report.actorSession.independent = await evaluate(`(() => {
  const panel = document.querySelector('[data-wf-view-panel="runs"]');
  const box = panel.querySelector('[data-wf-zcode-session]');
  return {hostOpen: document.querySelector('[data-workflow-studio]').classList.contains('wf-actor-open'),
    timelineHidden: getComputedStyle(panel.querySelector('[data-wf-zcode-timeline]')).display === 'none',
    runsHidden: getComputedStyle(panel.querySelector('[data-wf-runs]')).display === 'none',
    rosterHidden: getComputedStyle(panel.querySelector('.wf-zcode-roster')).display === 'none',
    nodeHidden: getComputedStyle(panel.querySelector('[data-wf-run-node]')).display === 'none',
    hasBack: Boolean(box?.querySelector('[data-wf-zcode-back]'))};
})()`);
if (!report.actorSession.independent.hostOpen || !report.actorSession.independent.timelineHidden || !report.actorSession.independent.runsHidden || !report.actorSession.independent.hasBack) {
  throw Error('参与者会话不是独立视图或未隐藏图/运行列表');
}
await evaluate(`document.querySelector('[data-wf-zcode-back]').click()`);
await sleep(300);
report.actorSession.back = await evaluate(`(() => {
  const panel = document.querySelector('[data-wf-view-panel="runs"]');
  return {hostOpen: document.querySelector('[data-workflow-studio]').classList.contains('wf-actor-open'),
    timelineVisible: getComputedStyle(panel.querySelector('[data-wf-zcode-timeline]')).display !== 'none',
    runsVisible: getComputedStyle(panel.querySelector('[data-wf-runs]')).display !== 'none',
    selectedKept: panel.querySelector('[data-wf-run-node]').textContent.includes('定位状态栏遮挡'),
    sessionEmpty: !panel.querySelector('[data-wf-zcode-session]').textContent.trim()};
})()`);
if (report.actorSession.back.hostOpen || !report.actorSession.back.timelineVisible || !report.actorSession.back.runsVisible || !report.actorSession.back.selectedKept) {
  throw Error('返回后未恢复原图、运行列表或节点选择');
}
await shot('workflow-actor-back.png');
await evaluate(`document.querySelector('[data-wf-view="studio"]').click()`);
report.studio = await evaluate(`(() => {
  const header = document.querySelector('.wf-header');
  const slot = header.querySelector('[data-wf-header-primary]');
  const primary = slot?.querySelector('button');
  const graph = document.querySelector('.wf-graph');
  const glass = getComputedStyle(document.querySelector('.wf-plan-panel'));
  const group = document.querySelector('[data-wf-graph-group]');
  return {
    hasStudioClass: document.querySelector('[data-workflow-studio]').classList.contains('workflow-studio'),
    headerTitle: header.querySelector('h1')?.textContent || '',
    headerStatus: header.querySelector('.wf-header-status')?.textContent || '',
    primary: primary?.textContent.trim() || '',
    primaryMode: slot?.dataset.mode || '',
    primaryAbove: Boolean(primary) && primary.getBoundingClientRect().top < graph.getBoundingClientRect().top,
    backdrop: glass.backdropFilter || glass.webkitBackdropFilter,
    glassAlpha: glass.backgroundColor,
    parallelGroups: document.querySelectorAll('[data-wf-graph-group]').length,
    parallelLabel: group?.querySelector('.wf-graph-group-label')?.textContent || '',
    graphNodes: document.querySelectorAll('[data-wf-graph-step]').length,
    overflow: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
  };
})()`);
// Selecting a step reveals only its editor; the graph itself stays fully visible.
report.studio.selected = await evaluate(`(() => {
  document.querySelector('[data-wf-graph-step="s3"]').click();
  const cards = [...document.querySelectorAll('[data-step-id]')];
  return {shown: cards.filter((card) => !card.hidden).length,
    title: cards.find((card) => !card.hidden)?.querySelector('[data-step-title]')?.value || '',
    pressed: document.querySelector('[data-wf-graph-step="s3"]').getAttribute('aria-pressed')};
})()`);
await shot('studio-desktop.png');

report.studio.chat = await evaluate(`(() => {
  const thread = document.querySelector('[data-wf-thread]');
  const bodies = [...thread.querySelectorAll('.wf-msg-body')];
  return {bubbles: bodies.length,
    userBold: Boolean(thread.querySelector('.wf-msg.user strong')),
    userList: thread.querySelectorAll('.wf-msg.user ol li').length,
    assistantBold: Boolean(thread.querySelector('.wf-msg.assistant strong')),
    assistantList: thread.querySelectorAll('.wf-msg.assistant ul li').length,
    code: thread.querySelectorAll('.wf-msg.assistant pre code').length,
    scripts: thread.querySelectorAll('script').length,
    overflow: thread.scrollWidth - thread.clientWidth};
})()`);

await evaluate(`document.querySelector('[data-wf-view="runs"]').click()`);
await sleep(500);
await evaluate(`document.querySelector('[data-wf-run-open="run-1"]').click()`);
await sleep(800);
report.run = await evaluate(`(() => {
  const detail = document.querySelector('[data-wf-run-detail]');
  const collab = detail.querySelector('.wf-collab');
  const boxes = [...collab.querySelectorAll('.wf-collab-body')];
  return {
    graph: Boolean(detail.querySelector('[data-wf-run-graph] .wrg')),
    heading: collab.querySelector('.wf-collab-head')?.textContent || '',
    routes: [...collab.querySelectorAll('.wf-msg-route')].map((node) => node.textContent),
    bold: boxes.some((box) => box.querySelector('strong')),
    list: boxes.reduce((sum, box) => sum + box.querySelectorAll('li').length, 0),
    code: boxes.reduce((sum, box) => sum + box.querySelectorAll('code').length, 0),
    hasClose: Boolean(detail.querySelector('[data-wf-run-close]')),
    overflow: detail.scrollWidth - detail.clientWidth,
  };
})()`);
await shot('studio-runs.png');

// 窄屏再开一次参与者会话：仍是独立视图且不横向溢出，返回后恢复桌面指标继续原流程。
await metrics(390);
await sleep(400);
await evaluate(`(() => {
  const pill = [...document.querySelectorAll('[data-wf-zcode-timeline] button[data-agent-open]')]
    .find((node) => node.textContent.includes('定位状态栏遮挡'));
  pill?.click();
})()`);
await sleep(500);
report.run.actorNarrow = await evaluate(`(() => {
  const doc = document.scrollingElement;
  const panel = document.querySelector('[data-wf-view-panel="runs"]');
  return {independent: document.querySelector('[data-workflow-studio]').classList.contains('wf-actor-open'),
    timelineHidden: getComputedStyle(panel.querySelector('[data-wf-zcode-timeline]')).display === 'none',
    overflow: doc.scrollWidth - doc.clientWidth,
    bold: Boolean(panel.querySelector('[data-wf-zcode-session] .wf-msg-body strong'))};
})()`);
if (!report.run.actorNarrow.independent || !report.run.actorNarrow.timelineHidden || !report.run.actorNarrow.bold || report.run.actorNarrow.overflow > 0) {
  throw Error('窄屏参与者会话不是独立视图或溢出');
}
await shot('studio-actor-390.png');
await evaluate(`document.querySelector('[data-wf-zcode-back]').click()`);
await sleep(300);
await metrics(1280);
await sleep(300);

report.run.closed = await evaluate(`(() => {
  document.querySelector('[data-wf-run-close]').click();
  return {rows: document.querySelectorAll('[data-wf-run-open]').length,
    detail: document.querySelector('[data-wf-run-detail]').textContent.trim(),
    headerStatus: document.querySelector('.wf-header-status')?.textContent || '',
    primary: document.querySelector('[data-wf-header-primary] button')?.textContent.trim() || '',
    primaryMode: document.querySelector('[data-wf-header-primary]')?.dataset.mode || '',
    primaryClickable: Boolean(document.querySelector('[data-wf-header-primary] button')?.disabled === false)};
})()`);

await metrics(390);
await sleep(500);
await evaluate(`document.querySelector('[data-wf-view="studio"]').click()`);
await sleep(400);
report.narrow = await evaluate(`(() => {
  const doc = document.scrollingElement;
  return {clientWidth: doc.clientWidth, scrollWidth: doc.scrollWidth, overflow: doc.scrollWidth - doc.clientWidth,
    header: Math.round(document.querySelector('.wf-header').getBoundingClientRect().width),
    primary: Math.round(document.querySelector('[data-wf-header-primary] button')?.getBoundingClientRect().height || 0),
    graphScroller: (() => { const graph = document.querySelector('.wf-graph'); return graph ? graph.scrollWidth - graph.clientWidth : -1; })(),
    graphInnerOnly: (() => { const graph = document.querySelector('.wf-graph'); return Boolean(graph) && getComputedStyle(graph).overflowX === 'auto'; })(),
    headerStacked: document.querySelector('.wf-header').getBoundingClientRect().height > 0};
})()`);
await shot('studio-390.png');

await metrics(390);
await navigate('http://127.0.0.1:' + port + '/dock');
await sleep(600);
report.dockNarrow = await evaluate(`(() => {
  const doc = document.scrollingElement;
  const dock = document.querySelector('.cwf-dock');
  const row = dock?.querySelector('.cwf-row');
  return {visible: Boolean(row) && !dock.hidden,
    overflow: doc.scrollWidth - doc.clientWidth,
    dockWidth: row ? Math.round(row.getBoundingClientRect().width) : 0,
    textClipped: row ? row.scrollWidth - row.clientWidth : -1,
    entry: document.querySelector('.cwf-entry')?.getAttribute('aria-label') || '',
    composerWidth: Math.round(document.querySelector('.composer').getBoundingClientRect().width || 0)};
})()`);
await shot('chat-dock-390.png');
await metrics(1280);
await navigate('http://127.0.0.1:' + port + '/dock');
await sleep(800);
report.dock = await evaluate(`(() => {
  const dock = document.querySelector('.cwf-dock');
  const row = dock?.querySelector('.cwf-row');
  return {visible: Boolean(row) && !dock.hidden,
    title: row?.querySelector('strong')?.textContent || '',
    progress: row?.querySelector('small')?.textContent || '',
    state: row?.querySelector('.cwf-row-state')?.textContent || '',
    hasDismiss: Boolean(row?.querySelector('.cwf-dismiss')),
    dockAboveComposer: Boolean(row) && row.getBoundingClientRect().bottom <= document.querySelector('.composer').getBoundingClientRect().top + 1,
    entry: document.querySelector('.cwf-entry')?.textContent || '',
    entryLabel: document.querySelector('.cwf-entry')?.getAttribute('aria-label') || ''};
})()`);
await shot('chat-dock.png');

report.dock.dismissed = await evaluate(`(() => {
  document.querySelector('.cwf-dismiss').click();
  return {hidden: document.querySelector('.cwf-dock').hidden,
    entryStillThere: !document.querySelector('.cwf-entry').hidden,
    stateUnchanged: document.querySelector('.cwf-entry')?.getAttribute('aria-label') || ''};
})()`);

report.dock.panel = await evaluate(`(async () => {
  document.querySelector('.cwf-entry').click();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const dialog = document.querySelector('.cwf-dialog');
  const list = dialog.querySelector('.cwf-list-row');
  list?.click();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const routes = [...dialog.querySelectorAll('.cwf-route')].map((node) => node.textContent);
  const bodies = [...dialog.querySelectorAll('.cwf-md')];
  return {open: dialog.open, rows: dialog.querySelectorAll('.cwf-list-row').length,
    nodes: dialog.querySelectorAll('.cwf-node').length, routes,
    bold: bodies.some((body) => body.querySelector('strong')),
    list: bodies.reduce((sum, body) => sum + body.querySelectorAll('li').length, 0),
    overflow: dialog.scrollWidth - dialog.clientWidth};
})()`);
await shot('chat-panel.png');
report.dock.session = await evaluate(`(async () => {
  const dialog = document.querySelector('.cwf-dialog');
  const nodeBtn = [...dialog.querySelectorAll('.cwf-node')].find((b) => b.textContent.includes('重写工具栏'));
  nodeBtn?.click();
  await new Promise((resolve) => setTimeout(resolve, 200));
  dialog.querySelector('.cwf-open-session')?.click();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const session = dialog.querySelector('.cwf-session');
  return {independent: dialog.classList.contains('cwf-session-mode'),
    nodesHidden: getComputedStyle(dialog.querySelector('.cwf-nodes')).display === 'none',
    title: session?.querySelector('.cwf-card-head strong')?.textContent || '',
    bold: Boolean(session?.querySelector('.cwf-md strong')),
    hasBack: Boolean(session?.querySelector('.cwf-back'))};
})()`);
if (!report.dock.session.independent || !report.dock.session.nodesHidden || !report.dock.session.bold || !report.dock.session.hasBack) {
  throw Error('网关参与者会话不是独立视图');
}
await shot('chat-session.png');
report.dock.sessionBack = await evaluate(`(async () => {
  const dialog = document.querySelector('.cwf-dialog');
  dialog.querySelector('.cwf-session .cwf-back')?.click();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const pressed = dialog.querySelector('.cwf-node[aria-pressed="true"]');
  return {independent: dialog.classList.contains('cwf-session-mode'),
    nodesVisible: getComputedStyle(dialog.querySelector('.cwf-nodes')).display !== 'none',
    pressed: pressed?.textContent || '',
    detail: dialog.querySelector('.cwf-card-head strong')?.textContent || '',
    hasSessionButton: Boolean(dialog.querySelector('.cwf-open-session'))};
})()`);
if (report.dock.sessionBack.independent || !report.dock.sessionBack.nodesVisible || !report.dock.sessionBack.pressed.includes('重写工具栏')) {
  throw Error('网关返回后未恢复原节点选择');
}
report.dock.closed = await evaluate(`(() => {
  document.querySelector('.cwf-close').click();
  return {open: document.querySelector('.cwf-dialog').open,
    entryStillThere: !document.querySelector('.cwf-entry').hidden};
})()`);

await evaluate(`window.__finish()`);
await sleep(600);
report.dock.finished = await evaluate(`(() => ({
  dockHidden: document.querySelector('.cwf-dock').hidden,
  entry: document.querySelector('.cwf-entry')?.getAttribute('aria-label') || '',
}))()`);
await shot('chat-finished.png');

console.log(JSON.stringify({...report, shots}, null, 2));
ws.close();
profile.kill();
server.close();
await sleep(250);
try { fs.rmSync(userData, {recursive: true, force: true, maxRetries: 3}); } catch {}
