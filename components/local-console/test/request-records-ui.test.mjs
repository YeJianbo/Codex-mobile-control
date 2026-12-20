// Interaction fixture for dist/request-records.js. It imports the real shipped
// module, mounts it on a jsdom page and stubs fetch, so filter commits, cursor
// bookkeeping, retry and background refresh are observed as actual requests.
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(here, '..', 'dist', 'request-records.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { await tick(); await tick(); await tick(); };

const row = (id, model = 'gpt-6.1-sol') => ({
  id, time: Date.now(), model, source: 'codex', totalTokens: 1234,
  durationMs: 1000, outputTokens: 10,
});
const page = (rows, extra = {}) => ({rows, hasMore: false, nextCursor: null, refreshing: false, coverage: [], ...extra});

// One page for the whole fixture: console-management-client keeps a module-wide
// subscriber set, so re-importing request-records.js per case would leave old
// subscribers mounted against the new document.
const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"><main></main></div></body></html>', {
  url: 'http://127.0.0.1:25818/#requests',
  pretendToBeVisual: true,
});
const {window} = dom;
const document = window.document;
globalThis.window = window;
globalThis.document = document;
Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true});
Object.defineProperty(globalThis, 'localStorage', {value: window.localStorage, configurable: true});
Object.defineProperty(globalThis, 'sessionStorage', {value: window.sessionStorage, configurable: true});
Object.defineProperty(globalThis, 'location', {value: window.location, configurable: true});
globalThis.MutationObserver = window.MutationObserver;
globalThis.HashChangeEvent = window.HashChangeEvent;
globalThis.HTMLDialogElement = window.HTMLDialogElement;

const calls = [];
let respond = async () => ({value: page([])});
globalThis.fetch = async (url, init = {}) => {
  const call = {url: String(url), signal: init.signal};
  calls.push(call);
  const result = await respond(call);
  return {ok: result.status ? result.status < 400 : true, status: result.status || 200, json: async () => result.value};
};

const requests = () => calls.filter((call) => call.url.includes('usage/requests'));
const params = (url) => new URL(url, 'http://127.0.0.1:25818').searchParams;
const lastParams = () => params(requests().at(-1).url);

const node = (selector) => document.querySelector(selector);
const input = () => node('[name=model]');
const form = () => node('.request-records-filters');
const select = (name) => node(`[name=${name}]`);
const list = () => node('[data-request-list]');
const pageLabel = () => node('[data-request-page]').textContent;

async function leave() {
  window.location.hash = '#statistics';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await settle();
  node('#app main').replaceChildren();
}
async function enter() {
  await leave();
  calls.length = 0;
  window.location.hash = '#requests';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await settle();
  assert.ok(node('[data-request-page-root]'), '请求记录页已挂载');
}
function typeModel(value) {
  input().value = value;
  input().dispatchEvent(new window.Event('input', {bubbles: true}));
}
function changeSelect(name, value) {
  select(name).value = value;
  select(name).dispatchEvent(new window.Event('change', {bubbles: true}));
}
function submitQuery() {
  form().dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
}

await import('file://' + source.replace(/\\/g, '/'));
await settle();
assert.ok(node('[data-request-page-root]'), '首次挂载完成');

const failures = [];
async function test(name, body) {
  try {
    await body();
    console.log('PASS ' + name);
  } catch (error) {
    failures.push(name);
    console.log('FAIL ' + name + ': ' + (error?.message || error));
  }
}

// 1. 未提交的模型草稿不能混进上一条件的游标。填了输入框、未点查询时翻页，
//    仍须使用已提交的空模型条件和第一页返回的游标。
await test('draft model does not leak into pagination', async () => {
  respond = async (call) => {
    const q = params(call.url);
    return q.get('cursor') === ''
      ? {value: page([row('p1')], {hasMore: true, nextCursor: 'page-1-filter-token'})}
      : {value: page([row('p2')])};
  };
  await enter();
  assert.equal(requests().length, 1);
  assert.equal(lastParams().get('model'), '');
  assert.equal(lastParams().get('cursor'), '');
  assert.equal(lastParams().get('range'), 'week');

  typeModel('deepseek');
  assert.equal(requests().length, 1, '输入模型不立即请求');
  node('[data-requests-next]').click();
  await settle();
  assert.equal(requests().length, 2);
  assert.equal(lastParams().get('cursor'), 'page-1-filter-token');
  assert.equal(lastParams().get('model'), '', '翻页只用已提交的筛选条件');
  assert.equal(input().value, 'deepseek', '未提交的输入保留在输入框');
  assert.equal(pageLabel(), '第 2 页');
});

// 2. 下拉筛选项沿用即时提交：不带模型草稿，并从第一页开始。
await test('select change commits immediately from page one', async () => {
  respond = async () => ({value: page([row('p1')], {hasMore: true, nextCursor: 'page-1-next'})});
  await enter();
  typeModel('deepseek');
  changeSelect('source', 'router');
  await settle();
  assert.equal(requests().length, 2);
  assert.equal(lastParams().get('source'), 'router');
  assert.equal(lastParams().get('model'), '', '下拉提交不读取未查询的模型');
  assert.equal(lastParams().get('cursor'), '', '新筛选从第一页开始');
  assert.equal(pageLabel(), '第 1 页');
});

// 3. 模型搜索按显式查询提交：查询后回第一页，此后翻页沿用该模型条件。
await test('explicit query commits model and later pages keep it', async () => {
  respond = async (call) => {
    const q = params(call.url);
    return q.get('cursor') === 'q-page-1'
      ? {value: page([row('p2', 'deepseek-v4')])}
      : {value: page([row('p1', 'deepseek-v4')], {hasMore: true, nextCursor: 'q-page-1'})};
  };
  await enter();
  node('[data-requests-next]').click();
  await settle();
  assert.equal(lastParams().get('cursor'), 'q-page-1');

  typeModel('deepseek');
  submitQuery();
  await settle();
  assert.equal(lastParams().get('model'), 'deepseek');
  assert.equal(lastParams().get('cursor'), '', '显式查询重置到第一页');
  assert.equal(pageLabel(), '第 1 页');

  node('[data-requests-next]').click();
  await settle();
  assert.equal(lastParams().get('cursor'), 'q-page-1');
  assert.equal(lastParams().get('model'), 'deepseek', '翻页沿用已提交的模型');
});

// 4. 失败后重试：保留当前筛选与失败页游标，不重置第一页，也不带走模型草稿。
await test('retry keeps the committed filters and the failed page', async () => {
  let failed = false;
  respond = async (call) => {
    const q = params(call.url);
    if (q.get('cursor') === '') return {value: page([row('p1')], {hasMore: true, nextCursor: 'fail-page-2'})};
    if (!failed) { failed = true; throw Error('网关超时'); }
    return {value: page([row('p2')])};
  };
  await enter();
  node('[data-requests-next]').click();
  await settle();
  assert.equal(lastParams().get('cursor'), 'fail-page-2');
  const error = node('[data-request-error]');
  assert.match(error.textContent, /网关超时/);
  const retry = error.querySelector('[data-request-retry]');
  assert.ok(retry, '失败后提供重试');

  typeModel('draft');
  retry.click();
  await settle();
  assert.equal(lastParams().get('cursor'), 'fail-page-2', '重试当前失败页');
  assert.equal(lastParams().get('model'), '', '重试用已提交的模型条件');
  assert.match(list().textContent, /deepseek|gpt-6\.1-sol/);
  assert.equal(pageLabel(), '第 2 页', '重试成功后仍在第二页');
  assert.equal(error.textContent, '');
});

// 5. 后台刷新（refreshing）按已提交快照与当前游标重取，不捎带输入框草稿。
await test('background refresh uses committed snapshot and current cursor', async () => {
  const realTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 5000) { timers.push(fn); return 0; }
    return realTimeout(fn, ms, ...args);
  };
  try {
    respond = async (call) => {
      const q = params(call.url);
      return q.get('cursor') === 'bg-page-2'
        ? {value: page([row('p2')], {refreshing: true})}
        : {value: page([row('p1')], {hasMore: true, nextCursor: 'bg-page-2'})};
    };
    await enter();
    node('[data-requests-next]').click();
    await settle();
    assert.equal(timers.length, 1, '后台追踪已排期');
    typeModel('draft');
    timers.shift()();
    await settle();
    assert.equal(lastParams().get('cursor'), 'bg-page-2');
    assert.equal(lastParams().get('model'), '');
  } finally {
    globalThis.setTimeout = realTimeout;
  }
});

// 6. 快速切换筛选：旧请求即使晚到也不能覆盖新筛选的结果，且新请求会中止旧请求。
await test('slow old page cannot overwrite a newer filter', async () => {
  let resolveOld;
  respond = async (call) => {
    const q = params(call.url);
    if (q.get('source') === 'router') return {value: page([row('router-1', 'router-only')])};
    if (q.get('cursor') === 'race-page-2') return new Promise((resolve) => { resolveOld = resolve; });
    return {value: page([row('p1')], {hasMore: true, nextCursor: 'race-page-2'})};
  };
  await enter();
  node('[data-requests-next]').click();
  await tick();
  const oldSignal = requests().at(-1).signal;
  changeSelect('source', 'router');
  await settle();
  assert.equal(oldSignal.aborted, true, '新筛选中止旧请求');
  assert.match(list().textContent, /router-only/);

  resolveOld({value: page([row('old-1', 'stale-old-page')])});
  await settle();
  assert.match(list().textContent, /router-only/);
  assert.doesNotMatch(list().textContent, /stale-old-page/, '旧页结果不能覆盖新筛选');
  assert.equal(pageLabel(), '第 1 页');
  assert.equal(select('source').value, 'router');
});

// 7. 离开页面：在途请求被中止，晚到结果不写入；重进后从第一页、空筛选重新开始。
await test('route exit aborts and does not accept late results', async () => {
  let resolveOld;
  respond = async (call) => {
    const q = params(call.url);
    if (q.get('cursor') === 'leave-page-2') return new Promise((resolve) => { resolveOld = resolve; });
    return {value: page([row('p1')], {hasMore: true, nextCursor: 'leave-page-2'})};
  };
  await enter();
  node('[data-requests-next]').click();
  await tick();
  const inFlight = requests().at(-1).signal;
  await leave();
  assert.equal(inFlight.aborted, true, '离开页面中止在途请求');

  resolveOld({status: 500, value: {error: '旧页面的失败'}});
  await settle();
  assert.equal(node('[data-request-page-root]'), null);

  respond = async () => ({value: page([row('fresh')])});
  await enter();
  assert.equal(lastParams().get('cursor'), '');
  assert.equal(lastParams().get('model'), '');
  assert.equal(pageLabel(), '第 1 页');
  assert.match(list().textContent, /gpt-6\.1-sol/);
});

window.close();
console.log(JSON.stringify({fixture: 'request-records-ui', cases: 7, failed: failures.length}));
if (failures.length) process.exitCode = 1;
