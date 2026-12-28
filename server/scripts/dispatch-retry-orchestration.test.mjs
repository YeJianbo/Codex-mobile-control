import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyDispatchFailure,
  createDispatchSubmissionTracker,
  decideDispatchRecovery,
  exponentialBackoffMs,
  nextAuthorizedFallbackModel,
  parseRetryAfterMs,
} from '../src/services/dispatchRetryPolicy.ts';
import {SubmissionFailure} from '../src/services/submissionErrors.ts';
import {OrchestrationMetricsTracker} from '../src/services/orchestrationMetrics.ts';

// --- P1-1: dispatch retry policy ---

test('dispatch WASM matches JS backoff and Retry-After units at boundaries',()=>{
  for(const attempt of [-1,0,1.5,5,31,64,1023,1024,1e12,NaN,Infinity]){
    for(const baseMs of [0,.25,1500,Number.MIN_VALUE]){
      const retries=Number.isFinite(attempt)&&attempt>=0?Math.floor(attempt):0;
      assert.equal(exponentialBackoffMs(attempt,{baseMs,maxMs:30000}),Math.min(30000,baseMs*2**retries));
    }
  }
  for(const value of [0,.001,1,299.9,301,999.9,1000,1001,300001]){
    const expected=Math.min(300000,value>=1000?value:value*1000);
    assert.equal(parseRetryAfterMs({retryAfter:value}),expected);
    assert.equal(parseRetryAfterMs({retryAfter:String(value)}),expected);
    assert.equal(parseRetryAfterMs({retryAfterMs:value,retryAfter:1}),Math.min(300000,value));
  }
});

test('before-submit Client not started retries the same channel', () => {
  const decision = decideDispatchRecovery({
    phase: 'before_submit',
    submittedToUpstream: false,
    hasSideEffects: false,
    error: new Error('Client not started'),
    errorMessage: 'Client not started',
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
  });
  assert.equal(decision.action, 'retry_same');
  assert.equal(decision.phase, 'before_submit');
  assert.equal(decision.failureKind, 'not_started');
  assert.equal(decision.nextModel, undefined);

  const classification = classifyDispatchFailure(new Error('Client not started'), {
    phase: 'before_submit',
    submittedToUpstream: false,
  });
  assert.equal(classification.failureKind, 'not_started');
  assert.equal(classification.phase, 'before_submit');
  assert.equal(classification.retryable, true);
});

test('before-submit ECONNREFUSED also retries the same channel', () => {
  const decision = decideDispatchRecovery({
    phase: 'before_submit',
    submittedToUpstream: false,
    errorCode: 'ECONNREFUSED',
    errorMessage: 'connect ECONNREFUSED 127.0.0.1:9 before submit',
    model: 'codex::gpt-a',
    attempt: 1,
    maxRetries: 2,
  });
  assert.equal(decision.action, 'retry_same');
});

test('exhausted same-channel retries switch along the explicitly authorized fallback chain', () => {
  const decision = decideDispatchRecovery({
    phase: 'before_submit',
    submittedToUpstream: false,
    errorMessage: 'Client not started',
    model: 'codex::gpt-a',
    attempt: 2,
    maxRetries: 2,
    authorizedFallbackModels: ['codex::gpt-a', 'codex::gpt-b', 'codex::gpt-c'],
    attemptedModels: ['codex::gpt-a'],
  });
  assert.equal(decision.action, 'switch_fallback');
  assert.equal(decision.nextModel, 'codex::gpt-b');

  // Models already attempted are skipped, order is preserved.
  const next = nextAuthorizedFallbackModel({
    model: 'codex::gpt-b',
    authorizedFallbackModels: ['codex::gpt-a', 'codex::gpt-b', 'codex::gpt-c'],
    attemptedModels: ['codex::gpt-a', 'codex::gpt-b'],
  });
  assert.equal(next, 'codex::gpt-c');

  // An unavailable channel may switch immediately, without burning retries.
  const unavailable = decideDispatchRecovery({
    phase: 'before_submit',
    submittedToUpstream: false,
    errorMessage: 'Client not started',
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
    channelUnavailable: true,
    authorizedFallbackModels: ['codex::gpt-b'],
  });
  assert.equal(unavailable.action, 'switch_fallback');
  assert.equal(unavailable.nextModel, 'codex::gpt-b');
});

test('without explicit authorization the policy never switches models on its own', () => {
  for (const extra of [
    {},
    {authorizedFallbackModels: []},
    {authorizedFallbackModels: ['codex::gpt-b'], fallbackAuthorized: false},
    {authorizedFallbackModels: ['codex::gpt-a']},
  ]) {
    const decision = decideDispatchRecovery({
      phase: 'before_submit',
      submittedToUpstream: false,
      errorMessage: 'Client not started',
      model: 'codex::gpt-a',
      attempt: 5,
      maxRetries: 2,
      ...extra,
    });
    assert.equal(decision.action, 'fail');
    assert.equal(decision.nextModel, undefined);
    assert.match(decision.reason, /禁止私自切换模型/);
  }

  // Same guarantee when the channel is down rather than retries exhausted.
  const down = decideDispatchRecovery({
    phase: 'before_submit',
    submittedToUpstream: false,
    errorMessage: 'Client not started',
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
    channelUnavailable: true,
  });
  assert.equal(down.action, 'fail');
  assert.equal(down.nextModel, undefined);
});

test('after_effect with written files resumes the original task instead of re-dispatching', () => {
  const decision = decideDispatchRecovery({
    phase: 'after_effect',
    submittedToUpstream: true,
    hasSideEffects: true,
    affectedFiles: ['server/src/services/orchestrationMetrics.ts'],
    errorMessage: 'connection reset by peer',
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
    authorizedFallbackModels: ['codex::gpt-b'],
  });
  assert.equal(decision.action, 'resume_original');
  assert.equal(decision.phase, 'after_effect');
  assert.deepEqual(decision.affectedFiles, ['server/src/services/orchestrationMetrics.ts']);
  assert.match(decision.reason, /禁止新建会话或盲目重派/);
  assert.match(decision.reason, /恢复并继续原任务/);

  // Evidence alone (no explicit phase) is enough to reach the same decision.
  const inferred = decideDispatchRecovery({
    affectedFiles: ['a.ts'],
    errorMessage: 'socket hang up after writing file',
    model: 'codex::gpt-a',
  });
  assert.equal(inferred.action, 'resume_original');
  assert.equal(inferred.phase, 'after_effect');
});

test('uncertain empty responses probe the original task and never blindly re-send', () => {
  for (const extra of [
    {phase: 'uncertain', submittedToUpstream: true, errorMessage: 'empty response'},
    {phase: 'rpc_inflight', submittedToUpstream: true, emptyResponse: true, usageTotal: 0},
    {submittedToUpstream: true, errorMessage: 'upstream returned usage: 0 with no result'},
    {submittedToUpstream: true, error: new SubmissionFailure('uncertain', '发送结果待确认')},
  ]) {
    const decision = decideDispatchRecovery({
      model: 'codex::gpt-a',
      attempt: 0,
      maxRetries: 2,
      authorizedFallbackModels: ['codex::gpt-b'],
      ...extra,
    });
    assert.equal(decision.action, 'probe_original', JSON.stringify(extra));
    assert.match(decision.reason, /先按原任务与原生会话查询状态/);
  }

  // An in-flight RPC that simply failed mid-flight is probed the same way.
  const inflight = decideDispatchRecovery({
    phase: 'rpc_inflight',
    submittedToUpstream: true,
    errorMessage: 'RPC timeout',
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
  });
  assert.equal(inflight.action, 'probe_original');
});

test('429 rate limits queue with the parsed retry-after or capped exponential backoff', () => {
  const parsed = decideDispatchRecovery({
    phase: 'rpc_inflight',
    submittedToUpstream: true,
    httpStatus: 429,
    errorMessage: '429 Too Many Requests, retry after 2000ms',
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
  });
  assert.equal(parsed.action, 'backoff_queue');
  assert.equal(parsed.retryAfterMs, 2000);
  assert.equal(parsed.delayMs, 2000);

  assert.equal(parseRetryAfterMs({errorMessage: 'Retry-After: 3'}), 3000);
  assert.equal(parseRetryAfterMs({errorMessage: 'please retry in 5 seconds'}), 5000);
  assert.equal(parseRetryAfterMs({retryAfterMs: 2500}), 2500);

  // No explicit wait: exponential backoff, capped.
  const backedOff = decideDispatchRecovery({
    httpStatus: 429,
    errorMessage: 'rate limit exceeded',
    attempt: 1,
    maxRetries: 9,
    model: 'codex::gpt-a',
  });
  assert.equal(backedOff.action, 'backoff_queue');
  assert.equal(backedOff.retryAfterMs, 2000);
  assert.equal(exponentialBackoffMs(0), 1000);
  assert.equal(exponentialBackoffMs(99), 30000);
});

test('permission, approval, read-only and config failures escalate immediately', () => {
  for (const errorMessage of [
    'permission denied by read-only policy',
    'approval denied for this tool call',
    '子任务不能扩大父任务的只读权限',
    'unknown model: no-such-model',
  ]) {
    const decision = decideDispatchRecovery({
      phase: 'before_submit',
      submittedToUpstream: false,
      errorMessage,
      model: 'codex::gpt-a',
      attempt: 0,
      maxRetries: 2,
      authorizedFallbackModels: ['codex::gpt-b'],
    });
    assert.equal(decision.action, 'escalate', errorMessage);
    assert.equal(decision.nextModel, undefined);
  }
});

test('a writer-occupied session queues instead of racing the running turn', () => {
  const decision = decideDispatchRecovery({
    error: new SubmissionFailure('writer_occupied', 'A prompt is already running for this session'),
    model: 'codex::gpt-a',
    attempt: 0,
    maxRetries: 2,
  });
  assert.equal(decision.action, 'backoff_queue');
  assert.equal(decision.failureKind, 'writer_occupied');
  assert.equal(decision.phase, 'before_submit');
});

test('the submission tracker records phase transitions and attempted models', () => {
  const tracker = createDispatchSubmissionTracker();
  tracker.recordAttempt('codex::gpt-a');
  assert.equal(tracker.phase, 'before_submit');
  tracker.markSubmittedToUpstream();
  assert.equal(tracker.phase, 'rpc_inflight');
  tracker.markSideEffect(['src/a.ts']);
  assert.deepEqual(tracker.snapshot(), {
    phase: 'after_effect',
    currentModel: 'codex::gpt-a',
    attemptedModels: ['codex::gpt-a'],
    submittedToUpstream: true,
    hasSideEffects: true,
    affectedFiles: ['src/a.ts'],
  });
  const decision = tracker.decide({errorMessage: 'disconnect after write'});
  assert.equal(decision.action, 'resume_original');
  assert.deepEqual(decision.attemptedModels, ['codex::gpt-a']);
});

// --- P1-3: orchestration metrics ---

function seededTracker() {
  const tracker = new OrchestrationMetricsTracker();
  // Parent p1 / batch b1: one delivered wake, three coalesced wakes.
  tracker.recordWakeEvent({parentThreadId: 'p1', batchId: 'b1', taskId: 't1', outcome: 'woken'});
  tracker.recordWakeEvent({parentThreadId: 'p1', batchId: 'b1', taskId: 't1', coalesced: true});
  tracker.recordWakeEvent({parentThreadId: 'p1', batchId: 'b1', taskId: 't1', outcome: 'suppressed'});
  tracker.recordWakeEvent({parentThreadId: 'p1', batchId: 'b1', taskId: 't2', outcome: 'coalesced'});
  // Batch-level event without a task rides on the batch record only.
  tracker.recordWakeEvent({parentThreadId: 'p1', batchId: 'b1', outcome: 'coalesced'});
  // Active polling while blocked on a wait.
  tracker.recordWakeEvent({parentThreadId: 'p1', batchId: 'b1', taskId: 't1', outcome: 'poll', blockedWaitMs: 400});
  tracker.recordActivePoll({parentThreadId: 'p1', batchId: 'b1', taskId: 't2', blockedWaitMs: 100});

  tracker.recordDeterministicNode({parentThreadId: 'p1', batchId: 'b1', taskId: 't1'});
  tracker.recordDeterministicNode({parentThreadId: 'p1', batchId: 'b1', taskId: 't2', savedTurns: 2});

  tracker.recordRetry({parentThreadId: 'p1', batchId: 'b1', taskId: 't1', action: 'retry_same'});
  tracker.recordRetry({
    parentThreadId: 'p1',
    batchId: 'b1',
    taskId: 't2',
    action: 'switch_fallback',
    model: 'codex::gpt-a',
    nextModel: 'codex::gpt-b',
  });

  tracker.recordTaskTerminal({
    parentThreadId: 'p1',
    batchId: 'b1',
    taskId: 't1',
    usage: {input: 100, cached: 10, output: 20, reasoning: 5, total: 120, durationMs: 1000},
  });
  tracker.recordTaskTerminal({
    parentThreadId: 'p1',
    batchId: 'b1',
    taskId: 't2',
    usage: {inputTokens: 50, outputTokens: 30, totalTokens: 80, durationMs: 500},
    activePollCount: 2,
    blockedWaitMs: 250,
  });

  // A second parent must stay isolated.
  tracker.recordWakeEvent({parentThreadId: 'p2', batchId: 'b2', taskId: 't9', outcome: 'woken'});
  tracker.recordTaskTerminal({
    parentThreadId: 'p2',
    batchId: 'b2',
    taskId: 't9',
    usage: {input: 7, output: 3, durationMs: 90},
  });
  return tracker;
}

test('wake coalescing, deterministic nodes, retries and usage aggregate by parent, batch and task', () => {
  const tracker = seededTracker();

  const batch = tracker.getBatchSummary('b1');
  assert.equal(batch.batchId, 'b1');
  assert.equal(batch.taskCount, 2);
  assert.equal(batch.terminalTaskCount, 2);
  assert.equal(batch.parentWakeCount, 1);
  assert.equal(batch.coalescedWakeCount, 4);
  assert.equal(batch.totalWakeEvents, 5);
  assert.equal(batch.wakeReductionRatio, 4 / 5);
  assert.equal(batch.estimatedSavedWakes, 4);
  assert.equal(batch.activePollCount, 4);
  assert.equal(batch.blockedWaitMs, 400 + 100 + 250);
  assert.equal(batch.deterministicNodeCount, 2);
  assert.equal(batch.deterministicSavedTurns, 3);
  assert.equal(batch.autoRetryCount, 2);
  assert.equal(batch.fallbackSwitchCount, 1);
  assert.deepEqual(batch.usage, {
    input: 150,
    cached: 10,
    output: 50,
    reasoning: 5,
    total: 200,
    durationMs: 1500,
  });

  const parent = tracker.getParentSummary('p1');
  assert.equal(parent.parentWakeCount, 1);
  assert.equal(parent.coalescedWakeCount, 4);
  assert.equal(parent.usage.total, 200);
  assert.equal(parent.deterministicSavedTurns, 3);

  const task = tracker.getTaskSummary('t1');
  assert.equal(task.taskId, 't1');
  assert.equal(task.parentThreadId, 'p1');
  assert.equal(task.batchId, 'b1');
  assert.equal(task.parentWakeCount, 1);
  assert.equal(task.coalescedWakeCount, 2);
  assert.equal(task.wakeReductionRatio, 2 / 3);
  assert.equal(task.deterministicNodeCount, 1);
  assert.equal(task.deterministicSavedTurns, 1);
  assert.equal(task.autoRetryCount, 1);
  assert.equal(task.fallbackSwitchCount, 0);
  assert.deepEqual(task.usage, {input: 100, cached: 10, output: 20, reasoning: 5, total: 120, durationMs: 1000});

  const other = tracker.getParentSummary('p2');
  assert.equal(other.parentWakeCount, 1);
  assert.equal(other.coalescedWakeCount, 0);
  assert.equal(other.wakeReductionRatio, 0);
  assert.deepEqual(other.usage, {input: 7, cached: 0, output: 3, reasoning: 0, total: 10, durationMs: 90});
});

test('unknown scopes report real zeros instead of fabricated ratios', () => {
  const tracker = new OrchestrationMetricsTracker();
  const batch = tracker.getBatchSummary('missing-batch');
  assert.equal(batch.parentWakeCount, 0);
  assert.equal(batch.coalescedWakeCount, 0);
  assert.equal(batch.wakeReductionRatio, 0);
  assert.equal(batch.estimatedSavedWakes, 0);
  assert.deepEqual(batch.usage, {input: 0, cached: 0, output: 0, reasoning: 0, total: 0, durationMs: 0});
});

test('snapshots serialize to JSON and restore identical summaries', () => {
  const tracker = seededTracker();
  const snapshot = JSON.parse(JSON.stringify(tracker.toSnapshot()));
  assert.equal(snapshot.version, 1);

  const restored = OrchestrationMetricsTracker.fromSnapshot(snapshot);
  assert.deepEqual(restored.getBatchSummary('b1'), tracker.getBatchSummary('b1'));
  assert.deepEqual(restored.getParentSummary('p1'), tracker.getParentSummary('p1'));
  assert.deepEqual(restored.getParentSummary('p2'), tracker.getParentSummary('p2'));
  assert.deepEqual(restored.getTaskSummary('t2'), tracker.getTaskSummary('t2'));

  // Constructor and instance restore accept the same snapshot shape.
  const viaConstructor = new OrchestrationMetricsTracker(snapshot);
  assert.deepEqual(viaConstructor.getBatchSummary('b1'), tracker.getBatchSummary('b1'));
  const viaRestore = new OrchestrationMetricsTracker();
  viaRestore.restore(snapshot);
  assert.deepEqual(viaRestore.getParentSummary('p1'), tracker.getParentSummary('p1'));
});
