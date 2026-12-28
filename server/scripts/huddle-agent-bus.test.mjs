import assert from 'node:assert/strict';

function testIdentity(request) {
  if(request.headers['x-test-device']==='1')return {isAdmin:false,deviceId:'paired',certificate:'verified',access:{proxy:true,admin:false}};
  const isAdmin=request.headers['x-test-admin']==='1';
  return {isAdmin,access:{local:true,proxy:false,localAdmin:isAdmin,admin:isAdmin,allowProxyAdmin:isAdmin}};
}
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { AgentBus, HuddleError } from '../dist/services/agentBus.js';
import { registerHuddleRoutes } from '../dist/routes/huddle.js';
import { registerConsoleManagement } from '../dist/services/consoleManagement.js';
import { ArtifactRegistry, WriteLeaseRegistry, batchScopeKey } from '../dist/services/collaborationArtifacts.js';

// Block A fixture: two parallel workflow runs, a solo session, cross-project
// live agents and one child-task participant. Every delivery/grant goes
// goes through fakes that mirror the real peerSend contract (stable receipt
// ids per clientRequestId, pre-existing grants returned unchanged).

const home = mkdtempSync(path.join(tmpdir(), 'huddle-bus-'));
const dbFile = path.join(home, 'cross-harness.sqlite');
const projA = path.join(home, 'project-a');
const projB = path.join(home, 'project-b');
const projC = path.join(home, 'project-c');
for (const dir of [projA, projB, projC]) mkdirSync(dir, { recursive: true });
const T = '2026-12-11T10:00:00.000Z';

const liveAgents = [
  { agentId: 'sess-solo', participantId: 'sess-solo', childId: 'sess-solo', sessionId: 'sess-solo', harness: 'pi', workspace: projC, model: 'pi::m1', name: 'Solo', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-x', participantId: 'sess-x', childId: 'sess-x', sessionId: 'sess-x', harness: 'claude', workspace: projA, model: 'claude::m', name: 'X', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-y', participantId: 'sess-y', childId: 'sess-y', sessionId: 'sess-y', harness: 'zcode', workspace: projB, model: 'zcode::m', name: 'Y', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-p', participantId: 'sess-p', childId: 'sess-p', sessionId: 'sess-p', harness: 'pi', workspace: projA, model: 'pi::m', name: 'P', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-r1', participantId: 'sess-r1', childId: 'sess-r1', sessionId: 'sess-r1', harness: 'pi', workspace: projA, model: 'pi::m', name: 'R1', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-r2', participantId: 'sess-r2', childId: 'sess-r2', sessionId: 'sess-r2', harness: 'codex', workspace: projB, model: 'codex::m', name: 'R2', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-p2', participantId: 'sess-p2', childId: 'sess-p2', sessionId: 'sess-p2', harness: 'pi', workspace: projA, model: 'pi::m', name: 'P2', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-q2', participantId: 'sess-q2', childId: 'sess-q2', sessionId: 'sess-q2', harness: 'claude', workspace: projB, model: 'claude::m', name: 'Q2', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-task', participantId: 'task-1', childId: 'sess-task', sessionId: 'sess-task', harness: 'pi', workspace: projA, model: 'pi::m', name: 'TaskChild', status: 'running', startedAt: T, updatedAt: T, effort: 'high', parentId: 'parent-1', parentTitle: '家长标题', parentHarness: 'pi' },
  { agentId: 'sess-native', participantId: 'sess-native', childId: 'sess-native', sessionId: 'sess-native', harness: 'codex', workspace: projA, model: 'codex::m', name: 'NativeChild', status: 'running', startedAt: T, updatedAt: T, effort: 'medium', parentId: 'sess-p', parentTitle: 'P 会话', parentHarness: 'codex' },
  { agentId: 'sess-remote', participantId: 'sess-remote', childId: 'sess-remote', sessionId: 'sess-remote', harness: 'gemini', workspace: projA, model: 'gemini::m', name: 'RemoteChild', status: 'running', startedAt: T, updatedAt: T, effort: 'max', parentId: 'gemini-remote:fixturehash', remoteParent: true },
  { agentId: 'sess-pa', participantId: 'sess-pa', childId: 'sess-pa', sessionId: 'sess-pa', harness: 'pi', workspace: projA, model: 'pi::m', name: 'PA', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-pb', participantId: 'sess-pb', childId: 'sess-pb', sessionId: 'sess-pb', harness: 'pi', workspace: projA, model: 'pi::m', name: 'PB', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-m1', participantId: 'sess-m1', childId: 'sess-m1', sessionId: 'sess-m1', harness: 'pi', workspace: projA, model: 'pi::m', name: 'M1', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-m2', participantId: 'sess-m2', childId: 'sess-m2', sessionId: 'sess-m2', harness: 'claude', workspace: projA, model: 'claude::m', name: 'M2', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-m3', participantId: 'sess-m3', childId: 'sess-m3', sessionId: 'sess-m3', harness: 'pi', workspace: projB, model: 'pi::m', name: 'M3', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-m4', participantId: 'sess-m4', childId: 'sess-m4', sessionId: 'sess-m4', harness: 'zcode', workspace: projB, model: 'zcode::m', name: 'M4', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-big1', participantId: 'sess-big1', childId: 'sess-big1', sessionId: 'sess-big1', harness: 'pi', workspace: projC, model: 'pi::m', name: 'Big1', status: 'running', startedAt: T, updatedAt: T },
  { agentId: 'sess-big2', participantId: 'sess-big2', childId: 'sess-big2', sessionId: 'sess-big2', harness: 'pi', workspace: projC, model: 'pi::m', name: 'Big2', status: 'running', startedAt: T, updatedAt: T },
];

const workflowRuns = [
  {
    runId: 'run-a', workflowId: 'wf-a', title: 'Alpha workflow', projectPath: projA, status: 'running',
    createdAt: T, updatedAt: T,
    nodes: [
      { nodeId: 'n1', title: 'First step', model: 'pi::m1', status: 'running', threadId: 'sess-a1', startedAt: T },
      { nodeId: 'n2', title: 'Second step', model: 'claude::m2', status: 'pending', threadId: '', startedAt: null },
      { nodeId: 'n3', title: 'Done step', model: 'pi::m1', status: 'completed', threadId: 'sess-a3', startedAt: T, endedAt: '2026-12-11T10:01:30.000Z', resultSummary: '第一步已交付', changedFiles: [`${projA}/src/done.ts`, '../escape.ts'] },
      { nodeId: 'n4', title: 'Failed step', model: 'pi::m1', status: 'failed', threadId: 'sess-a4', startedAt: T, endedAt: '2026-12-11T10:02:00.000Z', error: '编译失败在入口' },
      { nodeId: 'n5', title: 'Stopped step', model: 'pi::m1', status: 'interrupted', threadId: 'sess-a5', startedAt: T, endedAt: '2026-12-11T10:02:30.000Z' },
      { nodeId: 'n6', title: 'Skipped step', model: 'pi::m1', status: 'skipped', threadId: '', startedAt: null },
    ],
  },
  {
    runId: 'run-b', workflowId: 'wf-b', title: 'Bravo workflow', projectPath: projB, status: 'running',
    createdAt: T, updatedAt: T,
    nodes: [
      { nodeId: 'n1', title: 'Approval step', model: 'zcode::m', status: 'waiting_approval', threadId: 'sess-b1', startedAt: T },
      { nodeId: 'n2', title: 'Next step', model: 'pi::m', status: 'pending', threadId: '', startedAt: null },
    ],
  },
];

let pending = [
  { requestId: 'appr-1', kind: 'approval', agentId: 'sess-b1', summary: 'Run a command', createdAt: '2026-12-11T10:01:00.000Z' },
  { requestId: 'q-1', kind: 'question', agentId: 'sess-solo', summary: 'Which option?', createdAt: '2026-12-11T10:02:00.000Z', questions: [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }] }] },
];
const respondCalls = [];
const sendCalls = [];
const receiptsByClientId = new Map();
let receiptSeq = 0;
const grants = [{ id: 'grant-pre', leftId: 'sess-p2', rightId: 'sess-q2', revokedAt: null }];
const revokedGrants = [];
let grantSeq = 0;
let workflowRunCalls = 0;
let peerAuthorizedList = [];

const participants = new Map();
for (const agent of liveAgents) {
  const isTask = agent.participantId !== agent.agentId;
  participants.set(agent.agentId, {
    agentId: agent.agentId, participantId: agent.participantId, childId: agent.childId,
    sessionId: agent.sessionId, projectPath: agent.workspace, model: agent.model, harness: agent.harness,
    kind: isTask ? 'task' : 'live', parentId: isTask ? 'parent-1' : `live:${agent.agentId}`,
  });
}
participants.set('sess-a1', { agentId: 'sess-a1', participantId: 'task-a1', childId: 'sess-a1', sessionId: 'sess-a1', projectPath: projA, model: 'pi::m1', harness: 'pi', workflowRunId: 'run-a', workflowNodeId: 'n1' });
participants.set('sess-b1', { agentId: 'sess-b1', participantId: 'task-b1', childId: 'sess-b1', sessionId: 'sess-b1', projectPath: projB, model: 'zcode::m', harness: 'zcode', workflowRunId: 'run-b', workflowNodeId: 'n1' });
participants.set('workflow:run-a:n2', { agentId: 'workflow:run-a:n2', participantId: 'workflow:run-a:n2', childId: undefined, sessionId: undefined, projectPath: projA, model: 'claude::m2', harness: 'claude', workflowRunId: 'run-a', workflowNodeId: 'n2' });
participants.set('workflow:run-b:n2', { agentId: 'workflow:run-b:n2', participantId: 'workflow:run-b:n2', childId: undefined, sessionId: undefined, projectPath: projB, model: 'pi::m', harness: 'pi', workflowRunId: 'run-b', workflowNodeId: 'n2' });

function makePort() {
  return {
    workflowRuns: async () => { workflowRunCalls++; return workflowRuns; },
    liveAgents: () => liveAgents,
    pendingInteractions: async () => pending,
    respondInteraction: async (requestId, payload) => {
      respondCalls.push({ requestId, payload });
      pending = pending.filter((item) => item.requestId !== requestId);
      return { ok: true };
    },
    resolveAgent: (agentId) => participants.get(agentId),
    peerAuthorizedAgents: (callerId) => [
      ...peerAuthorizedList,
      ...grants.filter((row) => !row.revokedAt && [row.leftId, row.rightId].includes(callerId))
        .map((row) => ({ sessionId: row.leftId === callerId ? row.rightId : row.leftId, crossGroupGrant: true })),
    ],
    sendMessage: async (input) => {
      const existing = receiptsByClientId.get(input.peerClientRequestId);
      if (existing) return { ...existing, duplicate: true };
      sendCalls.push(input);
      const receipt = { messageId: `peer-msg-${++receiptSeq}`, state: 'queued', deliveryMode: 'mailbox' };
      receiptsByClientId.set(input.peerClientRequestId, receipt);
      return receipt;
    },
    createPeerGrant: (first, second) => {
      const existing = grants.find((g) => !g.revokedAt && ((g.leftId === first && g.rightId === second) || (g.leftId === second && g.rightId === first)));
      if (existing) return { id: existing.id, created: false };
      const grant = { id: `grant-${++grantSeq}`, leftId: first, rightId: second, revokedAt: null };
      grants.push(grant);
      return { id: grant.id, created: true };
    },
    revokePeerGrant: (id) => {
      revokedGrants.push(id);
      const grant = grants.find((g) => g.id === id);
      if (grant) grant.revokedAt = T;
    },
    listPeerGrants: () => grants.filter((g) => !g.revokedAt),
    workflowMessages: () => [
      { id: 'wf-msg-1', from: 'n1', to: 'n2', text: 'handoff artifact from step 1', createdAt: '2026-12-11T10:03:00.000Z' },
      { id: 'wf-msg-2', from: 'n2', to: 'n1', text: 'review note from step 2', createdAt: '2026-12-11T10:04:00.000Z' },
      { id: 'wf-msg-3', from: 'n1', to: 'n2', text: 'follow-up artifact', createdAt: '2026-12-11T10:05:00.000Z' },
    ],
    workflowGeneration: () => 1,
    workflowClosed: () => false,
    peerHistory: () => [],
  };
}

let bus = new AgentBus(dbFile, makePort(), { snapshotTtlMs: 60_000 });

test.after(async () => { await bus.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 90 }); });

test('snapshot projects two workflow runs, solo agents and pending owners in isolation', async () => {
  const snapshot = await bus.snapshot();
  assert.equal(workflowRunCalls, 1);
  await bus.snapshot();
  assert.equal(workflowRunCalls, 1, 'second snapshot inside the TTL reuses the cache');

  const runA = snapshot.groups.find((g) => g.groupId === 'workflow:run-a');
  const runB = snapshot.groups.find((g) => g.groupId === 'workflow:run-b');
  assert.ok(runA && runB, 'both parallel runs appear as separate groups');
  assert.deepEqual(runA.steps, { done: 1, total: 6, running: 1, waiting: 1, failed: 2, queued: 0 });
  assert.deepEqual(runA.memberAgentIds, ['sess-a1', 'workflow:run-a:n2'], 'memberAgentIds stays the active/addressable set');
  const a1 = runA.members.find((m) => m.agentId === 'sess-a1');
  assert.equal(a1.status, 'running');
  assert.equal(a1.sessionId, 'sess-a1');
  assert.equal(a1.groupId, 'workflow:run-a');
  const a2 = runA.members.find((m) => m.agentId === 'workflow:run-a:n2');
  assert.ok(a2, 'unstarted node keeps the stable synthetic id');
  assert.equal(a2.sessionId, undefined);
  assert.equal(a2.status, 'waiting_lease');
  const a3 = runA.members.find((m) => m.agentId === 'sess-a3');
  assert.ok(a3, 'completed node is retained in members for visibility');
  assert.equal(a3.terminalState, 'completed');
  assert.equal(a3.status, 'idle', 'terminal status stays wire-compatible; terminalState carries the exact state');
  assert.equal(a3.resultSummary, '第一步已交付');
  assert.deepEqual(a3.changedFiles, ['src/done.ts'], 'changedFiles are workspace-relative and escaping paths dropped');
  assert.deepEqual(a3.files, ['src/done.ts']);
  assert.equal(a3.endedAt, '2026-12-11T10:01:30.000Z');
  assert.equal(a3.durationMs, 90_000);
  assert.equal(runA.memberAgentIds.includes('sess-a3'), false, 'terminal node is not addressable');
  assert.equal(snapshot.soloAgents.some((a) => a.agentId === 'sess-a3'), false, 'terminal node never leaks into solo');
  const a4 = runA.members.find((m) => m.agentId === 'sess-a4');
  assert.equal(a4.terminalState, 'failed');
  assert.equal(a4.status, 'error');
  assert.equal(a4.resultSummary, '编译失败在入口', 'failed node surfaces its error as the bounded summary');
  assert.equal(runA.members.find((m) => m.agentId === 'sess-a5').terminalState, 'interrupted');
  assert.equal(runA.members.find((m) => m.agentId === 'workflow:run-a:n6').terminalState, 'skipped');
  assert.equal(runA.memberAgentIds.length, 2, 'failed/interrupted/skipped nodes are retained but not addressable');
  assert.equal(runB.status, 'waiting_approval');
  const b1 = runB.members.find((m) => m.agentId === 'sess-b1');
  assert.equal(b1.status, 'waiting_approval');
  assert.equal(b1.waitingSince, '2026-12-11T10:01:00.000Z');

  const soloIds = snapshot.soloAgents.map((a) => a.agentId);
  assert.ok(soloIds.includes('sess-solo'));
  assert.ok(!soloIds.includes('sess-a1') && !soloIds.includes('sess-b1'), 'workflow sessions never leak into solo');

  const appr = snapshot.pendingInteractions.find((p) => p.requestId === 'appr-1');
  assert.equal(appr.groupId, 'workflow:run-b');
  assert.equal(appr.projectName, 'project-b');
  const question = snapshot.pendingInteractions.find((p) => p.requestId === 'q-1');
  assert.equal(question.kind, 'question');
  assert.equal(question.groupId, null);
  assert.deepEqual(question.questions, [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }] }]);
  assert.equal(snapshot.counts.pendingInteractions, 2);
  const active = [...snapshot.groups.flatMap((g) => g.members), ...snapshot.soloAgents]
    .filter((a) => a.status === 'running' || a.status === 'waiting_approval' || a.status === 'waiting_lease').length;
  assert.equal(snapshot.counts.running, active);
});

test('roles persist through the human and agent declaration paths', async () => {
  const agent = await bus.setRole('sess-solo', 'reviewer', 'human');
  assert.equal(agent.role, 'reviewer');
  const declared = await bus.declareRole('sess-solo', 'lead');
  assert.equal(declared.agentId, 'sess-solo');
  assert.equal(declared.role, 'lead');
  await assert.rejects(bus.setRole('sess-ghost', 'x'), (e) => e instanceof HuddleError && e.status === 404);
});

test('huddle group creates only missing cross-project grants and messages keep real receipts', async () => {
  const group = await bus.createGroup({ title: 'Cross project', memberAgentIds: ['sess-x', 'sess-y'], requestId: 'create-1', operator: 'human' });
  assert.match(group.groupId, /^huddle:/);
  assert.equal(group.grantIds.length, 1, 'cross-project pair gets one real peer grant');
  const replay = await bus.createGroup({ title: 'Cross project', memberAgentIds: ['sess-y', 'sess-x'], requestId: 'create-1' });
  assert.equal(replay.groupId, group.groupId, 'create replay is idempotent');

  const snapshot = await bus.snapshot(true);
  const x = snapshot.soloAgents.find((a) => a.agentId === 'sess-x') || snapshot.groups.flatMap((g) => g.members).find((a) => a.agentId === 'sess-x');
  assert.equal(x.groupId, group.groupId);
  assert.equal(snapshot.soloAgents.some((a) => a.agentId === 'sess-y'), false);

  // Workflow-running and already-grouped agents cannot join a second group.
  await assert.rejects(bus.createGroup({ title: 'Bad', memberAgentIds: ['sess-a1'] }), /工作流中运行/);
  await assert.rejects(bus.createGroup({ title: 'Bad2', memberAgentIds: ['sess-x'] }), /已属于/);

  const sent = await bus.sendGroupMessage(group.groupId, { toAgentId: 'sess-y', text: 'please confirm', requestId: 'msg-1', operator: 'human' });
  assert.equal(sent.event.kind, 'peer_message');
  assert.equal(sent.event.fromAgentId, null, 'human operator keeps its own identity');
  assert.equal(sent.receipt.state, 'queued');
  assert.ok(sent.receipt.messageId.startsWith('peer-msg-'));
  const agentSent = await bus.sendGroupMessage(group.groupId, { toAgentId: 'sess-y', text: 'from x', requestId: 'msg-2', fromAgentId: 'sess-x' });
  assert.ok(agentSent.event.id);
  assert.equal(sendCalls.at(-1).fromChildId, 'sess-x', 'agent sender resolves from the bound child, never from model input');
  assert.equal(sendCalls.at(-1).toParticipantId, 'sess-y');

  const duplicate = await bus.sendGroupMessage(group.groupId, { toAgentId: 'sess-y', text: 'please confirm', requestId: 'msg-1', operator: 'human' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.event.id, sent.event.id);
  assert.equal(sendCalls.filter((c) => c.requestId === 'msg-1').length, 1, 'replay does not deliver twice');
  await assert.rejects(
    bus.sendGroupMessage(group.groupId, { toAgentId: 'sess-y', text: 'different', requestId: 'msg-1', operator: 'human' }),
    /请求编号已用于/,
  );
  await assert.rejects(
    bus.sendGroupMessage(group.groupId, { toAgentId: 'sess-solo', text: 'outside', requestId: 'msg-3', operator: 'human' }),
    /不在该协作组中/,
  );

  // Cursor pagination over the group timeline.
  // Cursor pagination walks backward: the first page is the latest events,
  // nextCursor is its earliest event, the next page is everything older.
  const page1 = await bus.groupEvents(group.groupId, { limit: 2 });
  assert.equal(page1.events.length, 2);
  assert.deepEqual(page1.events.map((e) => e.id), [sent.event.id, agentSent.event.id], 'first page is the newest events, ascending');
  assert.equal(page1.nextCursor, sent.event.id);
  assert.ok(page1.nextCursor);
  const page2 = await bus.groupEvents(group.groupId, { limit: 100, cursor: page1.nextCursor });
  assert.equal(page2.nextCursor, null, 'second page reaches the group creation event');
  const allIds = [...page1.events, ...page2.events].map((e) => e.id);
  assert.equal(new Set(allIds).size, allIds.length, 'pages do not overlap');
  assert.ok(allIds.includes(sent.event.id));

  // Cross-group handoff access is refused; same-group access works.
  await assert.rejects(bus.readHandoff('sess-solo', sent.event.id), (e) => e.status === 404);
  const handoff = await bus.readHandoff('sess-x', sent.event.id);
  assert.equal(handoff.id, sent.event.id);
  const discovered = await bus.discoverAgents('sess-x');
  assert.deepEqual(discovered.map((a) => a.agentId), ['sess-y']);
  assert.deepEqual(await bus.discoverAgents('sess-solo'), [], 'solo caller discovers nobody');

  // Workflow peer traffic is readable only inside its own run.
  const wfHandoff = await bus.readHandoff('sess-b1', 'wf-msg-1');
  assert.equal(wfHandoff.groupId, 'workflow:run-b');
  assert.equal(wfHandoff.toAgentId, 'workflow:run-b:n2');
  await assert.rejects(bus.readHandoff('sess-x', 'wf-msg-1'), (e) => e.status === 404);

  // Patch: adding P (same project as X, cross with Y) creates one new grant;
  // repeating the same patch creates none.
  const grantCountBefore = grants.filter((g) => !g.revokedAt).length;
  const patched = await bus.patchMembers(group.groupId, { add: ['sess-p'] }, 'human');
  assert.deepEqual([...patched.memberAgentIds].sort(), ['sess-p', 'sess-x', 'sess-y']);
  const patchedAgain = await bus.patchMembers(group.groupId, { add: ['sess-p'] }, 'human');
  assert.equal(patchedAgain.memberAgentIds.length, 3);
  const grantCountAfterAdds = grants.filter((g) => !g.revokedAt).length;
  assert.equal(grantCountAfterAdds, grantCountBefore + 1, 'only the P-Y cross-project pair needed a new grant');

  // Removing Y revokes only the group-owned grants touching Y.
  const ownedXY = group.grantIds[0];
  await bus.patchMembers(group.groupId, { remove: ['sess-y'] }, 'human');
  assert.ok(revokedGrants.includes(ownedXY), 'group-owned grant revoked on removal');
  assert.ok(!revokedGrants.includes('grant-pre'), 'pre-existing grant is never touched');

  // Dissolve is idempotent and leaves the independent grant alone.
  assert.deepEqual(await bus.dissolveGroup(group.groupId, 'human'), { ok: true, groupId: group.groupId });
  assert.deepEqual(await bus.dissolveGroup(group.groupId, 'human'), { ok: true, groupId: group.groupId });
  assert.ok(!revokedGrants.includes('grant-pre'));
  const afterDissolve = await bus.snapshot(true);
  assert.equal(afterDissolve.groups.some((g) => g.groupId === group.groupId), false);
});

test('pre-existing cross-project grant is linked but never revoked by dissolution', async () => {
  const group = await bus.createGroup({ title: 'Pre-granted', memberAgentIds: ['sess-p2', 'sess-q2'], operator: 'human' });
  assert.deepEqual(group.grantIds, ['grant-pre']);
  await bus.dissolveGroup(group.groupId, 'human');
  assert.ok(!revokedGrants.includes('grant-pre'), 'independent authorization survives group dissolution');
  assert.equal(grants.find((g) => g.id === 'grant-pre').revokedAt, null);
});

test('pending interactions respond through the original host port exactly once', async () => {
  assert.deepEqual(await bus.respondInteraction('appr-1', { decision: 'accept' }), { ok: true, requestId: 'appr-1' });
  assert.deepEqual(respondCalls, [{ requestId: 'appr-1', payload: { decision: 'accept' } }]);
  await assert.rejects(bus.respondInteraction('appr-1', { decision: 'accept' }), (e) => e.status === 404);
  await assert.rejects(bus.respondInteraction('q-1', { decision: 'accept', answers: {} }), (e) => e.status === 400);
  const snapshot = await bus.snapshot(true);
  assert.equal(snapshot.pendingInteractions.some((p) => p.requestId === 'appr-1'), false);
});

test('huddle rooms and roles survive a service restart over the same file', async () => {
  const group = await bus.createGroup({ title: 'Persistent', memberAgentIds: ['sess-pa', 'sess-pb'], operator: 'human' });
  await bus.setRole('sess-pa', 'keeper', 'human');
  await bus.close();
  bus = new AgentBus(dbFile, makePort(), { snapshotTtlMs: 60_000 });
  const snapshot = await bus.snapshot(true);
  const restored = snapshot.groups.find((g) => g.groupId === group.groupId);
  assert.ok(restored, 'group recovered after restart');
  assert.deepEqual([...restored.memberAgentIds].sort(), ['sess-pa', 'sess-pb']);
  assert.equal(restored.members.find((m) => m.agentId === 'sess-pa').role, 'keeper');
});

// Rows an ordinary agent's peerSend writes directly into peer_messages,
// bypassing sendGroupMessage. The group timeline must surface them under
// the same membership/grant checks Huddle applies to its own events.
function seedPeer(row) {
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS peer_messages(id TEXT PRIMARY KEY,senderTaskId TEXT,targetTaskId TEXT,text TEXT,createdAt TEXT,grantId TEXT,state TEXT)`);
    db.prepare('INSERT OR REPLACE INTO peer_messages(id,senderTaskId,targetTaskId,text,createdAt,grantId,state) VALUES(?,?,?,?,?,?,?)')
      .run(row.id, row.sender, row.target, row.text, row.createdAt, row.grantId ?? null, row.state ?? 'queued');
  } finally { db.close(); }
}

test('direct peerSend receipts join only their own group timeline, within membership and grant scope', async () => {
  const groupA = await bus.createGroup({ title: 'Peer A', memberAgentIds: ['sess-m1', 'sess-m2'], operator: 'human' });
  const groupB = await bus.createGroup({ title: 'Peer B', memberAgentIds: ['sess-m3', 'sess-m4'], operator: 'human' });
  const now = new Date().toISOString();
  seedPeer({ id: 'peer-a-1', sender: 'sess-m1', target: 'sess-m2', text: 'A hello', createdAt: now });
  seedPeer({ id: 'peer-b-1', sender: 'sess-m3', target: 'sess-m4', text: 'B hello', createdAt: now });
  seedPeer({ id: 'peer-a-old', sender: 'sess-m1', target: 'sess-m2', text: 'before join', createdAt: '2000-01-01T00:00:00.000Z', state: 'delivered' });
  seedPeer({ id: 'peer-a-out', sender: 'sess-m1', target: 'sess-solo', text: 'outsider', createdAt: now });
  seedPeer({ id: 'peer-a-badgrant', sender: 'sess-m1', target: 'sess-m2', text: 'unlinked grant', createdAt: now, grantId: 'grant-nope' });

  const eventsA = (await bus.groupEvents(groupA.groupId, { limit: 100 })).events;
  const idsA = eventsA.map((e) => e.id);
  assert.ok(idsA.includes('peer-a-1'), 'real peerSend receipt shows in the sender group timeline');
  assert.ok(!idsA.includes('peer-b-1'), 'other group peer traffic never mixes in');
  assert.ok(!idsA.includes('peer-a-old'), 'pre-join messages stay out');
  assert.ok(!idsA.includes('peer-a-out'), 'messages to non-members stay out');
  assert.ok(!idsA.includes('peer-a-badgrant'), 'rows under grants the group never linked stay out');
  const peerEvent = eventsA.find((e) => e.id === 'peer-a-1');
  assert.equal(peerEvent.fromAgentId, 'sess-m1');
  assert.equal(peerEvent.toAgentId, 'sess-m2');

  const eventsB = (await bus.groupEvents(groupB.groupId, { limit: 100 })).events;
  assert.ok(eventsB.some((e) => e.id === 'peer-b-1'));
  assert.ok(!eventsB.some((e) => e.id === 'peer-a-1'));

  // A Huddle-sent message is already a timeline event carrying the peer
  // receipt id; seeding the underlying peer row must not duplicate it.
  const sent = await bus.sendGroupMessage(groupA.groupId, { toAgentId: 'sess-m2', text: 'mirrored', requestId: 'peer-mirror-1', fromAgentId: 'sess-m1' });
  seedPeer({ id: sent.receipt.messageId, sender: 'sess-m1', target: 'sess-m2', text: 'mirrored', createdAt: new Date().toISOString() });
  const afterMirror = (await bus.groupEvents(groupA.groupId, { limit: 100 })).events;
  assert.equal(afterMirror.filter((e) => e.id === sent.event.id).length, 1);
  assert.equal(afterMirror.filter((e) => e.id === sent.receipt.messageId).length, 0, 'mirrored peer row is represented once by its timeline event');

  // After a member leaves, later peer rows for that pair leave the timeline,
  // while rows from while they were a member remain.
  await bus.patchMembers(groupA.groupId, { remove: ['sess-m2'] }, 'human');
  seedPeer({ id: 'peer-a-after-leave', sender: 'sess-m1', target: 'sess-m2', text: 'after leave', createdAt: '2099-01-01T00:00:00.000Z' });
  const afterLeave = (await bus.groupEvents(groupA.groupId, { limit: 100 })).events;
  assert.ok(!afterLeave.some((e) => e.id === 'peer-a-after-leave'));
  assert.ok(afterLeave.some((e) => e.id === 'peer-a-1'));
});

test('groupEvents defaults to the latest page and walks backward over 1000 events without repeats or gaps', async () => {
  const group = await bus.createGroup({ title: 'Big room', memberAgentIds: ['sess-big1', 'sess-big2'], operator: 'human' });
  const db = new DatabaseSync(dbFile);
  try {
    const insert = db.prepare('INSERT INTO huddle_events(id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    for (let i = 1; i <= 1005; i++) {
      const at = new Date(Date.UTC(2099, 0, 1) + i * 1000).toISOString();
      insert.run(`evt-big-${String(i).padStart(4, '0')}`, group.groupId, 'status', 'human', null, `seed ${i}`, 1, null, null, at);
    }
    db.exec('COMMIT');
  } finally { db.close(); }

  const first = await bus.groupEvents(group.groupId, { limit: 50 });
  assert.equal(first.events.length, 50);
  assert.equal(first.events[0].id, 'evt-big-0956', 'default page is the newest 50, not the oldest');
  assert.equal(first.events.at(-1).id, 'evt-big-1005');
  assert.equal(first.nextCursor, 'evt-big-0956');

  const collected = [...first.events.map((e) => e.id)];
  let cursor = first.nextCursor;
  let pages = 1;
  while (cursor) {
    const page = await bus.groupEvents(group.groupId, { limit: 50, cursor });
    assert.ok(page.events.every((e, i, arr) => i === 0 || arr[i - 1].createdAt <= e.createdAt), 'each page stays chronological');
    collected.push(...page.events.map((e) => e.id));
    cursor = page.nextCursor;
    pages++;
    assert.ok(pages < 40, 'paging terminates');
  }
  assert.equal(new Set(collected).size, collected.length, 'no event repeats across pages');
  assert.equal(collected.length, 1006, 'every seeded event plus the creation status is reached exactly once');
  for (let i = 1; i <= 1005; i++) assert.ok(collected.includes(`evt-big-${String(i).padStart(4, '0')}`), `evt-big-${i} present`);
});

test('workflow peer events page newest-first with the same cursor rule', async () => {
  const first = await bus.groupEvents('workflow:run-b', { limit: 2 });
  assert.deepEqual(first.events.map((e) => e.id), ['wf-msg-2', 'wf-msg-3']);
  assert.equal(first.nextCursor, 'wf-msg-2');
  const second = await bus.groupEvents('workflow:run-b', { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.events.map((e) => e.id), ['wf-msg-1']);
  assert.equal(second.nextCursor, null);
  await assert.rejects(bus.groupEvents('workflow:run-b', { cursor: 'evt-missing' }), (e) => e.status === 400);
});

test('concurrent snapshot callers share a single build per generation', async () => {
  await bus.snapshot(true);
  const before = workflowRunCalls;
  await Promise.all([bus.snapshot(true), bus.snapshot(true), bus.snapshot(true), bus.snapshot()]);
  assert.equal(workflowRunCalls - before, 1, 'parallel force snapshots coalesce into one build');
});

test('HTTP routes enforce admin identity, peer proof and server-side actors', async () => {
  const app = Fastify();
  app.addHook('preHandler', async (request, reply) => {
    if (request.url.startsWith('/api/')) {
      request.gatewayIdentity = testIdentity(request);
    }
  });
  registerHuddleRoutes(app, {
    bus,
    visibleMembers:async()=>id=>id==='sess-solo'?{title:'Solo'}:undefined,
    assertCrossHarnessLocal: (request) => {
      if (request.headers['x-test-local'] !== '1') throw new Error('local only');
    },
    assertPeerSession: async (request, reply, childId) => {
      if (request.headers['x-peer-proof'] === `proof:${childId}`) return true;
      reply.code(403).send({ error: '缺少有效的会话证明' });
      return false;
    },
  });
  test.after(async () => { await app.close(); });

  const denied = await app.inject('/api/console-management/huddle/state');
  assert.equal(denied.statusCode, 403, 'non-admin cannot read the full snapshot');
  const state = await app.inject({ url: '/api/console-management/huddle/state', headers: { 'x-test-admin': '1' } });
  assert.equal(state.statusCode, 200);
  const mobile=await app.inject({url:'/api/console-management/huddle/state?view=members',headers:{'x-test-device':'1'}});
  assert.equal(mobile.statusCode,200);
  const view=mobile.json(), visible=[...view.soloAgents,...view.groups.flatMap(g=>g.members)];
  assert.deepEqual(visible.map(row=>row.sessionId),['sess-solo']);
  assert(!('counts' in view));
  for(const key of ['externalMail','workspace','initiator','recentActivities'])assert(!(key in visible[0]));
  assert.equal(visible[0].currentTask,'Solo','visible device members retain the task label used by Android');
  const stateBody = state.json();
  assert.ok(Array.isArray(stateBody.groups) && stateBody.counts.pendingInteractions >= 0);

  const created = await app.inject({
    method: 'POST', url: '/api/console-management/huddle/groups',
    headers: { 'x-test-admin': '1' },
    payload: { title: 'Route group', memberAgentIds: ['sess-r1', 'sess-r2'], requestId: 'route-create-1' },
  });
  assert.equal(created.statusCode, 201);
  const routeGroupId = created.json().group.groupId;

  const invalidMember = await app.inject({
    method: 'POST', url: '/api/console-management/huddle/groups',
    headers: { 'x-test-admin': '1' },
    payload: { title: 'Bad', memberAgentIds: ['sess-b1'] },
  });
  assert.equal(invalidMember.statusCode, 400, 'workflow-running agent cannot be moved into a Huddle over HTTP');

  const sent = await app.inject({
    method: 'POST', url: `/api/console-management/huddle/groups/${routeGroupId}/message`,
    headers: { 'x-test-admin': '1' },
    payload: { toAgentId: 'sess-r2', text: 'route hello', requestId: 'route-msg-1' },
  });
  assert.equal(sent.statusCode, 202);
  assert.equal(sent.json().receipt.state, 'queued');
  const sentEventId = sent.json().event.id;
  const replayed = await app.inject({
    method: 'POST', url: `/api/console-management/huddle/groups/${routeGroupId}/message`,
    headers: { 'x-test-admin': '1' },
    payload: { toAgentId: 'sess-r2', text: 'route hello', requestId: 'route-msg-1' },
  });
  assert.equal(replayed.statusCode, 200);
  assert.equal(replayed.json().duplicate, true);
  assert.equal(replayed.json().event.id, sentEventId);

  const role = await app.inject({
    method: 'POST', url: '/api/console-management/huddle/agents/sess-r1/role',
    headers: { 'x-test-admin': '1' },
    payload: { role: 'driver' },
  });
  assert.equal(role.statusCode, 200);
  assert.equal(role.json().agent.role, 'driver');

  // Internal MCP surface: proof is required and a model-supplied actor is rejected.
  const noProof = await app.inject({
    method: 'POST', url: '/api/cross-harness/huddle/discover-agents',
    headers: { 'x-test-local': '1' },
    payload: { childId: 'sess-r1' },
  });
  assert.equal(noProof.statusCode, 403);
  const forgedActor = await app.inject({
    method: 'POST', url: '/api/cross-harness/huddle/discover-agents',
    headers: { 'x-test-local': '1', 'x-peer-proof': 'proof:sess-r1' },
    payload: { childId: 'sess-r1', actor: 'sess-r2' },
  });
  assert.equal(forgedActor.statusCode, 400, 'model-supplied actor field is rejected, never trusted');
  const discovered = await app.inject({
    method: 'POST', url: '/api/cross-harness/huddle/discover-agents',
    headers: { 'x-test-local': '1', 'x-peer-proof': 'proof:sess-r1' },
    payload: { childId: 'sess-r1' },
  });
  assert.equal(discovered.statusCode, 200);
  assert.deepEqual(discovered.json().agents.map((a) => a.agentId), ['sess-r2']);
  const declared = await app.inject({
    method: 'POST', url: '/api/cross-harness/huddle/declare-role',
    headers: { 'x-test-local': '1', 'x-peer-proof': 'proof:sess-r2' },
    payload: { childId: 'sess-r2', role: 'checker' },
  });
  assert.equal(declared.statusCode, 200);
  assert.equal(declared.json().agent.agentId, 'sess-r2', 'declared role binds to the proven caller, not to body input');
  assert.equal(declared.json().agent.role, 'checker');
  const handoff = await app.inject({
    method: 'POST', url: '/api/cross-harness/huddle/read-handoff',
    headers: { 'x-test-local': '1', 'x-peer-proof': 'proof:sess-r2' },
    payload: { childId: 'sess-r2', handoffId: sentEventId },
  });
  assert.equal(handoff.statusCode, 200);
  assert.equal(handoff.json().handoff.id, sentEventId);
  const unknownAction = await app.inject({
    method: 'POST', url: '/api/cross-harness/huddle/send-anything',
    headers: { 'x-test-local': '1', 'x-peer-proof': 'proof:sess-r2' },
    payload: { childId: 'sess-r2' },
  });
  assert.equal(unknownAction.statusCode, 404);

  const respond = await app.inject({
    method: 'POST', url: '/api/console-management/huddle/interactions/q-1/respond',
    headers: { 'x-test-admin': '1' },
    payload: { answers: { q1: { answers: ['A'] } } },
  });
  assert.equal(respond.statusCode, 200);

  const dissolved = await app.inject({
    method: 'DELETE', url: `/api/console-management/huddle/groups/${routeGroupId}`,
    headers: { 'x-test-admin': '1' },
  });
  assert.equal(dissolved.statusCode, 200);
  const dissolvedAgain = await app.inject({
    method: 'DELETE', url: `/api/console-management/huddle/groups/${routeGroupId}`,
    headers: { 'x-test-admin': '1' },
  });
  assert.equal(dissolvedAgain.statusCode, 200, 'dissolve replay is idempotent');
});

test('concrete huddle routes win over the console-management wildcard', async () => {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    if (request.url.startsWith('/api/')) request.gatewayIdentity = testIdentity(request);
  });
  const webDirectory = mkdtempSync(path.join(tmpdir(), 'huddle-web-'));
  test.after(() => rmSync(webDirectory, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(webDirectory, 'index.html'), '<html><head></head><body></body></html>');
  registerConsoleManagement(app, { webDirectory, client: { managementRequest: async () => ({ forwarded: true }) } });
  registerHuddleRoutes(app, { bus, assertCrossHarnessLocal: () => {}, assertPeerSession: async () => true });
  test.after(async () => { await app.close(); });
  const state = await app.inject({ url: '/api/console-management/huddle/state', headers: { 'x-test-admin': '1' } });
  assert.equal(state.statusCode, 200);
  const body = state.json();
  assert.ok(Array.isArray(body.groups) && Array.isArray(body.soloAgents), 'huddle handler, not the wildcard forwarder, answered');
  assert.equal(body.forwarded, undefined);
  const patched = await app.inject({
    method: 'PATCH', url: '/api/console-management/huddle/groups/huddle:missing/members',
    headers: { 'x-test-admin': '1' }, payload: { add: ['sess-solo'] },
  });
  assert.equal(patched.statusCode, 404, 'PATCH reaches the huddle handler (unknown group), not a wildcard 404 body');
  assert.match(patched.body, /协作组不存在/);
});

test('SSE defers invalidations under backpressure and detaches on disconnect',async()=>{
  const app=Fastify();
  let raw,notify,reads=0,removed=0,blocked=false;
  app.addHook('preHandler',async(request,reply)=>{
    request.gatewayIdentity=testIdentity(request);
    raw=reply.raw;
    Object.defineProperty(raw,'writableNeedDrain',{configurable:true,get:()=>blocked});
  });
  registerHuddleRoutes(app,{
    bus:{subscribe(fn){notify=fn;return ()=>removed++;},async snapshot(){return {revision:++reads};}},
    assertCrossHarnessLocal:()=>{},assertPeerSession:async()=>true,
  });
  const address=await app.listen({port:0,host:'127.0.0.1'});
  const controller=new AbortController();
  try{
    const response=await fetch(address+'/api/console-management/huddle/stream',{headers:{'x-test-admin':'1'},signal:controller.signal});
    const reader=response.body.getReader();
    await reader.read();
    blocked=true;
    notify();notify();
    await new Promise(resolve=>setTimeout(resolve,1100));
    assert.equal(reads,1);
    blocked=false;
    raw.emit('drain');
    const timeout=setTimeout(()=>controller.abort(),3000);
    try{assert.match(new TextDecoder().decode((await reader.read()).value),/"revision":2/);}
    finally{clearTimeout(timeout);}
    const closed=new Promise(resolve=>raw.once('close',resolve));
    controller.abort();
    await closed;
    assert.equal(removed,1);
    assert.equal(raw.listenerCount('drain'),0);
  }finally{controller.abort();await app.close();}
});

test('SSE retries a failed initial snapshot and shares one frame across encodings',async()=>{
  const app=Fastify();
  let attempts=0,serializations=0;
  const snapshot={revision:1,toJSON(){serializations++;return {revision:this.revision};}};
  app.addHook('preHandler',async request=>{request.gatewayIdentity=testIdentity(request);});
  registerHuddleRoutes(app,{
    bus:{subscribe:()=>()=>{},async snapshot(){if(++attempts===1)throw Error('transient');return snapshot;}},
    assertCrossHarnessLocal:()=>{},assertPeerSession:async()=>true,
  });
  const address=await app.listen({port:0,host:'127.0.0.1'});
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),5000);
  try{
    await Promise.all(['identity','gzip'].map(async encoding=>{
      const response=await fetch(address+'/api/console-management/huddle/stream',{
        headers:{'x-test-admin':'1','accept-encoding':encoding},signal:controller.signal,
      });
      assert.equal(response.headers.get('content-encoding')??'identity',encoding);
      const reader=response.body.getReader();
      let frame='';
      while(!frame.includes('\n\n')){
        const chunk=await reader.read();
        assert(!chunk.done);
        frame+=new TextDecoder().decode(chunk.value);
      }
      assert.equal(frame,'data: {"revision":1}\n\n');
    }));
    assert.equal(attempts,3);
    assert.equal(serializations,1);
  }finally{clearTimeout(timeout);controller.abort();await app.close();}
});

test('SSE stream sends an initial snapshot and unbinds on close', async () => {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    if (request.url.startsWith('/api/')) request.gatewayIdentity = testIdentity(request);
  });
  registerHuddleRoutes(app, {
    bus,
    assertCrossHarnessLocal: () => {},
    assertPeerSession: async () => true,
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const controller = new AbortController();
    const response = await fetch(`${address}/api/console-management/huddle/stream`, {
      headers: { 'x-test-admin': '1' },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    const reader = response.body.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('stream timeout')), 3000)),
    ]);
    const text = new TextDecoder().decode(first.value);
    assert.match(text, /"revision"/);
    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await app.close();
  }
});

const findAgent = (snapshot, agentId) =>
  snapshot.soloAgents.find((a) => a.agentId === agentId) ||
  snapshot.groups.flatMap((g) => g.members).find((a) => a.agentId === agentId);

test('snapshot carries name/effort/initiator provenance and hot activity/files without raw detail', async () => {
  const at = (seconds) => `2026-12-11T10:00:${seconds}.000Z`;
  bus.noteGatewayEvent({ type: 'tool.started', threadId: 'sess-task', itemId: 'call-1', turnId: 'turn-1', toolName: 'read', title: '读取文件', detail: `SECRET-DETAIL-XYZ ${projA}\\secret.txt`, createdAt: at('10') });
  let snapshot = await bus.snapshot(true);
  let task = findAgent(snapshot, 'sess-task');
  assert.equal(task.name, 'TaskChild');
  assert.equal(task.effort, 'high');
  assert.equal(task.currentTask, 'TaskChild', 'intent/title stays separate from live tool activity');
  assert.deepEqual(task.activity, { kind: 'read', label: '读取文件', status: 'running', updatedAt: at('10') });
  assert.deepEqual(task.initiator, { kind: 'session', label: '家长标题', sessionId: 'parent-1', agentId: 'parent-1', harness: 'pi' });
  assert.ok(!JSON.stringify(task).includes('SECRET-DETAIL-XYZ'), 'raw tool detail never reaches the snapshot');
  assert.equal(task.files, undefined);

  bus.noteGatewayEvent({
    type: 'file.changed', threadId: 'sess-task', turnId: 'turn-1', createdAt: at('11'),
    files: [`${projA}/src/a.ts`, `${projB}/b.ts`, 'src/rel.ts', '../escape.ts', `${projA}\\src\\b.ts`],
  });
  snapshot = await bus.snapshot(true);
  task = findAgent(snapshot, 'sess-task');
  assert.deepEqual(task.files, ['src/a.ts', 'src/rel.ts', 'src/b.ts'], 'only project-internal relativized paths, bounded and deduped');
  assert.ok(!JSON.stringify(task.files).includes(projA), 'no absolute paths in files');

  bus.noteGatewayEvent({ type: 'tool.completed', threadId: 'sess-task', itemId: 'call-1', turnId: 'turn-1', status: 'ok' });
  bus.noteGatewayEvent({ type: 'tool.started', threadId: 'sess-task', itemId: 'call-2', turnId: 'turn-1', toolName: 'read', title: `查看 ${projA}/src/secret.ts 内容`, createdAt: at('12') });
  snapshot = await bus.snapshot(true);
  task = findAgent(snapshot, 'sess-task');
  assert.equal(task.activity.status, 'running');
  assert.equal(task.activity.label, '读取文件', 'activity uses the known operation, never tool-supplied titles');

  bus.noteGatewayEvent({ type: 'tool.completed', threadId: 'sess-task', itemId: 'call-2', turnId: 'turn-1', status: 'ok', title: `查看 ${projA}/src/secret.ts 内容`, createdAt: at('13') });
  snapshot = await bus.snapshot(true);
  task = findAgent(snapshot, 'sess-task');
  assert.equal(task.activity.status, 'ok', 'completed tool is no longer shown as running');

  bus.noteGatewayEvent({ type: 'tool.started', threadId: 'sess-task', itemId: 'call-3', turnId: 'turn-1', toolName: 'read', title: '再次读取', createdAt: at('14') });
  bus.noteGatewayEvent({ type: 'turn.completed', threadId: 'sess-task', turnId: 'turn-1', status: 'completed', createdAt: at('15') });
  snapshot = await bus.snapshot(true);
  task = findAgent(snapshot, 'sess-task');
  assert.equal(task.activity.status, 'completed', 'turn completion clears a still-running tool label');
  assert.equal(task.activity.label, '回合完成');

  // Provenance fixtures: native subagent, remote MCP, independent chat, workflow.
  const native = findAgent(snapshot, 'sess-native');
  assert.deepEqual(native.initiator, { kind: 'session', label: 'P 会话', sessionId: 'sess-p', agentId: 'sess-p', harness: 'codex' });
  assert.equal(native.effort, 'medium');
  const remote = findAgent(snapshot, 'sess-remote');
  assert.deepEqual(remote.initiator, { kind: 'remote_mcp', label: '远程 MCP' });
  assert.ok(!JSON.stringify(remote).includes('gemini-remote'), 'remote parent binding id never leaks');
  assert.deepEqual(findAgent(snapshot, 'sess-solo').initiator, { kind: 'unknown', label: '独立会话' });

  bus.noteGatewayEvent({ type: 'thinking.level', threadId: 'sess-solo', level: 'xhigh', createdAt: at('16') });
  bus.noteGatewayEvent({ type: 'model.changed', threadId: 'sess-native', toModel: 'gpt-fixture-new', toEffort: 'high', createdAt: at('16') });
  bus.noteGatewayEvent({ type: 'tool.started', threadId: 'sess-a1', itemId: 'wf-call-1', toolName: 'exec', title: '运行测试', createdAt: at('17') });
  snapshot = await bus.snapshot(true);
  assert.equal(findAgent(snapshot, 'sess-solo').effort, 'xhigh', 'hot thinking level supplies effort when the source has none');
  assert.equal(findAgent(snapshot, 'sess-native').model, 'gpt-fixture-new');
  assert.equal(findAgent(snapshot, 'sess-native').effort, 'high', 'a live change supersedes the initial model settings');
  const a1 = findAgent(snapshot, 'sess-a1');
  assert.equal(a1.name, 'First step');
  assert.equal(a1.currentTask, 'First step');
  assert.deepEqual(a1.initiator, { kind: 'workflow', label: 'Alpha workflow' });
  assert.equal(a1.activity.status, 'running');
  bus.noteGatewayEvent({ type: 'tool.completed', threadId: 'sess-a1', itemId: 'wf-call-1', status: 'ok', title: '运行测试', createdAt: at('18') });
  snapshot = await bus.snapshot(true);
  assert.equal(findAgent(snapshot, 'sess-a1').activity.status, 'ok');
});

test('discoverAgents isolates two groups and zero-group callers; peer-authorized widening strips out-of-group initiator ids', async () => {
  const groupOne = await bus.createGroup({ title: 'Iso one', memberAgentIds: ['sess-x', 'sess-y'], operator: 'human' });
  const groupTwo = await bus.createGroup({ title: 'Iso two', memberAgentIds: ['sess-m2', 'sess-p'], operator: 'human' });
  assert.ok(groupTwo.groupId);

  assert.deepEqual((await bus.discoverAgents('sess-x')).map((a) => a.agentId), ['sess-y'], 'group member discovers only its own group');
  assert.deepEqual(await bus.discoverAgents('sess-solo'), [], 'zero-group caller without peer authorization discovers nobody');
  const xView = await bus.discoverAgents('sess-x');
  const xJson = JSON.stringify(xView);
  assert.ok(!xJson.includes('sess-m2') && !xJson.includes('sess-p') && !xJson.includes('sess-task'), 'other group agents and their details stay out');

  peerAuthorizedList = [{ agentId: 'sess-task', sessionId: 'sess-task' }];
  try {
    assert.deepEqual(await bus.discoverAgents('sess-solo'), [], 'same-project addressability alone keeps temporary tasks private');
    peerAuthorizedList[0].crossGroupGrant = true;
    const widened = await bus.discoverAgents('sess-solo');
    assert.deepEqual(widened.map((a) => a.agentId), ['sess-task'], 'existing peer authorization widens discovery without a group');
    const node = widened[0];
    assert.equal(node.sessionId, 'sess-task', 'discovered node carries the actually addressable session id');
    assert.ok(participants.get(node.sessionId), 'addressable id resolves through the existing participant path');
    assert.equal(node.activity.kind, 'turn', 'peer-authorized members see current activity');
    assert.deepEqual(node.files, ['src/a.ts', 'src/rel.ts', 'src/b.ts']);
    assert.deepEqual(node.initiator, { kind: 'session', label: '父会话' }, 'out-of-group initiator id is stripped to a generic label');
    assert.ok(!JSON.stringify(node).includes('parent-1'), 'parent session id/title of a foreign initiator stays out');
  } finally {
    peerAuthorizedList = [];
  }
  assert.deepEqual(await bus.discoverAgents('sess-solo'), [], 'widening ends with the peer authorization');

  peerAuthorizedList = [{ sessionId: 'sess-b1' }, { agentId: 'workflow:run-a:n2' }];
  try {
    assert.deepEqual(await bus.discoverAgents('sess-a1'), [], 'an unrelated workflow and a node without a session are not recipients');
  } finally {
    peerAuthorizedList = [];
  }

  // Seeing the addressable id is not the send authorization: inside its own
  // group the same id sends through the real receipt path.
  const sent = await bus.sendGroupMessage(groupOne.groupId, { toAgentId: 'sess-y', text: 'iso hello', requestId: 'iso-msg-1', fromAgentId: 'sess-x' });
  assert.equal(sent.receipt.state, 'queued');
  assert.equal(sendCalls.at(-1).toParticipantId, 'sess-y');
  await assert.rejects(
    bus.sendGroupMessage(groupOne.groupId, { toAgentId: 'sess-m2', text: 'cross group', requestId: 'iso-msg-2', fromAgentId: 'sess-x' }),
    /不在该协作组中/,
    'a discovered-visibility boundary still blocks cross-group sends at the group layer',
  );
});

test('interleaved tools, stale turns and terminal status stay tied to the active round', async () => {
  const threadId = 'sess-r1';
  const note = (type, second, fields = {}) => bus.noteGatewayEvent({
    threadId, type, createdAt: `2026-12-11T10:10:${second}.000Z`, ...fields,
  });
  const current = async () => findAgent(await bus.snapshot(true), threadId);
  note('turn.started', '01', { turnId: 'turn-1' });
  note('tool.started', '02', { turnId: 'turn-1', itemId: 'a', toolName: 'read' });
  note('tool.started', '03', { turnId: 'turn-1', itemId: 'b', toolKind: 'commandExecution', title: 'curl SECRET_TOKEN' });
  note('tool.completed', '04', { turnId: 'turn-1', itemId: 'a', status: 'ok' });
  assert.deepEqual((await current()).activity, {
    kind: 'exec', label: '运行命令', status: 'running', updatedAt: '2026-12-11T10:10:03.000Z',
  });

  note('tool.started', '05', { turnId: 'turn-1', itemId: 'c', toolName: 'edit' });
  note('tool.completed', '06', { turnId: 'turn-1', itemId: 'c', status: 'ok' });
  assert.equal((await current()).activity.kind, 'exec', 'the older running tool becomes visible again');
  note('turn.started', '07', { turnId: 'turn-2' });
  note('tool.completed', '08', { turnId: 'turn-1', itemId: 'b', status: 'ok' });
  note('turn.completed', '09', { turnId: 'turn-1', status: 'completed' });
  const active = await current();
  assert.equal(active.startedAt, '2026-12-11T10:10:07.000Z');
  assert.equal(active.activity.label, '处理中');
  note('turn.completed', '10', { turnId: 'turn-2', status: 'interrupted' });
  assert.equal((await current()).activity.status, 'cancelled');
  note('turn.started', '11', { turnId: 'turn-3' });
  note('turn.completed', '12', { turnId: 'turn-3', status: 'failed' });
  assert.equal((await current()).activity.label, '回合出错');
});

test('phased commentary updates doing without prefix and ACP toolKind/detail expose safe file basename', async () => {
  const threadId = 'sess-r1';
  const note = (type, second, fields = {}) => bus.noteGatewayEvent({
    threadId, type, createdAt: `2026-12-11T10:20:${second}.000Z`, ...fields,
  });
  note('turn.started', '01', { turnId: 't1' });
  note('message.delta', '02', { turnId: 't1', phase: 'commentary', text: '正在核对 usage.ts 的上下文窗口估算逻辑', textComplete: true });
  let cur = findAgent(await bus.snapshot(true), threadId);
  assert.equal(cur.doing, '正在核对 usage.ts 的上下文窗口估算逻辑');
  assert.equal(cur.doingSource, 'commentary');

  note('message.delta', '03', { turnId: 't1', phase: 'commentary', text: 'Bearer sk-1234567890abcdef', textComplete: true });
  cur = findAgent(await bus.snapshot(true), threadId);
  assert.equal(cur.doing, '正在核对 usage.ts 的上下文窗口估算逻辑', 'unsafe commentary is rejected');

  note('tool.started', '04', {
    turnId: 't1', itemId: 'r1', toolName: 'Read file', toolKind: 'read',
    detail: JSON.stringify({ Path: 'F:/repo/server/src/routes/usage.ts' }),
  });
  cur = findAgent(await bus.snapshot(true), threadId);
  assert.equal(cur.activity.label, '读取文件 usage.ts');
  assert.equal(cur.activity.kind, 'read');

  note('tool.started', '05', {
    turnId: 't1', itemId: 'e1', toolName: 'Run command', toolKind: 'execute',
    detail: JSON.stringify({ CommandLine: 'curl https://example.com?token=SECRET' }),
  });
  cur = findAgent(await bus.snapshot(true), threadId);
  assert.equal(cur.activity.label, '运行命令', 'exec tools never leak command lines');

  note('tool.started', '06', {
    turnId: 't1', itemId: 'e2', toolName: 'Run command', toolKind: 'execute',
    detail: JSON.stringify({ CommandLine: 'node test.mjs', toolSummary: '运行 Hive 单测' }),
  });
  cur = findAgent(await bus.snapshot(true), threadId);
  assert.equal(cur.activity.label, '运行命令 · 运行 Hive 单测', 'safe toolSummary enriches activity label');

  note('tool.started', '07', {
    turnId: 't1', itemId: 'e3', toolName: 'Run command', toolKind: 'execute',
    detail: JSON.stringify({ CommandLine: 'curl x', toolSummary: 'curl https://example.com?token=SECRET' }),
  });
  cur = findAgent(await bus.snapshot(true), threadId);
  assert.equal(cur.activity.label, '运行命令', 'unsafe toolSummary is rejected');
});

test('batch groups share the workflow topology: solo dedup, dependencies, terminal cap, leases/artifacts, agent actions', async (t) => {
  const scope = batchScopeKey('batch-1');
  const leases = new WriteLeaseRegistry();
  const held = leases.acquire({ scopeKey: scope, holderTaskId: 'task-1', holderLabel: '批次一号', path: path.join(projA, 'src', 'shared.ts') });
  assert.equal(held.acquired, true);
  const artifacts = new ArtifactRegistry(':memory:');
  artifacts.publish({ scopeKey: scope, artifactId: 'api', producerTaskId: 'task-4', summary: '接口 v1', files: ['src/api.ts'], contracts: ['Api.v1'] });
  artifacts.publish({ scopeKey: scope, artifactId: 'api', producerTaskId: 'task-4', summary: '接口 v2 已对齐', files: ['src/api.ts'], contracts: ['Api.v2'], expectedRevision: 1 });
  t.after(async () => { leases.releaseByHolder('task-1', scope); await artifacts.close(); });

  const batchLive = [
    { agentId: 'sess-batch1', participantId: 'task-1', childId: 'sess-batch1', sessionId: 'sess-batch1', harness: 'pi', workspace: projA, model: 'pi::m', name: 'BatchOne', status: 'running', startedAt: T, updatedAt: T },
    { agentId: 'sess-batch3', participantId: 'task-3', childId: 'sess-batch3', sessionId: 'sess-batch3', harness: 'claude', workspace: projA, model: 'claude::m', name: 'BatchThree', status: 'waiting_lease', startedAt: T, updatedAt: T },
    { agentId: 'sess-free', participantId: 'sess-free', childId: 'sess-free', sessionId: 'sess-free', harness: 'pi', workspace: projB, model: 'pi::m', name: 'Free', status: 'running', startedAt: T, updatedAt: T },
  ];
  const batchParticipants = new Map(batchLive.map((a) => [a.agentId, { agentId: a.agentId, participantId: a.participantId, childId: a.childId, sessionId: a.sessionId, projectPath: a.workspace, model: a.model, harness: a.harness, kind: 'task', parentId: 'parent-batch', batchId: 'batch-1' }]));
  const capNodes = Array.from({ length: 30 }, (_, i) => ({
    nodeId: `c${i}`, title: `Cap ${i}`, model: 'pi::m', status: 'completed', threadId: `sess-cap-${i}`,
    startedAt: T, endedAt: new Date(Date.parse(T) + i * 1000).toISOString(),
  }));
  capNodes.push({ nodeId: 'c-live', title: 'Cap live', model: 'pi::m', status: 'running', threadId: 'sess-cap-live', startedAt: T });
  const actionCalls = [];
  const makeBatchPort = (withAction) => ({
    workflowRuns: async () => [{ runId: 'run-cap', workflowId: 'wf-cap', title: 'Cap workflow', projectPath: projA, status: 'running', createdAt: T, updatedAt: T, nodes: capNodes }],
    batchGroups: () => [{
      batchId: 'batch-1', title: '修复批次', parentId: 'parent-batch', projectPath: projA, status: 'running', createdAt: T, updatedAt: T,
      members: [
        { taskId: 'task-1', roundId: 'round-1', ordinal: 0, label: '实现', agentId: 'sess-batch1', sessionId: 'sess-batch1', participantId: 'task-1', harness: 'pi', model: 'pi::m', status: 'running', startedAt: T, dependsOn: [], queuePosition: 0 },
        { taskId: 'task-2', roundId: 'round-2', ordinal: 1, label: '被依赖阻塞', participantId: 'task-2', harness: 'pi', model: 'pi::m', status: 'queued', dependsOn: ['task-1'], dependencyMode: 'all', queuePosition: 1 },
        { taskId: 'task-3', roundId: 'round-3', ordinal: 2, label: '等租约', agentId: 'sess-batch3', sessionId: 'sess-batch3', participantId: 'task-3', harness: 'claude', model: 'claude::m', status: 'waiting_lease', startedAt: T, dependsOn: ['task-1'], dependencyMode: 'all', blockedBy: 'task-1', conflictPath: 'src/shared.ts' },
        { taskId: 'task-4', roundId: 'round-4', ordinal: 3, label: '已交付', agentId: 'sess-batch4', sessionId: 'sess-batch4', participantId: 'task-4', harness: 'pi', model: 'pi::m', status: 'completed', startedAt: T, endedAt: '2026-12-11T10:03:00.000Z', resultSummary: '批次实现已交付', changedFiles: ['src/out.ts'] },
        { taskId: 'task-5', roundId: 'round-5', ordinal: 4, label: '失败', agentId: 'sess-batch5', sessionId: 'sess-batch5', harness: 'pi', model: 'pi::m', status: 'failed', startedAt: T, endedAt: '2026-12-11T10:04:00.000Z', error: '测试未过' },
        { taskId: 'task-6', roundId: 'round-6', ordinal: 5, label: '跳过', harness: 'pi', model: 'pi::m', status: 'skipped' },
      ],
    }],
    liveAgents: () => batchLive,
    pendingInteractions: async () => [],
    resolveAgent: (agentId) => batchParticipants.get(agentId),
    writeLeases: leases,
    artifactSummaries: artifacts,
    ...(withAction ? { agentAction: async (input) => { actionCalls.push(input); return { forwarded: input.action }; } } : {}),
  });

  const batchBus = new AgentBus(path.join(home, 'batch.sqlite'), makeBatchPort(false), { snapshotTtlMs: 60_000 });
  t.after(() => batchBus.close());
  const snapshot = await batchBus.snapshot(true);
  const batch = snapshot.groups.find((g) => g.groupId === 'batch:batch-1');
  assert.ok(batch, 'batch:<batchId> projects into groups');
  assert.equal(batch.kind, 'batch');
  assert.equal(batch.title, '修复批次');
  assert.deepEqual(batch.steps, { done: 1, total: 6, running: 1, waiting: 1, failed: 1, queued: 1 });
  assert.deepEqual(batch.memberAgentIds, ['sess-batch1', 'batch:batch-1:task-2', 'sess-batch3'], 'only active batch members are addressable');
  const byTask = (taskId) => batch.members.find((m) => m.taskId === taskId);
  const m1 = byTask('task-1');
  assert.equal(m1.groupId, 'batch:batch-1');
  assert.equal(m1.status, 'running');
  assert.equal(m1.queuePosition, 0);
  const m2 = byTask('task-2');
  assert.equal(m2.agentId, 'batch:batch-1:task-2', 'unstarted member keeps the stable synthetic id');
  assert.equal(m2.sessionId, undefined);
  assert.equal(m2.waitingReason, 'queued');
  assert.equal(m2.queuePosition, 1);
  assert.deepEqual(m2.dependsOn, ['task-1']);
  assert.equal(m2.dependencyMode, 'all');
  const m3 = byTask('task-3');
  assert.equal(m3.waitingReason, 'waiting_lease');
  assert.ok(m3.leaseConflict, 'waiting_lease member resolves its blocker');
  assert.equal(m3.leaseConflict.holderTaskId, 'task-1');
  assert.equal(m3.leaseConflict.path, 'src/shared.ts');
  assert.equal(m3.leaseConflict.holderLabel, '批次一号');
  assert.ok(m1.writeLeases?.some((l) => l.path === 'src/shared.ts' && l.scopeKey === scope), 'holder lease rides on the node, workspace-relative');
  assert.ok(batch.writeLeases?.some((l) => l.holderTaskId === 'task-1'), 'group carries its active leases');
  assert.ok(batch.writeLeases.every((l) => l.path === 'src/shared.ts'), 'lease paths are workspace-relative in the snapshot');
  assert.equal(batch.artifacts.length, 1);
  assert.equal(batch.artifacts[0].artifactId, 'api');
  assert.equal(batch.artifacts[0].revision, 2, 'latest artifact revision only');
  assert.deepEqual(batch.artifacts[0].contracts, ['Api.v2']);
  assert.equal(batch.artifacts[0].producerTaskId, 'task-4');
  const m4 = byTask('task-4');
  assert.equal(m4.terminalState, 'completed');
  assert.equal(m4.resultSummary, '批次实现已交付');
  assert.deepEqual(m4.changedFiles, ['src/out.ts']);
  assert.equal(m4.durationMs, 180_000);
  assert.equal(byTask('task-5').terminalState, 'failed');
  assert.equal(byTask('task-5').resultSummary, '测试未过');
  assert.equal(byTask('task-6').terminalState, 'skipped');
  assert.ok(!batch.memberAgentIds.includes('sess-batch4'), 'terminal batch member is visible but not addressable');
  assert.ok(snapshot.soloAgents.some((a) => a.agentId === 'sess-free'));
  assert.ok(!snapshot.soloAgents.some((a) => ['sess-batch1', 'sess-batch3'].includes(a.agentId)), 'batch sessions never leak into solo');
  assert.ok(!snapshot.soloAgents.some((a) => a.agentId === 'sess-batch4'), 'terminal batch member never leaks into solo');
  const activeCount = [...snapshot.groups.flatMap((g) => g.members.filter((m) => !m.terminalState)), ...snapshot.soloAgents]
    .filter((a) => a.status === 'running' || a.status === 'waiting_approval' || a.status === 'waiting_lease').length;
  assert.equal(snapshot.counts.running, activeCount, 'terminal nodes never inflate the running count');
  assert.deepEqual((await batchBus.discoverAgents('sess-batch1')).map((a) => a.agentId), ['sess-batch3'], 'discovery surfaces active group members only, never terminal ones');
  await assert.rejects(batchBus.createGroup({ title: 'Nope', memberAgentIds: ['sess-batch1'] }), /批次中运行/, 'active batch member cannot join a manual Huddle');
  await assert.rejects(batchBus.dissolveGroup('batch:batch-1'), /批次协作组不能解散/);
  assert.deepEqual((await batchBus.groupEvents('batch:batch-1', { limit: 5 })).events, [], 'batch timeline reads stored events without inventing a peer timeline');

  const cap = snapshot.groups.find((g) => g.groupId === 'workflow:run-cap');
  assert.equal(cap.steps.done, 30);
  assert.equal(cap.steps.total, 31);
  assert.equal(cap.members.filter((m) => m.terminalState).length, 24, 'terminal retention is capped per group');
  assert.equal(cap.members.find((m) => m.agentId === 'sess-cap-29')?.terminalState, 'completed', 'most recent terminal nodes survive the cap');
  assert.equal(cap.members.find((m) => m.agentId === 'sess-cap-0'), undefined, 'oldest terminal nodes are trimmed first');
  assert.deepEqual(cap.memberAgentIds, ['sess-cap-live']);

  // Intervention: unconfigured port is an explicit 501; configured port forwards with resolved context.
  await assert.rejects(batchBus.agentAction('sess-batch1', 'pause'), (e) => e instanceof HuddleError && e.status === 501);
  await assert.rejects(batchBus.agentAction('sess-batch1', 'steer'), (e) => e.status === 400, 'steer without text is rejected before forwarding');
  await assert.rejects(batchBus.agentAction('sess-batch1', 'explode'), (e) => e.status === 400);
  const actionBus = new AgentBus(path.join(home, 'batch-action.sqlite'), makeBatchPort(true), { snapshotTtlMs: 60_000 });
  t.after(() => actionBus.close());
  const acted = await actionBus.agentAction('sess-batch1', 'steer', { text: '请先对齐接口', operator: 'human' });
  assert.deepEqual(acted, { ok: true, agentId: 'sess-batch1', action: 'steer', result: { forwarded: 'steer' } });
  assert.equal(actionCalls.length, 1);
  assert.equal(actionCalls[0].sessionId, 'sess-batch1');
  assert.equal(actionCalls[0].taskId, 'task-1');
  assert.equal(actionCalls[0].groupId, 'batch:batch-1');
  assert.equal(actionCalls[0].text, '请先对齐接口');

  const makeApp = (busInstance) => {
    const app = Fastify();
    app.addHook('preHandler', async (request, reply) => {
      if (request.url.startsWith('/api/')) request.gatewayIdentity = testIdentity(request);
    });
    registerHuddleRoutes(app, { bus: busInstance, assertCrossHarnessLocal: () => {}, assertPeerSession: async () => true });
    t.after(async () => { await app.close(); });
    return app;
  };
  const app501 = makeApp(batchBus);
  const denied = await app501.inject({ method: 'POST', url: '/api/console-management/huddle/agents/sess-batch1/action', payload: { action: 'pause' } });
  assert.equal(denied.statusCode, 403, 'intervention requires the admin identity');
  const unsupported = await app501.inject({ method: 'POST', url: '/api/console-management/huddle/agents/sess-batch1/action', headers: { 'x-test-admin': '1' }, payload: { action: 'pause' } });
  assert.equal(unsupported.statusCode, 501, 'unconfigured intervention is a structured 501, never silent');
  assert.equal(unsupported.json().error, 'agent_action_not_supported');
  assert.equal(unsupported.json().agentId, 'sess-batch1');
  assert.equal(unsupported.json().action, 'pause');
  const badAction = await app501.inject({ method: 'POST', url: '/api/console-management/huddle/agents/sess-batch1/action', headers: { 'x-test-admin': '1' }, payload: { action: 'explode' } });
  assert.equal(badAction.statusCode, 400, 'unknown intervention actions are rejected by the strict schema');

  const appAction = makeApp(actionBus);
  const forwarded = await appAction.inject({ method: 'POST', url: '/api/console-management/huddle/agents/sess-batch1/action', headers: { 'x-test-admin': '1' }, payload: { action: 'steer', text: '改走第二个接口' } });
  assert.equal(forwarded.statusCode, 200);
  assert.equal(forwarded.json().action, 'steer');
  assert.deepEqual(forwarded.json().result, { forwarded: 'steer' });
  assert.equal(actionCalls.at(-1).text, '改走第二个接口');
});

test('function-form lease/artifact sources project the same summaries', async (t) => {
  const fnBus = new AgentBus(path.join(home, 'batch-fn.sqlite'), {
    batchGroups: () => [{
      batchId: 'b-fn', projectPath: projA, status: 'running', createdAt: T, updatedAt: T,
      members: [{ taskId: 'ft-1', agentId: 'sess-fn1', sessionId: 'sess-fn1', participantId: 'ft-1', model: 'pi::m', status: 'running', startedAt: T }],
    }],
    liveAgents: () => [],
    pendingInteractions: async () => [],
    writeLeases: () => [{ leaseId: 'lease-fn-1', scopeKey: 'batch:b-fn', holderTaskId: 'ft-1', holderLabel: '函数租约', path: `${projA}/src/fn.ts`, kind: 'write', acquiredAt: T, expiresAt: '2026-12-11T11:00:00.000Z' }],
    artifactSummaries: (scopeKey) => scopeKey === 'batch:b-fn' ? [{ scopeKey, artifactId: 'doc', revision: 3, producerTaskId: 'ft-1', summary: '函数工件', files: ['src/doc.md'], contracts: ['Doc.v3'], breaking: false, updatedAt: T }] : [],
  }, { snapshotTtlMs: 60_000 });
  t.after(() => fnBus.close());
  const group = (await fnBus.snapshot(true)).groups.find((g) => g.groupId === 'batch:b-fn');
  assert.ok(group);
  assert.equal(group.members[0].writeLeases[0].path, 'src/fn.ts');
  assert.equal(group.writeLeases[0].holderLabel, '函数租约');
  assert.equal(group.artifacts[0].revision, 3);
  assert.deepEqual(group.artifacts[0].contracts, ['Doc.v3']);
});
