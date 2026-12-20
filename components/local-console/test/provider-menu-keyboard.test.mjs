// Fixture for the provider panel: per-card "more" menu keyboard behaviour plus
// the state-read ordering contract. It mounts the built dist/provider-panel.js
// (copied from ui/ by build.mjs) in jsdom and drives the same DOM the console
// renders: Tab order into the two actions, Escape dismissal with focus
// restoration, outside-click dismissal, single-open behaviour, and out-of-order
// state responses.
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';

// Import the built module by its own relative location. A hard-coded
// release-root path silently imports a different copy, so a staging tree would
// verify code that is not the one under test.
const moduleUrl = new URL('../dist/provider-panel.js', import.meta.url);

const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
  url: 'http://127.0.0.1:25818/',
  pretendToBeVisual: true,
});
const {window} = dom;
const {document} = window;
window.document.head.innerHTML = '<meta name="local-token" content="fixture">';
document.querySelector('#app').innerHTML = '<div id="host"></div>';

// jsdom does not implement dialog.showModal(); a minimal stub keeps the
// panel's real open path while letting this fixture assert the dialog state.
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; };
// openEditor observes its form with MutationObserver, which jsdom also lacks
// by default; the editor assertions below only need the node to exist.
globalThis.MutationObserver ??= class { observe() {} disconnect() {} };

const providers = [
  {id: 'p1', name: '供应商甲', baseUrl: 'https://a.example.com/v1', enabled: true, hasKey: true, models: ['gpt-x'], keys: [{id: 'k1', label: '默认'}], endpoints: [], keyCount: 1, modelSettings: {}},
  {id: 'p2', name: '供应商乙', baseUrl: 'https://b.example.com/v1', enabled: true, hasKey: true, models: ['claude-x'], keys: [{id: 'k2', label: '默认'}], endpoints: [], keyCount: 1, modelSettings: {}},
];

const calls = [];
// Every `state` read parks until the test answers it, so two reloads can be
// kept in flight and completed in either order.
const stateReplies = [];
globalThis.window = window;
globalThis.document = document;
Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true});
Object.defineProperty(globalThis, 'localStorage', {value: window.localStorage, configurable: true});
globalThis.FormData = window.FormData;

globalThis.fetch = (url, init = {}) => {
  calls.push({url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined});
  if (!String(url).includes('state')) return Promise.resolve({ok: true, status: 200, json: async () => ({})});
  return new Promise((resolve) => stateReplies.push(resolve));
};
window.fetch = globalThis.fetch;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const answer = (index, rows, {error} = {}) => {
  const response = error
    ? {ok: false, status: 500, json: async () => ({error: {message: error}})}
    : {ok: true, status: 200, json: async () => ({providers: rows})};
  stateReplies[index](response);
};

const module = await import(moduleUrl.href);
const panel = module.mountProviderPanel(document.querySelector('#host'));
answer(0, providers);
await flush();

const host = document.querySelector('#host');
const cards = [...host.querySelectorAll('[data-pv-id]')];
assert.equal(cards.length, 2, '两个供应商应各渲染一张卡');

const triggerOf = (card) => card.querySelector('[data-pv-menu]');
const menuOf = (card) => card.querySelector('.pv-menu');
const expanded = (trigger) => trigger.getAttribute('aria-expanded');
const press = (target, key) => target.dispatchEvent(new window.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));

// 1. 初始：两个菜单都收起，aria-expanded=false。
for (const card of cards) {
  assert.equal(menuOf(card).hidden, true);
  assert.equal(expanded(triggerOf(card)), 'false');
}

// 2. 打开第一张卡：菜单可见，aria-expanded=true，两个动作可 Tab 到。
const first = cards[0];
const firstTrigger = triggerOf(first);
firstTrigger.click();
assert.equal(menuOf(first).hidden, false);
assert.equal(expanded(firstTrigger), 'true');
const actions = [...menuOf(first).querySelectorAll('button')];
assert.deepEqual(actions.map((node) => node.textContent.trim()), ['编辑供应商', '删除供应商']);
for (const action of actions) {
  action.focus();
  assert.equal(document.activeElement, action, '动作按钮应可获得焦点');
}
assert.equal(actions[0].disabled, false);
assert.equal(actions[1].disabled, false);

// 3. Escape：菜单收起、aria-expanded 同步、焦点回到触发器。
actions[0].focus();
press(actions[0], 'Escape');
assert.equal(menuOf(first).hidden, true, 'Escape 应收起菜单');
assert.equal(expanded(firstTrigger), 'false', 'Escape 后 aria-expanded 应为 false');
assert.equal(document.activeElement, firstTrigger, 'Escape 后焦点应回到触发器');

// 4. 菜单没开时 Escape 不被吞：事件不被 preventDefault，焦点不动。
const outside = document.createElement('button');
document.body.append(outside);
outside.focus();
const idle = new window.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});
outside.dispatchEvent(idle);
assert.equal(idle.defaultPrevented, false, '没有打开的菜单时不应拦截 Escape');
assert.equal(document.activeElement, outside);

// 5. 打开第二张卡会收起第一张，任意时刻只有一个菜单。
firstTrigger.click();
assert.equal(menuOf(first).hidden, false);
const secondTrigger = triggerOf(cards[1]);
secondTrigger.click();
assert.equal(menuOf(cards[1]).hidden, false);
assert.equal(expanded(secondTrigger), 'true');
assert.equal(menuOf(first).hidden, true, '打开另一张卡时前一个菜单应收起');
assert.equal(expanded(firstTrigger), 'false');

// 6. 点击菜单外部仍收起。
document.body.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
assert.equal(menuOf(cards[1]).hidden, true);
assert.equal(expanded(secondTrigger), 'false');

// 7. Escape 只影响当前打开的菜单，不影响本轮未打开的其他卡。
firstTrigger.click();
press(menuOf(first).querySelector('[data-pv-edit]'), 'Escape');
assert.equal(menuOf(first).hidden, true);
assert.equal(menuOf(cards[1]).hidden, true);

// 8. 菜单内的编辑按钮仍能打开现有编辑弹窗（不提交、不变更配置）。
firstTrigger.click();
menuOf(first).querySelector('[data-pv-edit]').click();
const dialog = document.querySelector('dialog.pv-dialog');
assert.ok(dialog?.open, '编辑动作应打开现有弹窗');
assert.match(dialog.textContent, /编辑供应商/);
assert.equal(calls.filter((call) => call.method === 'POST').length, 0, '打开弹窗不应写配置');
dialog.close();

assert.equal(panel.providers.length, 2);

// ---- 状态读取乱序 ----
// The panel is mounted already; each reload parks on a fresh `state` response
// so two reads are in flight and can be answered out of order.

const listNode = host.querySelector('[data-pv-list]');
const cardIds = () => [...host.querySelectorAll('[data-pv-id]')].map((node) => node.dataset.pvId);
const busy = () => listNode.getAttribute('aria-busy');
const errorText = () => {
  const node = host.querySelector('[data-pv-error]');
  return node.hidden ? '' : node.textContent;
};
const refreshed = [{...providers[0], name: '供应商甲·新'}];
const stale = [{...providers[1], name: '供应商乙·旧'}];

// 9. 新请求先成功后，更早发起的成功结果不得覆盖页面。
let older = panel.reload();
let newer = panel.reload();
assert.equal(busy(), 'true', '新读取在飞时面板应处于读取中');
answer(2, refreshed);
await flush();
assert.deepEqual(cardIds(), ['p1']);
assert.match(host.textContent, /供应商甲·新/);
answer(1, stale);
await flush();
await older;
await newer;
assert.deepEqual(cardIds(), ['p1'], '晚到的旧成功不得覆盖最新结果');
assert.match(host.textContent, /供应商甲·新/);
assert.equal(errorText(), '', '晚到的旧成功不得改变错误区');

// 10. 新请求成功后，更早发起的失败结果不得把错误显示到页面。
older = panel.reload();
newer = panel.reload();
answer(4, refreshed);
await flush();
answer(3, null, {error: '旧读取失败'});
await flush();
await older;
await newer;
assert.equal(errorText(), '', '晚到的旧失败不得显示错误');
assert.deepEqual(cardIds(), ['p1']);
assert.match(host.textContent, /供应商甲·新/);

// 11. 旧请求先完成时不得清掉最新读取的 loading，也不得重绘列表。
const drawnCard = host.querySelector('[data-pv-id="p1"]');
older = panel.reload();
newer = panel.reload();
assert.equal(host.querySelector('[data-pv-id="p1"]'), drawnCard, '发起读取保留现有卡片与焦点');
assert.equal(busy(), 'true');
answer(5, stale);
await flush();
assert.equal(busy(), 'true', '旧请求完成不得结束最新读取的 loading');
assert.equal(host.querySelector('[data-pv-id="p1"]'), drawnCard, '旧请求完成不得重绘列表');
assert.equal(errorText(), '', '旧请求完成不得改变错误区');
answer(6, refreshed);
await flush();
await older;
await newer;
assert.equal(busy(), 'false');
assert.match(host.textContent, /供应商甲·新/);

// 12. 最新读取失败保留最后一次成功数据并显示真实错误，之后可刷新恢复。
const failing = panel.reload();
answer(7, null, {error: '状态读取失败'});
await failing;
assert.equal(errorText(), '状态读取失败', '最新失败应显示真实错误');
assert.deepEqual(cardIds(), ['p1'], '失败时应保留画面上最后一次成功的数据');
assert.match(host.textContent, /供应商甲·新/);
assert.equal(busy(), 'false');
const recovered = panel.reload();
answer(8, providers);
await recovered;
assert.equal(errorText(), '', '后续成功应清掉错误');
assert.equal(cardIds().length, 2);
assert.equal(busy(), 'false');

console.log(JSON.stringify({fixture: 'provider-panel-menu', cases: 12, passed: 12}));
