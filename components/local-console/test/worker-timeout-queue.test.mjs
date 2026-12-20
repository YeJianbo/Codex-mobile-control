import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {AnalyticsQueries} from '../src/analytics-query-worker.mjs';
import {ExternalUsageIndexer} from '../src/external-usage-worker.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-timeout-'));
const analyticsDir=path.join(root,'analytics');
fs.mkdirSync(analyticsDir,{recursive:true});

const fakeWorker=postBox=>({postMessage:command=>postBox.push(command),terminate:async()=>{}});
const postedQueries=postBox=>postBox.filter(c=>c.id!==undefined&&c.type!=='cancel').length;
const postedCancels=postBox=>postBox.filter(c=>c.type==='cancel').length;

async function stalledBatch(service,read){
  const results=await Promise.allSettled(Array.from({length:64},(_,i)=>read(i)));
  for(const r of results)assert.equal(r.status,'rejected');
  return results;
}

test('analytics worker: timed-out work keeps its slot, is cancelled and bounds refreshes',async()=>{
  const postBox=[],fake=fakeWorker(postBox),service=new AnalyticsQueries(root,analyticsDir,{timeoutMs:5});
  service.ensure=()=>fake;
  try{
    const first=await stalledBatch(service,i=>service.summary('week',{view:'tools',model:'v:f'+i}));
    assert.ok(first.every(r=>/超时/.test(r.reason.message)));
    assert.equal(service.requests.size,0);
    assert.equal(service.orphaned.size,64,'timed-out work must keep occupying capacity');
    assert.equal(postedQueries(postBox),64);
    assert.equal(postedCancels(postBox),64,'every timed-out request must send a cancel');
    // A stalled worker cannot accumulate a second wave: the refresh is bounded
    // and the stale work was never released from its quota slot.
    const second=await stalledBatch(service,i=>service.summary('week',{view:'tools',model:'v:g'+i}));
    assert.ok(second.every(r=>/统计请求过多/.test(r.reason.message)));
    assert.equal(postedQueries(postBox),64);
    assert.equal(postedCancels(postBox),64);
    // Recovery: replies for the still-queued ids release their slots again.
    for(const id of [...service.orphaned.keys()])service.handle({id,result:{}});
    assert.equal(service.orphaned.size,0);
    const pending=service.summary('week',{model:'after-recovery'});
    assert.equal(postedQueries(postBox),65,'a recovered worker accepts new work');
    service.handle({id:postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel').id,result:'fresh'});
    assert.equal(await pending,'fresh');
  }finally{await service.close();}
});

test('analytics worker: late replies clean up without touching newer requests',async()=>{
  const postBox=[],fake=fakeWorker(postBox),service=new AnalyticsQueries(root,analyticsDir,{timeoutMs:5});
  service.ensure=()=>fake;
  try{
    const stale=service.summary('week',{model:'stale'});
    await assert.rejects(async()=>stale,/超时/);
    const staleId=postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel').id;
    const fresh=service.summary('week',{model:'fresh'});
    const freshId=postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel').id;
    assert.notEqual(staleId,freshId);
    service.handle({id:staleId,result:'late-answer'});
    assert.equal(service.orphaned.size,0,'the late reply releases the orphan slot');
    assert.equal(service.requests.size,1);
    service.handle({id:freshId,result:'good-answer'});
    assert.equal(await fresh,'good-answer');
  }finally{await service.close();}
});

test('analytics worker: identical live calls dedupe and errors release everything',async()=>{
  const postBox=[],fake=fakeWorker(postBox),service=new AnalyticsQueries(root,analyticsDir,{timeoutMs:5});
  service.ensure=()=>fake;
  try{
    const a=service.summary('week',{model:'same'}),b=service.summary('week',{model:'same'});
    assert.equal(postedQueries(postBox),1,'concurrent identical calls share one dispatch');
    const s2=service.sessionSpeed('zcode','s1'),s3=service.sessionSpeed('zcode','s1');
    assert.equal(postedQueries(postBox),2,'session-speed participates in the same dedupe');
    service.handle({id:postBox[0].id,error:'boom'});
    await assert.rejects(async()=>a,/boom/);
    await assert.rejects(async()=>b,/boom/);
    service.handle({id:postBox[1].id,error:'boom'});
    await assert.rejects(async()=>s2,/boom/);
    await assert.rejects(async()=>s3,/boom/);
    // A worker failure also releases the slots held by already-timed-out work.
    const doomed=service.summary('week',{model:'doomed'});
    await assert.rejects(async()=>doomed,/超时/);
    assert.equal(service.orphaned.size,1);
    service.worker=fake;
    service.workerError(fake,Error('worker died'));
    assert.equal(service.orphaned.size,0);
    assert.equal(service.requests.size,0);
  }finally{await service.close();}
});

test('analytics worker: close clears every slot',async()=>{
  const postBox=[],fake=fakeWorker(postBox),service=new AnalyticsQueries(root,analyticsDir,{timeoutMs:5});
  service.ensure=()=>fake;
  const doomed=service.summary('week',{model:'x'});
  await assert.rejects(async()=>doomed,/超时/);
  assert.equal(service.orphaned.size,1);
  await service.close();
  assert.equal(service.orphaned.size,0);
  assert.equal(service.requests.size,0);
  await assert.rejects(async()=>service.summary('week',{model:'y'}),/已关闭/);
});

test('session-speed uses independent capacity and survives a bulk-query worker failure',async()=>{
  const bulkBox=[],speedBox=[],bulk=fakeWorker(bulkBox),speed=fakeWorker(speedBox);
  const service=new AnalyticsQueries(root,analyticsDir,{timeoutMs:1000});
  service.worker=bulk;service.sessionWorker=speed;
  service.ensure=sessionOnly=>sessionOnly?speed:bulk;
  try{
    const summary=service.summary('year',{view:'tools'});
    const failed=assert.rejects(summary,/bulk failed/);
    const first=service.nativeSpeedSession('thread');
    assert.equal(bulkBox.length,1);assert.equal(speedBox.length,1);
    service.workerError(bulk,Error('bulk failed'));
    service.handle({id:speedBox[0].id,result:{samples:3}});
    assert.deepEqual(await first,{samples:3});await failed;
    assert.equal(service.sessionWorker,speed);
  }finally{await service.close();}
});

test('external worker: timed-out work keeps its slot, is cancelled and bounds refreshes',async()=>{
  const postBox=[],fake=fakeWorker(postBox),service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:5});
  service.ensureWorker=()=>fake;
  try{
    const first=await stalledBatch(service,i=>service.summary('zcode','week',{from:String(i)}));
    assert.ok(first.every(r=>/超时/.test(r.reason.message)));
    assert.equal(service.requests.size,0);
    assert.equal(service.orphaned.size,64);
    assert.equal(postedCancels(postBox),64);
    const second=await stalledBatch(service,i=>service.summary('zcode','week',{from:String(i)}));
    assert.ok(second.every(r=>/统计请求过多/.test(r.reason.message)));
    assert.equal(postedQueries(postBox),64);
    // Recovery frees the slots; both lanes share the same bound.
    for(const id of [...service.orphaned.keys()])service.handle({type:'summary',id,result:{}});
    assert.equal(service.orphaned.size,0);
    const pending=service.analytics('claude','week',{},'tools');
    service.handle({type:'summary',id:postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel').id,result:{}});
    await pending;
    service.lastRefreshStarted=Date.now();
    const doomed=service.analytics('claude','week',{},'speed');
    await assert.rejects(async()=>doomed,/超时/);
    assert.equal(service.orphaned.size,1);
    service.activityWorker=fake;
    service.workerError('activityWorker',fake,Error('activity lane died'));
    assert.equal(service.orphaned.size,0);
    assert.equal(service.requests.size,0);
  }finally{await service.close();}
});

test('external worker: late reply frees only its own slot and cancel is forwarded',async()=>{
  const postBox=[],fake=fakeWorker(postBox),service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:5});
  service.ensureWorker=()=>fake;
  try{
    const stale=service.summary('zcode','week',{from:'a'});
    await assert.rejects(async()=>stale,/超时/);
    const staleId=postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel').id;
    assert.deepEqual(postBox.find(c=>c.type==='cancel'),{type:'cancel',id:staleId});
    const fresh=service.summary('claude','week',{from:'b'});
    const freshId=postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel').id;
    service.handle({type:'summary',id:staleId,result:'late'});
    assert.equal(service.orphaned.size,0);
    assert.equal(service.requests.size,1);
    service.handle({type:'summary',id:freshId,result:'fine'});
    assert.equal(await fresh,'fine');
  }finally{await service.close();}
});

const clockFrom=()=>{let at=new Date(2026,11,3,9,0,0).getTime();return{now:()=>at,advance:ms=>{at+=ms;}};};
const lastQuery=postBox=>postBox.findLast(c=>c.id!==undefined&&c.type!=='cancel');

test('OpenCode refresh and reads are isolated from shared metering, and stale snapshots are not cached',async()=>{
  const shared=[],openCode=[],service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:1000});
  const workers={worker:fakeWorker(shared),openCodeWorker:fakeWorker(openCode)};
  service.ensureWorker=lane=>workers[lane??'worker'];
  const answer=(box,result)=>service.handle({type:'summary',id:lastQuery(box).id,result});
  try{
    const refresh=service.start();
    assert.equal(shared.at(-1),'refresh');
    assert.equal(lastQuery(openCode).operation,'refresh-source');
    service.handle({type:'refresh',result:{sources:{zcode:true},changedSources:['zcode']}});
    assert.equal(service.progress.running,true,'global progress includes the independent OpenCode refresh');
    answer(openCode,{changed:true});
    assert.deepEqual((await refresh).sources,{zcode:true,opencode:true});
    assert.equal(service.progress.running,false);

    const sharedRead=service.summary('zcode','today'), old=service.summary('opencode','today');
    assert.equal(lastQuery(shared).source,'zcode');
    assert.equal(lastQuery(openCode).source,'opencode');
    answer(openCode,{freshness:{stale:true},totals:{requests:0}});
    assert.equal((await old).freshness.stale,true);
    const current=service.summary('opencode','today');
    assert.equal(postedQueries(openCode),3,'a retained old result must not mask the completed refresh');
    answer(openCode,{freshness:{stale:false},totals:{requests:1}});
    assert.equal((await current).totals.requests,1);
    answer(shared,{totals:{requests:2}});
    assert.equal((await sharedRead).totals.requests,2);
  }finally{await service.close();}
});

test('external worker: fresh summary replies are cached per source/range/bounds and day',async()=>{
  const postBox=[],fake=fakeWorker(postBox),clock=clockFrom();
  const service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:1000,freshMs:2000,now:clock.now});
  service.ensureWorker=()=>fake;
  try{
    const a=service.summary('zcode','week',{from:'2026-12-01'}),b=service.summary('zcode','week',{from:'2026-12-01'});
    assert.equal(postedQueries(postBox),1,'identical live summaries share one dispatch');
    const answer={totals:{input:5}};
    service.handle({type:'summary',id:lastQuery(postBox).id,result:answer});
    assert.strictEqual(await a,answer);
    assert.strictEqual(await b,answer,'both callers see the same result object');
    assert.strictEqual(await service.summary('zcode','week',{from:'2026-12-01'}),answer,'fresh call is answered from cache');
    assert.equal(postedQueries(postBox),1);
    // Another range/bounds/source is a different key and must not reuse it.
    const other=service.summary('zcode','month',{from:'2026-12-01'});
    assert.equal(postedQueries(postBox),2);
    const otherId=lastQuery(postBox).id;
    service.handle({type:'summary',id:otherId,result:{totals:{input:7}}});
    assert.deepEqual(await other,{totals:{input:7}});
    // Analytics keeps its own lane and is never served from the summary cache.
    const t1=service.analytics('zcode','week',{},'tools');
    service.handle({type:'summary',id:lastQuery(postBox).id,result:{tools:[]}});
    await t1;
    const t2=service.analytics('zcode','week',{},'tools');
    assert.equal(postedQueries(postBox),4,'repeated analytics still dispatches');
    service.handle({type:'summary',id:lastQuery(postBox).id,result:{tools:[]}});
    await t2;
    // A new local day invalidates the day-relative key.
    clock.advance(24*60*60*1000);
    const nextDay=service.summary('zcode','week',{from:'2026-12-01'});
    assert.equal(postedQueries(postBox),5);
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'next-day'});
    assert.equal(await nextDay,'next-day');
  }finally{await service.close();}
});

test('external worker: stale summary replies immediately and revalidates once in the background',async()=>{
  const postBox=[],fake=fakeWorker(postBox),clock=clockFrom();
  const service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:10000,freshMs:2000,staleMs:30000,now:clock.now});
  service.ensureWorker=()=>fake;
  try{
    const first=service.summary('claude','week',{});
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'old'});
    assert.equal(await first,'old');
    clock.advance(5000);
    const warm=await Promise.race([service.summary('claude','week',{}),new Promise(resolve=>setTimeout(()=>resolve('blocked'),150))]);
    assert.equal(warm,'old','a warm reply must not wait for the blocked worker');
    assert.equal(postedQueries(postBox),2,'the stale hit starts one background refresh');
    const again=await service.summary('claude','week',{});
    assert.equal(again,'old');
    assert.equal(postedQueries(postBox),2,'a second stale hit joins the running refresh');
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'new'});
    await new Promise(resolve=>setTimeout(resolve,10));
    const refreshed=await service.summary('claude','week',{});
    assert.equal(refreshed,'new','the background result becomes the next fresh reply');
    assert.equal(postedQueries(postBox),2);
  }finally{await service.close();}
});

test('external worker: first and expired summary errors stay visible',async()=>{
  const postBox=[],fake=fakeWorker(postBox),clock=clockFrom();
  const service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:5,freshMs:2000,staleMs:30000,now:clock.now});
  service.ensureWorker=()=>fake;
  try{
    const failed=service.summary('grok','week',{});
    service.handle({type:'summary',id:lastQuery(postBox).id,error:'source unavailable'});
    await assert.rejects(async()=>failed,/source unavailable/);
    assert.equal(service.summaries.size,0,'a failed first read is not cached');
    const ok=service.summary('grok','week',{});
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'old'});
    assert.equal(await ok,'old');
    clock.advance(30001);
    const expired=service.summary('grok','week',{});
    await assert.rejects(async()=>expired,/超时/,'past the stale window the caller waits and sees the failure');
  }finally{await service.close();}
});

test('external worker: failed background refresh keeps the last summary without unhandled rejection',async()=>{
  const postBox=[],fake=fakeWorker(postBox),clock=clockFrom(),unhandled=[];
  const onUnhandled=reason=>unhandled.push(reason);
  process.on('unhandledRejection',onUnhandled);
  const service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:50,freshMs:2000,staleMs:30000,now:clock.now});
  service.ensureWorker=()=>fake;
  try{
    const first=service.summary('deepseek','week',{});
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'old'});
    assert.equal(await first,'old');
    clock.advance(5000);
    assert.equal(await service.summary('deepseek','week',{}),'old');
    service.handle({type:'summary',id:lastQuery(postBox).id,error:'refresh failed'});
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(service.summaries.size,1,'the old result survives the failed refresh');
    assert.equal(unhandled.length,0,'a background refresh failure must not surface as unhandled');
    assert.equal(await service.summary('deepseek','week',{}),'old','still inside the stale window');
    assert.equal(postedQueries(postBox),3,'the retry stays a single background refresh');
    clock.advance(30001);
    await assert.rejects(async()=>service.summary('deepseek','week',{}),/超时/);
  }finally{
    process.off('unhandledRejection',onUnhandled);
    await service.close();
  }
});

test('external worker: summary cache keeps common periods and only invalidates changed sources',async()=>{
  const postBox=[],fake=fakeWorker(postBox),clock=clockFrom();
  const service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:1000,freshMs:2000,now:clock.now});
  service.ensureWorker=()=>fake;
  try{
    const sources=['claude','zcode','grok','hermes','deepseek','opencode','pi','research'];
    for(const source of sources)for(const range of ['today','yesterday','week','month','year']){
      const pending=service.summary(source,range);
      const value=source+':'+range;
      service.handle({type:'summary',id:lastQuery(postBox).id,result:value});
      assert.equal(await pending,value);
    }
    assert.equal(service.summaries.size,40);
    assert.equal(await service.summary('claude','today'),'claude:today');
    assert.equal(postedQueries(postBox),40);
    for(let i=0;i<2;i+=1){
      const pending=service.summary('zcode','week',{from:'k'+i});
      service.handle({type:'summary',id:lastQuery(postBox).id,result:'v'+i});
      assert.equal(await pending,'v'+i);
    }
    assert.equal(service.summaries.size,40,'custom ranges cannot grow the cache');
    const evicted=service.summary('claude','yesterday');
    assert.equal(postedQueries(postBox),43,'the oldest key was evicted');
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'again'});
    assert.equal(await evicted,'again');
    service.handle({type:'refresh',result:{sources:{zcode:true,claude:true},changedSources:['zcode'],at:Date.now()}});
    assert.equal(await service.summary('claude','today'),'claude:today','unchanged sources keep their snapshots');
    const afterRefresh=service.summary('zcode','week',{from:'k1'});
    assert.equal(postedQueries(postBox),44);
    service.handle({type:'summary',id:lastQuery(postBox).id,result:'after'});
    assert.equal(await afterRefresh,'after');
    await service.close();
    assert.equal(service.summaries.size,0);
    await assert.rejects(async()=>service.summary('zcode','week',{from:'k1'}),/已关闭/);
  }finally{await service.close();}
});

test('external worker: openCodeWorker failure preserves error and close settles in-flight start',async()=>{
  const shared=[],openCode=[],service=new ExternalUsageIndexer(analyticsDir,{timeoutMs:1000});
  const sharedWorker=fakeWorker(shared),openCodeWorker=fakeWorker(openCode);
  const workers={worker:sharedWorker,openCodeWorker};
  service.worker=sharedWorker;service.openCodeWorker=openCodeWorker;
  service.ensureWorker=lane=>workers[lane??'worker'];
  try{
    const failedRefresh=service.start();
    service.workerError('openCodeWorker',openCodeWorker,Error('ERR_WORKER_OUT_OF_MEMORY'));
    service.handle({type:'refresh',result:{sources:{zcode:true},changedSources:[]}});
    const result=await failedRefresh;
    assert.deepEqual(result.sources,{zcode:true,opencode:false});
    assert.match(service.progress.error,/ERR_WORKER_OUT_OF_MEMORY/);

    const closingRefresh=service.start();
    await service.close();
    await assert.rejects(async()=>closingRefresh,/已关闭/);
    assert.equal(service.progress.running,false);
  }finally{await service.close();}
});

test('external worker: start invalidates stale main-thread OpenCode summaries after background kickRefresh',async()=>{
  const isolated=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-refresh-'));
  const xdgDir=path.join(isolated,'xdg'),dataDir=path.join(xdgDir,'opencode'),cacheDir=path.join(isolated,'analytics');
  fs.mkdirSync(dataDir,{recursive:true});fs.mkdirSync(cacheDir,{recursive:true});
  const db=new DatabaseSync(path.join(dataDir,'opencode.db'));
  const now=Date.now();
  db.exec('CREATE TABLE session(id TEXT PRIMARY KEY,time_created INTEGER);CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);');
  db.prepare('INSERT INTO session VALUES(?,?)').run('s1',now-5000);
  const insertMsg=(id,at)=>db.prepare('INSERT INTO message VALUES(?,?,?,?)').run(id,'s1',at,JSON.stringify({role:'assistant',time:{created:at,completed:at+100},modelID:'m1',providerID:'p1',tokens:{input:10,output:2,cache:{read:0,write:0}},cost:0,finish:'stop'}));
  insertMsg('m1',now-3000);
  const previousXdg=process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME=xdgDir;
  const service=new ExternalUsageIndexer(cacheDir,{timeoutMs:15000,freshMs:20,staleMs:30000});
  const sharedStub={postMessage:cmd=>{if(cmd==='refresh')queueMicrotask(()=>service.handle({type:'refresh',result:{sources:{zcode:true},changedSources:[]}}));},terminate:async()=>{}};
  const realEnsure=ExternalUsageIndexer.prototype.ensureWorker;
  service.ensureWorker=(lane='worker')=>lane==='worker'?sharedStub:realEnsure.call(service,lane);
  try{
    const first=await service.summary('opencode','today');
    assert.equal(first.totals.requests,1);
    assert.equal(first.freshness.stale,false);
    const weekFirst=await service.summary('opencode','week');
    assert.equal(weekFirst.totals.requests,1);
    insertMsg('m2',now-1000);
    await new Promise(resolve=>setTimeout(resolve,40));
    await service.summary('opencode','today');
    await new Promise(resolve=>setTimeout(resolve,120));
    const refreshed=await service.start();
    assert.equal(refreshed.sources.opencode,true);
    assert.ok(refreshed.changedSources.includes('opencode'));
    const weekAfter=await service.summary('opencode','week');
    assert.equal(weekAfter.totals.requests,2);
  }finally{
    await service.close();
    db.close();
    if(previousXdg===undefined)delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME=previousXdg;
    fs.rmSync(isolated,{recursive:true,force:true});
  }
});
