import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AgentBus, normalizeGatewayBusEvent } from '../dist/services/agentBus.js';
import { CrossHarnessTasks } from '../dist/services/crossHarnessTasks.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCrossHarnessMcpServer } from './cross-harness-mcp.mjs';

// Stage-3 integration: discovery registry (register/heartbeat/expire/
// re-report after restart), standardized bus events with host-forced
// sender identity, bounded generation-checked handoffs, and a real
// CrossHarnessTasks wire for grant linkage + reply depth enforcement.

const home = mkdtempSync(path.join(tmpdir(), 'agent-bus-discovery-'));
const projA = path.join(home, 'project-a');
const projB = path.join(home, 'project-b');
const projC = path.join(home, 'project-c');
for (const dir of [projA, projB, projC]) mkdirSync(dir, { recursive: true });

let nowMs = Date.parse('2026-12-11T10:00:00.000Z');
const liveAgents = [
  { agentId: 'sess-a', participantId: 'sess-a', childId: 'sess-a', sessionId: 'sess-a', harness: 'pi', workspace: projA, model: 'pi::m', status: 'running', startedAt: '2026-12-11T09:00:00.000Z', updatedAt: '2026-12-11T09:59:00.000Z' },
  { agentId: 'sess-b', participantId: 'sess-b', childId: 'sess-b', sessionId: 'sess-b', harness: 'zcode', workspace: projB, model: 'zcode::m', status: 'running', startedAt: '2026-12-11T09:00:00.000Z', updatedAt: '2026-12-11T09:59:00.000Z' },
  { agentId: 'sess-solo', participantId: 'sess-solo', childId: 'sess-solo', sessionId: 'sess-solo', harness: 'claude', workspace: projC, model: 'claude::m', status: 'idle', startedAt: '2026-12-11T09:00:00.000Z', updatedAt: '2026-12-11T09:59:00.000Z' },
];
const participants = new Map(liveAgents.map((a) => [a.agentId, {
  agentId: a.agentId, participantId: a.participantId, childId: a.childId, sessionId: a.sessionId,
  projectPath: a.workspace, model: a.model, harness: a.harness, kind: 'live', parentId: `live:${a.agentId}`,
}]));
const grantCalls = [];
let workflowGeneration = 2;

function makeBus(dbFile, workflowRuns = async () => []) {
  return new AgentBus(dbFile, {
    liveAgents: () => liveAgents,
    workflowRuns,
    pendingInteractions: async () => [],
    resolveAgent: (agentId) => participants.get(agentId),
    workflowGeneration: () => workflowGeneration,
    createPeerGrant: (first, second, maxMessages) => {
      grantCalls.push({ first, second, maxMessages });
      return { id: `grant-${grantCalls.length}`, created: true };
    },
    listPeerGrants: () => [],
    revokePeerGrant: () => {},
  }, { registryTtlMs: 60_000, now: () => nowMs });
}

test('wide discovery ranks eligible cards before applying the result cap', async (t) => {
  const bus = makeBus(path.join(home, 'wide-cap.sqlite'));
  t.after(() => bus.close());
  bus.registerAgent({ agentId: 'same-project', harness: 'pi', workspace: projA, status: 'running' });
  nowMs++;
  for (let i = 0; i < 510; i++) {
    bus.registerAgent({ agentId: 'new-' + i, harness: 'pi', workspace: projB, status: 'running',
      ...(i % 2 ? { parentId: 'unrelated' } : {}) });
  }
  assert.equal(bus.listAgentCards({limit: 999}).length, 500);
  const first = await bus.discoverAgentsWide('sess-a', {limit: 1});
  assert.deepEqual(first.map(c => c.agentId), ['same-project']);
  const visible = await bus.discoverAgentsWide('sess-a', {limit: 500});
  assert.equal(visible.length, 256);
  assert.ok(visible.every(c => c.agentId === 'same-project' || Number(c.agentId.slice(4)) % 2 === 0));
});

test('registry: register/heartbeat/discover-wide, spoof-proof publish, bounded handoff, expiry', async (t) => {
  const workflowRuns = [];
  const bus = makeBus(path.join(home, 'bus.sqlite'), async () => workflowRuns);
  t.after(() => bus.close());

  bus.registerAgent({ agentId: 'sess-a', harness: 'pi', workspace: projA, status: 'running', capabilities: ['peer'], sessionId: 'sess-a', participantId: 'sess-a', childId: 'sess-a' });
  bus.registerAgent({ agentId: 'sess-b', harness: 'zcode', workspace: projB, status: 'running', sessionId: 'sess-b', participantId: 'sess-b', childId: 'sess-b' });
  bus.registerAgent({ agentId: 'sess-solo', harness: 'claude', workspace: projC, status: 'idle', sessionId: 'sess-solo', participantId: 'sess-solo', childId: 'sess-solo' });

  const discovered = await bus.discoverAgentsWide('sess-a', {});
  assert.deepEqual(discovered.map((c) => c.agentId).sort(), ['sess-b', 'sess-solo'], 'A discovers B (other project) and solo, never itself');
  assert.equal(discovered.find((c) => c.agentId === 'sess-b').workspace, projB);
  assert.deepEqual((await bus.discoverAgentsWide('sess-a', { harness: 'zcode' })).map((c) => c.agentId), ['sess-b']);
  assert.deepEqual((await bus.discoverAgentsWide('sess-a', { status: 'idle' })).map((c) => c.agentId), ['sess-solo']);
  await assert.rejects(() => bus.discoverAgentsWide('sess-unknown', {}), /未绑定/);

  // Standardized events: sender forced server-side, filters honored.
  const seen = [];
  const seenBOnly = [];
  bus.subscribeBusEvents((e) => seen.push(e), { types: ['turn.completed'] });
  bus.subscribeBusEvents((e) => seenBOnly.push(e), { agentId: 'sess-b' });
  const published = await bus.publishEventForCaller('sess-a', { type: 'turn.completed', agentId: 'sess-b', summary: 'done' });
  assert.equal(published.agentId, 'sess-a', 'spoofed agentId in input is overridden by the bound caller');
  assert.equal(seen.length, 1);
  assert.equal(seenBOnly.length, 0, 'agentId-filtered subscriber does not receive another agent\u2019s event');
  assert.equal(normalizeGatewayBusEvent({ type: 'turn.completed', threadId: 'sess-a' })?.type, 'turn.completed');
  assert.equal(normalizeGatewayBusEvent({ type: 'approval.requested', threadId: 'sess-b', title: 'run?' })?.summary, 'run?');
  assert.equal(normalizeGatewayBusEvent({ type: 'error', threadId: 'sess-b', message: 'boom' })?.type, 'error');
  assert.equal(normalizeGatewayBusEvent({ type: 'message.delta', threadId: 'sess-b' }), undefined);

  // Bounded handoff: same-group members may exchange, strangers/cross-group
  // targets are refused, and over-limit/stale generation writes still fail.
  workflowRuns.push({
    runId: 'run-wf', workflowId: 'wf-handoff', title: 'Handoff workflow', projectPath: projA, status: 'running',
    createdAt: '2026-12-11T09:00:00.000Z', updatedAt: '2026-12-11T09:59:00.000Z',
    nodes: [
      { nodeId: 'a', title: 'A', model: 'pi::m', status: 'running', threadId: 'sess-a', startedAt: '2026-12-11T09:00:00.000Z' },
      { nodeId: 'b', title: 'B', model: 'zcode::m', status: 'running', threadId: 'sess-b', startedAt: '2026-12-11T09:00:00.000Z' },
    ],
  });
  const ready = [];
  bus.subscribeBusEvents((e) => ready.push(e), { types: ['artifact.ready'] });
  await assert.rejects(
    () => bus.putHandoff('sess-a', { toAgentId: 'sess-solo', text: '越权交付' }),
    error => error.status === 403 && /目标不在同组或未获 peer 授权/.test(error.message),
    'a direct handoff to a target outside the caller group/peer grants is refused',
  );
  await assert.rejects(
    () => bus.putHandoff('sess-solo', { groupId: 'workflow:run-wf', text: '越权交付' }),
    error => error.status === 403 && /只能向自己当前所属的协作组交付工件/.test(error.message),
    'a caller cannot write into a group it does not belong to',
  );
  await assert.rejects(
    () => bus.putHandoff('sess-a', { groupId: 'workflow:run-wf', toAgentId: 'sess-solo', text: '越权交付' }),
    error => error.status === 403 && /目标不在同组或未获 peer 授权/.test(error.message),
    'a group writer cannot address a target outside that group',
  );
  const handoff = await bus.putHandoff('sess-a', { toAgentId: 'sess-b', text: '接口契约已对齐', requestId: 'ho-1' });
  assert.equal(handoff.kind, 'handoff');
  assert.equal(ready.length, 1, 'artifact.ready published to bus subscribers');
  assert.equal(ready[0].agentId, 'sess-a');
  assert.equal((await bus.readHandoff('sess-b', handoff.id)).text, '接口契约已对齐');
  await assert.rejects(() => bus.readHandoff('sess-solo', handoff.id), /找不到工件或无权读取/);
  await assert.rejects(() => bus.readHandoff('sess-b', handoff.id, 99), /找不到工件或无权读取/, 'stale expectedGeneration rejected');
  assert.equal((await bus.readHandoff('sess-b', handoff.id, 1)).id, handoff.id);
  await assert.rejects(() => bus.putHandoff('sess-a', { groupId: 'workflow:run-wf', toAgentId: 'sess-b', text: 'x'.repeat(8001) }), /超过 8000 字/);
  await assert.rejects(
    () => bus.putHandoff('sess-a', { groupId: 'workflow:run-wf', toAgentId: 'sess-b', text: 'stale', generation: 1 }),
    /代次已过时/,
    'workflow handoff with old generation rejected (current=2)',
  );
  const wfHandoff = await bus.putHandoff('sess-a', { groupId: 'workflow:run-wf', toAgentId: 'sess-b', text: 'fresh', generation: 2 });
  assert.equal(wfHandoff.generation, 2);

  // Discovery-initiated grant through the existing Huddle grant path.
  const grant = await bus.grantPeerAccess('sess-a', 'sess-b', 2);
  assert.equal(grant.grantId, 'grant-1');
  assert.equal(grant.scoped, false);
  assert.deepEqual(grantCalls.at(-1), { first: 'sess-a', second: 'sess-b', maxMessages: 2 });
  await assert.rejects(() => bus.grantPeerAccess('sess-a', 'sess-b', 49), /授权消息上限/);

  // Heartbeat keeps A alive past B\u2019s TTL; expiry publishes agent.expired.
  const expired = [];
  bus.subscribeBusEvents((e) => { if (e.type === 'agent.expired') expired.push(e.agentId); }, {});
  nowMs += 30_000;
  assert.ok(bus.heartbeatAgent('sess-a', { status: 'waiting_approval' }));
  nowMs += 31_000; // B registered at T0 (expires T0+60s); A refreshed at T0+30s (expires T0+90s)
  assert.deepEqual(bus.expireStaleAgents().sort(), ['sess-b', 'sess-solo']);
  assert.ok(expired.includes('sess-b'));
  assert.deepEqual(bus.listAgentCards().map((c) => c.agentId), ['sess-a']);
  assert.equal(bus.heartbeatAgent('sess-b'), null, 'expired agent must re-register, heartbeat alone cannot resurrect');
});

test('terminal workflow/batch nodes stay out of the discovery registry and wide cards; unconfigured agentAction is 501', async (t) => {
  const bus = new AgentBus(path.join(home, 'bus-terminal.sqlite'), {
    liveAgents: () => liveAgents,
    workflowRuns: async () => [{
      runId: 'run-done', workflowId: 'wf-done', title: 'Done run', projectPath: projA, status: 'running',
      createdAt: '2026-12-11T09:00:00.000Z', updatedAt: '2026-12-11T09:59:00.000Z',
      nodes: [
        { nodeId: 'done-1', title: '已完成节点', model: 'pi::m', status: 'completed', threadId: 'sess-done', startedAt: '2026-12-11T09:00:00.000Z', endedAt: '2026-12-11T09:30:00.000Z', resultSummary: '已交付', changedFiles: ['src/done.ts'] },
        { nodeId: 'live-1', title: '运行节点', model: 'pi::m', status: 'running', threadId: 'sess-wf-live', startedAt: '2026-12-11T09:00:00.000Z' },
      ],
    }],
    batchGroups: () => [{
      batchId: 'b-done', projectPath: projB, status: 'running', createdAt: '2026-12-11T09:00:00.000Z', updatedAt: '2026-12-11T09:59:00.000Z',
      members: [
        { taskId: 'bt-done', agentId: 'sess-batch-done', sessionId: 'sess-batch-done', participantId: 'bt-done', model: 'pi::m', status: 'failed', startedAt: '2026-12-11T09:00:00.000Z', endedAt: '2026-12-11T09:40:00.000Z', error: '批次节点失败' },
      ],
    }],
    pendingInteractions: async () => [],
    resolveAgent: (agentId) => participants.get(agentId),
  }, { registryTtlMs: 60_000, now: () => nowMs });
  t.after(() => bus.close());
  const snapshot = await bus.snapshot(true);
  const run = snapshot.groups.find((g) => g.groupId === 'workflow:run-done');
  assert.equal(run.members.find((m) => m.agentId === 'sess-done')?.terminalState, 'completed');
  assert.deepEqual(run.memberAgentIds, ['sess-wf-live']);
  const batch = snapshot.groups.find((g) => g.groupId === 'batch:b-done');
  assert.equal(batch.members.find((m) => m.agentId === 'sess-batch-done')?.terminalState, 'failed');
  assert.deepEqual(batch.steps, { done: 0, total: 1, running: 0, waiting: 0, failed: 1, queued: 0 });
  const cardIds = bus.listAgentCards().map((c) => c.agentId);
  assert.ok(!cardIds.includes('sess-done') && !cardIds.includes('sess-batch-done'), 'retained terminal nodes never become discovery cards');
  assert.ok(cardIds.includes('sess-wf-live'), 'active workflow node is still registered');
  const wide = await bus.discoverAgentsWide('sess-a', {});
  assert.ok(!wide.some((c) => c.agentId === 'sess-done' || c.agentId === 'sess-batch-done'), 'wide discovery excludes terminal nodes');
  await assert.rejects(() => bus.agentAction('sess-a', 'pause'), (e) => e.status === 501, 'no agentAction port configured -> explicit 501');
});

test('wide cards: name/effort ride along, but no task/activity/files detail and initiator is label-only', async (t) => {
  const bus = makeBus(path.join(home, 'bus-wide.sqlite'));
  t.after(() => bus.close());
  bus.registerAgent({
    agentId: 'sess-wide', harness: 'pi', workspace: projA, status: 'running', name: 'WideChild', effort: 'high',
    parentId: 'sess-parent-secret', sessionId: 'sess-wide', participantId: 'sess-wide', childId: 'sess-wide',
    initiator: { kind: 'session', label: '家长秘密标题', sessionId: 'sess-parent-secret', agentId: 'sess-parent-secret', harness: 'codex' },
  });
  const wide = await bus.discoverAgentsWide('sess-a', {});
  assert.ok(!wide.some(c => c.agentId === 'sess-wide'), 'unrelated session cannot discover private children');
  bus.registerAgent({agentId:'sess-wide',harness:'pi',workspace:projA,status:'running',name:'WideChild',effort:'high',parentId:'sess-a',sessionId:'sess-wide',participantId:'sess-wide',childId:'sess-wide',initiator:{kind:'session',label:'家长秘密标题',sessionId:'sess-a'}});
  const card = (await bus.discoverAgentsWide('sess-a', {})).find((c) => c.agentId === 'sess-wide');
  assert.ok(card, 'registered agent appears on the wide directory');
  assert.equal(card.name, 'WideChild');
  assert.equal(card.effort, 'high');
  assert.equal(card.participantId, 'sess-wide', 'addressable participant id stays on the card');
  assert.deepEqual(card.initiator, { kind: 'session', label: '父会话' }, 'wide initiator is generic label only');
  assert.equal(card.parentId, undefined, 'wide cards drop parentId');
  assert.ok(!('files' in card) && !('activity' in card) && !('currentTask' in card), 'no new task/activity/file detail on the machine-wide directory');
  const wideJson = JSON.stringify(wide);
  assert.ok(!wideJson.includes('家长秘密标题') && !wideJson.includes('sess-parent-secret'), 'foreign initiator label/id never reaches the wide directory');
});

test('gateway restart: reannounce rebuilds the registry from host sources, failures stay silent', async (t) => {
  nowMs = Date.parse('2026-12-11T11:00:00.000Z');
  const dbFile = path.join(home, 'bus-restart.sqlite');
  const first = makeBus(dbFile);
  t.after(() => first.close());
  assert.ok((await first.reannounce()) >= 3, 'snapshot sources re-report live agents');
  assert.ok((await first.discoverAgentsWide('sess-a', {})).some((c) => c.agentId === 'sess-b'));
  first.close();

  const restarted = makeBus(dbFile);
  t.after(() => restarted.close());
  assert.deepEqual(restarted.listAgentCards(), [], 'registry is in-memory: empty right after restart');
  assert.ok((await restarted.reannounce()) >= 3, 'background re-report restores topology');
  assert.ok((await restarted.discoverAgentsWide('sess-a', {})).some((c) => c.agentId === 'sess-b' && c.workspace === projB));

  const broken = new AgentBus(path.join(home, 'bus-broken.sqlite'), {
    liveAgents: () => { throw new Error('host source down'); },
    workflowRuns: async () => [],
    pendingInteractions: async () => [],
  }, { now: () => nowMs });
  t.after(() => broken.close());
  assert.equal(await broken.reannounce(), 0, 're-report failure degrades silently to zero cards');
});

test('real peer wire: discovery ids feed an authorized grant; depth ceiling rejects', async (t) => {
  const file = path.join(home, 'tasks.sqlite');
  const receipts = new Map();
  const histories = new Map();
  const submitted = [];
  const runningIds = new Set();
  let sends = 0;
  const port = {
    submit: async (command) => {
      submitted.push(command);
      sends++;
      const child = command.threadId || `child-${sends}`;
      receipts.set(command.requestId, { state: 'accepted', threadId: child });
      histories.set(child, [{ type: 'turn.started', threadId: child, turnId: `turn-${sends}`, requestId: command.requestId, createdAt: new Date().toISOString() }]);
      runningIds.add(child);
    },
    receipt: async (id) => receipts.get(id),
    requestThread: (id) => [...histories].find(([, events]) => events.some((e) => e.requestId === id))?.[0],
    events: async (id) => histories.get(id) || [],
    allowsUnattributedStart: () => true,
    running: () => false,
    interrupt: async () => {},
    relate: () => {},
  };
  const tasks = new CrossHarnessTasks(file, port);
  t.after(() => tasks.close());
  const finishTurn = async (task) => {
    const child = task.childId;
    const events = histories.get(child) || [];
    const start = events.filter((e) => e.type === 'turn.started').at(-1);
    if (start && !events.some((e) => e.type === 'turn.completed' && e.turnId === start.turnId)) {
      events.push({ type: 'message.delta', threadId: child, turnId: start.turnId, itemId: 'answer', text: 'done', textComplete: true, createdAt: new Date().toISOString() });
      events.push({ type: 'turn.completed', threadId: child, turnId: start.turnId, status: 'completed', createdAt: new Date().toISOString() });
    }
    runningIds.delete(child);
    return tasks.inspect(task.id);
  };

  // Cross-project pair: grant (admin path, as discovery-driven flow uses)
  // links the pair and keeps its explicit message budget.
  const grantA = await tasks.create({ id: randomUUID(), parentId: 'bus-parent-a', projectPath: projA, model: 'zcode::test', text: 'A side', writablePaths: ['.'], approval: 'auto' });
  const grantB = await tasks.create({ id: randomUUID(), parentId: 'bus-parent-b', projectPath: projB, model: 'zcode::test', text: 'B side', writablePaths: ['.'], approval: 'auto' });
  const grant = await tasks.addPeerGrant({ firstTaskId: grantA.id, secondTaskId: grantB.id, maxMessages: 2 });
  const participants = [grantA, grantB].map(task => ({
    agentId: task.childId, childId: task.childId, sessionId: task.childId,
    participantId: task.id, projectPath: task.projectPath, workspace: task.projectPath,
    parentId: task.parentId, kind: 'task', status: 'running',
  }));
  const discovery = new AgentBus(path.join(home, 'discovery.sqlite'), {
    liveAgents: () => participants,
    resolveAgent: id => participants.find(agent => agent.sessionId === id),
    peerAuthorizedAgents: id => tasks.peerLiveTargets(id).map(({sessionId, scope}) => ({sessionId, crossGroupGrant: scope === 'grant'})),
  });
  t.after(() => discovery.close());
  port.running = id => runningIds.has(id);
  const [recipient] = await discovery.discoverAgents(grantA.childId);
  port.running = () => false;
  assert.equal(recipient?.sessionId, grantB.childId, 'discovery returns the authorized grant peer by its real session id');
  await finishTurn(grantA);
  await finishTurn(grantB);
  const first = await tasks.peerSend(grantA.childId, { targetTaskId: recipient.sessionId, text: '核对接口', clientRequestId: 'bus-cross-1' });
  assert.equal(first.message.grantId, grant.id);
  await tasks.peerTick();
  await finishTurn(grantB);
  await tasks.peerTick();
  const reply = await tasks.peerSend(grantB.childId, { targetTaskId: grantA.id, text: '已核对', replyTo: first.message.messageId, clientRequestId: 'bus-cross-2' });
  assert.equal(reply.message.depth, 1);
  await assert.rejects(
    tasks.peerSend(grantA.childId, { targetTaskId: grantB.id, text: '第三条' }),
    /这对跨项目子任务已达到本次通信上限/,
    'an explicit grant budget still rejects a third message',
  );
  // Forged sender identity: peerSend resolves sender from the bound child
  // link only — an unknown child id is refused outright.
  await assert.rejects(tasks.peerSend('forged-child-id', { targetTaskId: grantB.id, text: 'x' }), /网关管理/);

  // Depth ceiling (peerMaxDepth=8) on a same-project sibling pair.
  const depthA = await tasks.create({ id: randomUUID(), parentId: 'bus-depth-parent', projectPath: projA, model: 'zcode::test', text: 'depth A' });
  const depthB = await tasks.create({ id: randomUUID(), parentId: 'bus-depth-parent', projectPath: projA, model: 'zcode::test', text: 'depth B' });
  await finishTurn(depthA);
  await finishTurn(depthB);
  const ask = await tasks.peerSend(depthA.childId, { targetTaskId: depthB.id, kind: 'ask', text: 'question' });
  const answer = await tasks.peerSend(depthB.childId, { targetTaskId: depthA.id, replyTo: ask.message.messageId, text: 'answer' });
  await assert.rejects(
    tasks.peerSend(depthA.childId, { targetTaskId: depthB.id, replyTo: answer.message.messageId, text: 'echo' }),
    /不能继续回复回执/,
  );
  // Only legacy chains can reach this depth now that a reply ends the exchange.
  const legacy = await tasks.peerSend(depthA.childId, { targetTaskId: depthB.id, kind: 'ask', text: 'legacy question' });
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE peer_messages SET depth=7 WHERE id=?').run(legacy.message.messageId);
  } finally { db.close(); }
  const last = await tasks.peerSend(depthB.childId, { targetTaskId: depthA.id, text: 'round-8', replyTo: legacy.message.messageId });
  assert.equal(last.message.depth, 8);
  await assert.rejects(
    tasks.peerSend(depthA.childId, { targetTaskId: depthB.id, text: 'round-9', replyTo: last.message.messageId, clientRequestId: 'bus-depth-9' }),
    /自动往返已达上限/,
    'reply chain beyond depth 8 rejected',
  );
});

test('MCP surface: send_peer_message / publish_event / wide discover forward with injected sender only', async (t) => {
  const calls = [];
  const probes = [];
  const api = async (method, pathname, body, _timeoutMs, _signal, headers) => {
    if (pathname === '/api/cross-harness/tasks/progress') {
      probes.push({body, headers});
      return { lines: [] };
    }
    calls.push({ method, pathname, body, headers });
    const url = new URL(pathname, 'http://gateway.test');
    if (url.pathname === '/api/cross-harness/peer/send') return { message: { messageId: 'm-bus-1', state: 'queued' }, duplicate: false };
    if (url.pathname === '/api/cross-harness/huddle/agent-discover') return { agents: [{ agentId: 'sess-b', sessionId: 'sess-b', workspace: projB, status: 'running', name: 'B任务', effort: 'high', activity: { kind: 'read', label: '读取文件', status: 'running', updatedAt: '2026-12-11T10:00:00.000Z' }, files: ['src/a.ts'], initiator: { kind: 'session', label: '父会话' } }] };
    if (url.pathname === '/api/cross-harness/huddle/discover-agents') return { agents: [{ agentId: 'sess-groupmate' }] };
    if (url.pathname === '/api/cross-harness/huddle/publish-event') return { event: { id: 'bus-1', type: body.type, agentId: 'sess-a' } };
    throw new Error(`Unexpected request ${method} ${pathname}`);
  };
  const proof = 'bus-proof-fixture';
  const server = createCrossHarnessMcpServer({ api, env: { CODEX_MOBILE_CONTROL_PARENT_THREAD_ID: 'sess-a', CODEX_MOBILE_CONTROL_PEER_PROOF: proof }, peerOnly: true });
  const client = new Client({ name: 'bus-discovery-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(() => Promise.all([client.close(), server.close()]));
  const read = (r) => JSON.parse(r.content[0].text);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });

  const tools = await client.listTools();
  const names = tools.tools.map((row) => row.name);
  for (const expected of ['discover_agents', 'send_peer_message', 'publish_event', 'read_handoff']) {
    assert.ok(names.includes(expected), expected);
  }

  const sent = read(await call('send_peer_message', { targetTaskId: 'sess-b', text: '请核对契约', clientRequestId: 'bus-mcp-1' }));
  assert.equal(sent.message.messageId, 'm-bus-1');
  assert.equal(calls.at(-1).pathname, '/api/cross-harness/peer/send');
  assert.equal(calls.at(-1).body.childId, 'sess-a', 'sender is the injected binding only');
  assert.deepEqual(calls.at(-1).headers, { 'x-peer-session-proof': proof });

  const published = read(await call('publish_event', { type: 'turn.completed', summary: '契约核对完成' }));
  assert.equal(published.event.agentId, 'sess-a');
  assert.equal(calls.at(-1).pathname, '/api/cross-harness/huddle/publish-event');
  assert.deepEqual(calls.at(-1).body, { childId: 'sess-a', type: 'turn.completed', summary: '契约核对完成' }, 'no agentId is ever sent by the tool');

  const discoverTool = tools.tools.find((row) => row.name === 'discover_agents');
  assert.match(discoverTool.description, /activity/, 'discover tool advertises the live activity field');
  assert.match(discoverTool.description, /发现本身不授权/, 'discover tool states visibility is not send authorization');
  const wide = read(await call('discover_agents', { harness: 'zcode' }));
  assert.equal(wide.agents[0].agentId, 'sess-b');
  assert.equal(wide.agents[0].sessionId, 'sess-b', 'addressable session id rides the discovery result');
  assert.equal(wide.agents[0].activity.label, '读取文件');
  assert.deepEqual(wide.agents[0].files, ['src/a.ts']);
  assert.equal(wide.agents[0].initiator.kind, 'session');
  assert.equal(calls.at(-1).pathname, '/api/cross-harness/huddle/agent-discover');
  assert.deepEqual(calls.at(-1).body, { childId: 'sess-a', harness: 'zcode' });

  const grouped = read(await call('discover_agents', {}));
  assert.equal(grouped.agents[0].agentId, 'sess-groupmate');
  assert.equal(calls.at(-1).pathname, '/api/cross-harness/huddle/discover-agents', 'no-filter discover keeps group semantics');
  assert.ok(probes.length > 0);
  for (const probe of probes) {
    assert.equal(probe.body.parentId, 'sess-a');
    assert.equal(probe.headers['x-peer-session-proof'], proof);
  }
});
