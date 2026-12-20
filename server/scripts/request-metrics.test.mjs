import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {generationTiming} from '../../components/local-console/src/agy-protobuf.mjs';
import {glmQuote,museQuote,harnessSummary} from '../../components/local-console/src/harness-usage.mjs';
import {nativeSpeedDb} from '../../components/local-console/src/native-speed.mjs';
import {analyticsDb} from '../../components/local-console/src/analytics-db.mjs';
import {RequestRecords,requestRecord} from '../../components/local-console/src/request-records.mjs';
import {readOpenCodeUsage,projectOpenCodeV2} from '../../components/local-console/src/opencode-usage.mjs';
import {ExternalUsage} from '../../components/local-console/src/external-usage.mjs';

test('GLM 5.3 shared quote counts cached input once and keeps recorded charges',()=>{
  const row={time:10,model:'zai/glm-5.3',input:1e6,cacheRead:2e5,output:1e5,requests:1,sessionId:'s'};
  assert.equal(glmQuote(row).usd,1.612);
  assert.equal(requestRecord(row,{id:'r',source:'zcode'}).cost.usd,1.612);
  assert.equal(harnessSummary('zcode',[row],{since:0,until:20},{}).cost.usd,1.612);
  assert.equal(harnessSummary('zcode',[{...row,cost:{usd:.25,basis:'provider_reported'}}],{since:0,until:20},{}).cost.usd,.25);
  assert.equal(glmQuote({...row,model:'glm-5.3-flash'}).usd,.176);
  assert.equal(glmQuote({...row,cacheRead:2e6}),null);
});

// Muse prices per family, and its contributor mirrors are genuinely free rather
// than merely unpriced, so a quote has to tell $0 apart from "no price known".
test('Muse quotes price every family and keep free mirrors at zero',()=>{
  const row={time:10,model:'opencode::meta/muse-spark-1.3',input:1e6,cacheRead:2e5,output:1e5,requests:1,sessionId:'s'};
  assert.equal(museQuote(row).usd,1.455);
  assert.equal(museQuote({...row,model:'opencode-go/muse-spark-1.2-contributor'}).usd,.1004);
  assert.equal(museQuote({...row,model:'meta/muse-ember-1.0'}).usd,.1308);
  const free=museQuote({...row,model:'opencode/muse-spark-1.3-contributor-free'});
  assert.deepEqual([free.usd,free.free],[0,true]);
  assert.equal(museQuote({...row,model:'meta/muse-spark-9.9'}),null);
  assert.equal(requestRecord(row,{id:'r',source:'zcode'}).cost.usd,1.455);
  assert.equal(harnessSummary('zcode',[row],{since:0,until:20},{}).cost.usd,1.455);
  assert.equal(harnessSummary('zcode',[{...row,cost:{usd:.25,basis:'provider_reported'}}],{since:0,until:20},{}).cost.usd,.25);
});

test('AGY native duration combines first-token waiting and streaming, without inventing missing fields',()=>{
  // Field 11: 2 seconds; field 12: 3 seconds.
  assert.deepEqual(generationTiming(Buffer.from([90,2,8,2,98,2,8,3])),{firstOutputMs:2000,streamingDurationMs:3000,durationMs:5000});
  assert.equal(generationTiming(Buffer.from([90,2,8,2])).durationMs,null);
});

test('Codex request speed uses matching visible tokens and rejects ambiguous neighboring requests',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'request-metrics-'));fs.mkdirSync(path.join(directory,'analytics'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const now=Date.now(),db=analyticsDb(path.join(directory,'analytics/activity.sqlite')),speed=nativeSpeedDb(path.join(directory,'native-speed.sqlite'));
  db.prepare("INSERT INTO events(key,kind,time,session,input,cached,output,model) VALUES(?,'token',?,'s',100,50,200,'gpt-6.1-sol')").run('token:turn:stamp:usage',now-100);
  speed.prepare("INSERT INTO items(session,item,turn_id,model,start_ms,end_ms,tokens) VALUES('s','item','turn','gpt-6.1-sol',?,?,20)").run(now-1100,now-100);
  const records=new RequestRecords({directory,usage:{journal:()=>({db:{prepare:()=>({all:()=>[]})}})},now:()=>now,refresh:async()=>{}});
  const row=records.read({range:'today',source:'codex'}).rows[0];
  assert.equal(row.averageTPS,20);assert.equal(row.outputTokens,200);assert.equal(row.timingBasis,'visible-text-estimate');
  speed.prepare("INSERT INTO items(session,item,turn_id,model,start_ms,end_ms,reason,phase) VALUES('s','thought','turn','gpt-6.1-sol',?,?,'reasoning-timing','reasoning')").run(now-2100,now-1100);
  const reasoning=records.read({range:'today',source:'codex'}).rows[0];
  assert.equal(reasoning.averageTPS,100);assert.equal(reasoning.timingBasis,'model-output-estimate');
  db.prepare("INSERT INTO events(key,kind,time,session,input,cached,output,model) VALUES(?,'token',?,'s',100,50,200,'gpt-6.1-sol')").run('token:turn:other:usage',now-100);
  assert(records.read({range:'today',source:'codex'}).rows.every(row=>row.averageTPS===null));
  db.close();speed.close();
});

test('OpenCode pairs each step start and finish so tool time cannot leak into another request',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-metrics-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const db=new DatabaseSync(path.join(directory,'opencode.db'));
  db.exec('CREATE TABLE session(id TEXT,time_created INTEGER);CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT)');
  db.prepare('INSERT INTO session VALUES(?,?)').run('s',1000);
  db.prepare('INSERT INTO message VALUES(?,?,?,?)').run('m','s',1000,JSON.stringify({role:'assistant',time:{created:1000,completed:12000},modelID:'glm-5.3',providerID:'zai'}));
  const put=(id,at,data)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?)').run(id,'m','s',at,at,JSON.stringify(data));
  const usage={input:100,output:20};
  put('a',1000,{type:'step-start'});put('b',2000,{type:'step-finish',tokens:usage,cost:0});
  put('c',10000,{type:'step-start'});put('d',12000,{type:'step-finish',tokens:usage,cost:0});db.close();
  const result=readOpenCodeUsage(directory).rows;
  assert.deepEqual(result.map(row=>row.durationMs),[1000,2000]);
  assert.deepEqual(result.map(row=>requestRecord(row,{source:'opencode'}).averageTPS),[20,10]);
});

test('OpenCode streams a projection larger than one frame and rejects a partial snapshot',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-stream-'));
  const db=new DatabaseSync(path.join(directory,'opencode.db'));
  t.after(()=>{db.close();fs.rmSync(directory,{recursive:true,force:true,maxRetries:5});});
  db.exec("CREATE TABLE session(id TEXT,time_created INTEGER);CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);INSERT INTO session VALUES('s',1000)");
  const initial=await projectOpenCodeV2(directory);
  if(!initial)return t.skip('standalone console without gateway');
  assert.deepEqual(initial.sessions,[{id:'s',time_created:1000}]);
  db.exec("CREATE TABLE session_v2(id TEXT,time_created INTEGER);CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);INSERT INTO session_v2 VALUES('v2',1000)");
  const put=db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)');
  const data=JSON.stringify({model:{id:'m'.repeat(8192)},tokens:{input:100,output:20},content:[{type:'text',text:'private'}]});
  db.exec('BEGIN');
  for(let i=0;i<2048;i++)put.run('a'+i,'v2','assistant',i,2000,3000,data);
  db.exec('COMMIT');
  const page=await projectOpenCodeV2(directory);
  assert.equal(page.current.length,2048);
  assert.equal(page.current.at(-1).id,'a2047');
  assert.equal(page.content.length,2048);
  assert(!('text' in page.content[0]));
  // Fail after several chunks. A partial result cannot replace a good snapshot.
  put.run('bad','v2','assistant',2048,Buffer.from('invalid'),3000,data);
  await assert.rejects(projectOpenCodeV2(directory),/OpenCode/);
});

test('OpenCode cold usage restores the indexed snapshot and refreshes changed native data',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-retained-'));
 const home=path.join(directory,'opencode'),dir=path.join(directory,'analytics');fs.mkdirSync(home);
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const db=new DatabaseSync(path.join(home,'opencode.db')),at=Date.now()-30;
 try{
  db.exec('CREATE TABLE session_v2(id TEXT,time_created INTEGER); CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT)');
  db.prepare('INSERT INTO session_v2 VALUES(?,?)').run('s',at-1000);
  const put=(id,seq,output)=>db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run(id,'s','assistant',seq,at,at,JSON.stringify({model:{id:'model',providerID:'provider'},time:{created:at,completed:at+1},tokens:{input:10,output},finish:'stop'}));
  put('a',0,3);
  const options={dir,environment:{XDG_DATA_HOME:directory}},initial=new ExternalUsage(directory,options);
  const baseline=await initial.summary('opencode','year');assert.equal(baseline.totals.output,3);
  const restarted=new ExternalUsage(directory,options),original=restarted.readOpenCodeSnapshot.bind(restarted);
  let scans=0;restarted.readOpenCodeSnapshot=(...args)=>{scans++;return original(...args);};
  const restored=await restarted.summary('opencode','year');
  assert.equal(scans,0);assert.deepEqual(restored.totals,baseline.totals);assert.deepEqual(restored.coverage,baseline.coverage);
  put('b',1,4);
  const stale=await restarted.summary('opencode','year');
  assert.equal(stale.freshness.stale,true);assert.equal(scans,0);assert.equal(stale.totals.output,3);
  await restarted.backgroundRefreshes.get('opencode');
  const updated=await restarted.summary('opencode','year');
  assert.equal(scans,1);assert.equal(updated.freshness.stale,false);assert.equal(updated.totals.output,7);
  const reopened=new ExternalUsage(directory,options);
  reopened.retain('opencode',[{usageId:'external-newer-write',time:at,model:'other',requests:1}]);
  assert.equal(reopened.restoreOpenCodeSnapshot(),null,'a newer retained index cannot be paired with older coverage');
 }finally{db.close();}
});

test('OpenCode v2 meters embedded and extracted content without legacy tables or fake zero requests',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-v2-metrics-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const db=new DatabaseSync(path.join(directory,'opencode.db'));
  db.exec('CREATE TABLE session_v2(id TEXT,time_created INTEGER);CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT)');
  db.prepare('INSERT INTO session_v2 VALUES(?,?)').run('s',1000);
  const put=(id,type,seq,created,data)=>db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run(id,'s',type,seq,created,created,JSON.stringify(data));
  put('u','user',0,1000,{});
  const tool={type:'tool',id:'tool1',name:'shell',state:{input:{command:'secret'},content:[]},time:{created:6000,completed:9000}};
  put('a','assistant',1,2000,{model:{id:'glm-5.3-flash-free',providerID:'opencode',variant:'max'},time:{created:2000,streamed:6000,completed:10000},tokens:{input:100,output:20,reasoning:10,cache:{read:200,write:5}},cost:0,finish:'tool-calls',content:[{type:'reasoning',time:{created:3000,completed:4000}},tool]});
  db.prepare('INSERT INTO session_part VALUES(?,?,?,?,?,?)').run('a','s',1,6000,9000,JSON.stringify(tool));
  put('b','assistant',2,11000,{model:{id:'glm-5.3-flash-free',providerID:'opencode'},time:{created:11000,completed:12000},tokens:{input:20,output:10},cost:0,finish:'stop'});
  put('failed','assistant',3,13000,{model:{id:'glm-5.3-flash-free',providerID:'opencode'},finish:'error',error:{type:'provider.free-limit',status:429},time:{created:13000,completed:14000}});
  put('pending','assistant',4,15000,{tokens:{input:0,output:0},cost:0});db.close();
  const result=readOpenCodeUsage(directory),row=result.rows.find(r=>r.nativeMessageId==='a');
  assert.equal(result.rows.length,3);assert.equal(result.coverage.v2Records,3);
  assert.deepEqual([row.input,row.output,row.cacheRead,row.cacheWrite,row.reasoning,row.effort],[305,30,200,5,10,'max']);
  assert.equal(row.durationMs,4000);assert.equal(row.firstOutputMs,1000);assert.equal(row.firstTextMs,null);assert.equal(row.cost.usd,0);
  assert.equal(result.rows.reduce((n,r)=>n+r.turns,0),1);assert.equal(result.events.filter(e=>e.kind==='tool').length,1);
  assert.equal(result.events.find(e=>e.kind==='tool').category,'command');
  const failed=requestRecord(result.rows.find(r=>r.nativeMessageId==='failed'),{source:'opencode'});
  assert.equal(failed.failed,true);assert.equal(failed.status,429);assert.equal(failed.inputTokens,null);assert.equal(failed.outputTokens,null);
  assert(!JSON.stringify(result).includes('secret'));
});

test('OpenCode mixed versions keep legacy call identity and never count migrated messages twice',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'opencode-migration-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const db=new DatabaseSync(path.join(directory,'opencode.db'));
  db.exec('CREATE TABLE session(id TEXT,time_created INTEGER);CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);CREATE TABLE session_v2(id TEXT,time_created INTEGER);CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT)');
  db.exec("INSERT INTO session VALUES('s',1000);INSERT INTO session_v2 VALUES('s',1000)");
  const tokens={input:100,output:20};
  db.prepare('INSERT INTO message VALUES(?,?,?,?)').run('m','s',2000,JSON.stringify({role:'assistant',time:{created:2000,completed:3000},modelID:'m',tokens}));
  db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?)').run('p','m','s',3000,3000,JSON.stringify({type:'step-finish',tokens,cost:0}));
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('m','s','assistant',0,2000,3000,JSON.stringify({time:{created:2000,completed:3000},model:{id:'m'},tokens,cost:0,finish:'stop'}));db.close();
  const result=readOpenCodeUsage(directory);
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].measurement,'step');assert.equal(result.coverage.v2Records,0);
  assert.equal(JSON.parse(result.rows[0].usageId).at(-1),'p');
});

test('Codex request timings find continuation items without taking another thread timing',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'request-continuation-'));fs.mkdirSync(path.join(directory,'analytics'));
  const root='11111111-1111-4111-8111-111111111111',continued='22222222-2222-4222-8222-222222222222';
  const state=new DatabaseSync(path.join(directory,'state_5.sqlite')),db=analyticsDb(path.join(directory,'analytics/activity.sqlite')),speed=nativeSpeedDb(path.join(directory,'native-speed.sqlite')),now=Date.now();
  try{
    state.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT)');
    state.prepare('INSERT INTO threads VALUES(?,?)').run(root,`rollout-2026-11-01T00-00-00-${root}_${continued}.jsonl`);
    db.prepare("INSERT INTO events(key,kind,time,session,input,cached,output,model) VALUES(?,'token',?,?,100,50,200,'model')").run('token:turn:usage',now-100,root);
    const put=speed.prepare("INSERT INTO items(session,item,turn_id,model,start_ms,end_ms,tokens) VALUES(?,?,'turn','model',?,?,?)");
    put.run(continued,'answer',now-1100,now-100,20);put.run('unrelated','answer',now-101,now-100,10000);
    const records=new RequestRecords({directory,home:directory,usage:{journal:()=>({db:{prepare:()=>({all:()=>[]})}})},now:()=>now,refresh:async()=>{}});
    const result=records.read({range:'today',source:'codex'});
    assert.equal(result.rows.length,1);assert.equal(result.rows[0].durationMs,1000);assert.equal(result.rows[0].averageTPS,20);
  }finally{state.close();db.close();speed.close();fs.rmSync(directory,{recursive:true,force:true});}
});
