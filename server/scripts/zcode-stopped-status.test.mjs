// ZCode records a user stop as a hidden interrupt_marker message, keeps
// last_outcome='interrupted' on the session row, and (when the stream was cut
// mid-turn) leaves the assistant row without time.completed. Only the marker row
// says when the stop happened, so the liveness heuristics are settled against it:
// a run that was stopped reports interrupted at once, while a turn started after
// that stop still reports running.
//
// The failure this guards: last_outcome only changes when a turn ends, so it
// described the *previous* turn for an entire run and every session resumed after
// a stop showed 已停止 on the phone until the next turn finished.
//
// This drives the real store against a fixture database rather than restating
// the rule, so a regression in sessionFromRow fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ZcodeNativeSessions} from '../src/services/zcodeNativeSessions.ts';
import {closeHistoryWorkers} from '../src/services/historyWorkers.ts';

const previousStorage=process.env.ZCODE_STORAGE_DIR,roots=[];

// The history worker pool is process-wide and cannot be reopened once closed, so
// it is shut down once for the whole file instead of after each test.
test.after(async()=>{
  await closeHistoryWorkers();
  if(previousStorage===undefined)delete process.env.ZCODE_STORAGE_DIR;
  else process.env.ZCODE_STORAGE_DIR=previousStorage;
  for(const root of roots)fs.rmSync(root,{recursive:true,force:true});
});

// message: {role,at,completed?,finish?,error?,marker?,text?}. `marker` inserts the
// hidden interrupt_marker row ZCode writes when a run is stopped.
function fixture(rows){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-status-'));
  fs.mkdirSync(path.join(root,'db'));
  const file=path.join(root,'db','db.sqlite'),db=new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
    CREATE TABLE session_target(session_id TEXT,status TEXT,active_run_last_seen_at INTEGER,target_id TEXT,objective TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE model_usage(session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER);`);
  const now=Date.now();
  for(const row of rows){
    db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,?)').run(row.id,'/project',row.title||row.id,'interactive',now-10000,now,row.outcome??null);
    db.prepare('INSERT INTO session_target VALUES(?,?,?,?,?,?,?,?,?,?)').run(row.id,row.target??'complete',row.seen??null,null,null,null,null,null,now,now);
    row.messages.forEach((message,index)=>{
      const at=now-(message.at??(row.messages.length-index)*1000);
      const data={role:message.role,time:message.completed?{created:at,completed:at}:{created:at},
        ...(message.finish?{finish:message.finish}:{}),...(message.error?{error:message.error}:{}),
        ...(message.marker?{semantics:{origin:'agent_runtime',kind:'system_reminder',source:'interrupt_marker',uiVisibility:'hidden',transcriptVisibility:'hidden'}}:{})};
      db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(`${row.id}-m${index}`,row.id,index+1,at,at,JSON.stringify(data));
      db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(`${row.id}-p${index}`,`${row.id}-m${index}`,row.id,0,at,at,
        JSON.stringify(message.marker?{type:'text',text:'[Request interrupted by user for tool use]',synthetic:true}:{type:'text',text:'内容'}));
    });
  }
  db.close();
  return {root,file};
}

async function statuses(rows){
  const {root,file}=fixture(rows);roots.push(root);
  // The store resolves its database from ZCODE_STORAGE_DIR and appends db/db.sqlite.
  process.env.ZCODE_STORAGE_DIR=root;
  const sessions=await new ZcodeNativeSessions(file).list();
  return new Map(sessions.map(session=>[session.thread.id,session.thread.status]));
}

test('a run stopped between turns reports interrupted once the marker lands',async()=>{
  const status=await statuses([{
    id:'sess_between',outcome:'interrupted',
    // The stop interrupts a run that was waiting on a tool result, so the newest
    // assistant row is complete while the marker row is the last write.
    messages:[{role:'user',at:4000},{role:'assistant',at:3000,completed:true,finish:'tool-calls'},{role:'user',at:1000,marker:true}],
  }]);
  assert.equal(status.get('zcode-sess_between'),'interrupted');
});

test('a run stopped mid-stream reports interrupted instead of running',async()=>{
  const status=await statuses([{
    id:'sess_cut',outcome:'interrupted',
    // The cut-off assistant row never received time.completed; only the marker
    // says the turn is over, and it must not wait out the two-minute window.
    messages:[{role:'user',at:3000},{role:'assistant',at:2000},{role:'user',at:1000,marker:true}],
  }]);
  assert.equal(status.get('zcode-sess_cut'),'interrupted');
});

test('a turn started after a stop reports running',async()=>{
  // Regression: the session row still carried the previous turn's 'interrupted',
  // which won over the live stream and pinned the phone to 已停止 for the run.
  const status=await statuses([{
    id:'sess_resumed',outcome:'interrupted',
    messages:[{role:'user',at:6000},{role:'assistant',at:5000},{role:'user',at:4000,marker:true},{role:'user',at:2000},{role:'assistant',at:1000}],
  }]);
  assert.equal(status.get('zcode-sess_resumed'),'running');
});

test('a run whose runtime was killed without a marker still reports the open turn as running',async()=>{
  // No interrupt_marker, no error row: the outcome came from a runtime that died,
  // so an assistant row still being written is the only trustworthy signal.
  const status=await statuses([{
    id:'sess_orphan',outcome:'interrupted',
    messages:[{role:'user',at:2000},{role:'assistant',at:1000}],
  }]);
  assert.equal(status.get('zcode-sess_orphan'),'running');
});

test('an unchanged metadata poll sends only the revision until a running status expires',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const {root}=fixture([{id:'sess_watch',messages:[{role:'user'},{role:'assistant'}]}]);
  roots.push(root);
  process.env.ZCODE_STORAGE_DIR=root;
  const sessions=new ZcodeNativeSessions();
  try{
    const initial=await sessions.metadataSnapshot();
    assert.equal(initial.sessions[0].thread.status,'running');
    assert.deepEqual(await sessions.metadataSnapshot(initial.revision),{revision:initial.revision});
    t.mock.timers.tick(120000);
    const expired=await sessions.metadataSnapshot(initial.revision);
    assert.notEqual(expired.revision,initial.revision);
    assert.equal(expired.sessions[0].thread.status,'idle');
  }finally{sessions.close();}
});

test('a genuinely streaming turn still reports running',async()=>{
  // A finished previous turn leaves last_outcome='completed' while the next
  // assistant row is still open; that must not be read as settled.
  const status=await statuses([{
    id:'sess_live',outcome:'completed',target:'active',seen:Date.now()-1000,
    messages:[{role:'user',at:2000},{role:'assistant',at:1000}],
  }]);
  assert.equal(status.get('zcode-sess_live'),'running');
});

test('an errored run reports error rather than running',async()=>{
  const status=await statuses([{
    id:'sess_failed',outcome:'error',
    messages:[{role:'user',at:2000},{role:'assistant',at:1000,completed:true,error:{message:'模型不可用'}}],
  }]);
  assert.equal(status.get('zcode-sess_failed'),'error');
});
