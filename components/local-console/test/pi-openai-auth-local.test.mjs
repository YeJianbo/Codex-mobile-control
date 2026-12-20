// ChatGPT authorization card on the 25818 Pi panel.
//
// The card ships inside the vendor bundle as piOpenAICard/piOpenAIBind
// (scripts/add-pi-openai-auth.mjs). This fixture extracts those two
// functions from the built dist/app.js, mounts the card in jsdom and
// drives it with a stub api() in the console's own shape
// (api('pi/openai/...', body?) — the bundle helper prepends /api/).
//
// Covered: loopback shows the card, a remote hostname hides it and sends
// no request, sign-in yields only an auth.openai.com link, a foreign
// origin is refused but stays cancellable, API-key state offers the
// explicit switch, authorized state offers model refresh, and a failed
// callback clears the pasted URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = fs.readFileSync(path.join(here, '..', 'dist', 'app.js'), 'utf8');
const start = bundle.indexOf('function piOpenAICard(){');
const end = bundle.indexOf('\nfunction piCard(provider){', start);
assert.ok(start > 0 && end > start, 'piOpenAICard/piOpenAIBind must be in dist/app.js (run node build.mjs)');
const cardCode = bundle.slice(start, end);

const AUTH_URL = 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=fixture';
const UNAUTHORIZED = {provider: 'openai', authorized: false, authType: null, subscription: false, expiresAt: null};
const AUTHORIZED = {provider: 'openai', authorized: true, authType: 'oauth', subscription: true, expiresAt: '2026-12-11T00:00:00.000Z'};
const API_KEY_ONLY = {provider: 'openai', authorized: true, authType: 'api_key', subscription: false, expiresAt: null};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { await tick(); await tick(); await tick(); await tick(); };

function mount(hostname = '127.0.0.1', initialStatus = UNAUTHORIZED) {
  const dom = new JSDOM(
    '<!doctype html><body><section data-pi-providers></section><p data-pi-message></p></body>',
    {url: `http://${hostname}:25818/`, pretendToBeVisual: true},
  );
  const {window} = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'location', {value: window.location, configurable: true});
  const {piOpenAICard, piOpenAIBind} = new Function(`${cardCode};return {piOpenAICard, piOpenAIBind};`)();
  const section = window.document.querySelector('[data-pi-providers]');
  section.innerHTML = piOpenAICard();

  const calls = [];
  const notes = [];
  let status = initialStatus;
  let signInUrl = AUTH_URL;
  let failWith = null;
  let reloads = 0;
  const api = async (route, body) => {
    calls.push({route, method: body === undefined ? 'GET' : 'POST', body});
    if (failWith) throw failWith;
    if (route === 'pi/openai/status') return {status};
    if (route === 'pi/openai/sign-in') return {authorizationUrl: signInUrl, status};
    if (route === 'pi/openai/sign-in/cancel') { status = UNAUTHORIZED; return {status}; }
    if (route === 'pi/openai/sign-in/callback') { status = AUTHORIZED; return {status}; }
    if (route === 'pi/openai/models/refresh') return {status, models: [{slug: 'gpt-6.2-sol'}, {slug: 'gpt-5.4'}]};
    if (route === 'pi/openai/sign-out') { status = UNAUTHORIZED; return {status}; }
    throw Error(`Unexpected route ${route}`);
  };
  const reload = async () => { reloads++; };
  const note = (message) => notes.push(message);
  piOpenAIBind(section, api, reload, note);
  const $ = (selector) => section.querySelector(selector);
  return {
    window, section, calls, notes,
    $,
    get reloads() { return reloads; },
    setStatus: (value) => { status = value; },
    setSignInUrl: (value) => { signInUrl = value; },
    setFailWith: (value) => { failWith = value; },
    completeLoopback: () => { status = AUTHORIZED; },
  };
}

const badge = (h) => h.$('[data-pi-openai-badge]').textContent;
const statusText = (h) => h.$('[data-pi-openai-status-text]').textContent;
const action = (h, name) => h.$(`[data-pi-openai-action="${name}"]`);

test('loopback page shows the card in the unauthorized state', async () => {
  const h = mount('127.0.0.1');
  await settle();
  assert.equal(h.$('[data-pi-openai-auth]').hidden, false);
  assert.equal(badge(h), '未授权');
  assert.equal(action(h, 'sign-in').hidden, false);
  assert.equal(action(h, 'sign-in').textContent, '使用 ChatGPT 登录');
  assert.equal(h.$('[data-pi-openai-link-row]').hidden, true, 'no authorization link before a flow starts');
  assert.deepEqual(h.calls.map((call) => call.route), ['pi/openai/status']);
});

test('a remote hostname hides the card and sends no OpenAI request', async () => {
  const h = mount('console.example.com');
  await settle();
  assert.equal(h.$('[data-pi-openai-auth]').hidden, true);
  assert.equal(h.calls.length, 0);
});

test('sign-in offers only the auth.openai.com link, plus the callback fallback', async () => {
  const h = mount('127.0.0.1');
  await settle();
  action(h, 'sign-in').click();
  await settle();
  assert.equal(h.calls.find((call) => call.route === 'pi/openai/sign-in')?.method, 'POST');
  const anchor = h.$('[data-pi-openai-anchor]');
  assert.equal(new URL(anchor.href).origin, 'https://auth.openai.com');
  assert.equal(anchor.target, '_blank');
  assert.match(anchor.rel, /noopener/);
  assert.match(anchor.rel, /noreferrer/);
  assert.equal(badge(h), '授权中');
  assert.equal(h.$('[data-pi-openai-link-row]').hidden, false);
  assert.equal(action(h, 'check').hidden, false);
  assert.equal(action(h, 'cancel').hidden, false);
  assert.equal(h.$('[data-pi-openai-callback-row]').hidden, true, 'the manual field stays a fallback');
  action(h, 'callback-toggle').click();
  assert.equal(h.$('[data-pi-openai-callback-row]').hidden, false);
});

test('returning after consent settles the attempt on the next check', async () => {
  const h = mount('127.0.0.1');
  await settle();
  action(h, 'sign-in').click();
  await settle();
  h.completeLoopback();
  action(h, 'check').click();
  await settle();
  assert.equal(badge(h), 'ChatGPT 订阅');
  assert.equal(h.$('[data-pi-openai-anchor]').getAttribute('href'), null, 'the one-time link is dropped');
  assert.equal(h.$('[data-pi-openai-link-row]').hidden, true);
  assert.equal(action(h, 'check').hidden, true);
  assert.equal(action(h, 'refresh').hidden, false);
});

test('a foreign authorization origin is refused but the attempt stays cancellable', async () => {
  const h = mount('127.0.0.1');
  await settle();
  h.setSignInUrl('https://auth.openai.com.attacker.example/api/accounts/authorize?state=x');
  action(h, 'sign-in').click();
  await settle();
  const anchor = h.$('[data-pi-openai-anchor]');
  assert.equal(anchor.getAttribute('href'), null);
  assert.equal(anchor.dataset.url, undefined);
  assert.equal(h.$('[data-pi-openai-link-row]').hidden, true);
  assert.match(statusText(h), /不是 OpenAI 官方页面/);
  assert.equal(statusText(h).includes('attacker'), false);
  assert.equal(action(h, 'cancel').hidden, false);
  action(h, 'cancel').click();
  await settle();
  assert.equal(h.calls.some((call) => call.route === 'pi/openai/sign-in/cancel' && call.method === 'POST'), true);
  assert.equal(badge(h), '未授权');
  assert.match(h.notes.at(-1), /已取消/);
});

test('an API key keeps its badge and offers ChatGPT only as the explicit switch', async () => {
  const h = mount('127.0.0.1', API_KEY_ONLY);
  await settle();
  assert.equal(badge(h), 'API Key');
  assert.equal(statusText(h), '当前使用 API Key。');
  assert.equal(action(h, 'sign-in').hidden, true);
  assert.equal(action(h, 'switch').hidden, false);
  assert.equal(action(h, 'switch').textContent, '改用 ChatGPT 登录');
  assert.equal(action(h, 'refresh').hidden, true);
  action(h, 'switch').click();
  await settle();
  assert.equal(h.calls.filter((call) => call.route === 'pi/openai/sign-in').length, 1);
  assert.equal(h.$('[data-pi-openai-link-row]').hidden, false);
});

test('authorized state shows the subscription expiry and refresh reloads providers', async () => {
  const h = mount('127.0.0.1', AUTHORIZED);
  await settle();
  assert.equal(badge(h), 'ChatGPT 订阅');
  assert.equal(statusText(h), '授权到 2026-12-11 到期。');
  assert.equal(action(h, 'sign-out').hidden, false);
  const before = h.reloads;
  action(h, 'refresh').click();
  await settle();
  assert.equal(h.calls.some((call) => call.route === 'pi/openai/models/refresh' && call.method === 'POST'), true);
  assert.equal(h.reloads, before + 1, 'the provider list is re-read after a refresh');
  assert.match(h.notes.at(-1), /已刷新 2 个 OpenAI 模型/);
});

test('a failed callback clears the pasted url and surfaces the reason', async () => {
  const h = mount('127.0.0.1');
  await settle();
  action(h, 'sign-in').click();
  await settle();
  action(h, 'callback-toggle').click();
  const field = h.$('[data-pi-openai-callback-url]');
  field.value = 'http://127.0.0.1:1455/auth/callback?code=secret&state=s';
  h.setFailWith(Error('OpenAI 授权未完成：状态不匹配'));
  action(h, 'callback-submit').click();
  await settle();
  assert.equal(field.value, '', 'a credential-bearing URL is never kept in the field');
  assert.match(h.notes.at(-1), /状态不匹配/);
});
