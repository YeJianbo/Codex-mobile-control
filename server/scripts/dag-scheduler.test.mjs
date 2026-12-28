import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BoundedFixController,
  DagGraphError,
  assertValidDagGraph,
  buildContextInheritance,
  buildNodeContext,
  dagTopologicalOrder,
  detectResourceWaitCycle,
  evaluateDagReadiness,
  validateDagGraph,
} from '../src/services/dagScheduler.ts';
import { ArtifactRegistry, WriteLeaseRegistry } from '../src/services/collaborationArtifacts.ts';
import { WorkflowDagStudio, dagRunScopeKey, resolveDefaultCommandRuntime, sanitizedChildEnv, commandRuntimeFromNodeExe, parseNodeInstallPath, withDefaultAcceptanceChain, DAG_ACCEPTANCE_SUMMARY } from '../src/services/workflowDagStudio.ts';

function artifact(overrides = {}) {
  return {
    scopeKey: 'batch:1',
    artifactId: 'impl-result',
    revision: 1,
    scopeRevision: 1,
    producerTaskId: 'task-A',
    summary: 'implementation done',
    files: ['src/a.ts'],
    contracts: ['ApiV1'],
    verification: { build: 'pass', tests: 'pass' },
    remaining: ['deploy'],
    breaking: false,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

const byId = (result) => new Map(result.nodes.map((node) => [node.nodeId, node]));

// --- Graph validation -------------------------------------------------------

test('validateDagGraph normalizes defaults and accepts taskId/label identities', () => {
  const result = validateDagGraph([
    { taskId: 'root' },
    { label: 'child', dependsOn: ['root'] },
  ]);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.cycles, []);
  const nodes = byId(result);
  assert.equal(nodes.get('root').dependencyMode, 'all_success');
  assert.equal(nodes.get('root').inherit, 'handoff');
  assert.deepEqual(nodes.get('child').dependsOn, ['root']);
  assert.equal(assertValidDagGraph([{ nodeId: 'only' }]).length, 1);
});

test('validateDagGraph rejects unknown dependencies and evaluateDagReadiness throws', () => {
  const nodes = [{ nodeId: 'B', dependsOn: ['ghost'] }];
  const result = validateDagGraph(nodes);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.kind === 'unknown_dependency' && e.dependency === 'ghost'));
  assert.throws(
    () => evaluateDagReadiness(nodes, {}),
    (error) => error instanceof DagGraphError && /unknown dependency 'ghost'/.test(error.message),
  );
});

test('validateDagGraph reports a self-loop with its exact cycle path', () => {
  const result = validateDagGraph([{ nodeId: 'A', dependsOn: ['A'] }]);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.kind === 'self_dependency'));
  assert.deepEqual(result.cycles, [['A', 'A']]);
  assert.match(result.errors[0].message, /A -> A/);
});

test('validateDagGraph reports a multi-hop cycle with its exact node path', () => {
  const result = validateDagGraph([
    { nodeId: 'A', dependsOn: ['B'] },
    { nodeId: 'B', dependsOn: ['C'] },
    { nodeId: 'C', dependsOn: ['A'] },
    { nodeId: 'D', dependsOn: ['A'] },
  ]);
  assert.equal(result.valid, false);
  assert.deepEqual(result.cycles, [['A', 'B', 'C', 'A']]);
  const cycleError = result.errors.find((e) => e.kind === 'cycle');
  assert.equal(cycleError.message, 'dependency cycle: A -> B -> C -> A');
  assert.deepEqual(cycleError.cycle, ['A', 'B', 'C', 'A']);
});

test('validateDagGraph rejects duplicate node ids and malformed fields', () => {
  const dup = validateDagGraph([{ nodeId: 'A' }, { taskId: 'A' }]);
  assert.equal(dup.valid, false);
  assert.ok(dup.errors.some((e) => e.kind === 'duplicate_node'));

  const bad = validateDagGraph([
    { nodeId: 'A', dependencyMode: 'sometimes', maxFixRounds: -1, requiredArtifacts: [{ minRevision: 2 }] },
  ]);
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.kind === 'invalid_dependency_mode'));
  assert.ok(bad.errors.some((e) => e.kind === 'invalid_max_fix_rounds'));
  assert.ok(bad.errors.some((e) => e.kind === 'invalid_required_artifact'));
});

test('dagTopologicalOrder places predecessors before dependents', () => {
  const order = dagTopologicalOrder([
    { nodeId: 'D', dependsOn: ['B', 'C'] },
    { nodeId: 'B', dependsOn: ['A'] },
    { nodeId: 'C', dependsOn: ['A'] },
    { nodeId: 'A' },
  ]);
  assert.equal(order[0], 'A');
  assert.equal(order.at(-1), 'D');
  assert.ok(order.indexOf('B') < order.indexOf('D'));
  assert.ok(order.indexOf('C') < order.indexOf('D'));
});

// --- Resource deadlock detection -------------------------------------------

test('detectResourceWaitCycle merges dependency and resource-holder edges', () => {
  const result = detectResourceWaitCycle([
    { nodeId: 'A', dependsOn: ['B'], holds: ['r1'], waitsFor: ['r2'] },
    { nodeId: 'B', holds: ['r2'], waitsFor: ['r1'] },
  ]);
  assert.equal(result.hasCycle, true);
  assert.equal(result.deadlock, true);
  assert.deepEqual(result.cycle, ['A', 'B', 'A']);
  assert.equal(result.cyclePath, 'A -> B -> A');
  assert.ok(result.resources.includes('r1'));
  assert.ok(result.resources.includes('r2'));
  assert.ok(result.edges.some((e) => e.via === 'dependency'));
  assert.ok(result.edges.some((e) => e.via === 'resource' && e.resourceId === 'r1'));
});

test('detectResourceWaitCycle finds a pure resource-contention cycle and passes acyclic claims', () => {
  const cyclic = detectResourceWaitCycle(
    [{ nodeId: 'A' }, { nodeId: 'B' }],
    [
      { nodeId: 'A', holds: ['r1'], waitsFor: ['r2'] },
      { nodeId: 'B', holds: ['r2'], waitsFor: ['r1'] },
    ],
  );
  assert.equal(cyclic.hasCycle, true);
  assert.deepEqual([...new Set(cyclic.cycle)], ['A', 'B']);

  const acyclic = detectResourceWaitCycle([
    { nodeId: 'A', holds: ['r1'] },
    { nodeId: 'B', waitsFor: ['r1'] },
  ]);
  assert.equal(acyclic.hasCycle, false);
  assert.equal(acyclic.cycle, null);
  assert.equal(acyclic.cyclePath, null);
  assert.deepEqual(acyclic.edges, [{ from: 'B', to: 'A', via: 'resource', resourceId: 'r1' }]);
});

// --- evaluateDagReadiness: all_success / cascade ----------------------------

test('all_success: root ready, pending predecessor waits, completed predecessor readies', () => {
  const nodes = [
    { nodeId: 'A' },
    { nodeId: 'B', dependsOn: ['A'] },
  ];
  let result = evaluateDagReadiness(nodes, {});
  assert.deepEqual(result.readyNodes, ['A']);
  let b = byId(result).get('B');
  assert.equal(b.status, 'waiting');
  assert.deepEqual(b.missingDependencies, ['A']);
  assert.match(b.waitingReason, /Waiting for predecessor\(s\): A/);

  result = evaluateDagReadiness(nodes, new Map([['A', { status: 'completed' }]]));
  // A itself is finished, so only B is newly schedulable.
  assert.equal(byId(result).get('A').status, 'already_finished');
  assert.deepEqual(result.readyNodes, ['B']);
  assert.equal(byId(result).get('B').waitingReason, null);
});

test('all_success: failed predecessor blocks directly and cascades as unreachable downstream', () => {
  const result = evaluateDagReadiness(
    [
      { nodeId: 'A' },
      { nodeId: 'B', dependsOn: ['A'] },
      { nodeId: 'C', dependsOn: ['B'] },
      { nodeId: 'D', dependsOn: ['C'] },
    ],
    { A: { status: 'failed' } },
  );
  const nodes = byId(result);
  assert.equal(nodes.get('B').status, 'blocked_failed');
  assert.deepEqual(nodes.get('B').failedDependencies, ['A']);
  assert.equal(nodes.get('C').status, 'unreachable');
  assert.equal(nodes.get('D').status, 'unreachable');
  assert.deepEqual(result.blockedNodes, ['B']);
  assert.deepEqual(result.unreachableNodes, ['C', 'D']);
  assert.match(nodes.get('C').waitingReason, /can never succeed/);
});

test('cancelled, interrupted and skipped predecessors do not satisfy all_success', () => {
  for (const status of ['cancelled', 'interrupted', 'skipped']) {
    const result = evaluateDagReadiness(
      [{ nodeId: 'A' }, { nodeId: 'B', dependsOn: ['A'] }],
      { A: { status } },
    );
    assert.equal(byId(result).get('B').status, 'blocked_failed', status);
  }
});

// --- evaluateDagReadiness: all_settled / any_success ------------------------

test('all_settled: ready once every predecessor is terminal, even failures', () => {
  const nodes = [
    { nodeId: 'ok' },
    { nodeId: 'bad' },
    { nodeId: 'report', dependsOn: ['ok', 'bad'], dependencyMode: 'all_settled' },
  ];
  let result = evaluateDagReadiness(nodes, { ok: { status: 'completed' } });
  assert.equal(byId(result).get('report').status, 'waiting');
  assert.deepEqual(byId(result).get('report').missingDependencies, ['bad']);

  result = evaluateDagReadiness(nodes, {
    ok: { status: 'completed' },
    bad: { status: 'failed' },
  });
  assert.equal(byId(result).get('report').status, 'ready');
  assert.ok(result.readyNodes.includes('report'));
});

test('any_success: one success readies, all-terminal-without-success blocks, pending waits', () => {
  const nodes = [
    { nodeId: 'A' },
    { nodeId: 'B' },
    { nodeId: 'C', dependsOn: ['A', 'B'], dependencyMode: 'any_success' },
  ];
  let result = evaluateDagReadiness(nodes, {
    A: { status: 'failed' },
    B: { status: 'completed' },
  });
  assert.equal(byId(result).get('C').status, 'ready');

  result = evaluateDagReadiness(nodes, {
    A: { status: 'failed' },
    B: { status: 'cancelled' },
  });
  assert.equal(byId(result).get('C').status, 'blocked_failed');
  assert.match(byId(result).get('C').waitingReason, /without success/);

  result = evaluateDagReadiness(nodes, {
    A: { status: 'failed' },
    B: { status: 'running' },
  });
  assert.equal(byId(result).get('C').status, 'waiting');
});

// --- evaluateDagReadiness: artifact_ready -----------------------------------

test('artifact_ready activates early from ArtifactRegistry revision before producer finishes', () => {
  const registry = new ArtifactRegistry();
  try {
    registry.publish({
      scopeKey: 'batch:1',
      artifactId: 'contract',
      producerTaskId: 'task-A',
      summary: 'contract v1',
    });
    registry.publish({
      scopeKey: 'batch:1',
      artifactId: 'contract',
      producerTaskId: 'task-A',
      summary: 'contract v2',
      contracts: ['ApiV2'],
    });
    const nodes = [
      { nodeId: 'A' },
      {
        nodeId: 'B',
        dependsOn: ['A'],
        dependencyMode: 'artifact_ready',
        requiredArtifacts: [{ scopeKey: 'batch:1', artifactId: 'contract', minRevision: 2 }],
      },
    ];
    // Producer still running, but the artifact contract already reached rev 2.
    const result = evaluateDagReadiness(nodes, { A: { status: 'running' } }, { artifactRegistry: registry });
    const b = byId(result).get('B');
    assert.equal(b.status, 'ready');
    assert.deepEqual(result.readyNodes, ['B']);
    assert.equal(b.satisfiedArtifacts.length, 1);
    assert.equal(b.satisfiedArtifacts[0].actualRevision, 2);
    assert.equal(b.satisfiedArtifacts[0].satisfied, true);
  } finally {
    registry.close();
  }
});

test('artifact_ready blocks when upstream settled without the required revision', () => {
  const registry = new ArtifactRegistry();
  try {
    registry.publish({
      scopeKey: 'batch:1',
      artifactId: 'contract',
      producerTaskId: 'task-A',
      summary: 'only v1',
    });
    const nodes = [
      { nodeId: 'A' },
      {
        nodeId: 'consumer',
        dependsOn: ['A'],
        dependencyMode: 'artifact_ready',
        requiredArtifacts: [{ scopeKey: 'batch:1', artifactId: 'contract', minRevision: 2 }],
      },
      {
        nodeId: 'downstream',
        dependsOn: ['consumer'],
        dependencyMode: 'all_success',
      },
    ];
    const opts = { artifactRegistry: registry };

    // Producer still running: waiting, missing revision is explicit.
    let result = evaluateDagReadiness(nodes, { A: { status: 'running' } }, opts);
    let consumer = byId(result).get('consumer');
    assert.equal(consumer.status, 'waiting');
    assert.equal(consumer.missingArtifacts[0].actualRevision, 1);
    assert.match(consumer.waitingReason, /revision>=2 \(actual revision 1\)/);

    // Producer succeeded but never published rev 2: blocked, downstream unreachable.
    result = evaluateDagReadiness(nodes, { A: { status: 'completed' } }, opts);
    consumer = byId(result).get('consumer');
    assert.equal(consumer.status, 'blocked_failed');
    assert.match(consumer.waitingReason, /settled without producing/);
    assert.equal(byId(result).get('downstream').status, 'unreachable');

    // Producer failed outright: blocked as well.
    result = evaluateDagReadiness(nodes, { A: { status: 'failed' } }, opts);
    assert.equal(byId(result).get('consumer').status, 'blocked_failed');
  } finally {
    registry.close();
  }
});

test('artifact_ready resolves in-memory artifacts and default scope keys', () => {
  const nodes = [
    { nodeId: 'A' },
    {
      nodeId: 'B',
      dependsOn: ['A'],
      dependencyMode: 'artifact_ready',
      requiredArtifacts: [{ artifactId: 'contract', minRevision: 1 }],
    },
  ];
  const ready = evaluateDagReadiness(
    nodes,
    { A: { status: 'pending' } },
    { artifacts: [artifact({ artifactId: 'contract' })], defaultScopeKey: 'batch:1' },
  );
  assert.equal(byId(ready).get('B').status, 'ready');

  const missing = evaluateDagReadiness(nodes, { A: { status: 'pending' } }, { artifacts: [] });
  const b = byId(missing).get('B');
  assert.equal(b.status, 'waiting');
  assert.equal(b.missingArtifacts[0].actualRevision, undefined);
  assert.match(b.waitingReason, /not published/);
});

// --- evaluateDagReadiness: manual / self states -----------------------------

test('manual: needs completed predecessors and approval, failure blocks', () => {
  const nodes = [
    { nodeId: 'A' },
    { nodeId: 'B', dependsOn: ['A'], dependencyMode: 'manual' },
  ];
  let result = evaluateDagReadiness(nodes, { A: { status: 'completed' } });
  let b = byId(result).get('B');
  assert.equal(b.status, 'waiting_manual');
  assert.match(b.waitingReason, /manual approval/);
  assert.deepEqual(result.waitingManualNodes, ['B']);

  result = evaluateDagReadiness(nodes, {
    A: { status: 'completed' },
    B: { manualApproved: true },
  });
  assert.equal(byId(result).get('B').status, 'ready');

  result = evaluateDagReadiness(nodes, { B: { manualApproved: true } }, { manualApprovedNodeIds: ['B'] });
  b = byId(result).get('B');
  assert.equal(b.status, 'waiting_manual');
  assert.deepEqual(b.missingDependencies, ['A']);

  result = evaluateDagReadiness(nodes, {
    A: { status: 'failed' },
    B: { manualApproved: true },
  });
  assert.equal(byId(result).get('B').status, 'blocked_failed');
});

test('running and finished nodes are not reported schedulable', () => {
  const result = evaluateDagReadiness(
    [{ nodeId: 'A' }, { nodeId: 'B' }],
    { A: { status: 'running' }, B: { status: 'completed' } },
  );
  const nodes = byId(result);
  assert.equal(nodes.get('A').status, 'running');
  assert.equal(nodes.get('B').status, 'already_finished');
  assert.deepEqual(result.readyNodes, []);
});

// --- BoundedFixController ---------------------------------------------------

const fixChain = [
  { nodeId: 'impl', nodeKind: 'agent' },
  { nodeId: 'build', nodeKind: 'build', dependsOn: ['impl'] },
  { nodeId: 'verify', nodeKind: 'verify', dependsOn: ['build'] },
];

test('bounded repair decisions agree with JS limits for fallback and hard cap',()=>{
  for(const candidate of [undefined,0,1,3,10,-1,1.5,NaN,Infinity]){
    const controller=new BoundedFixController({nodes:[{nodeId:'impl',nodeKind:'agent',maxFixRounds:candidate}],
      defaultMaxFixRounds:2,hardMaxFixRounds:3});
    const limit=Math.min(Number.isInteger(candidate)&&candidate>=0?candidate:2,3);
    for(let used=0;used<=limit;used++){
      assert.equal(controller.canAutoFix('impl'),used<limit);
      const decision=controller.recordFailure('impl');
      assert.equal(decision.maxFixRounds,limit);
      assert.equal(decision.escalate,used>=limit);
    }
  }
});

test('BoundedFixController rolls back to the responsible agent and escalates at the cap', () => {
  const controller = new BoundedFixController({ nodes: fixChain });

  let decision = controller.recordFailure({ failedNodeId: 'build', failureKind: 'build', error: 'tsc failed' });
  assert.equal(decision.action, 'rollback_to_responsible');
  assert.equal(decision.responsibleNodeId, 'impl');
  assert.equal(decision.fixRound, 1);
  assert.equal(decision.maxFixRounds, 2);
  assert.equal(decision.escalateParent, false);

  decision = controller.recordFailure({ failedNodeId: 'verify' });
  assert.equal(decision.responsibleNodeId, 'impl');
  assert.equal(decision.fixRound, 2);
  assert.equal(decision.escalateParent, false);

  decision = controller.recordFailure({ failedNodeId: 'build' });
  assert.equal(decision.action, 'escalate_parent');
  assert.equal(decision.responsibleNodeId, 'impl');
  assert.equal(decision.fixRound, 2);
  assert.equal(decision.maxFixRounds, 2);
  assert.equal(decision.escalateParent, true);
  assert.equal(decision.escalate, true);

  // The cap is never exceeded, no matter how often failure is reported.
  decision = controller.recordFailure({ failedNodeId: 'verify' });
  assert.equal(decision.fixRound, 2);
  assert.equal(controller.getFixRound('impl'), 2);
  assert.equal(controller.canAutoFix('build'), false);
  assert.deepEqual(controller.snapshot().escalatedResponsibleNodeIds, ['impl']);
  assert.equal(controller.history.length, 4);
});

test('BoundedFixController honors per-node maxFixRounds=0 and the hard cap', () => {
  const zero = new BoundedFixController({
    nodes: [{ nodeId: 'impl', nodeKind: 'agent', maxFixRounds: 0 }],
  });
  let decision = zero.recordFailure('impl');
  assert.equal(decision.action, 'escalate_parent');
  assert.equal(decision.fixRound, 0);
  assert.equal(decision.maxFixRounds, 0);

  const capped = new BoundedFixController({
    hardMaxFixRounds: 3,
    nodes: [
      { nodeId: 'impl', nodeKind: 'agent', maxFixRounds: 99 },
      { nodeId: 'build', nodeKind: 'build', dependsOn: ['impl'] },
    ],
  });
  for (let round = 1; round <= 3; round += 1) {
    decision = capped.recordFailure({ failedNodeId: 'build' });
    assert.equal(decision.action, 'rollback_to_responsible');
    assert.equal(decision.fixRound, round);
    assert.equal(decision.maxFixRounds, 3);
  }
  decision = capped.recordFailure({ failedNodeId: 'build' });
  assert.equal(decision.action, 'escalate_parent');
  assert.equal(decision.fixRound, 3);
  assert.equal(capped.hardMaxFixRounds, 3);
});

test('BoundedFixController resets budget on verify success and supports explicit responsibility', () => {
  const controller = new BoundedFixController({ nodes: fixChain });
  controller.recordFailure({ failedNodeId: 'build' });
  assert.equal(controller.getFixRound('impl'), 1);

  const reset = controller.recordSuccess('verify');
  assert.equal(reset.responsibleNodeId, 'impl');
  assert.equal(reset.previousFixRound, 1);
  assert.equal(controller.getFixRound('impl'), 0);

  const again = controller.recordFailure({ failedNodeId: 'test-9', responsibleNodeId: 'owner-x' });
  assert.equal(again.responsibleNodeId, 'owner-x');
  assert.equal(again.fixRound, 1);

  const byKind = new BoundedFixController({
    nodes: fixChain,
    responsibleByNodeKind: { test: 'impl' },
  });
  assert.equal(
    byKind.recordFailure({ failedNodeId: 'tests', failureKind: 'test' }).responsibleNodeId,
    'impl',
  );

  assert.throws(() => new BoundedFixController({ hardMaxFixRounds: -1 }), /hardMaxFixRounds/);
});

// --- Context inheritance ----------------------------------------------------

test('none passes only the current task and leaks no upstream material', () => {
  const result = buildContextInheritance('none', {
    currentTask: 'review the diff independently',
    upstreamArtifacts: [artifact({ summary: 'SECRET-UPSTREAM-SUMMARY' })],
    messages: [{ messageId: 'm1', text: 'SECRET-MESSAGE' }],
  });
  assert.equal(result.mode, 'none');
  assert.match(result.text, /review the diff independently/);
  assert.doesNotMatch(result.text, /SECRET/);
  assert.equal(result.includedUpstream, false);
  assert.deepEqual(result.artifacts, []);
  assert.deepEqual(result.selectedMessageIds, []);
});

test('handoff summarizes artifacts, verification, files, contracts and remaining without raw chat', () => {
  const result = buildContextInheritance('handoff', {
    upstreamArtifacts: [
      artifact(),
      artifact({ artifactId: 'tests-result', summary: '42 tests green', files: ['src/b.ts'], contracts: [], remaining: [], verification: { tests: '42 pass' } }),
    ],
    messages: [{ messageId: 'm1', text: 'SECRET-RAW-CHAT' }],
  });
  assert.match(result.text, /\[handoff\]/);
  assert.match(result.text, /implementation done/);
  assert.match(result.text, /42 tests green/);
  assert.match(result.text, /build=pass/);
  assert.match(result.text, /ApiV1/);
  assert.match(result.text, /src\/a\.ts/);
  assert.match(result.text, /Remaining: deploy/);
  assert.doesNotMatch(result.text, /SECRET-RAW-CHAT/);
  assert.equal(result.includedUpstream, true);
  assert.deepEqual(result.artifactIds, ['impl-result', 'tests-result']);
  assert.deepEqual(result.changedFiles, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(result.contracts, ['ApiV1']);
  assert.deepEqual(result.remaining, ['deploy']);
  assert.equal(result.verification.build, 'pass');
});

test('handoff honors the char budget and reports omitted material', () => {
  const result = buildContextInheritance('handoff', {
    charBudget: 140,
    upstreamArtifacts: [
      artifact({ summary: 'x'.repeat(200) }),
      artifact({ artifactId: 'second', summary: 'another long summary '.repeat(10) }),
    ],
    changedFiles: ['a.ts', 'b.ts'],
  });
  assert.ok(result.text.length <= 140, `text length ${result.text.length} exceeds budget`);
  assert.equal(result.charCount, result.text.length);
  assert.equal(result.truncated, true);
  assert.ok(result.omitted.length > 0);
});

test('selective includes only whitelisted artifacts, messages and files', () => {
  const result = buildContextInheritance('selective', {
    selectiveSource: { artifactIds: ['keep'], messageIds: ['m1'], files: ['keep.ts'] },
    upstreamArtifacts: [
      artifact({ artifactId: 'keep', summary: 'KEEP-ARTIFACT' }),
      artifact({ artifactId: 'drop', summary: 'DROP-ARTIFACT' }),
    ],
    messages: [
      { messageId: 'm1', text: 'KEEP-MESSAGE' },
      { messageId: 'm2', text: 'DROP-MESSAGE' },
    ],
    fileExcerpts: { 'keep.ts': 'KEEP-EXCERPT', 'drop.ts': 'DROP-EXCERPT' },
  });
  assert.match(result.text, /KEEP-ARTIFACT/);
  assert.match(result.text, /KEEP-MESSAGE/);
  assert.match(result.text, /KEEP-EXCERPT/);
  assert.doesNotMatch(result.text, /DROP/);
  assert.deepEqual(result.artifactIds, ['keep']);
  assert.deepEqual(result.selectedMessageIds, ['m1']);
  assert.deepEqual(result.selectedFiles, ['keep.ts']);
});

test('selective reports unavailable whitelist entries as omitted and respects budget', () => {
  const missing = buildContextInheritance('selective', {
    selectiveSource: { artifactIds: ['ghost'], messageIds: ['nope'] },
    upstreamArtifacts: [artifact()],
  });
  assert.ok(missing.omitted.includes('artifact:ghost'));
  assert.ok(missing.omitted.includes('message:nope'));
  assert.deepEqual(missing.artifactIds, []);

  const budgeted = buildContextInheritance('selective', {
    charBudget: 90,
    selectiveSource: { files: ['a.ts', 'b.ts', 'c.ts'] },
    fileExcerpts: { 'a.ts': 'A'.repeat(80), 'b.ts': 'B'.repeat(80), 'c.ts': 'C'.repeat(80) },
  });
  assert.ok(budgeted.text.length <= 90);
  assert.equal(budgeted.truncated, true);
});

test('resume marks the reused session and carries only the incremental hint', () => {
  const result = buildContextInheritance('resume', {
    resumeChildId: 'child-9',
    incrementalHint: 'fix the failing typecheck only',
    upstreamArtifacts: [artifact({ summary: 'SECRET-UPSTREAM' })],
    messages: [{ messageId: 'm1', text: 'SECRET-CHAT' }],
  });
  assert.equal(result.resumeChildId, 'child-9');
  assert.match(result.text, /Resume session: child-9/);
  assert.match(result.text, /fix the failing typecheck only/);
  assert.doesNotMatch(result.text, /SECRET/);
  assert.equal(result.includedUpstream, false);
  assert.deepEqual(result.artifacts, []);

  assert.throws(() => buildContextInheritance('resume', {}), /resumeChildId/);
});

test('buildContextInheritance rejects invalid modes and budgets; buildNodeContext uses node.inherit', () => {
  assert.throws(() => buildContextInheritance('everything', {}), /mode must be one of/);
  assert.throws(() => buildContextInheritance('handoff', { charBudget: 0 }), /charBudget/);

  const none = buildNodeContext({ nodeId: 'reviewer', inherit: 'none' }, { currentTask: 'audit it' });
  assert.equal(none.mode, 'none');
  assert.match(none.text, /audit it/);

  const selective = buildNodeContext(
    { nodeId: 'next', selectiveSource: { artifactIds: ['impl-result'] } },
    { upstreamArtifacts: [artifact()] },
  );
  // Default inherit is handoff; selectiveSource alone does not switch modes.
  assert.equal(selective.mode, 'handoff');

  const explicit = buildNodeContext(
    { nodeId: 'next', inherit: 'selective', selectiveSource: { artifactIds: ['impl-result'] } },
    { upstreamArtifacts: [artifact()] },
  );
  assert.equal(explicit.mode, 'selective');
  assert.deepEqual(explicit.artifactIds, ['impl-result']);
});

// --- WorkflowDagStudio service (mixed agent + deterministic DAG) ----------

class FakeDagTasks {
  constructor() {
    this.batches = new Map(); this.roundsByTask = new Map(); this.texts = new Map();
    this.batchCalls = 0; this.stopped = []; this.stopCalls = 0; this.cancelQueuedCalls = 0;
    this.linkedMap = new Map(); this.writableByTask = new Map(); this.inspectErrors = new Map();
  }
  linked(id) { return this.linkedMap.get(id); }
  async batchStart(input) {
    this.batchCalls += 1;
    const members = input.tasks.map((task, i) => {
      const taskId = `${input.id}-task-${i}`;
      const roundId = `${input.id}-round-${i}`;
      this.roundsByTask.set(taskId, [{roundId, state: 'running', result: '', error: undefined}]);
      this.texts.set(taskId, task.text);
      return {taskId, roundId, ordinal: i, label: task.name ?? null, model: task.model, state: 'running', result: '', resultVersion: null, key: task.key ?? null, dependsOn: [], afterTaskId: null};
    });
    const snapshot = {batchId: input.id, parentId: input.parentId, wakeOn: input.wakeOn ?? 'all', delivery: input.delivery ?? 'callback', createdAt: new Date().toISOString(), members};
    this.batches.set(input.id, snapshot);
    return snapshot;
  }
  roundOf(taskId, roundId) { return (this.roundsByTask.get(taskId) ?? []).find((round) => round.roundId === roundId); }
  batchBinding(batchId, parentId, key, taskId) {
    const snapshot = this.batches.get(batchId);
    if (!snapshot || snapshot.parentId !== parentId) return undefined;
    const member = snapshot.members.find((candidate) => candidate.key === key)
      ?? (taskId ? snapshot.members.find((candidate) => candidate.taskId === taskId) : undefined);
    return member ? {taskId: member.taskId, roundId: member.roundId} : undefined;
  }
  async inspect(taskId, options) {
    const failures = this.inspectErrors.get(taskId) ?? 0;
    if (failures > 0) { this.inspectErrors.set(taskId, failures - 1); throw Error('inspect boom'); }
    const rounds = this.roundsByTask.get(taskId);
    if (!rounds) throw Error('子任务不存在');
    const round = options?.roundId ? rounds.find((candidate) => candidate.roundId === options.roundId) : rounds.at(-1);
    if (!round) throw Error('轮次不存在');
    return {
      id: taskId, state: round.state, result: round.result ?? '', error: round.error, turnId: `turn-${taskId}`,
      rounds: rounds.map((candidate) => ({id: candidate.roundId})),
      ...(round.state === 'queued' ? {queueReason: '排队中'} : {}),
      ...(this.writableByTask.has(taskId) ? {writablePaths: JSON.stringify(this.writableByTask.get(taskId))} : {}),
    };
  }
  async stop(taskId) { this.stopCalls += 1; this.stopped.push(taskId); const latest = (this.roundsByTask.get(taskId) ?? []).at(-1); if (latest?.state === 'running') latest.state = 'interrupted'; return this.inspect(taskId); }
  async cancelQueuedBatchRound(batchId, taskId) {
    this.cancelQueuedCalls += 1;
    const round = (this.roundsByTask.get(taskId) ?? [])[0];
    if (!round || round.state !== 'queued') throw Error('排队轮次已晋升或已结束，无法取消');
    round.state = 'cancelled';
    return {taskId, batchId, roundId: round.roundId, state: 'cancelled'};
  }
  complete(taskId, result = 'done') { const latest = (this.roundsByTask.get(taskId) ?? []).at(-1); if (latest) { latest.state = 'completed'; latest.result = result; latest.error = undefined; } }
  fail(taskId, error) { const latest = (this.roundsByTask.get(taskId) ?? []).at(-1); if (latest) { latest.state = 'failed'; latest.result = ''; latest.error = error; } }
  setQueued(taskId) { (this.roundsByTask.get(taskId) ?? [])[0].state = 'queued'; }
  startFollowup(taskId) { const roundId = `${taskId}-round-followup`; this.roundsByTask.get(taskId).push({roundId, state: 'running', result: '', error: undefined}); return roundId; }
}

function dagStudioFixture(t, tasks, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dag-studio-'));
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const artifacts = new ArtifactRegistry(':memory:');
  const makeService = () => { const created = new WorkflowDagStudio({
    file: path.join(dir, 'runs.sqlite'), tasks, artifacts, pollIntervalMs: 10,
    resolveParent: async (id) => ({id, title: 'Parent', projectPath: dir}),
    listParents: async () => [{id: 'parent-1', title: 'Parent', projectPath: dir, commandAccess: true}],
    listModels: async () => [{model: 'm1', name: 'Model One', reasoningEfforts: ['low', 'high']}, {model: 'm2', name: 'Model Two', reasoningEfforts: []}],
    resolveCommandAccess: async (id, projectPath) => ({allowed: true, projectPath}),
    commandRuntime: () => ({nodeExe: 'fake-node', npmCli: 'fake-npm.js'}),
    ...overrides,
    gitInspector: async () => ({files: [{path: 'src/a.ts', insertions: 3, deletions: 1, binary: false}, {path: 'src/b.ts', insertions: 2, deletions: 0, binary: false}]}),
  }); services.push(created); return created; };
  const service = makeService();
  service.start();
  return {service, makeService, tasks, artifacts, dir};
}

// Dispatch is persisted before the batch returns its task IDs.
function boundAgent(node) { return node.status === 'running' && Boolean(node.taskId); }

async function waitForDag(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw Error('waitForDag timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('dag studio catalog exposes only enabled types and rejects unsafe input', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  tasks.linkedMap.set('child-parent', {id: 'task-x', workflowRunId: null});
  const catalog = await service.catalog();
  assert.deepEqual(catalog.types, ['agent', 'diff', 'condition', 'barrier', 'handoff']);
  assert.deepEqual(catalog.models.map((model) => model.model), ['m1', 'm2']);
  assert.equal(catalog.parents[0].id, 'parent-1');
  const base = {parentId: 'parent-1', title: 'x'};
  await assert.rejects(service.startRun({...base, requestId: 'bad-build', nodes: [{id: 'b', type: 'build', dependsOn: []}]}), /命令预设不可用/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-model', nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'nope', text: 'hi'}]}), /不可派发/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-cycle', nodes: [
    {id: 'a', type: 'agent', dependsOn: ['b'], model: 'm1', text: 'a'},
    {id: 'b', type: 'agent', dependsOn: ['a'], model: 'm1', text: 'b'},
  ]}), /DAG 图无效/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-cond', nodes: [{id: 'c', type: 'condition', dependsOn: [], condition: {field: 'success'}}]}), /equals 或 gt/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-cmd', nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'hi', command: 'rm -rf'}]}), /不支持的字段/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-self', nodes: [{id: 'a', type: 'agent', dependsOn: ['a'], model: 'm1', text: 'hi'}]}), /不能依赖自身/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-dup-dep', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'a'},
    {id: 'b', type: 'agent', dependsOn: ['a', 'a'], model: 'm1', text: 'b'},
  ]}), /dependsOn 重复/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-dup-path', nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'hi', paths: ['x.ts', 'x.ts']}]}), /paths 重复/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-cond-deps', nodes: [{id: 'c', type: 'condition', dependsOn: [], condition: {field: 'success', equals: true}}]}), /恰好依赖一个/);
  await assert.rejects(service.startRun({...base, requestId: 'bad-cond-deps2', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'a'},
    {id: 'b', type: 'agent', dependsOn: [], model: 'm1', text: 'b'},
    {id: 'c', type: 'condition', dependsOn: ['a', 'b'], condition: {field: 'success', equals: true}},
  ]}), /恰好依赖一个/);
  await assert.rejects(service.startRun({parentId: 'child-parent', requestId: 'bad-child-parent', title: 'x', nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'hi'}]}), /子会话不能作为 DAG 父会话/);
  assert.deepEqual(catalog.parents[0].commandTypes, []);
  assert.ok(!catalog.types.includes('build'));
});

test('dag studio catalog exposes per-parent commandTypes from same-name npm scripts', async (t) => {
  const {service, dir} = dagStudioFixture(t, new FakeDagTasks());
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'build-it', test: 'test-it'}}));
  const catalog = await service.catalog();
  assert.deepEqual(catalog.parents[0].commandTypes, ['build', 'test']);
  assert.ok(catalog.types.includes('build') && catalog.types.includes('test') && !catalog.types.includes('verify'));
});

test('dag studio pins committed siblings on lost replies and omits task history from polls', async (t) => {
  const tasks = new FakeDagTasks();
  const start = tasks.batchStart.bind(tasks);
  const read = tasks.batchBinding.bind(tasks);
  const inspect = tasks.inspect.bind(tasks);
  let reads = 0, syncReads = 0, poll;
  tasks.batchStart = async input => {
    await start(input);
    throw Error('lost reply after durable commit');
  };
  tasks.batchBinding = () => { syncReads++; throw Error('unexpected single lookup'); };
  tasks.batchBindings = async items => {
    reads++;
    return items.map(({batchId, parentId, key, taskId}) => read(batchId, parentId, key, taskId) ?? null);
  };
  tasks.inspect = async (...args) => ({
    ...await inspect(...args), roleContext: 'sensitive', rounds: [{id: 'old-round'}],
  });
  const {service} = dagStudioFixture(t, tasks);
  const write = service.dagWriteRust.bind(service);
  service.dagWriteRust = async input => {
    if (input.action === 'pollBatch' && input.outcomes[0].inspected?.state === 'completed') poll = input.outcomes;
    return write(input);
  };
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'lost-binding', title: 'Lost', autoAccept: false,
    nodes: ['a','b'].map(id => ({id, type:'agent', dependsOn:[], model:'m1', text:id}))});
  await waitForDag(() => service.detailRun(run.id).nodes.every(boundAgent));
  const data = '😀'.repeat(4000);
  for (const node of service.detailRun(run.id).nodes) tasks.complete(node.taskId, data + 'x'.repeat(60000));
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  assert.equal(tasks.batchCalls, 1);
  assert.equal(reads, 1);
  assert.equal(syncReads, 0);
  assert.equal(poll[0].inspected.result, data + 'x');
  assert.equal('roleContext' in poll[0].inspected, false);
  assert.equal('rounds' in poll[0].inspected, false);
  assert.equal(service.detailRun(run.id).nodes[0].summary, data + '…（已截断）');
});

test('dag studio polls frozen persisted rounds through one batch projection and keeps running nodes on inspect', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const inspect = tasks.inspect.bind(tasks);
  const inspectCounts = new Map();
  tasks.inspect = async (...args) => {
    const taskId = args[0];
    inspectCounts.set(taskId, (inspectCounts.get(taskId) ?? 0) + 1);
    return inspect(...args);
  };
  const projectionCalls = [];
  tasks.dagPollProjections = async items => {
    projectionCalls.push(items.map(item => ({...item})));
    return items.map(({taskId, roundId}) => {
      const round = tasks.roundOf(taskId, roundId);
      if (!round || round.state === 'running' || round.state === 'queued') return null;
      return {
        taskId, roundId, state: round.state,
        writablePaths: tasks.writableByTask.has(taskId) ? JSON.stringify(tasks.writableByTask.get(taskId)) : null,
        result: 'projected ' + round.result, error: round.error,
      };
    });
  };
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'poll-projection', title: 'Proj', autoAccept: false,
    nodes: ['a', 'b'].map(id => ({id, type: 'agent', dependsOn: [], model: 'm1', text: id}))});
  await waitForDag(() => service.detailRun(run.id).nodes.every(boundAgent));
  const [nodeA, nodeB] = service.detailRun(run.id).nodes;
  const aTaskId = nodeA.taskId, bTaskId = nodeB.taskId;
  const aRoundId = tasks.roundsByTask.get(aTaskId)[0].roundId;
  tasks.writableByTask.set(aTaskId, ['src']);
  tasks.complete(aTaskId, 'done');
  await waitForDag(() => service.detailRun(run.id).nodes.find(node => node.id === 'a').status === 'succeeded');
  assert.ok(projectionCalls.some(call => call.length === 2
    && call.some(item => item.taskId === aTaskId && item.roundId === aRoundId)
    && call.every(item => item.parentId === 'parent-1')));
  assert.ok((inspectCounts.get(bTaskId) ?? 0) > 0, 'running member still uses inspect');
  const projectedA = service.detailRun(run.id).nodes.find(node => node.id === 'a');
  assert.equal(projectedA.summary, 'projected done');
  assert.deepEqual(projectedA.leasePaths, ['src']);
  tasks.complete(bTaskId, 'b done');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
});

test('dag studio falls back to inspect when poll projection fails', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const inspect = tasks.inspect.bind(tasks);
  let failed = false, inspectedAfterFailure = 0;
  tasks.inspect = async (...args) => {
    if (failed) inspectedAfterFailure += 1;
    return inspect(...args);
  };
  tasks.dagPollProjections = async () => { failed = true; throw Error('projection down'); };
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'poll-projection-fail', title: 'ProjFail', autoAccept: false,
    nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'a'}]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes[0]));
  tasks.complete(service.detailRun(run.id).nodes[0].taskId, 'inspect done');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  assert.ok(inspectedAfterFailure > 0);
  assert.equal(service.detailRun(run.id).nodes[0].summary, 'inspect done');
});

test('dag studio keeps an unbound node unchanged when binding reads fail', async (t) => {
  const tasks = new FakeDagTasks();
  const start = tasks.batchStart.bind(tasks);
  tasks.batchStart = async input => { await start(input); throw Error('lost reply'); };
  tasks.batchBindings = async () => { throw Error('batch bindings down'); };
  tasks.batchBinding = () => { throw Error('batch binding down'); };
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args); };
  t.after(() => { console.error = original; });
  const {service} = dagStudioFixture(t, tasks);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'binding-read-fail', title: 'BindFail', autoAccept: false,
    nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'a'}]});
  await waitForDag(() => errors.filter(args => String(args[0]).includes('批次绑定读取失败，保持节点现状')).length >= 2);
  const node = service.detailRun(run.id).nodes[0];
  assert.equal(tasks.batchCalls, 1);
  assert.equal(node.status, 'running');
  assert.equal(node.taskId, undefined);
  assert.ok(node.batchId);
  assert.ok(!errors.some(args => String(args[0]).includes('节点回到排队')));
});

test('dag studio runs a mixed agent/diff/condition/barrier/handoff graph idempotently', async (t) => {
  const tasks = new FakeDagTasks();
  const {service, artifacts} = dagStudioFixture(t, tasks);
  const input = {parentId: 'parent-1', requestId: 'mixed-1', title: 'Mixed', wakeOn: 'all', nodes: [
    {id: 'impl', type: 'agent', dependsOn: [], model: 'm1', effort: 'low', text: 'implement it'},
    {id: 'changes', type: 'diff', dependsOn: ['impl']},
    {id: 'has_changes', type: 'condition', dependsOn: ['changes'], condition: {field: 'diffStat.filesChanged', gt: 1}},
    {id: 'review', type: 'agent', dependsOn: ['has_changes'], model: 'm1', text: 'review the change'},
    {id: 'gate', type: 'barrier', dependsOn: ['review', 'has_changes'], mode: 'all_success'},
    {id: 'done', type: 'handoff', dependsOn: ['gate'], summary: 'all done'},
  ]};
  const {run, duplicate} = await service.startRun(input);
  assert.equal(duplicate, false);
  const replay = await service.startRun(input);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.run.id, run.id);
  await waitForDag(() => tasks.batchCalls >= 1 && boundAgent(service.detailRun(run.id).nodes[0]));
  tasks.complete(service.detailRun(run.id).nodes.find((node) => node.id === 'impl').taskId, 'impl finished');
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes.find((node) => node.id === 'review')));
  const reviewTaskId = service.detailRun(run.id).nodes.find((node) => node.id === 'review').taskId;
  assert.match(tasks.texts.get(reviewTaskId), /condition diffStat\.filesChanged=2 matched=true/);
  tasks.complete(reviewTaskId, 'review ok');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  const final = service.detailRun(run.id);
  assert.equal(final.wakeOn, 'all');
  assert.ok(final.nodes.every((node) => node.status === 'succeeded'));
  assert.equal(final.nodes.find((node) => node.id === 'changes').evidence.diffStat.filesChanged, 2);
  assert.equal(final.nodes.find((node) => node.id === 'has_changes').evidence.conditionMatched, true);
  assert.ok(artifacts.get(dagRunScopeKey(run.id), 'done'));
  assert.equal(tasks.batchCalls, 2);
  await assert.rejects(service.startRun({...input, title: 'Different'}), /已用于其他 DAG 参数/);
});

test('dag studio restart resumes polling without re-dispatching agent nodes', async (t) => {
  const tasks = new FakeDagTasks();
  const {service, makeService} = dagStudioFixture(t, tasks);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'restart-1', title: 'Restart', nodes: [
    {id: 'only', type: 'agent', dependsOn: [], model: 'm1', text: 'long task'},
  ]});
  await waitForDag(() => tasks.batchCalls >= 1 && boundAgent(service.detailRun(run.id).nodes[0]));
  const taskId = service.detailRun(run.id).nodes[0].taskId;
  assert.ok(taskId);
  await service.close();
  const resumed = makeService();
  resumed.start();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(tasks.batchCalls, 1);
  tasks.complete(taskId, 'after restart');
  await waitForDag(() => resumed.detailRun(run.id).status === 'succeeded');
  assert.equal(tasks.batchCalls, 1);
});

test('dag studio stop cancels running and queued nodes without dispatching downstream', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'stop-1', title: 'Stop', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: ['a'], model: 'm1', text: 'second'},
  ]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes.find((node) => node.id === 'a')));
  const taskId = service.detailRun(run.id).nodes.find((node) => node.id === 'a').taskId;
  const stopped = await service.stopRun(run.id);
  assert.equal(stopped.status, 'cancelled');
  assert.ok(tasks.stopped.includes(taskId));
  assert.equal(stopped.nodes.find((node) => node.id === 'b').status, 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(tasks.batchCalls, 1);
});

test('dag studio failed agent blocks all_success downstream while an all_settled barrier settles', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'fail-1', title: 'Fail', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: ['a'], model: 'm1', text: 'second'},
    {id: 'gate', type: 'barrier', dependsOn: ['a', 'b'], mode: 'all_settled'},
  ]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes.find((node) => node.id === 'a')));
  tasks.fail(service.detailRun(run.id).nodes.find((node) => node.id === 'a').taskId, 'boom');
  await waitForDag(() => ['failed', 'blocked', 'succeeded'].includes(service.detailRun(run.id).status));
  const final = service.detailRun(run.id);
  assert.equal(final.status, 'failed');
  assert.equal(final.nodes.find((node) => node.id === 'a').status, 'failed');
  assert.equal(final.nodes.find((node) => node.id === 'b').status, 'blocked');
  assert.equal(final.nodes.find((node) => node.id === 'gate').status, 'succeeded');
});

test('dag studio selective reads stay in-project and leasePaths show real batch leases only', async (t) => {
  const tasks = new FakeDagTasks();
  const {service, dir} = dagStudioFixture(t, tasks);
  fs.writeFileSync(path.join(dir, 'sel.txt'), 'SELECTIVE-OK');
  fs.writeFileSync(path.join(dir, '.env'), 'ENV-SECRET');
  const outsideName = `dag-outside-${process.pid}.txt`;
  fs.writeFileSync(path.join(os.tmpdir(), outsideName), 'OUTSIDE-SECRET');
  t.after(() => fs.rmSync(path.join(os.tmpdir(), outsideName), {force: true}));
  let junctionRel = null;
  try {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dag-outside-dir-'));
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'JUNCTION-SECRET');
    fs.symlinkSync(outsideDir, path.join(dir, 'linkdir'), 'junction');
    junctionRel = 'linkdir/secret.txt';
    t.after(() => fs.rmSync(outsideDir, {recursive: true, force: true}));
  } catch { junctionRel = null; }
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'selective-1', title: 'Sel', nodes: [
    {id: 'reader', type: 'agent', dependsOn: [], model: 'm1', text: 'read selectively', contextMode: 'selective', paths: ['sel.txt', `../${outsideName}`, '.env', ...(junctionRel ? [junctionRel] : [])]},
  ]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes[0]));
  const running = service.detailRun(run.id).nodes[0];
  const dispatchText = tasks.texts.get(running.taskId);
  assert.match(dispatchText, /SELECTIVE-OK/);
  assert.doesNotMatch(dispatchText, /ENV-SECRET|OUTSIDE-SECRET|JUNCTION-SECRET/);
  assert.equal(running.leasePaths, undefined);
  tasks.writableByTask.set(running.taskId, [path.join(dir, 'src')]);
  await waitForDag(() => service.detailRun(run.id).nodes[0].leasePaths?.length === 1);
  tasks.complete(running.taskId, 'done');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  assert.deepEqual(service.detailRun(run.id).nodes[0].leasePaths, [path.join(dir, 'src')]);
});

test('dag studio stop cancels the pinned queued batch round and never mis-kills a newer round', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const agentNode = {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'};
  const first = await service.startRun({parentId: 'parent-1', requestId: 'stop-round-1', title: 'S1', nodes: [agentNode]});
  await waitForDag(() => boundAgent(service.detailRun(first.run.id).nodes[0]));
  tasks.setQueued(service.detailRun(first.run.id).nodes[0].taskId);
  const stoppedFirst = await service.stopRun(first.run.id);
  assert.equal(stoppedFirst.status, 'cancelled');
  assert.equal(tasks.cancelQueuedCalls, 1);
  assert.equal(tasks.stopCalls, 0);
  const second = await service.startRun({parentId: 'parent-1', requestId: 'stop-round-2', title: 'S2', nodes: [agentNode]});
  await waitForDag(() => boundAgent(service.detailRun(second.run.id).nodes[0]));
  const secondTaskId = service.detailRun(second.run.id).nodes[0].taskId;
  tasks.startFollowup(secondTaskId);
  const stoppedSecond = await service.stopRun(second.run.id);
  assert.equal(stoppedSecond.status, 'cancelled');
  assert.equal(tasks.stopCalls, 0);
  assert.match(stoppedSecond.nodes[0].error ?? '', /误杀/);
  assert.equal(tasks.roundsByTask.get(secondTaskId).at(-1).state, 'running');
});

test('dag studio fails a node after repeated inspect failures and does not rewrite unchanged polls', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'poll-1', title: 'Poll', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
  ]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes[0]));
  const taskId = service.detailRun(run.id).nodes[0].taskId;
  const updatedAt = service.detailRun(run.id).updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(service.detailRun(run.id).updatedAt, updatedAt);
  tasks.inspectErrors.set(taskId, 100);
  await waitForDag(() => service.detailRun(run.id).nodes[0].status === 'failed');
  assert.match(service.detailRun(run.id).nodes[0].error ?? '', /状态读取持续失败/);
  assert.equal(service.detailRun(run.id).status, 'failed');
});

test('dag studio routes refuse forwarded requests (localOnly admin)', async (t) => {
  const Fastify = (await import('fastify')).default;
  const {registerWorkflowDagStudioRoutes} = await import('../src/routes/workflowDagStudio.ts');
  const {service} = dagStudioFixture(t, new FakeDagTasks());
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const local = !request.headers['x-forwarded-for'];
    request.gatewayIdentity = {isAdmin: true, access: {local, localAdmin: local, proxy: false, admin: true, allowProxyAdmin: true}};
  });
  app.setErrorHandler((error, _request, reply) => {
    const status = Number(error?.status);
    if (Number.isFinite(status) && status >= 400 && status < 600) return reply.code(status).send({error: error.message});
    if (error?.name === 'ZodError') return reply.code(400).send({error: 'bad_request'});
    return reply.code(400).send({error: error?.message ?? 'error'});
  });
  registerWorkflowDagStudioRoutes(app, {service});
  t.after(async () => { await app.close(); });
  let res = await app.inject({method: 'GET', url: '/api/console-management/workflow-studio/dag/catalog', headers: {'x-forwarded-for': '203.0.113.9'}});
  assert.equal(res.statusCode, 403);
  res = await app.inject({method: 'GET', url: '/api/console-management/workflow-studio/dag/catalog'});
  assert.equal(res.statusCode, 200);
  res = await app.inject({method: 'POST', url: '/api/console-management/workflow-studio/dag/start', headers: {'x-forwarded-for': '203.0.113.9'}, payload: {parentId: 'parent-1', requestId: 'fwd-1', nodes: [{id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'x'}]}});
  assert.equal(res.statusCode, 403);
  const twoAgents = (prefix) => [{id: `${prefix}a`, type: 'agent', dependsOn: [], model: 'm1', text: 'x'}, {id: `${prefix}b`, type: 'agent', dependsOn: [], model: 'm1', text: 'y'}];
  res = await app.inject({method: 'POST', url: '/api/console-management/workflow-studio/dag/start', payload: {parentId: 'parent-1', requestId: 'route-accept-off', autoAccept: false, nodes: twoAgents('r')}});
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().run.nodes.length, 2, 'autoAccept=false over HTTP keeps the submitted graph');
  assert.equal(res.json().run.autoAccept, false);
  res = await app.inject({method: 'POST', url: '/api/console-management/workflow-studio/dag/start', payload: {parentId: 'parent-1', requestId: 'route-accept-on', autoAccept: true, nodes: twoAgents('s')}});
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().run.nodes.length, 4, 'autoAccept=true appends diff+handoff when no npm scripts exist');
  res = await app.inject({method: 'POST', url: '/api/console-management/workflow-studio/dag/start', payload: {parentId: 'parent-1', requestId: 'route-accept-bad', autoAccept: 'no', nodes: twoAgents('t')}});
  assert.equal(res.statusCode, 400, 'non-boolean autoAccept rejected');
});

test('dag studio build/test presets run the fixed npm command through the deterministic runner', async (t) => {
  const requests = [];
  const executor = async (request) => { requests.push(request); return {exitCode: 0, stdout: 'ok', stderr: ''}; };
  const {service, dir} = dagStudioFixture(t, new FakeDagTasks(), {
    deterministicExecutor: executor,
    writeLeases: new WriteLeaseRegistry(),
  });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .', test: 'node --test'}}));
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'preset-1', title: 'Preset', nodes: [
    {id: 'compile', type: 'build', dependsOn: []},
    {id: 'check', type: 'test', dependsOn: ['compile']},
  ]});
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].command, 'fake-node');
  assert.deepEqual(requests[0].args, ['fake-npm.js', 'run', 'build']);
  assert.equal(requests[0].cwd, dir);
  assert.equal(requests[0].env, undefined);
  assert.equal(requests[0].timeoutMs, 600000);
  assert.deepEqual(requests[1].args, ['fake-npm.js', 'run', 'test']);
  const compile = service.detailRun(run.id).nodes.find((node) => node.id === 'compile');
  assert.equal(compile.evidence.exitCode, 0);
  assert.equal(compile.evidence.lease.kind, 'build_output');
});

test('dag studio presets require rechecked command access and a same-name script', async (t) => {
  let allowed = true;
  const tasks = new FakeDagTasks();
  const {service, dir} = dagStudioFixture(t, tasks, {
    resolveCommandAccess: async (id, projectPath) => ({allowed, projectPath}),
  });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .'}}));
  await assert.rejects(service.startRun({parentId: 'parent-1', requestId: 'preset-verify', title: 'V', nodes: [{id: 'v', type: 'verify', dependsOn: []}]}), /命令预设不可用/);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'preset-recheck', title: 'R', nodes: [
    {id: 'impl', type: 'agent', dependsOn: [], model: 'm1', text: 'impl'},
    {id: 'compile', type: 'build', dependsOn: ['impl']},
  ]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes.find((node) => node.id === 'impl')));
  allowed = false;
  tasks.complete(service.detailRun(run.id).nodes.find((node) => node.id === 'impl').taskId, 'done');
  await waitForDag(() => service.detailRun(run.id).status === 'failed');
  const compile = service.detailRun(run.id).nodes.find((node) => node.id === 'compile');
  assert.equal(compile.status, 'failed');
  assert.match(compile.error ?? '', /未保存完全访问权限/);
});

test('dag studio default acceptance chain appends only for multi-agent runs and never duplicates', () => {
  const agent = (id, dependsOn = []) => ({id, type: 'agent', dependsOn, model: 'm1', text: `run ${id}`});
  assert.deepEqual(withDefaultAcceptanceChain([agent('only')], ['build', 'test']).map((n) => n.id), ['only'], 'old single-agent shape unchanged');
  const two = [agent('a'), agent('b')];
  const noCmd = withDefaultAcceptanceChain(two, []);
  assert.deepEqual(noCmd.map((n) => n.id), ['a', 'b', 'acceptance-diff', 'acceptance-handoff']);
  assert.deepEqual(noCmd.find((n) => n.id === 'acceptance-diff').dependsOn, ['a', 'b']);
  assert.deepEqual(noCmd.find((n) => n.id === 'acceptance-handoff').dependsOn, ['acceptance-diff', 'a', 'b'], 'every appended node explicitly waits for all original leaves');
  assert.equal(noCmd.find((n) => n.id === 'acceptance-handoff').summary, DAG_ACCEPTANCE_SUMMARY);
  assert.ok(noCmd.slice(2).every((n) => n.autoAcceptance === true));
  const withCmd = withDefaultAcceptanceChain(two, ['build', 'test']);
  assert.deepEqual(withCmd.slice(2).map((n) => [n.id, n.dependsOn]), [
    ['acceptance-diff', ['a', 'b']],
    ['acceptance-build', ['acceptance-diff', 'a', 'b']],
    ['acceptance-test', ['acceptance-build', 'a', 'b']],
    ['acceptance-handoff', ['acceptance-test', 'a', 'b']],
  ]);
  const testOnly = withDefaultAcceptanceChain(two, ['test']);
  assert.deepEqual(testOnly.slice(2).map((n) => n.type), ['diff', 'test', 'handoff'], 'unavailable build is never invented');
  assert.deepEqual(testOnly.find((n) => n.type === 'test').dependsOn, ['acceptance-diff', 'a', 'b']);
  // Regression: an early explicit diff depending on one agent only must
  // not become the chain's sole predecessor — sibling leaves still gate
  // every appended node, and the explicit node's own dependsOn is kept.
  const midDiff = [agent('a'), agent('b'), {id: 'changes', type: 'diff', dependsOn: ['a']}];
  const mid = withDefaultAcceptanceChain(midDiff, ['build', 'test']);
  assert.deepEqual(mid.map((n) => n.id), ['a', 'b', 'changes', 'acceptance-build', 'acceptance-test', 'acceptance-handoff']);
  assert.deepEqual(mid.find((n) => n.id === 'changes').dependsOn, ['a'], 'explicit node shape untouched');
  assert.deepEqual(mid.find((n) => n.id === 'acceptance-build').dependsOn, ['changes', 'b']);
  for (const id of ['acceptance-build', 'acceptance-test', 'acceptance-handoff']) {
    assert.ok(mid.find((n) => n.id === id).dependsOn.includes('b'), `${id} waits for leaf b`);
    assert.ok(mid.find((n) => n.id === id).dependsOn.includes('changes'), `${id} waits for leaf changes`);
  }
  const custom = [agent('a'), agent('b'), {id: 'changes', type: 'diff', dependsOn: ['a', 'b']}, {id: 'done', type: 'handoff', dependsOn: ['changes'], summary: 'mine'}];
  const deduped = withDefaultAcceptanceChain(custom, ['build', 'test']);
  assert.deepEqual(deduped.map((n) => n.id), ['a', 'b', 'changes', 'done', 'acceptance-build', 'acceptance-test'], 'existing diff/handoff kept, no duplicates');
  assert.deepEqual(deduped.find((n) => n.id === 'acceptance-build').dependsOn, ['changes', 'done'], 'existing diff plus the remaining leaf (done) both gate build');
  assert.deepEqual(deduped.find((n) => n.id === 'acceptance-test').dependsOn, ['acceptance-build', 'done']);
  assert.equal(deduped.filter((n) => n.type === 'handoff').length, 1);
  assert.equal(deduped.find((n) => n.id === 'done').summary, 'mine', 'user handoff summary not rewritten');
  const collision = withDefaultAcceptanceChain([agent('acceptance-diff'), agent('b')], []);
  assert.ok(collision.some((n) => n.id === 'acceptance-diff-2' && n.type === 'diff'), 'generated id never collides with a submitted id');
  const fillers = Array.from({length: 61}, (_v, i) => ({id: `f${i}`, type: 'barrier', dependsOn: ['a'], mode: 'all_success'}));
  const limited = withDefaultAcceptanceChain([agent('a'), agent('b'), ...fillers], ['build', 'test']);
  assert.equal(limited.length, 64, 'node cap honored');
  assert.equal(limited.at(-1).type, 'diff', 'only the fitting prefix of the chain is appended');
  const full = [agent('a'), agent('b'), ...Array.from({length: 62}, (_v, i) => ({id: `g${i}`, type: 'barrier', dependsOn: ['a'], mode: 'all_success'}))];
  assert.equal(withDefaultAcceptanceChain(full, ['build', 'test']).length, 64, 'full graph stays untouched');
});

test('dag studio multi-agent run gets the default diff/build/test/handoff acceptance chain', async (t) => {
  const requests = [];
  const executor = async (request) => { requests.push(request); return {exitCode: 0, stdout: 'ok', stderr: ''}; };
  const tasks = new FakeDagTasks();
  const {service, dir, artifacts} = dagStudioFixture(t, tasks, {deterministicExecutor: executor, writeLeases: new WriteLeaseRegistry()});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .', test: 'node --test'}}));
  const input = {parentId: 'parent-1', requestId: 'accept-1', title: 'Accept', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
  ]};
  const {run, duplicate} = await service.startRun(input);
  assert.equal(duplicate, false);
  assert.deepEqual(run.nodes.map((n) => n.id), ['a', 'b', 'acceptance-diff', 'acceptance-build', 'acceptance-test', 'acceptance-handoff']);
  assert.ok(run.nodes.slice(2).every((n) => n.autoAcceptance === true), 'appended nodes are marked for the UI');
  const replay = await service.startRun(input);
  assert.equal(replay.duplicate, true, 'replay is idempotent');
  assert.equal(replay.run.id, run.id);
  assert.equal(replay.run.nodes.length, 6, 'replay never appends the chain twice');
  await waitForDag(() => service.detailRun(run.id).nodes.filter((n) => n.type === 'agent').every(boundAgent));
  for (const node of service.detailRun(run.id).nodes.filter((n) => n.type === 'agent')) tasks.complete(node.taskId, 'done');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  assert.deepEqual(requests.map((r) => r.args), [['fake-npm.js', 'run', 'build'], ['fake-npm.js', 'run', 'test']]);
  assert.ok(requests.every((r) => r.cwd === dir));
  const handoff = service.detailRun(run.id).nodes.find((n) => n.id === 'acceptance-handoff');
  assert.equal(handoff.evidence.acceptance.version, 1);
  assert.equal(handoff.evidence.acceptance.diff.filesChanged, 2);
  assert.deepEqual(handoff.evidence.acceptance.commands.map((c) => [c.type, c.exitCode]), [['build', 0], ['test', 0]]);
  assert.ok(handoff.evidence.acceptance.files.includes('src/a.ts'));
  assert.match(handoff.summary ?? '', /自动验收包/);
  assert.match(handoff.summary ?? '', /npm run build acceptance-build: succeeded exitCode=0/);
  const artifact = artifacts.get(dagRunScopeKey(run.id), 'acceptance-handoff');
  assert.ok(artifact, 'structured pack is published as the handoff artifact');
  assert.match(artifact.summary, /自动验收包/);
  assert.ok(artifact.files.includes('src/a.ts'));
  assert.equal(tasks.batchCalls, 1);
});

test('dag studio default acceptance chain never runs unauthorized commands and leaves single-agent runs unchanged', async (t) => {
  let allowed = false;
  const requests = [];
  const executor = async (request) => { requests.push(request); return {exitCode: 0, stdout: '', stderr: ''}; };
  const tasks = new FakeDagTasks();
  const {service, dir} = dagStudioFixture(t, tasks, {
    deterministicExecutor: executor,
    resolveCommandAccess: async (id, projectPath) => ({allowed, projectPath}),
  });
  const twoAgents = (prefix) => [
    {id: `${prefix}a`, type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: `${prefix}b`, type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
  ];
  const completeAgents = async (runId) => {
    await waitForDag(() => service.detailRun(runId).nodes.filter((n) => n.type === 'agent').every(boundAgent));
    for (const node of service.detailRun(runId).nodes.filter((n) => n.type === 'agent')) tasks.complete(node.taskId, 'done');
    await waitForDag(() => service.detailRun(runId).status === 'succeeded');
  };
  const denied = await service.startRun({parentId: 'parent-1', requestId: 'accept-denied', title: 'Denied', nodes: twoAgents('d')});
  assert.deepEqual(denied.run.nodes.map((n) => n.type), ['agent', 'agent', 'diff', 'handoff'], 'no permission: chain degrades to diff+handoff');
  await completeAgents(denied.run.id);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .', test: 'node --test'}}));
  const deniedWithScripts = await service.startRun({parentId: 'parent-1', requestId: 'accept-denied-2', title: 'Denied2', nodes: twoAgents('e')});
  assert.deepEqual(deniedWithScripts.run.nodes.map((n) => n.type), ['agent', 'agent', 'diff', 'handoff'], 'scripts alone never authorize a command');
  await completeAgents(deniedWithScripts.run.id);
  assert.equal(requests.length, 0, 'executor never invoked without permission');
  const single = await service.startRun({parentId: 'parent-1', requestId: 'accept-single', title: 'Single', nodes: [
    {id: 'only', type: 'agent', dependsOn: [], model: 'm1', text: 'old shape'},
  ]});
  assert.equal(single.run.nodes.length, 1, 'single-agent run keeps its submitted shape');
  assert.equal(single.run.nodes[0].autoAcceptance, undefined);
  await completeAgents(single.run.id);
  assert.equal(service.detailRun(single.run.id).nodes.length, 1);
});

test('dag studio acceptance build failure blocks test and handoff for real', async (t) => {
  const requests = [];
  const executor = async (request) => { requests.push(request); return {exitCode: request.args.includes('build') ? 1 : 0, stdout: '', stderr: 'boom'}; };
  const tasks = new FakeDagTasks();
  const {service, dir} = dagStudioFixture(t, tasks, {deterministicExecutor: executor, writeLeases: new WriteLeaseRegistry()});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .', test: 'node --test'}}));
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'accept-fail', title: 'Fail', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
  ]});
  await waitForDag(() => service.detailRun(run.id).nodes.filter((n) => n.type === 'agent').every(boundAgent));
  for (const node of service.detailRun(run.id).nodes.filter((n) => n.type === 'agent')) tasks.complete(node.taskId, 'done');
  await waitForDag(() => service.detailRun(run.id).status === 'failed');
  const final = service.detailRun(run.id);
  const build = final.nodes.find((n) => n.id === 'acceptance-build');
  assert.equal(build.status, 'failed');
  assert.equal(build.evidence.exitCode, 1);
  assert.equal(final.nodes.find((n) => n.id === 'acceptance-test').status, 'blocked', 'direct dependent of the failed build is blocked');
  const handoffFail = final.nodes.find((n) => n.id === 'acceptance-handoff');
  assert.equal(handoffFail.status, 'skipped', 'cascade past the blocked test is skipped');
  assert.match(handoffFail.waitingReason ?? '', /can never succeed/);
  assert.equal(requests.length, 1, 'test command never executes after a failed build');
});

test('dag studio stop cancels the auto acceptance chain without executing commands', async (t) => {
  const requests = [];
  const executor = async (request) => { requests.push(request); return {exitCode: 0, stdout: '', stderr: ''}; };
  const tasks = new FakeDagTasks();
  const {service, dir} = dagStudioFixture(t, tasks, {deterministicExecutor: executor, writeLeases: new WriteLeaseRegistry()});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .', test: 'node --test'}}));
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'accept-stop', title: 'Stop', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
  ]});
  await waitForDag(() => service.detailRun(run.id).nodes.filter((n) => n.type === 'agent').every(boundAgent));
  const stopped = await service.stopRun(run.id);
  assert.equal(stopped.status, 'cancelled');
  assert.ok(stopped.nodes.slice(2).every((n) => n.status === 'cancelled'), 'appended acceptance nodes cancel with the run');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(tasks.batchCalls, 1);
  assert.equal(requests.length, 0);
});

test('dag studio auto build waits for every original leaf even with an early explicit diff', async (t) => {
  const requests = [];
  const executor = async (request) => { requests.push(request); return {exitCode: 0, stdout: 'ok', stderr: ''}; };
  const tasks = new FakeDagTasks();
  const {service, dir} = dagStudioFixture(t, tasks, {deterministicExecutor: executor, writeLeases: new WriteLeaseRegistry()});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {build: 'tsc -p .', test: 'node --test'}}));
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'accept-leaf-barrier', title: 'LeafBarrier', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
    {id: 'changes', type: 'diff', dependsOn: ['a']},
  ]});
  const appendedBuild = run.nodes.find((n) => n.id === 'acceptance-build');
  assert.ok(appendedBuild.dependsOn.includes('b') && appendedBuild.dependsOn.includes('changes'), 'build explicitly waits for both leaves');
  await waitForDag(() => service.detailRun(run.id).nodes.filter((n) => n.type === 'agent').every(boundAgent));
  tasks.complete(service.detailRun(run.id).nodes.find((n) => n.id === 'a').taskId, 'a done');
  await waitForDag(() => service.detailRun(run.id).nodes.find((n) => n.id === 'changes').status === 'succeeded');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(requests.length, 0, 'build must not start while leaf b is still running');
  assert.equal(service.detailRun(run.id).nodes.find((n) => n.id === 'acceptance-build').status, 'queued');
  tasks.complete(service.detailRun(run.id).nodes.find((n) => n.id === 'b').taskId, 'b done');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
  assert.deepEqual(requests.map((r) => r.args), [['fake-npm.js', 'run', 'build'], ['fake-npm.js', 'run', 'test']]);
});

test('dag studio autoAccept false keeps the submitted graph and omitted/true stay fingerprint-compatible', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  const completeAgents = async (runId) => {
    await waitForDag(() => service.detailRun(runId).nodes.filter((n) => n.type === 'agent').every(boundAgent));
    for (const node of service.detailRun(runId).nodes.filter((n) => n.type === 'agent')) tasks.complete(node.taskId, 'done');
    await waitForDag(() => service.detailRun(runId).status === 'succeeded');
  };
  const offNodes = [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'b', type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
  ];
  const offInput = {parentId: 'parent-1', requestId: 'accept-off', title: 'Off', autoAccept: false, nodes: offNodes};
  const off = await service.startRun(offInput);
  assert.equal(off.run.nodes.length, 2, 'unchecked: submitted graph exact, no chain appended');
  assert.equal(off.run.autoAccept, false);
  await completeAgents(off.run.id);
  assert.equal(service.detailRun(off.run.id).nodes.length, 2);
  const replayOff = await service.startRun(offInput);
  assert.equal(replayOff.duplicate, true);
  assert.equal(replayOff.run.id, off.run.id);
  await assert.rejects(
    service.startRun({parentId: 'parent-1', requestId: 'accept-off', title: 'Off', nodes: offNodes}),
    /已用于其他 DAG 参数/,
    'omitted (=on) is a different parameter set than explicit false',
  );
  const onNodes = [
    {id: 'c', type: 'agent', dependsOn: [], model: 'm1', text: 'first'},
    {id: 'd', type: 'agent', dependsOn: [], model: 'm1', text: 'second'},
  ];
  const onExplicit = await service.startRun({parentId: 'parent-1', requestId: 'accept-on', title: 'On', autoAccept: true, nodes: onNodes});
  assert.equal(onExplicit.run.nodes.length, 4, 'explicit true appends diff+handoff (no npm scripts here)');
  assert.equal(onExplicit.run.autoAccept, undefined);
  const replayOmitted = await service.startRun({parentId: 'parent-1', requestId: 'accept-on', title: 'On', nodes: onNodes});
  assert.equal(replayOmitted.duplicate, true, 'omitted and explicit true are the same parameters (legacy compatible)');
  assert.equal(replayOmitted.run.id, onExplicit.run.id);
  await completeAgents(onExplicit.run.id);
});

test('dag studio sanitizedChildEnv never carries host credentials', () => {
  process.env.DAG_TEST_SECRET_TOKEN = 'leak-me';
  try {
    const env = sanitizedChildEnv({EXTRA_OK: '1', MY_API_KEY: 'nope'});
    assert.equal(env.DAG_TEST_SECRET_TOKEN, undefined);
    assert.equal(env.MY_API_KEY, undefined);
    assert.equal(env.EXTRA_OK, '1');
    assert.equal(env.PATH, process.env.PATH);
  } finally { delete process.env.DAG_TEST_SECRET_TOKEN; }
});

test('dag studio preset child process is killed when the run is stopped', async (t) => {
  if (!(await resolveDefaultCommandRuntime())) { t.skip('no trusted node/npm runtime on this machine'); return; }
  const {service, dir} = dagStudioFixture(t, new FakeDagTasks(), {commandRuntime: undefined});
  const script = `node -e "require('fs').writeFileSync('slow-started.txt','1');setTimeout(()=>require('fs').writeFileSync('slow-done.txt','1'),4000)"`;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({scripts: {test: script}}));
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'preset-cancel', title: 'Slow', nodes: [{id: 'slowtest', type: 'test', dependsOn: []}]});
  await waitForDag(() => fs.existsSync(path.join(dir, 'slow-started.txt')));
  const stopped = await service.stopRun(run.id);
  assert.equal(stopped.status, 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(path.join(dir, 'slow-done.txt')), false);
});

test('dag studio engine stays idle (no timer) when no runs are active and wakes on start', async (t) => {
  const tasks = new FakeDagTasks();
  const {service} = dagStudioFixture(t, tasks);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(service.timer, undefined);
  const {run} = await service.startRun({parentId: 'parent-1', requestId: 'wake-1', title: 'Wake', nodes: [
    {id: 'a', type: 'agent', dependsOn: [], model: 'm1', text: 'wake up'},
  ]});
  await waitForDag(() => boundAgent(service.detailRun(run.id).nodes[0]));
  tasks.complete(service.detailRun(run.id).nodes[0].taskId, 'done');
  await waitForDag(() => service.detailRun(run.id).status === 'succeeded');
});

test('dag studio command runtime discovery only accepts trusted absolute node layouts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dag-runtime-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const nodeExe = path.join(dir, 'node.exe');
  fs.writeFileSync(nodeExe, 'fake-node');
  assert.equal(commandRuntimeFromNodeExe(nodeExe), undefined);
  const npmCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(npmCli), {recursive: true});
  fs.writeFileSync(npmCli, '// npm');
  assert.deepEqual(commandRuntimeFromNodeExe(nodeExe), {nodeExe: path.resolve(nodeExe), npmCli: path.resolve(npmCli)});
  assert.equal(commandRuntimeFromNodeExe('node'), undefined);
  assert.equal(commandRuntimeFromNodeExe(path.join(dir, 'missing-node.exe')), undefined);
  assert.equal(parseNodeInstallPath('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Node.js\r\n    InstallPath    REG_SZ    D:\\Program Files\\nodejs\\  \r\n'), 'D:\\Program Files\\nodejs\\');
  assert.equal(parseNodeInstallPath('ERROR: not found'), undefined);
  const runtime = await resolveDefaultCommandRuntime();
  if (runtime) {
    assert.ok(fs.existsSync(runtime.nodeExe));
    assert.ok(fs.existsSync(runtime.npmCli));
  }
});
