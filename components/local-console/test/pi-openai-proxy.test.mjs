// 25818 -> gateway forwarding for /api/pi/openai/*.
//
// A stub gateway stands in for the real one (server.json points at it), so
// no real OAuth flow is ever started. The assertions that matter:
//   - only loopback socket peers are forwarded, everything else is a 403
//     that never reaches the gateway;
//   - method, path, body and the Bearer token reach the stub unchanged;
//   - only the contract fields (status / authorizationUrl / models) come
//     back — extra gateway fields are dropped;
//   - a single-line gateway business error is forwarded, a multi-line
//     internal error collapses to a generic line with no body content.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {handlePiOpenAIRequest, isLoopbackRemoteAddress} from '../src/pi-providers.mjs';

const AUTH_URL = 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=fixture';
const UNAUTHORIZED = {provider: 'openai', authorized: false, authType: null, subscription: false, expiresAt: null};
const AUTHORIZED = {provider: 'openai', authorized: true, authType: 'oauth', subscription: true, expiresAt: '2026-12-11T00:00:00.000Z'};
const MODELS = [{slug: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', metadataSource: 'pi-catalog'}];

let stub;
let requests;

async function startStub() {
  requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({method: req.method, pathname: req.url, body, authorization: req.headers.authorization});
      const json = (value, status = 200) => {
        res.writeHead(status, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(value));
      };
      if (req.method === 'GET' && req.url === '/api/pi/openai/status') {
        return json({status: UNAUTHORIZED, internalNote: 'must-not-pass'});
      }
      if (req.method === 'POST' && req.url === '/api/pi/openai/sign-in') {
        return json({authorizationUrl: AUTH_URL, status: UNAUTHORIZED, token: 'must-not-pass'});
      }
      if (req.method === 'POST' && req.url === '/api/pi/openai/sign-in/callback') {
        if (String(body?.url ?? '').includes('state=bad')) {
          return json({error: 'OpenAI 授权未完成：状态不匹配'}, 400);
        }
        if (String(body?.url ?? '').includes('state=crash')) {
          return json({error: 'boom\n    at secret-token-123 (internal)'}, 500);
        }
        return json({status: AUTHORIZED});
      }
      if (req.method === 'POST' && req.url === '/api/pi/openai/sign-in/cancel') return json({status: UNAUTHORIZED});
      if (req.method === 'POST' && req.url === '/api/pi/openai/models/refresh') {
        return json({status: AUTHORIZED, models: MODELS, internalNote: 'must-not-pass'});
      }
      if (req.method === 'POST' && req.url === '/api/pi/openai/sign-out') return json({status: UNAUTHORIZED});
      return json({error: 'unexpected ' + req.url}, 500);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {server, port: server.address().port};
}

test.before(async () => {
  stub = await startStub();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-openai-proxy-'));
  fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify({
    port: stub.port,
    token: 'stub-token',
    https: {enabled: false},
  }));
  process.env.CODEX_MOBILE_CONTROL_HOME = home;
});

test.after(async () => {
  await new Promise((resolve) => stub.server.close(resolve));
});

test('loopback predicate accepts only this machine', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.1%lo0']) {
    assert.equal(isLoopbackRemoteAddress(address), true, address);
  }
  for (const address of ['192.168.1.20', '::ffff:192.168.1.20', '10.0.0.2', '2001:db8::1', '', undefined, null]) {
    assert.equal(isLoopbackRemoteAddress(address), false, String(address));
  }
});

test('a non-loopback peer is refused before the gateway is called', async () => {
  requests.length = 0;
  await assert.rejects(
    handlePiOpenAIRequest({method: 'GET', pathname: '/api/pi/openai/status', remoteAddress: '192.168.1.20'}),
    (error) => {
      assert.equal(error.statusCode, 403);
      assert.match(error.message, /25818/);
      assert.match(error.message, /本机/);
      return true;
    },
  );
  assert.equal(requests.length, 0, 'the stub gateway saw nothing');
});

test('loopback spellings forward status and strip non-contract fields', async () => {
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    requests.length = 0;
    const result = await handlePiOpenAIRequest({method: 'GET', pathname: '/api/pi/openai/status', remoteAddress});
    assert.deepEqual(result, {status: UNAUTHORIZED});
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].pathname, '/api/pi/openai/status');
    assert.equal(requests[0].authorization, 'Bearer stub-token');
  }
});

test('sign-in forwards an empty POST and only authorizationUrl/status return', async () => {
  requests.length = 0;
  const result = await handlePiOpenAIRequest({
    method: 'POST', pathname: '/api/pi/openai/sign-in', remoteAddress: '127.0.0.1', body: {},
  });
  assert.deepEqual(Object.keys(result).sort(), ['authorizationUrl', 'status']);
  assert.equal(result.authorizationUrl, AUTH_URL);
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(requests[0].body, {});
});

test('callback forwards the pasted url; a business error stays readable', async () => {
  requests.length = 0;
  const ok = await handlePiOpenAIRequest({
    method: 'POST', pathname: '/api/pi/openai/sign-in/callback', remoteAddress: '127.0.0.1',
    body: {url: 'http://127.0.0.1:1455/auth/callback?code=x&state=good'},
  });
  assert.deepEqual(ok, {status: AUTHORIZED});
  assert.deepEqual(requests[0].body, {url: 'http://127.0.0.1:1455/auth/callback?code=x&state=good'});

  await assert.rejects(
    handlePiOpenAIRequest({
      method: 'POST', pathname: '/api/pi/openai/sign-in/callback', remoteAddress: '127.0.0.1',
      body: {url: 'http://127.0.0.1:1455/auth/callback?code=x&state=bad'},
    }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /状态不匹配/);
      return true;
    },
  );
});

test('a multi-line gateway error never reaches the browser', async () => {
  await assert.rejects(
    handlePiOpenAIRequest({
      method: 'POST', pathname: '/api/pi/openai/sign-in/callback', remoteAddress: '127.0.0.1',
      body: {url: 'http://127.0.0.1:1455/auth/callback?code=x&state=crash'},
    }),
    (error) => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.message, '网关请求失败（HTTP 500）');
      assert.equal(error.message.includes('secret'), false);
      return true;
    },
  );
});

test('cancel, refresh and sign-out keep the gateway shapes', async () => {
  requests.length = 0;
  const remoteAddress = '::1';
  assert.deepEqual(
    await handlePiOpenAIRequest({method: 'POST', pathname: '/api/pi/openai/sign-in/cancel', remoteAddress, body: {}}),
    {status: UNAUTHORIZED},
  );
  assert.deepEqual(
    await handlePiOpenAIRequest({method: 'POST', pathname: '/api/pi/openai/models/refresh', remoteAddress, body: {}}),
    {status: AUTHORIZED, models: MODELS},
  );
  assert.deepEqual(
    await handlePiOpenAIRequest({method: 'POST', pathname: '/api/pi/openai/sign-out', remoteAddress, body: {}}),
    {status: UNAUTHORIZED},
  );
  assert.deepEqual(requests.map((request) => `${request.method} ${request.pathname}`), [
    'POST /api/pi/openai/sign-in/cancel',
    'POST /api/pi/openai/models/refresh',
    'POST /api/pi/openai/sign-out',
  ]);
});

test('unknown method/path under the prefix is a 404', async () => {
  await assert.rejects(
    handlePiOpenAIRequest({method: 'GET', pathname: '/api/pi/openai/sign-in', remoteAddress: '127.0.0.1'}),
    (error) => error.statusCode === 404,
  );
  await assert.rejects(
    handlePiOpenAIRequest({method: 'POST', pathname: '/api/pi/openai/nope', remoteAddress: '127.0.0.1', body: {}}),
    (error) => error.statusCode === 404,
  );
});
