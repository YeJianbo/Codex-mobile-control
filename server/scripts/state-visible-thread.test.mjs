import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// visibleThread must mirror the threads snapshot visibility (hidden excluded,
// transient included, updatedAt order with persistent winning ties) while
// staying a pure in-memory point lookup over threadsById/transientThreads.
test('visibleThread mirrors snapshot visibility over the persistent and transient indexes', async () => {
  const root = path.resolve(os.tmpdir()), home = await fs.mkdtemp(path.join(root, 'state-visible-')), previous = process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME = home;
  const { StateStore } = await import('../dist/services/stateStore.js');
  let store = new StateStore();
  try {
    await store.load();
    const persist = await store.upsertThread({ id: 'vis-persist', title: 'Persist', projectPath: '/work/persist', status: 'running' });
    assert.equal(store.visibleThread('vis-persist'), persist);
    assert.equal(store.visibleThread('vis-persist'), store.cachedThread('vis-persist'));
    assert.equal(store.visibleThread('vis-persist')?.projectPath, '/work/persist');
    assert.equal(store.visibleThread('vis-persist')?.status, 'running');
    assert.equal(store.visibleThread('vis-missing'), undefined);
    assert.equal(store.visibleThread(undefined), undefined);
    assert.equal(store.visibleThread(''), undefined);

    // Hidden ids are excluded even though the persistent index still holds them.
    store.hideThread('vis-persist');
    assert.equal(store.visibleThread('vis-persist'), undefined);
    assert.equal(store.cachedThread('vis-persist'), persist);
    await store.restoreThread('vis-persist');
    assert.equal(store.visibleThread('vis-persist'), persist);

    // Archive and gateway close both record into hiddenThreads.
    const arch = await store.upsertThread({ id: 'vis-arch', title: 'Arch', projectPath: '/work/arch' });
    await store.archiveThread('vis-arch', arch);
    assert.equal(store.visibleThread('vis-arch'), undefined);
    const closed = await store.upsertThread({ id: 'vis-closed', title: 'Closed', projectPath: '/work/closed' });
    await store.closeSubagents([closed]);
    assert.equal(store.visibleThread('vis-closed'), undefined);

    // Transient (ephemeral) threads live outside threadsById but stay visible.
    const eph = await store.upsertThread({ id: 'vis-eph', ephemeral: true, forkedFromId: 'vis-persist', projectPath: '/work/eph', title: 'Side' });
    assert.equal(store.cachedThread('vis-eph'), undefined);
    assert.equal(store.visibleThread('vis-eph'), eph);
    assert.equal(store.visibleThread('vis-eph')?.forkedFromId, 'vis-persist');
    assert.equal(store.visibleThread('vis-eph')?.projectPath, '/work/eph');
    store.hideThread('vis-eph');
    assert.equal(store.visibleThread('vis-eph'), undefined);
    await store.restoreThread('vis-eph');
    assert.equal(store.visibleThread('vis-eph'), eph);
    store.dropEphemeral('vis-eph');
    assert.equal(store.visibleThread('vis-eph'), undefined);

    // Same id in both indexes: snapshot order decides (updatedAt desc, tie -> persistent).
    const persistOver = await store.upsertThread({ id: 'vis-over', title: 'PersistOver', projectPath: '/work/over' });
    const transOver = await store.upsertThread({ id: 'vis-over', ephemeral: true, forkedFromId: 'vis-persist', title: 'TransientOver', projectPath: '/work/over-eph' });
    assert.equal(store.cachedThread('vis-over'), persistOver);
    persistOver.updatedAt = '2026-01-01T00:00:00.000Z';
    transOver.updatedAt = '2026-01-01T00:00:00.000Z';
    assert.equal(store.visibleThread('vis-over'), persistOver, 'tie keeps persistent (stable snapshot order)');
    transOver.updatedAt = '2026-01-02T00:00:00.000Z';
    assert.equal(store.visibleThread('vis-over'), transOver);
    assert.equal(store.visibleThread('vis-over')?.forkedFromId, 'vis-persist');
    persistOver.updatedAt = '2026-01-03T00:00:00.000Z';
    assert.equal(store.visibleThread('vis-over'), persistOver);

    // Restart: the persistent index is rebuilt from sqlite, hidden ids are
    // reloaded, and transient entries do not survive.
    store.close();
    store = new StateStore();
    await store.load();
    assert.equal(store.visibleThread('vis-persist')?.title, 'Persist');
    assert.equal(store.visibleThread('vis-persist')?.projectPath, '/work/persist');
    assert.equal(store.visibleThread('vis-arch'), undefined, 'archived stays hidden after reload');
    assert.equal(store.visibleThread('vis-closed'), undefined, 'gateway-closed stays hidden after reload');
    assert.equal(store.visibleThread('vis-over')?.title, 'PersistOver', 'transient entry does not survive restart');
    await store.upsertThread({ id: 'vis-persist', title: 'Persist2' });
    assert.equal(store.visibleThread('vis-persist')?.title, 'Persist2');
    await store.deleteThread('vis-persist');
    assert.equal(store.visibleThread('vis-persist'), undefined);
    assert.equal(store.cachedThread('vis-persist'), undefined);
  } finally {
    store.close();
    if (previous === undefined) delete process.env.CODEX_MOBILE_CONTROL_HOME; else process.env.CODEX_MOBILE_CONTROL_HOME = previous;
    assert(path.resolve(home).startsWith(root + path.sep));
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('interruption recovery only settles the checked turn and preserves its activity time',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'state-reconcile-'));
  const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const {StateStore}=await import('../dist/services/stateStore.js');
  let store=new StateStore();
  try{
    await store.load();
    const id='reconcile';
    const thread=await store.upsertThread({id,title:'current',status:'running'});
    const checkedAt=thread.updatedAt;
    assert.equal(await store.reconcileInterruptedThread(id,'2000-01-01T00:00:00.000Z'),false);
    assert.equal(thread.status,'running');
    assert.deepEqual(await Promise.all([
      store.reconcileInterruptedThread(id,checkedAt),
      store.reconcileInterruptedThread(id,checkedAt),
    ]),[true,false]);
    assert.equal(store.visibleThread(id).status,'interrupted');
    assert.equal(store.visibleThread(id).updatedAt,checkedAt);
    await store.upsertThread({id,status:'starting'});
    const recovering=store.reconcileInterruptedThread(id,store.visibleThread(id).updatedAt);
    const next=store.upsertThread({id,title:'next',status:'running'});
    assert.equal(await recovering,true);
    await next;
    assert.equal(store.visibleThread(id).status,'running');
    await store.upsertThread({id,status:'completed'});
    assert.equal(await store.reconcileInterruptedThread(id,store.visibleThread(id).updatedAt),false);
    assert.equal(await store.reconcileInterruptedThread('missing',checkedAt),false);
    store.close();
    store=new StateStore();
    await store.load();
    assert.equal(store.visibleThread(id).status,'completed');
    assert.equal(store.visibleThread(id).title,'next');
  }finally{
    store.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true,maxRetries:4});
  }
});
