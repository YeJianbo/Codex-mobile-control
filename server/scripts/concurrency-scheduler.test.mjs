import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  buildConcurrencyStatus,
  concurrencyForModel,
  concurrencyPolicyFromEnv,
  evaluateConcurrency,
  findPromotable,
  normalizeConcurrencyPolicy,
} from '../src/services/concurrencyScheduler.ts';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.ts';

const tick = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
const ref = (parentId, model, taskId = randomUUID()) => ({taskId, parentId, model});

// --- pure scheduler -------------------------------------------------------

test('policy defaults are 10 / 5 / 5 with a 64-deep queue, env overrides, invalid values throw', () => {
  const d = normalizeConcurrencyPolicy({}, {});
  assert.equal(d.globalMax, 10); assert.equal(d.perParentMax, 5); assert.equal(d.defaultPerHarness, 5); assert.equal(d.maxQueue, 64);
  const fromEnv = concurrencyPolicyFromEnv({
    CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX: '3',
    CODEX_MOBILE_CONTROL_CONCURRENCY_PER_HARNESS: '{"pi":1}',
    CODEX_MOBILE_CONTROL_CONCURRENCY_POLICY: JSON.stringify({perParentMax: 2}),
  });
  assert.equal(fromEnv.globalMax, 3); assert.equal(fromEnv.perHarness.pi, 1); assert.equal(fromEnv.perParentMax, 2);
  const explicit = normalizeConcurrencyPolicy({globalMax: 9}, {CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX: '3'});
  assert.equal(explicit.globalMax, 9, 'explicit input wins over env');
  assert.throws(() => normalizeConcurrencyPolicy({globalMax: 0}, {}), /并发配置无效/);
  assert.throws(() => normalizeConcurrencyPolicy({perHarness: {pi: 1.5}}, {}), /并发配置无效/);
  assert.throws(() => normalizeConcurrencyPolicy({sharedGroups: [{name: 'g', max: 0}]}, {}), /并发配置无效/);
  assert.throws(() => concurrencyPolicyFromEnv({CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX: 'abc'}), /并发环境变量无效/);
});

test('evaluateConcurrency blocks on each dimension independently, incl. bare per-model keys', () => {
  const policy = normalizeConcurrencyPolicy({globalMax: 3, perParentMax: 1, perHarness: {pi: 1}, perModel: {'pi::hot': 1, hot: 1}}, {});
  const active = [ref('p1', 'pi::hot'), ref('p2', 'zcode::x')];
  assert.equal(evaluateConcurrency(policy, active, {parentId: 'p9', model: 'codex::y'}).admitted, true);
  const g = evaluateConcurrency({...policy, globalMax: 2}, active, {parentId: 'p9', model: 'codex::y'});
  assert.equal(g.admitted, false); assert.equal(g.blocks[0].dimension, 'global');
  const p = evaluateConcurrency(policy, active, {parentId: 'p1', model: 'codex::y'});
  assert.ok(p.blocks.some(b => b.dimension === 'perParent'));
  const h = evaluateConcurrency(policy, active, {parentId: 'p9', model: 'pi::other'});
  assert.ok(h.blocks.some(b => b.dimension === 'perHarness' && b.key === 'pi'));
  const mFull = evaluateConcurrency(policy, active, {parentId: 'p9', model: 'pi::hot'});
  assert.ok(mFull.blocks.some(b => b.dimension === 'perModel'));
  // bare key 'hot' matches the same bare model under another harness
  const mBare = evaluateConcurrency(policy, [ref('p1', 'zcode::hot')], {parentId: 'p9', model: 'opencode::hot'});
  assert.ok(mBare.blocks.some(b => b.dimension === 'perModel' && b.key === 'hot'));
  // full key does NOT match another harness's same bare model
  const mFullOnly = evaluateConcurrency(normalizeConcurrencyPolicy({perModel: {'pi::hot': 1}}, {}), [ref('p1', 'zcode::hot')], {parentId: 'p9', model: 'opencode::hot'});
  assert.equal(mFullOnly.admitted, true);
});

test('shared groups span harnesses; findPromotable skips a blocked head', () => {
  const policy = normalizeConcurrencyPolicy({
    globalMax: 10, perParentMax: 10,
    sharedGroups: [{name: 'upstream-x', max: 1, models: ['shared-x']}, {name: 'pi-fam', max: 1, harnesses: ['pi']}],
  }, {});
  const active = [ref('p1', 'pi::shared-x')];
  const blocked = evaluateConcurrency(policy, active, {parentId: 'p2', model: 'zcode::shared-x'});
  assert.equal(blocked.admitted, false);
  assert.deepEqual(blocked.sharedGroups, ['upstream-x']);
  assert.ok(blocked.blocks.some(b => b.dimension === 'sharedGroup' && b.group === 'upstream-x'));
  assert.equal(evaluateConcurrency(policy, active, {parentId: 'p2', model: 'codex::other'}).admitted, true);
  // FIFO scan skips the blocked pi task and promotes the codex task behind it
  const pol2 = normalizeConcurrencyPolicy({globalMax: 10, perParentMax: 10, perHarness: {pi: 1}}, {});
  const queued = [{...ref('p3', 'pi::blocked'), roundId: 'q1'}, {...ref('p4', 'codex::free'), roundId: 'q2'}];
  assert.deepEqual(findPromotable(pol2, [ref('p1', 'pi::busy')], queued).map(q => q.roundId), ['q2']);
  const status = buildConcurrencyStatus(policy, active, [{...ref('p2', 'zcode::shared-x'), roundId: 'q9', queueReason: 'x'}]);
  assert.equal(status.active.bySharedGroup['upstream-x'], 1);
  assert.equal(status.queued.bySharedGroup['upstream-x'], 1);
  assert.equal(status.queue[0].queuePosition, 1);
  const info = concurrencyForModel(status, 'zcode::shared-x');
  assert.equal(info.sharedGroups[0].name, 'upstream-x');
  assert.equal(info.sharedGroups[0].active, 1);
  assert.equal(info.perHarnessMax, 5);
});

// --- service integration --------------------------------------------------

function makeHarness({policy, submitImpl, parentActive} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'cmc-conc-'));
  const file = path.join(root, 'tasks.sqlite'), project = path.join(root, 'project');
  const receipts = new Map(), histories = new Map(), running = new Set(), sent = [], notified = [];
  let seq = 0;
  const accept = (command) => {
    seq++;
    const child = command.threadId || `child-${seq}`;
    receipts.set(command.requestId, {state: 'accepted', threadId: child, updatedAt: new Date().toISOString()});
    if (!histories.has(child)) histories.set(child, [{type: 'turn.started', threadId: child, turnId: `turn-${seq}`, requestId: command.requestId, createdAt: new Date(Date.now() + 1).toISOString()}]);
    running.add(child);
    return child;
  };
  // A durable promotion returns before the asynchronous Rust guard and
  // native session binding finish. Wait for the actual binding event.
  const bound = new Set();
  const bindings = new Map();
  const waitBound = model => bound.has(model) ? Promise.resolve() : new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error('missing binding for '+model)),3000);
    bindings.set(model,()=>{clearTimeout(timer);resolve();});
  });
  const port = {
    submit: async command => {
      sent.push({...command});
      if (submitImpl) return submitImpl(command, accept, {histories, receipts, running});
      return accept(command);
    },
    receipt: async id => receipts.get(id),
    requestThread: id => [...histories].find(([, events]) => events.some(e => e.requestId === id))?.[0],
    events: async id => histories.get(id) || [],
    running: id => running.has(id),
    allowsUnattributedStart: () => false,
    interrupt: async () => {},
    relate: (_parent,_child,model) => { bound.add(model); bindings.get(model)?.(); bindings.delete(model); },
    notifyParent: async c => { notified.push(c); },
    parentActive: () => parentActive?.() ?? false,
  };
  const finish = (childId, text = 'done') => {
    const events = histories.get(childId); assert.ok(events, childId);
    const start = events.find(e => e.type === 'turn.started');
    events.push(
      {type: 'message.delta', threadId: childId, turnId: start.turnId, itemId: 'answer', text, createdAt: new Date(Date.now() + 2).toISOString()},
      {type: 'turn.completed', threadId: childId, turnId: start.turnId, status: 'completed', createdAt: new Date(Date.now() + 3).toISOString()});
    running.delete(childId);
  };
  return {
    root, file, project, receipts, histories, running, sent, notified, port, finish, waitBound,
    make: () => new CrossHarnessTasks(file, port, policy),
    cleanup: () => rm(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}),
  };
}

test('service: an old terminal receipt cannot resume a busy child or admit its batch siblings', async () => {
  const h = makeHarness();
  const tasks = h.make();
  try {
    const scope = {parentId: 'p', projectPath: h.project};
    const t = await tasks.create({...scope, id: randomUUID(), model: 'pi::a', text: 'a'});
    h.finish(t.childId);
    assert.equal((await tasks.inspect(t.id)).state, 'completed');
    const batch = {...scope, id: randomUUID(), tasks: [
      {model: 'pi::b', text: 'new member'}, {taskId: t.id, text: 'continue'},
    ]};
    h.running.add(t.childId);
    await assert.rejects(tasks.batchStart(batch), /子任务仍在运行/);
    await assert.rejects(tasks.followup(t.id, {id: randomUUID(), text: 'again'}), /子任务仍在运行/);
    assert.equal(h.sent.length, 1);
    h.running.delete(t.childId);
    const accepted = await tasks.batchStart(batch);
    assert.equal(accepted.members.length, 2);
    assert.equal(h.sent.filter(c => c.threadId === t.childId).length, 1);
  } finally { await tasks.close(); await h.cleanup(); }
});

test('service: over-limit create queues, terminal release promotes, restart recovers, cancelled queued never starts', async () => {
  const h = makeHarness({policy: {globalMax: 1, maxQueue: 8}});
  let tasks = h.make();
  try {
    const a = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'pi::a', text: 'a'});
    assert.equal(a.state, 'running');
    const b = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'zcode::b', text: 'b'});
    assert.equal(b.state, 'queued'); assert.match(b.queueReason, /globalMax=1/); assert.equal(b.queuePosition, 1); assert.equal(b.childId, null);
    const c = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'zcode::c', text: 'c'});
    assert.equal(c.state, 'queued'); assert.equal(c.queuePosition, 2);
    assert.equal(h.sent.length, 1, 'queued tasks are not submitted');
    const cancelled = await tasks.stop(c.id);
    assert.equal(cancelled.state, 'cancelled');
    // restart: b survives in the durable queue while a still holds the slot
    await tasks.close();
    tasks = h.make(); tasks.start();
    await tick();
    assert.equal((await tasks.inspect(b.id)).state, 'queued');
    assert.equal(h.sent.length, 1);
    h.finish(a.childId, 'a done');
    assert.equal((await tasks.inspect(a.id)).state, 'completed');
    await h.waitBound(b.model);
    const bNow = await tasks.inspect(b.id);
    assert.equal(bNow.state, 'running', 'terminal release promotes the queued round after restart');
    assert.ok(bNow.childId);
    assert.equal(h.sent.length, 2, 'only the promoted round was submitted');
    assert.equal((await tasks.inspect(c.id)).state, 'cancelled', 'cancelled queued round never starts');
    const status = tasks.getConcurrencyStatus();
    assert.equal(status.activeCount, 1); assert.equal(status.queuedCount, 0);
  } finally { try { await tasks.close(); } catch {} await await await await await await await await await await await await h.cleanup(); }
});

test('service: shared upstream group queues across harnesses; overflow rejects; raising limits promotes', async () => {
  const h = makeHarness({policy: {globalMax: 10, perParentMax: 10, maxQueue: 1, sharedGroups: [{name: 'upstream-x', max: 1, models: ['shared-x']}]}});
  const tasks = h.make();
  try {
    const a = await tasks.create({id: randomUUID(), parentId: 'p1', projectPath: h.project, model: 'pi::shared-x', text: 'a'});
    assert.equal(a.state, 'running');
    const b = await tasks.create({id: randomUUID(), parentId: 'p2', projectPath: h.project, model: 'zcode::shared-x', text: 'b'});
    assert.equal(b.state, 'queued'); assert.match(b.queueReason, /共享配额组 upstream-x/);
    await assert.rejects(tasks.create({id: randomUUID(), parentId: 'p3', projectPath: h.project, model: 'pi::shared-x', text: 'overflow'}), /排队已满/);
    assert.equal(tasks.getConcurrencyStatus().queued.bySharedGroup['upstream-x'], 1);
    await assert.rejects(tasks.updateConcurrencyPolicy({globalMax: 0}), /并发配置无效/);
    assert.equal(tasks.getConcurrencyPolicy().sharedGroups.length, 1, 'failed update leaves policy unchanged');
    // raising the shared group's max promotes b without finishing a
    await tasks.updateConcurrencyPolicy({sharedGroups: [{name: 'upstream-x', max: 2, models: ['shared-x']}]});
    await tasks.promoteQueuedTasks(); await h.waitBound(b.model);
    assert.equal((await tasks.inspect(b.id)).state, 'running', 'policy raise promotes the queued round');
  } finally { await tasks.close(); h.cleanup(); }
});

test('service: manual policy persists in SQLite across restart, constructor input and env keep precedence', async () => {
  const h = makeHarness({});
  let tasks = h.make();
  try {
    const defaults = tasks.getConcurrencyPolicy();
    assert.deepEqual([defaults.globalMax, defaults.perParentMax, defaults.defaultPerHarness], [10, 5, 5], 'defaults are global 10 / per-parent 5 / per-harness 5');
    await tasks.updateConcurrencyPolicy({globalMax: 3, perParentMax: 2, defaultPerHarness: 2});
    await tasks.close();
    tasks = h.make();
    const restored = tasks.getConcurrencyPolicy();
    assert.deepEqual([restored.globalMax, restored.perParentMax, restored.defaultPerHarness], [3, 2, 2], 'a manual policy update survives restart from SQLite');
    assert.deepEqual([tasks.getConcurrencyStatus().policy.globalMax, tasks.getConcurrencyStatus().activeCount, tasks.getConcurrencyStatus().queuedCount], [3, 0, 0], 'the status surface reports the restored policy');
    await tasks.close();
    // Explicit constructor input still wins per-field over persisted manual values.
    const explicit = new CrossHarnessTasks(h.file, h.port, {globalMax: 7});
    try {
      assert.equal(explicit.getConcurrencyPolicy().globalMax, 7, 'constructor input wins over persisted manual config');
      assert.equal(explicit.getConcurrencyPolicy().perParentMax, 2, 'persisted config fills fields the constructor did not set');
    } finally { await explicit.close(); }
    // A corrupt persisted row falls back instead of bricking the next open.
    const db = new DatabaseSync(h.file);
    db.prepare('UPDATE concurrency_policy SET payload=? WHERE id=1').run('not-json');
    db.close();
    tasks = h.make();
    assert.equal(tasks.getConcurrencyPolicy().globalMax, 10, 'corrupt persisted policy falls back to defaults');
    await tasks.close();
    // Environment still wins over defaults on a fresh database.
    const previous = process.env.CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX;
    process.env.CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX = '4';
    const freshRoot = mkdtempSync(path.join(tmpdir(), 'cmc-conc-env-'));
    const envTasks = new CrossHarnessTasks(path.join(freshRoot, 'tasks.sqlite'), h.port);
    try {
      assert.equal(envTasks.getConcurrencyPolicy().globalMax, 4, 'env wins over defaults');
    } finally {
      await envTasks.close(); rmSync(freshRoot, {recursive: true, force: true});
      if (previous === undefined) delete process.env.CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX; else process.env.CODEX_MOBILE_CONTROL_CONCURRENCY_GLOBAL_MAX = previous;
    }
  } finally { try { await tasks.close(); } catch {} h.cleanup(); }
});

test('P0-3: wait consumption before callback coalesces the wake; callback-first then wait/ack stay idempotent', async () => {
  // consume-first (parent active): internal inspect stays pending, consume claims, no callback ever
  {
    let active = true;
    const h = makeHarness({parentActive: () => active});
    const tasks = h.make();
    try {
      const t = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::t', text: 't'});
      h.finish(t.childId, 'result-1');
      const internal = await tasks.inspect(t.id);
      assert.equal(internal.state, 'completed');
      assert.equal(internal.parentNotification.state, 'pending');
      assert.equal(h.notified.length, 0);
      const consumed = await tasks.inspect(t.id, {consumeByParentId: 'p'});
      assert.equal(consumed.parentNotification.state, 'consumed');
      const db = new DatabaseSync(h.file);
      const row = db.prepare('SELECT notificationId,resultVersion FROM rounds WHERE taskId=?').get(t.id); db.close();
      assert.equal((await tasks.ackReceipt({receiptId: row.notificationId, version: row.resultVersion, parentId: 'p'})).alreadyAcked, true);
      assert.equal((await tasks.ackReceipt({receiptId: row.notificationId, version: row.resultVersion, parentId: 'p'})).alreadyAcked, true, 'repeated ack is a no-op');
      await tasks.checkCompletions(); await tick();
      assert.equal(h.notified.length, 0, 'consumed result never triggers the lagging callback');
      const metrics = tasks.orchestrationMetrics({taskId: t.id});
      assert.equal(metrics.terminalTaskCount, 1);
      assert.equal(metrics.coalescedWakeCount, 1, 'the suppressed wake is counted once');
      assert.equal(metrics.parentWakeCount, 0);
    } finally { await tasks.close(); h.cleanup(); }
  }
  // callback-first (parent idle): delivered once, later wait+ack add nothing
  {
    const h = makeHarness({parentActive: () => false});
    const tasks = h.make();
    try {
      const t = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::t', text: 't'});
      h.finish(t.childId, 'result-2');
      const delivered = await tasks.inspect(t.id);
      assert.equal(delivered.parentNotification.state, 'queued');
      assert.equal(h.notified.length, 1, 'idle parent woken once');
      const consumed = await tasks.inspect(t.id, {consumeByParentId: 'p'});
      assert.equal(consumed.parentNotification.state, 'consumed');
      const db = new DatabaseSync(h.file);
      const row = db.prepare('SELECT notificationId,resultVersion FROM rounds WHERE taskId=?').get(t.id); db.close();
      assert.equal((await tasks.ackReceipt({receiptId: row.notificationId, version: row.resultVersion, parentId: 'p'})).alreadyAcked, true);
      await tasks.checkCompletions(); await tick();
      assert.equal(h.notified.length, 1, 'no second callback after wait/ack consumption');
      const metrics = tasks.orchestrationMetrics({taskId: t.id});
      assert.equal(metrics.parentWakeCount, 1);
      assert.equal(metrics.terminalTaskCount, 1, 'repeated terminal polls do not recount');
      assert.ok(metrics.usage.durationMs >= 0);
    } finally { await tasks.close(); h.cleanup(); }
  }
});

test('P0-3 batch: wait claiming every member settles receipt as consumed with zero batch wakes', async () => {
  const h = makeHarness({parentActive: () => true});
  const tasks = h.make();
  try {
    const batch = await tasks.batchStart({id: 'batch-p03', parentId: 'p', projectPath: h.project, wakeOn: 'all', tasks: [
      {model: 'opencode::a', text: 'a'}, {model: 'opencode::b', text: 'b'},
    ]});
    for (const member of batch.members) h.finish((await tasks.inspect(member.taskId)).childId);
    for (const member of batch.members) await tasks.inspect(member.taskId);
    for (const member of batch.members) await tasks.inspect(member.taskId, {consumeByParentId: 'p'});
    await tasks.checkCompletions(); await tick();
    assert.equal(h.notified.length, 0, 'batch claimed by wait never wakes the parent');
    const snapshot = await tasks.batchSnapshot(batch.batchId, 'p');
    assert.ok(snapshot.receipt, 'one logical batch receipt exists');
    assert.equal(await tasks.shouldDeliverNotification(snapshot.receipt.receiptId), false);
    const ack = await tasks.ackReceipt({receiptId: snapshot.receipt.receiptId, version: snapshot.receipt.version, parentId: 'p'});
    assert.equal(ack.alreadyAcked, false); assert.equal(ack.consumed, 0, 'members were already consumed by the wait');
    assert.equal((await tasks.ackReceipt({receiptId: snapshot.receipt.receiptId, version: snapshot.receipt.version, parentId: 'p'})).alreadyAcked, true);
    await tasks.checkCompletions();
    assert.equal(h.notified.length, 0);
    const metrics = tasks.orchestrationMetrics({batchId: batch.batchId});
    assert.equal(metrics.terminalTaskCount, 2);
    assert.ok(metrics.coalescedWakeCount >= 1, 'batch wake coalescing is recorded');
    assert.equal(snapshot.orchestrationMetrics.terminalTaskCount, 2);
    assert.ok(snapshot.concurrency, 'batch snapshot carries the concurrency pool');
  } finally { await tasks.close(); h.cleanup(); }
});

test('P1-1: before-submit retry_same, authorized fallback only, no-auth never switches', async () => {
  // retry_same twice then success on the same model; metrics count both retries
  {
    let calls = 0;
    const h = makeHarness({submitImpl: async (command, accept) => {
      calls++;
      if (calls <= 2) throw Error('Client not started');
      return accept(command);
    }});
    const tasks = h.make();
    try {
      const t = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::a', text: 'retry', maxRetries: 2});
      assert.equal(t.state, 'running');
      assert.deepEqual(h.sent.map(s => s.model), ['opencode::a', 'opencode::a', 'opencode::a']);
      const metrics = tasks.orchestrationMetrics({taskId: t.id});
      assert.equal(metrics.autoRetryCount, 2); assert.equal(metrics.fallbackSwitchCount, 0);
    } finally { await tasks.close(); h.cleanup(); }
  }
  // exhausted + authorized fallback -> switch in order, task model updated
  {
    const h = makeHarness({submitImpl: async (command, accept) => {
      if (command.model === 'opencode::a') throw Error('Client not started');
      return accept(command);
    }});
    const tasks = h.make();
    try {
      const t = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::a', text: 'switch', maxRetries: 1, fallbackModels: ['opencode::a', 'opencode::b']});
      assert.equal(t.state, 'running');
      assert.deepEqual(h.sent.map(s => s.model), ['opencode::a', 'opencode::a', 'opencode::b']);
      assert.equal((await tasks.inspect(t.id)).model, 'opencode::b');
      const metrics = tasks.orchestrationMetrics({taskId: t.id});
      assert.equal(metrics.fallbackSwitchCount, 1);
      assert.equal(metrics.autoRetryCount, 2);
    } finally { await tasks.close(); h.cleanup(); }
  }
  // no authorization -> never switch, fail on the original model
  {
    const h = makeHarness({submitImpl: async () => { throw Error('Client not started'); }});
    const tasks = h.make();
    try {
      await assert.rejects(tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::a', text: 'no switch', maxRetries: 1}), /Client not started/);
      assert.deepEqual(h.sent.map(s => s.model), ['opencode::a', 'opencode::a']);
      const listed = await tasks.list('p');
      assert.equal(listed[0].state, 'failed'); assert.equal(listed[0].model, 'opencode::a');
    } finally { await tasks.close(); h.cleanup(); }
  }
});

test('P1-1: 429 backs off and retries same task; after_effect never re-dispatches despite authorized fallback', async () => {
  {
    let calls = 0;
    const h = makeHarness({submitImpl: async (command, accept) => {
      if (++calls === 1) throw Error('429 Too Many Requests, retry after 5ms');
      return accept(command);
    }});
    const tasks = h.make();
    try {
      const t = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::a', text: 'limited', maxRetries: 2});
      assert.equal(t.state, 'running'); assert.equal(h.sent.length, 2);
    } finally { await tasks.close(); h.cleanup(); }
  }
  {
    const h = makeHarness({submitImpl: async (command, accept, {histories, running}) => {
      const child = accept(command);
      histories.get(child).push({type: 'file.changed', threadId: child, turnId: histories.get(child)[0].turnId, files: ['src/x.ts'], createdAt: new Date().toISOString()});
      running.add(child);
      throw Error('connection reset after write');
    }});
    const tasks = h.make();
    try {
      const t = await tasks.create({id: randomUUID(), parentId: 'p', projectPath: h.project, model: 'opencode::a', text: 'side effects', maxRetries: 2, fallbackModels: ['opencode::b']});
      assert.equal(h.sent.length, 1, 'after_effect must not re-dispatch to a new session or model');
      assert.equal(t.state, 'running', 'the original task continues');
      assert.equal(tasks.orchestrationMetrics({taskId: t.id}).fallbackSwitchCount, 0);
    } finally { await tasks.close(); h.cleanup(); }
  }
});

test('batchStart persists queued members and promotes them inside the same batch barrier', async () => {
  const h = makeHarness({policy: {globalMax: 1}});
  const tasks = h.make();
  try {
    const batch = await tasks.batchStart({id: 'batch-queue', parentId: 'p', projectPath: h.project, wakeOn: 'all', tasks: [
      {model: 'opencode::a', text: 'first'}, {model: 'opencode::b', text: 'second'},
    ]});
    assert.equal(batch.members[0].state, 'running');
    assert.equal(batch.members[1].state, 'queued');
    assert.equal(batch.members[1].queuePosition, 1);
    assert.match(batch.members[1].queueReason, /globalMax=1/);
    assert.equal(h.sent.length, 1);
    h.finish((await tasks.inspect(batch.members[0].taskId)).childId, 'first done');
    await tasks.inspect(batch.members[0].taskId); await h.waitBound('opencode::b');
    const secondChild = (await tasks.inspect(batch.members[1].taskId)).childId;
    assert.ok(secondChild, 'queued batch member promoted after the first finished');
    h.finish(secondChild, 'second done');
    await tasks.inspect(batch.members[1].taskId);
    const snapshot = await tasks.batchSnapshot(batch.batchId, 'p');
    assert.equal(snapshot.receipt.state, 'completed');
    assert.deepEqual(snapshot.receipt.members.map(m => m.state), ['completed', 'completed']);
    assert.equal(h.notified.length, 1, 'one logical batch wake for the whole batch');
    const metrics = tasks.orchestrationMetrics({batchId: batch.batchId});
    assert.equal(metrics.terminalTaskCount, 2);
    assert.equal(metrics.parentWakeCount, 1);
  } finally { await tasks.close(); h.cleanup(); }
});
