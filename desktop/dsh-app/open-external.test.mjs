// desktop/main.js openExternal gateway routing (review item 8): a
// localhost gateway URL must route through openGatewayConsole (Chrome
// profile + SPKI args for the self-signed gateway cert) using the CURRENT
// configured gateway port, defaulting to 38457 only when no config
// resolves. The http/https + localhost whitelist and the /console|/manage
// path routing stay; every other http(s) URL still goes to the system
// browser untouched, and non-http(s) input is dropped.
// main.js needs Electron, so the exact function slice is evaluated in a
// vm sandbox with stubbed gatewayConfigOrThrow / openGatewayConsole /
// shell — the code under test is the shipped text, not a copy.
// Run: node --test desktop/dsh-app/open-external.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mainSource = fs.readFileSync(path.join(here, '..', 'main.js'), 'utf8');

function loadOpenExternal() {
  const start = mainSource.indexOf('const DEFAULT_GATEWAY_PORT');
  const openStart = mainSource.indexOf('function openExternal(raw)');
  assert.ok(start >= 0 && openStart > start, 'main.js 应包含 DEFAULT_GATEWAY_PORT 与 openExternal');
  const end = mainSource.indexOf('\n}\n', openStart);
  assert.ok(end > openStart, '应能截取 openExternal 函数体');
  const snippet = mainSource.slice(start, end + 2);
  const calls = [];
  const state = { configPort: 38457, configThrows: false };
  const sandbox = {
    console,
    URL,
    gatewayConfigOrThrow() {
      if (state.configThrows) throw new Error('网关配置不可用');
      return { config: {}, port: state.configPort };
    },
    openGatewayConsole() { calls.push('gateway'); },
    shell: {
      openExternal(url) { calls.push(`shell:${url}`); return Promise.resolve(); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(snippet, sandbox);
  assert.equal(typeof sandbox.openExternal, 'function', '截取片段应定义 openExternal');
  return { calls, state, openExternal: sandbox.openExternal };
}

test('非默认配置端口的网关 URL 走管理控制台通道，不再落到默认浏览器证书错误', () => {
  const env = loadOpenExternal();
  env.state.configPort = 40001;
  env.openExternal('https://127.0.0.1:40001/');
  env.openExternal('http://localhost:40001/manage');
  env.openExternal('https://[::1]:40001/console');
  assert.deepEqual(env.calls, ['gateway', 'gateway', 'gateway']);
});

test('配置缺失时缺省 38457；配置端口变更后旧默认端口不再误路由到网关', () => {
  const env = loadOpenExternal();
  env.state.configThrows = true;
  env.openExternal('http://127.0.0.1:38457/');
  assert.deepEqual(env.calls, ['gateway'], '无配置时 38457 仍是网关');

  env.calls.length = 0;
  env.state.configThrows = false;
  env.state.configPort = 40001;
  env.openExternal('http://127.0.0.1:38457/some-other-service');
  assert.deepEqual(env.calls, ['shell:http://127.0.0.1:38457/some-other-service'], '旧端口上的其他本地服务不再被劫持');
});

test('无显式端口时按 scheme 默认端口与配置比较（如 https/443 配置）', () => {
  const env = loadOpenExternal();
  env.state.configPort = 443;
  env.openExternal('https://127.0.0.1/');
  assert.deepEqual(env.calls, ['gateway']);
});

test('白名单保留：http/https + 本机主机 + /console|/manage 路径；其余外链走系统浏览器，非 http(s) 直接丢弃', () => {
  const env = loadOpenExternal();
  env.state.configPort = 40001;
  env.openExternal('https://127.0.0.1:9999/console'); // 路径白名单保留（任意本机端口）
  env.openExternal('https://127.0.0.1:9999/other'); // 非网关端口/路径 → 系统浏览器
  env.openExternal('https://example.com:40001/console'); // 非本机主机 → 系统浏览器
  env.openExternal('https://example.com/page');
  env.openExternal('file:///C:/secret.txt');
  env.openExternal('javascript:alert(1)');
  env.openExternal('not a url');
  assert.deepEqual(env.calls, [
    'gateway',
    'shell:https://127.0.0.1:9999/other',
    'shell:https://example.com:40001/console',
    'shell:https://example.com/page',
  ]);
});

test('源码契约：不再硬编码 url.port === \'38457\' 比较，端口来自当前网关配置', () => {
  assert.ok(!mainSource.includes("url.port === '38457'"), 'openExternal 不应再硬编码默认端口比较');
  assert.match(mainSource, /gatewayConfigOrThrow\(\)\.port/, '应读取当前网关配置端口');
  assert.match(mainSource, /const DEFAULT_GATEWAY_PORT = 38457;/, '缺省端口应为 38457');
});
