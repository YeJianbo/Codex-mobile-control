import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ArtifactRegistry,
  WriteLeaseRegistry,
  classifyOwnedChanges,
} from '../src/services/collaborationArtifacts.ts';
import {
  BoundedFixController,
  DeliveryGateTracker,
  DeterministicRunner,
  decideBoundedFix,
  findResponsibleTaskId,
  runDeterministicNode,
  tailOutput,
} from '../src/services/deterministicNodes.ts';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'det-nodes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const okExecutor = (stdout = 'ok\n', code = 0) => async () => ({
  exitCode: code,
  stdout,
  stderr: code === 0 ? '' : 'boom\n',
});

// --- build / test / verify measurement ----------------------------------------

test('build/test/verify record gateway-measured exit, duration and trimmed tails', async (t) => {
  const cwd = tmpDir(t);
  const longStdout = `${'HEAD-LINE\n'.repeat(2000)}tail-marker\n`;
  const executor = async (request) => {
    assert.equal(request.cwd, cwd);
    if (request.command === 'fake-build') return { exitCode: 0, stdout: longStdout, stderr: '' };
    if (request.command === 'fake-test') return { exitCode: 3, stdout: 'tests ran\n', stderr: '1 failed\n' };
    return { exitCode: 0, stdout: 'verified\n', stderr: '' };
  };
  const runner = new DeterministicRunner({ executor, cwd });

  const build = await runner.run({ id: 'compile', type: 'build', command: 'fake-build', args: ['--prod'] });
  assert.equal(build.status, 'succeeded');
  assert.equal(build.success, true);
  assert.equal(build.ok, true);
  assert.equal(build.measuredBy, 'gateway');
  assert.equal(build.exitCode, 0);
  assert.equal(typeof build.durationMs, 'number');
  assert.ok(build.durationMs >= 0);
  assert.deepEqual(build.args, ['--prod']);
  // Tail only: the head of the long stream is cut, the end survives.
  assert.ok(build.stdoutTail.length <= 4000);
  assert.ok(build.stdoutTail.includes('tail-marker'));
  assert.ok(!build.stdoutTail.startsWith('HEAD-LINE\nHEAD-LINE\nHEAD-LINE\n'));
  assert.equal(build.stdout, build.stdoutTail);

  const failed = await runner.run({ id: 'unit', type: 'test', command: 'fake-test' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.success, false);
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.stderrTail, '1 failed\n');
  assert.equal(failed.measuredBy, 'gateway');

  const verify = await runDeterministicNode(
    { id: 'smoke', type: 'verify', command: 'fake-verify' },
    { executor, cwd },
  );
  assert.equal(verify.status, 'succeeded');
  assert.equal(verify.exitCode, 0);
});

test('default executor really spawns (no shell) commands', async (t) => {
  const cwd = tmpDir(t);
  const result = await runDeterministicNode(
    {
      id: 'real-node',
      type: 'verify',
      command: process.execPath,
      args: ['-e', 'console.log("real:" + (2 + 3)); process.stdout.write("err-line\\n")'],
    },
    { cwd },
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(result.exitCode, 0);
  assert.match(result.stdoutTail, /real:5/);
});

test('command timeout aborts to timed_out and passes timeoutMs to the executor', async () => {
  let seenTimeout;
  const hanging = (request) => {
    seenTimeout = request.timeoutMs;
    return new Promise(() => {}); // never settles
  };
  const result = await runDeterministicNode(
    { id: 'slow', type: 'test', command: 'fake-slow', timeoutMs: 40 },
    { executor: hanging },
  );
  assert.equal(seenTimeout, 40);
  assert.equal(result.status, 'timed_out');
  assert.equal(result.success, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, null);
  assert.match(result.error, /timed out after 40ms/);
});

test('shell syntax in the command is rejected instead of executed', async () => {
  await assert.rejects(
    runDeterministicNode({ id: 'evil', type: 'build', command: 'npm run build; rm -rf dist' }, {}),
    /single executable/,
  );
  await assert.rejects(
    runDeterministicNode({ id: 'evil2', type: 'test', command: 'sh -c "echo hi"' }, {}),
    /single executable/,
  );
  await assert.rejects(runDeterministicNode({ id: 'bad', type: 'nope' }, {}), /node\.type/);
  assert.equal(tailOutput('abc', 2), 'bc');
});

// --- build output lease ---------------------------------------------------------

test('build lease (build_output) blocks a concurrent builder and releases after', async (t) => {
  const cwd = tmpDir(t);
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let calls = 0;
  const executor = async () => {
    calls += 1;
    entered();
    await gate;
    return { exitCode: 0, stdout: 'built\n', stderr: '' };
  };
  const leaseRegistry = new WriteLeaseRegistry();
  const runner = new DeterministicRunner({ executor, leaseRegistry, cwd, scopeKey: 'batch:lease-test' });

  const firstPromise = runner.run({
    id: 'build-a', type: 'build', command: 'fake-build', holderTaskId: 'task-a',
  });
  await enteredPromise;

  const blocked = await runner.run({
    id: 'build-b', type: 'build', command: 'fake-build', holderTaskId: 'task-b',
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.success, false);
  assert.equal(blocked.exitCode, null);
  assert.equal(blocked.leaseConflict.holderTaskId, 'task-a');
  assert.equal(blocked.leaseConflict.kind, 'build_output');
  assert.match(blocked.leaseConflict.path, /dist$/);
  assert.match(blocked.error, /leased by task-a/);
  assert.equal(calls, 1, 'blocked build must not run its command');

  releaseGate();
  const first = await firstPromise;
  assert.equal(first.status, 'succeeded');
  assert.equal(first.lease.kind, 'build_output');

  // Lease released on completion: task-b can build now.
  const secondExecutorCallsBefore = calls;
  const retry = await runner.run({
    id: 'build-b2', type: 'build', command: 'fake-build', holderTaskId: 'task-b',
  });
  assert.equal(retry.status, 'succeeded');
  assert.ok(calls > secondExecutorCallsBefore);
  assert.equal(leaseRegistry.listActive('batch:lease-test').length, 0);
});

test('build without a lease registry still runs; test nodes do not take the build lock', async (t) => {
  const cwd = tmpDir(t);
  const leaseRegistry = new WriteLeaseRegistry();
  const runner = new DeterministicRunner({ executor: okExecutor(), leaseRegistry, cwd, scopeKey: 'batch:x' });
  const testResult = await runner.run({ id: 'unit', type: 'test', command: 'fake-test', holderTaskId: 'task-a' });
  assert.equal(testResult.status, 'succeeded');
  assert.equal(testResult.lease, undefined);
  assert.equal(leaseRegistry.listActive('batch:x').length, 0);
});

// --- diff node --------------------------------------------------------------------

test('diff node (injected inspector) reports gateway-measured changes + ownership', async (t) => {
  const cwd = tmpDir(t);
  const aAbs = path.join(cwd, 'src', 'a.ts');
  const inspector = async ({ cwd: seenCwd, baselineRef }) => {
    assert.equal(seenCwd, cwd);
    assert.equal(baselineRef, 'BASE1');
    return {
      files: [
        { path: 'src/a.ts', insertions: 5, deletions: 1, binary: false },
        { path: 'src/b.ts', insertions: 2, deletions: 0, binary: false },
        { path: 'assets/logo.bin', insertions: 0, deletions: 0, binary: true },
      ],
    };
  };
  const result = await runDeterministicNode(
    {
      id: 'changes', type: 'diff', baselineRef: 'BASE1',
      leasedPaths: ['src/a.ts'],
      dirtyBeforeFiles: ['assets/logo.bin'],
    },
    { cwd, gitInspector: inspector },
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(result.measuredBy, 'gateway');
  assert.deepEqual(result.diffStat, { filesChanged: 3, insertions: 7, deletions: 1, binaryFiles: 1 });
  assert.equal(result.changedFiles.length, 3);
  const byPath = new Map(result.changedFiles.map((f) => [f.path, f]));
  assert.equal(byPath.get('src/a.ts').classification, 'verified');
  assert.equal(byPath.get('src/b.ts').classification, 'outside_lease');
  assert.equal(byPath.get('assets/logo.bin').classification, 'shared_dirty');
  assert.equal(result.ownership.counts.verified, 1);
  assert.equal(result.ownership.counts.outside_lease, 1);
  assert.equal(result.ownership.counts.shared_dirty, 1);
  assert.equal(result.confidence, 'low'); // shared-dirty caps confidence
  assert.ok(result.ownership.verifiedFiles[0].endsWith('src/a.ts'));

  const strict = await runDeterministicNode(
    { id: 'changes-strict', type: 'diff', baselineRef: 'BASE1', leasedPaths: ['src/a.ts'], expectVerified: true },
    { cwd, gitInspector: inspector },
  );
  assert.equal(strict.status, 'failed');
  assert.match(strict.error, /not verified-owned/);
});

test('diff node against a real git repo measures tracked + untracked changes', async (t) => {
  const cwd = tmpDir(t);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', 'a.txt');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init');

  fs.appendFileSync(path.join(cwd, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(cwd, 'b.txt'), 'new1\nnew2\n');

  const result = await runDeterministicNode(
    { id: 'real-diff', type: 'diff', leasedPaths: [path.join(cwd, 'a.txt')] },
    { cwd },
  );
  assert.equal(result.status, 'succeeded', result.error);
  assert.equal(result.measuredBy, 'gateway');
  const paths = result.changedFiles.map((f) => f.path);
  assert.ok(paths.includes('a.txt'), `expected a.txt in ${paths}`);
  assert.ok(paths.includes('b.txt'), `expected untracked b.txt in ${paths}`);
  const a = result.changedFiles.find((f) => f.path === 'a.txt');
  assert.ok(a.insertions >= 1);
  assert.equal(a.classification, 'verified');
  const b = result.changedFiles.find((f) => f.path === 'b.txt');
  assert.equal(b.insertions, 2);
  assert.equal(b.classification, 'outside_lease');
  assert.ok(result.diffStat.filesChanged >= 2);
  assert.equal(result.ownership.counts.verified, 1);
});

// --- barrier ------------------------------------------------------------------------

function fakeResult(nodeId, overrides = {}) {
  const status = overrides.status ?? 'succeeded';
  return {
    nodeId,
    type: overrides.type ?? 'build',
    status,
    success: overrides.success ?? status === 'succeeded',
    ok: overrides.success ?? status === 'succeeded',
    measuredBy: 'gateway',
    durationMs: 1,
    exitCode: overrides.exitCode ?? 0,
    ...overrides,
  };
}

test('barrier modes: all_success / all_settled / any_success, missing = blocked', async () => {
  const good = fakeResult('build');
  const bad = fakeResult('unit', { type: 'test', status: 'failed', success: false, exitCode: 1 });
  const context = { upstreamResults: [good, bad] };

  const allSuccess = await runDeterministicNode(
    { id: 'gate1', type: 'barrier', mode: 'all_success', upstreamIds: ['build', 'unit'] }, context);
  assert.equal(allSuccess.status, 'failed');
  assert.match(allSuccess.error, /upstream failed: unit/);

  const allSettled = await runDeterministicNode(
    { id: 'gate2', type: 'barrier', mode: 'all_settled', upstreamIds: ['build', 'unit'] }, context);
  assert.equal(allSettled.status, 'succeeded');

  const anySuccess = await runDeterministicNode(
    { id: 'gate3', type: 'barrier', mode: 'any_success', upstreamIds: ['build', 'unit'] }, context);
  assert.equal(anySuccess.status, 'succeeded');

  const allGood = await runDeterministicNode(
    { id: 'gate4', type: 'barrier', mode: 'all_success', upstreamIds: ['build'] }, context);
  assert.equal(allGood.status, 'succeeded');
  assert.equal(allGood.nextBranch, undefined);

  const missing = await runDeterministicNode(
    { id: 'gate5', type: 'barrier', mode: 'all_success', upstreamIds: ['build', 'ghost'] }, context);
  assert.equal(missing.status, 'blocked');
  assert.deepEqual(missing.missingUpstreamIds, ['ghost']);

  const missingSettled = await runDeterministicNode(
    { id: 'gate6', type: 'barrier', mode: 'all_settled', upstreamIds: ['ghost'] }, context);
  assert.equal(missingSettled.status, 'blocked');

  const noneSucceeded = await runDeterministicNode(
    { id: 'gate7', type: 'barrier', mode: 'any_success', upstreamIds: ['unit'] }, context);
  assert.equal(noneSucceeded.status, 'failed');

  const empty = await runDeterministicNode({ id: 'gate8', type: 'barrier', mode: 'all_settled' }, {});
  assert.equal(empty.status, 'blocked');
});

// --- condition -------------------------------------------------------------------------

test('numeric condition matches JS comparisons for all bound combinations', async () => {
  for (const actual of [-Infinity, -1, 0, 1, 2, Infinity, NaN]) {
    const upstreamResults = new Map([['build', fakeResult('build', {exitCode: actual})]]);
    for (let mask = 1; mask < 16; mask++) {
      const bounds = Object.fromEntries(['gt', 'gte', 'lt', 'lte']
        .flatMap((key, i) => mask & (1 << i) ? [[key, i < 2 ? 0 : 1]] : []));
      const expected = (!(mask & 1) || actual > 0) && (!(mask & 2) || actual >= 0)
        && (!(mask & 4) || actual < 1) && (!(mask & 8) || actual <= 1);
      const result = await runDeterministicNode({
        id: 'range', type: 'condition', condition: {upstreamId: 'build', field: 'exitCode', ...bounds},
      }, {upstreamResults});
      assert.equal(result.conditionMatched, expected, `actual=${actual} mask=${mask}`);
    }
  }
});

test('condition routes by exit code and by dotted field matching', async () => {
  const build = fakeResult('build', { exitCode: 3, status: 'failed', success: false });
  const diffLike = fakeResult('changes', {
    type: 'diff', diffStat: { filesChanged: 4, insertions: 9, deletions: 2, binaryFiles: 0 },
    ownership: { confidence: 'high', counts: { verified: 4, outside_lease: 0, shared_dirty: 0, total: 4 } },
  });
  const context = { upstreamResults: new Map([['build', build], ['changes', diffLike]]) };

  const byExit = await runDeterministicNode(
    {
      id: 'route-fix', type: 'condition',
      condition: { upstreamId: 'build', exitCode: 3 },
      nextBranch: 'fix', elseBranch: 'ship',
    }, context);
  assert.equal(byExit.status, 'succeeded');
  assert.equal(byExit.conditionMatched, true);
  assert.equal(byExit.conditionField, 'exitCode');
  assert.equal(byExit.conditionActual, 3);
  assert.equal(byExit.nextBranch, 'fix');

  const byExitMiss = await runDeterministicNode(
    {
      id: 'route-ship', type: 'condition',
      condition: { upstreamId: 'build', field: 'exitCode', equals: 0 },
      nextBranch: 'fix', elseBranch: 'ship',
    }, context);
  assert.equal(byExitMiss.status, 'failed');
  assert.equal(byExitMiss.conditionMatched, false);
  assert.equal(byExitMiss.nextBranch, 'ship');

  const byCount = await runDeterministicNode(
    {
      id: 'route-count', type: 'condition',
      condition: { upstreamId: 'changes', field: 'diffStat.filesChanged', gt: 0 },
    }, context);
  assert.equal(byCount.conditionMatched, true);
  assert.equal(byCount.nextBranch, 'then');

  const byConfidence = await runDeterministicNode(
    {
      id: 'route-conf', type: 'condition',
      condition: { upstreamId: 'changes', field: 'ownership.confidence', equals: 'high' },
    }, context);
  assert.equal(byConfidence.conditionMatched, true);

  const missingUpstream = await runDeterministicNode(
    { id: 'route-missing', type: 'condition', condition: { upstreamId: 'ghost', exitCode: 0 } }, context);
  assert.equal(missingUpstream.status, 'blocked');

  await assert.rejects(
    runDeterministicNode({ id: 'route-bad', type: 'condition' }, context),
    /condition spec/,
  );
});

// --- handoff ----------------------------------------------------------------------------

test('handoff publishes and reads structured artifacts via ArtifactRegistry', async (t) => {
  const cwd = tmpDir(t);
  const registry = new ArtifactRegistry(':memory:');
  t.after(() => registry.close());
  const runner = new DeterministicRunner({ artifactRegistry: registry, cwd });

  const published = await runner.run({
    id: 'hand-off', type: 'handoff', scopeKey: 'batch:h1', artifactId: 'handoff-1',
    producerTaskId: 'task-a', summary: 'API ready',
    files: ['src/api.ts'], contracts: ['GET /todos'],
    verification: { build: 'ok', tests: '12 passed' },
  });
  assert.equal(published.status, 'succeeded');
  assert.equal(published.measuredBy, 'gateway');
  assert.equal(published.artifact.revision, 1);
  assert.equal(published.contractChanged, false);
  assert.equal(published.handoffContext.revision, 1);
  assert.deepEqual(published.handoffContext.files, ['src/api.ts']);

  const read = await runner.run({
    id: 'hand-read', type: 'handoff', mode: 'read', scopeKey: 'batch:h1', artifactId: 'handoff-1',
  });
  assert.equal(read.status, 'succeeded');
  assert.equal(read.artifact.summary, 'API ready');
  assert.deepEqual(read.artifact.verification, { build: 'ok', tests: '12 passed' });

  const missing = await runner.run({
    id: 'hand-missing', type: 'handoff', mode: 'read', scopeKey: 'batch:h1', artifactId: 'nope',
  });
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /not found/);

  const conflict = await runner.run({
    id: 'hand-conflict', type: 'handoff', scopeKey: 'batch:h1', artifactId: 'handoff-1',
    producerTaskId: 'task-b', summary: 'stale write', expectedRevision: 0,
  });
  assert.equal(conflict.status, 'failed');
  assert.match(conflict.error, /revision conflict/);
  assert.equal(registry.get('batch:h1', 'handoff-1').revision, 1);

  const noRegistry = await runDeterministicNode(
    { id: 'hand-noreg', type: 'handoff', scopeKey: 's', artifactId: 'a', summary: 'x' }, {});
  assert.equal(noRegistry.status, 'blocked');
});

// --- delivery gate ------------------------------------------------------------------------

test('delivery gate: self-reports never pass, stages cannot be skipped, order enforced', async (t) => {
  void t;
  const gate = new DeliveryGateTracker();
  let snap = gate.getSnapshot();
  assert.equal(snap.highestPassedStage, null);
  assert.equal(snap.currentStage, null);
  assert.equal(snap.nextStage, 'code_completed');
  assert.deepEqual(snap.pendingChecks, [
    'code_completed', 'build_passed', 'integration_passed', 'deployed', 'runtime_verified',
  ]);
  assert.equal(snap.blockers.length, 5);
  assert.match(snap.blockers[0], /code_completed: awaiting gateway-measured evidence/);
  assert.match(snap.blockers[1], /blocked by code_completed/);
  assert.equal(snap.isComplete, false);

  // Verbal jump: subagent claims the final stage — recorded, not passed.
  const verbal = gate.reportFromSubagent('runtime_verified', { taskId: 'task-x', summary: 'all deployed!' });
  assert.equal(verbal.accepted, true);
  assert.equal(verbal.passed, false);
  assert.equal(verbal.code, 'SELF_REPORT_ONLY');
  snap = gate.getSnapshot();
  assert.equal(snap.highestPassedStage, null);
  assert.equal(gate.isPassed('runtime_verified'), false);

  // Self-report for the current stage also cannot pass it.
  const selfCode = gate.recordEvidence({ stage: 'code_completed', source: 'subagent_self_report', taskId: 'task-x' });
  assert.equal(selfCode.passed, false);
  snap = gate.getSnapshot();
  assert.match(snap.blockers[0], /only subagent_self_report received; awaiting gateway/);

  // Gateway evidence for a later stage before its predecessors: rejected.
  const skip = gate.recordEvidence({ stage: 'build_passed', measuredBy: 'gateway', nodeId: 'compile' });
  assert.equal(skip.accepted, false);
  assert.equal(skip.passed, false);
  assert.equal(skip.code, 'PREDECESSOR_NOT_PASSED');
  assert.match(skip.reason, /code_completed/);
  assert.equal(gate.getSnapshot().highestPassedStage, null);

  // Proper order, gateway-measured (measuredBy alias accepted as source).
  assert.equal(gate.recordEvidence({ stage: 'code_completed', measuredBy: 'gateway', taskId: 'task-a' }).passed, true);
  assert.equal(gate.canPass('integration_passed'), false);
  assert.equal(gate.recordEvidence({ stage: 'deployed', source: 'gateway' }).code, 'PREDECESSOR_NOT_PASSED');
  assert.equal(gate.recordEvidence({ stage: 'build_passed', source: 'gateway', nodeId: 'compile', exitCode: 0 }).passed, true);
  snap = gate.getSnapshot();
  assert.equal(snap.highestPassedStage, 'build_passed');
  assert.equal(snap.currentStage, 'build_passed');
  assert.equal(snap.nextStage, 'integration_passed');
  assert.deepEqual(snap.passedStages, ['code_completed', 'build_passed']);

  // A failed node result cannot pass a stage either.
  const failedNode = gate.recordFromNodeResult(
    { nodeId: 'unit', success: false, status: 'failed', measuredBy: 'gateway', exitCode: 1 },
    'integration_passed',
  );
  assert.equal(failedNode.passed, false);
  assert.equal(failedNode.code, 'NODE_NOT_SUCCEEDED');

  assert.equal(gate.recordEvidence({ stage: 'integration_passed', source: 'gateway', nodeId: 'unit' }).passed, true);
  assert.equal(gate.recordEvidence({ stage: 'deployed', source: 'gateway' }).passed, true);
  assert.equal(gate.recordFromNodeResult(fakeResult('runtime-check'), 'runtime_verified').passed, true);
  snap = gate.snapshot();
  assert.equal(snap.highestPassedStage, 'runtime_verified');
  assert.equal(snap.isComplete, true);
  assert.equal(snap.complete, true);
  assert.deepEqual(snap.pendingChecks, []);
  assert.deepEqual(snap.blockers, []);

  assert.throws(() => gate.recordEvidence({ stage: 'shipped-ish', source: 'gateway' }), /unknown delivery stage/);
  assert.throws(() => gate.recordEvidence({ stage: 'code_completed' }), /source must be/);
});

// --- bounded fix loop -----------------------------------------------------------------------

test('bounded fix: ownership locates the responsible task, escalates at the cap', async (t) => {
  const cwd = tmpDir(t);
  const aAbs = path.join(cwd, 'src', 'a.ts');
  const bAbs = path.join(cwd, 'src', 'b.ts');
  const ownership = classifyOwnedChanges({
    leasedPaths: [aAbs, bAbs],
    changedFiles: [aAbs],
  });
  assert.equal(ownership.counts.verified, 1);

  const failedBuild = fakeResult('compile', {
    type: 'build', status: 'failed', success: false, exitCode: 1, ownership,
  });
  const taskLeases = { 'task-a': [aAbs], 'task-b': [bAbs] };
  assert.equal(findResponsibleTaskId({ nodeResult: failedBuild, taskLeases }, {}), 'task-a');

  const controller = new BoundedFixController({ taskLeases });
  const d1 = controller.decide({ nodeResult: failedBuild });
  assert.equal(d1.action, 'retry_fix');
  assert.equal(d1.fixRound, 1);
  assert.equal(d1.nextRound, 1);
  assert.equal(d1.maxFixRounds, 2);
  assert.equal(d1.escalate, false);
  assert.equal(d1.responsibleTaskId, 'task-a');
  assert.equal(d1.ownershipConfidence, 'high');

  const d2 = controller.decide({ nodeResult: failedBuild });
  assert.equal(d2.action, 'retry_fix');
  assert.equal(d2.fixRound, 2);

  const d3 = controller.decide({ nodeResult: failedBuild });
  assert.equal(d3.action, 'escalate');
  assert.equal(d3.escalate, true);
  assert.equal(d3.responsibleTaskId, 'task-a');
  assert.match(d3.reason, /maxFixRounds=2/);
  assert.match(d3.reason, /still failing after 2 fix round/);

  // Stays escalated — never loops.
  assert.equal(controller.decide({ nodeResult: failedBuild }).action, 'escalate');
  assert.equal(controller.roundsFor('compile', 'task-a'), 2);

  // Success clears the counter.
  const fixed = fakeResult('compile', { type: 'build', status: 'succeeded', success: true, exitCode: 0 });
  const okDecision = controller.decide({ nodeResult: fixed, responsibleTaskId: 'task-a' });
  assert.equal(okDecision.action, 'none');
  assert.equal(controller.roundsFor('compile', 'task-a'), 0);
});

test('bounded fix: explicit id wins, unattributed failures are still bounded, pure helper', async (t) => {
  void t;
  const failed = fakeResult('unit', { type: 'test', status: 'failed', success: false, exitCode: 1 });

  const zeroCap = new BoundedFixController({ maxFixRounds: 0 });
  const immediate = zeroCap.decide({ nodeResult: failed, responsibleTaskId: 'task-z' });
  assert.equal(immediate.action, 'escalate');
  assert.equal(immediate.responsibleTaskId, 'task-z');

  const unattributed = new BoundedFixController();
  const first = unattributed.decide(failed); // NodeResult passed directly
  assert.equal(first.action, 'retry_fix');
  assert.equal(first.responsibleTaskId, undefined);
  assert.match(first.reason, /unattributed/);
  assert.equal(unattributed.decide(failed).fixRound, 2);
  assert.equal(unattributed.decide(failed).action, 'escalate');

  // Explicit responsible id beats ownership-based attribution.
  assert.equal(
    findResponsibleTaskId({ nodeResult: failed, responsibleTaskId: 'task-explicit' }, {}),
    'task-explicit',
  );

  // Blocked nodes do not consume fix rounds.
  const blocked = fakeResult('compile', { type: 'build', status: 'blocked', success: false, exitCode: null });
  const blockedDecision = decideBoundedFix({ nodeResult: blocked, round: 0 });
  assert.equal(blockedDecision.action, 'none');

  // Pure helper respects a caller-supplied round counter.
  assert.equal(decideBoundedFix({ nodeResult: failed, round: 0 }).action, 'retry_fix');
  assert.equal(decideBoundedFix({ nodeResult: failed, round: 1 }).fixRound, 2);
  const pureEscalate = decideBoundedFix({ nodeResult: failed, round: 2 });
  assert.equal(pureEscalate.action, 'escalate');
  assert.equal(pureEscalate.escalate, true);

  assert.throws(() => new BoundedFixController({ maxFixRounds: -1 }), /maxFixRounds/);
});

// --- end-to-end wiring ------------------------------------------------------------------------

test('end-to-end: diff → failed build → bounded fix → passing build → gate → barrier → handoff', async (t) => {
  const cwd = tmpDir(t);
  const aAbs = path.join(cwd, 'src', 'a.ts');
  const results = [];

  const leaseRegistry = new WriteLeaseRegistry();
  const registry = new ArtifactRegistry(':memory:');
  t.after(() => registry.close());
  let buildAttempts = 0;
  const executor = async () => {
    buildAttempts += 1;
    return buildAttempts === 1
      ? { exitCode: 1, stdout: '', stderr: 'TS error\n' }
      : { exitCode: 0, stdout: 'built ok\n', stderr: '' };
  };
  const runner = new DeterministicRunner({
    executor, leaseRegistry, artifactRegistry: registry, cwd, scopeKey: 'batch:e2e',
  });
  const gate = new DeliveryGateTracker();
  const controller = new BoundedFixController({ taskLeases: { 'task-a': ['src'] } });

  const diff = await runner.run({
    id: 'changes', type: 'diff', leasedPaths: [aAbs],
  }, {
    gitInspector: async () => ({
      files: [{ path: 'src/a.ts', insertions: 3, deletions: 0, binary: false }],
    }),
  });
  results.push(diff);
  assert.equal(diff.status, 'succeeded');
  assert.equal(gate.recordFromNodeResult(diff, 'code_completed').passed, true);

  const buildFail = await runner.run({
    id: 'compile', type: 'build', command: 'fake-build', holderTaskId: 'task-a',
  }, { upstreamResults: results });
  results.push(buildFail);
  assert.equal(buildFail.status, 'failed');
  // A failed build must not pass the gate.
  assert.equal(gate.recordFromNodeResult(buildFail, 'build_passed').passed, false);

  const fix = controller.decide({ nodeResult: buildFail, ownership: diff.ownership });
  assert.equal(fix.action, 'retry_fix');
  assert.equal(fix.responsibleTaskId, 'task-a');

  const buildOk = await runner.run({
    id: 'compile-fix', type: 'build', command: 'fake-build', holderTaskId: 'task-a',
  }, { upstreamResults: results });
  results.push(buildOk);
  assert.equal(buildOk.status, 'succeeded');
  assert.equal(gate.recordFromNodeResult(buildOk, 'build_passed').passed, true);
  assert.equal(gate.getSnapshot().highestPassedStage, 'build_passed');

  const barrier = await runner.run(
    { id: 'all-done', type: 'barrier', mode: 'all_success', upstreamIds: ['changes', 'compile-fix'] },
    { upstreamResults: results },
  );
  assert.equal(barrier.status, 'succeeded');
  results.push(barrier);

  const handoff = await runner.run({
    id: 'deliver', type: 'handoff', scopeKey: 'batch:e2e', artifactId: 'handoff-e2e',
    producerTaskId: 'task-a', summary: 'fix verified by gateway build',
    files: ['src/a.ts'], verification: { build: 'gateway exit 0' },
  }, { upstreamResults: results });
  assert.equal(handoff.status, 'succeeded');
  assert.equal(handoff.artifact.revision, 1);
  assert.equal(buildAttempts, 2);
  assert.equal(leaseRegistry.listActive('batch:e2e').length, 0);
});
