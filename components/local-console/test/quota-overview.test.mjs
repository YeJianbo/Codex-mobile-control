import test from 'node:test';
import assert from 'node:assert/strict';
import {QuotaOverview} from '../src/quota-overview.mjs';

const SAMPLE_AT = '2026-12-12T00:00:00.000Z';
const RESETS_AT = '2026-12-12T05:00:00.000Z';
const NOW = Date.parse('2026-12-12T01:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}
const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

function makeOverview({readTimeoutMs = 800} = {}) {
  let now = NOW;
  const control = {failList: false, listGate: null, refreshGate: null, refreshFails: false};
  const state = {
    items: [{id: 'acc-1', email: 'a@example.com', active: true}],
    current: {configured: true, quotaAccountId: 'acc-1', email: 'a@example.com', error: null},
    targets: [{id: 'cli', name: 'AGY CLI'}],
    desktop: {configured: false},
  };
  const agy = {
    list: async () => {
      if (control.listGate) await control.listGate.promise;
      if (control.failList) throw new Error('boom');
      return state;
    },
    history: () => ({points: [{accountId: 'acc-1', at: SAMPLE_AT, windows: [{poolId: 'pool-1', window: '5h', name: 'Gemini · 5h', remainingPercent: 80, resetsAt: RESETS_AT}]}]}),
  };
  const overview = new QuotaOverview({
    store: {accounts: () => ({items: [], hasLogin: false, liveUsage: null})},
    usage: {refresh: async () => {}, creditSnapshots: () => new Map(), lastError: null},
    agy,
    claude: {list: async () => ({items: [], current: {}}), history: () => [], refresh: async () => {}},
    refreshAgy: async () => {
      if (control.refreshGate) await control.refreshGate.promise;
      if (control.refreshFails) throw new Error('quota boom');
      return null;
    },
    historyFile: null,
    now: () => now,
    readTimeoutMs,
  });
  return {overview, control, advance: (ms) => { now += ms; }};
}

async function waitJobSettled(overview, source = 'agy') {
  for (let i = 0; i < 100 && overview.jobs.get(source)?.pending; i++) await tick();
  assert.equal(overview.jobs.get(source)?.pending, false, 'refresh job settled');
}

test('AGY refreshing with a cached sample reports refreshing, not unavailable', async () => {
  const {overview, control} = makeOverview();
  const first = await overview.read('agy');
  assert.equal(first.sources[0].refreshing, false);
  assert.equal(first.sources[0].error, null);
  assert.equal(first.sources[0].accounts[0].windows[0].remainingPercent, 80);

  control.refreshGate = deferred();
  overview.refresh('agy');
  const during = await overview.read('agy');
  const source = during.sources[0];
  assert.equal(source.refreshing, true);
  assert.equal(source.error, null, 'in-flight refresh must not surface the previous error');
  assert.equal(source.accounts[0].windows[0].remainingPercent, 80, 'last good sample rides along');
  assert.equal(source.accounts[0].stale, false, 'no blanket stale marker while refreshing');
  assert.equal(source.accounts[0].updatedAt, SAMPLE_AT, 'sample time stays attached to the account');
  assert.equal(source.checkedAt, NOW_ISO, 'checkedAt keeps the last completed check time');

  control.refreshGate.resolve(null);
  control.refreshGate = null;
  await waitJobSettled(overview);
  const settled = await overview.read('agy');
  assert.equal(settled.sources[0].refreshing, false);
  assert.equal(settled.sources[0].error, null);
});

test('AGY read timeout while the first snapshot is still pending is refreshing, not failure', async () => {
  const {overview, control} = makeOverview({readTimeoutMs: 30});
  control.listGate = deferred();
  const result = await overview.read('agy');
  const source = result.sources[0];
  assert.equal(source.refreshing, true, 'timeout against a pending snapshot is still in flight');
  assert.equal(source.error, null);
  assert.deepEqual(source.accounts, []);

  control.listGate.resolve(null);
  control.listGate = null;
  await tick(30);
});

test('AGY settled read failure without any snapshot is a hard failure', async () => {
  const {overview, control} = makeOverview();
  control.failList = true;
  const result = await overview.read('agy');
  const source = result.sources[0];
  assert.equal(source.refreshing, false);
  assert.equal(source.error, '账号信息暂不可读取');
  assert.deepEqual(source.accounts, []);
});

test('AGY settled read failure with a cached sample serves stale rows with the failure reason', async () => {
  const {overview, control, advance} = makeOverview();
  await overview.read('agy');
  control.failList = true;
  advance(16000);
  // Past the snapshot TTL the old value is served instantly while the
  // re-read settles in the background; the settled failure surfaces on the
  // next read once nothing is in flight.
  await overview.read('agy');
  await tick(30);
  const result = await overview.read('agy');
  const source = result.sources[0];
  assert.equal(source.refreshing, false);
  assert.equal(source.error, '账号信息暂不可读取', 'settled failure is surfaced once nothing is in flight');
  assert.equal(source.accounts[0].windows[0].remainingPercent, 80, 'cached sample still served');
  assert.equal(source.accounts[0].stale, true);
  assert.equal(source.accounts[0].reason, '账号信息暂不可读取');
});

test('AGY refresh failure settles into the job error and keeps checkedAt across the next refresh', async () => {
  const {overview, control, advance} = makeOverview();
  await overview.read('agy');
  control.refreshFails = true;
  overview.refresh('agy');
  await waitJobSettled(overview);
  control.refreshFails = false;

  const failed = await overview.read('agy');
  assert.equal(failed.sources[0].refreshing, false);
  assert.equal(failed.sources[0].error, 'quota boom');
  assert.equal(failed.sources[0].checkedAt, NOW_ISO);
  assert.equal(failed.sources[0].accounts[0].windows.length, 1, 're-read sample still served after a failed refresh');
  assert.equal(failed.sources[0].accounts[0].stale, true);

  advance(60000);
  control.refreshGate = deferred();
  overview.refresh('agy');
  const during = await overview.read('agy');
  assert.equal(during.sources[0].refreshing, true);
  assert.equal(during.sources[0].error, null, 'previous job error suppressed while the new refresh runs');
  assert.equal(during.sources[0].checkedAt, NOW_ISO, 'checkedAt preserved from the last completed check');

  control.refreshGate.resolve(null);
  control.refreshGate = null;
  await waitJobSettled(overview);
});

test('late AGY snapshot and refresh responses cannot overwrite a newer account cache', async () => {
  const oldSnapshot = deferred(), newSnapshot = deferred(), oldRefresh = deferred(), newRefresh = deferred();
  let current = 'acc-a', refreshes = 0, reads = 0;
  const agy = {
    list: async () => {
      const id = current;
      const gate = ++reads === 1 ? oldSnapshot : newSnapshot;
      await gate.promise;
      return {
        items: [{id, email: `${id}@example.test`, active: true}],
        current: {configured: true, quotaAccountId: id, email: `${id}@example.test`, error: null},
        targets: [{id: 'cli', name: 'AGY CLI'}],
        desktop: {configured: false},
      };
    },
    history: () => ({points: []}),
  };
  const overview = new QuotaOverview({
    store: {accounts: () => ({items: [], hasLogin: false, liveUsage: null})},
    usage: {refresh: async () => {}},
    agy,
    claude: {list: async () => ({items: [], current: {}}), history: () => [], refresh: async () => {}},
    refreshAgy: () => (++refreshes === 1 ? oldRefresh : newRefresh).promise,
    historyFile: null,
    now: () => NOW,
    readTimeoutMs: 0,
  });
  const lateSnapshot = overview.snapshot('agy');
  await tick(1);
  overview.invalidate('agy');
  current = 'acc-b';
  const freshSnapshot = overview.snapshot('agy');
  await tick(1);
  newSnapshot.resolve();
  assert.equal((await freshSnapshot)[0].id, 'acc-b');
  oldSnapshot.resolve();
  assert.equal((await lateSnapshot)[0].id, 'acc-a');
  assert.equal((await overview.snapshot('agy'))[0].id, 'acc-b', 'late old snapshot must not replace cached new account');

  overview.refresh('agy');
  await tick(1);
  overview.invalidate('agy');
  current = 'acc-c';
  overview.refresh('agy');
  await tick(1);
  newRefresh.resolve(null);
  await tick(10);
  oldRefresh.resolve(null);
  await tick(30);
  const settled = (await overview.read('agy')).sources[0];
  assert.equal(settled.refreshing, false);
  assert.equal(settled.error, null);
  const rows = await overview.snapshot('agy');
  assert.equal(rows[0].id, 'acc-c', 'late old refresh must not replace cached new account');
});
