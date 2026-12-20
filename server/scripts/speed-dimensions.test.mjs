import test from 'node:test';
import assert from 'node:assert/strict';
import {tokenSpeedStats} from '../../components/local-console/src/token-speed.mjs';
import {nativeSpeedDb,nativeSpeedRow,nativeDimensionsAt,NativeSpeedService} from '../../components/local-console/src/native-speed.mjs';
import {RequestRecords} from '../../components/local-console/src/request-records.mjs';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {registerMobileStatistics} from '../dist/services/mobileStatistics.js';

test('speed groups keep Fast, reasoning effort and response phase distinct',()=>{
  const row={model:'gpt-6.1-sol',provider:'openai',status:200,outputTokens:100,durationMs:1000,tier:'fast',effort:'high',phase:'final_answer'};
  const stats=tokenSpeedStats([row,{...row,tier:'standard'},{...row,effort:'ultra'},{...row,phase:'commentary'}]);
  assert.equal(stats.groups.length,4);
  assert.equal(stats.totals.samples,4);
  assert.equal(stats.groups.filter(g=>g.tier==='fast'&&g.effort==='high'&&g.phase==='final_answer').length,1);
});

test('first text timing is not replaced by thinking or tool output timing',()=>{
  const row={model:'model',status:200,outputTokens:50,durationMs:1000,firstOutputMs:100,firstTextMs:700};
  const stats=tokenSpeedStats([row,{...row,firstTextMs:null}]);
  assert.equal(stats.totals.p50FirstOutputMs,100);
  assert.equal(stats.totals.p50FirstTextMs,700);
  assert.equal(stats.totals.firstTextSamples,1);
  assert.equal(stats.recent[1].firstTextMs,null);
});

test('native item timing and dimensions remain tied to the same turn',()=>{
  const events=new Map([['turn',[{time:1000,model:'model',tier:'fast',effort:'ultra'}]]]);
  const dimensions=nativeDimensionsAt(events,'turn',1200);
  assert.deepEqual(dimensions,{model:'model',tier:'fast',effort:'ultra'});
  assert.deepEqual(nativeDimensionsAt(events,'other',1200),{model:null,tier:null,effort:null});
  const row=nativeSpeedRow({thread_id:'thread',turn_id:'turn',item_id:'item',started_at_ms:1000,completed_at_ms:2000,item_json:JSON.stringify({text:'reply',phase:'final_answer'})},dimensions.model,()=>2,dimensions.tier,dimensions.effort);
  assert.equal(row.phase,'final_answer');assert.equal(row.effort,'ultra');assert.equal(row.tokens,2);
  assert.equal(nativeSpeedRow({started_at_ms:1000,completed_at_ms:1000},null,()=>{throw Error('Not a valid measurement')}).reason,'missing-stream-time');
});

test('speed cache migration only resets the derived index cursor',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'speed-dimensions-')),file=path.join(directory,'speed.sqlite');
  const old=new DatabaseSync(file);
  old.exec('CREATE TABLE items(session TEXT,item TEXT,turn_id TEXT,model TEXT,start_ms INTEGER,end_ms INTEGER,tokens INTEGER,characters INTEGER,reason TEXT,tier TEXT,PRIMARY KEY(session,item));CREATE TABLE cursors(session TEXT PRIMARY KEY,ordinal INTEGER);INSERT INTO items(session,item,tokens) VALUES(\'s\',\'i\',5);INSERT INTO cursors VALUES(\'s\',10)');old.close();
  const db=nativeSpeedDb(file);
  try{
    assert.deepEqual(db.prepare('PRAGMA table_info(items)').all().filter(c=>['effort','phase'].includes(c.name)).map(c=>c.name),['effort','phase']);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM cursors').get().n,0);
    assert.equal(db.prepare('SELECT tokens FROM items').get().tokens,5);
  }finally{db.close();for(const suffix of ['','-wal','-shm'])fs.rmSync(file+suffix,{force:true});fs.rmdirSync(directory);}
});

test('mobile speed API preserves effort, phase and first text timing',async()=>{
  const app=Fastify();
  registerMobileStatistics(app,{managementRequest:async()=>({totals:{p50FirstTextMs:700},groups:[{model:'model',tier:'fast',effort:'high',phase:'final_answer',samples:1,sessions:[]}],recent:[{model:'model',effort:'high',phase:'final_answer',firstTextMs:700}]})});
  try{
    const response=await app.inject('/api/mobile-management/statistics/speed?source=native&range=today');
    assert.equal(response.statusCode,200);const data=response.json();
    assert.equal(data.groups[0].effort,'high');assert.equal(data.groups[0].phase,'final_answer');
    assert.equal(data.totals.p50FirstTextMs,700);assert.equal(data.recent[0].firstTextMs,700);
  }finally{await app.close();}
});

test('session speed weights measured output time and isolates the selected session',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'session-speed-'));
  const native=new NativeSpeedService(directory,directory);
  try{
    const put=native.db.prepare('INSERT INTO items(session,item,start_ms,end_ms,tokens,reason,phase) VALUES(?,?,?,?,?,?,?)');
    put.run('s','a',1000,2000,100,null,null);
    put.run('s','b',3000,6000,900,null,'final_answer');
    put.run('s','thinking',1000,9000,10000,'reasoning-timing','reasoning');
    put.run('other','a',1000,2000,100000,null,null);
    const result=native.session('s');
    assert.equal(result.samples,2);assert.equal(result.averageTPS,250);assert.equal(result.outputTokens,1000);
    assert.equal(result.definition,'visible-text-estimate');
    assert.equal(native.session('unmeasured').averageTPS,null);
  }finally{native.close();fs.rmSync(directory,{recursive:true,force:true});}
});

test('targeted native refresh indexes continuation segments and fills their original turn dimensions',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-continuation-')),home=path.join(directory,'home'),cache=path.join(directory,'cache');
  fs.mkdirSync(home);fs.mkdirSync(path.join(cache,'analytics'),{recursive:true});
  const root='11111111-1111-4111-8111-111111111111',continued='22222222-2222-4222-8222-222222222222',other='33333333-3333-4333-8333-333333333333';
  const state=new DatabaseSync(path.join(home,'state_5.sqlite')),history=new DatabaseSync(path.join(home,'thread_history_1.sqlite')),analytics=new DatabaseSync(path.join(cache,'analytics/activity.sqlite'));
  state.exec('CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,model_provider TEXT,updated_at INTEGER,rollout_path TEXT)');
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(root,'parent',directory,'openai',1,`rollout-2026-11-01T00-00-00-${root}_${continued}.jsonl`);
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(other,'unrelated',directory,'openai',1,`rollout-2026-11-01T00-00-00-${other}.jsonl`);
  history.exec('CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,item_type TEXT,item_json TEXT,started_at_ms INTEGER,completed_at_ms INTEGER,updated_at_ordinal INTEGER)');
  const insert=history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  insert.run(root,'first','first','agentMessage',JSON.stringify({text:'hello'}),1000,2000,1);
  insert.run(continued,'second','second','agentMessage',JSON.stringify({text:'hello world'}),2000,3000,1);
  insert.run(other,'unrelated','unrelated','agentMessage',JSON.stringify({text:'hello'}),1000,2000,1);
  insert.run('orphan','orphan','orphan','agentMessage',JSON.stringify({text:'hello'}),1000,2000,1);
  analytics.exec('CREATE TABLE events(key TEXT PRIMARY KEY,time INTEGER,session TEXT,kind TEXT,model TEXT,tier TEXT,effort TEXT)');
  const event=analytics.prepare("INSERT INTO events VALUES(?,?,?,'token','model','fast','high')");
  event.run('token:first:usage',2000,root);event.run('token:second:usage',3000,root);
  const native=new NativeSpeedService(home,cache);
  // This row was indexed by the incomplete implementation, under the continued
  // id but with no model. Filling dimensions must not require a full rebuild.
  native.db.prepare('INSERT INTO items(session,item,turn_id,start_ms,end_ms,tokens) VALUES(?,?,?,?,?,?)').run(continued,'second','second',2000,3000,2);
  native.db.prepare('INSERT INTO cursors VALUES(?,1)').run(continued);native.db.prepare('INSERT INTO reasoning_cursors VALUES(?,1)').run(continued);
  const refresh=async(session)=>{native.start(true,session);const until=Date.now()+15000;while(native.worker&&Date.now()<until)await new Promise(r=>setTimeout(r,20));assert.equal(native.worker,null,'worker finished');assert.equal(native.progress.error,undefined);};
  try{
    await refresh(root);
    assert.equal(native.session(root).samples,2);assert.equal(native.session(continued).samples,2);
    assert.equal(native.session(other).samples,0);
    assert.equal(native.db.prepare('SELECT model FROM items WHERE session=?').get(continued).model,'model');
    assert.equal(native.db.prepare('SELECT title FROM sessions WHERE id=?').get(continued).title,'parent');
    insert.run(continued,'third','third','agentMessage',JSON.stringify({text:'new answer'}),4000,5000,2);event.run('token:third:usage',5000,root);
    await refresh(root);
    assert.equal(native.session(root).samples,3);assert.equal(native.progress.items,1,'only the appended item is tokenized');
    await refresh();
    assert.equal(native.session(root).samples,3,'unrelated history stays outside the continuation family');
    assert.equal(native.session('orphan').samples,1,'history-only threads are still discovered by a full refresh');
  }finally{native.close();state.close();history.close();analytics.close();fs.rmSync(directory,{recursive:true,force:true});}
});

test('external session speed excludes failed, pending and aggregate usage records',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'external-session-speed-'));fs.mkdirSync(path.join(directory,'analytics'));
  const db=new DatabaseSync(path.join(directory,'analytics','external-history.sqlite'));
  try{
    db.exec('CREATE TABLE usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id))');
    const put=db.prepare('INSERT INTO usage VALUES(?,?,?,?)');
    for(const [i,row] of [
      {sessionId:'s',output:100,durationMs:1000,status:200},
      {sessionId:'s',output:900,durationMs:3000,status:200},
      {sessionId:'s',output:10000,durationMs:10,status:500},
      {sessionId:'s',output:10000,durationMs:10,status:null},
      {sessionId:'s',output:10000,durationMs:10,status:200,requests:2},
      {sessionId:'other',output:10000,durationMs:10,status:200},
    ].entries())put.run('zcode',String(i),i,JSON.stringify({requests:1,time:i,...row}));
    const records=new RequestRecords({directory});
    const result=records.sessionSpeed('zcode','s');
    assert.equal(result.samples,2);assert.equal(result.averageTPS,250);assert.equal(result.outputTokens,1000);
    assert.equal(records.sessionSpeed('zcode','unmeasured').averageTPS,null);
  }finally{db.close();fs.rmSync(directory,{recursive:true,force:true});}
});
