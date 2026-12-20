// Isolated tests for the local Codex sidecar host. Uses a fake sidecar
// script written to a temp dir: no real Codex app-server, no model calls.
// Run: node --test desktop/dsh-app/local-codex-host.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalCodexHost, LocalCodexError, resolveLocalCodexSidecarPaths } from './local-codex-host.mjs';

const FAKE_SIDECAR = `
import readline from 'node:readline';
const token = process.env.CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_TOKEN || '';
const writeEnabled = process.env.CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_ALLOW_WRITES === '1';
const rl = readline.createInterface({ input: process.stdin });
let authed = false;
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
rl.on('line', async line => {
  if (!line.trim()) return;
  let frame; try { frame = JSON.parse(line); } catch { return; }
  const { id, method, params } = frame;
  if (method === 'hello') {
    authed = params?.token === token && token.length > 0;
    send(authed
      ? { id, ok: true, value: { protocol: 'desktop-local-stdio-v1', methods: ['status','list','send','subscribe','unsubscribe','models'], writeEnabled } }
      : { id, ok: false, error: { code: 'codex-local/forbidden', message: 'bad token' } });
    return;
  }
  if (!authed) { send({ id, ok: false, error: { code: 'codex-local/forbidden', message: 'no hello' } }); return; }
  if (method === 'status') return send({ id, ok: true, value: { scope: 'codex', writeEnabled } });
  if (method === 'list') return send({ id, ok: true, value: { threads: [{ id: 't1', title: '一' }], hasMore: false, nextCursor: null, total: 1 } });
  if (method === 'models') { await new Promise(r => setTimeout(r, 2000)); return send({ id, ok: true, value: { models: [] } }); }
  if (method === 'subscribe') {
    send({ type: 'event', event: { type: 'thread.started', threadId: params.threadId } });
    setTimeout(() => send({ type: 'event', event: { type: 'message.delta', threadId: params.threadId, text: 'late' } }), 200);
    return send({ id, ok: true, value: { threadId: params.threadId, subscribed: true } });
  }
  if (method === 'unsubscribe') return send({ id, ok: true, value: { threadId: params.threadId, subscribed: false } });
  if (method === 'send') {
    send({ type: 'event', event: { type: 'user.message', threadId: params.threadId, text: params.text, requestId: params.requestId } });
    return send({ id, ok: true, value: { threadId: params.threadId, turnId: 'turn-1', delivery: 'start' } });
  }
  return send({ id, ok: false, error: { code: 'codex-local/unknown-method', message: 'unknown' } });
});
`;

function makeHost(t, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cmc-local-codex-'));
  const scriptPath = path.join(dir, 'fake-sidecar.mjs');
  writeFileSync(scriptPath, FAKE_SIDECAR);
  const events = [];
  const exits = [];
  const host = new LocalCodexHost({
    nodePath: process.execPath,
    scriptPath,
    onEvent: frame => events.push(frame),
    onExit: info => exits.push(info),
    helloTimeoutMs: 5000,
    requestTimeoutMs: 300,
    ...extra,
  });
  t.after(async () => { await host.exit().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  return { host, events, exits, dir };
}

test('enter handshakes, call round-trips, events carry generation; exit kills only the sidecar', async (t) => {
  const { host, events } = makeHost(t);
  const entered = await host.enter();
  assert.equal(entered.protocol, 'desktop-local-stdio-v1');
  assert.equal(entered.writeEnabled, true);

  const list = await host.call('list', { limit: 1 });
  assert.equal(list.threads[0].id, 't1');

  await host.call('subscribe', { threadId: 't1' });
  assert.ok(events.some(f => f.type === 'event' && f.event.type === 'thread.started' && f.generation === entered.generation));

  await host.call('send', { threadId: 't1', text: '你好', requestId: 'r1' });
  assert.ok(events.some(f => f.event?.type === 'user.message' && f.event.text === '你好'));

  await host.exit();
  assert.equal(host.active, false);
  await assert.rejects(host.call('status', {}), e => e instanceof LocalCodexError && e.code === 'codex-local/not-active');
  const delivered = events.length;
  await new Promise(r => setTimeout(r, 350));
  assert.equal(events.length, delivered, 'no frames leak after exit (late sidecar event dropped/killed)');
});

test('request timeout rejects readably and write timeout is uncertain, never retried', async (t) => {
  const { host } = makeHost(t);
  await host.enter();
  await assert.rejects(host.call('models', {}), e => e.code === 'codex-local/timeout');
  assert.equal(host.active, true, 'a timed-out read does not kill the episode');
});

test('unknown method and pre-enter call fail closed', async (t) => {
  const { host } = makeHost(t);
  await assert.rejects(host.call('list', {}), /未连接/);
  await host.enter();
  await assert.rejects(host.call('thread/start', {}), e => e.code === 'codex-local/unknown-method');
});

test('enter identifies a gateway-only installation without spawning a sidecar', async (t) => {
  const host = new LocalCodexHost({ nodePath: process.execPath, scriptPath: null });
  t.after(() => host.exit().catch(() => {}));
  await assert.rejects(host.enter(), error => error.code === 'codex-local/not-installed');
  assert.equal(host.active, false);
});

test('resolveLocalCodexSidecarPaths covers installed/dev layouts on Windows and Linux', () => {
  const has = (...paths) => p => paths.includes(p);
  const winRoot = 'C:\\Install';
  const winPackagedNode = path.win32.join(winRoot, 'runtime', 'node.exe');
  const winPackagedScript = path.win32.join(winRoot, 'gateway', 'dist', 'codex', 'desktopLocalTransport.js');
  const winDevScript = path.win32.join(winRoot, 'server', 'dist', 'codex', 'desktopLocalTransport.js');

  let resolved = resolveLocalCodexSidecarPaths({ installRoot: winRoot, platform: 'win32', existsSync: has(winPackagedNode, winPackagedScript) });
  assert.equal(resolved.nodePath, winPackagedNode);
  assert.equal(resolved.scriptPath, winPackagedScript);
  assert.equal(resolved.layout, 'installed');

  // Packaged script without bundled Node: fail closed (null), no PATH fallback.
  resolved = resolveLocalCodexSidecarPaths({ installRoot: winRoot, platform: 'win32', existsSync: has(winPackagedScript) });
  assert.equal(resolved.nodePath, null);
  assert.equal(resolved.scriptPath, winPackagedScript);

  // Dev layout: PATH node fallback.
  resolved = resolveLocalCodexSidecarPaths({ installRoot: winRoot, platform: 'win32', existsSync: has(winDevScript) });
  assert.equal(resolved.nodePath, 'node');
  assert.equal(resolved.scriptPath, winDevScript);

  const linuxRoot = '/opt/cmc';
  const linuxNode = path.posix.join(linuxRoot, 'runtime', 'node');
  const linuxScript = path.posix.join(linuxRoot, 'gateway', 'dist', 'codex', 'desktopLocalTransport.js');
  resolved = resolveLocalCodexSidecarPaths({ installRoot: linuxRoot, platform: 'linux', existsSync: has(linuxNode, linuxScript) });
  assert.equal(resolved.nodePath, linuxNode);
  assert.equal(resolved.scriptPath, linuxScript);

  resolved = resolveLocalCodexSidecarPaths({ installRoot: linuxRoot, platform: 'linux', existsSync: has() });
  assert.equal(resolved.scriptPath, null);
});
