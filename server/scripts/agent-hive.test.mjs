import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gatewayPolicy } from '../dist/services/gatewayPolicy.js';
import { HuddleMailWriter } from '../dist/services/huddleSubagents.js';
import { rustRead } from '../dist/services/rustRead.js';
import { seatTierToPolicy, validateSeatTierForHarness } from '../dist/services/subagentPolicy.js';
import { HuddleDelivery } from '../dist/services/huddleDelivery.js';
import { formatFederatedAgentId, parseFederatedAgentId, RemoteHostRegistry } from '../dist/services/remoteHostFederation.js';
import { evaluateConcurrency, normalizeConcurrencyPolicy } from '../dist/services/concurrencyScheduler.js';
import { WriteLeaseRegistry, classifyOwnedChanges } from '../dist/services/collaborationArtifacts.js';
import { isDangerousApprovalSummary, isOutOfBoundsApprovalSummary } from '../dist/services/agentBus.js';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-hive-test-'));
  const file = path.join(dir, 'cross-harness.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, parentId TEXT NOT NULL, childId TEXT, projectPath TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, workflowRunId TEXT, workflowNodeId TEXT);
    CREATE TABLE IF NOT EXISTS peer_grants(id TEXT PRIMARY KEY, leftId TEXT NOT NULL, leftChild TEXT NOT NULL, leftProject TEXT NOT NULL, rightId TEXT NOT NULL, rightChild TEXT NOT NULL, rightProject TEXT NOT NULL, maxMessages INTEGER NOT NULL, createdAt TEXT NOT NULL, revokedAt TEXT, directUntil TEXT);
    CREATE TABLE IF NOT EXISTS peer_messages(id TEXT PRIMARY KEY, roundId TEXT NOT NULL UNIQUE, senderTaskId TEXT NOT NULL, senderChildId TEXT NOT NULL, targetTaskId TEXT NOT NULL, targetChildId TEXT, replyTo TEXT, parentId TEXT NOT NULL, projectPath TEXT NOT NULL, text TEXT NOT NULL, fingerprint TEXT NOT NULL, deliveryPolicy TEXT NOT NULL, depth INTEGER NOT NULL, state TEXT NOT NULL, requestId TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, createdAt TEXT NOT NULL, deliveredAt TEXT, failedAt TEXT, completedAt TEXT, resultState TEXT, resultError TEXT, clientRequestId TEXT, guide TEXT, deliveryMode TEXT NOT NULL DEFAULT 'followup', readAt TEXT, kind TEXT NOT NULL DEFAULT 'tell', expiresAt TEXT, hintedAt TEXT, dispatchToken TEXT, dispatchUntil INTEGER, grantId TEXT, repliedAt TEXT, repliedBy TEXT, replacedBy TEXT, injectedAt TEXT, hintClaim TEXT, hintUntil TEXT, wakeTurn TEXT, wokenAt TEXT, remindedAt TEXT, processedAt TEXT, processedBy TEXT, senderHintedAt TEXT, ackPolicy TEXT, ackStatus TEXT, rootAskId TEXT, chainPath TEXT, budget INTEGER DEFAULT 16);
  `);
  db.close();
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('WASM policy scalars: halving budget, blind reveal, auto review, batch scope, five-tier seats', () => {
  assert.equal(gatewayPolicy.huddle_next_budget(16), 8);
  assert.equal(gatewayPolicy.huddle_next_budget(8), 4);
  assert.equal(gatewayPolicy.huddle_next_budget(2), 1);
  assert.equal(gatewayPolicy.huddle_next_budget(1), 0);
  assert.equal(gatewayPolicy.huddle_next_budget(0), 0);
  assert.equal(gatewayPolicy.huddle_next_budget(-5), 0);

  assert.equal(gatewayPolicy.huddle_blind_reveal_ready(0, 0), 0);
  assert.equal(gatewayPolicy.huddle_blind_reveal_ready(3, 2), 0);
  assert.equal(gatewayPolicy.huddle_blind_reveal_ready(3, 3), 1);

  assert.equal(gatewayPolicy.huddle_room_review_ready(2, 1, 0), 0);
  assert.equal(gatewayPolicy.huddle_room_review_ready(2, 2, 0), 1);
  assert.equal(gatewayPolicy.huddle_room_review_ready(2, 2, 1), 0);

  assert.equal(gatewayPolicy.huddle_approval_scope_allowed(2, 0, 0), 2);
  assert.equal(gatewayPolicy.huddle_approval_scope_allowed(1, 0, 0), 1);
  assert.equal(gatewayPolicy.huddle_approval_scope_allowed(2, 1, 0), 0);
  assert.equal(gatewayPolicy.huddle_approval_scope_allowed(2, 0, 1), 0);

  const project = process.cwd();
  assert.equal(seatTierToPolicy('readonly', project).readOnly, true);
  assert.equal(seatTierToPolicy('plan', project).planOnly, true);
  assert.equal(seatTierToPolicy('full', project).approval, 'full');
  assert.equal(seatTierToPolicy('ask', project).approval, 'ask');
  assert.equal(seatTierToPolicy('auto_edit', project).approval, 'auto');
  assert.throws(() => validateSeatTierForHarness('codex', 'auto_edit', project));
  assert.doesNotThrow(() => validateSeatTierForHarness('codex', 'readonly', project));
});

test('Rust peer_send: loop guard rejects A->B->C->A, halving budget stops exhaustion, reply does not cycle-reject', async () => {
  const { file, cleanup } = createTempDb();
  const writer = new HuddleMailWriter(file);
  const sendPeer = (id, sender, target, opts = {}) => writer.send({
    op: 'send',
    row: {
      id,
      roundId: `r-${id}`,
      senderTaskId: sender,
      senderChildId: `c-${sender}`,
      targetTaskId: target,
      targetChildId: `c-${target}`,
      replyTo: opts.replyTo ?? null,
      parentId: 'p1',
      projectPath: 'F:\\demo',
      text: `msg-${id}`,
      fingerprint: `fp-${id}`,
      deliveryPolicy: '{}',
      deliveryMode: 'mailbox',
      depth: 0,
      state: 'inboxed',
      clientRequestId: `req-${id}`,
      grantId: null,
      kind: opts.kind ?? 'ask',
      expiresAt: null,
      ackPolicy: null,
      ackStatus: null,
      rootAskId: opts.rootAskId ?? null,
      budget: opts.budget ?? null,
    },
    sender: { task: false, id: sender, child: `c-${sender}`, parent: 'p1', project: 'F:\\demo', run: null, node: null, generation: null },
    target: { task: false, id: target, child: `c-${target}`, parent: 'p1', project: 'F:\\demo', run: null, node: null, generation: null },
    parentAskId: opts.parentAskId,
    rootAskId: opts.rootAskId,
    budget: opts.budget,
    quoteProject: opts.replyTo ? 'F:\\demo' : undefined,
    idleDenied: false,
    offer: false,
  });

  try {
    const m1 = await sendPeer('m1', 'A', 'B', { budget: 16 });
    assert.equal(m1.duplicate, false);
    assert.equal(m1.budget, 16);
    assert.equal(m1.rootAskId, 'm1');

    // Reply B -> A inherits metadata and is NOT rejected as a cycle.
    const r1 = await sendPeer('r1', 'B', 'A', { kind: 'reply', replyTo: 'm1' });
    assert.equal(r1.duplicate, false);
    assert.equal(r1.budget, 16);

    // Forwarding B -> C halves budget to 8.
    const m2 = await sendPeer('m2', 'B', 'C', { parentAskId: 'm1' });
    assert.equal(m2.budget, 8);
    assert.equal(m2.rootAskId, 'm1');

    // Forwarding C -> A hits loop guard (A is in chainPath).
    await assert.rejects(() => sendPeer('m3', 'C', 'A', { parentAskId: 'm2' }), /成环/);

    // Exhaust budget: 8 -> 4 -> 2 -> 1 -> 0 (reject).
    const m4 = await sendPeer('m4', 'C', 'D', { parentAskId: 'm2' });
    assert.equal(m4.budget, 4);
    const m5 = await sendPeer('m5', 'D', 'E', { parentAskId: 'm4' });
    assert.equal(m5.budget, 2);
    const m6 = await sendPeer('m6', 'E', 'F', { parentAskId: 'm5' });
    assert.equal(m6.budget, 1);
    await assert.rejects(() => sendPeer('m7', 'F', 'G', { parentAskId: 'm6' }), /额度已耗尽/);
  } finally {
    await writer.close();
    cleanup();
  }
});

test('Rust huddle_hive_write/read: broadcast @mentions, room tasks OCC + conflict + auto-review, blind isolation, proposals', async () => {
  const { file, cleanup } = createTempDb();
  const writer = new HuddleMailWriter(file);
  try {
    await writer.busWrite({ op: 'busWrite', action: 'ensure' });
    await writer.busWrite({
      op: 'busWrite',
      action: 'createGroup',
      group: {
        groupId: 'g1',
        title: '测试蜂巢',
        status: 'active',
        memberAgentIds: ['a1', 'a2', 'a3'],
        grantLinks: [],
        requestId: 'cg-1',
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
      memberships: [
        { agentId: 'a1', participantId: 'a1', kind: 'live', parentId: '', projectPath: 'F:\\demo' },
        { agentId: 'a2', participantId: 'a2', kind: 'live', parentId: '', projectPath: 'F:\\demo' },
        { agentId: 'a3', participantId: 'a3', kind: 'live', parentId: '', projectPath: 'F:\\demo' },
      ],
      event: {
        id: 'ev-create-g1',
        groupId: 'g1',
        kind: 'status',
        fromAgentId: null,
        toAgentId: null,
        text: '创建测试蜂巢',
        generation: 1,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    // Phase 1: Broadcast only wakes explicit mentions (excluding sender & strangers).
    const bc = await writer.busWrite({
      op: 'busWrite',
      action: 'postGroupBroadcast',
      mentions: ['a1', 'a2', 'a2', 'stranger'],
      event: { id: 'ev-bc-1', groupId: 'g1', fromAgentId: 'a1', text: '大家好 @a2', clientRequestId: 'bc-1' },
    });
    assert.deepEqual(bc.wakeTargets, ['a2']);
    assert.equal(bc.duplicate, false);
    const bcDup = await writer.busWrite({
      op: 'busWrite',
      action: 'postGroupBroadcast',
      mentions: ['a2'],
      event: { id: 'ev-bc-2', groupId: 'g1', fromAgentId: 'a1', text: '大家好 @a2', clientRequestId: 'bc-1' },
    });
    assert.equal(bcDup.duplicate, true);
    assert.deepEqual(bcDup.wakeTargets, []);

    // Phase 2: Room tasks OCC, file overlap conflict, and single atomic auto-review flip.
    await writer.busWrite({
      op: 'busWrite',
      action: 'createRoomTasks',
      groupId: 'g1',
      tasks: [
        { taskId: 't1', title: '后端接口', files: ['src/api.ts'] },
        { taskId: 't2', title: '重复文件任务', files: ['src/api.ts'] },
      ],
    });
    const claimed = await writer.busWrite({
      op: 'busWrite',
      action: 'claimRoomTask',
      groupId: 'g1',
      taskId: 't1',
      assigneeAgentId: 'a1',
      expectedRevision: 1,
    });
    assert.equal(claimed.task.revision, 2);
    // Stale expectedRevision rejected (409).
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'claimRoomTask', groupId: 'g1', taskId: 't1', assigneeAgentId: 'a2', expectedRevision: 1 }),
      /版本已变化|冲突/,
    );
    // Overlapping file conflict rejected (409).
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'claimRoomTask', groupId: 'g1', taskId: 't2', assigneeAgentId: 'a2', expectedRevision: 1 }),
      /冲突/,
    );
    // Complete t1 (t2 still open -> no review).
    const c1 = await writer.busWrite({ op: 'busWrite', action: 'completeRoomTask', groupId: 'g1', taskId: 't1', actorAgentId: 'a1', status: 'done' });
    assert.equal(c1.autoReviewRequired, false);
    // Claim and complete t2 -> flips group to reviewing ONCE.
    await writer.busWrite({ op: 'busWrite', action: 'claimRoomTask', groupId: 'g1', taskId: 't2', assigneeAgentId: 'a2' });
    const c2 = await writer.busWrite({ op: 'busWrite', action: 'completeRoomTask', groupId: 'g1', taskId: 't2', actorAgentId: 'a2', status: 'done' });
    assert.equal(c2.autoReviewRequired, true);
    assert.equal(c2.task.status, 'reviewing');
    // An agent cannot regress a reviewing task back to done.
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'completeRoomTask', groupId: 'g1', taskId: 't2', actorAgentId: 'a2', status: 'done' }),
      /审查中/,
    );
    // Traversal paths are stripped so overlap checks cannot be bypassed; closed tasks cannot be reopened by an agent.
    await writer.busWrite({
      op: 'busWrite',
      action: 'createRoomTasks',
      groupId: 'g1',
      tasks: [{ taskId: 't-trav', title: '路径边界测试', files: ['src/../etc/passwd', 'src/safe.ts'] }],
    });
    const tasksAfter = await rustRead('huddle_bus', { file, mode: 'room_tasks', groupId: 'g1' });
    const travTask = tasksAfter.tasks.find((t) => t.taskId === 't-trav');
    assert.deepEqual(travTask.files, ['src/safe.ts']);
    // Duplicate taskId must NOT appear in created tasks or bump revision.
    const beforeDupRev = (await rustRead('huddle_bus', { file, mode: 'snapshot' })).revision;
    const dupRes = await writer.busWrite({
      op: 'busWrite',
      action: 'createRoomTasks',
      groupId: 'g1',
      tasks: [{ taskId: 't-trav', title: '重复任务' }],
    });
    assert.deepEqual(dupRes.tasks, []);
    assert.equal(dupRes.revision, beforeDupRev);
    // Non-member actor cannot complete/reopen an open room task (403).
    await writer.busWrite({
      op: 'busWrite',
      action: 'createRoomTasks',
      groupId: 'g1',
      tasks: [{ taskId: 't-perm', title: '成员校验' }],
    });
    const nonMemberErr = await writer.busWrite({
      op: 'busWrite',
      action: 'completeRoomTask',
      groupId: 'g1',
      taskId: 't-perm',
      actorAgentId: 'outsider',
      status: 'done',
    }).catch((err) => err);
    assert.match(String(nonMemberErr), /不在该协作组中/);
    await writer.busWrite({ op: 'busWrite', action: 'completeRoomTask', groupId: 'g1', taskId: 't-trav', status: 'closed' });
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'completeRoomTask', groupId: 'g1', taskId: 't-trav', actorAgentId: 'a1', status: 'open' }),
      /已关闭/,
    );

    // Phase 2: Blind round visibility isolation (open vs revealed).
    const started = await writer.busWrite({
      op: 'busWrite',
      action: 'startBlindRound',
      groupId: 'g1',
      roundId: 'br-1',
      promptEventId: 'ev-prompt-1',
      prompt: '独立设计缓存方案',
      participantIds: ['a1', 'a2'],
      fromAgentId: 'a3',
    });
    assert.deepEqual(started.wakeTargets, ['a1', 'a2']);

    const ans1 = await writer.busWrite({
      op: 'busWrite',
      action: 'submitBlindAnswer',
      groupId: 'g1',
      roundId: 'br-1',
      eventId: 'ev-ans-1',
      fromAgentId: 'a1',
      text: 'a1-secret-answer',
    });
    assert.equal(ans1.revealedNow, false);

    // Caller a2 MUST NOT see a1's answer while round is open (neither via group_events nor read_handoff).
    const a2Events = await rustRead('huddle_bus', { file, mode: 'group_events', groupId: 'g1', limit: 50, callerAgentId: 'a2' });
    assert.equal(a2Events.stored.some((e) => e.text === 'a1-secret-answer'), false);
    const a2Handoff = await rustRead('huddle_bus', { file, mode: 'read_handoff', id: 'ev-ans-1', callerAgentId: 'a2' });
    assert.equal(a2Handoff.stored, null);
    assert.equal(a2Handoff.hidden, true);
    // Missing callerAgentId without includeUnrevealed MUST fail closed.
    const anonEvents = await rustRead('huddle_bus', { file, mode: 'group_events', groupId: 'g1', limit: 50 });
    assert.equal(anonEvents.stored.some((e) => e.text === 'a1-secret-answer'), false);
    // Caller a1 and explicit admin view (`includeUnrevealed: true`) DO see a1's answer.
    const a1Events = await rustRead('huddle_bus', { file, mode: 'group_events', groupId: 'g1', limit: 50, callerAgentId: 'a1' });
    assert.equal(a1Events.stored.some((e) => e.text === 'a1-secret-answer'), true);
    const a1Handoff = await rustRead('huddle_bus', { file, mode: 'read_handoff', id: 'ev-ans-1', callerAgentId: 'a1' });
    assert.equal(a1Handoff.stored?.text, 'a1-secret-answer');
    const humanEvents = await rustRead('huddle_bus', { file, mode: 'group_events', groupId: 'g1', limit: 50, includeUnrevealed: true });
    assert.equal(humanEvents.stored.some((e) => e.text === 'a1-secret-answer'), true);
    // read_blind_rounds attaches answers only when revealed or includeUnrevealed=true.
    const openRoundsDefault = await rustRead('huddle_bus', { file, mode: 'blind_rounds', groupId: 'g1' });
    assert.equal(openRoundsDefault.rounds[0].answers.length, 0);
    const openRoundsAdmin = await rustRead('huddle_bus', { file, mode: 'blind_rounds', groupId: 'g1', includeUnrevealed: true });
    assert.equal(openRoundsAdmin.rounds[0].answers.length, 1);
    assert.equal(openRoundsAdmin.rounds[0].answers[0].text, 'a1-secret-answer');

    // Forward federation stream excludes unrevealed blind answers and advances strictly ascending.
    const fedOpen = await rustRead('huddle_bus', { file, mode: 'federation_events', groupId: 'g1', limit: 2 });
    assert.equal(fedOpen.events.some((e) => e.text === 'a1-secret-answer'), false);
    assert.equal(fedOpen.events.length >= 1, true);
    if (fedOpen.hasMore && fedOpen.lastEventId) {
      const fedNext = await rustRead('huddle_bus', { file, mode: 'federation_events', groupId: 'g1', afterEventId: fedOpen.lastEventId, limit: 50 });
      assert.equal(fedNext.events.some((e) => e.id === fedOpen.lastEventId), false);
    }

    // Second answer atomically reveals the round.
    const ans2 = await writer.busWrite({
      op: 'busWrite',
      action: 'submitBlindAnswer',
      groupId: 'g1',
      roundId: 'br-1',
      eventId: 'ev-ans-2',
      fromAgentId: 'a2',
      text: 'a2-answer',
    });
    assert.equal(ans2.revealedNow, true);
    assert.equal(ans2.round.status, 'revealed');
    const a2After = await rustRead('huddle_bus', { file, mode: 'group_events', groupId: 'g1', limit: 50, callerAgentId: 'a2' });
    assert.equal(a2After.stored.some((e) => e.text === 'a1-secret-answer'), true);
    const a2HandoffAfter = await rustRead('huddle_bus', { file, mode: 'read_handoff', id: 'ev-ans-1', callerAgentId: 'a2' });
    assert.equal(a2HandoffAfter.stored?.text, 'a1-secret-answer');
    const revealedRounds = await rustRead('huddle_bus', { file, mode: 'blind_rounds', groupId: 'g1' });
    assert.equal(revealedRounds.rounds[0].answers.length, 2);

    // Phase 3: Seat policies & room proposals.
    const seat = await writer.busWrite({ op: 'busWrite', action: 'setSeatPolicy', groupId: 'g1', agentId: 'a3', tier: 'readonly' });
    assert.equal(seat.seatPolicy.tier, 'readonly');
    const prop = await writer.busWrite({
      op: 'busWrite',
      action: 'proposeRoom',
      proposalId: 'prop-1',
      callerAgentId: 'a1',
      title: '评审室',
      mode: 'blind',
      memberAgentIds: ['a1', 'a2'],
      seatPolicies: { a1: 'readonly' },
    });
    assert.equal(prop.proposal.status, 'pending');
    const decided = await writer.busWrite({
      op: 'busWrite',
      action: 'decideRoomProposal',
      proposalId: 'prop-1',
      decision: 'approved',
      createdGroupId: 'g-new',
    });
    assert.equal(decided.proposal.status, 'approved');
    assert.equal(decided.proposal.createdGroupId, 'g-new');
  } finally {
    await writer.close();
    cleanup();
  }
});

test('Phase 4 federation helpers: host-scoped agent ids and registry', () => {
  assert.equal(formatFederatedAgentId('linux-01', 'agent-9'), 'host:linux-01:agent-9');
  assert.deepEqual(parseFederatedAgentId('host:linux-01:agent-9'), { hostId: 'linux-01', agentId: 'agent-9' });
  assert.deepEqual(parseFederatedAgentId('local-agent'), { hostId: 'local', agentId: 'local-agent' });
  const registry = new RemoteHostRegistry();
  assert.throws(() => registry.register({
    config: { hostId: 'local', label: 'bad', endpoint: 'https://127.0.0.1:1', transport: 'mtls', enabled: true },
    listAgents: async () => [],
    sendPeerMessage: async () => ({ messageId: 'x', state: 'queued' }),
    fetchEventsSince: async () => ({ events: [], lastEventId: null }),
  }));
});

test('Rust WASM concurrency and write-lease policy decisions', () => {
  const policy = normalizeConcurrencyPolicy({
    globalMax: 4,
    perParentMax: 2,
    defaultPerHarness: 2,
    perModel: { 'pi::m1': 1 },
    sharedGroups: [{ name: 'g', max: 2, models: ['pi::m1', 'zcode::m1'] }],
  }, {});
  const active = [
    { parentId: 'p1', model: 'pi::m1', harness: 'pi' },
    { parentId: 'p1', model: 'zcode::m1', harness: 'zcode' },
  ];
  const blocked = evaluateConcurrency(policy, active, { parentId: 'p1', model: 'pi::m1' });
  assert.equal(blocked.admitted, false);
  assert.ok(blocked.blocks.some((b) => b.dimension === 'perParent'));
  assert.ok(blocked.blocks.some((b) => b.dimension === 'perModel'));
  assert.ok(blocked.blocks.some((b) => b.dimension === 'sharedGroup'));
  assert.equal(gatewayPolicy.concurrency_queue_admit(63, 64), 1);
  assert.equal(gatewayPolicy.concurrency_queue_admit(64, 64), 0);

  const leases = new WriteLeaseRegistry({ now: () => 1000, defaultTtlMs: 5000 });
  const a1 = leases.acquire({ scopeKey: 'g1', holderTaskId: 't1', holderLabel: 'a1', path: 'src/api.ts' });
  assert.equal(a1.acquired, true);
  const conflict = leases.acquire({ scopeKey: 'g1', holderTaskId: 't2', holderLabel: 'a2', path: 'src/api.ts' });
  assert.equal(conflict.acquired, false);
  const renew = leases.acquire({ scopeKey: 'g1', holderTaskId: 't1', holderLabel: 'a1', path: 'src/api.ts' });
  assert.equal(renew.acquired, true);
  assert.equal(renew.renewed, true);
  assert.equal(leases.releaseByHolder('t1', 'g1'), 1);

  const owned = classifyOwnedChanges(['src/a.ts'], ['src/a.ts', 'src/b.ts', 'src/c.ts'], ['src/c.ts']);
  assert.equal(owned.verifiedFiles.length, 1);
  assert.ok(owned.verifiedFiles[0].endsWith('/src/a.ts'));
  assert.equal(owned.outsideLeaseFiles.length, 1);
  assert.ok(owned.outsideLeaseFiles[0].endsWith('/src/b.ts'));
  assert.equal(owned.sharedDirtyFiles.length, 1);
  assert.ok(owned.sharedDirtyFiles[0].endsWith('/src/c.ts'));

  assert.equal(isDangerousApprovalSummary('rm -rf ./dist'), true);
  assert.equal(isDangerousApprovalSummary('git push --force origin main'), true);
  assert.equal(isDangerousApprovalSummary('npm run build'), false);
  assert.equal(isOutOfBoundsApprovalSummary('write /etc/passwd'), true);
  assert.equal(isOutOfBoundsApprovalSummary('read src/index.ts'), false);

  // Shell lease pacing & SQLite retry WASM policy decisions
  assert.equal(gatewayPolicy.pi_shell_action(0, 0, 100, 100, 250), 0);
  assert.equal(gatewayPolicy.pi_shell_action(0, 0, 1000, 100, 250), 1);
  assert.equal(gatewayPolicy.pi_shell_action(1, 5000, 0, 100, 250), 1);
  assert.equal(gatewayPolicy.pi_shell_action(1, 15000, 0, 100, 250), 2);
  assert.equal(gatewayPolicy.pi_shell_wait_ms(1, 0, 100, 250), 1000);
  assert.equal(gatewayPolicy.pi_shell_wait_ms(0, 1000, 100, 250), 400);

  assert.equal(gatewayPolicy.sqlite_is_busy_code(5), 1);
  assert.equal(gatewayPolicy.sqlite_is_busy_code(6), 1);
  assert.equal(gatewayPolicy.sqlite_is_busy_code(5 | (1 << 8)), 1);
  assert.equal(gatewayPolicy.sqlite_is_busy_code(1), 0);
  assert.equal(gatewayPolicy.sqlite_retry_delay_ms(1, 0, 3000, 5, 100), 5);
  assert.equal(gatewayPolicy.sqlite_retry_delay_ms(3, 100, 3000, 5, 100), 20);
  assert.equal(gatewayPolicy.sqlite_retry_delay_ms(10, 100, 3000, 5, 100), 100);
  assert.equal(gatewayPolicy.sqlite_retry_delay_ms(2, 3000, 3000, 5, 100), -1);
});

test('Rust huddle_approval_rules match and delete lifecycle', async () => {
  const { file, cleanup } = createTempDb();
  const writer = new HuddleMailWriter(file);
  try {
    await writer.busWrite({ op: 'busWrite', action: 'ensure' });
    // Required scope identifiers and pattern are enforced.
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'upsertApprovalRule', id: 'bad-group', scope: 'group', approvalType: 'approval', pattern: 'npm run', decision: 'accept' }),
      /groupId/,
    );
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'upsertApprovalRule', id: 'bad-turn', scope: 'turn', agentId: 'a1', approvalType: 'approval', pattern: 'npm run', decision: 'accept' }),
      /turnId/,
    );
    await assert.rejects(
      () => writer.busWrite({ op: 'busWrite', action: 'upsertApprovalRule', id: 'bad-pat', scope: 'group', groupId: 'g1', approvalType: 'approval', decision: 'accept' }),
      /pattern/,
    );

    await writer.busWrite({
      op: 'busWrite',
      action: 'upsertApprovalRule',
      id: 'rule-1',
      scope: 'group',
      groupId: 'g1',
      approvalType: 'approval',
      pattern: 'npm run',
      decision: 'accept',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    await writer.busWrite({
      op: 'busWrite',
      action: 'upsertApprovalRule',
      id: 'rule-turn-1',
      scope: 'turn',
      turnId: 'turn-A',
      agentId: 'a1',
      approvalType: 'approval',
      pattern: 'cargo check',
      decision: 'accept',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const hit = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'npm run build',
    });
    assert.equal(hit.rule?.id, 'rule-1');
    assert.equal(hit.rule?.decision, 'accept');

    // Shell chaining and word-boundary bypass MUST NOT match prefix rules.
    const chained = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'npm run build && rm -rf /',
    });
    assert.equal(chained.rule, null);
    const semiChained = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'npm run build; whoami',
    });
    assert.equal(semiChained.rule, null);
    const gluedPrefix = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'npm run-evil',
    });
    assert.equal(gluedPrefix.rule, null);

    // Shell redirection / substitution / background operator must NOT hit a prefix rule.
    for (const tricky of ['npm run build > out.txt', 'npm run build < in.txt', 'npm run build & calc', 'npm run ${IFS}build']) {
      const blocked = await rustRead('huddle_bus', {
        file,
        mode: 'match_approval_rule',
        groupId: 'g1',
        agentId: 'a2',
        approvalType: 'approval',
        summary: tricky,
      });
      assert.equal(blocked.rule, null, `must reject prefix match for: ${tricky}`);
    }

    // Aligned TS + Rust dangerous/OOB detection: forward-slash Windows paths, split rm flags, and exact format <drive>:.
    assert.equal(isDangerousApprovalSummary('rm -r -f ./x'), true);
    assert.equal(isOutOfBoundsApprovalSummary('cat c:/windows/system32/drivers/etc/hosts'), true);
    assert.equal(isOutOfBoundsApprovalSummary('echo hi>../.env'), true);
    const formatFalsePositive = await writer.busWrite({
      op: 'busWrite',
      action: 'upsertApprovalRule',
      id: 'rule-fmt-1',
      scope: 'group',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      pattern: 'cargo format',
      decision: 'accept',
    });
    assert.ok(formatFalsePositive.rule?.id);
    const fmtOk = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'cargo format json',
    });
    assert.equal(fmtOk.rule?.id, 'rule-fmt-1');
    for (const bad of ['npm run rm -r -f tmp', 'npm run rm -irf tmp', 'npm run c:/windows/temp', 'npm run format c:']) {
      const res = await rustRead('huddle_bus', {
        file,
        mode: 'match_approval_rule',
        groupId: 'g1',
        agentId: 'a2',
        approvalType: 'approval',
        summary: bad,
      });
      assert.equal(res.rule, null, `must block dangerous/OOB summary: ${bad}`);
    }
    await writer.busWrite({ op: 'busWrite', action: 'deleteApprovalRule', id: 'rule-fmt-1' });

    // Turn rule MUST require exact turnId (never falls back to agentId).
    const turnMiss = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      agentId: 'a1',
      approvalType: 'approval',
      summary: 'cargo check',
    });
    assert.equal(turnMiss.rule, null);
    const turnHit = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      turnId: 'turn-A',
      agentId: 'a1',
      approvalType: 'approval',
      summary: 'cargo check',
    });
    assert.equal(turnHit.rule?.id, 'rule-turn-1');

    const missGroup = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g2',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'npm run build',
    });
    assert.equal(missGroup.rule, null);

    // Reusing an existing rule id with a different scope/pattern must fail (409).
    await assert.rejects(
      () => writer.busWrite({
        op: 'busWrite',
        action: 'upsertApprovalRule',
        id: 'rule-1',
        scope: 'group',
        groupId: 'g2',
        agentId: 'a2',
        approvalType: 'approval',
        pattern: 'npm run',
        decision: 'accept',
      }),
      /其他作用域|匹配模式/,
    );

    const del = await writer.busWrite({ op: 'busWrite', action: 'deleteApprovalRule', id: 'rule-1' });
    assert.equal(del.deleted, true);
    const afterDel = await rustRead('huddle_bus', {
      file,
      mode: 'match_approval_rule',
      groupId: 'g1',
      agentId: 'a2',
      approvalType: 'approval',
      summary: 'npm run build',
    });
    assert.equal(afterDel.rule, null);
  } finally {
    await writer.close();
    cleanup();
  }
});

test('HuddleDelivery retires final receipt timers on close, cancellation and next turn',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'huddle-stop-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const stop of ['close','cancel','start']){
    const file=path.join(dir,stop+'.jsonl');
    fs.writeFileSync(file,'');
    const delivery=new HuddleDelivery({huddleSettings:{autoRead:true}},{warn:()=>assert.fail('receipt read error')});
    const check={path:file,ids:new Set(['old']),running:false,again:false,finished:true};
    delivery.receiptChecks.set(stop,check);
    await delivery.confirmCodexReceipts(stop,check);
    assert.ok(check.timer);
    let fired=false;
    delivery.confirmCodexReceipts=async()=>{fired=true;};
    if(stop==='close')delivery.close();
    else if(stop==='cancel')delivery.cancelCodexReceipts(stop);
    else delivery.event(stop,false,true);
    assert.equal(delivery.receiptChecks.size,0);
    await new Promise(resolve=>setTimeout(resolve,550));
    assert.equal(fired,false);
    delivery.close();
  }
});

test('HuddleDelivery reconciles a late final usage record once without waking Codex', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'huddle-final-'));
  const id='codex-final',file=path.join(dir,id+'.jsonl'),at='2026-12-28T01:00:00.000Z';
  const receipts=[],errors=[];
  const delivery=new HuddleDelivery({
    huddleSettings:{autoRead:true},
    confirmNativePeerConsumption:async (...args)=>receipts.push(args),
  },{warn:(_,e)=>errors.push(e),request:()=>assert.fail('unexpected native request')});
  t.after(()=>{delivery.close();fs.rmSync(dir,{recursive:true,force:true});});
  fs.writeFileSync(file,[
    {type:'response_item',payload:{type:'agent_message',author:'/root/huddle',content:[{text:'ask id=msg1 from=alice'}]}},
    {type:'world_state',payload:{}},
    {type:'response_item',timestamp:at,payload:{type:'message',role:'assistant'}},
  ].map(x=>JSON.stringify(x)).join('\n')+'\n');
  const check={path:file,ids:new Set(['msg1','unseen']),running:false,again:false,finished:true};
  delivery.receiptChecks.set(id,check);
  await delivery.confirmCodexReceipts(id,check);
  assert.deepEqual(receipts,[]);
  assert.ok(check.timer);
  fs.appendFileSync(file,JSON.stringify({type:'token_usage_record',payload:{turn_id:'t1',response_id:'r1',usage:{}}})+'\n');
  await new Promise(resolve=>setTimeout(resolve,800));
  assert.deepEqual(errors,[]);
  assert.deepEqual(receipts,[[id,['msg1'],at]]);
  assert.equal(delivery.receiptChecks.has(id),false);
});

test('HuddleDelivery hosted adapter wakes idle non-codex/non-pi harnesses and skips uncertain batches', async () => {
  const calls = [];
  let uncertain = [];
  let pending = ['antigravity-sess-1'];
  const mail = {
    huddleSettings: { mergeDelayMs: 5 },
    pendingPeerMail: async (id) => (id ? (pending.includes(id) ? ['m1'] : []) : [...pending]),
    claimPeerMail: async (id) => ({
      claim: 'native:11111111-1111-4111-8111-111111111111',
      ids: ['m1'],
      fresh: ['m1'],
      uncertain: [...uncertain],
      turns: [],
      text: '[huddle] hello from codex',
    }),
    reservePeerWake: async (id, claim, turnId, count) => {
      calls.push({ op: 'reserve', id, claim, turnId, count });
      return true;
    },
    confirmPeerMail: async (id, claim, holdForWake) => {
      calls.push({ op: 'confirm', id, claim, holdForWake });
      pending = [];
      return true;
    },
    finishPeerMail: async (id, claim, outcome) => {
      calls.push({ op: 'finish', id, claim, outcome });
    },
    peerMailSchedule: async () => null,
  };
  const delivery = new HuddleDelivery(mail, {
    request: async () => { throw new Error('Codex RPC must not be called for hosted harnesses'); },
    available: () => true,
    busy: () => false,
    warn: (_id, err) => { throw err; },
    hosted: {
      matches: (id) => !id.startsWith('pi-') && id.includes('-'),
      completed: () => true,
      wake: async (id, claim, text) => {
        calls.push({ op: 'wake', id, claim, text });
      },
    },
  });
  try {
    assert.equal(await delivery.canContactIdle('antigravity-sess-1'), true);
    assert.equal(await delivery.canContactIdle('claude-sess-2'), true);
    assert.equal(await delivery.canContactIdle('zcode-sess-3'), true);

    // Normal idle wake delivers exactly once in reserve -> wake -> confirm -> finish(woken) order.
    delivery.arrived('antigravity-sess-1');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(calls.map((c) => c.op), ['reserve', 'wake', 'confirm', 'finish']);
    assert.equal(calls[1].text, '[huddle] hello from codex');
    assert.equal(calls[3].outcome, 'woken');

    // Uncertain previous wake must NOT replay a second turn.
    calls.length = 0;
    pending = ['claude-sess-2'];
    uncertain = ['m1'];
    delivery.arrived('claude-sess-2');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(calls.map((c) => c.op), ['finish']);
    assert.equal(calls[0].outcome, 'release');
  } finally {
    delivery.close();
  }
});

test('HuddleDelivery hosted wake receipt loss: persistent SQLite dedup, abort clear, fresh ask isolation, tell/pause preserved', async () => {
  const { CrossHarnessTasks } = await import('../dist/services/crossHarnessTasks.js');
  const { SubmissionFailure } = await import('../dist/services/submissionErrors.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-hosted-wake-'));
  const file = path.join(dir, 'cross-harness.sqlite');
  const project = path.join(dir, 'proj');
  fs.mkdirSync(project, { recursive: true });
  const senderId = 'codex-11111111-1111-4111-8111-111111111111';
  const targetId = 'antigravity-22222222-2222-4222-8222-222222222222';
  const sessions = [
    { sessionId: senderId, agent: 'codex', model: 'codex::test', name: 'Sender', projectPath: project, running: true, canSteer: false },
    { sessionId: targetId, agent: 'antigravity', model: 'antigravity::test', name: 'Target', projectPath: project, running: false, canSteer: false },
  ];
  const tasks = new CrossHarnessTasks(file, {
    submit: async () => { throw new Error('submit must not run'); },
    receipt: async () => undefined,
    requestThread: () => undefined,
    events: async () => [],
    running: (id) => sessions.some((s) => s.sessionId === id && s.running),
    allowsUnattributedStart: () => false,
    interrupt: async () => {},
    relate: () => {},
    publishEvent: () => {},
    liveSessions: () => sessions,
    idleMainAdmitted: (id) => id === targetId,
  });
  const readRow = (id) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare('SELECT id,state,kind,hintClaim,wakeTurn,injectedAt,wokenAt,attempts FROM peer_messages WHERE id=?').get(id);
    } finally {
      db.close();
    }
  };
  await tasks.updateHuddleSettings({ mergeDelayMs: 100 });
  const sendAsk = (key, text, kind = 'ask') =>
    tasks.peerSend(senderId, { targetTaskId: targetId, text, kind, clientRequestId: key });
  const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitUntil = async (fn, timeout = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await fn()) return;
      await waitMs(25);
    }
  };
  let available = true;
  let completed = true;
  let wakeImpl = async () => {};
  const wakeTexts = [];
  const origConfirm = tasks.confirmPeerMail.bind(tasks);
  let failConfirmOnce = false;
  tasks.confirmPeerMail = async (id, claim, holdForWake) => {
    if (failConfirmOnce) {
      failConfirmOnce = false;
      throw new Error('simulated confirm receipt loss');
    }
    return origConfirm(id, claim, holdForWake);
  };
  const origReserve = tasks.reservePeerWake.bind(tasks);
  let flipUnavailableAfterReserve = false;
  tasks.reservePeerWake = async (id, claim, turnId, count) => {
    const ok = await origReserve(id, claim, turnId, count);
    if (flipUnavailableAfterReserve) {
      flipUnavailableAfterReserve = false;
      available = false;
    }
    return ok;
  };
  let reserveSeen = false;
  const origFinish = tasks.finishPeerMail.bind(tasks);
  let finishCount = 0;
  tasks.finishPeerMail = async (id, claim, outcome, clearWake) => {
    try {
      return await origFinish(id, claim, outcome, clearWake);
    } finally {
      finishCount++;
    }
  };
  const delivery = new HuddleDelivery(tasks, {
    request: async () => { throw new Error('Codex RPC must not be called'); },
    available: () => available,
    busy: () => false,
    warn: () => {},
    hosted: {
      matches: (id) => id === targetId,
      completed: () => completed,
      wake: async (_id, _claim, text) => {
        wakeTexts.push(text);
        await wakeImpl(text);
      },
    },
  });
  try {
    // 暂停/待审批（available=false）与单条 tell 不唤醒。
    const tellMsg = await sendAsk('tell-1', '普通通知不唤醒', 'tell');
    assert.equal(tellMsg.message.kind, 'tell');
    available = false;
    delivery.arrived(targetId);
    await waitMs(220);
    assert.equal(wakeTexts.length, 0);
    available = true;
    delivery.arrived(targetId);
    await waitMs(220);
    assert.equal(wakeTexts.length, 0);
    assert.equal(readRow(tellMsg.message.messageId).wakeTurn, null);

    // 1. 确定未发：reserve 后、wake 前状态变为不可用 -> 清除 wakeTurn，下次空闲仍可正常唤醒一次。
    const askAbort = await sendAsk('ask-abort', '状态变动取消测试');
    let prevFinish = finishCount;
    flipUnavailableAfterReserve = true;
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    assert.equal(wakeTexts.length, 0);
    const afterAbort = readRow(askAbort.message.messageId);
    assert.equal(afterAbort.wakeTurn, null);
    assert.equal(afterAbort.hintClaim, null);
    assert.equal(afterAbort.attempts, 0);
    prevFinish = finishCount;
    available = true;
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    assert.equal(wakeTexts.length, 1);
    assert.match(wakeTexts[0], /状态变动取消测试/);
    assert.ok(readRow(askAbort.message.messageId).wokenAt);

    // 2. 确定未发：hosted.wake 明确抛 not_started -> 清除 wakeTurn，下次空闲仍可正常唤醒一次。
    const askNotStarted = await sendAsk('ask-not-started', '未启动重投测试');
    prevFinish = finishCount;
    wakeImpl = async () => { throw new SubmissionFailure('not_started', 'Huddle 唤醒仅支持已完成或空闲会话'); };
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    const afterNotStarted = readRow(askNotStarted.message.messageId);
    assert.equal(afterNotStarted.wakeTurn, null);
    assert.equal(afterNotStarted.attempts, 0);
    prevFinish = finishCount;
    wakeImpl = async () => {};
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    assert.equal(wakeTexts.length, 3);
    assert.match(wakeTexts[2], /未启动重投测试/);
    assert.ok(readRow(askNotStarted.message.messageId).wokenAt);

    // 3. 可能已发出：hosted.wake 已受理但 confirmPeerMail 抛错 -> 保留 wakeTurn 并去重，绝不重放。
    const askLost = await sendAsk('ask-lost', '丢回执去重测试');
    prevFinish = finishCount;
    failConfirmOnce = true;
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    const afterLost = readRow(askLost.message.messageId);
    assert.ok(afterLost.wakeTurn && afterLost.wakeTurn.startsWith('hosted:native:'));
    assert.equal(afterLost.hintClaim, null);
    assert.equal(afterLost.injectedAt, null);
    assert.equal(afterLost.wokenAt, null);
    assert.equal(afterLost.attempts, 1);
    assert.equal(afterLost.state, 'inboxed');
    const wakesAfterLoss = wakeTexts.length;
    // 再次 claim/arrived 不得把同一批再次发给模型（信箱中仍有低于阈值的 tell-1，故按 claim 断言）。
    assert.equal(await tasks.claimPeerMail(targetId, true, true), undefined);
    delivery.arrived(targetId);
    await waitMs(220);
    assert.equal(wakeTexts.length, wakesAfterLoss);

    // 4. 独立新 ask 仍能正常唤醒，不被前一条残留的 hosted wakeTurn 堵死。
    const askFresh = await sendAsk('ask-fresh', '独立新问题应唤醒');
    prevFinish = finishCount;
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    assert.equal(wakeTexts.length, wakesAfterLoss + 1);
    assert.match(wakeTexts[wakeTexts.length - 1], /独立新问题应唤醒/);
    assert.doesNotMatch(wakeTexts[wakeTexts.length - 1], /丢回执去重测试/);
    assert.ok(readRow(askFresh.message.messageId).wokenAt);
    assert.equal(readRow(askLost.message.messageId).wokenAt, null);

    // 5. 不确定错误（例如 timeout）：保留 wakeTurn 并计为 retry 去重，绝不重放；同时 confirm 返回 false 也按丢回执去重。
    const askTimeout = await sendAsk('ask-timeout', '超时不确定去重');
    prevFinish = finishCount;
    wakeImpl = async () => { throw new Error('request timed out'); };
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    const afterTimeout = readRow(askTimeout.message.messageId);
    assert.ok(afterTimeout.wakeTurn && afterTimeout.wakeTurn.startsWith('hosted:native:'));
    assert.equal(afterTimeout.attempts, 1);
    assert.equal(afterTimeout.wokenAt, null);
    assert.equal(await tasks.claimPeerMail(targetId, true, true), undefined);
    wakeImpl = async () => {};

    const askConfirmFalse = await sendAsk('ask-confirm-false', '确认返回false去重');
    prevFinish = finishCount;
    tasks.confirmPeerMail = async () => false;
    delivery.arrived(targetId);
    await waitUntil(() => finishCount > prevFinish);
    const afterFalse = readRow(askConfirmFalse.message.messageId);
    assert.ok(afterFalse.wakeTurn && afterFalse.wakeTurn.startsWith('hosted:native:'));
    assert.equal(afterFalse.attempts, 1);
    assert.equal(afterFalse.wokenAt, null);
    assert.equal(await tasks.claimPeerMail(targetId, true, true), undefined);
    tasks.confirmPeerMail = origConfirm;

    // 6. writer_occupied 瞬态锁冲突：释放占位 wakeTurn 并温和退避重排，不计入硬失败熔断额度（连续 4 次后仍可成功投递）。
    const askBusy = await sendAsk('ask-writer-busy', '瞬态锁冲突退避测试');
    let busyCount = 0;
    const origWarn = delivery.host.warn;
    let warnCount = 0;
    delivery.host.warn = () => { warnCount++; };
    prevFinish = finishCount;
    wakeImpl = async () => {
      if (busyCount < 4) {
        busyCount++;
        throw new SubmissionFailure('writer_occupied', '写入端暂时占用');
      }
    };
    delivery.arrived(targetId);
    await waitUntil(() => Boolean(readRow(askBusy.message.messageId).wokenAt), 12000);
    delivery.host.warn = origWarn;
    assert.equal(busyCount, 4, '应连续重试 4 次而不触发 3 次硬失败熔断');
    assert.equal(warnCount, 0, 'writer_occupied 不应记为硬失败告警');
    assert.ok(readRow(askBusy.message.messageId).wokenAt);
    assert.equal(wakeTexts.at(-1)?.includes('瞬态锁冲突退避测试'), true);
  } finally {
    delivery.close();
    await tasks.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
