import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Analytics} from '../../components/local-console/src/analytics.mjs';
import {AnalyticsQueries} from '../../components/local-console/src/analytics-query-worker.mjs';
import {analyticsDb} from '../../components/local-console/src/analytics-db.mjs';
import {ExternalUsage} from '../../components/local-console/src/external-usage.mjs';
import {ExternalUsageIndexer} from '../../components/local-console/src/external-usage-worker.mjs';
import {AnalyticsLines} from '../../components/local-console/src/analytics-lines.mjs';
import {nativeSpeedDb} from '../../components/local-console/src/native-speed.mjs';

test('oversized log lines retain activity, tool and token fields and recover after malformed JSON',async()=>{
  const reader=new AnalyticsLines(17),timestamp='2026-11-09T10:00:00Z',padding='图\\"'.repeat(400000);
  const input=[
    {timestamp,type:'event_msg',payload:{type:'item_completed',item:{content:padding}}},
    {timestamp,type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'large-tool',arguments:JSON.stringify({cmd:'echo ok'}),output:padding}},
    {timestamp,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:100,cached_input_tokens:80,output_tokens:20}},unused:padding}},
  ].map(JSON.stringify).join('\n')+'\n{"broken":\n'+JSON.stringify({timestamp,type:'turn_context',payload:{model:'m1'}})+'\n';
  const bytes=Buffer.from(input),rows=[];
  for(let i=0;i<bytes.length;i+=65537)rows.push(...await reader.push(bytes.subarray(i,i+65537)));
  assert.equal(rows.length,5);assert.equal(rows[0].position,17);assert.equal(rows.at(-1).end,bytes.length+17);
  assert.equal(rows[0].record.payload.type,'item_completed');assert.equal(rows[0].record.payload.item,undefined);
  assert.equal(rows[1].record.payload.name,'exec_command');assert.equal(rows[1].record.payload.arguments,JSON.stringify({cmd:'echo ok'}));
  assert.equal(rows[2].record.payload.info.total_token_usage.input_tokens,100);
  assert(rows[3].error);assert.equal(rows[4].record.payload.model,'m1');
});

test('analytics backfills oversized plain and compressed rollouts without duplicating token totals',async()=>{
  const {zstdCompressSync}=await import('node:zlib');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'analytics-backfill-')),home=path.join(dir,'home'),cache=path.join(dir,'cache');
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true});
  const analytics=new Analytics(home,cache),timestamp='2026-11-09T10:00:00Z';
  try{
    for(const [id,compressed]of [['plain',false],['compressed',true]]){
      const rows=[{timestamp,type:'session_meta',payload:{id}},{timestamp,type:'event_msg',payload:{type:'item_completed',item:{content:'x'.repeat(2000000)}}},{timestamp,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:100,cached_input_tokens:80,output_tokens:20}}}}];
      const bytes=Buffer.from(rows.map(JSON.stringify).join('\n')+'\n');
      fs.writeFileSync(path.join(home,'sessions','rollout-'+id+'.jsonl'+(compressed?'.zst':'')),compressed?zstdCompressSync(bytes):bytes);
    }
    const run=async()=>{analytics.start();const deadline=Date.now()+15000;while(analytics.worker&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));assert(!analytics.worker,'index worker finished');assert(!analytics.progress.error,analytics.progress.error);};
    await run();
    assert.equal(analytics.db.prepare('SELECT sum(skipped) n FROM files').get().n,0);
    assert.equal(analytics.db.prepare("SELECT sum(input+output) n FROM token_usage WHERE kind='token'").get().n,240);
    // Model the old index's completed checkpoint with a skipped oversized row.
    for(const row of analytics.db.prepare('SELECT path,state FROM files').all()){
      const state=JSON.parse(row.state);delete state.lineVersion;state.skipped=1;
      analytics.db.prepare('UPDATE files SET state=?,skipped=1 WHERE path=?').run(JSON.stringify(state),row.path);
    }
    await run();
    assert.equal(analytics.db.prepare('SELECT sum(skipped) n FROM files').get().n,0);
    assert.equal(analytics.db.prepare("SELECT sum(input+output) n FROM token_usage WHERE kind='token'").get().n,240);
    assert.equal(analytics.db.prepare("SELECT count(*) n FROM events WHERE kind='activity'").get().n,2);
  }finally{analytics.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('activity-only query keeps distinct minutes, sessions and empty days from the full summary',()=>{
  const db=analyticsDb(':memory:');
  try{
    const put=db.prepare('INSERT INTO events(key,kind,time,session,input,output,category) VALUES(?,?,?,?,?,?,?)');
    const minute=Date.parse('2026-10-25T09:30:00');
    put.run('a','activity',minute,'one',0,0,null);
    put.run('b','activity',minute,'two',0,0,null);
    put.run('c','activity',minute+60000,'one',0,0,null);
    put.run('d','activity',Date.parse('2026-10-27T09:30:00'),'one',0,0,null);
    put.run('e','token',minute,'one',100,20,null);
    put.run('f','tool',minute,'one',0,0,'write');
    const analytics=Object.create(Analytics.prototype);
    Object.assign(analytics,{db,summaryCache:new Map(),progress:{running:false}});
    const bounds={from:'2026-10-25',to:'2026-10-27'};
    const full=analytics.summary('custom',{view:'sessions'},bounds);
    const activity=analytics.summary('custom',{view:'activity'},bounds);
    const project=result=>({totals:Object.fromEntries(['activeMinutes','activeDays','activeSessions'].map(key=>[key,result.totals[key]])),series:result.series.map(({date,activeMinutes,activeSessions})=>({date,activeMinutes,activeSessions}))});
    assert.deepEqual(project(activity),project(full));
    assert.deepEqual(activity.totals,{activeMinutes:3,activeDays:2,activeSessions:2});
    assert.equal(activity.series[1].activeMinutes,0);
    assert.equal(full.totals.toolCalls,1);
    assert.equal(full.totals.totalTokens,120);
  }finally{db.close();}
});

test('shared external worker routes concurrent summaries, refresh and per-request errors',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'statistics-loading-'));
  const names=['USERPROFILE','HOME','LOCALAPPDATA','APPDATA','DSH_HOME','HERMES_HOME','XDG_DATA_HOME'];
  const previous=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  const usage=new ExternalUsage(dir,{dir:path.join(dir,'analytics'),environment:{}});
  const now=Date.now();
  usage.retain('zcode',[{usageId:'saved',time:now,model:'example',sessionId:'session',input:100,output:20,requests:1,status:200,durationMs:1000}]);
  const indexer=new ExternalUsageIndexer(path.join(dir,'analytics'));
  try{
    for(const name of names)process.env[name]=dir;
    const first=indexer.summary('zcode','year');
    assert.equal(indexer.summary('zcode','year'),first,'identical pending requests share one query');
    // Eagerly initialize both lanes while their inherited home points at fixtures.
    const activity=indexer.analytics('zcode','year',{},'tools');
    assert.equal(indexer.analytics('zcode','year',{},'tools'),activity);
    assert.notEqual(indexer.activityWorker,indexer.worker);
    for(const name of names)if(previous[name]===undefined)delete process.env[name];else process.env[name]=previous[name];
    const refresh=indexer.start();
    assert.equal(indexer.start(),refresh);
    const [year,week]=await Promise.all([first,indexer.summary('zcode','week')]);
    assert.equal(year.totals.input,100);assert.equal(year.totals.output,20);
    assert.equal(week.totals.input,100);
    await assert.rejects(indexer.summary('invalid','year'),/统计来源无效/);
    assert.equal((await indexer.summary('zcode','year')).totals.output,20);
    assert.equal((await refresh).sources.zcode,true);
    const native=await indexer.analytics('zcode','year',{},'speed');
    assert.equal(native.harnesses.zcode.totals.averageTPS,20);
    assert.equal((await indexer.analytics('zcode','year',{},'tools')).harnesses.zcode.totals.toolCalls,0);
    await activity;
    await assert.rejects(indexer.analytics('invalid','year',{},'tools'),/统计来源无效/);
    assert.equal(indexer.progress.running,false);
  }finally{
    for(const name of names)if(previous[name]===undefined)delete process.env[name];else process.env[name]=previous[name];
    await indexer.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('off-thread aggregation preserves totals, shares reads and closes pending calls',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'statistics-query-worker-')),dir=path.join(home,'analytics');
  fs.mkdirSync(dir);const db=analyticsDb(path.join(dir,'activity.sqlite'));
  db.prepare('INSERT INTO events(key,kind,time,session,input,output) VALUES(?,?,?,?,?,?)').run('a','token',Date.now(),'one',123,45);
  db.close();
  const queries=new AnalyticsQueries(home,dir),direct=new Analytics(home,dir);
  try{
    const first=queries.summary('today',{view:'activity'});
    assert.equal(queries.summary('today',{view:'activity'}),first);
    const result=await first;
    assert.deepEqual(result.totals,direct.summary('today',{view:'activity'}).totals);
    const agy=await queries.agySummary('today',{});assert.equal(agy.totals.requests,0);
    const page=await queries.requestPage({range:'today',source:'codex'});assert.equal(page.rows.length,1);assert.equal(page.rows[0].totalTokens,168);
    const native=nativeSpeedDb(path.join(home,'native-speed.sqlite')),at=Date.now();
    native.prepare('INSERT INTO items(session,item,model,start_ms,end_ms,tokens,tier,effort,phase) VALUES(?,?,?,?,?,?,?,?,?)').run('native','one','example',at-1000,at,25,'fast','high','final_answer');
    const compact=await queries.nativeSpeedSummary('today',{},{},true);
    const speed=queries.nativeSpeedSummary('today',{},{});
    assert.equal(queries.nativeSpeedSummary('today',{},{}),speed);
    const initial=await speed;assert.equal(initial.totals.outputTokens,25);assert.equal(initial.groups[0].sessions[0].id,'native');
    assert.deepEqual(compact,{groups:initial.groups.map(({model,provider,outputTokens,durationMs})=>({model,provider,outputTokens,durationMs}))});
    assert.equal((await queries.nativeSpeedSession('native')).averageTPS,25);
    native.prepare('INSERT INTO items(session,item,model,start_ms,end_ms,tokens,tier,effort,phase) VALUES(?,?,?,?,?,?,?,?,?)').run('native','two','example',at-1000,at,50,'fast','high','final_answer');
    assert.equal((await queries.nativeSpeedSummary('today',{},{},true)).groups[0].outputTokens,75);
    assert.equal((await queries.nativeSpeedSummary('today',{},{})).totals.outputTokens,75,'a committed update invalidates the worker cache');native.close();
    assert.equal(queries.requests.size,0);
    const pending=queries.summary('week',{view:'tokens'});
    const rejected=assert.rejects(pending,/统计线程已退出/);
    await queries.close();await rejected;
    assert.equal(queries.requests.size,0);
  }finally{await queries.close();direct.close();fs.rmSync(home,{recursive:true,force:true});}
});

test('analytics cache survives thirty-second boundaries and invalidates on index commits',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'analytics-stable-cache-')),analytics=new Analytics(dir,dir),realNow=Date.now;
 let now=new Date(2026,10,9,12).getTime();Date.now=()=>now;
 try{
  analytics.db.prepare('INSERT INTO events(key,kind,time,session,tool,category) VALUES(?,?,?,?,?,?)').run('a','tool',now-1000,'s','read_file','read');
  const first=analytics.summary('week',{view:'tools'});now+=31000;
  assert.equal(analytics.summary('week',{view:'tools'}).tools,first.tools,'a clock bucket must not force an unchanged aggregate');
  analytics.db.prepare('INSERT INTO events(key,kind,time,session,input,output) VALUES(?,?,?,?,?,?)').run('tokens','token',now-1000,'s',100,10);
  assert.equal(analytics.summary('week',{view:'tools'}).tools,first.tools,'token updates do not invalidate unrelated tool aggregates');
  assert.equal(analytics.summary('week',{view:'changes'}).tools,first.tools,'tools and changes reuse the same aggregate');
  const writer=analyticsDb(analytics.file);writer.prepare('INSERT INTO events(key,kind,time,session,tool,category) VALUES(?,?,?,?,?,?)').run('b','tool',now-1000,'s','read_file','read');writer.close();
  assert.equal(analytics.summary('week',{view:'tools'}).tools[0].count,2);
  analytics.db.prepare('DELETE FROM events WHERE key=?').run('a');assert.equal(analytics.summary('week',{view:'tools'}).tools[0].count,1);
  analytics.db.prepare("UPDATE events SET tool='write_file',category='write' WHERE key='b'").run();
  assert.equal(analytics.summary('week',{view:'tools'}).tools[0].name,'write_file');
  assert.equal(analytics.summaryCache.size,1,'new revisions replace the same cached query');
 }finally{Date.now=realNow;analytics.close();fs.rmSync(dir,{recursive:true,force:true});}
});
