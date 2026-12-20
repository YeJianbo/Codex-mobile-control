// Interaction fixture for ui/remote-mcp.js. It loads the real module against a
// jsdom page and a stubbed fetch, so rendering, state transitions and focus
// handling are exercised without a running console.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

// Both files are resolved next to this test so the fixture always exercises the
// module in its own tree, not a copy elsewhere on disk.
const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(here, '..', 'ui', 'remote-mcp.js');
const css = path.join(here, '..', 'ui', 'remote-mcp.css');

function page({route, body = ''} = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
    url: 'http://127.0.0.1:25818/',
    pretendToBeVisual: true,
  });
  const {window} = dom;
  window.document.head.innerHTML = '<meta name="local-token" content="tok">';
  window.document.querySelector('#app').innerHTML = route;
  return {dom, window};
}

async function load(window) {
  // The page module uses browser globals directly; expose this fixture's
  // window before importing a fresh copy of the module.
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true});
  Object.defineProperty(globalThis, 'localStorage', {value: window.localStorage, configurable: true});
  globalThis.FormData = window.FormData;
  globalThis.location = window.location;
  const module = await import('file://' + source.replace(/\\/g, '/') + '?t=' + Date.now() + Math.random());
  module.bind(window.document.querySelector('#app'));
  return module;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function jsonFetch(window, handler) {
  const calls = [];
  window.fetch = async (url, init = {}) => {
    const call = {url, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers};
    calls.push(call);
    const result = await handler(call);
    return {
      ok: result.status ? result.status < 400 : true,
      status: result.status || 200,
      json: async () => result.value,
    };
  };
  // The module resolves fetch from the Node global, not from jsdom's window.
  globalThis.fetch = window.fetch;
  return calls;
}

const base = {
  configured: true,
  publicUrl: 'https://gemini.example.com/mcp',
  workspaces: [
    {id: 'gateway', label: '控制台', path: 'F:/Code/Codex-mobile-control', access: 'write'},
    {id: 'docs', label: '文档', path: 'F:/Code/documents', access: 'read'},
  ],
  availableProjects: [{id: 'a1b2c3d4e5f60718', name: '网关', path: 'F:/other'}],
};

// 1. 渲染：地址可复制、白名单只列已开放项目、表单默认只读。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  const calls = jsonFetch(window, () => ({value: base}));
  let copied = '';
  window.navigator.clipboard = {writeText: async (value) => { copied = value; }};
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  assert.equal(host.getAttribute('aria-busy'), 'false');
  assert.match(host.textContent, /远程 MCP/);
  assert.match(host.textContent, /在 Gemini 里用 @ 选择这个应用，再选择项目。/);
  assert.equal(host.querySelectorAll('.rmcp-item').length, 2);
  assert.deepEqual([...host.querySelectorAll('.rmcp-tag')].map((n) => n.textContent), ['可编辑', '只读']);
  // 每行都给出远端实际使用的项目代号，且可点击复制。
  assert.deepEqual([...host.querySelectorAll('[data-rmcp-code]')].map((n) => n.dataset.rmcpCode), ['gateway', 'docs']);
  assert.match(host.querySelector('[data-rmcp-code="gateway"]').textContent, /代号 gateway/);
  host.querySelector('[data-rmcp-code="docs"]').click();
  await tick();
  assert.equal(copied, 'docs');
  assert.match(host.querySelector('[data-rmcp-code="docs"]').textContent, /已复制代号/);
  assert.equal(host.querySelector('input[name=access][value=read]').checked, true);
  assert.equal(host.querySelector('input[name=access][value=write]').checked, false);
  assert.equal(host.querySelector('[data-rmcp-form] select').value, 'a1b2c3d4e5f60718');
  // 项目下拉只含 availableProjects，不含已开放目录。
  assert.equal(host.querySelectorAll('[data-rmcp-form] option').length, 1);
  assert.match(host.querySelector('.rmcp-url').value, /gemini\.example\.com\/mcp/);
  host.querySelector('[data-rmcp-copy]').click();
  await tick();
  assert.equal(copied, 'https://gemini.example.com/mcp');
  assert.equal(host.querySelector('[data-rmcp-copy-status]').textContent, '已复制');
  // 请求走本机 token，不读 OAuth 密钥。
  assert.equal(calls[0].url, '/api/gemini-mcp/workspaces');
  assert.equal(calls[0].headers['x-local-token'], 'tok');
  window.close();
}

// 2. 未配置态：只给有效信息，不带表单和地址。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  jsonFetch(window, () => ({value: {configured: false, workspaces: [], availableProjects: []}}));
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  assert.match(host.textContent, /尚未配置/);
  assert.match(host.textContent, /gemini-mcp\.json/);
  assert.equal(host.querySelector('[data-rmcp-form]'), null);
  assert.equal(host.querySelector('.rmcp-url'), null);
  window.close();
}

// 3. 添加成功：POST 只带 projectId/access，保留可选项目焦点。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  let added = null;
  jsonFetch(window, (call) => {
    if (call.url.endsWith('/workspaces/add')) {
      added = call.body;
      return {value: {
        ...base,
        workspaces: [...base.workspaces, {id: 'project-a1b2c3d4e5f60718', label: '网关', path: 'F:/other', access: 'read'}],
        availableProjects: [],
      }};
    }
    return {value: base};
  });
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  const form = host.querySelector('[data-rmcp-form]');
  form.querySelector('input[value=write]').checked = true;
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  await tick();
  assert.deepEqual(added, {projectId: 'a1b2c3d4e5f60718', access: 'write'});
  assert.equal(host.querySelectorAll('.rmcp-item').length, 3);
  assert.match(host.textContent, /已添加“网关”。/);
  // 没有可选项目时不渲染表单，焦点落到项目标题。
  assert.equal(host.querySelector('[data-rmcp-form]'), null);
  assert.equal(window.document.activeElement?.hasAttribute('data-rmcp-projects-title'), true);
  window.close();
}

// 4. 添加失败：错误写在表单内并聚焦，控件恢复可用。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  let attempts = 0;
  jsonFetch(window, (call) => {
    if (call.url.endsWith('/workspaces/add')) {
      attempts++;
      return {status: 409, value: {error: '该项目已在远程 MCP 白名单中'}};
    }
    return {value: base};
  });
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  const form = host.querySelector('[data-rmcp-form]');
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  await tick();
  assert.equal(attempts, 1);
  const message = form.querySelector('[data-rmcp-message]');
  assert.equal(message.textContent, '该项目已在远程 MCP 白名单中');
  assert.equal(window.document.activeElement, message);
  assert.equal(form.getAttribute('aria-busy'), 'false');
  assert.equal(form.querySelector('button[type=submit]').disabled, false);
  assert.equal(form.querySelector('button[type=submit]').textContent, '添加项目');
  // 失败后仍保留表单与已选项目，可直接重试。
  assert.equal(host.querySelector('[data-rmcp-form] select').value, 'a1b2c3d4e5f60718');
  window.close();
}

// 5. 在途状态：提交期间控件禁用、按钮显示进行中，重复 submit 不再发请求。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  let resolveAdd;
  let addCalls = 0;
  jsonFetch(window, (call) => {
    if (call.url.endsWith('/workspaces/add')) {
      addCalls++;
      return new Promise((resolve) => { resolveAdd = resolve; });
    }
    return {value: base};
  });
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  const form = host.querySelector('[data-rmcp-form]');
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  assert.equal(form.getAttribute('aria-busy'), 'true');
  assert.equal(form.querySelector('select').disabled, true);
  assert.equal(form.querySelector('button[type=submit]').textContent, '添加中…');
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  assert.equal(addCalls, 1);
  resolveAdd({value: {...base, availableProjects: []}});
  await tick();
  await tick();
  assert.equal(host.querySelector('[data-rmcp-form]'), null);
  window.close();
}

// 6. 读取失败：显示错误与重试，重试重新请求。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  let attempts = 0;
  jsonFetch(window, () => {
    attempts++;
    return attempts === 1
      ? {status: 502, value: {error: '管理服务暂不可用'}}
      : {value: base};
  });
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  assert.match(host.textContent, /管理服务暂不可用/);
  host.querySelector('[data-rmcp-retry]').click();
  await tick();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(host.querySelectorAll('.rmcp-item').length, 2);
  window.close();
}

// 7. 管理台：读 cmc.token，不读 meta local-token。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  window.document.head.innerHTML = '<meta name="local-api-base" content="/api/console-management/">';
  window.localStorage.setItem('cmc.token', 'pair-token');
  const calls = jsonFetch(window, () => ({value: base}));
  await load(window);
  await tick();
  assert.equal(calls[0].url, '/api/console-management/gemini-mcp/workspaces');
  assert.equal(calls[0].headers.Authorization, 'Bearer pair-token');
  assert.equal(calls[0].headers['x-local-token'], undefined);
  window.close();
}

// 8. 样式契约：390px 下无横向依赖，地址行允许折行，权限单选可见。
{
  const text = fs.readFileSync(css, 'utf8');
  assert.match(text, /@media \(max-width:700px\)/);
  assert.match(text, /\.rmcp-url-row \.rmcp-url\{flex-basis:100%\}/);
  assert.match(text, /\.rmcp-access input\{[^}]*width:16px/);
  assert.match(text, /\.rmcp-message:focus-visible/);
  assert.match(text, /\.rmcp-panel h2:focus-visible/);
  // 面板本身不设固定像素宽度（媒体查询里的断点不算布局宽度）。
  assert.doesNotMatch(text, /(?:^|[;{]\s*)(?:min-|max-)?width:\s*\d{3,}px/);
  assert.doesNotMatch(text, /overflow-x:\s*(auto|scroll)/);
}

// 9. 离开页面再进入：旧页面的 POST 成功不能覆盖新页面的 state/busy/焦点；
//    新页一开始就能看到已有项目，但因为写入还在途，添加入口是禁用的。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  let resolveWrite;
  let posts = 0;
  let gets = 0;
  // The POST resolving is not the same as the server having committed it: the
  // fixture only starts returning the new row once this flips.
  let committed = false;
  const serverTruth = {
    ...base,
    workspaces: [...base.workspaces, {id: 'project-late', label: '迟到写入项目', path: 'F:/late', access: 'read'}],
    // 保留一个可选项目，解锁后仍能看到表单，从而验证 guard 解除。
    availableProjects: [{id: 'a1b2c3d4e5f60718', name: '网关', path: 'F:/other'}],
  };
  const postOnlyValue = {
    workspaces: [{id: 'project-post-body', label: 'POST 响应体里的项目', path: 'F:/post', access: 'read'}],
    availableProjects: [],
  };
  jsonFetch(window, (call) => {
    if (call.url.endsWith('/workspaces/add')) {
      posts++;
      return new Promise((resolve) => { resolveWrite = resolve; });
    }
    gets++;
    return {value: committed ? serverTruth : base};
  });
  await load(window);
  await tick();
  window.document.querySelector('[data-remote-mcp] [data-rmcp-form]')
    .dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  assert.equal(posts, 1);

  // 离开再进入：新页面立即读取并显示已有项目（提交尚未落库）。
  const root = window.document.querySelector('#app');
  root.replaceChildren();
  const container = window.document.createElement('div');
  container.innerHTML = '<section data-remote-mcp></section>';
  root.append(container);
  window.remoteMcpBind(container);
  await tick();
  await tick();
  const host = container.querySelector('[data-remote-mcp]');
  assert.ok(gets >= 2, 're-entry must read immediately');
  assert.equal(host.querySelectorAll('.rmcp-item').length, 2);
  // 写入仍在途，添加入口与表单提交都被同一条 guard 挡下。
  const form = host.querySelector('[data-rmcp-form]');
  assert.equal(form.querySelector('button[type=submit]').disabled, true);
  assert.equal(form.querySelector('button[type=submit]').textContent, '添加中…');
  form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  assert.equal(posts, 1, 'detached page submission must not start another write');

  // 旧写入迟到成功。POST 响应体故意与服务器数据不同：新页面只能靠重读，
  // 不能把旧响应体当列表显示。
  committed = true;
  resolveWrite({value: postOnlyValue});
  await tick();
  await tick();
  await tick();
  assert.equal(posts, 1, 'no POST replay');
  assert.equal(host.querySelectorAll('.rmcp-item').length, 3);
  assert.match(host.textContent, /迟到写入项目/);
  assert.doesNotMatch(host.textContent, /POST 响应体里的项目/);
  assert.doesNotMatch(host.textContent, /已添加/);
  const relaxed = host.querySelector('[data-rmcp-form]');
  // 重读成功后页面不再忙碌；aria-busy 只是其中一种表现。
  assert.notEqual(relaxed.getAttribute('aria-busy'), 'true');
  assert.equal(relaxed.querySelector('button[type=submit]').disabled, false);
  window.close();
}

// 10. 旧页面的失败只能解锁新页面：不显示旧错误、不改文案、不抢焦点。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  let rejectWrite;
  let posts = 0;
  jsonFetch(window, (call) => {
    if (call.url.endsWith('/workspaces/add')) {
      posts++;
      return new Promise((_resolve, reject) => { rejectWrite = reject; });
    }
    return {value: base};
  });
  await load(window);
  await tick();
  window.document.querySelector('[data-remote-mcp] [data-rmcp-form]')
    .dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();

  const root = window.document.querySelector('#app');
  root.replaceChildren();
  const container = window.document.createElement('div');
  container.innerHTML = '<section data-remote-mcp></section>';
  root.append(container);
  window.remoteMcpBind(container);
  await tick();
  await tick();
  const host = container.querySelector('[data-remote-mcp]');
  const form = host.querySelector('[data-rmcp-form]');
  assert.equal(form.querySelector('button[type=submit]').disabled, true);

  const focusedBefore = window.document.activeElement;
  rejectWrite(Error('旧页面的写入失败'));
  await tick();
  await tick();
  await tick();

  // 失败落定后新页面重新读取并解锁；旧错误不出现在这里。
  assert.equal(posts, 1);
  assert.equal(host.querySelectorAll('.rmcp-item').length, 2);
  assert.doesNotMatch(host.textContent, /旧页面的写入失败/);
  const relaxed = host.querySelector('[data-rmcp-form]');
  assert.equal(relaxed.getAttribute('aria-busy'), 'false');
  assert.equal(relaxed.querySelector('button[type=submit]').disabled, false);
  assert.equal(relaxed.querySelector('[data-rmcp-message]').textContent, '');
  // 旧回调不抢焦点：焦点没有被移到新页的标题或下拉。
  assert.notEqual(window.document.activeElement?.hasAttribute('data-rmcp-projects-title'), true);
  assert.notEqual(window.document.activeElement, relaxed.querySelector('select'));
  assert.equal(window.document.activeElement, focusedBefore);
  window.close();
}

// 11. 同一新页面上，旧 POST 落定触发的第二次 GET 先返回。
//     晚到的首次 GET 不能覆盖新列表。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  const reads = [];
  let resolveWrite;
  let posts = 0;
  let gets = 0;
  jsonFetch(window, (call) => {
    if (call.url.endsWith('/workspaces/add')) {
      posts++;
      return new Promise((resolve) => { resolveWrite = resolve; });
    }
    gets++;
    return new Promise((resolve) => { reads.push(resolve); });
  });
  // 第一页发起写入后离开；新页绑定，但写入仍属于上一页。
  await load(window);
  reads[0]({value: base});
  await tick();
  window.document.querySelector('[data-remote-mcp] [data-rmcp-form]')
    .dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
  await tick();
  assert.equal(posts, 1);

  const root = window.document.querySelector('#app');
  root.replaceChildren();
  const container = window.document.createElement('div');
  container.innerHTML = '<section data-remote-mcp></section>';
  root.append(container);
  window.remoteMcpBind(container);
  await tick();
  const host = container.querySelector('[data-remote-mcp]');
  assert.equal(gets, 2, 'old page plus new page each read once');
  // 新页首次 GET 仍在途，此时旧写入落定，触发同一 host 的第二次 GET。
  resolveWrite({value: base});
  await tick();
  await tick();
  assert.equal(gets, 3, 'settlement triggers a re-read on the current page');

  const fresh = {
    ...base,
    workspaces: [...base.workspaces, {id: 'project-fresh', label: '较新的列表', path: 'F:/fresh', access: 'read'}],
  };
  // 后发起的第二次读取先完成，显示新列表。
  reads.at(-1)({value: fresh});
  await tick();
  await tick();
  assert.equal(host.querySelectorAll('.rmcp-item').length, 3);
  assert.match(host.textContent, /较新的列表/);

  // 更早的首次 GET 随后才回来，必须因为 readTicket 过期被丢弃。
  reads[reads.length - 2]({value: base});
  await tick();
  await tick();
  assert.equal(host.querySelectorAll('.rmcp-item').length, 3);
  assert.match(host.textContent, /较新的列表/);
  assert.equal(posts, 1, 'no POST replay');
  window.close();
}

// A failed refresh after a detached write leaves a retry and unlocks the form.
{
  const {window} = page({route: '<section data-remote-mcp></section><button id="outside">返回</button>'});
  let resolveWrite;
  let resolveRefresh;
  let reads = 0;
  const calls = jsonFetch(window, ({url}) => {
    if (url.endsWith('/workspaces/add')) return new Promise((resolve) => { resolveWrite = resolve; });
    if (++reads === 3) return new Promise((resolve) => { resolveRefresh = resolve; });
    return {value: base};
  });
  await load(window);
  await tick();
  window.document.querySelector('[data-rmcp-form]').dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));

  const root = window.document.querySelector('#app');
  const oldHost = root.querySelector('[data-remote-mcp]');
  const host = oldHost.cloneNode(false);
  delete host.dataset.rmcpBound;
  oldHost.replaceWith(host);
  window.remoteMcpBind(root);
  await tick();
  host.querySelector('[data-rmcp-copy]').focus();
  resolveWrite({value: base});
  await tick();
  assert.equal(host.querySelectorAll('.rmcp-item').length, 2);
  const outside = window.document.querySelector('#outside');
  outside.focus();
  resolveRefresh({status: 503, value: {error: '项目列表更新失败'}});
  await tick();

  assert.equal(host.getAttribute('aria-busy'), 'false');
  assert.equal(host.querySelectorAll('.rmcp-item').length, 2);
  assert.equal(host.querySelector('[data-rmcp-form] button[type=submit]').disabled, false);
  assert.equal(window.document.activeElement, outside);
  assert.match(host.textContent, /项目列表更新失败/);
  host.querySelector('[data-rmcp-retry]').click();
  await tick();
  assert.doesNotMatch(host.textContent, /项目列表更新失败/);
  assert.equal(calls.filter(({url}) => url.endsWith('/workspaces/add')).length, 1);
  window.close();
}

// 12. 已委派任务：入口懒加载、分页追加、子会话跳转；两套主机基址不同，接口相同。
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  const taskCalls = [];
  jsonFetch(window, (call) => {
    if (call.url.includes('remote-mcp-tasks')) {
      taskCalls.push(call);
      return call.url.includes('cursor=')
        ? {value: {tasks: [{taskId: 't-2', harness: 'pi', model: 'pi::m', title: '第二个任务', status: 'completed', updatedAt: '2026-12-11T09:00:00.000Z'}], hasMore: false}}
        : {value: {tasks: [{taskId: 't-1', sessionId: 'child-1', harness: 'zcode', model: 'zcode::m', title: '第一个任务', status: 'running', updatedAt: '2026-12-11T10:00:00.000Z'}], hasMore: true, nextCursor: 'cursor-1'}};
    }
    return {value: base};
  });
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  assert.match(host.textContent, /已委派任务/);
  assert.equal(taskCalls.length, 0, '配置读取不连带请求任务列表');
  host.querySelector('[data-rmcp-tasks-load]').click();
  await tick();
  await tick();
  assert.equal(taskCalls.length, 1);
  assert.equal(taskCalls[0].url, '/api/huddle/remote-mcp-tasks?limit=20');
  assert.equal(taskCalls[0].headers['x-local-token'], 'tok');
  assert.equal(host.querySelectorAll('.rmcp-task-item').length, 1);
  assert.match(host.textContent, /第一个任务/);
  assert.match(host.textContent, /运行中/);
  assert.match(host.textContent, /ZCode/);
  const link = host.querySelector('.rmcp-task-link');
  assert.equal(link.href, 'http://127.0.0.1:25818/console#thread=child-1');
  assert.equal(link.target, '_blank');
  host.querySelector('[data-rmcp-tasks-more]').click();
  await tick();
  await tick();
  assert.equal(taskCalls.length, 2);
  assert.match(taskCalls[1].url, /cursor=cursor-1/);
  assert.equal(host.querySelectorAll('.rmcp-task-item').length, 2);
  assert.match(host.textContent, /第二个任务/);
  assert.match(host.textContent, /已完成/);
  // 没有子会话的行只提示尚未建立，不给一个指错地方的跳转。
  assert.match(host.textContent, /尚未建立会话/);
  assert.equal(host.querySelector('[data-rmcp-tasks-more]'), null);
  host.querySelector('[data-rmcp-tasks-refresh]').click();
  await tick();
  await tick();
  assert.equal(host.querySelectorAll('.rmcp-task-item').length, 1, '刷新回到第一页');
  assert.match(host.textContent, /第一个任务/);
  window.close();
}
{
  const {window} = page({route: '<section data-remote-mcp></section>'});
  window.document.head.innerHTML = '<meta name="local-api-base" content="/api/console-management/">';
  window.localStorage.setItem('cmc.token', 'pair-token');
  const calls = jsonFetch(window, (call) => call.url.includes('remote-mcp-tasks')
    ? {value: {tasks: [], hasMore: false}}
    : {value: base});
  await load(window);
  await tick();
  const host = window.document.querySelector('[data-remote-mcp]');
  host.querySelector('[data-rmcp-tasks-load]').click();
  await tick();
  await tick();
  const taskCall = calls.find((call) => call.url.includes('remote-mcp-tasks'));
  assert.equal(taskCall.url, '/api/console-management/huddle/remote-mcp-tasks?limit=20');
  assert.equal(taskCall.headers.Authorization, 'Bearer pair-token');
  assert.match(host.textContent, /暂无已委派任务/);
  window.close();
}

console.log(JSON.stringify({fixture: 'remote-mcp', cases: 13, passed: 13}));
