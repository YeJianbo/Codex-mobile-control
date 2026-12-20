import test from 'node:test';
import assert from 'node:assert/strict';
import {HistoryWorkerPool} from '../src/services/historyWorkers.ts';

const fixture=new URL('data:text/javascript,'+encodeURIComponent(`
  import {parentPort,threadId} from 'node:worker_threads';
  let sequence=0;
  parentPort.on('message',message=>{
    const order=++sequence;
    if(message.method==='exit'){process.exit(1);return;}
    setTimeout(()=>parentPort.postMessage({id:message.id,value:{threadId,order,args:message.args}}),message.args[1]||0);
  });
`));

test('colliding conversation IDs use separate workers; each conversation keeps FIFO and deduplication',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const a=pool.call('read',['01a07e7c-8f28-7a53-9825-0152b461a685',50]);
    assert.equal(pool.call('read',['01a07e7c-8f28-7a53-9825-0152b461a685',50]),a);
    const b=pool.call('read',['01a12105-00df-7010-9297-94ba8763cf31',0]);
    const invalidate=pool.call('invalidate',['01a07e7c-8f28-7a53-9825-0152b461a685']);
    const after=pool.call('read',['01a07e7c-8f28-7a53-9825-0152b461a685',0]);
    const [first,other,cleared,last]=await Promise.all([a,b,invalidate,after]);
    assert.notEqual(first.threadId,other.threadId);
    assert.equal(first.threadId,cleared.threadId);assert.equal(first.threadId,last.threadId);
    assert.deepEqual([first.order,cleared.order,last.order],[1,2,3]);
    const status=pool.status();
    assert.equal(status.deduplicated,1);assert.equal(status.completed,4);
    assert.equal(status.lanes.reduce((sum,lane)=>sum+lane.queued+Number(lane.running),0),0);
    assert(!JSON.stringify(status).includes('01a07e7c'));
  }finally{await pool.close();}
});

test('a failed history worker is replaced and its queued conversation continues',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const failed=assert.rejects(pool.call('exit',['same']),/工作线程已退出/);
    const queued=pool.call('read',['same']);
    await failed;assert.equal((await queued).order,1);
  }finally{await pool.close();}
});

test('interactive histories run ahead of other conversations without starving older background work',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const jobs=[
      pool.call('read',['a',30],'background'),pool.call('read',['b',30],'background'),
      pool.call('read',['c'],'background'),pool.call('read',['d'],'background'),
      pool.call('read',['e']),pool.call('read',['f']),pool.call('read',['g']),
    ];
    const [, ,older, ,interactive, ,later]=await Promise.all(jobs);
    assert.equal(older.threadId,interactive.threadId);assert.equal(older.threadId,later.threadId);
    assert.deepEqual([interactive.order,older.order,later.order],[2,3,4]);
  }finally{await pool.close();}
});

test('opening an already queued background read promotes the same deduplicated job',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const earlier=[pool.call('read',['a',30],'background'),pool.call('read',['b',30],'background'),
      pool.call('read',['c'],'background'),pool.call('read',['d'],'background')];
    const queued=pool.call('read',['promoted'],'background');
    assert.equal(pool.call('read',['promoted']),queued);
    assert.equal((await queued).order,2);
    await Promise.all(earlier);
  }finally{await pool.close();}
});

test('interactive reads cannot overtake an earlier invalidation of their own conversation',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const first=pool.call('read',['same',30],'background');
    const other=pool.call('read',['other',30],'background');
    const invalidated=pool.call('invalidate',['same'],'background');
    const opened=pool.call('read',['same']);
    const [start,,clear,end]=await Promise.all([first,other,invalidated,opened]);
    assert.equal(start.threadId,clear.threadId);assert.equal(start.threadId,end.threadId);
    assert.deepEqual([start.order,clear.order,end.order],[1,2,3]);
  }finally{await pool.close();}
});

test('identical reads deduplicate only within the same invalidation boundary',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const first=pool.call('read',['same',30]);
    const clear=pool.call('invalidateCodexHistory',['same']);
    const next=pool.call('read',['same',30]);
    const nextShared=pool.call('read',['same',30]);
    const clearAgain=pool.call('invalidateCodexHistory',['same']);
    const last=pool.call('read',['same',30]);
    const lastShared=pool.call('read',['same',30]);
    const results=await Promise.all([first,clear,next,clearAgain,last,nextShared,lastShared]);
    assert.notEqual(next,first,'A post-invalidation read cannot reuse pre-invalidation work');
    assert.equal(nextShared,next,'Reads within the new boundary still share their work');
    assert.notEqual(clearAgain,clear,'Two invalidations separated by a read must both run');
    assert.notEqual(last,next);
    assert.equal(lastShared,last);
    assert.equal(new Set(results.map(result=>result.threadId)).size,1);
    assert.deepEqual(results.map(result=>result.order),[1,2,3,4,5,3,5]);
  }finally{await pool.close();}
});

test('an abandoned queued read is removed and an immediate retry keeps its own deduplication entry',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const active=[pool.call('read',['a',50]),pool.call('read',['b',50])];
    const controller=new AbortController();
    const abandoned=pool.call('read',['c'],'interactive',controller.signal);
    const cancelled=assert.rejects(abandoned,{name:'AbortError'});
    controller.abort();
    const retry=pool.call('read',['c']);
    await cancelled;
    assert.equal(pool.call('read',['c']),retry);
    assert.equal((await retry).order,2);
    await Promise.all(active);
  }finally{await pool.close();}
});

test('cancelling one consumer preserves another consumer and a shared background owner',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const active=[pool.call('read',['a',50]),pool.call('read',['b',50])];
    const first=new AbortController(),second=new AbortController(),backgroundConsumer=new AbortController();
    const cancelled=assert.rejects(pool.call('read',['shared'],'interactive',first.signal),{name:'AbortError'});
    const shared=pool.call('read',['shared'],'interactive',second.signal);
    const background=pool.call('read',['retained'],'background');
    const cancelledBackground=assert.rejects(pool.call('read',['retained'],'interactive',backgroundConsumer.signal),{name:'AbortError'});
    first.abort();backgroundConsumer.abort();
    await Promise.all([cancelled,cancelledBackground]);
    const [one,two]=await Promise.all([shared,background]);
    assert.equal(one.order,2);assert.equal(two.order,2);
    await Promise.all(active);
  }finally{await pool.close();}
});

test('cancelling a started read leaves the worker available to shared readers and subsequent calls',async()=>{
  const pool=new HistoryWorkerPool(fixture);
  try{
    const controller=new AbortController();
    const cancelled=assert.rejects(pool.call('read',['same',30],'interactive',controller.signal),{name:'AbortError'});
    controller.abort();
    const shared=pool.call('read',['same',30]);
    const after=pool.call('read',['same']);
    await cancelled;
    const [first,last]=await Promise.all([shared,after]);
    assert.equal(first.threadId,last.threadId);assert.deepEqual([first.order,last.order],[1,2]);
    const stopped=new AbortController();stopped.abort();
    await assert.rejects(pool.call('read',['unused'],'interactive',stopped.signal),{name:'AbortError'});
  }finally{await pool.close();}
});

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('an idle worker is reclaimed and the next read rebuilds it on demand',async()=>{
  const pool=new HistoryWorkerPool(fixture,1,{idleReclaimMs:30});
  try{
    const first=await pool.call('read',['same']);
    assert.equal(pool.status().residentWorkers,1);
    await delay(90);
    const idle=pool.status();
    assert.equal(idle.residentWorkers,0,'the idle worker must release its V8 isolate');
    assert.equal(idle.reclaimed,1);
    assert.equal(idle.lanes[0].resident,false);
    const rebuilt=await pool.call('read',['same']);
    assert.notEqual(rebuilt.threadId,first.threadId,'the reclaimed slot gets a fresh worker');
    assert.equal(rebuilt.order,1,'the rebuilt worker starts without the old cache state');
  }finally{await pool.close();}
});

test('a busy lane and its queued work are never reclaimed',async()=>{
  const pool=new HistoryWorkerPool(fixture,1,{idleReclaimMs:30});
  try{
    const first=pool.call('read',['a',90]),queued=pool.call('read',['b']);
    await delay(70);
    assert.equal(pool.status().reclaimed,0,'a running read keeps the worker resident');
    assert.equal(pool.status().residentWorkers,1);
    const [one,two]=await Promise.all([first,queued]);
    assert.equal(one.threadId,two.threadId);
    assert.deepEqual([one.order,two.order],[1,2]);
  }finally{await pool.close();}
});

test('an idle timer that fires after the slot was reused does not reclaim it',async()=>{
  const pool=new HistoryWorkerPool(fixture,1,{idleReclaimMs:40});
  try{
    const first=await pool.call('read',['a']);
    const reused=pool.call('read',['b',140]);
    await delay(90);
    assert.equal(pool.status().reclaimed,0,'the timer must observe the running job');
    assert.equal(pool.status().residentWorkers,1);
    const second=await reused;
    assert.equal(second.threadId,first.threadId,'hot reuse keeps the same worker');
    assert.deepEqual([first.order,second.order],[1,2]);
  }finally{await pool.close();}
});

test('only keep-warm lanes boot at startup and they survive idle reclaim',async()=>{
  const pool=new HistoryWorkerPool(fixture,2,{idleReclaimMs:30,keepWarmLanes:1});
  try{
    await pool.warm();
    const warm=pool.status();
    assert.equal(warm.residentWorkers,1,'startup must not pre-boot reclaimable slots');
    assert.equal(warm.lanes.filter(lane=>lane.resident).length,1);
    assert.equal(warm.lanes.find(lane=>lane.resident).keepWarm,true);
    await delay(80);
    assert.equal(pool.status().reclaimed,0);
    assert.equal(pool.status().residentWorkers,1);
    await pool.call('read',['same']);
    const served=pool.status();
    assert.equal(served.residentWorkers,1,'an interactive read reuses the warm lane');
    assert.equal(served.reclaimed,0);
  }finally{await pool.close();}
});

test('a prewarmed lane that is not kept warm still yields to idle reclaim',async()=>{
  // Production pools do not prewarm reclaimable slots; assert the policy holds
  // even if a future caller prewarms one by hand.
  const pool=new HistoryWorkerPool(fixture,1,{idleReclaimMs:30});
  try{
    await pool.call('ping',['manual-prewarm'],'background');
    assert.equal(pool.status().residentWorkers,1);
    await delay(90);
    assert.equal(pool.status().reclaimed,1);
    assert.equal(pool.status().residentWorkers,0);
    assert.equal((await pool.call('read',['same'])).order,1,'the next read spawns a clean worker');
  }finally{await pool.close();}
});

test('closing the pool cancels a pending idle reclaim timer',async()=>{
  const pool=new HistoryWorkerPool(fixture,1,{idleReclaimMs:30});
  await pool.call('read',['same']);
  await pool.close();
  await delay(80);
  assert.equal(pool.status().reclaimed,0);
  assert.equal(pool.status().residentWorkers,0);
});

test('a read that waited out the queue budget is rejected instead of running stale work',async()=>{
  const pool=new HistoryWorkerPool(fixture,1,{maxQueueWaitMs:60});
  try{
    const first=pool.call('read',['a',140]);
    const stale=pool.call('read',['b',0]);
    const expired=assert.rejects(stale,/历史读取超时/);
    await first;await expired;
    const fresh=await pool.call('read',['c',0]);
    assert.equal(fresh.order,2,'the expired read never reached the worker');
    assert.equal(pool.status().timeouts,1);
    assert.equal(pool.status().lanes[0].queued,0);
  }finally{await pool.close();}
});

test('an invalidation queued past the queue budget still runs',async()=>{
  const pool=new HistoryWorkerPool(fixture,1,{maxQueueWaitMs:60});
  try{
    const first=pool.call('read',['a',140]);
    const cleared=pool.call('invalidateCodexHistory',['a',0]);
    const [start,end]=await Promise.all([first,cleared]);
    assert.equal(start.order,1);assert.equal(end.order,2);
    assert.equal(end.threadId,start.threadId);
    assert.equal(pool.status().timeouts,0);
  }finally{await pool.close();}
});

test('a saturated lane still rejects new work instead of dropping queued reads',async()=>{
  const pool=new HistoryWorkerPool(fixture,1);
  try{
    const first=pool.call('read',['run',50]);
    const fillers=Array.from({length:64},(_,index)=>pool.call('read',[`f${index}`,5],'background'));
    await assert.rejects(pool.call('read',['mine',5]),/历史读取请求较多/);
    await Promise.all([first,...fillers]);
  }finally{await pool.close();}
});
