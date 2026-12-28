import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { AgentBus } from '../dist/services/agentBus.js';
import { registerHuddleRoutes } from '../dist/routes/huddle.js';
import { WriteLeaseRegistry } from '../dist/services/collaborationArtifacts.js';
import { MtlsRemoteHostClient } from '../dist/services/remoteHostFederation.js';
import { intersectSubagentPolicies, narrowSubagentPolicy, defaultDelegationPolicy } from '../dist/services/subagentPolicy.js';
import { CrossHarnessTasks } from '../dist/services/crossHarnessTasks.js';

function testIdentity(request) {
  const isAdmin = request.headers['x-test-admin'] === '1';
  return {
    isAdmin,
    access: { local: true, proxy: false, localAdmin: isAdmin, admin: isAdmin, allowProxyAdmin: isAdmin },
  };
}

test('Agent Hive Fastify routes: broadcast, room tasks, blind isolation, seat policies, proposals, approval rules, and federation resume', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'hive-routes-'));
  const dbFile = path.join(home, 'cross-harness.sqlite');
  const proj = path.join(home, 'proj');
  mkdirSync(proj, { recursive: true });
  const now = '2026-12-23T12:00:00.000Z';

  const sendCalls = [];
  const respondCalls = [];
  const pending = [
    { requestId: 'appr-safe', kind: 'approval', agentId: 'a1', summary: 'npm run build', createdAt: now },
    { requestId: 'appr-danger', kind: 'approval', agentId: 'a1', summary: 'rm -rf ./tmp-prod', createdAt: now },
  ];
  const agents = [
    { agentId: 'a1', participantId: 'a1', childId: 'a1', sessionId: 'a1', harness: 'codex', workspace: proj, model: 'codex::gpt-5', name: 'A1', status: 'running', startedAt: now, updatedAt: now },
    { agentId: 'a2', participantId: 'a2', childId: 'a2', sessionId: 'a2', harness: 'pi', workspace: proj, model: 'pi::m1', name: 'A2', status: 'running', startedAt: now, updatedAt: now },
    { agentId: 'a3', participantId: 'a3', childId: 'a3', sessionId: 'a3', harness: 'claude', workspace: proj, model: 'claude::m1', name: 'A3', status: 'idle', startedAt: now, updatedAt: now },
    { agentId: 'a4', participantId: 'a4', childId: 'a4', sessionId: 'a4', harness: 'codex', workspace: proj, model: 'codex::gpt-5', name: 'A4', status: 'idle', startedAt: now, updatedAt: now },
    { agentId: 'a5', participantId: 'a5', childId: 'a5', sessionId: 'a5', harness: 'claude', workspace: proj, model: 'claude::m1', name: 'A5', status: 'idle', startedAt: now, updatedAt: now },
  ];
  const participants = new Map(agents.map((a) => [a.agentId, {
    agentId: a.agentId,
    participantId: a.participantId,
    childId: a.childId,
    sessionId: a.sessionId,
    projectPath: a.workspace,
    model: a.model,
    harness: a.harness,
    kind: 'live',
    parentId: `live:${a.agentId}`,
  }]));
  const leases = new WriteLeaseRegistry({ defaultTtlMs: 60_000 });
  const bus = new AgentBus(dbFile, {
    workflowRuns: async () => [],
    liveAgents: () => agents,
    pendingInteractions: async () => pending,
    respondInteraction: async (requestId, payload) => {
      respondCalls.push({ requestId, payload });
      return { ok: true };
    },
    resolveAgent: (id) => participants.get(id),
    peerAuthorizedAgents: () => [],
    sendMessage: async (input) => {
      sendCalls.push(input);
      return { messageId: `pm-${sendCalls.length}`, state: 'queued', deliveryMode: 'mailbox' };
    },
    createPeerGrant: (a, b) => ({ id: `g-${a}-${b}`, created: true }),
    revokePeerGrant: () => {},
    listPeerGrants: () => [],
    writeLeases: leases,
  }, { snapshotTtlMs: 0 });

  const app = Fastify();
  app.decorateRequest('gatewayIdentity', null);
  app.addHook('onRequest', async (req) => {
    req.gatewayIdentity = testIdentity(req);
  });
  registerHuddleRoutes(app, {
    bus,
    localHostId: 'host-self-01',
    isLinkedTask: () => true,
    parentDelegation: () => undefined,
    assertCrossHarnessLocal: () => {},
    assertPeerSession: async () => 'verified',
  });
  t.after(async () => {
    await app.close();
    await bus.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 90 });
  });

  const admin = { 'x-test-admin': '1' };
  const prefix = '/api/console-management/huddle';

  // 1. Create room
  const createRes = await app.inject({
    method: 'POST',
    url: `${prefix}/groups`,
    headers: admin,
    payload: { title: '蜂巢测试房', memberAgentIds: ['a1', 'a2', 'a3'], requestId: 'create-hive-1' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const groupId = createRes.json().group.groupId;

  // 2. Group broadcast wakes only @mentions with peerKind='ask'
  const bcRes = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/message`,
    headers: admin,
    payload: { text: '请 @a2 看一下接口', mentions: ['a2'], requestId: 'bc-req-001' },
  });
  assert.equal(bcRes.statusCode, 202, bcRes.body);
  const bcBody = bcRes.json();
  assert.deepEqual(bcBody.wakeTargets, ['a2']);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].toAgentId, 'a2');
  assert.equal(sendCalls[0].peerKind, 'ask');

  // 3. Room tasks: create, claim (OCC + file conflict + WriteLeaseRegistry), complete (autoReview once)
  const taskCreate = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks`,
    headers: admin,
    payload: {
      tasks: [
        { taskId: 't1', title: '修 API', files: ['src/api.ts'] },
        { taskId: 't2', title: '补冲突任务', files: ['src/api.ts'] },
      ],
    },
  });
  assert.equal(taskCreate.statusCode, 201, taskCreate.body);

  const claim1 = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks/t1/claim`,
    headers: admin,
    payload: { assigneeAgentId: 'a1', expectedRevision: 1 },
  });
  assert.equal(claim1.statusCode, 200, claim1.body);
  assert.equal(claim1.json().task.revision, 2);

  // Stale revision -> 409
  const staleClaim = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks/t1/claim`,
    headers: admin,
    payload: { assigneeAgentId: 'a2', expectedRevision: 1 },
  });
  assert.equal(staleClaim.statusCode, 409, staleClaim.body);

  // File overlap -> 409
  const conflictClaim = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks/t2/claim`,
    headers: admin,
    payload: { assigneeAgentId: 'a2', expectedRevision: 1 },
  });
  assert.equal(conflictClaim.statusCode, 409, conflictClaim.body);

  // Complete t1 releases lease; then t2 can be claimed and completed -> autoReviewRequired
  const done1 = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks/t1/complete`,
    headers: admin,
    payload: { status: 'done', files: ['src/api.ts'] },
  });
  assert.equal(done1.statusCode, 200, done1.body);
  assert.equal(done1.json().autoReviewRequired, false);

  const claim2 = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks/t2/claim`,
    headers: admin,
    payload: { assigneeAgentId: 'a2' },
  });
  assert.equal(claim2.statusCode, 200, claim2.body);
  const sendCallsBeforeDone2 = sendCalls.length;
  const done2 = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/tasks/t2/complete`,
    headers: admin,
    payload: { status: 'done', files: ['src/api.ts'] },
  });
  assert.equal(done2.statusCode, 200, done2.body);
  assert.equal(done2.json().autoReviewRequired, true);
  assert.equal(sendCalls.length, sendCallsBeforeDone2, 'no readonly/plan seats should not wake any agent');
  const eventsAfterDone2 = await app.inject({
    method: 'GET',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/events?limit=50`,
    headers: admin,
  });
  assert.equal(eventsAfterDone2.statusCode, 200, eventsAfterDone2.body);
  assert.ok(
    (eventsAfterDone2.json().events ?? []).some((ev) => String(ev.text ?? '').includes('无只读/规划席位')),
    'should post a zero-wake broadcast warning when no readonly/plan seats exist',
  );

  // 4. Blind round: open isolation vs human view vs atomic reveal
  const brRes = await app.inject({
    method: 'POST',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/blind-rounds`,
    headers: admin,
    payload: { prompt: '各自给出缓存方案', participantIds: ['a1', 'a2'] },
  });
  assert.equal(brRes.statusCode, 201, brRes.body);
  const roundId = brRes.json().round.roundId;

  const ans1 = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/blind-answer',
    headers: admin,
    payload: { childId: 'a1', groupId, roundId, text: 'secret-from-a1' },
  });
  assert.equal(ans1.statusCode, 200, ans1.body);
  assert.equal(ans1.json().revealedNow, false);

  const a2View = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/group-events',
    headers: admin,
    payload: { childId: 'a2', groupId, limit: 50 },
  });
  assert.equal(a2View.statusCode, 200, a2View.body);
  assert.equal(a2View.json().events.some((e) => e.text === 'secret-from-a1'), false);

  const openRounds = await app.inject({
    method: 'GET',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/blind-rounds`,
    headers: admin,
  });
  assert.equal(openRounds.statusCode, 200, openRounds.body);
  assert.equal(openRounds.json().rounds[0].answers.length, 1);
  assert.equal(openRounds.json().rounds[0].answers[0].text, 'secret-from-a1');
  const blockedHandoff = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/read-handoff',
    headers: admin,
    payload: { childId: 'a2', handoffId: openRounds.json().rounds[0].answers[0].id },
  });
  assert.equal(blockedHandoff.statusCode, 404, blockedHandoff.body);

  const humanView = await app.inject({
    method: 'GET',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/events?limit=50`,
    headers: admin,
  });
  assert.equal(humanView.statusCode, 200, humanView.body);
  assert.equal(humanView.json().events.some((e) => e.text === 'secret-from-a1'), true);

  const ans2 = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/blind-answer',
    headers: admin,
    payload: { childId: 'a2', groupId, roundId, text: 'answer-from-a2' },
  });
  assert.equal(ans2.statusCode, 200, ans2.body);
  assert.equal(ans2.json().revealedNow, true);

  const a2After = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/group-events',
    headers: admin,
    payload: { childId: 'a2', groupId, limit: 50 },
  });
  assert.equal(a2After.json().events.some((e) => e.text === 'secret-from-a1'), true);

  // Non-members must not read another room's tasks or event timeline.
  const outsiderTasks = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/room-tasks',
    headers: admin,
    payload: { childId: 'a5', groupId },
  });
  assert.equal(outsiderTasks.statusCode, 403, outsiderTasks.body);
  const outsiderEvents = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/group-events',
    headers: admin,
    payload: { childId: 'a5', groupId, limit: 10 },
  });
  assert.equal(outsiderEvents.statusCode, 403, outsiderEvents.body);

  // 5. Seat policy: valid update persists; Codex rejects scoped writablePaths (auto_edit) fail-closed
  const seatOk = await app.inject({
    method: 'PATCH',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/members/a1/policy`,
    headers: admin,
    payload: { tier: 'readonly' },
  });
  assert.equal(seatOk.statusCode, 200, seatOk.body);
  assert.equal(seatOk.json().seatPolicy.tier, 'readonly');
  assert.equal(seatOk.json().capabilities.auto_edit.supported, false);
  const liveSeat = await bus.resolveEffectiveSeatPolicy('a1', proj);
  assert.equal(liveSeat?.readOnly, true);
  assert.deepEqual(liveSeat?.writablePaths, []);
  const narrowed = intersectSubagentPolicies(defaultDelegationPolicy(), liveSeat);
  assert.throws(
    () => narrowSubagentPolicy(narrowed, proj, { readOnly: false }),
    /不能扩大父任务的只读权限/,
  );

  // Verify CrossHarnessTasks runtime delegation entrypoint reads seatPolicy and rejects write requests when seat is readonly.
  let seatPolicyReads = 0;
  const tasksDir = mkdtempSync(path.join(tmpdir(), 'hive-seat-tasks-'));
  const tasksFile = path.join(tasksDir, 'cross-harness.sqlite');
  const tasksForSeat = new CrossHarnessTasks(tasksFile, {
    submit: async () => { throw new Error('should be blocked before submit'); },
    receipt: async () => undefined,
    requestThread: () => undefined,
    events: async () => [],
    running: () => false,
    allowsUnattributedStart: () => false,
    interrupt: async () => {},
    relate: () => {},
    publishEvent: () => {},
    policy: () => defaultDelegationPolicy(),
    seatPolicy: async (agentId, projectPath) => {
      seatPolicyReads++;
      return bus.resolveEffectiveSeatPolicy(agentId, projectPath);
    },
  });
  try {
    await assert.rejects(
      () => tasksForSeat.create({ id: 'seat-write-blocked', parentId: 'a1', projectPath: proj, model: 'codex::gpt-5', text: '尝试写入', accessMode: 'write' }),
      /不能扩大父任务的只读权限/,
    );
    assert.ok(seatPolicyReads >= 1, 'runtime delegation must consult live seatPolicy');
  } finally {
    await tasksForSeat.close();
    rmSync(tasksDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 90 });
  }

  const seatFail = await app.inject({
    method: 'PATCH',
    url: `${prefix}/groups/${encodeURIComponent(groupId)}/members/a1/policy`,
    headers: admin,
    payload: { tier: 'auto_edit' },
  });
  assert.equal(seatFail.statusCode, 400, `Codex should reject auto_edit, got ${seatFail.statusCode}: ${seatFail.body}`);

  // 6. Scoped approvals: safe group scope creates rule; dangerous summary forces once
  const safeResp = await app.inject({
    method: 'POST',
    url: `${prefix}/interactions/appr-safe/respond`,
    headers: admin,
    payload: { decision: 'accept', scope: 'group', pattern: 'npm run build' },
  });
  assert.equal(safeResp.statusCode, 200, safeResp.body);
  assert.equal(safeResp.json().appliedScope, 'group');
  assert.ok(safeResp.json().rule?.id);

  // Supplying a malicious or mismatched pattern on a safe approval must downgrade to once.
  const badPatPending = { requestId: 'appr-badpat', kind: 'approval', agentId: 'a1', summary: 'npm run test', createdAt: now };
  pending.push(badPatPending);
  const badPatResp = await app.inject({
    method: 'POST',
    url: `${prefix}/interactions/appr-badpat/respond`,
    headers: admin,
    payload: { decision: 'accept', scope: 'group', pattern: 'rm -rf' },
  });
  assert.equal(badPatResp.statusCode, 200, badPatResp.body);
  assert.equal(badPatResp.json().appliedScope, 'once');
  assert.equal(badPatResp.json().rule, undefined);

  const rulesList = await app.inject({
    method: 'GET',
    url: `${prefix}/approval-rules?groupId=${encodeURIComponent(groupId)}`,
    headers: admin,
  });
  assert.equal(rulesList.statusCode, 200, rulesList.body);
  assert.equal(rulesList.json().rules.length >= 1, true);

  const dangerResp = await app.inject({
    method: 'POST',
    url: `${prefix}/interactions/appr-danger/respond`,
    headers: admin,
    payload: { decision: 'accept', scope: 'group' },
  });
  assert.equal(dangerResp.statusCode, 200, dangerResp.body);
  assert.equal(dangerResp.json().appliedScope, 'once');

  const delRes = await app.inject({
    method: 'DELETE',
    url: `${prefix}/approval-rules/${encodeURIComponent(safeResp.json().rule.id)}`,
    headers: admin,
  });
  assert.equal(delRes.statusCode, 200, delRes.body);
  assert.equal(delRes.json().deleted, true);

  // 7. Room proposal -> human approve -> creates room
  const propRes = await app.inject({
    method: 'POST',
    url: '/api/cross-harness/huddle/propose-room',
    headers: admin,
    payload: { childId: 'a4', title: '提案建房', mode: 'split_work', memberAgentIds: ['a4', 'a5'] },
  });
  assert.equal(propRes.statusCode, 200, propRes.body);
  const proposalId = propRes.json().proposal.proposalId;
  const decideRes = await app.inject({
    method: 'POST',
    url: `${prefix}/proposals/${encodeURIComponent(proposalId)}/decide`,
    headers: admin,
    payload: { decision: 'approved' },
  });
  assert.equal(decideRes.statusCode, 200, decideRes.body);
  assert.equal(decideRes.json().proposal.status, 'approved');
  assert.ok(decideRes.json().group?.groupId);

  // 8. Federation events incremental resume endpoint (hostId must reflect localHostId, never caller x-peer-host-id)
  const fedAll = await app.inject({
    method: 'GET',
    url: `/api/cross-harness/federation/events?groupId=${encodeURIComponent(groupId)}&limit=50`,
    headers: { ...admin, 'x-peer-host-id': 'caller-spoof' },
  });
  assert.equal(fedAll.statusCode, 200, fedAll.body);
  assert.equal(fedAll.json().hostId, 'host-self-01');
  const events = fedAll.json().events;
  assert.ok(events.length >= 2);
  assert.ok(events.every((e) => e.hostId === 'host-self-01'));
  const fedResume = await app.inject({
    method: 'GET',
    url: `/api/cross-harness/federation/events?groupId=${encodeURIComponent(groupId)}&afterEventId=${encodeURIComponent(events[0].eventId)}&limit=50`,
    headers: admin,
  });
  assert.equal(fedResume.statusCode, 200, fedResume.body);
  assert.equal(fedResume.json().events.some((e) => e.eventId === events[0].eventId), false);

  // 9. Restart lease hydration: a claimed task restores its in-memory WriteLeaseRegistry entry.
  const proposalGroupId = decideRes.json().group.groupId;
  await bus.createRoomTasks(proposalGroupId, [{ taskId: 'reopen-t1', title: '重启恢复租约', files: ['src/hydrate.ts'] }]);
  await bus.claimRoomTask(proposalGroupId, 'reopen-t1', { assigneeAgentId: 'a4', expectedRevision: 1 });
  const freshLeases = new WriteLeaseRegistry({ defaultTtlMs: 60_000 });
  const restartedBus = new AgentBus(dbFile, {
    workflowRuns: async () => [],
    liveAgents: () => agents,
    pendingInteractions: async () => [],
    respondInteraction: async () => ({ ok: true }),
    resolveAgent: (id) => participants.get(id),
    peerAuthorizedAgents: () => [],
    sendMessage: async () => ({ messageId: 'noop', state: 'queued', deliveryMode: 'mailbox' }),
    createPeerGrant: (a, b) => ({ id: `g-${a}-${b}`, created: true }),
    revokePeerGrant: () => {},
    listPeerGrants: () => [],
    writeLeases: freshLeases,
  }, { snapshotTtlMs: 0 });
  try {
    const restored = await restartedBus.hydrateAllRoomLeases();
    assert.equal(restored, 1);
    const conflict = freshLeases.acquire({ scopeKey: proposalGroupId, holderTaskId: 'other-task', holderLabel: 'a5', path: 'src/hydrate.ts' });
    assert.equal(conflict.acquired, false);
  } finally {
    await restartedBus.close();
  }
});

test('RemoteHostFederation: SSH loopback HTTP works, non-loopback HTTP is rejected', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    if (req.url?.includes('oversized')) {
      if (req.url === '/api/console-management/huddle/state?view=members') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        soloAgents: [{ agentId: 's1', name: 'Solo 1' }],
        groups: [{ members: [{ agentId: 'g-m1', name: 'Member 1' }, { agentId: 's1', name: 'Solo dup' }] }],
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ pad: 'x'.repeat(4 * 1024 * 1024 + 64) }));
      return;
    }
    if (req.url === '/api/console-management/huddle/state?view=members') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        soloAgents: [{ agentId: 's1', name: 'Solo 1' }],
        groups: [{ members: [{ agentId: 'g-m1', name: 'Member 1' }, { agentId: 's1', name: 'Solo dup' }] }],
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      events: [{ eventId: 'e2', hostId: 'ssh-1', payload: { ok: true }, createdAt: '2026-12-23T12:00:00.000Z' }],
      lastEventId: 'e2',
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const sshClient = new MtlsRemoteHostClient({
    hostId: 'ssh-1',
    label: 'SSH tunnel',
    endpoint: `http://127.0.0.1:${server.address().port}`,
    transport: 'ssh_tunnel',
    enabled: true,
  });
  const res = await sshClient.fetchEventsSince('g1', 'e1', 20);
  assert.equal(res.lastEventId, 'e2');
  assert.equal(res.events.length, 1);
  assert.equal(seen[0].url, '/api/cross-harness/federation/events?groupId=g1&limit=20&afterEventId=e1');

  // Cursor isolation across groups: polling g2 without an explicit cursor must NOT reuse g1's lastEventId.
  const resG2 = await sshClient.fetchEventsSince('g2', undefined, 20);
  assert.equal(seen[1].url, '/api/cross-harness/federation/events?groupId=g2&limit=20');
  assert.equal(resG2.lastEventId, 'e2');
  await sshClient.fetchEventsSince('g1', undefined, 20);
  assert.equal(seen[2].url, '/api/cross-harness/federation/events?groupId=g1&limit=20&afterEventId=e2');

  const badPublic = new MtlsRemoteHostClient({
    hostId: 'bad-1',
    label: 'Insecure public HTTP',
    endpoint: 'http://example.com:8443',
    transport: 'ssh_tunnel',
    enabled: true,
  });
  await assert.rejects(() => badPublic.fetchEventsSince('g1', null, 10), /SSH 环回隧道|mTLS\/HTTPS/);

  const badMtlsHttp = new MtlsRemoteHostClient({
    hostId: 'bad-2',
    label: 'HTTP on mTLS',
    endpoint: 'http://127.0.0.1:8443',
    transport: 'mtls',
    enabled: true,
  });
  await assert.rejects(() => badMtlsHttp.fetchEventsSince('g1', null, 10), /SSH 环回隧道|mTLS\/HTTPS/);

  const badProto = new MtlsRemoteHostClient({
    hostId: 'bad-3',
    label: 'Unsupported protocol',
    endpoint: 'ftp://127.0.0.1:21',
    transport: 'ssh_tunnel',
    enabled: true,
  });
  await assert.rejects(() => badProto.fetchEventsSince('g1', null, 10), /不支持的协议/);

  await assert.rejects(() => sshClient.fetchEventsSince('g1', 'oversized', 10), /字节上限/);
  await assert.rejects(() => sshClient.fetchEventsSince('', null, 10), /groupId/);

  const remoteAgents = await sshClient.listAgents();
  assert.deepEqual(
    remoteAgents.map((a) => ({ agentId: a.agentId, hostId: a.hostId })),
    [
      { agentId: 'host:ssh-1:s1', hostId: 'ssh-1' },
      { agentId: 'host:ssh-1:g-m1', hostId: 'ssh-1' },
    ],
  );
});
