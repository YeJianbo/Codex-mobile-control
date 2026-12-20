import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {watchZcodeSessions,zcodeNativeSessions,ZcodeNativeSessions,readZcodeNativeMetadata,readCache,readZcodeNativeEvents,zcodeNativeChangeKey} from '../src/services/zcodeNativeSessions.ts';
import {zcodeRecoveryInputPrefix,zcodeRecoveryPrompt} from '../src/services/zcodeRecovery.ts';
import {mergeZcodeThreadEvents} from '../src/services/mobileHistory.ts';
import {closeHistoryWorkers,historyWorkerStatus} from '../src/services/historyWorkers.ts';
import {SessionManager} from '../src/services/sessionManager.ts';
import {readCodexConversationPreview} from '../src/services/codexSessions.ts';
import {rustDiagnostics} from '../src/services/rustTransport.ts';
async function nativeEventsFixture({messages,parts,sessionId='native',threadId='thread',status='completed',timeCreated=1000,timeUpdated=1010}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-native-events-')),previous=process.env.ZCODE_STORAGE_DIR;
  process.env.ZCODE_STORAGE_DIR=root;fs.mkdirSync(path.join(root,'db'),{recursive:true});
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  try{
    db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,time_created INTEGER,time_updated INTEGER,time_deleted INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);`);
    db.prepare('INSERT INTO session(id,time_created,time_updated,time_deleted) VALUES(?,?,?,NULL)').run(sessionId,timeCreated,timeUpdated);
    const insertMessage=db.prepare('INSERT INTO message(id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?)');
    messages.forEach((row,index)=>insertMessage.run(row.id,row.session_id??sessionId,typeof row.sequence==='number'?row.sequence:index+1,row.time_created,row.time_updated??row.time_created,typeof row.data==='string'?row.data:JSON.stringify(row.data)));
    const partSequence=new Map(),insertPart=db.prepare('INSERT INTO part(id,message_id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)');
    for(const row of parts){
      let sequence=row.sequence;
      if(typeof sequence!=='number'){sequence=partSequence.get(row.message_id)??0;partSequence.set(row.message_id,sequence+1);}
      insertPart.run(row.id,row.message_id,row.session_id??sessionId,sequence,row.time_created,row.time_updated??row.time_created,typeof row.data==='string'?row.data:JSON.stringify(row.data));
    }
    db.close();
    return (await readZcodeNativeEvents(sessionId,threadId,status)).events??[];
  }finally{
    try{db.close();}catch{}
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
}
test('multi-step turns keep the whole last text-bearing step as the answer',async()=>{
 // 审查 #8：轮内最后一条 delta 即答案的旧规则，会在"步骤以纯工具收尾"和
 // "答案步骤含多段文本"两种流里标错 phase。按步骤推导后两种都应正确。
 const now=Date.now();
 const mk=(id,role,seq,data)=>({id,session_id:'s',sequence:seq,time_created:now+seq,time_updated:now+seq,data:JSON.stringify({role,time:{created:now+seq},...data})});
 const pk=(id,parent,seq,data)=>({id,message_id:parent,session_id:'s',sequence:seq,time_created:now+seq,time_updated:now+seq,data:JSON.stringify(data)});
 const messages=[
   mk('u1','user',1,{text:'多步任务'}),
   mk('a1','assistant',2,{}),
   mk('a2','assistant',4,{}),
   mk('a3','assistant',5,{}),
 ];
 const parts=[
   pk('a1-t1','a1',0,{type:'text',text:'中间汇报一'}),
   pk('a1-t2','a1',1,{type:'text',text:'中间汇报二'}),
   pk('a1-tool','a1',2,{type:'tool',tool:'Bash',state:{status:'completed',input:'ls'}}),
   pk('a2-t1','a2',0,{type:'text',text:'最终答案'}),
   pk('a3-tool','a3',0,{type:'tool',tool:'Bash',state:{status:'completed',input:'cleanup'}}),
 ];
 const events=await nativeEventsFixture({messages,parts,sessionId:'s',threadId:'zcode-fixture',timeCreated:now,timeUpdated:now+10});
 const deltas=events.filter(event=>event.type==='message.delta');
 assert.deepEqual(deltas.map(event=>event.itemId),['a1-t1','a1-t2','a2-t1']);
 assert.equal(deltas.find(event=>event.itemId==='a1-t1').phase,'commentary');
 assert.equal(deltas.find(event=>event.itemId==='a1-t2').phase,'commentary');
 assert.equal(deltas.find(event=>event.itemId==='a2-t1').phase,undefined,'答案步骤的全部文本都是答案');
 const completed=events.find(event=>event.type==='turn.completed');
 assert.equal(completed.status,'completed');
});

test('activity detail ids decode only their owning turns',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-detail-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;fs.mkdirSync(path.join(root,'db'));
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);`);
  const now=Date.now(),native='sess_detail',thread='zcode-'+native;
  db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,?)').run(native,'/project','定向详情','interactive',now,now+10,'completed');
  const message=(key,role,sequence,extra={})=>db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(key,native,sequence,now+sequence,now+sequence,JSON.stringify({role,time:{created:now+sequence},...extra}));
  const part=(key,parent,sequence,data)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(key,parent,native,sequence,now+sequence,now+sequence,JSON.stringify(data));
  message('u1','user',1,{});part('u1-text','u1',0,{type:'text',text:'第一个问题'});
  message('a1','assistant',2,{time:{created:now+2,completed:now+3}});part('r1','a1',0,{type:'reasoning',text:'先检查文件'});part('t1','a1',1,{type:'tool',tool:'Read',state:{status:'completed',input:{path:'a.txt'},output:'ok'}});
  message('u2','user',3,{});part('u2-text','u2',0,{type:'text',text:'第二个问题'});
  message('a2','assistant',4,{time:{created:now+4,completed:now+5}});part('t2','a2',0,{type:'tool',tool:'Bash',state:{status:'error',input:'bad',error:'失败'}});
  try{
    const full=(await readZcodeNativeEvents(native,thread,'completed')).events??[];
    const ids=full.filter(event=>['reasoning.summary','tool.started','tool.output','tool.completed'].includes(event.type)).map(event=>event.eventId);
    assert.ok(ids.length>=5);
    const index=new ZcodeNativeSessions();
    index.read=async()=>{throw Error('targeted read must not fall back to the full transcript');};
    const got=await index.readEventsByIds(thread,native,'completed',ids);
    const byId=new Map(full.map(event=>[event.eventId,event]));
    assert.deepEqual(got,ids.map(id=>byId.get(id)));
    index.close();
  }finally{
    db.close();
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('a desktop-side model switch updates the reported session model until a newer input',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-model-change-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;fs.mkdirSync(path.join(root,'db'));
 const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
 db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
    CREATE TABLE session_target(session_id TEXT,status TEXT,active_run_last_seen_at INTEGER,target_id TEXT,objective TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE session_entry(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE model_usage(session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER);
   CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
   CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);`);
 const now=Date.now(),native='sess_switch';
 db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','切换会话','interactive',now,now);
 // The index derives the session model from the runtime/model_selection entry
 // (updated in place per switch), not from a per-session timeline subquery.
 db.prepare('INSERT INTO session_entry VALUES(?,?,?,?,?,?)').run('entry-1',native,'runtime/model_selection',now+3,now+3,
   JSON.stringify({modelSelection:{providerId:'account:bigmodel-start-plan',modelId:'GLM-5.3-Flash',options:{reasoningLevel:'max'}}}));
 const message=(key,role,sequence,data)=>db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(key,native,sequence,now+sequence,now+sequence,JSON.stringify({role,time:{created:now+sequence},...data}));
 const part=(key,parent,sequence,data)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(key,parent,native,sequence,now+sequence,now+sequence,JSON.stringify(data));
 message('u1','user',1,{modelSelection:{providerId:'new-provider-2',modelId:'ecnu-max',options:{reasoningLevel:'max'}}});
 part('p1','u1',0,{type:'text',text:'原始输入'});
 message('a1','assistant',2,{finish:'stop'});
 part('p2','a1',0,{type:'text',text:'回答'});
 // The desktop picker switch records a timeline event after that input.
 message('tl','user',3,{synthetic:true,semantics:{kind:'timeline_event'}});
 part('tl-part','tl',3,{type:'timeline',timelineType:'model_change',fromModelSelection:{providerId:'new-provider-2',modelId:'ecnu-max'},toModelSelection:{providerId:'account:bigmodel-start-plan',modelId:'GLM-5.3-Flash',options:{reasoningLevel:'max'}}});
 let index;
 try{
   index=new ZcodeNativeSessions();
      const session=await index.find('zcode-'+native,native);
   assert.equal(session.model,'zcode::account%3Abigmodel-start-plan/GLM-5.3-Flash');
   assert.equal(session.effort,'max');
   const events=(await readZcodeNativeEvents(native,'zcode-'+native,'idle')).events??[];
   const changed=events.find(e=>e.type==='model.changed');
   assert.equal(changed.toModelRef,'zcode::account%3Abigmodel-start-plan/GLM-5.3-Flash');
   assert.equal(changed.toEffort,'max');
   // A newer input carrying its own selection wins again.
   message('u2','user',4,{modelSelection:{providerId:'new-provider-2',modelId:'ecnu-max',options:{reasoningLevel:'high'}}});
   part('p3','u2',0,{type:'text',text:'手机输入'});
   db.prepare('UPDATE session SET time_updated=? WHERE id=?').run(now+40,native);
   const after=await index.find('zcode-'+native,native);
   assert.equal(after.model,'zcode::new-provider-2/ecnu-max');
   assert.equal(after.effort,'high');
 }finally{
   index.close();db.close();
   if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
   if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
   fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
 }
});


test('discarded attempts and automatic continuation remain one logical ZCode turn',async()=>{
 const messages=[],parts=[];
 const add=(id,turn,role,finish,text,extra={})=>{
  const at=1000+messages.length;
  messages.push({id,time_created:at,time_updated:at,data:JSON.stringify({role,anchor:{turnId:turn},time:{created:at,...(finish?{completed:at+1}:{})},finish,...extra})});
  if(text)parts.push({id:id+':text',message_id:id,time_created:at,time_updated:at,data:JSON.stringify({type:'text',text})});
 };
 add('u','t1','user',null,'original');
 add('a1','t1','assistant','tool-calls','checking');
 parts.push({id:'tool-part',message_id:'a1',time_created:1001,time_updated:1002,data:JSON.stringify({type:'tool',callID:'call',tool:'Read',state:{status:'completed',input:{path:'a'},output:'read'}})});
 add('discarded','t1','assistant','start_plan_admission_retry_discarded',null);
 add('error','t1','assistant','failed_closed',null,{error:{message:'Start Plan is busy'}});
 add('r','t2','user',null,zcodeRecoveryPrompt,{anchor:{turnId:'t2',sourceCommandId:zcodeRecoveryInputPrefix+'fixture'},metadata:{inputIntent:{clientId:'legacy-session-send',text:zcodeRecoveryPrompt}}});
 add('a2','t2','assistant','stop','done');
 const events=await nativeEventsFixture({messages,parts,sessionId:'native',threadId:'thread',timeCreated:1000,timeUpdated:1010});
 assert.equal(events.filter(row=>row.type==='user.message').length,1);
 assert.equal(events.filter(row=>row.type==='turn.completed').length,1);
 assert(events.every(row=>row.turnId==='t1'));
 assert.equal(events.find(row=>row.type==='tool.started').itemId,'call');
 const terminal={type:'turn.completed',threadId:'thread',turnId:'t1',status:'error'};
 const live=[{type:'user.message',threadId:'thread',turnId:'gateway',text:'original',createdAt:new Date(1000).toISOString()},
  {type:'error',threadId:'thread',turnId:'gateway',willRetry:true,message:'retrying'}];
 assert(!mergeZcodeThreadEvents([events[0],events.find(row=>row.type==='user.message'),terminal],live,true).some(row=>row.type==='turn.completed'));
});


test('unchanged polls reuse the decoded native events; any write invalidates',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-read-cache-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;fs.mkdirSync(path.join(root,'db'));
  t.after(async()=>{
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    db.close();
    // Later tests still need the shared worker pool, so it stays open here; the
    // metadata worker may hold the fixture's sqlite handle until process exit.
    try{fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:150});}catch{}
  });
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
    CREATE TABLE session_target(session_id TEXT,status TEXT,active_run_last_seen_at INTEGER,target_id TEXT,objective TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE session_entry(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE model_usage(session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);`);
  const now=Date.now(),native='sess_cache',id='zcode-'+native;
  db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','缓存会话','interactive',now,now);
  const message=(key,sequence,role,data={})=>db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(key,native,sequence,now+sequence,now+sequence,JSON.stringify({role,finish:'stop',time:{created:now+sequence},...data}));
  const part=(key,parent,sequence,data)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(key,parent,native,sequence,now+sequence,now+sequence,JSON.stringify(data));
  message('u1',1,'user');part('p1','u1',0,{type:'text',text:'第一问'});
  message('a1',2,'assistant');part('p2','a1',0,{type:'text',text:'第一答'});
  readCache.ttlMs=0; // 指纹路径的断言需要即时失效
  const first=await zcodeNativeSessions.read(id);
  assert.ok(first.events.length>0,'首次读取解码出事件');
  const second=await zcodeNativeSessions.read(id);
  assert.equal(second.events,first.events,'指纹未变直接复用解码结果');
  message('u2',3,'user');part('p3','u2',0,{type:'text',text:'第二问'});
  const third=await zcodeNativeSessions.read(id);
  assert.notEqual(third.events,first.events,'追加消息使指纹失效');
  assert.ok(third.events.length>first.events.length,'新消息出现在事件里');
  // In-place rewrites keep the row count but bump time_updated — also a miss.
  db.prepare('UPDATE part SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({type:'text',text:'第一答修订'}),now+90,'p2');
  const fourth=await zcodeNativeSessions.read(id);
  assert.ok(fourth.events.some(event=>event.text==='第一答修订'),'原地改写同样命中不了缓存');
  // Debounce: while the ttl window is open, an actively-writing session is
  // served from the last decode instead of stalling the shared lane again.
  readCache.ttlMs=60000;
  db.prepare('UPDATE part SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({type:'text',text:'第二答修订'}),now+95,'p3');
  const fifth=await zcodeNativeSessions.read(id);
  assert.equal(fifth.events,fourth.events,'防抖窗口内复用上一次解码');
  readCache.ttlMs=2500;
});

// The history poll used to run four aggregate queries plus a 150ms busy-wait on
// the gateway's own event loop before handing the decode to the history worker.
// These two cases pin the new boundary: the fingerprint is computed on the
// worker (main thread: zero SQLite work) and a busy store costs the loop no
// synchronous wait.
const zcodeFixture=(root,{journal=''}={})=>{
  fs.mkdirSync(path.join(root,'db'),{recursive:true});
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  if(journal)db.exec(journal);
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
    CREATE TABLE session_target(session_id TEXT,status TEXT,active_run_last_seen_at INTEGER,target_id TEXT,objective TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE session_entry(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE model_usage(session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE dwf_run(id TEXT PRIMARY KEY,parent_session_id TEXT,name TEXT,status TEXT,time_created INTEGER);
    CREATE TABLE dwf_event(id TEXT PRIMARY KEY,run_id TEXT,sequence INTEGER,type TEXT,payload_json TEXT,time_created INTEGER);`);
  return db;
};

test('an idle transcript is confirmed on the history worker and the gateway loop runs no native query',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-worker-fingerprint-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;
  const db=zcodeFixture(root);
  const now=Date.now(),native='sess_worker',id='zcode-'+native;
  db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','工作线程指纹','interactive',now,now);
  const message=(key,role,sequence)=>db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(key,native,sequence,now+sequence,now+sequence,JSON.stringify({role,finish:'stop',time:{created:now+sequence}}));
  const part=(key,parent,sequence,text)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(key,parent,native,sequence,now+sequence,now+sequence,JSON.stringify({type:'text',text}));
  message('u1','user',1);part('p1','u1',0,'第一问');
  message('a1','assistant',2);part('p2','a1',0,'第一答');
  t.after(async()=>{
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    db.close();
    try{fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:150});}catch{}
  });
  readCache.ttlMs=0;
  try{
    const first=await readZcodeNativeEvents(native,id,'completed');
    assert.ok(first.events?.length,'first read decodes');
    assert.ok(first.fingerprint,'the worker reports the fingerprint it decoded against');
    const confirmed=await readZcodeNativeEvents(native,id,'completed',undefined,first.fingerprint);
    assert.equal(confirmed.fingerprint,first.fingerprint);
    assert.equal(confirmed.events,undefined,'an unchanged fingerprint ships no events');
    // dwf_event is the one aggregate without a session filter; binding an id
    // into it used to throw and turn every fingerprint into "cannot tell".
    assert.ok(first.fingerprint.split('|').at(-1).includes(':'),'the workflow aggregate contributes to the fingerprint');
    message('u2','user',3);part('p3','u2',0,'第二问');
    const changed=await readZcodeNativeEvents(native,id,'completed',undefined,first.fingerprint);
    assert.ok(changed.events?.length,'a written row forces a decode');
    assert.notEqual(changed.fingerprint,first.fingerprint);

    // The gateway's own poll path must not touch the native database at all.
    const prepare=DatabaseSync.prototype.prepare;
    let gatewayQueries=0;
    t.mock.method(DatabaseSync.prototype,'prepare',function(sql){gatewayQueries++;return prepare.call(this,sql);});
    try{
      const cached=await zcodeNativeSessions.read(id);
      assert.ok(cached.events.length,'the poll still returns the transcript');
      const unchanged=await zcodeNativeSessions.read(id);
      assert.equal(unchanged.events,cached.events,'the unchanged poll reuses the decode');
    }finally{DatabaseSync.prototype.prepare=prepare;}
    assert.equal(gatewayQueries,0,'fingerprint and decode both run on the history worker');
    readCache.ttlMs=2500;
  }finally{readCache.ttlMs=2500;}
});

test('a busy native store rejects the read without a synchronous wait on the gateway loop',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-busy-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;
  const db=zcodeFixture(root);
  const now=Date.now(),native='sess_busy',id='zcode-'+native;
  db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','忙等会话','interactive',now,now);
  db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('u1',native,1,now+1,now+1,JSON.stringify({role:'user',finish:'stop',time:{created:now+1}}));
  db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run('p1','u1',native,0,now+1,now+1,JSON.stringify({type:'text',text:'问题'}));
  readCache.ttlMs=0;
  t.after(async()=>{
    try{db.isTransaction&&db.exec('ROLLBACK');}catch{}
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    try{db.close();}catch{}
    try{fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:150});}catch{}
    readCache.ttlMs=2500;
  });
  await readZcodeNativeEvents(native,id,'completed');
  db.exec('BEGIN EXCLUSIVE');
  const ticks=[];const ticker=setInterval(()=>ticks.push(Date.now()),5);
  const started=Date.now();
  let failure;
  try{await zcodeNativeSessions.read(id);}catch(error){failure=error;}
  clearInterval(ticker);
  const elapsed=Date.now()-started;
  try{db.exec('ROLLBACK');}catch{}
  assert.ok(failure,'a locked store cannot claim the cached events are current');
  assert.match(String(failure.message),/locked|busy/i);
  assert.ok(elapsed<5000,`bounded wait, took ${elapsed}ms`);
  assert.ok(ticks.length>=3,`the event loop kept running during the ${elapsed}ms read`);
  const recovered=await zcodeNativeSessions.read(id);
  assert.ok(recovered.events.length,'the same read succeeds once the writer releases the store');
});

test('an unchanged native store skips the metadata worker instead of polling it every second',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-change-key-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;
  fs.mkdirSync(path.join(root,'db'),{recursive:true});
  const file=path.join(root,'db','db.sqlite');
  t.after(async()=>{
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    try{fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:150});}catch{}
  });
  // No database yet: the key says so, and it changes when the store appears.
  assert.equal(await zcodeNativeChangeKey(),'','an absent store is a known state');
  const db=zcodeFixture(root);
  const now=Date.now(),native='sess_key';
  db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','指纹门','interactive',now,now);
  db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('u1',native,1,now+1,now+1,JSON.stringify({role:'user',finish:'stop',time:{created:now+1}}));
  db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run('p1','u1',native,0,now+1,now+1,JSON.stringify({type:'text',text:'问题'}));
  const key=await zcodeNativeChangeKey();
  assert.ok(key&&key.startsWith(file),'a first appearance is visible in the key');
  const first=await zcodeNativeSessions.list();
  assert.deepEqual(first.map(row=>row.thread.id),['zcode-'+native]);
  const stable=await zcodeNativeChangeKey();
  const before=historyWorkerStatus().nativeMetadata.completed;
  const reduced=await zcodeNativeSessions.list();
  await zcodeNativeSessions.list();
  assert.equal(reduced,first,'the unchanged snapshot is reused as-is');
  assert.equal(await zcodeNativeChangeKey(),stable,'an idle store keeps its key');
  assert.equal(historyWorkerStatus().nativeMetadata.completed,before,'no metadata worker call without a native change');
  db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('a1',native,2,now+5,now+5,JSON.stringify({role:'assistant',finish:'stop',time:{created:now+5,completed:now+6}}));
  assert.notEqual(await zcodeNativeChangeKey(),stable,'a native write moves the key');
  const refreshed=await zcodeNativeSessions.list();
  assert.deepEqual(refreshed.map(row=>row.sessionId),[native]);
  assert.ok(historyWorkerStatus().nativeMetadata.completed>before,'a native change still reaches the metadata worker');
  db.close();
});

test('desktop changes refresh the original gateway thread without taking ownership or duplicating tools',async t=>{
  // Freshness assertions below are tuned for uncached reads.
  readCache.ttlMs=0;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-native-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;fs.mkdirSync(path.join(root,'db'));
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
    CREATE TABLE session_target(session_id TEXT,status TEXT,active_run_last_seen_at INTEGER,target_id TEXT,objective TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE session_entry(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);`);
  db.exec('CREATE TABLE model_usage(session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER)');
  const now=Date.now(),id='zcode-original',native='sess_desktop';
  db.prepare('INSERT INTO session_target VALUES(?,?,?,?,?,?,?,?,?,?)').run(native,'paused',null,'goal-1','完成原生目标',null,42,15,now,now);
  db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','桌面会话','interactive',now,now);
  db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL)').run('sess_child',native,'/project','子代理','subagent_child',now,now);
  db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('child-user','sess_child',1,now,now,JSON.stringify({role:'user',agent:'general-purpose',time:{created:now}}));
  db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run('child-prompt','child-user','sess_child',0,now,now,JSON.stringify({type:'text',text:'子任务'}));
  db.prepare('INSERT INTO model_usage VALUES(?,?,?,?,?)').run('sess_child',80,20,5,50);
  const message=(key,role,sequence,extra={})=>db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(key,native,sequence,now+sequence,now+sequence,JSON.stringify({role,time:{created:now+sequence},anchor:{turnId:'native-turn'},...extra}));
  const part=(key,parent,sequence,data)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(key,parent,native,sequence,now+sequence,now+sequence,JSON.stringify(data));
  message('user','user',1,{modelSelection:{providerId:'account',modelId:'GLM-5.3',options:{reasoningLevel:'max'}}});part('prompt','user',0,{type:'text',text:'原始请求'});
  message('assistant','assistant',2,{providerId:'account',modelId:'GLM-5.3'});
  part('reply','assistant',0,{type:'text',text:'正在回答'});part('tool','assistant',1,{type:'tool',tool:'Read',state:{status:'running',input:{path:'a.txt'}}});
  message('hidden','user',3,{synthetic:true,semantics:{uiVisibility:'hidden'}});part('hidden-text','hidden',0,{type:'text',text:'不能展示的内部提示'});
  const meta=new Map([[id,{session:native}]]),events=[],threads=[{id,title:'旧标题',status:'idle'}],owned=new Set();
  const store={threads,recordNativeCompletion:async()=>true,
    threadReadStates:async ids=>({completions:new Map(ids.map(id=>[id,{completedAt:0,unreadSeen:false}])),manual:new Map(),readThrough:new Map()}),
    readAgentMeta:id=>meta.get(id),writeAgentMeta:(id,value)=>meta.set(id,value),async mergeAgentSessionMetaBatch(updates){const changed=[];for(const u of updates){const current={...(meta.get(u.id)||{})};let flag=false;for(const field of ['session','model','effort']){if(u[field]!==undefined&&current[field]!==u[field]){current[field]=u[field];flag=true;}}if(flag){meta.set(u.id,current);changed.push(u.id);}}return changed;},isThreadHidden:()=>false,async upsertThread(thread){Object.assign(threads.find(t=>t.id===thread.id)||{},thread);}};
  const index=new ZcodeNativeSessions();
  const initial=await readZcodeNativeMetadata();
  assert.equal(initial.sessions.length,2);
  const unchanged=await readZcodeNativeMetadata(initial.revision,'delta');
  assert.deepEqual(unchanged,{revision:initial.revision},'unchanged sessions must not be re-emitted');
  db.exec("CREATE TABLE local_setting(id TEXT PRIMARY KEY,data TEXT); INSERT INTO local_setting VALUES ('account','refreshed')");
  const refreshed=await readZcodeNativeMetadata(initial.revision,'delta');
  assert.deepEqual(refreshed.upsert??[],[],'settings changes do not change conversation metadata');
  assert.equal(refreshed.sessions,undefined);
  index.close();
  assert.equal((await index.list()).find(row=>row.sessionId==='sess_child').tokens.total,100);
  let close;
  t.after(async()=>{
    await close?.();index.close();db.close();
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    // Both history lanes may hold the fixture after child and parent reads.
    await closeHistoryWorkers();
    fs.rmSync(root,{recursive:true,force:true});
  });
  close=await watchZcodeSessions(store,{publish:event=>events.push(event)},id=>owned.has(id));
  const list=await zcodeNativeSessions.list();assert.equal(list.length,2);
  const parent=list.find(row=>row.thread.id===id),child=list.find(row=>row.sessionId==='sess_child');
  assert.equal(parent.thread.status,'running');
  assert.equal(child.thread.subagent.parentThreadId,id,'native parent IDs reuse the gateway alias');
  assert.equal(child.thread.subagent.role,'general-purpose');assert.equal(child.tokens.total,100);
  assert.equal((await zcodeNativeSessions.read(child.thread.id)).events.find(e=>e.type==='user.message').text,'子任务');
  const opened=[];
  await SessionManager.prototype.resumeThread.call({agents:{owns:()=>false,resume:()=>{throw Error('观察桌面会话不能请求执行器恢复');}},hub:{publish:event=>opened.push(event)}},id);
  assert.equal(opened[0].thread.id,id);
  let snapshot=await zcodeNativeSessions.read(id);
  assert.equal(snapshot.thread.goal.objective,'完成原生目标');assert.equal(snapshot.thread.goal.status,'paused');assert.equal(snapshot.thread.goal.tokensUsed,42);
  db.prepare('UPDATE session_target SET objective=?,status=?,time_updated=? WHERE session_id=?').run('修改后的目标','active',now+30,native);
  const goalChanged=(await zcodeNativeSessions.list()).find(row=>row.thread.id===id);
  assert.equal(goalChanged.thread.goal.objective,'修改后的目标');assert.equal(goalChanged.thread.goal.status,'active');
  db.prepare('UPDATE session_target SET status=?,time_updated=? WHERE session_id=?').run('paused',now+31,native);
  assert.equal(snapshot.events.filter(e=>e.type==='user.message').length,1);
  assert.equal((await readCodexConversationPreview(id,10)).find(e=>e.type==='user.message')?.text,'原始请求');
  assert.equal(snapshot.events.find(e=>e.type==='message.delta').text,'正在回答');
  assert.equal(snapshot.events.filter(e=>e.type==='tool.started').length,1);
  events.length=0;
  const beforePart=await readZcodeNativeMetadata();
  // Hidden messages can follow the visible assistant message while its part streams.
  db.prepare('UPDATE part SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({type:'text',text:'继续回答'}),now+50,'reply');
  // The native upsertPart implementation also calls touchSession.
  db.prepare('UPDATE session SET time_updated=? WHERE id=?').run(now+50,native);
  const changed=await readZcodeNativeMetadata(beforePart.revision,'delta');
  assert.equal(changed.base,beforePart.revision);
  assert.deepEqual(changed.upsert.map(row=>row.sessionId),[native],'streaming a parent must not resend unchanged child metadata');
  assert.equal((await index.list()).find(row=>row.sessionId==='sess_child').tokens.total,100,'unchanged child totals remain intact');
  await new Promise(resolve=>setTimeout(resolve,1300));
  assert.ok(events.some(e=>e.type==='thread.history.changed'&&e.threadId===id));
  assert.equal((await zcodeNativeSessions.read(id)).events.find(e=>e.type==='message.delta').text,'继续回答');
  events.length=0;
  db.prepare('UPDATE part SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({type:'text',text:'已经回答完毕'}),now+100,'reply');
  db.prepare('UPDATE part SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({type:'tool',tool:'Read',state:{status:'completed',input:{path:'a.txt'},output:'读取完成'}}),now+100,'tool');
  db.prepare('UPDATE message SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({role:'assistant',time:{created:now+2,completed:now+100},anchor:{turnId:'native-turn'},finish:'stop',providerId:'account',modelId:'GLM-5.3'}),now+100,'assistant');
  db.prepare("UPDATE session SET last_outcome='completed',time_updated=? WHERE id=?").run(now+100,native);
  await new Promise(resolve=>setTimeout(resolve,1300));
  assert.ok(events.some(e=>e.type==='thread.history.changed'&&e.threadId===id));
  assert.ok(events.some(e=>e.type==='turn.completed'&&e.threadId===id&&e.status==='completed'));
  snapshot=await zcodeNativeSessions.read(id);
  assert.equal(snapshot.thread.status,'completed');assert.equal(snapshot.events.find(e=>e.type==='message.delta').text,'已经回答完毕');
  assert.equal((await readCodexConversationPreview(id,10)).find(e=>e.type==='message.delta')?.text,'已经回答完毕');
  const saved=[{type:'user.message',threadId:id,turnId:'gateway-turn',text:'原始请求',createdAt:new Date(now+1).toISOString(),images:[{id:'image'}]},
    {type:'turn.started',threadId:id,turnId:'gateway-turn',createdAt:new Date(now+1).toISOString()},
    {type:'message.delta',threadId:id,turnId:'gateway-turn',itemId:'gateway-turn:reply',text:'正在回答'},
    {type:'tool.started',threadId:id,itemId:'gateway-turn:call',title:'Read'}];
  const merged=mergeZcodeThreadEvents(snapshot.events,saved);
  assert.equal(merged.filter(e=>e.type==='user.message').length,1);
  assert.equal(merged.filter(e=>e.type==='tool.started').length,1);
  assert.equal(merged.filter(e=>e.type==='message.delta').length,1);
  assert.ok(merged.find(e=>e.type==='user.message').images?.length);
  const dupNative=[
    {type:'user.message',threadId:id,turnId:'n1',eventId:'zcode-history:n:u1',requestId:'req-1',text:'继续',createdAt:new Date(now+1000).toISOString()},
    {type:'message.delta',threadId:id,turnId:'n1',eventId:'zcode-history:n:m1',itemId:'p1',text:'第一轮答复',textComplete:true,createdAt:new Date(now+1005).toISOString()},
    {type:'turn.completed',threadId:id,turnId:'n1',eventId:'zcode-history:n:end1',status:'completed',createdAt:new Date(now+150000).toISOString()},
    {type:'user.message',threadId:id,turnId:'n2',eventId:'zcode-history:n:u2',requestId:'req-2',text:'继续',createdAt:new Date(now+200000).toISOString()},
    {type:'message.delta',threadId:id,turnId:'n2',eventId:'zcode-history:n:m2',itemId:'p2',text:'第二轮答复',textComplete:true,createdAt:new Date(now+200010).toISOString()},
    {type:'turn.completed',threadId:id,turnId:'n2',eventId:'zcode-history:n:end2',status:'completed',createdAt:new Date(now+400000).toISOString()},
  ];
  const dupStored=[
    {type:'user.message',threadId:id,turnId:'g1',eventId:'u1',requestId:'req-1',text:'继续',createdAt:new Date(now+1000).toISOString()},
    {type:'message.delta',threadId:id,turnId:'g1',eventId:'m1',itemId:'g1:prt1:0',text:'第一轮答复',createdAt:new Date(now+200000).toISOString()},
    {type:'turn.completed',threadId:id,turnId:'g1',eventId:'e1',status:'completed',createdAt:new Date(now+200001).toISOString()},
    {type:'user.message',threadId:id,turnId:'g2',eventId:'u2',requestId:'req-2',text:'继续',createdAt:new Date(now+200000).toISOString()},
    {type:'message.delta',threadId:id,turnId:'g2',eventId:'m2',itemId:'g2:prt2:0',text:'第二轮答复',createdAt:new Date(now+390000).toISOString()},
    {type:'turn.completed',threadId:id,turnId:'g2',eventId:'e2',status:'completed',createdAt:new Date(now+400005).toISOString()},
  ];
  const dupMerged=mergeZcodeThreadEvents(dupNative,dupStored,true);
  assert.deepEqual(dupMerged.filter(e=>e.type==='message.delta').map(e=>e.text),['第一轮答复','第二轮答复']);
});

test('regular image and file URL attachments resolve from the per-message sidecar without whole fallback',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-attachment-sidecar-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;
  const db=zcodeFixture(root),now=Date.now(),native='sess_attachment',thread='zcode-'+native;
  const image=path.join(root,'photo.png'),bytes=Buffer.from([137,80,78,71,13,10,26,10,1]);
  fs.writeFileSync(image,bytes);
  db.prepare('INSERT INTO session(id,time_created,time_updated,last_outcome) VALUES(?,?,?,?)').run(native,now,now+10,'completed');
  db.prepare('INSERT INTO message(id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?)').run('u1',native,1,now,now,JSON.stringify({role:'user',time:{created:now},anchor:{turnId:'t1'}}));
  const part=(id,messageId,sequence,data)=>db.prepare('INSERT INTO part(id,message_id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)').run(id,messageId,native,sequence,now+sequence,now+sequence,JSON.stringify(data));
  part('img1','u1',0,{type:'file',mime:'image/png',source:{path:image},filename:'first.png'});
  part('img2','u1',1,{type:'file',mime:'image/png',source:{path:image},filename:'second.png'});
  part('pdf','u1',2,{type:'file',mime:'application/pdf',url:'file:///F:/Code/d%20x.pdf',filename:'d x.pdf'});
  part('text','u1',3,{type:'text',text:'attachment prompt'});
  const previousBase=process.env.ZCODE_DATA_BASE_DIR;
  const dir=path.join(root,'.zcode','cli','artifacts',native);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'image-abc.txt'),'data:image/gif;base64,R0lGODlh');
  part('artifact','u1',4,{type:'file',mime:'image/gif',url:'zcode-artifact://'+native+'/abc',filename:'动画.gif'});
  part('missing','u1',5,{type:'file',mime:'image/png',url:'zcode-artifact://'+native+'/absent'});
  const fallbackBefore=rustDiagnostics().operations.zcode?.fallback??0;
  try{
    process.env.ZCODE_DATA_BASE_DIR=root;
    const [snapshot,second]=await Promise.all([1,2].map(()=>readZcodeNativeEvents(native,thread,'completed')));
    assert.equal(rustDiagnostics().operations.zcode?.fallback??0,fallbackBefore,'attachments must not fall back to the whole JS decode');
    const event=snapshot.events?.find(row=>row.type==='user.message');
    assert.ok(event,'the user message still exists');
    assert.equal(event.text,'attachment prompt');
    assert.equal(event.itemId,'u1');
    assert.equal(event.eventId,`zcode-history:${native}:u1`);
    assert.deepEqual(event.images?.map(i=>i.name),['second.png','动画.gif']);
    assert.deepEqual(second.events.find(row=>row.type==='user.message').images,event.images);
    assert.deepEqual(fs.readFileSync(path.join(root,'uploads',event.images[1].id)),Buffer.from('GIF89a'));
    assert.deepEqual(fs.readdirSync(path.join(root,'uploads')).sort(),event.images.map(i=>i.id).sort());
    assert.match(event.images[0].id,/\.png$/);
    assert.deepEqual(event.attachments,[{name:'d x.pdf',path:'F:/Code/d x.pdf'}]);
    const stored=fs.readFileSync(path.join(root,'uploads',event.images[0].id));
    assert.deepEqual(stored,bytes,'the image bytes are copied into the phone upload store');
    const recent=await readZcodeNativeEvents(native,thread,'completed',{recentSearch:true});
    assert.ok(recent.events?.every(row=>row.type==='user.message'||row.type==='message.delta'));
    assert.deepEqual(recent.events?.find(row=>row.type==='user.message')?.images,event.images);
    assert.equal(rustDiagnostics().operations.zcode?.fallback??0,fallbackBefore);
  }finally{
    if(previousBase===undefined)delete process.env.ZCODE_DATA_BASE_DIR;else process.env.ZCODE_DATA_BASE_DIR=previousBase;
    db.close();
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    try{fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:150});}catch{}
  }
});

test('special workflow payload rows resolve through deferredWorkflow with their original order and values',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-workflow-sidecar-')),previous=process.env.ZCODE_STORAGE_DIR,previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.ZCODE_STORAGE_DIR=root;process.env.CODEX_MOBILE_CONTROL_HOME=root;
  const db=zcodeFixture(root),now=Date.now(),native='sess_wf_sidecar',thread='zcode-'+native;
  db.prepare('INSERT INTO session(id,time_created,time_updated,last_outcome) VALUES(?,?,?,?)').run(native,now,now+100,'completed');
  db.prepare('INSERT INTO message(id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?)').run('u1',native,1,now+10,now+10,JSON.stringify({role:'user',time:{created:now+10},anchor:{turnId:'t1'}}));
  db.prepare('INSERT INTO message(id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?)').run('a1',native,2,now+90,now+90,JSON.stringify({role:'assistant',finish:'stop',time:{created:now+90},anchor:{turnId:'t1'}}));
  const part=(id,messageId,sequence,time,data)=>db.prepare('INSERT INTO part(id,message_id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)').run(id,messageId,native,sequence,time,time,JSON.stringify(data));
  part('u1-text','u1',0,now+10,{type:'text',text:'workflow prompt'});
  part('a1-text','a1',0,now+90,{type:'text',text:'workflow reply'});
  db.prepare('INSERT INTO dwf_run(id,parent_session_id,name,status,time_created) VALUES(?,?,?,?,?)').run('run-1',native,'special workflow','completed',now);
  const event=(id,sequence,type,payload,time)=>db.prepare('INSERT INTO dwf_event(id,run_id,sequence,type,payload_json,time_created) VALUES(?,?,?,?,?,?)').run(id,'run-1',sequence,type,payload,time);
  event('ev-1',1,'usage-updated','{"type":"usage-updated","spentTokens":1e400}',now+50);
  event('ev-2',2,'log','{"type":"log","message":"ok\\ud800x"}',now+60);
  event('ev-3',3,'log','{bad',now+70);
  const fallbackBefore=rustDiagnostics().operations.zcode?.fallback??0;
  try{
    const events=(await readZcodeNativeEvents(native,thread,'completed')).events??[];
    assert.equal(rustDiagnostics().operations.zcode?.fallback??0,fallbackBefore,'special workflow payloads must not fall back to the whole JS decode');
    const progress=events.filter(row=>row.type==='workflow.progress');
    assert.equal(progress.length,2,'malformed payloads are skipped while accepted JS JSON rows remain');
    assert.equal(progress[0].eventId,`zcode-history:${native}:dwf:ev-1`);
    assert.equal(progress[0].payload.spentTokens,Infinity);
    assert.match(progress[0].text,/Infinity tokens/);
    assert.equal(progress[1].eventId,`zcode-history:${native}:dwf:ev-2`);
    assert.ok(progress[1].payload.message.includes('\ud800'));
    const userIndex=events.findIndex(row=>row.type==='user.message'),workflowIndex=events.findIndex(row=>row.type==='workflow.progress'),replyIndex=events.findIndex(row=>row.type==='message.delta');
    assert.ok(userIndex<workflowIndex&&workflowIndex<replyIndex,'workflow rows keep their sorted position between transcript events');
  }finally{
    db.close();
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    try{fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:150});}catch{}
  }
});

test('ISO timestamps and non-null scalar parts stay on the native conversion path',async()=>{
  const created='2026-12-19T23:59:58.123456+08:00',completed='2026-12-19T16:00:00Z';
  const now=Date.parse(created),before=rustDiagnostics().operations.zcode?.fallback??0;
  const rows=(start,end)=>nativeEventsFixture({
    timeCreated:now,timeUpdated:Date.parse(completed),
    messages:[
      {id:'u',time_created:now,data:{role:'user',time:{created:start}}},
      {id:'a',time_created:now+1,data:{role:'assistant',finish:'stop',time:{created:now+1,completed:end}}}
    ],
    parts:[
      {id:'p',message_id:'u',time_created:now,data:{type:'text',text:'prompt'}},
      {id:'n',message_id:'u',time_created:now,data:'42'},
      {id:'arr',message_id:'a',time_created:now+1,data:'[]'},
      {id:'r',message_id:'a',time_created:now+1,data:{type:'text',text:'answer'}}
    ]
  });
  const events=await rows(created,completed);
  assert.deepEqual(events,await rows(now,Date.parse(completed)));
  assert.equal(events.find(e=>e.type==='user.message').createdAt,new Date(now).toISOString());
  assert.equal(events.at(-1).createdAt,new Date(completed).toISOString());
  assert.equal(rustDiagnostics().operations.zcode?.fallback??0,before);
});
