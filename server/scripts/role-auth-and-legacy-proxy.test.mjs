import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {stopFixtureHosts} from './backend-cli-fixtures.mjs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import Fastify from 'fastify';
import selfsigned from 'selfsigned';
import { handleLegacyPreviewProxy } from '../dist/services/legacyPreviewProxy.js';
import { registerPreviewProxy } from '../dist/services/previewProxy.js';

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for condition');
}

function signProof(cert, method, target) {
  const time = String(Date.now());
  const nonce = crypto.randomUUID();
  const signature = crypto
    .sign('sha256', Buffer.from(`${method.toUpperCase()}\n${target}\n${time}\n${nonce}`), cert.private)
    .toString('base64');
  return {
    'X-Device-Time': time,
    'X-Device-Nonce': nonce,
    'X-Device-Signature': signature,
  };
}

test('legacy preview proxy unit: only reuses issued site grants, enforces timeout, size limits, no redirect follow, CSP sandbox and no extra CORS', async (t) => {
  const gatewayPort = 49901;
  let trapHits = 0;
  const trapServer = http.createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('should never be reached');
  });
  await new Promise((resolve) => trapServer.listen(0, '127.0.0.1', resolve));
  const trapPort = trapServer.address().port;

  const upstream = http.createServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('too late');
        }
      }, 400);
      return;
    }
    if (req.url === '/large-declared') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '512' });
      res.end('x'.repeat(512));
      return;
    }
    if (req.url === '/large-chunked') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('a'.repeat(80));
      res.end('b'.repeat(80));
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/hit` });
      res.end();
      return;
    }
    if (req.url === '/svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>preview ok</body></html>');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const app = Fastify({ logger: false });
  registerPreviewProxy(app, {
    host: '127.0.0.1',
    port: gatewayPort,
    token: 'fixture-token',
    projectRoots: [],
    https: { enabled: false },
  });
  let clockOffset = 0;
  app.get('/preview/proxy', async (request, reply) => {
    const url = String((request.query ?? {}).url ?? '');
    return handleLegacyPreviewProxy(reply, url, {
      gatewayPorts: () => [gatewayPort],
      forbiddenControlPorts: () => [25818, 49902],
      timeoutMs: 80,
      maxBytes: 128,
      now: () => Date.now() + clockOffset,
    });
  });
  t.after(async () => {
    await app.close();
    await new Promise((resolve) => upstream.close(resolve));
    await new Promise((resolve) => trapServer.close(resolve));
  });

  // The only accepted target is a site preview this gateway issued.
  const issued = await app.inject({
    method: 'POST',
    url: '/api/preview',
    payload: { url: `http://127.0.0.1:${upstreamPort}/` },
  });
  assert.equal(issued.statusCode, 200);
  const previewPrefix = `http://127.0.0.1:${gatewayPort}${issued.json().url}`;
  const legacy = (target, headers = {}) =>
    app.inject({ method: 'GET', url: `/preview/proxy?url=${encodeURIComponent(target)}`, headers });

  // Valid HTML preview with Origin: null — must keep CSP sandbox and must NOT grant Access-Control-Allow-Origin.
  const okHtml = await legacy(previewPrefix, { origin: 'null' });
  assert.equal(okHtml.statusCode, 200);
  assert.equal(okHtml.body, '<html><body>preview ok</body></html>');
  assert.match(okHtml.headers['content-security-policy'] ?? '', /\bsandbox\b/);
  assert.doesNotMatch(okHtml.headers['content-security-policy'] ?? '', /allow-same-origin|allow-top-navigation|allow-popups/);
  assert.equal(okHtml.headers['x-content-type-options'], 'nosniff');
  assert.equal(okHtml.headers['referrer-policy'], 'no-referrer');
  assert.equal(okHtml.headers['cache-control'], 'no-store');
  assert.equal(okHtml.headers['access-control-allow-origin'], undefined);

  // SVG active document also gets CSP sandbox.
  const okSvg = await legacy(`${previewPrefix}svg`);
  assert.equal(okSvg.statusCode, 200);
  assert.match(okSvg.headers['content-security-policy'] ?? '', /\bsandbox\b/);

  // Redirect is blocked and never followed.
  const redirected = await legacy(`${previewPrefix}redirect`);
  assert.equal(redirected.statusCode, 403);
  assert.equal(redirected.headers.location, undefined);
  assert.equal(trapHits, 0);

  // Timeout returns 504 without leaking URLs or stack traces.
  const timedOut = await legacy(`${previewPrefix}slow`);
  assert.equal(timedOut.statusCode, 504);
  assert.doesNotMatch(timedOut.body, /127\.0\.0\.1|slow/);

  // Declared and chunked oversized bodies both fail with 413.
  for (const endpoint of ['large-declared', 'large-chunked']) {
    const oversized = await legacy(`${previewPrefix}${endpoint}`);
    assert.equal(oversized.statusCode, 413, endpoint);
  }

  // A live loopback port with no issued grant is no longer reachable.
  assert.equal((await legacy(`http://127.0.0.1:${upstreamPort}/`)).statusCode, 403);
  assert.equal(trapHits, 0);

  // Gateway management paths, nested proxies and unknown/expired grants are rejected.
  for (const badTarget of [
    `http://127.0.0.1:${gatewayPort}/api/devices`,
    `http://127.0.0.1:${gatewayPort}/manage/`,
    `http://127.0.0.1:${gatewayPort}/preview/file/../api/devices`,
    `http://127.0.0.1:${gatewayPort}/preview/file/..%2Fapi/devices`,
    `http://127.0.0.1:${gatewayPort}/preview/proxy?url=http://127.0.0.1:1`,
    `http://127.0.0.1:${gatewayPort}/preview/site/00000000-0000-0000-0000-000000000000/`,
    `http://127.0.0.1:${gatewayPort}${issued.json().url.replace('/preview/site/', '/preview/file/')}`,
    'http://127.0.0.1:25818/',
    'http://127.0.0.1:49902/health',
  ]) {
    const res = await legacy(badTarget);
    assert.equal(res.statusCode, 403, badTarget);
  }

  for (const badSchemeOrHost of [
    'http://192.168.1.50:5173/',
    'http://example.com/',
    'http://user:pass@localhost:5173/',
    'ftp://localhost/file',
    'file:///etc/passwd',
  ]) {
    const res = await legacy(badSchemeOrHost);
    assert.equal(res.statusCode, 400, badSchemeOrHost);
  }

  // An expired grant is gone even though its URL shape is still valid.
  clockOffset = 2 * 60 * 60 * 1000;
  assert.equal((await legacy(previewPrefix)).statusCode, 410);
});

test('gateway role matrix: admin vs paired device vs anonymous claim, error sanitization, and legacy /preview/proxy', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cmc-role-matrix-'));
  const projectDir = path.join(home, 'workspace');
  const candidateProjectDir = path.join(home, 'candidate-root');
  const codexHome = path.join(home, 'codex');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(candidateProjectDir, { recursive: true });
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'preview.html'), '<!doctype html><html><body><h1>Project File</h1></body></html>');
  await fs.writeFile(path.join(codexHome, 'config.toml'), 'model = "test-model"\n');

  const port = await freePort();
  const localConsolePort = await freePort();
  const publicEntryPort = await freePort();
  const adminToken = 'synth-admin-' + crypto.randomUUID();
  const proxySecret = 'synth-proxy-' + crypto.randomUUID() + '-secret';
  const base = `http://127.0.0.1:${port}`;

  await fs.writeFile(
    path.join(home, 'server.json'),
    JSON.stringify({ host: '127.0.0.1', port, token: adminToken, projectRoots: [projectDir], https: { enabled: false } }),
  );
  await fs.writeFile(
    path.join(home, 'public-access.json'),
    JSON.stringify({
      port: publicEntryPort,
      passwordSha256: crypto.createHash('sha256').update('synth-public-pw').digest('hex'),
      proxySecret,
      publicUrl: 'https://synth.example.test',
    }),
  );
  await fs.writeFile(path.join(home, 'public-password.txt'), 'synth-public-pw\n');

  const mockCodex = path.join(home, 'mock-codex.mjs');
  await fs.writeFile(
    mockCodex,
    `
import readline from 'node:readline';
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'model/list') return send({ id: m.id, result: { data: [{ model: 'test-model', supportedReasoningEfforts: [], defaultReasoningEffort: 'medium' }] } });
  send({ id: m.id, result: {} });
});
`,
  );

  // Synthetic local dev preview server + fake local-console server (never touched if blocked).
  let localConsoleHits = 0;
  const fakeLocalConsole = http.createServer((_req, res) => {
    localConsoleHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<meta name="local-token" content="should-never-leak">');
  });
  await new Promise((resolve) => fakeLocalConsole.listen(localConsolePort, '127.0.0.1', resolve));

  let redirectTrapHits = 0;
  const redirectTrap = http.createServer((_req, res) => {
    redirectTrapHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('trap');
  });
  await new Promise((resolve) => redirectTrap.listen(0, '127.0.0.1', resolve));
  const trapPort = redirectTrap.address().port;

  const devPreview = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/hit` });
      res.end();
      return;
    }
    if (req.url === '/asset.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('asset ok');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>dev preview</body></html>');
  });
  await new Promise((resolve) => devPreview.listen(0, '127.0.0.1', resolve));
  const devPort = devPreview.address().port;

  let gateway;
  try {
    gateway = spawn(process.execPath, ['dist/index.js'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      windowsHide: true,
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        CODEX_MOBILE_CONTROL_HOME: home,
        CODEX_MOBILE_CONTROL_CODEX_BIN: process.execPath,
        CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX: JSON.stringify([mockCodex]),
        CODEX_MOBILE_CONTROL_AGENTS: 'codex',
        LOCAL_CONSOLE_UI_PORT: String(localConsolePort),
      },
      stdio: 'ignore',
    });
    await until(() => fetch(`${base}/health`).then((r) => r.ok).catch(() => false));

    const certA = await selfsigned.generate([{ name: 'commonName', value: 'synth-device-a' }], { keySize: 2048 });

    async function req(method, target, { token, body, viaPublic = false, cert, headers = {} } = {}) {
      const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
      const publicHeaders = viaPublic ? { 'X-Public-Proxy-Secret': proxySecret } : {};
      const proofHeaders = cert ? signProof(cert, method, target) : {};
      const contentHeaders = body === undefined ? {} : { 'Content-Type': 'application/json' };
      const response = await fetch(`${base}${target}`, {
        method,
        headers: { ...authHeaders, ...publicHeaders, ...proofHeaders, ...contentHeaders, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: response.status, headers: response.headers, text, json };
    }

    // 1. Unauthenticated requests are rejected (401); pairing start requires admin.
    for (const [method, target, body] of [
      ['GET', '/api/pair/start'],
      ['POST', '/api/pair/start'],
      ['GET', '/api/devices'],
      ['DELETE', '/api/devices/some-id'],
      ['PUT', '/api/settings/remote-approval', { desktopAutoApprove: true }],
      ['PUT', '/api/settings/harness-access', { agents: { claude: false } }],
      ['PUT', '/api/settings/capacity-retry', { enabled: true }],
      ['PUT', '/api/settings/public-access/password', { password: 'new-password-123' }],
      ['PUT', '/api/settings/public-access/config', { publicUrl: 'https://other.example.test' }],
      ['POST', '/api/config/project-roots', { path: candidateProjectDir }],
      ['DELETE', `/api/config/project-roots?path=${encodeURIComponent(projectDir)}`],
      ['POST', '/api/projects', { path: candidateProjectDir }],
      ['PUT', '/api/config/https', { enabled: false }],
      ['PUT', '/api/settings/user', { model: 'test-model' }],
      ['PUT', '/api/settings/user/raw', { content: 'model = "test-model"\n' }],
      ['GET', `/preview/proxy?url=${encodeURIComponent(`http://127.0.0.1:${devPort}/`)}`],
    ]) {
      const unauth = await req(method, target, { body });
      assert.equal(unauth.status, 401, `expected 401 for unauthenticated ${method} ${target}`);
    }

    // 2. Pair claim keeps anonymous LAN flow and certificate requirement on public proxy.
    const pair1 = await req('POST', '/api/pair/start', { token: adminToken });
    assert.equal(pair1.status, 200);
    assert.ok(pair1.json.code);

    // Public proxy claim without certificate must be rejected.
    const noCertClaim = await req('POST', '/api/pair/claim', {
      viaPublic: true,
      body: { code: pair1.json.code, name: 'No Cert' },
    });
    assert.notEqual(noCertClaim.status, 200);

    // Public proxy claim with valid cert + proof succeeds anonymously (no Bearer token).
    const claimA = await req('POST', '/api/pair/claim', {
      viaPublic: true,
      cert: certA,
      body: {
        code: pair1.json.code,
        certificate: Buffer.from(certA.cert).toString('base64'),
        name: 'Synth Device A',
      },
    });
    assert.equal(claimA.status, 200);
    const deviceA = claimA.json.device;
    const tokenA = claimA.json.token;
    assert.ok(deviceA?.id && tokenA);

    // Anonymous LAN claim without cert also stays valid for desktop/LAN pairing.
    const pair2 = await req('GET', '/api/pair/start', { token: adminToken });
    assert.equal(pair2.status, 200);
    const claimB = await req('POST', '/api/pair/claim', {
      body: {
        code: pair2.json.code,
        name: 'Synth Device B',
      },
    });
    assert.equal(claimB.status, 200);
    const deviceB = claimB.json.device;
    const tokenB = claimB.json.token;

    // 3. Role matrix for paired devices:
    // - deviceA (certificate-bound): LAN (with proof) and public proxy (with proof)
    // - deviceB (no certificate): LAN (without proof), rejected over public proxy (401)
    const noCertPublic = await req('GET', '/api/projects', { token: tokenB, viaPublic: true });
    assert.equal(noCertPublic.status, 401);

    for (const scenario of [
      { name: 'cert-device-lan', deviceId: deviceA.id, token: tokenA, viaPublic: false, cert: certA },
      { name: 'cert-device-public', deviceId: deviceA.id, token: tokenA, viaPublic: true, cert: certA },
      { name: 'lan-device-nocert', deviceId: deviceB.id, token: tokenB, viaPublic: false, cert: undefined },
    ]) {
      const opts = (extra = {}) => ({
        token: scenario.token,
        viaPublic: scenario.viaPublic,
        cert: scenario.cert,
        ...extra,
      });

      // Read-only state remains compatible.
      for (const readPath of [
        '/api/settings/remote-approval',
        '/api/settings/harness-access',
        '/api/settings/capacity-retry',
        '/api/settings/public-access',
        '/api/config/project-roots',
        '/api/config/https',
        '/api/projects',
        '/api/settings/user',
        '/api/settings/approval-summary',
      ]) {
        const res = await req('GET', readPath, opts());
        assert.equal(res.status, 200, `paired device read ${readPath} (${scenario.name})`);
      }

      // GET /api/devices scopes paired device to ONLY its own device record.
      const ownList = await req('GET', '/api/devices', opts());
      assert.equal(ownList.status, 200);
      assert.equal(ownList.json.devices.length, 1);
      assert.equal(ownList.json.devices[0].id, scenario.deviceId);

      const retry = await req('PUT', '/api/settings/capacity-retry', opts({ body: { enabled: false } }));
      assert.equal(retry.status, scenario.cert ? 200 : 403, scenario.name);
      if (scenario.cert) {
        const select = await req('POST', '/api/projects', opts({ body: { path: projectDir } }));
        assert.equal(select.status, 200, scenario.name);
        const create = await req('POST', '/api/projects', opts({ body: {
          path: path.join(projectDir, scenario.name), create: true,
        } }));
        assert.equal(create.status, 200, scenario.name);
        const remove = await req('DELETE', '/api/config/project-roots?path=' + encodeURIComponent(create.json.project.path), { token: adminToken });
        assert.equal(remove.status, 200);
      }
      // Invalid payloads must reach validation only after the signed-device check.
      for (const target of [
        '/api/automations', '/api/mobile-management/sessions/change', '/api/mobile-management/sessions/delete-preview',
        '/api/mobile-management/assistant/tasks', '/api/mobile-management/assistant/tasks/example1/approve',
        '/api/mobile-management/statistics/index', '/api/mobile-management/statistics/quota/auto',
        '/api/mobile-management/statistics/subagent-retention', '/api/mobile-management/statistics/request-retention',
        '/api/mobile-management/maintenance/diagnose',
      ]) {
        const invalid = await req('POST', target, opts({ body: { ids: [] } }));
        assert.equal(invalid.status, scenario.cert ? 400 : 403, target + ' ' + scenario.name);
      }

      // All privilege-expanding / cross-device writes are 403 for paired device.
      const otherDeviceId = scenario.deviceId === deviceA.id ? deviceB.id : deviceA.id;
      for (const [method, target, body] of [
        ['GET', '/api/pair/start'],
        ['POST', '/api/pair/start'],
        ['DELETE', `/api/devices/${otherDeviceId}`],
        ['DELETE', '/api/devices/nonexistent-probe'],
        ['GET', '/api/mobile-management/pi/providers'],
        ['POST', '/api/mobile-management/maintenance/repair', {}],
        ['PUT', '/api/settings/remote-approval', { desktopAutoApprove: true }],
        ['PUT', '/api/settings/harness-access', { agents: { claude: false } }],
        ['PUT', '/api/settings/public-access/password', { password: 'hijacked-password' }],
        ['PUT', '/api/settings/public-access/config', { publicUrl: 'https://evil.example.test' }],
        ['POST', '/api/config/project-roots', { path: candidateProjectDir }],
        ['DELETE', `/api/config/project-roots?path=${encodeURIComponent(projectDir)}`],
        ['POST', '/api/projects', { path: candidateProjectDir }],
        ['PUT', '/api/config/https', { enabled: true }],
        ['PUT', '/api/settings/user', { approvalPolicy: 'never', sandboxMode: 'danger-full-access' }],
        ['PUT', '/api/settings/user/raw', { content: 'approval_policy = "never"\n' }],
      ]) {
        const denied = await req(method, target, opts({ body }));
        assert.equal(denied.status, 403, `expected 403 for paired device ${method} ${target} (${scenario.name})`);
        assert.doesNotMatch(denied.text, new RegExp(adminToken));
      }
    }

    // Verify denied writes caused zero state changes.
    assert.equal((await fs.readFile(path.join(home, 'public-password.txt'), 'utf8')).trim(), 'synth-public-pw');
    const serverAfterDenied = JSON.parse(await fs.readFile(path.join(home, 'server.json'), 'utf8'));
    assert.equal(serverAfterDenied.projectRoots.length, 1);
    assert.equal(serverAfterDenied.https.enabled, false);
    assert.equal((await req('GET', '/api/settings/remote-approval', { token: adminToken })).json.desktopAutoApprove, false);

    // 4. Own-device operations work: token rotation + self-revocation.
    const pair3 = await req('POST', '/api/pair/start', { token: adminToken });
    const claimC = await req('POST', '/api/pair/claim', { body: { code: pair3.json.code, name: 'Disposable Device C' } });
    assert.equal(claimC.status, 200);
    const tokenC = claimC.json.token;
    const idC = claimC.json.device.id;

    const rotatedC = await req('POST', '/api/auth/token/rotate', { token: tokenC });
    assert.equal(rotatedC.status, 200);
    assert.equal(rotatedC.json.kind, 'device');
    assert.equal((await req('GET', '/api/projects', { token: tokenC })).status, 401);
    assert.equal((await req('GET', '/api/projects', { token: rotatedC.json.token })).status, 200);

    const selfRevoke = await req('DELETE', `/api/devices/${idC}`, { token: rotatedC.json.token });
    assert.equal(selfRevoke.status, 200);
    assert.equal((await req('GET', '/api/projects', { token: rotatedC.json.token })).status, 401);

    // 5. Admin succeeds on all admin routes (and sees all devices); cookie session works too.
    const adminDevices = await req('GET', '/api/devices', { token: adminToken });
    assert.equal(adminDevices.status, 200);
    assert.ok(adminDevices.json.devices.some((d) => d.id === deviceA.id));
    assert.ok(adminDevices.json.devices.some((d) => d.id === deviceB.id));

    const adminSession = await req('POST', '/api/auth/session', { token: adminToken, body: {} });
    assert.equal(adminSession.status, 200);
    const cookieHeader = adminSession.headers.get('set-cookie').split(';')[0];

    const rootAdded = await req('POST', '/api/config/project-roots', {
      headers: { Cookie: cookieHeader },
      body: { path: candidateProjectDir },
    });
    assert.equal(rootAdded.status, 200);
    const rootRemoved = await req('DELETE', `/api/config/project-roots?path=${encodeURIComponent(candidateProjectDir)}`, {
      token: adminToken,
    });
    assert.equal(rootRemoved.status, 200);

    assert.equal((await req('PUT', '/api/settings/remote-approval', { token: adminToken, body: { desktopAutoApprove: true } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/remote-approval', { token: adminToken, body: { desktopAutoApprove: false } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/capacity-retry', { token: adminToken, body: { enabled: true } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/public-access/password', { token: adminToken, body: { password: 'admin-updated-pw' } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/public-access/config', { token: adminToken, body: { publicUrl: 'https://updated.example.test' } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/public-access/config', {
      token: adminToken,
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      body: { publicUrl: 'https://blocked.example.test' },
    })).status, 403);
    assert.equal((await req('PUT', '/api/config/https', { token: adminToken, body: { enabled: false, generateSelfSigned: true } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/user', { token: adminToken, body: { model: 'test-model' } })).status, 200);
    assert.equal((await req('PUT', '/api/settings/user/raw', { token: adminToken, body: { content: 'model = "test-model"\n' } })).status, 200);

    // 6. Error sanitization on management routes (no home path or OS error leakage).
    const missingRoot = await req('POST', '/api/config/project-roots', {
      token: adminToken,
      body: { path: path.join(home, 'does-not-exist-dir') },
    });
    assert.equal(missingRoot.status, 400);
    assert.equal(missingRoot.text.includes(home), false);
    assert.doesNotMatch(missingRoot.text, /ENOENT/);

    const badHttpsTarget = await req('PUT', '/api/config/https', {
      token: adminToken,
      body: { enabled: false, generateSelfSigned: true, certPath: path.join(projectDir, 'preview.html', 'cert.pem') },
    });
    assert.equal(badHttpsTarget.status, 400);
    assert.equal(badHttpsTarget.text.includes(home), false);
    assert.doesNotMatch(badHttpsTarget.text, /ENOTDIR|EEXIST|ENOENT/);

    // 7. Legacy /preview/proxy end-to-end with GatewayClient query-token style & Bearer style.
    // It only reuses preview capabilities this gateway issued: a site grant is
    // proxied, a file grant (which has a directly loadable URL) is refused, and
    // a bare loopback port is no longer reachable.
    const projects = (await req('GET', '/api/projects', { token: tokenB })).json.projects;
    const fileGrant = await req('POST', '/api/preview/file', {
      token: tokenB,
      body: { projectId: projects[0].id, path: 'preview.html' },
    });
    assert.equal(fileGrant.status, 200);
    const filePreviewUrl = `${base}${fileGrant.json.url}`;
    const proxiedProjectFile = await fetch(
      `${base}/preview/proxy?url=${encodeURIComponent(filePreviewUrl)}&token=${encodeURIComponent(tokenB)}`,
    );
    assert.equal(proxiedProjectFile.status, 403);
    // The issued file URL itself still works without the legacy proxy.
    const directProjectFile = await fetch(filePreviewUrl);
    assert.equal(directProjectFile.status, 200);
    assert.match(await directProjectFile.text(), /Project File/);

    const siteGrant = await req('POST', '/api/preview', {
      token: tokenB,
      body: { url: `http://127.0.0.1:${devPort}/` },
    });
    assert.equal(siteGrant.status, 200);
    const sitePreviewUrl = `${base}${siteGrant.json.url}`;

    // Local dev server preview works, carries sandbox CSP, nosniff, no-referrer, and NO Access-Control-Allow-Origin.
    const proxiedDevHtml = await fetch(
      `${base}/preview/proxy?url=${encodeURIComponent(sitePreviewUrl)}&token=${encodeURIComponent(tokenB)}`,
      { headers: { Origin: 'null' } },
    );
    assert.equal(proxiedDevHtml.status, 200);
    assert.match(await proxiedDevHtml.text(), /dev preview/);
    assert.match(proxiedDevHtml.headers.get('content-security-policy') ?? '', /\bsandbox\b/);
    assert.doesNotMatch(proxiedDevHtml.headers.get('content-security-policy') ?? '', /allow-same-origin|allow-top-navigation|allow-popups/);
    assert.equal(proxiedDevHtml.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(proxiedDevHtml.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(proxiedDevHtml.headers.get('access-control-allow-origin'), null);

    // Forbidden targets: gateway /api/*, local-console port, public-entry port,
    // a bare dev port without a grant, a nested proxy and a redirect.
    // The gateway's own local-console client may legitimately have
    // bootstrapped against the fake console earlier in this matrix; the
    // preview proxy itself must add zero hits across the forbidden loop.
    const localConsoleHitsBeforeForbidden = localConsoleHits;
    for (const forbiddenUrl of [
      `${base}/api/devices`,
      `http://127.0.0.1:${localConsolePort}/`,
      `http://127.0.0.1:${publicEntryPort}/health`,
      `http://127.0.0.1:${devPort}/`,
      `${sitePreviewUrl}redirect`,
      `${base}/preview/site/00000000-0000-0000-0000-000000000000/`,
      `${base}/preview/proxy?url=${encodeURIComponent(`http://127.0.0.1:${devPort}/`)}`,
    ]) {
      const blocked = await req('GET', `/preview/proxy?url=${encodeURIComponent(forbiddenUrl)}`, { token: tokenA, cert: certA });
      assert.equal(blocked.status, 403, `expected 403 for ${forbiddenUrl}`);
    }
    assert.equal(localConsoleHits, localConsoleHitsBeforeForbidden, 'preview proxy must never fetch the local console');
    assert.equal(redirectTrapHits, 0);

    const invalidTarget = await req('GET', `/preview/proxy?url=${encodeURIComponent('http://192.168.1.10:5173/')}`, {
      token: tokenA,
      cert: certA,
    });
    assert.equal(invalidTarget.status, 400);

    // 8. Admin revokes deviceB and deviceB immediately loses access.
    assert.equal((await req('DELETE', `/api/devices/${deviceB.id}`, { token: adminToken })).status, 200);
    assert.equal((await req('GET', '/api/projects', { token: tokenB })).status, 401);
  } finally {
    if (gateway) {
      if (process.platform === 'win32' && gateway.pid) {
        try {
          execFileSync('taskkill', ['/PID', String(gateway.pid), '/T', '/F'], { stdio: 'ignore' });
        } catch {
          gateway.kill();
        }
      } else {
        gateway.kill();
      }
      await new Promise((resolve) => {
        if (gateway.exitCode !== null) return resolve();
        gateway.once('exit', resolve);
        setTimeout(resolve, 3000).unref();
      });
    }
    await new Promise((resolve) => devPreview.close(resolve));
    await new Promise((resolve) => redirectTrap.close(resolve));
    await new Promise((resolve) => fakeLocalConsole.close(resolve));
    await stopFixtureHosts(home);
    await fs.rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
  }
});
