import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readZcodeUsage} from '../src/zcode-usage.mjs';
import {ExternalUsage} from '../src/external-usage.mjs';
import {UsageDays} from '../src/usage-dates.mjs';
import {collectHarnessUsage,harnessSummary} from '../src/harness-usage.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-zcode-incremental-'));
const dbFile=path.join(root,'.zcode','cli','db','db.sqlite');
const DAY=24*60*60*1000;
let sequence=0;
// Base rows sit outside the re-read window so the incremental path is actually
// exercised; rows a test completes now set completed_at themselves.
function nativeRow(overrides={}){
  const started=overrides.started_at??(Date.now()-3*DAY-sequence*1000);
  const row={id:`req-${++sequence}`,session_id:'s1',turn_id:'t1',status:'completed',started_at:started,
    completed_at:started+500,duration_ms:500,input_tokens:10,output_tokens:2,model_id:'glm-4.6',provider_id:'p',...overrides};
  return row;
}
const INSERT=`INSERT INTO model_usage(id,logical_request_id,attempt_index,provider_id,variant,turn_id,status,completed_at,duration_ms,time_to_first_token_ms,first_token_at,finish_reason,error_code,error_type,cancelled_by_user,query_source,input_tokens,output_tokens,reasoning_tokens,cache_creation_input_tokens,cache_read_input_tokens,session_id,started_at,model_id)
    VALUES(@id,@logical_request_id,@attempt_index,@provider_id,@variant,@turn_id,@status,@completed_at,@duration_ms,@time_to_first_token_ms,@first_token_at,@finish_reason,@error_code,@error_type,@cancelled_by_user,@query_source,@input_tokens,@output_tokens,@reasoning_tokens,@cache_creation_input_tokens,@cache_read_input_tokens,@session_id,@started_at,@model_id)`;
function openDb(){fs.mkdirSync(path.dirname(dbFile),{recursive:true});const db=new DatabaseSync(dbFile);
  db.exec(`CREATE TABLE IF NOT EXISTS model_usage(id TEXT,logical_request_id TEXT,attempt_index INTEGER,provider_id TEXT,variant TEXT,turn_id TEXT,status TEXT,completed_at INTEGER,duration_ms INTEGER,time_to_first_token_ms INTEGER,first_token_at INTEGER,finish_reason TEXT,error_code TEXT,error_type TEXT,cancelled_by_user INTEGER,query_source TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_creation_input_tokens INTEGER,cache_read_input_tokens INTEGER,session_id TEXT,started_at INTEGER,model_id TEXT)`);
  return db;}
function writeRows(rows){const db=openDb();const put=db.prepare(INSERT);for(const row of rows)put.run(nativeRow(row));db.close();}
function updateRow(id,changes){
  const db=openDb();
  const set=Object.keys(changes).map(key=>`${key}=@${key}`).join(',');
  db.prepare(`UPDATE model_usage SET ${set} WHERE id=@id`).run({...changes,id});
  db.close();
}
function rowCount(){const db=new DatabaseSync(dbFile,{readOnly:true});try{return db.prepare('SELECT COUNT(*) c,MAX(rowid) m FROM model_usage').get();}finally{db.close();}}

writeRows([{},{}]);

test('multi-day totals reuse closed rollups and only rebuild the day changed by backfill',()=>{
  const today=new Date(2026,11,5),yesterday=new Date(2026,11,4),older=new Date(2026,11,3);
  const row=(day,input)=>({time:day.getTime()+3_600_000,model:'glm-5.3-flash',provider:'p',sessionId:'same-session',input,output:2,requests:1});
  const previous=[row(older,10),row(yesterday,20),row(today,30)];
  const window={since:+older,until:+today+7_200_000},collected=[];
  const days=new UsageDays(rows=>{collected.push(rows[0]?.time);return collectHarnessUsage('zcode',rows);});
  const summarize=(rows,bounds=window)=>harnessSummary('zcode',rows,bounds,{},days);
  assert.equal(summarize(previous).totals.input,60);
  assert.deepEqual(collected,previous.map(item=>item.time));
  collected.length=0;
  const current=[...previous.map(item=>({...item})),row(today,40)];
  const summary=summarize(current);
  assert.equal(summary.totals.input,100);
  assert.equal(summary.totals.sessions,1);
  assert.equal(summary.groups[0].sessions,1);
  assert.deepEqual(collected,[current[2].time]);
  collected.length=0;
  current[0]={...current[0],input:15};
  assert.equal(summarize([...current]).totals.input,105);
  assert.deepEqual(collected,[current[0].time,current[2].time]);
  collected.length=0;
  assert.equal(summarize(current,{since:+yesterday+7_200_000,until:+today+7_200_000}).totals.input,70);
  assert.equal(summarize(current,{since:+yesterday,until:+today-1}).totals.input,20);
  assert.deepEqual(collected,[undefined,current[2].time]);
});

test('cold read is full and returns a usable cursor',()=>{
  const first=readZcodeUsage(root,{environment:{}});
  assert.equal(first.full,true);
  assert.equal(first.rows.length,2);
  assert.equal(first.cursor.count,2);
  assert.ok(first.cursor.lastRowid>=2);
  assert.equal(typeof first.cursor.stamp,'string');
});

test('incremental read returns appended rows and rows completed inside the window',()=>{
  const first=readZcodeUsage(root,{environment:{}});
  appendAndComplete();
  function appendAndComplete(){
    writeRows([{input_tokens:30,output_tokens:7}]);
    // An older request that only finishes now: same rowid, fresh completion.
    updateRow('req-1',{status:'failed',error_code:'rate_limited',output_tokens:0,completed_at:Date.now(),duration_ms:DAY});
  }
  const second=readZcodeUsage(root,{environment:{},cursor:first.cursor});
  assert.equal(second.full,false);
  assert.equal(second.rows.length,2);
  const updated=second.rows.find(row=>row.nativeRequestId==='req-1');
  assert.equal(updated.status,500);
  assert.equal(updated.errorCode,'rate_limited');
  assert.equal(updated.durationMs,DAY);
  const appended=second.rows.find(row=>row.nativeRequestId==='req-3');
  assert.equal(appended.input,30);
  assert.equal(second.cursor.lastRowid,first.cursor.lastRowid+1);
  assert.equal(second.cursor.count,3);
});

test('an unchanged table performs no writes and a fully unchanged one costs zero rows',()=>{
  // Re-reads are idempotent: the window may return rows again, but the
  // per-source version must not move and the retained copy must not churn.
  const historyDir=path.join(root,'analytics-nowrite');
  const usage=new ExternalUsage(root,{dir:historyDir,environment:{}});
  const cold=usage.scanZcode();
  usage.cache.set('zcode',cold);
  const version=()=>new DatabaseSync(path.join(historyDir,'external-history.sqlite'),{readOnly:true}).prepare("SELECT version FROM usage_source_state WHERE source='zcode'").get()?.version;
  const before=version();
  const second=usage.scanZcode();
  assert.equal(version(),before,'an idempotent incremental refresh must not bump the version');
  assert.deepEqual(second.rows,cold.rows);
  // A table where nothing is inside the recent window returns zero rows.
  const other=path.join(root,'other-storage');
  const env={ZCODE_STORAGE_DIR:other};
  const dbFile2=path.join(other,'db','db.sqlite');
  fs.mkdirSync(path.dirname(dbFile2),{recursive:true});
  const db=new DatabaseSync(dbFile2);
  db.exec('CREATE TABLE model_usage(id TEXT,started_at INTEGER,completed_at INTEGER,model_id TEXT)');
  db.prepare('INSERT INTO model_usage VALUES(?,?,?,?)').run('a',Date.now()-5*DAY,Date.now()-5*DAY+500,'m');
  db.prepare('INSERT INTO model_usage VALUES(?,?,?,?)').run('b',Date.now()-4*DAY,Date.now()-4*DAY+500,'m');
  db.close();
  const coldRead=readZcodeUsage(root,{environment:env});
  assert.equal(coldRead.full,true);
  const warm=readZcodeUsage(root,{environment:env,cursor:coldRead.cursor});
  assert.equal(warm.full,false);
  assert.equal(warm.rows.length,0);
});

test('a replaced or truncated table falls back to the full read',()=>{
  const cursor=readZcodeUsage(root,{environment:{}}).cursor;
  const db=new DatabaseSync(dbFile);
  db.exec('DELETE FROM model_usage WHERE rowid>1');
  db.close();
  const after=readZcodeUsage(root,{environment:{},cursor});
  assert.equal(after.full,true);
  assert.equal(after.rows.length,1);
});

test('delta retain skips the readback and merges into the in-memory rows',()=>{
  const historyDir=path.join(root,'analytics');
  const usage=new ExternalUsage(root,{dir:historyDir,environment:{}});
  const now=Date.now()-1000;
  const row=overrides=>({usageId:overrides.usageId,model:'m',sessionId:'s',time:now,input:1,output:1,requests:1,...overrides});
  const stored=usage.retain('zcode',[row({usageId:'z1',output:2}),row({usageId:'z2'})]);
  const version=()=>new DatabaseSync(path.join(historyDir,'external-history.sqlite'),{readOnly:true}).prepare("SELECT version FROM usage_source_state WHERE source='zcode'").get()?.version;
  const before=version();
  usage.retain('zcode',[row({usageId:'z2',output:9})],{readback:false});
  assert.equal(version(),before+1,'a real delta update must bump the version');
  const merged=usage.mergeStored(stored,[row({usageId:'z2',output:9}),row({usageId:'z3',output:5})]);
  assert.equal(merged.length,3);
  assert.equal(merged.find(item=>item.usageId==='z2').output,9);
  assert.equal(merged.find(item=>item.usageId==='z1').output,2);
  assert.equal(merged.find(item=>item.usageId==='z3').output,5);
  // A re-read of rows whose content is unchanged must hand back the same
  // snapshot: cloning it would invalidate every aggregate keyed on the rows.
  const unchanged=usage.mergeStored(merged,merged.map(item=>({...item})));
  assert.equal(unchanged,merged,'identical re-reads must not clone the snapshot');
  const touched=usage.mergeStored(merged,[{...merged.find(item=>item.usageId==='z3'),output:6}]);
  assert.notEqual(touched,merged);
  assert.equal(touched.find(item=>item.usageId==='z3').output,6);
  assert.equal(touched.find(item=>item.usageId==='z1'),merged.find(item=>item.usageId==='z1'),'untouched rows keep their identity');
  assert.equal(usage.loadNativeCursor('zcode'),undefined,'no cursor yet before the first native scan');
  const cursor={stamp:'x',lastRowid:5,count:5,scannedAt:Date.now()};
  usage.saveNativeCursor('zcode',cursor);
  assert.deepEqual(usage.loadNativeCursor('zcode'),cursor);
});

test('an unchanged recent window keeps the summary while real rows rebuild it',async()=>{
  const historyDir=path.join(root,'analytics-aggregate');
  const usage=new ExternalUsage(root,{dir:historyDir,environment:{},refreshMs:60000});
  const cold=usage.scanZcode();
  usage.cache.set('zcode',cold);
  const first=await usage.summary('zcode','week');
  // A steady-state scan re-reads the 24h window. Every row it returns is
  // identical to the snapshot, so the wrapper and cursor are new but the rows
  // (and therefore the cached summary) must stay exactly the same.
  const warm=usage.scanZcode();
  usage.cache.set('zcode',warm);
  assert.notEqual(warm,cold,'the cursor wrapper is new on every scan');
  assert.equal(warm.rows,cold.rows,'identical re-reads must keep the rows array');
  const repeat=await usage.summary('zcode','week');
  assert.equal(repeat,first,'an unchanged snapshot must not recompute the summary');
  // Coverage is part of the summary identity even when the rows are identical.
  usage.cache.set('zcode',{...warm,coverage:{...warm.coverage,available:false}});
  const degraded=await usage.summary('zcode','week');
  assert.notEqual(degraded,first,'a coverage change must rebuild the summary');
  assert.equal(degraded.coverage.available,false);
  // A genuinely new native row produces a new snapshot and reaches the summary.
  writeRows([{input_tokens:40,output_tokens:8,started_at:Date.now()-500,completed_at:Date.now()-400}]);
  const appended=usage.scanZcode();
  usage.cache.set('zcode',appended);
  assert.notEqual(appended.rows,cold.rows,'a new native row must replace the snapshot');
  const fresh=await usage.summary('zcode','week');
  assert.equal(fresh.totals.requests,first.totals.requests+1);
  assert.equal(fresh.totals.output,first.totals.output+8);
});

test('stale-while-revalidate answers from the cache and refreshes in background',async()=>{
  const historyDir=path.join(root,'analytics-swr');
  const usage=new ExternalUsage(root,{dir:historyDir,environment:{},refreshMs:40});
  const building=await usage.summary('zcode','week');
  assert.equal(building.source,'zcode');
  assert.equal(building.freshness?.state,'building','cold cache answers building, not a synchronous scan');
  await usage.backgroundRefreshes?.get('zcode');
  const first=await usage.summary('zcode','week');
  const cached=usage.cache.get('zcode');
  assert.equal(cached.rows.length,rowCount().c);
  await new Promise(resolve=>setTimeout(resolve,60));
  const at=performance.now();
  const stale=await usage.summary('zcode','week');
  // Answered from the cached rows without waiting for a rescan, and the
  // background job is registered before the caller resumes (macrotask, so the
  // synchronous scan can never block the stale answer).
  assert.ok(performance.now()-at<50,`stale answer took ${Math.round(performance.now()-at)}ms`);
  assert.equal(stale.totals.requests,first.totals.requests);
  assert.ok(usage.backgroundRefreshes.has('zcode'),'the refresh must be in flight the moment the caller resumes');
  await usage.backgroundRefreshes.get('zcode');
  assert.ok(usage.cache.get('zcode').checkedAt>cached.checkedAt,'the background refresh replaced the cache');
  // A genuinely new native row reaches the next answer, still without a synchronous wait.
  writeRows([{input_tokens:100,output_tokens:50,started_at:Date.now()-100,completed_at:Date.now()-50}]);
  await new Promise(resolve=>setTimeout(resolve,60));
  await usage.summary('zcode','week');
  await usage.backgroundRefreshes.get('zcode');
  // The aggregate itself is stale-while-revalidate now: the first answer lags
  // one refresh behind, and the kicked rebuild lands on the next call.
  const aggregateKey=JSON.stringify(['zcode','week',{},new Date().setHours(0,0,0,0)]);
  // The aggregate lags one refresh behind by design: the request that notices
  // new rows answers stale and kicks the rebuild; the next request is current.
  await usage.summary('zcode','week');
  const pending=usage.aggregateRefreshes?.get(aggregateKey);
  if(pending)await pending.catch(()=>{});
  const fresh=await usage.summary('zcode','week');
  assert.equal(fresh.totals.requests,first.totals.requests+1);
  assert.equal(fresh.totals.output,first.totals.output+50);
});

test('rowid reuse under a stable count falls back to the full read',()=>{
  // Delete non-max rows and insert the same number of fresh ones: the head
  // grows in max rowid while the count stays put — the shape an append never
  // produces, so only a full read can reconcile it.
  const cursor=readZcodeUsage(root,{environment:{}}).cursor;
  const db=new DatabaseSync(dbFile);
  db.exec('DELETE FROM model_usage WHERE rowid=1');
  const put=db.prepare(INSERT.replace('@id,@logical_request_id,@attempt_index,@provider_id,@variant,@turn_id,@status,@completed_at,@duration_ms,@time_to_first_token_ms,@first_token_at,@finish_reason,@error_code,@error_type,@cancelled_by_user,@query_source,@input_tokens,@output_tokens,@reasoning_tokens,@cache_creation_input_tokens,@cache_read_input_tokens,@session_id,@started_at,@model_id','@id,@logical_request_id,@attempt_index,@provider_id,@variant,@turn_id,@status,@completed_at,@duration_ms,@time_to_first_token_ms,@first_token_at,@finish_reason,@error_code,@error_type,@cancelled_by_user,@query_source,@input_tokens,@output_tokens,@reasoning_tokens,@cache_creation_input_tokens,@cache_read_input_tokens,@session_id,@started_at,@model_id'));
  put.run(nativeRow({input_tokens:555}));
  db.close();
  const after=readZcodeUsage(root,{environment:{},cursor});
  assert.equal(after.full,true,'delete+insert with a stable count must force the full read');
  assert.equal(after.rows.length,rowCount().c);
});

test('a cursor older than the recent window forces the full read',()=>{
  const cursor={...readZcodeUsage(root,{environment:{}}).cursor,scannedAt:Date.now()-3*DAY};
  const after=readZcodeUsage(root,{environment:{},cursor});
  // Rows completed during the downtime live outside the 24h window, so the
  // long-idle cursor must not pretend the window covers them.
  assert.equal(after.full,true);
  const fresh=after.cursor;
  const warm=readZcodeUsage(root,{environment:{},cursor:fresh});
  assert.equal(warm.full,false);
});

test('scanSource refuses non-scannable sources instead of misretaining rows',()=>{
  const usage=new ExternalUsage(root,{dir:path.join(root,'analytics-guard'),environment:{}});
  for(const source of ['claude','grok','opencode']){
    assert.throws(()=>usage.scanSource(source),/不支持后台扫描/,`${source} must not fall through to the deepseek/hermes scanner`);
  }
});

test('a cursor kept across restarts avoids the cold full native scan',()=>{
  const historyDir=path.join(root,'analytics-cursor');
  const first=new ExternalUsage(root,{dir:historyDir,environment:{}});
  const cold=first.scanZcode();
  assert.ok(cold.rows.length>0);
  const head=rowCount();
  const second=new ExternalUsage(root,{dir:historyDir,environment:{}});
  const restored=second.loadNativeCursor('zcode');
  assert.deepEqual(restored,cold.nativeCursor);
  assert.equal(readZcodeUsage(root,{environment:{},cursor:restored}).full,false);
  const warmed=second.scanZcode();
  // The persisted cursor makes the native scan incremental; the stored rows
  // come back from the history readback with the same content.
  assert.equal(warmed.rows.length,cold.rows.length);
  assert.equal(warmed.nativeCursor.stamp,cold.nativeCursor.stamp);
  assert.equal(warmed.nativeCursor.count,head.c);
});
