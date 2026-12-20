// 全局活动页的浏览器行为：首屏只画运行中的条目，点开一条才发详情请求，
// 空态不编造条目，失败只落在局部。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const source = fileURLToPath(new URL('../ui/global-activity.js', import.meta.url));

function page() {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><div id="app"><section class="ga-page" data-global-activity></section></div></body></html>',
    {url: 'http://127.0.0.1:25818/', pretendToBeVisual: true},
  );
  const {window} = dom;
  window.document.head.innerHTML = '<meta name="local-token" content="tok">';
  return {dom, window};
}

function installGlobals(window) {
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true});
  Object.defineProperty(globalThis, 'localStorage', {value: window.localStorage, configurable: true});
  globalThis.AbortSignal = window.AbortSignal;
  globalThis.MutationObserver = window.MutationObserver;
}

function response(value, status = 200) {
  return {ok: status < 400, status, json: async () => value};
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
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return handler(String(url));
  };
  installGlobals(window);
  const module = await import('file://' + source.replace(/\\/g, '/') + '?case=' + Math.random());
  module.bind(window.document.querySelector('#app'));
  return {host: window.document.querySelector('[data-global-activity]'), calls};
}

const active = {
  projects: [{
    project: 'Codex-mobile-control', projectPath: 'F:/Code/Codex-mobile-control',
    entries: [
      {source: 'zcode', id: 'run-live', title: '夜间界面优化', status: 'running', tokens: 111650024,
        current: '实施工程师', model: 'account/bigmodel/GLM-5.3', actor: '实施工程师', harness: 'zcode',
        steps: {done: 3, total: 8, running: 1, failed: 0}, updatedAt: Date.now() - 60000},
      {source: 'studio', id: 'run-studio', title: '发版检查', status: 'waiting_approval', tokens: null,
        current: '跑测试', model: 'codex::m', actor: '', steps: {done: 1, total: 4, running: 1, failed: 0}, updatedAt: Date.now() - 120000},
    ],
  }],
  counts: {running: 2, zcode: 1, studio: 1, threads: 0},
  peerGrants: [{id: '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f', leftProject: 'one', rightProject: 'two', maxMessages: 6, createdAt: '2026-12-10T09:00:00Z'}],
  readAt: Date.now(),
};

test('首屏列出项目、状态、实测 token，项目名与当前角色都在', async () => {
  const {window} = page();
  const {host} = await mount(window, () => response(active));
  await waitFor(() => host.querySelector('[data-ga-open="zcode:run-live"]'), 'rows');
  const rows = [...host.querySelectorAll('[data-ga-open]')].map((row) => row.dataset.gaOpen);
  assert.deepEqual(rows, ['zcode:run-live', 'studio:run-studio']);
  const first = host.querySelector('[data-ga-open="zcode:run-live"]');
  assert.match(first.textContent, /夜间界面优化/);
  assert.equal(first.querySelector('.ga-title').textContent, '夜间界面优化');
  assert.equal(first.querySelector('.ga-status').textContent, '执行中');
  assert.match(first.querySelector('.ga-row-meta').textContent, /实施工程师/);
  // 1.1 亿 token 只出现在这一条；没有实测值的工作流行不显示 token。
  assert.match(first.querySelector('.ga-tokens').textContent, /亿 token/);
  assert.equal(host.querySelector('[data-ga-open="studio:run-studio"] .ga-tokens'), null);
  // 项目分组的标题和路径都在。
  assert.equal(host.querySelector('.ga-project h2').textContent, 'Codex-mobile-control');
  assert.equal(host.querySelector('.ga-project small').textContent, 'F:/Code/Codex-mobile-control');
  assert.equal(host.querySelector('.ga-head p').textContent, '2 个在跑');
  window.close();
});

test('空范围只显示空态，不编造任何条目', async () => {
  const {window} = page();
  const {host} = await mount(window, () => response({projects: [], counts: {running: 0}, peerGrants: [], readAt: Date.now()}));
  await waitFor(() => /现在没有在跑的运行/.test(host.textContent), 'empty state');
  assert.equal(host.querySelectorAll('[data-ga-open]').length, 0);
  assert.equal(host.querySelectorAll('[data-ga-grant]').length, 0);
  assert.equal(host.querySelector('.ga-head p'), null);
  window.close();
});

test('点开一条才读详情，节点与过程记录随后出现', async () => {
  const {window} = page();
  const {host, calls} = await mount(window, (url) => {
    if (url === '/api/activity') return response(active);
    if (url.startsWith('/api/activity/detail?')) {
      return response({
        source: 'zcode', id: 'run-live', title: '夜间界面优化', status: 'running', tokens: 111650024,
        nodes: [{id: 'ask#1#1', title: '实施工程师', model: 'account/bigmodel/GLM-5.3', status: 'running', activity: ''}],
        events: [{kind: 'log', text: '第 1 批完成', at: Date.now() - 30000}],
        peerMessages: [],
      });
    }
    throw Error('unexpected ' + url);
  });
  await waitFor(() => host.querySelector('[data-ga-open="zcode:run-live"]'), 'rows');
  // 首屏不发详情请求。
  assert.equal(calls.filter((url) => url.includes('detail')).length, 0);

  host.querySelector('[data-ga-open="zcode:run-live"]').click();
  await waitFor(() => host.querySelector('.ga-detail .ga-nodes'), 'detail nodes');
  assert.equal(calls.filter((url) => url.includes('detail')).length, 1);
  const detail = host.querySelector('[data-ga-detail]');
  assert.match(detail.querySelector('.ga-nodes').textContent, /实施工程师/);
  assert.equal(detail.querySelector('.ga-nodes .ga-status').textContent, '执行中');
  assert.match(detail.querySelector('.ga-events-list').textContent, /第 1 批完成/);
  assert.equal(host.querySelector('[data-ga-open="zcode:run-live"]').getAttribute('aria-pressed'), 'true');
  window.close();
});

test('普通会话给真实跳转，不在页面里重画', async () => {
  const {window} = page();
  const {host} = await mount(window, (url) => {
    if (url === '/api/activity') {
      return response({
        projects: [{project: 'beta', projectPath: 'F:/demo/beta', entries: [
          {source: 'thread', id: 'th-1', title: '普通会话', status: 'running', tokens: null, steps: null, updatedAt: Date.now()},
        ]}],
        counts: {running: 1, threads: 1}, peerGrants: [], readAt: Date.now(),
      });
    }
    if (url.startsWith('/api/activity/detail?')) {
      return response({source: 'thread', id: 'th-1', nodes: [], peerMessages: [], events: [], openPath: '/console#thread=th-1'});
    }
    throw Error('unexpected ' + url);
  });
  await waitFor(() => host.querySelector('[data-ga-open="thread:th-1"]'), 'thread row');
  host.querySelector('[data-ga-open="thread:th-1"]').click();
  await waitFor(() => host.querySelector('.ga-detail .ga-link'), 'thread link');
  const link = host.querySelector('.ga-detail .ga-link');
  assert.equal(link.getAttribute('href'), '/console#thread=th-1');
  assert.equal(host.querySelector('.ga-detail .ga-nodes'), null);
  window.close();
});

test('跨项目授权点开才读消息，按双方身份展示正文', async () => {
  const {window} = page();
  const {host, calls} = await mount(window, (url) => {
    if (url === '/api/activity') return response(active);
    if (url.startsWith('/api/activity/peer-grant?')) {
      return response({messages: [
        {id: 'm1', fromName: '实现', toName: '评审', text: '请核对接口', createdAt: '2026-12-10T09:01:00Z'},
        {id: 'm2', fromName: '评审', toName: '实现', text: '核对完了 <b>确认</b>', createdAt: '2026-12-10T09:02:00Z'},
      ]});
    }
    throw Error('unexpected ' + url);
  });
  await waitFor(() => host.querySelector('[data-ga-grant]'), 'grant row');
  assert.match(host.querySelector('[data-ga-grant]').textContent, /one ⇄ two/);
  assert.equal(calls.filter((url) => url.includes('peer-grant')).length, 0);

  host.querySelector('[data-ga-grant]').click();
  await waitFor(() => host.querySelector('.ga-events-list'), 'grant messages');
  assert.equal(calls.filter((url) => url.includes('peer-grant')).length, 1);
  const text = host.querySelector('[data-ga-events-list], .ga-events-list').textContent;
  assert.match(text, /实现 → 评审/);
  assert.match(text, /评审 → 实现/);
  assert.match(text, /请核对接口/);
  assert.match(text, /核对完了 <b>确认<\/b>/);
  // 正文按文本渲染，不把 <b> 变成真的标签。
  assert.equal(host.querySelector('.ga-events-list b'), null);
  window.close();
});

test('活动读取失败只留一条错误和重试，不显示假条目', async () => {
  const {window} = page();
  let attempts = 0;
  const {host} = await mount(window, () => {
    attempts++;
    return attempts === 1 ? response({error: '活动暂不可读取'}, 503) : response(active);
  });
  await waitFor(() => host.querySelector('[data-ga-reload]'), 'error state');
  assert.match(host.textContent, /活动暂不可读取/);
  assert.equal(host.querySelectorAll('[data-ga-open]').length, 0);

  host.querySelector('[data-ga-reload]').click();
  await waitFor(() => host.querySelector('[data-ga-open="zcode:run-live"]'), 'recovered');
  assert.equal(host.querySelector('[data-ga-reload]'), null);
  window.close();
});
