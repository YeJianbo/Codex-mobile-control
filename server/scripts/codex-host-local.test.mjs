import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Stage acceptance for the local Codex host (scope `codex`): one fake
// app-server executor serves both the gateway client path
// (RemoteCodexAppServerClient + SessionManager) and the desktop client
// path (raw AgentHostClient). No model traffic: the fake app-server is a
// local script speaking the stdio JSON-RPC surface the gateway uses.

const FAKE = `
import fs from 'node:fs';
import readline from 'node:readline';
const logFile = process.env.FAKE_APP_SERVER_LOG;
const pidFile = process.env.FAKE_APP_SERVER_PID;
fs.appendFileSync(pidFile, String(process.pid) + '\\n');
fs.appendFileSync(logFile, 'spawn\\n');
const threads = new Map(); const active = new Map();
let threadSeq = 0, turnSeq = 0;
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
const notify = (method, params) => send({ method, params });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m.method) { fs.appendFileSync(logFile, 'resp id=' + m.id + '\\n'); return; }
  fs.appendFileSync(logFile, 'req ' + m.method + '\\n');
  const id = m.id, method = m.method, params = m.params || {};
  const reply = (result) => { if (id !== undefined) send({ id, result }); };
  const fail = (code, message) => { if (id !== undefined) send({ id, error: { code, message } }); };
  if (method === 'initialize') { reply({ userAgent: 'fake-app-server' }); return; }
  if (method === 'initialized') return;
  if (method === 'thread/start') {
    const tid = 'fake-thread-' + (++threadSeq);
    const thread = { id: tid, cwd: params.cwd || null, status: { type: 'idle' } };
    threads.set(tid, thread); reply({ thread }); notify('thread/started', { thread }); return;
  }
  if (method === 'thread/resume' || method === 'thread/read') {
    const t = threads.get(params.threadId);
    if (!t) { fail(-32601, 'thread not found: ' + params.threadId); return; }
    const thread = { ...t, status: { type: active.has(t.id) ? 'active' : 'idle' } };
    if (method === 'thread/read' && params.includeTurns) thread.turns = [...active.entries()].filter(([k]) => k === t.id).map(([, v]) => ({ id: v, status: 'inProgress' }));
    reply({ thread }); return;
  }
  if (method === 'thread/turns/list') { reply({ data: [], nextCursor: null }); return; }
  if (method === 'thread/loaded/list') { reply({ data: [...active.keys()], nextCursor: null }); return; }
  if (method === 'model/list') { reply({ data: [{ model: 'gpt-6-sol', hidden: false, displayName: 'GPT-6 Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null }); return; }
  if (method === 'turn/start') {
    const tid = params.threadId; const turnId = 'fake-turn-' + (++turnSeq);
    const text = (params.input || []).map(i => i.text || '').join(' ');
    active.set(tid, turnId); reply({ turn: { id: turnId, status: 'inProgress' } });
    notify('turn/started', { threadId: tid, turn: { id: turnId, status: 'inProgress' } });
    notify('item/agentMessage/delta', { threadId: tid, turnId, itemId: 'item-' + turnId, delta: '你好，' });
    if (!text.includes('slow')) setTimeout(() => {
      if (active.get(tid) !== turnId) return;
      active.delete(tid);
      notify('item/agentMessage/delta', { threadId: tid, turnId, itemId: 'item-' + turnId, delta: '世界' });
      notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } });
    }, 70);
    return;
  }
  if (method === 'turn/interrupt') {
    const tid = params.threadId, turnId = params.turnId || active.get(tid);
    if (turnId && active.get(tid) === turnId) { active.delete(tid); notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'interrupted' } }); }
    reply({}); return;
  }
  reply({});
});
process.stdin.on('close', () => process.exit(0));
`;

const waitFor = async (predicate, label, timeoutMs = 30000) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail(`timed out waiting for ${label}`);
};

test('codex local host: desktop and gateway share one executor and one session', { timeout: 180000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cmc-codex-host-'));
  const saved = {};
  for (const key of ['CODEX_MOBILE_CONTROL_HOME', 'CODEX_HOME', 'CODEX_MOBILE_CONTROL_CODEX_BIN', 'CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX', 'FAKE_APP_SERVER_LOG', 'FAKE_APP_SERVER_PID']) {
    saved[key] = process.env[key];
  }
  let desktop, gatewayProxy, gatewayProxy2;
  const gateways = [];
  const hostPidFile = path.join(home, 'agent-host-codex.json');
  try {
    await fs.mkdir(path.join(home, 'codex-home'), { recursive: true });
    const fakePath = path.join(home, 'fake-app-server.mjs');
    await fs.writeFile(fakePath, FAKE);
    const logFile = path.join(home, 'fake-app-server.log');
    const pidFile = path.join(home, 'fake-app-server.pid');
    await fs.writeFile(logFile, '');
    await fs.writeFile(pidFile, '');
    process.env.CODEX_MOBILE_CONTROL_HOME = home;
    process.env.CODEX_HOME = path.join(home, 'codex-home');
    process.env.CODEX_MOBILE_CONTROL_CODEX_BIN = process.execPath;
    process.env.CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX = JSON.stringify([fakePath]);
    process.env.FAKE_APP_SERVER_LOG = logFile;
    process.env.FAKE_APP_SERVER_PID = pidFile;
    delete process.env.CODEX_MOBILE_CONTROL_CODEX_HOST;

    const { AgentHostClient } = await import('../dist/services/agentHostProtocol.js');
    const { RemoteCodexAppServerClient } = await import('../dist/codex/remoteAppServerClient.js');
    const { SessionManager } = await import('../dist/services/sessionManager.js');
    const { StateStore } = await import('../dist/services/stateStore.js');
    const { EventHub } = await import('../dist/services/eventHub.js');

    const fakeLog = () => readFileSync(logFile, 'utf8');
    const count = needle => fakeLog().split('\n').filter(line => line === needle).length;

    // Desktop client path: raw AgentHostClient on scope `codex` starts the
    // one local host.
    const rawEvents = [];
    desktop = new AgentHostClient(event => rawEvents.push(event), () => {}, () => {}, undefined, 'codex');
    await desktop.connect();
    assert.ok(existsSync(hostPidFile), 'codex host info file written under isolated home');

    // Gateway client path: remote proxy + the ordinary SessionManager.
    const makeGateway = async () => {
      const proxy = new RemoteCodexAppServerClient();
      const store = new StateStore();
      await store.load();
      const hub = new EventHub(store);
      const events = [];
      hub.subscribe(event => events.push(event));
      const sessions = new SessionManager(proxy, hub, store);
      gateways.push({ sessions, store });
      return { proxy, store, hub, events, sessions };
    };
    const gw1 = await makeGateway();
    gatewayProxy = gw1.proxy;

    await gw1.sessions.handleClientCommand({ type: 'thread.start', requestId: 'stage-thread-1', projectPath: home });
    const thread1 = gw1.store.threads.find(thread => thread.id.startsWith('fake-thread-'));
    assert.ok(thread1, 'gateway thread.start created the fake thread');
    const threadId = thread1.id;
    assert.equal(count('spawn'), 1, 'exactly one fake app-server process');
    assert.equal(count('req initialize'), 1, 'exactly one app-server initialize');
    assert.equal(count('req thread/start'), 1);

    await gw1.sessions.handleClientCommand({ type: 'turn.start', requestId: 'stage-turn-1', threadId, text: '第一轮' });
    await waitFor(() => gw1.events.some(e => e.type === 'turn.completed' && e.threadId === threadId && e.status === 'completed'), 'first turn completion on gateway projection');
    const turn1Id = gw1.events.find(e => e.type === 'turn.completed' && e.threadId === threadId).turnId;
    assert.ok(turn1Id, 'first turn carries its native turn id');
    const deltas = gw1.events.filter(e => e.type === 'message.delta' && e.threadId === threadId).map(e => e.text).join('');
    assert.ok(deltas.includes('你好') && deltas.includes('世界'), `gateway projection streams deltas: ${deltas}`);
    // The desktop client saw the same native notification/turn identity.
    assert.ok(rawEvents.some(e => e.kind === 'notification' && e.message?.method === 'turn/completed' && e.message?.params?.turn?.id === turn1Id), 'desktop client received same turn/completed identity');
    assert.equal(count('req turn/start'), 1);

    // Second (slow) turn via gateway, then the gateway link drops.
    await gw1.sessions.handleClientCommand({ type: 'turn.start', requestId: 'stage-turn-2', threadId, text: 'slow second' });
    await waitFor(() => rawEvents.some(e => e.kind === 'notification' && e.message?.method === 'turn/started' && e.message?.params?.threadId === threadId && e.message?.params?.turn?.id !== turn1Id), 'second turn started on desktop');
    const turn2 = rawEvents.filter(e => e.kind === 'notification' && e.message?.method === 'turn/started' && e.message?.params?.threadId === threadId).at(-1);
    const turn2Id = turn2.message.params.turn.id;
    gatewayProxy.close();
    gatewayProxy = undefined;

    // Desktop keeps reading history and stops the turn while gateway is down.
    const read = await desktop.request('request', ['thread/read', { threadId, includeTurns: false }]);
    assert.equal(read.thread.id, threadId, 'desktop reads the same thread while gateway is down');
    assert.equal(read.thread.status.type, 'active', 'turn still running under the one executor');
    await desktop.request('request', ['turn/interrupt', { threadId, turnId: turn2Id }]);
    await waitFor(() => rawEvents.some(e => e.kind === 'notification' && e.message?.method === 'turn/completed' && e.message?.params?.turn?.id === turn2Id && e.message?.params?.turn?.status === 'interrupted'), 'desktop observes interrupted completion');
    assert.equal(count('spawn'), 1, 'executor survived gateway disconnect');
    assert.equal(count('req turn/interrupt'), 1);

    // Gateway returns with a fresh proxy+SessionManager (new client id):
    // retained events replay and project the missed terminal by identity.
    const gw2 = await makeGateway();
    gatewayProxy2 = gw2.proxy;
    await gatewayProxy2.start();
    await waitFor(() => gw2.events.some(e => e.type === 'turn.completed' && e.threadId === threadId && e.turnId === turn2Id), 'reconnected gateway replays missed turn.completed by thread/turn identity');
    const reread = await gatewayProxy2.request('thread/read', { threadId, includeTurns: false });
    assert.equal(reread.thread.id, threadId, 'reconnected gateway reads same thread');

    // Gateway continues the same session; desktop sees the new turn too.
    await gw2.sessions.handleClientCommand({ type: 'turn.start', requestId: 'stage-turn-3', threadId, text: '第三轮' });
    await waitFor(() => gw2.events.some(e => e.type === 'turn.completed' && e.threadId === threadId && e.status === 'completed' && e.turnId !== turn2Id), 'post-reconnect turn completes on gateway');
    const turn3 = gw2.events.filter(e => e.type === 'turn.completed' && e.threadId === threadId).at(-1);
    assert.ok(rawEvents.some(e => e.kind === 'notification' && e.message?.method === 'turn/completed' && e.message?.params?.turn?.id === turn3.turnId), 'desktop shares post-reconnect turn identity');

    // Gateway stop() must only drop its own link, never the shared executor.
    await gatewayProxy2.stop();
    const afterStop = await desktop.request('request', ['thread/read', { threadId, includeTurns: false }]);
    assert.equal(afterStop.thread.id, threadId, 'executor still serves desktop after gateway stop()');

    assert.equal(count('spawn'), 1, 'single executor for the whole scenario');
    assert.equal(count('req initialize'), 1, 'single initialize for the whole scenario');
    assert.equal(count('req thread/start'), 1);
    assert.equal(count('req turn/start'), 3);
    assert.equal(count('req turn/interrupt'), 1);
  } finally {
    desktop?.close();
    gatewayProxy?.close();
    gatewayProxy2?.close();
    for (const gateway of gateways) {
      try { gateway.sessions.receipts.close(); } catch {}
      try { gateway.store.close(); } catch {}
    }
    // Stop only this test's isolated host and fake app-server.
    try {
      const info = JSON.parse(readFileSync(hostPidFile, 'utf8'));
      if (info?.pid) process.kill(info.pid);
    } catch {}
    try {
      for (const pid of readFileSync(path.join(home, 'fake-app-server.pid'), 'utf8').split(/\s+/).filter(Boolean)) {
        try { process.kill(Number(pid)); } catch {}
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(home, { recursive: true, force: true });
  }
});

const HOLDER = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [lockFile, infoFile, pidFile, hostEntry] = process.argv.slice(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.writeFileSync(lockFile, process.pid + ':holder-token');
await sleep(9000);
const child = spawn(process.execPath, [hostEntry], { env: { ...process.env, CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE: 'codex' }, stdio: 'ignore' });
fs.writeFileSync(pidFile, String(child.pid));
for (let i = 0; i < 100 && !fs.existsSync(infoFile); i++) await sleep(100);
fs.rmSync(lockFile, { force: true });
await sleep(120000);
`;

test('codex cold start: live lock holder is never robbed, dead holder recovers', { timeout: 180000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cmc-codex-host-lock-'));
  const saved = {};
  for (const key of ['CODEX_MOBILE_CONTROL_HOME', 'CODEX_HOME', 'CODEX_MOBILE_CONTROL_CODEX_BIN', 'CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX', 'FAKE_APP_SERVER_LOG', 'FAKE_APP_SERVER_PID']) saved[key] = process.env[key];
  const hostEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'codexHost.js');
  const infoFile = path.join(home, 'agent-host-codex.json');
  const lockFile = path.join(home, 'agent-host-codex.lock');
  let holder, first, second;
  const killPid = pid => { try { process.kill(pid); } catch {} };
  try {
    await fs.mkdir(path.join(home, 'codex-home'), { recursive: true });
    const fakePath = path.join(home, 'fake-app-server.mjs');
    await fs.writeFile(fakePath, FAKE);
    const logFile = path.join(home, 'fake-app-server.log');
    const pidFile = path.join(home, 'fake-app-server.pid');
    await fs.writeFile(logFile, '');
    await fs.writeFile(pidFile, '');
    process.env.CODEX_MOBILE_CONTROL_HOME = home;
    process.env.CODEX_HOME = path.join(home, 'codex-home');
    process.env.CODEX_MOBILE_CONTROL_CODEX_BIN = process.execPath;
    process.env.CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX = JSON.stringify([fakePath]);
    process.env.FAKE_APP_SERVER_LOG = logFile;
    process.env.FAKE_APP_SERVER_PID = pidFile;
    const { AgentHostClient } = await import('../dist/services/agentHostProtocol.js');
    const fakeSpawns = () => readFileSync(logFile, 'utf8').split('\n').filter(line => line === 'spawn').length;

    // Slow first starter: holds the start lock 9s (past the old 8s rob
    // threshold), then launches the one host and releases its own lock.
    const holderPath = path.join(home, 'holder.mjs');
    const holderPidFile = path.join(home, 'holder-host.pid');
    await fs.writeFile(holderPath, HOLDER);
    holder = spawn(process.execPath, [holderPath, lockFile, infoFile, holderPidFile, hostEntry], { env: process.env, stdio: 'ignore' });
    await waitFor(() => existsSync(lockFile), 'holder lock written', 10000);

    first = new AgentHostClient(() => {}, () => {}, () => {}, undefined, 'codex');
    const startedAt = Date.now();
    await first.connect();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 8500, `second starter waited out the live holder (${elapsed}ms)`);
    assert.ok(existsSync(holderPidFile), 'the holder starter launched the host');
    const holderHostPid = Number(readFileSync(holderPidFile, 'utf8'));
    const firstInfo = JSON.parse(readFileSync(infoFile, 'utf8'));
    assert.equal(firstInfo.pid, holderHostPid, 'second starter reused the one host instead of spawning its own');
    const created = await first.request('request', ['thread/start', { cwd: home }]);
    assert.ok(created.thread?.id, 'thread/start reached the single executor');
    assert.equal(fakeSpawns(), 1, 'exactly one app-server process');
    first.close();
    first = undefined;

    // Dead holder: lock left by a vanished pid must be recoverable.
    killPid(holderHostPid);
    await waitFor(() => { try { process.kill(holderHostPid, 0); return false; } catch { return true; } }, 'first host exited', 10000);
    const dead = spawnSync(process.execPath, ['-e', '']);
    await fs.writeFile(lockFile, `${dead.pid}:dead-token`);
    second = new AgentHostClient(() => {}, () => {}, () => {}, undefined, 'codex');
    await second.connect();
    assert.equal(existsSync(lockFile), false, 'ownership lock released by its owner');
    const created2 = await second.request('request', ['thread/start', { cwd: home }]);
    assert.ok(created2.thread?.id, 'recovered starter serves requests');
    assert.equal(fakeSpawns(), 2, 'one app-server per host lifetime, no overlap');
  } finally {
    first?.close();
    second?.close();
    try { killPid(JSON.parse(readFileSync(infoFile, 'utf8')).pid); } catch {}
    if (holder?.pid) killPid(holder.pid);
    try {
      for (const pid of readFileSync(path.join(home, 'fake-app-server.pid'), 'utf8').split(/\s+/).filter(Boolean)) killPid(Number(pid));
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(home, { recursive: true, force: true });
  }
});
