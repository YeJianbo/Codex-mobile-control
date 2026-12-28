import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { CrossHarnessTasks } from '../dist/services/crossHarnessTasks.js';
import { CrossHandoffContinue, buildHandoffContext, extractHandoffItems } from '../dist/services/crossHandoffContinue.js';
import { registerCrossHandoffRoutes } from '../dist/routes/crossHandoff.js';

// Isolated continuation fixture: a real CrossHarnessTasks over a mock submit
// port (no model, no production task), a fake source-event reader standing
// in for the original harness's read path, and the real handoff service.
// The source session is only read; the target is a brand-new session.

const home = mkdtempSync(path.join(tmpdir(), 'cross-handoff-'));
const file = path.join(home, 'cross-harness.sqlite');
const projA = path.join(home, 'project-a');
mkdirSync(projA, { recursive: true });

const sourceEvents = [
  { type: 'user.message', threadId: 'src-1', turnId: 't1', itemId: 'u1', eventId: 'ev-u1', text: 'ORIGINAL-REQUEST: refactor the parser, keep the public API stable.', createdAt: '2026-12-11T09:00:00.000Z' },
  { type: 'reasoning.summary', threadId: 'src-1', turnId: 't1', text: 'SECRET-REASONING should never transfer', createdAt: '2026-12-11T09:00:01.000Z' },
  { type: 'message.delta', threadId: 'src-1', turnId: 't1', itemId: 'a1', text: 'I will start with the tokenizer.', createdAt: '2026-12-11T09:00:02.000Z' },
  { type: 'tool.started', threadId: 'src-1', turnId: 't1', title: 'shell', detail: 'SECRET-TOOL-INPUT', createdAt: '2026-12-11T09:00:03.000Z' },
  { type: 'tool.output', threadId: 'src-1', turnId: 't1', text: 'SECRET-TOOL-OUTPUT token=abc123', createdAt: '2026-12-11T09:00:04.000Z' },
  { type: 'terminal.output', threadId: 'src-1', turnId: 't1', stream: 'stdout', text: 'SECRET-TERMINAL-OUTPUT', createdAt: '2026-12-11T09:00:05.000Z' },
  { type: 'turn.completed', threadId: 'src-1', turnId: 't1', status: 'completed', createdAt: '2026-12-11T09:00:06.000Z' },
  { type: 'user.message', threadId: 'src-1', turnId: 't2', itemId: 'u2', eventId: 'ev-u2', text: 'Also handle the empty-input edge case.', createdAt: '2026-12-11T09:01:00.000Z' },
  { type: 'message.delta', threadId: 'src-1', turnId: 't2', itemId: 'c2', phase: 'commentary', text: 'COMMENTARY-PROGRESS-NOTE', createdAt: '2026-12-11T09:01:00.500Z' },
  { type: 'user.message', threadId: 'src-1', turnId: 't2x', itemId: 'cx', eventId: 'ev-compact', text: 'Another language model started to solve this problem. SECRET-COMPACTION-SUMMARY', createdAt: '2026-12-11T09:01:00.750Z' },
  { type: 'message.delta', threadId: 'src-1', turnId: 't2', itemId: 'a2', phase: 'final_answer', text: 'Added the empty-input guard in parser.ts.', textComplete: true, createdAt: '2026-12-11T09:01:01.000Z' },
  { type: 'file.changed', threadId: 'src-1', turnId: 't2', itemId: 'f2', files: ['src/parser.ts'], diff: 'SECRET-DIFF', createdAt: '2026-12-11T09:01:02.000Z' },
  { type: 'error', threadId: 'src-1', turnId: 't2', message: 'ESLint failed on the first attempt.', createdAt: '2026-12-11T09:01:03.000Z' },
  { type: 'message.delta', threadId: 'src-1', turnId: 't3', itemId: 'a3', text: 'PARTIAL-STREAM-THAT-NEVER-FINISHED', createdAt: '2026-12-11T09:02:00.000Z' },
  { type: 'user.message', threadId: 'src-1', turnId: 't3', itemId: 'u3', eventId: 'ev-u3', text: '/goal focus on the red error region.', files: [{ name: 'secret-shot.png' }], createdAt: '2026-12-11T09:02:01.000Z' },
  { type: 'message.delta', threadId: 'src-1', turnId: 't3', itemId: 'a4', text: 'Identified the renderer error region.', textComplete: true, createdAt: '2026-12-11T09:02:02.000Z' },
];

const receipts = new Map(), histories = new Map(), runningIds = new Set(), submitted = [];
let sends = 0;
const port = {
  submit: async (command) => {
    submitted.push(command); sends++;
    const child = command.threadId || `target-child-${sends}`;
    receipts.set(command.requestId, { state: 'accepted', threadId: child });
    const events = histories.get(child) || [];
    histories.set(child, events);
    events.push({ type: 'turn.started', threadId: child, turnId: `turn-${sends}`, requestId: command.requestId, createdAt: new Date().toISOString() });
    runningIds.add(child);
  },
  receipt: async (id) => receipts.get(id),
  requestThread: () => undefined,
  events: async (id) => histories.get(id) || [],
  running: (id) => runningIds.has(id),
  allowsUnattributedStart: () => false,
  interrupt: async () => {},
  relate: () => {},
};
const tasks = new CrossHarnessTasks(file, port);
let mutableSourceEvents = [...sourceEvents];
const openTurnEvents = [
  { type: 'user.message', threadId: 'src-openturn', turnId: 'to1', eventId: 'ev-open-u', text: 'start something long', createdAt: '2026-12-11T09:03:00.000Z' },
  { type: 'turn.started', threadId: 'src-openturn', turnId: 'to1', createdAt: '2026-12-11T09:03:01.000Z' },
  { type: 'message.delta', threadId: 'src-openturn', turnId: 'to1', itemId: 'oa1', text: 'still working', createdAt: '2026-12-11T09:03:02.000Z' },
];
const service = new CrossHandoffContinue(file, {
  createTask: (input, options) => tasks.create(input, options),
  inspectTask: async (taskId) => { try { return await tasks.inspect(taskId); } catch { return undefined; } },
  readSourceEvents: async (threadId) => {
    if (threadId === 'src-empty') return [];
    if (threadId === 'src-toolsonly') return [{ type: 'tool.output', threadId, text: 'SECRET-ONLY-TOOL-OUTPUT', createdAt: '2026-12-11T09:00:00.000Z' }];
    if (threadId === 'src-openturn') return openTurnEvents;
    if (threadId === 'src-huge') return [{ type: 'user.message', threadId, eventId: 'ev-huge', text: 'y'.repeat(5000), createdAt: '2026-12-11T09:00:00.000Z' }];
    return mutableSourceEvents;
  },
  sourceThread: async (threadId) => {
    if (threadId === 'src-1') return { projectPath: projA, harness: 'codex', running: false };
    if (threadId === 'src-running') return { projectPath: projA, harness: 'codex', running: true };
    if (threadId === 'src-pi') return { projectPath: projA, harness: 'pi', running: false };
    if (threadId === 'src-empty' || threadId === 'src-toolsonly' || threadId === 'src-openturn' || threadId === 'src-huge') return { projectPath: projA, harness: 'codex', running: false };
    return undefined;
  },
  validateTargetModel: async (model) => {
    if (!['claude::test', 'pi::test', 'codex::test'].includes(model)) throw Error(`目标模型不可派发：${model}`);
  },
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

test.after(async () => { service.close(); await tasks.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); });

test('extraction keeps conversation and outcomes, drops reasoning, tool output, diffs and partials', () => {
  const items = extractHandoffItems(sourceEvents);
  const texts = items.map((item) => item.text).join('\n');
  assert.ok(texts.includes('ORIGINAL-REQUEST'));
  assert.ok(texts.includes('Added the empty-input guard'));
  assert.ok(texts.includes('File change: src/parser.ts'));
  assert.ok(texts.includes('ESLint failed'));
  assert.ok(!texts.includes('SECRET-REASONING'));
  assert.ok(!texts.includes('SECRET-TOOL'), 'tool input/output never extracted');
  assert.ok(!texts.includes('SECRET-TERMINAL'), 'terminal output never extracted');
  assert.ok(!texts.includes('SECRET-DIFF'), 'diffs never extracted');
  assert.ok(!texts.includes('PARTIAL-STREAM-THAT-NEVER-FINISHED'), 'unfinished streamed answer is not history');
  assert.ok(!texts.includes('secret-shot.png'), 'attachments are not replayed');
  assert.ok(!texts.includes('COMMENTARY-PROGRESS-NOTE'), 'commentary-phase deltas are progress narration, not answers');
  assert.ok(!texts.includes('SECRET-COMPACTION-SUMMARY'), 'compaction summaries are not user instructions');
  const queueTexts = extractHandoffItems([
    { type: 'user.message', threadId: 'src-1', eventId: 'ev-q1', status: 'queued', text: 'QUEUED-NEVER-DELIVERED' },
    { type: 'user.message', threadId: 'src-1', eventId: 'ev-q2', status: 'queued', canSendNow: true, text: 'ADMITTED-STILL-QUEUED' },
    { type: 'user.message', threadId: 'src-1', eventId: 'ev-q3', status: 'queue.cancelled', text: 'CANCELLED-MSG' },
    { type: 'user.message', threadId: 'src-1', eventId: 'ev-q4', status: 'pending', text: 'PENDING-MSG' },
    { type: 'user.message', threadId: 'src-1', eventId: 'ev-q5', text: 'DELIVERED-USER-MSG' },
  ]).map((item) => item.text).join('\n');
  assert.ok(queueTexts.includes('DELIVERED-USER-MSG'));
  assert.ok(!queueTexts.includes('QUEUED-NEVER-DELIVERED'));
  assert.ok(!queueTexts.includes('ADMITTED-STILL-QUEUED'), 'admitted-but-queued is still undelivered');
  assert.ok(!queueTexts.includes('CANCELLED-MSG'));
  assert.ok(!queueTexts.includes('PENDING-MSG'));
});

test('budgeted selection prioritizes first/last turns, stays within budget, and quotes slash commands', () => {
  const many = [...sourceEvents];
  for (let i = 0; i < 8; i++) {
    many.push(
      { type: 'user.message', threadId: 'src-1', turnId: `m${i}`, eventId: `ev-mid-u${i}`, text: `MIDDLE-USER-${i} ${'padding '.repeat(60)}`, createdAt: `2026-12-11T09:1${i}:00.000Z` },
      { type: 'message.delta', threadId: 'src-1', turnId: `m${i}`, itemId: `mid-a${i}`, text: `MIDDLE-ASSISTANT-${i} ${'filler '.repeat(60)}`, textComplete: true, createdAt: `2026-12-11T09:1${i}:01.000Z` },
    );
  }
  const built = buildHandoffContext(many, { sourceThreadId: 'src-1', sourceHarness: 'codex', targetModel: 'claude::test', budgetBytes: 4096 });
  assert.ok(Buffer.byteLength(built.context, 'utf8') <= 4096, `context fits budget (${Buffer.byteLength(built.context, 'utf8')})`);
  assert.ok(built.selectedItemIds.includes('ev-u1'), 'original request selected first');
  assert.ok(built.selectedItemIds.includes('ev-mid-u7'), 'latest user item (array tail) selected');
  assert.ok(built.omittedCount > 0, 'middle items omitted under budget');
  assert.ok(built.context.includes('Omitted item IDs'));
  const small = buildHandoffContext(sourceEvents, { sourceThreadId: 'src-1', sourceHarness: 'codex', targetModel: 'claude::test', budgetBytes: 4096 });
  assert.ok(small.selectedItemIds.includes('ev-u3'));
  assert.ok(small.context.includes('/\u2060goal'), 'historical slash commands are quoted inert');
  assert.ok(!built.context.includes('SECRET-TOOL-OUTPUT'));
});

test('continuation creates a new target session with provenance, explicit receipt, and idempotent replay', async () => {
  const input = {
    sourceThreadId: 'src-1',
    targetModel: 'claude::test',
    continuationText: 'Now update the tests.',
    requestId: 'handoff-req-1',
  };
  const record = await service.continue(input);
  assert.ok(record.taskId, 'receipt carries the created task id');
  assert.equal(record.sourceThreadId, 'src-1');
  assert.equal(record.sourceHarness, 'codex');
  assert.equal(record.targetModel, 'claude::test');
  assert.ok(record.selectedItemIds.includes('ev-u1'));
  assert.ok(record.coveredFrom && record.coveredTo);
  await settle();

  assert.equal(submitted.length, 1, 'exactly one target dispatch');
  assert.equal(submitted[0].threadId, undefined, 'target is a new session, not the source thread');
  assert.equal(submitted[0].model, 'claude::test');
  assert.ok(submitted[0].text.includes('Source thread: src-1'));
  assert.ok(submitted[0].text.includes('ORIGINAL-REQUEST'));
  assert.ok(submitted[0].text.endsWith('Continuation request:\nNow update the tests.'), 'continuation prompt intact at the tail');
  assert.ok(!submitted[0].text.includes('SECRET-TOOL-OUTPUT'));
  assert.ok(!submitted[0].text.includes('SECRET-REASONING'));
  assert.ok(!submitted[0].text.includes('secret-shot.png'));

  const detail = await tasks.inspect(record.taskId);
  assert.equal(detail.parentId, 'src-1', 'delegation provenance points at the source session');
  assert.equal(detail.model, 'claude::test');

  // Replay: same request id + same intent returns the same continuation.
  const replay = await service.continue(input);
  assert.equal(replay.taskId, record.taskId);
  await settle();
  assert.equal(submitted.length, 1, 'replay does not dispatch again');
  await assert.rejects(
    service.continue({ ...input, continuationText: 'different continuation' }),
    /请求编号已用于其他接续/,
  );
  assert.equal(submitted.length, 1);

  // Finish the target turn; the receipt resolves to the new child session.
  const receipt1 = await service.receipt('handoff-req-1');
  assert.ok(receipt1.childId && receipt1.childId !== 'src-1', 'target session is distinct from the source');
  const child = receipt1.childId;
  const events = histories.get(child) || [];
  const start = events.filter((e) => e.type === 'turn.started').at(-1);
  events.push(
    { type: 'message.delta', threadId: child, turnId: start.turnId, itemId: 'answer', text: 'tests updated', textComplete: true, createdAt: new Date().toISOString() },
    { type: 'turn.completed', threadId: child, turnId: start.turnId, status: 'completed', createdAt: new Date().toISOString() },
  );
  runningIds.delete(child);
  const receipt2 = await service.receipt('handoff-req-1');
  assert.equal(receipt2.state, 'completed');
  assert.equal(receipt2.childId, child);

  // Guard rails dispatch nothing.
  const before = submitted.length;
  await assert.rejects(service.continue({ sourceThreadId: 'src-running', targetModel: 'claude::test', requestId: 'handoff-running' }), /正在运行/);
  await assert.rejects(service.continue({ sourceThreadId: 'src-ghost', targetModel: 'claude::test', requestId: 'handoff-ghost' }), /不存在/);
  await assert.rejects(service.continue({ ...input, requestId: 'handoff-budget', budgetBytes: 100 }), /历史预算/);
  assert.equal(submitted.length, before);
});

test('same-harness and undispatchable targets are rejected before any dispatch or record', async () => {
  const before = submitted.length;
  await assert.rejects(
    service.continue({ sourceThreadId: 'src-1', targetModel: 'codex::test', requestId: 'handoff-same-1' }),
    /同一 Harness/,
  );
  await assert.rejects(
    service.continue({ sourceThreadId: 'src-pi', targetModel: 'bogus::x', requestId: 'handoff-bad-1' }),
    /不可派发/,
  );
  await assert.rejects(
    service.preview({ sourceThreadId: 'src-pi', targetModel: 'pi::test' }),
    /同一 Harness/,
  );
  assert.equal(await service.receipt('handoff-same-1'), undefined);
  assert.equal(await service.receipt('handoff-bad-1'), undefined);
  await settle();
  assert.equal(submitted.length, before, 'rejected targets dispatch nothing');
});

test('missing or non-transferable history and open turns never claim a continuation', async () => {
  const before = submitted.length;
  await assert.rejects(service.continue({ sourceThreadId: 'src-empty', targetModel: 'claude::test', requestId: 'handoff-empty-1' }), /没有可接续的历史/);
  await assert.rejects(service.continue({ sourceThreadId: 'src-toolsonly', targetModel: 'claude::test', requestId: 'handoff-tools-1' }), /没有可接续的历史/);
  await assert.rejects(service.preview({ sourceThreadId: 'src-empty', targetModel: 'claude::test' }), /没有可接续的历史/);
  await assert.rejects(service.continue({ sourceThreadId: 'src-openturn', targetModel: 'claude::test', requestId: 'handoff-open-1' }), /未结束轮次|正在运行/);
  assert.equal(await service.receipt('handoff-empty-1'), undefined);
  assert.equal(await service.receipt('handoff-open-1'), undefined);
  await settle();
  assert.equal(submitted.length, before);
});

test('preview is read-only and binds submission to the exact selection', async () => {
  const before = submitted.length;
  const preview = await service.preview({ sourceThreadId: 'src-1', targetModel: 'claude::test', budgetBytes: 4096 });
  assert.match(preview.previewHash, /^[0-9a-f]{64}$/);
  assert.equal(preview.previewHash, preview.contextHash);
  assert.ok(preview.selectedItemIds.includes('ev-u1'));
  assert.ok(preview.itemCount > 0);
  assert.ok(Buffer.byteLength(preview.context, 'utf8') <= 4096);
  await settle();
  assert.equal(submitted.length, before, 'preview makes no model call and dispatches nothing');

  // Source changes after the preview: bound submission is refused with 409
  // and records nothing, so the same requestId can be reused after re-preview.
  mutableSourceEvents = [...mutableSourceEvents,
    { type: 'user.message', threadId: 'src-1', turnId: 't9', eventId: 'ev-new-u', text: 'CHANGED-SOURCE-MARKER follow-up', createdAt: '2026-12-11T09:30:00.000Z' },
    { type: 'message.delta', threadId: 'src-1', turnId: 't9', itemId: 'a9', text: 'ack changed source', textComplete: true, createdAt: '2026-12-11T09:30:01.000Z' },
  ];
  await assert.rejects(
    service.continue({ sourceThreadId: 'src-1', targetModel: 'claude::test', requestId: 'handoff-stale-1', continuationText: 'go', budgetBytes: 4096, previewHash: preview.previewHash }),
    (e) => e.status === 409 && /已变化/.test(e.message),
  );
  assert.equal(await service.receipt('handoff-stale-1'), undefined, 'stale binding leaves no poisoned record');
  const fresh = await service.continue({ sourceThreadId: 'src-1', targetModel: 'claude::test', requestId: 'handoff-stale-1', continuationText: 'go', budgetBytes: 4096 });
  assert.ok(fresh.taskId, 'unbound retry of the same requestId succeeds on the fresh selection');
  await settle();
  assert.ok(submitted.at(-1).text.includes('CHANGED-SOURCE-MARKER'));
});

test('first recorded context wins across dispatch failure, restart retry, and concurrent callers', async () => {
  const v1 = [
    { type: 'user.message', threadId: 'src-1', turnId: 'v1t', eventId: 'ev-v1-u', text: 'FIRST-CONTEXT-MARKER original request', createdAt: '2026-12-11T08:00:00.000Z' },
    { type: 'message.delta', threadId: 'src-1', turnId: 'v1t', itemId: 'v1a', text: 'FIRST-ANSWER', textComplete: true, createdAt: '2026-12-11T08:00:01.000Z' },
  ];
  const v2 = [
    { type: 'user.message', threadId: 'src-1', turnId: 'v2t', eventId: 'ev-v2-u', text: 'SECOND-CONTEXT-MARKER changed request', createdAt: '2026-12-11T08:05:00.000Z' },
    { type: 'message.delta', threadId: 'src-1', turnId: 'v2t', itemId: 'v2a', text: 'SECOND-ANSWER', textComplete: true, createdAt: '2026-12-11T08:05:01.000Z' },
  ];
  // Failure + restart: first attempt records v1 context, dispatch throws;
  // after restart with the source now at v2, the retry must reuse v1.
  let reads = 0;
  let failFirst = true;
  const createCalls = [];
  const atomicFile = path.join(home, 'atomic.sqlite');
  const fakePort = {
    createTask: async (input) => {
      createCalls.push(input);
      if (failFirst) throw Error('dispatch boom');
      return { id: 'task-atomic-1', state: 'starting', childId: 'child-atomic-1' };
    },
    inspectTask: async () => ({ id: 'task-atomic-1', state: 'completed', childId: 'child-atomic-1' }),
    readSourceEvents: async () => { reads++; return reads === 1 ? v1 : v2; },
    sourceThread: async () => ({ projectPath: projA, harness: 'codex', running: false }),
    validateTargetModel: async () => {},
  };
  const input = { sourceThreadId: 'src-1', targetModel: 'claude::test', requestId: 'atomic-1', continuationText: 'go' };
  const svcA = new CrossHandoffContinue(atomicFile, fakePort);
  await assert.rejects(svcA.continue(input), /dispatch boom/);
  const uncertain = await svcA.receipt('atomic-1');
  assert.equal(uncertain.state, 'uncertain');
  assert.deepEqual(uncertain.selectedItemIds, ['ev-v1-u', 'v1a']);
  svcA.close();
  failFirst = false;
  const svcB = new CrossHandoffContinue(atomicFile, fakePort);
  const retried = await svcB.continue(input);
  assert.equal(retried.taskId, 'task-atomic-1');
  assert.equal(createCalls.length, 2);
  assert.ok(createCalls[1].text.includes('FIRST-CONTEXT-MARKER'), 'restart retry reuses the first recorded context');
  assert.ok(!createCalls[1].text.includes('SECOND-CONTEXT-MARKER'), 'later source history does not leak into the recorded continuation');
  svcB.close();

  // Concurrent same-request callers share one inflight dispatch.
  let concReads = 0;
  const concCalls = [];
  const concPort = {
    createTask: async (input) => { concCalls.push(input); await settle(); return { id: 'task-conc-1', state: 'starting', childId: 'child-conc-1' }; },
    inspectTask: async () => ({ id: 'task-conc-1', state: 'starting', childId: 'child-conc-1' }),
    readSourceEvents: async () => { concReads++; if (concReads === 1) { await new Promise((r) => setTimeout(r, 30)); return v1; } return v2; },
    sourceThread: async () => ({ projectPath: projA, harness: 'codex', running: false }),
    validateTargetModel: async () => {},
  };
  const svcC = new CrossHandoffContinue(path.join(home, 'atomic2.sqlite'), concPort);
  const concInput = { sourceThreadId: 'src-1', targetModel: 'claude::test', requestId: 'conc-1', continuationText: 'go' };
  const [r1, r2] = await Promise.all([svcC.continue(concInput), svcC.continue(concInput)]);
  assert.equal(r1.taskId, 'task-conc-1');
  assert.equal(r2.taskId, 'task-conc-1');
  assert.equal(concCalls.length, 1, 'concurrent duplicates dispatch once');
  assert.ok(concCalls[0].text.includes('FIRST-CONTEXT-MARKER'));
  const conc2First = svcC.continue({ ...concInput, requestId: 'conc-2' });
  await assert.rejects(
    svcC.continue({ ...concInput, requestId: 'conc-2', continuationText: 'different' }),
    /请求编号已用于其他接续/,
  );
  await conc2First;
  svcC.close();
});

test('omitted-id reservation cannot blow the budget, and zero-selection is an explicit error', async () => {
  const longId = (n) => `ev-${'x'.repeat(600)}-${n}`;
  const events = [];
  for (let i = 0; i < 10; i++) {
    events.push({ type: 'user.message', threadId: 'src-1', eventId: longId(i), text: `item-${i} ${'z'.repeat(800)}`, createdAt: `2026-12-11T09:0${i}:00.000Z` });
  }
  events.push({ type: 'message.delta', threadId: 'src-1', turnId: 'fin', itemId: longId(99), text: 'final answer short', textComplete: true, createdAt: '2026-12-11T09:20:00.000Z' });
  const built = buildHandoffContext(events, { sourceThreadId: 'src-1', sourceHarness: 'codex', targetModel: 'claude::test', budgetBytes: 4096 });
  assert.ok(built.omittedCount > 0, 'fixture omits under budget');
  assert.ok(Buffer.byteLength(built.context, 'utf8') <= 4096, `context stays within budget (${Buffer.byteLength(built.context, 'utf8')} bytes)`);
  assert.ok(!built.context.includes('Omitted item IDs'), 'huge ids are not listed when the reservation trims to zero');

  const before = submitted.length;
  await assert.rejects(service.preview({ sourceThreadId: 'src-huge', targetModel: 'claude::test', budgetBytes: 4096 }), /没有可传递内容/);
  await assert.rejects(service.continue({ sourceThreadId: 'src-huge', targetModel: 'claude::test', requestId: 'handoff-huge-1', budgetBytes: 4096 }), /没有可传递内容/);
  assert.equal(await service.receipt('handoff-huge-1'), undefined);
  await settle();
  assert.equal(submitted.length, before, 'zero-selection dispatches nothing');
});

test('HTTP entry returns an explicit receipt and resolves it by request id', async () => {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const status = Number(error?.status) || 400;
    return reply.code(status).send({ error: error instanceof Error ? error.message : 'error' });
  });
  registerCrossHandoffRoutes(app, {
    service,
    assertCrossHarnessLocal: (request) => {
      if (request.headers['x-test-local'] !== '1') throw Object.assign(new Error('local only'), { status: 403 });
    },
  });
  test.after(async () => { await app.close(); });

  const denied = await app.inject({
    method: 'POST', url: '/api/cross-harness/handoff-continue',
    payload: { sourceThreadId: 'src-1', targetModel: 'claude::test', requestId: 'handoff-http-1' },
  });
  assert.equal(denied.statusCode, 403, 'non-local caller rejected');

  const created = await app.inject({
    method: 'POST', url: '/api/cross-harness/handoff-continue',
    headers: { 'x-test-local': '1' },
    payload: { sourceThreadId: 'src-1', targetModel: 'pi::test', requestId: 'handoff-http-1', continuationText: 'continue over HTTP' },
  });
  assert.equal(created.statusCode, 202);
  const handoff = created.json().handoff;
  assert.ok(handoff.taskId);
  assert.equal(handoff.sourceHarness, 'codex');
  assert.equal(handoff.targetModel, 'pi::test');

  const fetched = await app.inject({ url: '/api/cross-harness/handoffs/handoff-http-1', headers: { 'x-test-local': '1' } });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().handoff.taskId, handoff.taskId);
  const missing = await app.inject({ url: '/api/cross-harness/handoffs/nope', headers: { 'x-test-local': '1' } });
  assert.equal(missing.statusCode, 404);
  const forged = await app.inject({
    method: 'POST', url: '/api/cross-harness/handoff-continue', headers: { 'x-test-local': '1' },
    payload: { sourceThreadId: 'src-1', targetModel: 'pi::test', requestId: 'handoff-http-2', actor: 'someone-else' },
  });
  assert.equal(forged.statusCode, 400, 'strict schema rejects caller-supplied identity fields');

  // Preview: same local auth (403, not the global handler's plain-Error 400),
  // no dispatch, and a stale previewHash binds to 409 with nothing recorded.
  const previewDenied = await app.inject({
    method: 'POST', url: '/api/cross-harness/handoff-preview',
    payload: { sourceThreadId: 'src-1', targetModel: 'claude::test' },
  });
  assert.equal(previewDenied.statusCode, 403, 'auth failure is a real 403');
  const previewRes = await app.inject({
    method: 'POST', url: '/api/cross-harness/handoff-preview', headers: { 'x-test-local': '1' },
    payload: { sourceThreadId: 'src-1', targetModel: 'claude::test', budgetBytes: 4096 },
  });
  assert.equal(previewRes.statusCode, 200);
  const preview = previewRes.json().preview;
  assert.match(preview.previewHash, /^[0-9a-f]{64}$/);
  assert.ok(preview.selectedItemIds.includes('ev-u1'));
  assert.ok(preview.omittedCount >= 0);
  const stale = await app.inject({
    method: 'POST', url: '/api/cross-harness/handoff-continue', headers: { 'x-test-local': '1' },
    payload: { sourceThreadId: 'src-1', targetModel: 'claude::test', requestId: 'handoff-http-stale', budgetBytes: 4096, previewHash: '0'.repeat(64) },
  });
  assert.equal(stale.statusCode, 409, 'mismatched preview binding rejected before dispatch');
  const staleReceipt = await app.inject({ url: '/api/cross-harness/handoffs/handoff-http-stale', headers: { 'x-test-local': '1' } });
  assert.equal(staleReceipt.statusCode, 404, 'stale submission recorded nothing');
});
