// Interaction fixture for public/pi-provider-manager.js: the ChatGPT authorize
// row added inside the existing Pi provider section. It mounts the real shipped
// module on a jsdom loopback page and stubs api(), so the state machine is
// observed as actual calls rather than by matching source text.
//
// Scope: unauthorized -> trusted external link -> authorized -> catalog refresh,
// plus remote-host suppression, a foreign authorization origin, cancel, double
// submit, error wording and the post-refresh provider list.
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const managerSource = path.join(here, '..', '..', '..', 'server', 'public', 'pi-provider-manager.js');

const AUTH_URL = 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=fixture';
const PROVIDERS = [
  {id: 'claude', name: 'Claude', baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages', models: [{id: 'opus'}]},
];
const UNAUTHORIZED = {provider: 'openai', authorized: false, authType: null, subscription: false, scopes: [], expiresAt: null, agentHostId: 'urn:uuid:device', declared: false};
const AUTHORIZED = {provider: 'openai', authorized: true, authType: 'oauth', subscription: true, scopes: ['chatgpt.tokens.use.direct'], expiresAt: '2026-12-11T00:00:00.000Z', agentHostId: 'urn:uuid:device', declared: true};
const API_KEY_ONLY = {provider: 'openai', authorized: true, authType: 'api_key', subscription: false, scopes: [], expiresAt: null, agentHostId: 'urn:uuid:device', declared: true};

const html = `<!doctype html><html><body>
  <p id="piProviderStatus"></p>
  <div id="piOpenAIAuth" class="pi-openai-auth" hidden>
    <span id="piOpenAIAuthBadge"></span>
    <p id="piOpenAIAuthStatus"></p>
    <button id="piOpenAISignIn" type="button"></button>
    <button id="piOpenAISwitch" type="button" hidden></button>
    <button id="piOpenAICheck" type="button" hidden></button>
    <button id="piOpenAIRefresh" type="button"></button>
    <button id="piOpenAISignOut" type="button"></button>
    <div id="piOpenAIAuthLink" hidden>
      <a id="piOpenAIAuthAnchor" href="" target="_blank" rel="noopener noreferrer"></a>
      <button id="piOpenAICallbackToggle" type="button"></button>
      <button id="piOpenAICancel" type="button"></button>
    </div>
    <div id="piOpenAIAuthCallback" hidden>
      <input id="piOpenAICallbackUrl" />
      <button id="piOpenAICallbackSubmit" type="button"></button>
    </div>
  </div>
  <button id="piProviderAdd" type="button"></button>
  <div id="piProviderList"></div>
  <form id="piProviderForm" hidden>
    <h3 id="piProviderFormTitle"></h3>
    <input id="piProviderId" /><input id="piProviderName" /><input id="piProviderBaseUrl" />
    <select id="piProviderApi"></select><input id="piProviderApiKey" />
    <div id="piProviderModels"></div>
    <button id="piProviderModelAdd" type="button"></button>
    <button id="piProviderSave" type="submit"></button>
    <button id="piProviderCancel" type="button"></button>
  </form>
</body></html>`;

function mount(hostname = '127.0.0.1') {
  const dom = new JSDOM(html, {url: `http://${hostname}:25818/#settings`, pretendToBeVisual: true});
  const {window} = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'location', {value: window.location, configurable: true});
  return window;
}

async function loadManager() {
  // The module is stateless at import time; a fresh import per case keeps the
  // fixtures independent without sharing closure state.
  const url = `${new URL(`file://${managerSource}`).href}?case=${Math.random()}`;
  const {createPiProviderManager} = await import(url);
  return createPiProviderManager;
}

function harness(window) {
  const calls = [];
  let status = UNAUTHORIZED;
  let signInUrl = AUTH_URL;
  let signInError;
  let providers = structuredClone(PROVIDERS);
  let refreshedModels = [{id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol'}, {id: 'gpt-5.4', name: 'GPT-5.4'}];
  // The credential in place when a sign-in starts. Cancelling restores it, which
  // is what the real route's sign-in/cancel does: the existing key is untouched.
  let beforeAttempt = UNAUTHORIZED;
  const toasts = [];
  const api = async (route, options = {}) => {
    calls.push({route, method: options.method || 'GET', body: options.body});
    if (route === '/api/pi/providers') return {providers: structuredClone(providers)};
    if (route === '/api/pi/openai/status') {
      if (signInError) throw signInError;
      return {status};
    }
    if (route === '/api/pi/openai/sign-in') {
      if (signInError) throw signInError;
      beforeAttempt = status;
      return {authorizationUrl: signInUrl, status};
    }
    if (route === '/api/pi/openai/sign-in/cancel') {
      status = beforeAttempt;
      return {status};
    }
    if (route === '/api/pi/openai/sign-in/callback') {
      if (signInError) throw signInError;
      status = AUTHORIZED;
      return {status};
    }
    if (route === '/api/pi/openai/models/refresh') {
      // The real route declares the models, so the provider list changes.
      providers = [...structuredClone(PROVIDERS), {id: 'openai', name: 'OpenAI（ChatGPT）', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses', models: refreshedModels}];
      return {status, models: refreshedModels};
    }
    if (route === '/api/pi/openai/sign-out') {
      status = UNAUTHORIZED;
      providers = structuredClone(PROVIDERS);
      return {status};
    }
    throw Error(`Unexpected route ${route}`);
  };
  const $ = (id) => window.document.getElementById(id);
  const run = async (fn, control) => {
    // Same contract as the real console run(fn, control): one submission at a
    // time per control, then updateControls() -> the disabled attribute is the
    // only thing that has to be honoured.
    if (control?.disabled) return;
    if (control) control.disabled = true;
    try { return await fn(); }
    catch (error) { toasts.push(['error', String(error.message)]); }
    finally { if (control) control.disabled = false; }
  };
  const toast = (text) => toasts.push(['toast', text]);
  const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
  const manager = window.__manager ??= null;
  return {
    api, $, run, toast, errorMessage, calls, toasts,
    setStatus: (value) => { status = value; },
    setSignInUrl: (value) => { signInUrl = value; },
    setSignInError: (value) => { signInError = value; },
    // Simulates Pi's loopback callback reaching the gateway with no front-end
    // involvement, exactly the normal sign-in path.
    completeLoopback: () => { status = AUTHORIZED; },
    getProviders: () => providers,
    create: (createPiProviderManager) => createPiProviderManager({$, api, run, toast, errorMessage}),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { await tick(); await tick(); await tick(); await tick(); };

async function fresh(hostname) {
  const window = mount(hostname);
  const create = await loadManager();
  const h = harness(window);
  const manager = h.create(create);
  manager.bind();
  return {window, h, manager};
}

const cardVisible = (window) => !window.document.getElementById('piOpenAIAuth').hidden;
const anchorHref = (window) => window.document.getElementById('piOpenAIAuthAnchor').getAttribute('href');
const badge = (window) => window.document.getElementById('piOpenAIAuthBadge').textContent;
const text = (window) => window.document.getElementById('piOpenAIAuthStatus').textContent;

// 1. Unauthorized loopback: the card exists, offers sign-in, and shows no link yet.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  assert.equal(cardVisible(window), true, 'the card renders on a loopback page');
  assert.equal(badge(window), '未授权');
  assert.equal(window.document.getElementById('piOpenAISignIn').hidden, false);
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, true, 'no authorization link before a flow starts');
  assert.equal(h.calls.filter((call) => call.route === '/api/pi/openai/status').length, 1);
  console.log('pi openai card, unauthorized loopback: ok');
}

// 2. A remote page never renders the card and never calls the OpenAI routes.
{
  const {window, h, manager} = await fresh('console.example.com');
  await manager.load();
  assert.equal(cardVisible(window), false, 'the card stays hidden off loopback');
  assert.equal(h.calls.some((call) => call.route.startsWith('/api/pi/openai/')), false, 'a remote page sends no OpenAI request');
  console.log('pi openai card, remote host suppression: ok');
}

// 3. Sign-in yields a static external link to the exact OpenAI origin.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  const anchor = window.document.getElementById('piOpenAIAuthAnchor');
  assert.equal(h.calls.find((call) => call.route === '/api/pi/openai/sign-in')?.method, 'POST');
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, false);
  assert.equal(anchor.href, AUTH_URL, 'the anchor carries the server-issued URL');
  assert.equal(anchor.target, '_blank');
  assert.equal(anchor.rel, 'noopener noreferrer');
  assert.equal(new URL(anchor.href).origin, 'https://auth.openai.com');
  assert.equal(badge(window), '授权中');
  // The manual callback field is a fallback, not the default path.
  assert.equal(window.document.getElementById('piOpenAIAuthCallback').hidden, true);
  assert.equal(window.document.getElementById('piOpenAICallbackToggle').hidden, false, 'the manual fallback is reachable while signing in');
  window.document.getElementById('piOpenAICallbackToggle').click();
  assert.equal(window.document.getElementById('piOpenAIAuthCallback').hidden, false, 'the fallback field opens on request');
  console.log('pi openai sign-in external link: ok');
}

// 3b. The normal path: the loopback callback completes on the server, focus
//     comes back to this page, and the next check settles the card. This is the
//     regression the real console run exposed: a status read that says authorized
//     must clear the pending attempt and its one-time URL.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  assert.equal(badge(window), '授权中');
  h.completeLoopback();
  window.dispatchEvent(new window.Event('focus'));
  await settle();
  assert.equal(badge(window), 'ChatGPT 订阅', 'focus after the callback settles the authorization');
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, true, 'the one-time URL is gone');
  assert.equal(anchorHref(window), null, 'no stale authorization link is left clickable');
  const refresh = window.document.getElementById('piOpenAIRefresh');
  assert.equal(refresh.hidden, false, 'the real refresh action appears');
  assert.equal(refresh.disabled, false);
  assert.equal(window.document.getElementById('piOpenAICheck').hidden, true, 'no check action once the attempt is settled');
  assert.equal(window.document.getElementById('piOpenAISignIn').hidden, true);
  console.log('pi openai loopback focus settles authorization: ok');
}

// 3c. The same settlement happens through the explicit 检查授权 action, and a
//     second click cannot issue a duplicate status read.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  h.completeLoopback();
  const check = window.document.getElementById('piOpenAICheck');
  assert.equal(check.hidden, false);
  const before = h.calls.filter((call) => call.route === '/api/pi/openai/status').length;
  check.click();
  check.click();
  await settle();
  assert.equal(h.calls.filter((call) => call.route === '/api/pi/openai/status').length, before + 1, 'one check issues one status read');
  assert.equal(badge(window), 'ChatGPT 订阅');
  assert.equal(anchorHref(window), null);
  console.log('pi openai explicit check settles once: ok');
}

// 4. A foreign authorization origin is refused, the attempt stays cancellable,
//    and cancelling frees the fixed callback port for a real retry.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  h.setSignInUrl('https://auth.openai.com.attacker.example/api/accounts/authorize?state=x');
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  const anchor = window.document.getElementById('piOpenAIAuthAnchor');
  assert.equal(anchor.getAttribute('href'), null, 'a spoofed suffix host leaves no href');
  assert.equal(anchor.dataset.url, undefined);
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, true);
  assert.match(text(window), /不是 OpenAI 官方页面/);
  assert.equal(text(window).includes('attacker'), false, 'the rejected URL is never echoed');
  // The server attempt is real, so it must be cancellable here instead of
  // retrying into the same busy port.
  assert.equal(window.document.getElementById('piOpenAICancel').hidden, false, 'the refused attempt can be cancelled');
  window.document.getElementById('piOpenAICancel').click();
  await settle();
  assert.equal(h.calls.filter((call) => call.route === '/api/pi/openai/sign-in/cancel').length, 1);
  h.setSignInUrl(AUTH_URL);
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  assert.equal(anchorHref(window), AUTH_URL, 'after cancelling, a fresh sign-in works');
  console.log('pi openai foreign origin rejection and retry: ok');
}

// 4b. A status read that fails keeps its message through the next render, and
//     the pending attempt remains cancellable.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  h.setSignInError(Error('网关暂时不可达'));
  window.document.getElementById('piOpenAICheck').click();
  await settle();
  assert.match(text(window), /网关暂时不可达/);
  // A second render (e.g. any other action) must not replace the failure text
  // with a guessed status.
  window.document.getElementById('piOpenAICallbackToggle').click();
  assert.match(text(window), /网关暂时不可达/, 'the failure text survives re-render');
  assert.equal(window.document.getElementById('piOpenAISignIn').hidden, true, 'no second attempt while one is open');
  window.document.getElementById('piOpenAICancel').click();
  await settle();
  assert.equal(badge(window), '未授权');
  assert.equal(window.document.getElementById('piOpenAISignIn').hidden, false, 'cancel restores the sign-in action');
  console.log('pi openai status failure retained and retryable: ok');
}

// 5. An API-key-only provider is never presented as a subscription, keeps its
//    key, and offers ChatGPT sign-in only as an explicit switch.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  h.setStatus(API_KEY_ONLY);
  await manager.load();
  assert.equal(badge(window), 'API Key');
  assert.equal(text(window), '当前使用 API Key。');
  assert.equal(window.document.getElementById('piOpenAIRefresh').hidden, true, 'the OAuth-only refresh is hidden for a key');
  assert.equal(window.document.getElementById('piOpenAISignIn').hidden, true, 'no automatic replacement of an existing key');
  assert.equal(window.document.getElementById('piOpenAISwitch').hidden, false, 'the explicit switch is offered instead');
  assert.equal(h.calls.some((call) => call.route === '/api/pi/openai/sign-in'), false, 'loading never starts a sign-in');
  window.document.getElementById('piOpenAISwitch').click();
  await settle();
  assert.equal(h.calls.filter((call) => call.route === '/api/pi/openai/sign-in').length, 1, 'the switch runs the existing auth contract on request');
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, false);
  console.log('pi openai api key status and explicit switch: ok');
}

// 6. Cancel ends the attempt and clears the link.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  window.document.getElementById('piOpenAICancel').click();
  await settle();
  assert.equal(h.calls.some((call) => call.route === '/api/pi/openai/sign-in/cancel' && call.method === 'POST'), true);
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, true);
  assert.equal(anchorHref(window), null);
  assert.equal(badge(window), '未授权');
  console.log('pi openai cancel: ok');
}

// 7. Double click starts one flow only (Pi binds a single callback port).
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  const button = window.document.getElementById('piOpenAISignIn');
  button.click();
  button.click();
  await settle();
  assert.equal(h.calls.filter((call) => call.route === '/api/pi/openai/sign-in').length, 1, 'a second click is ignored while in flight');
  console.log('pi openai duplicate submit: ok');
}

// 8. Callback submit clears the field even when the server rejects the URL.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  window.document.getElementById('piOpenAICallbackToggle').click();
  const field = window.document.getElementById('piOpenAICallbackUrl');
  field.value = 'https://127.0.0.1:1455/auth/callback?code=secret&state=s';
  h.setSignInError(Error('OpenAI 授权未完成：状态不匹配'));
  window.document.getElementById('piOpenAICallbackSubmit').click();
  await settle();
  assert.equal(field.value, '', 'a credential-bearing URL is never kept in the field');
  assert.equal(h.toasts.some(([, message]) => /状态不匹配/.test(message)), true, 'the real failure reason surfaces');
  assert.equal(h.calls.some((call) => call.route === '/api/pi/openai/sign-in/callback'), true);
  console.log('pi openai callback failure clears field: ok');
}

// 9. Authorized -> refresh -> the provider list updates in place, with models
//    that came from the server rather than a prefilled slug.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  assert.equal(window.document.getElementById('piProviderList').textContent.includes('Claude'), true);
  h.setStatus(AUTHORIZED);
  await manager.load();
  assert.equal(badge(window), 'ChatGPT 订阅');
  assert.equal(window.document.getElementById('piOpenAIRefresh').hidden, false);
  const before = h.calls.filter((call) => call.route === '/api/pi/providers').length;
  window.document.getElementById('piOpenAIRefresh').click();
  await settle();
  assert.equal(h.calls.some((call) => call.route === '/api/pi/openai/models/refresh' && call.method === 'POST'), true);
  assert.equal(h.calls.filter((call) => call.route === '/api/pi/providers').length, before + 1, 'the provider list is re-read, not the page reloaded');
  const list = window.document.getElementById('piProviderList').textContent;
  assert.match(list, /OpenAI（ChatGPT）/);
  assert.match(list, /gpt-6\.2-sol/);
  assert.equal(h.calls.some((call) => call.route === '/api/pi/openai/models/refresh' && call.body?.models), false, 'models are never sent from the client');
  console.log('pi openai authorized refresh updates provider list: ok');
}

// 10. Sign-out returns to unauthorized and drops the OpenAI provider entry.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  h.setStatus(AUTHORIZED);
  await manager.load();
  window.document.getElementById('piOpenAISignOut').click();
  await settle();
  assert.equal(h.calls.some((call) => call.route === '/api/pi/openai/sign-out' && call.method === 'POST'), true);
  assert.equal(badge(window), '未授权');
  assert.equal(window.document.getElementById('piProviderList').textContent.includes('OpenAI（ChatGPT）'), false);
  console.log('pi openai sign-out: ok');
}

// 11. Existing provider editing still works: the new row does not take over the
//     section's add/edit flow.
{
  const {window, h, manager} = await fresh('127.0.0.1');
  await manager.load();
  window.document.getElementById('piProviderAdd').click();
  assert.equal(window.document.getElementById('piProviderForm').hidden, false, 'the existing add form still opens');
  assert.equal(window.document.getElementById('piProviderId').value, '');
  window.document.getElementById('piProviderCancel').click();
  assert.equal(window.document.getElementById('piProviderForm').hidden, true);
  console.log('pi provider editing preserved: ok');
}

// 3d. The same settlement with the console's own run(fn, control) contract,
//     against the real console.html rather than a reduced fixture.
{
  const realHtml = await import('node:fs/promises').then((fs) =>
    fs.readFile(path.join(here, '..', '..', '..', 'server', 'public', 'console.html'), 'utf8'));
  const dom = new JSDOM(realHtml, {url: 'http://127.0.0.1:25818/#settings', pretendToBeVisual: true});
  const {window} = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'location', {value: window.location, configurable: true});
  const create = await loadManager();
  let status = UNAUTHORIZED;
  const api = async (route) => {
    if (route === '/api/pi/providers') return {providers: []};
    if (route === '/api/pi/openai/status') return {status};
    if (route === '/api/pi/openai/sign-in') return {authorizationUrl: AUTH_URL, status};
    return {status};
  };
  // Same shape as console.js: disable the control, await, re-enable.
  const run = async (fn, control) => {
    if (control?.disabled) return;
    if (control) control.disabled = true;
    try { return await fn(); }
    catch {}
    finally { if (control) control.disabled = false; }
  };
  const manager = create({$: (id) => window.document.getElementById(id), api, run, toast: () => {}, errorMessage: (error) => error.message});
  manager.bind();
  await manager.load();
  window.document.getElementById('piOpenAISignIn').click();
  await settle();
  assert.equal(window.document.getElementById('piOpenAIAuthBadge').textContent, '授权中');
  // The server's loopback callback lands while the page stays open; the user
  // returns to it and the page re-reads status.
  status = AUTHORIZED;
  await manager.load();
  assert.equal(window.document.getElementById('piOpenAIAuthBadge').textContent, 'ChatGPT 订阅');
  assert.equal(window.document.getElementById('piOpenAIAuthLink').hidden, true);
  assert.equal(window.document.getElementById('piOpenAIAuthAnchor').getAttribute('href'), null);
  const refresh = window.document.getElementById('piOpenAIRefresh');
  assert.equal(refresh.hidden, false);
  assert.equal(refresh.disabled, false, 'the refresh action is usable after the callback');
  console.log('pi openai real console run settles authorization: ok');
}

// 3e. API key -> explicit switch -> return without consenting. The loopback
//     callback never happens, so GET status still reports authorized api_key.
//     That must not settle the attempt: the link, check and cancel stay, and
//     the page keeps showing the key. Only a later real OAuth grant settles it.
{
  const realHtml = await import('node:fs/promises').then((fs) =>
    fs.readFile(path.join(here, '..', '..', '..', 'server', 'public', 'console.html'), 'utf8'));
  const dom = new JSDOM(realHtml, {url: 'http://127.0.0.1:25818/#settings', pretendToBeVisual: true});
  const {window} = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'location', {value: window.location, configurable: true});
  const create = await loadManager();
  let status = API_KEY_ONLY;
  let providers = structuredClone(PROVIDERS);
  const calls = [];
  const api = async (route) => {
    calls.push(route);
    if (route === '/api/pi/providers') return {providers: structuredClone(providers)};
    if (route === '/api/pi/openai/status') return {status};
    if (route === '/api/pi/openai/sign-in') return {authorizationUrl: AUTH_URL, status};
    if (route === '/api/pi/openai/sign-in/cancel') { status = API_KEY_ONLY; return {status}; }
    if (route === '/api/pi/openai/models/refresh') {
      providers = [...structuredClone(PROVIDERS), {id: 'openai', name: 'OpenAI（ChatGPT）', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses', models: [{id: 'gpt-6.2-sol'}]}];
      return {status, models: [{id: 'gpt-6.2-sol'}]};
    }
    return {status};
  };
  const run = async (fn, control) => {
    if (control?.disabled) return;
    if (control) control.disabled = true;
    try { return await fn(); }
    catch {}
    finally { if (control) control.disabled = false; }
  };
  const manager = create({$: (id) => window.document.getElementById(id), api, run, toast: () => {}, errorMessage: (error) => error.message});
  manager.bind();
  await manager.load();
  const $ = (id) => window.document.getElementById(id);
  const badge = () => $('piOpenAIAuthBadge').textContent;

  // The key is in place and the card offers the switch, not a plain sign-in.
  assert.equal(badge(), 'API Key');
  assert.equal($('piOpenAISwitch').hidden, false);
  assert.equal($('piOpenAISignIn').hidden, true);

  // The switch goes through run and the real sign-in route.
  $('piOpenAISwitch').click();
  await settle();
  assert.equal(calls.filter((route) => route === '/api/pi/openai/sign-in').length, 1, 'the switch runs the existing auth contract through run');
  assert.equal($('piOpenAIAuthAnchor').href, AUTH_URL);

  // Leaving and returning without consenting: the status is still api_key.
  $('piOpenAIAuthLink').dispatchEvent(new window.Event('focus'));
  window.dispatchEvent(new window.Event('focus'));
  await manager.load();
  assert.equal(badge(), 'API Key', 'an api_key status does not settle the pending OAuth attempt');
  assert.equal($('piOpenAIAuthAnchor').href, AUTH_URL, 'the authorization link is still available');
  assert.equal($('piOpenAISwitch').hidden, true, 'the switch is not offered again while the attempt is open');
  assert.equal($('piOpenAICheck').hidden, false, 'the check action stays');
  assert.equal($('piOpenAICancel').hidden, false, 'the cancel action stays, so the busy callback port can be freed');
  assert.equal($('piOpenAIRefresh').hidden, true, 'no OAuth catalog refresh while the key is still the credential');

  // Double cancel only issues one request, and the key survives it.
  $('piOpenAICancel').click();
  $('piOpenAICancel').click();
  await settle();
  assert.equal(calls.filter((route) => route === '/api/pi/openai/sign-in/cancel').length, 1, 'duplicate cancel is ignored by the disabled control');
  assert.equal(badge(), 'API Key', 'the existing key is never replaced by cancelling');
  assert.equal($('piOpenAIAuthAnchor').getAttribute('href'), null, 'cancel drops the one-time link');

  // A real OAuth grant later settles and the catalog refresh becomes available.
  $('piOpenAISwitch').click();
  await settle();
  status = AUTHORIZED;
  await manager.load();
  assert.equal(badge(), 'ChatGPT 订阅');
  assert.equal($('piOpenAIAuthAnchor').getAttribute('href'), null);
  assert.equal($('piOpenAIRefresh').hidden, false);
  assert.equal($('piOpenAIRefresh').disabled, false);
  $('piOpenAIRefresh').click();
  await settle();
  assert.equal(calls.includes('/api/pi/openai/models/refresh'), true);
  assert.match($('piProviderList').textContent, /gpt-6\.2-sol/, 'the provider list refreshes in place');
  console.log('pi openai api key switch keeps attempt open until real oauth: ok');
}

console.log('pi provider ChatGPT authorization UI: ok');
