import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cmc-sqlite-retry-'));
process.env.CODEX_MOBILE_CONTROL_HOME = path.join(home, 'gateway');
process.env.CODEX_HOME = path.join(home, 'codex');
const dbPath = path.join(home, 'gateway', 'state.sqlite');

test('runSqliteWrite retries busy errors while timers keep firing, and only logs slow or retried writes', async () => {
  const {runSqliteWrite, isSqliteBusyError} = await import('../dist/services/sqliteWriteRetry.js');
  const logs = [];
  const order = [];
  let attempts = 0;
  setTimeout(() => order.push('timer'), 30);
  const value = await runSqliteWrite('test.site', () => {
    attempts += 1;
    if (attempts < 4) {
      const error = new Error('database is locked');
      error.code = 'ERR_SQLITE_ERROR';
      throw error;
    }
    return 42;
  }, {log: record => logs.push(record), baseDelayMs: 10, maxDelayMs: 20, budgetMs: 2000})
    .then(result => { order.push('write'); return result; });
  assert.equal(value, 42);
  assert(attempts >= 4, `expected retries, got ${attempts} attempts`);
  assert(order.indexOf('timer') >= 0 && order.indexOf('timer') < order.indexOf('write'), 'timer must fire before the retried write lands');
  assert(logs.some(record => record.site === 'test.site' && record.retries > 0), 'retried write must be logged');

  const before = logs.length;
  let fatalCalls = 0;
  await assert.rejects(runSqliteWrite('test.fatal', () => { fatalCalls += 1; throw new Error('boom'); }, {log: record => logs.push(record)}), /boom/);
  assert.equal(fatalCalls, 1, 'non-busy errors are not retried');
  assert.equal(logs.length, before, 'fast failed writes stay quiet');

  assert(isSqliteBusyError(Object.assign(new Error('database is locked'), {code: 'ERR_SQLITE_ERROR'})));
  assert(isSqliteBusyError(Object.assign(new Error('busy'), {errcode: 5})));
  assert(!isSqliteBusyError(new Error('some other failure')));
});

test('StateStore async read-state write survives a cross-connection write lock without freezing timers', async () => {
  const {StateStore} = await import('../dist/services/stateStore.js');
  const store = new StateStore();
  await store.load();
  const locker = new DatabaseSync(dbPath);
  try {
    assert.equal((await store.markThreadReadAsync('t', 1000, 1000)).readThrough, 1000);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('INSERT INTO thread_read_receipts(thread_id,completed_at_ms) VALUES (?,?)').run('lock-holder', 1);

    // The async setter must return promptly instead of parking the thread
    // behind the lock, and the pending write must not change state early.
    const order = [];
    setTimeout(() => order.push('timer'), 30);
    const asyncStarted = performance.now();
    const write = store.markThreadReadAsync('t', 2000, 2000).then(value => { order.push('write'); return value; });
    assert(performance.now() - asyncStarted < 1500, 'async write call must not block synchronously under contention');
    setTimeout(() => locker.exec('COMMIT'), 400);
    assert.equal((await store.threadReadStates(['t'])).readThrough.get('t'), 1000, 'contended async write must not change state before the lock releases');
    const result = await write;
    assert.equal(result.readThrough, 2000);
    assert.equal(result.applied, true);
    assert(order.indexOf('timer') >= 0 && order.indexOf('timer') < order.indexOf('write'), 'event loop stayed alive during the contended async write');
    assert.equal((await store.threadReadStates(['t'])).readThrough.get('t'), 2000);
    const stale = await store.markThreadReadAsync('t', 1500, 1500);
    assert.equal(stale.readThrough, 2000, 'read watermark must stay monotonic');
    assert.equal(stale.applied, false);
    assert.equal((await store.threadReadStates(['t'])).readThrough.get('t'), 2000);
  } finally {
    try { locker.exec('ROLLBACK'); } catch { /* already committed */ }
    locker.close();
    store.close();
    await fs.rm(home, {recursive: true, force: true});
  }
});
