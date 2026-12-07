import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {watchZcodeSessions,zcodeNativeSessions,zcodeEvents,ZcodeNativeSessions,readCache,readZcodeNativeEvents} from '../src/services/zcodeNativeSessions.ts';
import {zcodeRecoveryInputPrefix,zcodeRecoveryPrompt} from '../src/services/zcodeRecovery.ts';
import {mergeZcodeThreadEvents} from '../src/services/mobileHistory.ts';
import {closeHistoryWorkers} from '../src/services/historyWorkers.ts';
import {SessionManager} from '../src/services/sessionManager.ts';
import {readCodexConversationPreview} from '../src/services/codexSessions.ts';
test('multi-step turns keep the whole last text-bearing step as the answer',()=>{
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
 const events=zcodeEvents('zcode-fixture',{id:'s',status:'completed',time_created:now,time_updated:now+10},messages,parts);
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
    const full=await readZcodeNativeEvents(native,thread,'completed');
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

test('a desktop-side model switch updates the reported session model until a newer input',()=>{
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
      const session=index.find('zcode-'+native,native);
   assert.equal(session.model,'zcode::account%3Abigmodel-start-plan/GLM-5.3-Flash');
   assert.equal(session.effort,'max');
   const rows=db.prepare('SELECT * FROM message WHERE session_id=? ORDER BY sequence,time_created,id').all(native);
   const parts=db.prepare('SELECT * FROM part WHERE session_id=? ORDER BY message_id,sequence,time_created,id').all(native);
   const events=zcodeEvents('zcode-'+native,{id:native,status:'idle',time_created:now,time_updated:now+5},rows,parts);
   const changed=events.find(e=>e.type==='model.changed');
   assert.equal(changed.toModelRef,'zcode::account%3Abigmodel-start-plan/GLM-5.3-Flash');
   assert.equal(changed.toEffort,'max');
   // A newer input carrying its own selection wins again.
   message('u2','user',4,{modelSelection:{providerId:'new-provider-2',modelId:'ecnu-max',options:{reasoningLevel:'high'}}});
   part('p3','u2',0,{type:'text',text:'手机输入'});
   db.prepare('UPDATE session SET time_updated=? WHERE id=?').run(now+40,native);
   const after=index.find('zcode-'+native,native);
   assert.equal(after.model,'zcode::new-provider-2/ecnu-max');
   assert.equal(after.effort,'high');
 }finally{
   index.close();db.close();
   if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
   if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
   fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
 }
});


test('discarded attempts and automatic continuation remain one logical ZCode turn',()=>{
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
 const events=zcodeEvents('thread',{id:'native',status:'completed',time_created:1000,time_updated:1010},messages,parts);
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
  const store={threads,readAgentMeta:id=>meta.get(id),writeAgentMeta:(id,value)=>meta.set(id,value),isThreadHidden:()=>false,async upsertThread(thread){Object.assign(threads.find(t=>t.id===thread.id)||{},thread);}};
  const index=new ZcodeNativeSessions();
  const prepare=DatabaseSync.prototype.prepare;let usageReads=0,metadataReads=[];
  t.mock.method(DatabaseSync.prototype,'prepare',function(sql){const statement=prepare.call(this,sql);if(/FROM model_usage WHERE session_id=\? HAVING/.test(sql)){const get=statement.get;statement.get=function(...args){usageReads++;return get.apply(this,args);};}if(sql.startsWith('WITH selected AS MATERIALIZED')){const all=statement.all;statement.all=function(...args){metadataReads.push(JSON.parse(args[0]));return all.apply(this,args);};}return statement;});
  index.indexRows();assert.equal(usageReads,2);
  usageReads=0;index.indexRows();assert.equal(usageReads,0,'unchanged native database must not re-aggregate usage');
  metadataReads=[];
  db.exec('CREATE TABLE local_setting(id TEXT PRIMARY KEY,data TEXT); INSERT INTO local_setting VALUES (\'account\',\'refreshed\')');
  index.indexRows();assert.deepEqual(metadataReads,[],'an unrelated native write must not re-read conversation metadata');
  index.close();index.indexRows();
  assert.deepEqual(metadataReads,[],'reopening the index reuses saved session revisions instead of decoding history');
  assert.equal(usageReads,0,'reopening unchanged sessions must not re-aggregate native usage');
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
  // Hidden messages can follow the visible assistant message while its part streams.
  db.prepare('UPDATE part SET data=?,time_updated=? WHERE id=?').run(JSON.stringify({type:'text',text:'继续回答'}),now+50,'reply');
  // The native upsertPart implementation also calls touchSession.
  db.prepare('UPDATE session SET time_updated=? WHERE id=?').run(now+50,native);
  const changedRows=index.indexRows();assert.equal(usageReads,1,'streaming part updates only re-read the changed session usage');
  assert.deepEqual(metadataReads,[[native]],'streaming a parent must not decode unchanged child metadata');
  assert.equal(changedRows.find(row=>row.id==='sess_child').native_tokens.total,100,'unchanged child totals remain intact');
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
