'use strict';
const assert = require('node:assert/strict');
const {test, after} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const selfsigned = require(path.join(__dirname, '..', 'server', 'node_modules', 'selfsigned'));
const {
  resolveGatewayConfig,
  probeGatewayHealth,
  createSingleFlight,
  createHealthWatch,
} = require('../desktop/health.js');

const temporaryDirectories = [];
function temporaryDirectory(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
after(() => {
  for (const directory of temporaryDirectories) {
    try {
      fs.rmSync(directory, {recursive: true, force: true});
    } catch {}
  }
});

function makeInstall(config, dataDirectory) {
  const root = temporaryDirectory('cmc-desktop-health-');
  const data = dataDirectory || path.join(root, 'data');
  fs.mkdirSync(data, {recursive: true});
  fs.writeFileSync(path.join(root, 'installation.json'), JSON.stringify({dataDirectory: data}));
  fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify(config));
  return {root, data};
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function healthyResponse(_request, response) {
  response.writeHead(200, {'content-type': 'application/json'});
  response.end(JSON.stringify({ok: true, version: '9.9.9', protocolVersion: 1, capabilities: []}));
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitForState(root, state, timeout = 2000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = (await probeGatewayHealth({installRoot: root, timeout: 500})).state;
    if (last === state) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return last;
}

function fakeClock() {
  let nextId = 1;
  const timers = new Map();
  return {
    setInterval(fn, ms) {
      const id = nextId++;
      timers.set(id, {fn, ms});
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    tick() {
      for (const {fn} of [...timers.values()]) fn();
    },
    active() {
      return timers.size;
    },
    intervalMs() {
      return [...timers.values()][0]?.ms;
    },
  };
}

async function selfSignedCertificate(commonName = 'Codex Mobile Control Gateway') {
  return selfsigned.generate([{name: 'commonName', value: commonName}], {
    notAfterDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      {name: 'basicConstraints', cA: true},
      {name: 'keyUsage', keyCertSign: true, digitalSignature: true, keyEncipherment: true},
      {name: 'extKeyUsage', serverAuth: true},
      {
        name: 'subjectAltName',
        altNames: [
          {type: 2, value: 'localhost'},
          {type: 7, ip: '127.0.0.1'},
        ],
      },
    ],
  });
}

test('HTTP fixture: reads installer config and reports the gateway version', async () => {
  let seen = null;
  const server = http.createServer((request, response) => {
    seen = {url: request.url, authorization: request.headers.authorization};
    healthyResponse(request, response);
  });
  const port = await listen(server);
  const {root} = makeInstall({port, token: 'fixture-token', https: {enabled: false}});

  const result = await probeGatewayHealth({installRoot: root, timeout: 1000});

  assert.deepEqual(result, {state: 'healthy', detail: '', version: '9.9.9'});
  assert.equal(seen.url, '/health');
  assert.equal(seen.authorization, 'Bearer fixture-token');
  await close(server);
});

test('gateway failure and recovery: healthy -> stopped -> healthy', async () => {
  const first = http.createServer(healthyResponse);
  const port = await listen(first);
  const {root} = makeInstall({port, https: {enabled: false}});

  assert.equal((await probeGatewayHealth({installRoot: root, timeout: 500})).state, 'healthy');
  await close(first);
  assert.equal(await waitForState(root, 'stopped'), 'stopped');

  const second = http.createServer(healthyResponse);
  await listen(second, port);
  assert.equal(await waitForState(root, 'healthy'), 'healthy');
  await close(second);
});

test('gateway failure shapes: unhealthy, wrong service, timeout, missing config', async () => {
  const unhealthy = http.createServer((_request, response) => {
    response.writeHead(503, {'content-type': 'application/json'});
    response.end(JSON.stringify({ok: false}));
  });
  const unhealthyPort = await listen(unhealthy);
  const unhealthyInstall = makeInstall({port: unhealthyPort, https: {enabled: false}});
  assert.equal((await probeGatewayHealth({installRoot: unhealthyInstall.root, timeout: 500})).state, 'unhealthy');
  await close(unhealthy);

  const wrong = http.createServer((_request, response) => {
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify({ok: true, application: 'local-console'}));
  });
  const wrongPort = await listen(wrong);
  const wrongInstall = makeInstall({port: wrongPort, https: {enabled: false}});
  assert.equal((await probeGatewayHealth({installRoot: wrongInstall.root, timeout: 500})).state, 'wrong-service');
  await close(wrong);

  const sockets = new Set();
  const stalled = http.createServer(() => {});
  stalled.on('connection', (socket) => sockets.add(socket));
  const stalledPort = await listen(stalled);
  const stalledInstall = makeInstall({port: stalledPort, https: {enabled: false}});
  assert.equal((await probeGatewayHealth({installRoot: stalledInstall.root, timeout: 120})).state, 'timeout');
  sockets.forEach((socket) => socket.destroy());
  await close(stalled);

  const missingRoot = temporaryDirectory('cmc-desktop-health-missing-');
  const missing = await probeGatewayHealth({installRoot: missingRoot, timeout: 500});
  assert.equal(missing.state, 'missing');
  assert.equal(missing.detail, '安装信息缺少数据目录');
});

test('HTTPS fixture: trusts only the configured certificate and never disables TLS verification', async () => {
  const certificate = await selfSignedCertificate();
  const other = await selfSignedCertificate('Not The Gateway');
  const root = temporaryDirectory('cmc-desktop-health-tls-');
  const data = path.join(root, 'data');
  fs.mkdirSync(data, {recursive: true});
  fs.writeFileSync(path.join(root, 'installation.json'), JSON.stringify({dataDirectory: data}));
  const certPath = path.join(data, 'gateway-cert.pem');
  const keyPath = path.join(data, 'gateway-key.pem');
  fs.writeFileSync(certPath, certificate.cert);
  fs.writeFileSync(keyPath, certificate.private);
  fs.writeFileSync(
    path.join(data, 'server.json'),
    JSON.stringify({port: 0, https: {enabled: true, certPath, keyPath}}),
  );

  const server = https.createServer({key: certificate.private, cert: certificate.cert}, healthyResponse);
  const port = await listen(server);
  const config = JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8'));
  config.port = port;
  fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify(config));

  const trusted = await probeGatewayHealth({installRoot: root, timeout: 2000});
  assert.deepEqual(trusted, {state: 'healthy', detail: '', version: '9.9.9'});

  fs.writeFileSync(certPath, other.cert);
  const untrusted = await probeGatewayHealth({installRoot: root, timeout: 2000});
  assert.equal(untrusted.state, 'error');
  assert.match(untrusted.detail, /CERT|self.signed|verify/i);
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');

  fs.writeFileSync(certPath, certificate.cert);
  assert.equal((await probeGatewayHealth({installRoot: root, timeout: 2000})).state, 'healthy');
  await close(server);
});

test('resolveGatewayConfig prefers installation.json and uses the dev fallback only when asked', () => {
  const installed = makeInstall({port: 38457, https: {enabled: false}});
  const resolved = resolveGatewayConfig(installed.root, path.join(os.tmpdir(), 'not-used'));
  assert.equal(resolved.dataDirectory, installed.data);
  assert.equal(resolved.port, 38457);

  const checkout = temporaryDirectory('cmc-desktop-health-checkout-');
  const fallback = path.join(checkout, 'fallback');
  fs.mkdirSync(fallback, {recursive: true});
  fs.writeFileSync(
    path.join(fallback, 'server.json'),
    JSON.stringify({port: 38458, https: {enabled: false}}),
  );
  assert.equal(resolveGatewayConfig(checkout, fallback).port, 38458);
  assert.equal(resolveGatewayConfig(checkout, null).error.state, 'missing');
});

test('watch: window predicate and multiple pause reasons gate the probe', async () => {
  const clock = fakeClock();
  let allowed = false;
  let probes = 0;
  const watch = createHealthWatch({
    probe: async () => {
      probes++;
    },
    intervalMs: 20000,
    isAllowed: () => allowed,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  });

  watch.start();
  assert.equal(clock.active(), 0);
  clock.tick();
  await flush();
  assert.equal(probes, 0);

  allowed = true;
  await watch.resume('window');
  assert.equal(clock.active(), 1);
  assert.equal(probes, 1);

  watch.pause('locked');
  watch.pause('suspended');
  assert.equal(clock.active(), 0);
  await watch.resume('locked');
  assert.equal(clock.active(), 0);
  assert.equal(probes, 1);
  await watch.resume('suspended');
  assert.equal(clock.active(), 1);
  assert.equal(probes, 2);

  allowed = false;
  clock.tick();
  await flush();
  assert.equal(clock.active(), 0);
  assert.equal(probes, 2);
  watch.stop();
});

test('single-flight shares one probe and releases the slot afterwards', async () => {
  let calls = 0;
  let release;
  const probe = createSingleFlight(() => {
    calls++;
    return new Promise((resolve) => {
      release = resolve;
    });
  });

  const first = probe();
  const second = probe();
  assert.equal(first, second);
  assert.equal(calls, 1);
  release('first');
  assert.equal(await first, 'first');
  assert.equal(await second, 'first');

  const third = probe();
  assert.notEqual(third, first);
  assert.equal(calls, 2);
  release('second');
  assert.equal(await third, 'second');
});

test('watch: one probe per 20s, no overlap, pause/resume, immediate recovery, cleanup', async () => {
  const clock = fakeClock();
  let probes = 0;
  let release;
  const watch = createHealthWatch({
    probe: () => {
      probes++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    intervalMs: 20000,
    isAllowed: () => true,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  });

  watch.start();
  assert.equal(clock.active(), 1);
  assert.equal(clock.intervalMs(), 20000);
  assert.equal(probes, 0);

  clock.tick();
  await flush();
  assert.equal(probes, 1);
  clock.tick();
  clock.tick();
  await flush();
  assert.equal(probes, 1);
  release('ok');
  await flush();

  clock.tick();
  await flush();
  assert.equal(probes, 2);
  release('ok');
  await flush();

  watch.pause('minimized');
  assert.equal(watch.isPaused(), true);
  assert.equal(clock.active(), 0);
  clock.tick();
  await flush();
  assert.equal(probes, 2);

  const resumed = watch.resume('minimized');
  await flush();
  assert.equal(watch.isPaused(), false);
  assert.equal(clock.active(), 1);
  assert.equal(probes, 3);
  release('ok');
  await resumed;

  watch.stop();
  assert.equal(clock.active(), 0);
  clock.tick();
  await flush();
  assert.equal(probes, 3);
});

test('main wiring: window, lock, suspend and quit events control the watch', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
  assert.match(main, /window\.on\('minimize',\s*\(\)\s*=>\s*healthWatch\.pause\('window'\)\)/);
  assert.match(main, /window\.on\('restore',\s*\(\)\s*=>\s*\{\s*void healthWatch\.resume\('window'\);\s*\}\)/);
  assert.match(main, /window\.on\('hide',\s*\(\)\s*=>\s*healthWatch\.pause\('window'\)\)/);
  assert.match(main, /window\.on\('show',\s*\(\)\s*=>\s*\{\s*void healthWatch\.resume\('window'\);\s*\}\)/);
  assert.match(main, /powerMonitor\.on\('suspend',\s*\(\)\s*=>\s*healthWatch\.pause\('suspended'\)\)/);
  assert.match(main, /powerMonitor\.on\('resume',\s*\(\)\s*=>\s*\{\s*void healthWatch\.resume\('suspended'\);\s*\}\)/);
  assert.match(main, /powerMonitor\.on\('lock-screen',\s*\(\)\s*=>\s*healthWatch\.pause\('locked'\)\)/);
  assert.match(main, /powerMonitor\.on\('unlock-screen',\s*\(\)\s*=>\s*\{\s*void healthWatch\.resume\('locked'\);\s*\}\)/);
  assert.match(main, /window\.on\('closed',\s*\(\)\s*=>\s*\{\s*window = null;\s*stopHealthWatch\(\);\s*\}\)/);
  assert.match(main, /before-quit',\s*\(\)\s*=>\s*\{\s*saveBounds\(\);\s*stopHealthWatch\(\);\s*\}/);
});

test('idle five fake minutes: 15 probes and no child_process use in the health path', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'health.js'), 'utf8');
  assert.doesNotMatch(source, /child_process|spawn\(/);

  const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
  const start = main.indexOf('function gatewayStatus()');
  const end = main.indexOf('/** Public entry');
  assert.ok(start >= 0 && end > start);
  assert.match(main.slice(start, end), /probeGatewayHealth/);
  assert.doesNotMatch(main.slice(start, end), /runNode|spawn\(/);

  const clock = fakeClock();
  let probes = 0;
  const watch = createHealthWatch({
    probe: async () => {
      probes++;
    },
    intervalMs: 20000,
    isAllowed: () => true,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  });
  watch.start();
  for (let index = 0; index < 15; index++) {
    clock.tick();
    await flush();
  }
  assert.equal(probes, 15);
  assert.equal(clock.active(), 1);
  watch.stop();
});
