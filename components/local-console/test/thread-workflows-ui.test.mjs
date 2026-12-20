// The chat-page workflow dock: dismissal, automatic disappearance and opening
// the detail panel. The module is framework-free, so the fixture supplies the
// console's element helpers and a stubbed gateway.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const source = fileURLToPath(new URL('../../../server/public/console-workflows.js', import.meta.url));

function markup() {
  return `<!doctype html><html><head></head><body>
    <div class="chat-header"><div class="chat-header-actions">
      <button id="conversationParentBack"></button>
      <button id="conversationAgents"></button>
    </div></div>
    <div class="composer-wrap">
      <div id="goalDock" hidden></div>
      <div class="composer" id="composer"><textarea id="prompt"></textarea></div>
    </div>
  </body></html>`;
}

function install(window) {
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true});
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    window.HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
      this.dispatchEvent(new window.Event('close'));
    };
  }
}

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
const button = (label, fn, cls) => {
  const node = el('button', cls || 'text-button', label);
  node.onclick = fn;
  return node;
};

// A "chat message" body: the console's markdownNode returns a node with the
// sanitized HTML. The fixture only records that the dock routes messages
// through it, and that raw HTML does not survive.
function markdownNode(text) {
  const node = el('div', 'markdown');
  node.innerHTML = String(text ?? '').replace(/</g, '&lt;').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  return node;
}

function stateFor(overrides = {}) {
  return {connected: true, page: 'chat', threadId: 'thread-1', capabilities: ['workflow-thread-activity'], ...overrides};
}

function activity(rows) {
  return {workflows: rows};
}

function workflowView(status = 'running') {
  return {
    id: 'wf-1', title: '夜间界面优化', status,
    nodes: [
      {nodeId: 'n1', title: '定位', model: 'zcode::ecnu-max', status: status === 'completed' ? 'completed' : 'completed', activity: ''},
      {nodeId: 'n2', title: '实现', model: 'zcode::ecnu-max', status: status === 'completed' ? 'completed' : 'running', activity: '修改 Settings.kt'},
    ],
    messages: [{id: 'm1', from: 'n1', to: 'n2', text: '**定位结果**：`Settings.kt:42`', createdAt: '2026-12-10T10:00:00Z'}],
  };
}

function fixture({rows = [{id: 'wf-1', title: '夜间界面优化', runId: 'run-1', status: 'running', nodes: [{nodeId: 'n2', status: 'running', title: '实现'}]}], view = workflowView(), state = stateFor()} = {}) {
  const dom = new JSDOM(markup(), {url: 'http://127.0.0.1:25820/console', pretendToBeVisual: true});
  install(dom.window);
  let liveState = state;
  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url.includes('thread-activity')) return activity(rows);
    if (url.includes('/view?')) return view;
    throw Error('unexpected ' + url);
  };
  const controller = import('file://' + source.replace(/\\/g, '/') + '?c=' + Math.random()).then((module) =>
    module.createThreadWorkflows({api, run: (fn) => fn(), el, button, toast: () => {}, errorMessage: (error) => error.message, getState: () => liveState, markdownNode}));
  return {dom, calls, controller, setState: (next) => { liveState = next; }};
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(check, label, limit = 80) {
  for (let index = 0; index < limit; index++) {
    if (check()) return;
    await tick();
  }
  throw Error('等待超时：' + label);
}

test('the dock shows a running workflow, dismisses only the banner and opens details', async () => {
  const {dom, calls, controller} = fixture();
  const workflows = await controller;
  workflows.render();
  await waitFor(() => dom.window.document.querySelector('.cwf-row'), 'dock row');
  const dock = dom.window.document.querySelector('.cwf-dock');
  assert.equal(dock.hidden, false);
  assert.match(dock.textContent, /夜间界面优化/);
  assert.match(dock.textContent, /运行中/);
  // 活动行只有后端在本会话投影里返回的节点；当前步骤按它自己的序号显示。
  assert.match(dock.textContent, /1\/1 · 实现/);

  // 收起只隐藏提示，不发停止请求，任务保持当前状态。
  dom.window.document.querySelector('.cwf-dismiss').click();
  assert.equal(dock.hidden, true);
  assert.equal(calls.some((url) => /stop/.test(url)), false);

  // 入口仍在，且活动计数不因收起而消失。
  const entry = dom.window.document.querySelector('.cwf-entry');
  assert.equal(entry.hidden, false);
  assert.match(entry.getAttribute('aria-label'), /1 个在运行/);

  // 从入口打开列表，再进详情：节点、协作消息都由真实记录渲染。
  entry.click();
  await tick();
  const dialog = dom.window.document.querySelector('.cwf-dialog');
  assert.equal(dialog.open, true);
  assert.ok(dialog.querySelector('.cwf-list-row'));
  dialog.querySelector('.cwf-list-row').click();
  await waitFor(() => dialog.querySelector('.cwf-card'), 'panel detail');
  assert.match(dialog.querySelector('.cwf-nodes').textContent, /定位/);
  assert.match(dialog.querySelector('.cwf-nodes').textContent, /实现/);
  const messages = dialog.querySelector('.cwf-messages');
  assert.match(messages.querySelector('.cwf-route').textContent, /定位/);
  assert.match(messages.querySelector('.cwf-route').textContent, /实现/);
  assert.match(messages.querySelector('.cwf-md').innerHTML, /<strong>定位结果<\/strong>/);
  assert.equal(messages.querySelector('script'), null);
  assert.equal(dialog.querySelectorAll('.cwf-md raw').length, 0);

  // 右上角关闭：面板收起，入口与历史仍在。
  dialog.querySelector('.cwf-close').click();
  assert.equal(dialog.open, false);
  assert.equal(dom.window.document.querySelector('.cwf-entry').hidden, false);
  workflows.reset();
  dom.window.close();
});

test('a finished run leaves the chat body on its own while the entry and history stay', async () => {
  const dom = new JSDOM(markup(), {url: 'http://127.0.0.1:25820/console', pretendToBeVisual: true});
  install(dom.window);
  let rows = [{id: 'wf-1', title: '夜间界面优化', runId: 'run-1', status: 'running', nodes: [{nodeId: 'n2', status: 'running', title: '实现'}]}];
  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url.includes('thread-activity')) return activity(rows);
    if (url.includes('/view?')) return workflowView(rows[0]?.status === 'completed' ? 'completed' : 'running');
    throw Error('unexpected ' + url);
  };
  const state = stateFor();
  const workflows = await import('file://' + source.split(String.fromCharCode(92)).join('/') + '?c=' + Math.random())
    .then((module) => module.createThreadWorkflows({api, run: (fn) => fn(), el, button, toast: () => {}, errorMessage: (error) => error.message, getState: () => state, markdownNode}));
  workflows.render();
  await waitFor(() => dom.window.document.querySelector('.cwf-row'), 'dock row');
  const dock = dom.window.document.querySelector('.cwf-dock');
  assert.equal(dock.hidden, false);

  // 运行结束后重读：条子自己消失，不等人关；入口仍可打开历史。
  rows = [{id: 'wf-1', title: '夜间界面优化', runId: 'run-1', status: 'completed', nodes: [{nodeId: 'n2', status: 'completed', title: '实现'}]}];
  workflows.changed({threadId: 'thread-1'});
  await waitFor(() => dock.hidden === true, 'dock auto-hidden');
  const entry = dom.window.document.querySelector('.cwf-entry');
  assert.equal(entry.hidden, false);
  entry.click();
  await tick();
  const dialog = dom.window.document.querySelector('.cwf-dialog');
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /夜间界面优化/);
  assert.match(dialog.textContent, /已完成/);
  dialog.close();
  workflows.reset();
  dom.window.close();
});

test('a thread without workflows keeps the entry hidden and the body unchanged', async () => {
  const {dom, controller, calls} = fixture({rows: []});
  const workflows = await controller;
  workflows.render();
  await waitFor(() => calls.some((url) => url.includes('thread-activity')), 'activity read');
  const dock = dom.window.document.querySelector('.cwf-dock');
  const entry = dom.window.document.querySelector('.cwf-entry');
  assert.equal(dock.hidden, true);
  assert.equal(entry.hidden, true);
  workflows.reset();
  dom.window.close();
});

test('a disconnected chat or another page stops reading and clears its rows', async () => {
  const {dom, controller, setState, calls} = fixture();
  const workflows = await controller;
  workflows.render();
  await waitFor(() => dom.window.document.querySelector('.cwf-row'), 'dock row');
  const reads = calls.length;
  setState(stateFor({connected: false}));
  workflows.render();
  await tick();
  assert.equal(dom.window.document.querySelector('.cwf-dock').hidden, true);
  assert.equal(dom.window.document.querySelector('.cwf-entry').hidden, true);
  // 断开后不再发起新读取。
  assert.ok(calls.length <= reads + 1);
  workflows.reset();
  dom.window.close();
});
