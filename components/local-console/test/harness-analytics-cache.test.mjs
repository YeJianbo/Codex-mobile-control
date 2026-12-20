import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {HarnessAnalytics} from '../src/harness-analytics.mjs';
import {ExternalUsage} from '../src/external-usage.mjs';
import {speedAnalytics} from '../src/external-usage-worker.mjs';
import {calendarRange} from '../src/analytics-core.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-cache-'));
const activityDir=path.join(root,'activity');
const project=path.join(root,'.claude','projects','p1');
fs.mkdirSync(project,{recursive:true});
// Anchor the fixture inside today's window even right after midnight.
const recent=new Date(Math.min(Date.now(),calendarRange('today',Date.now(),{}).since+60000)).toISOString();
const line=(id,name)=>JSON.stringify({type:'assistant',sessionId:'s1',timestamp:recent,message:{content:[{type:'tool_use',id,name,input:{file_path:'/x'}}]}});
fs.writeFileSync(path.join(project,'a1.jsonl'),line('t1','Read')+'\n');
const analytics=new HarnessAnalytics(activityDir,{home:root,environment:{}});
const version=source=>analytics.database().prepare('SELECT version FROM activity_state WHERE source=?').get(source)?.version;

test('unrelated source writes keep the aggregate cache; real changes invalidate',async()=>{
  const first=await analytics.activity('claude','today',{});
  assert.equal(first.totals.toolCalls,1);
  const second=await analytics.activity('claude','today',{});
  assert.equal(second,first,'an unchanged source must reuse the computed aggregate');
  // A real change for another source (rows + its version bump, like a scan
  // would write them) must not recompute claude.
  const writer=new DatabaseSync(path.join(activityDir,'harness-activity.sqlite'));
  try{
    const at=Date.now()/1000;
    writer.prepare('INSERT INTO files VALUES(?,?,?)').run('opencode','/other-source','meta');
    writer.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?,?,?)').run('opencode','/other-source','oc1','os',at,'Bash','command','[]');
    writer.prepare('INSERT INTO activity_state(source,version) VALUES(?,1) ON CONFLICT(source) DO UPDATE SET version=activity_state.version+1').run('opencode');
  }finally{writer.close();}
  const third=await analytics.activity('claude','today',{});
  assert.equal(third,first,'unrelated source activity must not recompute');
  assert.deepEqual(third.totals,first.totals);

  // A real addition for this source invalidates immediately and prunes the
  // superseded cache entries.
  fs.writeFileSync(path.join(project,'a2.jsonl'),line('t2','Write')+'\n');
  const claudeBefore=version('claude');
  await analytics.scan('claude');
  assert.equal(version('claude'),claudeBefore+1,'a scan that changed rows must bump the version');
  const fourth=await analytics.activity('claude','today',{});
  assert.notEqual(fourth,first);
  assert.equal(fourth.totals.toolCalls,2);
  const entries=[...analytics.summaries.values()].filter(item=>item.source==='claude');
  assert.equal(entries.length,1,'old-marker entries are pruned');

  // A modification (tool renamed) bumps again and the aggregate follows.
  fs.writeFileSync(path.join(project,'a1.jsonl'),line('t1','Edit')+'\n');
  await analytics.scan('claude');
  const fifth=await analytics.activity('claude','today',{});
  assert.equal(fifth.totals.toolCalls,2);
  assert.equal(fifth.tools.find(t=>t.name==='Edit').count,1);
  // Removing the call from the file deletes the indexed row and bumps again.
  fs.writeFileSync(path.join(project,'a2.jsonl'),JSON.stringify({type:'assistant',sessionId:'s1',timestamp:recent,message:{content:[]}})+'\n');
  await analytics.scan('claude');
  const sixth=await analytics.activity('claude','today',{});
  assert.equal(sixth.totals.toolCalls,1);
});

test('restart restores coverage and the version marker from the database',async()=>{
  const restored=new HarnessAnalytics(activityDir,{home:root,environment:{}});
  try{
    const result=await restored.activity('claude','today',{});
    assert.equal(result.totals.toolCalls,1);
    assert.equal(result.coverage.available,true);
    assert.equal(result.coverage.files,2);
  }finally{restored.close();}
});

test('switching ranges and bounds computes against the same marker',async()=>{
  const week=await analytics.activity('claude','week',{});
  assert.equal(week.totals.toolCalls,1);
  const bounded=await analytics.activity('claude','today',{from:new Date(Date.now()-60000).toISOString().slice(0,10)});
  assert.ok(bounded.since!==week.since||bounded.until!==week.until);
  const sameDay=await analytics.activity('claude','today',{});
  assert.equal(sameDay.totals.toolCalls,1);
});

test('speed caches over external-history invalidate per source',async()=>{
  const historyDir=path.join(root,'speed-history');
  const usage=new ExternalUsage(root,{dir:historyDir,environment:{},refreshMs:0});
  const cache=new Map(),{since,until}=calendarRange('year',Date.now(),{});
  const run=()=>speedAnalytics({directory:historyDir,source:'zcode',range:'year',bounds:{},filters:{},since,until,cache});
  const zrow=overrides=>({usageId:'z',model:'glm-4.6',sessionId:'s',time:Date.now()-1000,input:10,output:100,durationMs:2000,status:200,...overrides});
  usage.retain('zcode',[zrow({usageId:'z1'})]);
  const first=await run();
  assert.equal(first.totals.samples,1);
  assert.equal(await run(),first,'an idempotent source must reuse the speed aggregate');
  usage.retain('claude',[{usageId:'c1',model:'claude-x',sessionId:'c',time:Date.now()-1000,input:5,output:50,durationMs:1000}]);
  assert.equal(await run(),first,'another source refreshing must not recompute');
  usage.retain('zcode',[zrow({usageId:'z1',output:140}),zrow({usageId:'z2',output:60,durationMs:1000})]);
  const second=await run();
  assert.notEqual(second,first);
  assert.equal(second.totals.samples,2);
  assert.equal(second.totals.outputTokens,200);
  assert.equal([...cache.values()].length,1,'superseded speed entries are pruned');
});

// Sealed-day contract: rows older than the two-day active window live only in
// the persisted history. Deleting the raw transcript afterwards must not
// deduct them, a cold process must answer from the snapshot first, and a
// today append must become visible after the background refresh.
test('sealed old days survive raw deletion; today appends stay visible',async()=>{
  const home=path.join(root,'sealed-home'),dir=path.join(root,'sealed-analytics');
  const project=path.join(home,'.claude','projects','p1');
  fs.mkdirSync(project,{recursive:true});
  const day=86400000,now=Date.now();
  const cline=(id,ts,input)=>JSON.stringify({type:'assistant',timestamp:ts,sessionId:'sealed-s',requestRef:'r-'+id,uuid:'u-'+id,message:{id,model:'claude-x',usage:{input_tokens:input,output_tokens:1,cache_read_input_tokens:0,cache_creation_input_tokens:0},content:[]}});
  const oldFile=path.join(project,'old.jsonl'),todayFile=path.join(project,'today.jsonl');
  fs.writeFileSync(oldFile,cline('old1',new Date(now-3*day).toISOString(),100)+'\n');
  fs.writeFileSync(todayFile,cline('today1',new Date(now).toISOString(),10)+'\n');
  const bounds={from:new Date(now-4*day).toISOString().slice(0,10),to:new Date(now).toISOString().slice(0,10)};
  const first=new ExternalUsage(home,{dir,environment:{},refreshMs:0});
  const seeded=await first.records('claude');
  assert.equal(seeded.rows.length,2,'initial backfill retains old and today rows');
  // Raw old-day transcript deleted, today session appended to.
  fs.unlinkSync(oldFile);
  fs.appendFileSync(todayFile,cline('today2',new Date(now).toISOString(),1000)+'\n');
  const cold=new ExternalUsage(home,{dir,environment:{},refreshMs:0});
  const snapshot=await cold.summary('claude','year',bounds);
  assert.equal(snapshot.coverage.available,true,'cold start answers from the persisted snapshot');
  assert.notEqual(snapshot.freshness?.state,'building');
  assert.equal(snapshot.totals.input,110,'sealed old day is still counted after its raw file was deleted');
  await cold.backgroundRefreshes?.get('claude');
  const refreshed=await cold.summary('claude','year',bounds);
  assert.equal(refreshed.totals.input,1110,'today append becomes visible after the background refresh');
});

test('cold start with no snapshot answers building, not a fake zero',async()=>{
  const empty=new ExternalUsage(path.join(root,'empty-home'),{dir:path.join(root,'empty-analytics'),environment:{},refreshMs:0});
  const result=await empty.summary('pi','today',{});
  assert.equal(result.coverage.available,false);
  assert.equal(result.freshness?.state,'building');
  assert.equal(result.totals.input,0);
  await empty.backgroundRefreshes?.get('pi')?.catch(()=>{});
});

// The active-window start must reach the pi reader itself: a sealed pi file
// is skipped by mtime before any content is parsed, so corrupting its
// contents afterwards cannot change the totals.
test('pi reader does not re-read sealed old files',async()=>{
  const home=path.join(root,'sealed-pi-home'),dir=path.join(root,'sealed-pi-analytics');
  const sessionDir=path.join(home,'.pi','agent','sessions','project');
  fs.mkdirSync(sessionDir,{recursive:true});
  const day=86400000,now=Date.now();
  const entry=(id,ts,input)=>JSON.stringify({type:'message',id,timestamp:new Date(ts).toISOString(),message:{role:'assistant',model:'m1',provider:'p1',durationMs:1000,usage:{input,cacheRead:0,cacheWrite:0,output:1}}});
  const head=ts=>JSON.stringify({type:'session',id:'pi-sealed',timestamp:new Date(ts).toISOString()})+'\n';
  const oldFile=path.join(sessionDir,'old.jsonl'),todayFile=path.join(sessionDir,'today.jsonl');
  fs.writeFileSync(oldFile,head(now-3*day)+entry('o1',now-3*day,100)+'\n');
  fs.writeFileSync(todayFile,head(now)+entry('t1',now,10)+'\n');
  const bounds={from:new Date(now-4*day).toISOString().slice(0,10),to:new Date(now).toISOString().slice(0,10)};
  const env={PI_CODING_AGENT_DIR:path.join(home,'.pi','agent')};
  const first=new ExternalUsage(home,{dir,environment:env,refreshMs:0});
  await first.summary('pi','year',bounds);
  await first.backgroundRefreshes?.get('pi');
  assert.equal((await first.summary('pi','year',bounds)).totals.input,110,'first backfill retains old and today rows');
  fs.appendFileSync(oldFile,entry('o2',now-3*day,99999)+'\n');
  const oldDate=new Date(now-3*day);fs.utimesSync(oldFile,oldDate,oldDate);
  const cold=new ExternalUsage(home,{dir,environment:env,refreshMs:0});
  assert.equal((await cold.summary('pi','year',bounds)).totals.input,110);
  await cold.backgroundRefreshes?.get('pi');
  assert.equal((await cold.summary('pi','year',bounds)).totals.input,110,'sealed pi file content must not be re-read');
});

// ZCode's full-read branch must be window-filtered too: re-derived old rows
// (here with a changed value) can never overwrite a sealed day.
test('zcode full re-read never overwrites sealed days',async()=>{
  const home=path.join(root,'sealed-zcode-home'),dir=path.join(root,'sealed-zcode-analytics');
  const storage=path.join(root,'sealed-zcode-storage');
  fs.mkdirSync(path.join(storage,'db'),{recursive:true});
  const day=86400000,now=Date.now(),oldStarted=now-3*day;
  const db=new DatabaseSync(path.join(storage,'db','db.sqlite'));
  db.exec('CREATE TABLE model_usage(id TEXT,started_at INTEGER,completed_at INTEGER,model_id TEXT,input_tokens INTEGER,output_tokens INTEGER,session_id TEXT,status TEXT)');
  const ins=db.prepare('INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?)');
  ins.run('r-old',oldStarted,oldStarted+100,'m1',999,1,'zs','completed');
  ins.run('r-today',now,now+100,'m1',10,1,'zs','completed');
  db.close();
  const usage=new ExternalUsage(home,{dir,environment:{ZCODE_STORAGE_DIR:storage},refreshMs:0});
  const oldRow={usageId:JSON.stringify([1,'zs',oldStarted]),time:oldStarted,model:'m1',sessionId:'zs',input:100,output:1,requests:1,turns:0};
  const todayRow={usageId:JSON.stringify([2,'zs',now]),time:now,model:'m1',sessionId:'zs',input:10,output:1,requests:1,turns:0};
  usage.retain('zcode',[oldRow,todayRow]);
  const scanned=usage.scanZcode();
  assert.equal(scanned.rows.find(r=>r.usageId===oldRow.usageId)?.input,100,'sealed zcode day must not be overwritten by a full re-read');
  assert.equal(scanned.rows.find(r=>r.usageId===todayRow.usageId)?.input,10);
});
