import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

// Attach to an existing CMC parent without sending another model turn.
const [threadId, ...children] = process.argv.slice(2);
if (!threadId?.startsWith('zcode-')) throw Error('需要网关主会话 ID');
const home = process.env.CODEX_MOBILE_CONTROL_HOME || path.join(homedir(), '.codex-mobile-control');
const read = name => JSON.parse(readFileSync(path.join(home, name), 'utf8'));
const db = new DatabaseSync(path.join(home, 'state.sqlite'), { readOnly: true });
const parent = db.prepare(`SELECT project_path AS cwd, json_extract(payload,'$.session') AS sessionId
  FROM threads JOIN agent_sessions USING(id) WHERE id=? AND json_extract(payload,'$.subagentPolicy') IS NULL
  AND json_extract(payload,'$.workflowPeer') IS NULL AND json_extract(payload,'$.workflowCoordinator') IS NULL`);
const owner = parent.get(threadId);
if (!owner?.sessionId || !owner.cwd) throw Error('无法确认原主会话');
const { sessionId, cwd } = owner;
const target = new Set(children);
const endpoint = read('zcode-bridge/endpoint.json');
if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint.url) || !endpoint.token) throw Error('共享端点无效');
const connect = () => new WebSocket(endpoint.url, {
  headers: { Authorization: 'Bearer ' + endpoint.token }, handshakeTimeout: 3000,
});
const runtime = await new Promise((resolve, reject) => {
  const probe = connect();
  const timer = setTimeout(() => probe.terminate(), 4000);
  probe.once('open', () => probe.send(JSON.stringify({ type: 'status' })));
  probe.once('error', reject);
  probe.once('close', () => { clearTimeout(timer); reject(Error('运行时查询失败')); });
  probe.once('message', raw => {
    resolve(JSON.parse(raw).runtimes.find(r => r.pid && r.cwd === cwd));
    probe.close();
  });
});
if (!runtime) throw Error('原运行时未连接');
const socket = connect();
const topic = 'conversation/' + sessionId;
const connectionId = randomUUID();
const sent = new Set();
let subscriptionId;
let stopped = false;
const request = (id, method, params) => socket.send(JSON.stringify({ id, method, params }));
function stop() {
  if (stopped) return;
  stopped = true;
  if (subscriptionId && socket.readyState === WebSocket.OPEN) {
    request('unsubscribe', 'v4/conversation/unsubscribe', { topic, connectionId, subscriptionId });
  }
  socket.close();
}
function handle(patch) {
  // SendMessage can resume a child after the running list empties. Keep its
  // identity and the parent subscription for the lifetime of this runtime.
  for (const interaction of patch.pendingInteractions ?? []) {
    const { interactionId, kind, payload } = interaction;
    const origin = payload?.origin;
    if (origin != null && (origin.kind !== 'subagent' || origin.parentSessionId !== sessionId ||
        !target.has(origin.childSessionId))) continue;
    if (kind !== 'permission' || !interactionId || sent.has(interactionId) ||
        !payload.options?.some(o => o.kind === 'allowOnce' && o.optionId === 'allowOnce')) continue;
    const current = parent.get(threadId);
    if (current?.sessionId !== sessionId || current.cwd !== cwd ||
        read('remote-approval.json').desktopAutoApprove !== true) return stop();
    sent.add(interactionId);
    console.log(new Date().toISOString(), origin ? 'subagent' : 'parent', payload.toolName);
    request(interactionId, 'v4/command', {
      commandId: randomUUID(), clientId: 'codex-mobile-control', sessionId,
      type: 'resolveInteraction', issuedAt: Date.now(),
      payload: { interactionId, answer: { optionId: 'allowOnce' } },
    });
  }
}
socket.on('open', () => socket.send(JSON.stringify({ type: 'attach', role: 'gateway', cwd })));
socket.on('message', raw => {
  if (stopped) return;
  const msg = JSON.parse(raw);
  if (msg.type === 'attached') {
    if (msg.pid !== runtime.pid) throw Error('原运行时已更换');
    request('subscribe', 'v4/conversation/subscribe', { topic, connectionId, clientMode: 'desktop-continuous', visibility: 'background' });
  } else if (msg.id === 'subscribe') {
    subscriptionId = msg.result?.ack?.subscriptionId;
    if (!subscriptionId) throw Error('无法订阅原会话');
  } else if (msg.method === 'v4/conversation/frame' && subscriptionId && msg.params?.subscriptionId === subscriptionId) {
    const frame = msg.params.frame;
    if (frame?.topic !== topic) throw Error('会话帧不匹配或已分片');
    if (frame.payload.kind === 'snapshot') {
      const snapshot = frame.payload.snapshot;
      if (snapshot.sessionId !== sessionId) throw Error('会话不匹配');
      console.log('attached', new Date().toISOString(), snapshot.subagents.running.length);
      handle(snapshot);
    } else {
      for (const delta of frame.payload.deltas ?? []) if (delta.patch && !stopped) handle(delta.patch);
    }
  } else if (sent.has(msg.id)) {
    console.log(new Date().toISOString(), msg.result?.status ?? msg.error?.code);
  }
});
socket.on('close', () => {
  console.log('closed', new Date().toISOString());
  if (!stopped) process.exitCode = 1;
});
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
