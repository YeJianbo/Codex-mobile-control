import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import TOML from '@iarna/toml';
import {listAutomations,listAutomationTargets,saveAutomation} from '../src/services/automations.ts';
import {scheduledMessage} from '../src/services/messageSource.ts';
import {permittedPublicRequest} from './public-routes.mjs';
import {automationRule,nextAutomationAt,zcodeSchedule} from '../src/services/automationSchedule.ts';
import {HarnessAutomations} from '../src/services/harnessAutomations.ts';
import {deepseekAutomationView} from '../src/services/deepseekAutomations.ts';
import {zcodeAutomationSelection,zcodeAutomationView,zcodeFailedDispatchesAsync} from '../src/services/zcodeAutomations.ts';
import {CommandReceipts} from '../src/services/commandReceipts.ts';

test('calendar times and weekdays serialize to native rules while intervals stay elapsed time',()=>{
 assert.equal(automationRule({frequency:'DAILY',interval:1,hour:9,minute:30}),'FREQ=DAILY;INTERVAL=1;BYHOUR=9;BYMINUTE=30;BYSECOND=0');
 assert.equal(automationRule({frequency:'WEEKLY',interval:2,hour:8,minute:0,days:['FR','MO','MO']}),'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;BYHOUR=8;BYMINUTE=0;BYSECOND=0');
 assert.equal(automationRule({frequency:'MINUTELY',interval:15}),'FREQ=MINUTELY;INTERVAL=15');
 assert.throws(()=>automationRule({frequency:'WEEKLY',interval:1,hour:9,minute:0}));
 assert.throws(()=>automationRule({frequency:'HOURLY',interval:1,hour:9,minute:0}));
 assert.throws(()=>automationRule({frequency:'DAILY',interval:1,hour:24,minute:0}));
});

test('fixed instants keep the original date and map to native one-off schedules',()=>{
 const at=Date.parse('2026-12-04T15:00:00.000Z'),schedule={frequency:'ONCE',interval:1,at};
 assert.equal(automationRule(schedule),'ONCE=2026-12-04T15:00:00.000Z');
 assert.equal(nextAutomationAt(schedule,at-3600000,at+3600000),at);
 assert.equal(zcodeSchedule(schedule).nextRunAt,at);assert.equal(zcodeSchedule(schedule).scheduleRule,null);
 const row={automationId:'once',title:'一次',prompt:'检查',recurring:false,nextRunAt:at,lastRunAt:at,enabled:false,lifecycleStatus:'completed'};
 const zcode=zcodeAutomationView(row);assert.equal(zcode.ended,true);assert.equal(zcode.nextRunAt,null);assert.equal(zcode.rrule,automationRule(schedule));
 const dsh=deepseekAutomationView({id:'once',sessionId:'test',kind:'at',scheduledAt:new Date(at).toISOString(),status:'inactive'});
 assert.equal(dsh.rrule,automationRule(schedule));assert.equal(dsh.ended,true);
 assert.throws(()=>automationRule({frequency:'ONCE',interval:1}));
 assert.throws(()=>automationRule({...schedule,hour:8}));
});

test('one-off waits for an idle target, completes once, and stays completed after restart',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-once-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;process.env.CODEX_MOBILE_CONTROL_HOME=directory;
 let service;
 try{
  const thread={id:'antigravity-once',title:'隔离验证',projectPath:directory,status:'running',updatedAt:new Date().toISOString()};
  const calls=[],options={threads:()=>[thread],target:async()=>thread,run:async(task,id)=>calls.push(id)};
  service=new HarnessAutomations(options);await service.start();
  await assert.rejects(service.save(undefined,{name:'过期',prompt:'检查',threadId:thread.id,schedule:{frequency:'ONCE',interval:1,at:Date.now()-1000}}),/未来/);
  const saved=await service.save(undefined,{name:'一次性',prompt:'检查',threadId:thread.id,schedule:{frequency:'ONCE',interval:1,at:Date.now()+60000}});
  service.tasks[0].nextRunAt=Date.now()-1000;
  await service.tick();assert.equal(calls.length,0);
  thread.status='completed';await service.tick();assert.equal(calls.length,1);
  let row=(await service.list('antigravity')).automations[0];assert.equal(row.ended,true);assert.equal(row.nextRunAt,null);assert.equal(service.timer,undefined);
  await service.tick();assert.equal(calls.length,1);service.close();
  service=new HarnessAutomations(options);await service.start();await service.tick();assert.equal(calls.length,1);
  row=(await service.list('antigravity')).automations[0];assert.equal(row.ended,true);
  await assert.rejects(service.save(saved.id,{status:'ACTIVE'}),/已结束/);
 }finally{service?.close();if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;await fs.rm(directory,{recursive:true,force:true});}
});

test('create, edit and pause retain Codex heartbeat target and unrelated settings',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-schedule-'));
 try{
  const task=await saveAutomation(undefined,{name:'隔离任务',prompt:'只读观察',threadId:'test-thread',schedule:{frequency:'MINUTELY',interval:5}},home);
  const file=path.join(home,'automations',task.id,'automation.toml');
  const raw=TOML.parse(await fs.readFile(file,'utf8'));raw.notification_policy='failed_runs_only';raw.model='saved-model';
  await fs.writeFile(file,TOML.stringify(raw));
  await saveAutomation(task.id,{status:'PAUSED'},home);
  const paused=TOML.parse(await fs.readFile(file,'utf8'));
  assert.equal(paused.target_thread_id,'test-thread');assert.equal(paused.notification_policy,'failed_runs_only');assert.equal(paused.model,'saved-model');assert.equal(paused.status,'PAUSED');
  await saveAutomation(task.id,{name:'更新名称',prompt:'第一行\n第二行',status:'ACTIVE'},home);
  const [listed]=await listAutomations(home);assert.equal(listed.name,'更新名称');assert.equal(listed.prompt,'第一行\n第二行');assert.equal(listed.rrule,'FREQ=MINUTELY;INTERVAL=5');
  await assert.rejects(saveAutomation('../escape',{status:'PAUSED'},home),/编号无效/);
 }finally{await fs.rm(home,{recursive:true,force:true});}
});

test('retarget saves the destination, returns its metadata, and searches metadata without archived threads',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-retarget-'));
 try{
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  try{
   db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,cwd TEXT,archived INTEGER,source TEXT,updated_at_ms INTEGER)');
   const insert=db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)');
   insert.run('A','原会话','',String.raw`\\?\D:\original`,0,'cli',1);
   insert.run('B','目标会话','',String.raw`\\?\D:\new-project`,0,'cli',2);
   insert.run('C','','<heartbeat> <automation_id>task',String.raw`\\?\UNC\server\share`,0,'cli',3);
   insert.run('D','归档','', 'D:/archived',1,'cli',4);
   insert.run('E','代理','', 'D:/agent',0,JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'A'}}}),5);
   const task=await saveAutomation(undefined,{name:'任务',prompt:'检查',threadId:'A',schedule:{frequency:'HOURLY',interval:1}},home);
   const saved=await saveAutomation(task.id,{threadId:'B'},home);
   assert.equal(saved.threadId,'B');assert.equal(saved.threadTitle,'目标会话');assert.equal(saved.threadPath,String.raw`\\?\D:\new-project`);
   const [listed]=await listAutomations(home);assert.equal(listed.threadId,'B');
   const raw=TOML.parse(await fs.readFile(path.join(home,'automations',task.id,'automation.toml'),'utf8'));assert.equal(raw.target_thread_id,'B');assert.equal(raw.status,'ACTIVE');
   await fs.writeFile(path.join(home,'session_index.jsonl'),JSON.stringify({id:'C',thread_name:'索引中的真实名称',updated_at:'2026-10-17T12:00:00Z'})+'\n');
   assert.deepEqual((await listAutomationTargets('new-project',60,home)).threads.map(t=>t.id),['B']);
   assert.deepEqual((await listAutomationTargets('目标',60,home)).threads.map(t=>t.id),['B']);
   const page=await listAutomationTargets('',2,home);assert(page.hasMore);assert.equal(page.threads.length,2);
   const all=await listAutomationTargets('',60,home);assert.equal(all.threads.length,3);assert.equal(all.threads.find(t=>t.id==='C').title,'索引中的真实名称');assert(!all.threads.some(t=>t.title.includes('<heartbeat>')));
   assert.equal(permittedPublicRequest('GET','/api/automations/targets?q=B'),true);assert.equal(permittedPublicRequest('POST','/api/automations/targets'),false);
  }finally{db.close();}
 }finally{await fs.rm(home,{recursive:true,force:true});}
});
test('heartbeat presentation removes control markup and keeps task instructions',()=>{
 const value=scheduledMessage('<heartbeat>\n<automation_id>dxo-xd3</automation_id><current_time_iso>2026-10-05T12:09:38Z</current_time_iso><instructions>检查 DxO &amp; 保留原片</instructions></heartbeat>');
 assert.equal(value.text,'检查 DxO & 保留原片');assert.equal(value.messageSource.automationId,'dxo-xd3');assert.equal(value.messageSource.kind,'schedule');
 assert.equal(scheduledMessage('用户讨论 <heartbeat> 标记'),undefined);
 assert.equal(permittedPublicRequest('PATCH','/api/automations/dxo-xd3'),true);
 assert.equal(permittedPublicRequest('DELETE','/api/automations/dxo-xd3'),true);
 assert.equal(permittedPublicRequest('PATCH','/api/automations/zcode%3Anative-task'),true);
 assert.equal(permittedPublicRequest('DELETE','/api/automations/deepseek%3Anative-task'),true);
 assert.equal(permittedPublicRequest('DELETE','/api/automations/zcode%3A..%2Fescape'),false);
 assert.equal(permittedPublicRequest('POST','/api/automations'),true);
});

test('next occurrences retain interval phase and calendar weekdays across restarts',()=>{
 const anchor=new Date(2026,10,4,8,0).getTime();
 assert.equal(nextAutomationAt({frequency:'HOURLY',interval:5},anchor,new Date(2026,10,4,14,1).getTime()),new Date(2026,10,4,18,0).getTime());
 assert.equal(nextAutomationAt({frequency:'DAILY',interval:2,hour:7,minute:30},anchor,anchor),new Date(2026,10,6,7,30).getTime());
 assert.equal(nextAutomationAt({frequency:'WEEKLY',interval:1,hour:9,minute:0,days:['FR','MO']},anchor,anchor),new Date(2026,10,6,9,0).getTime());
 assert.deepEqual(zcodeSchedule({frequency:'WEEKLY',interval:2,hour:9,minute:0,days:['SU','MO']},anchor).scheduleRule,{unit:'weekly',interval:2,hour:9,minute:0,anchorAt:anchor,weekdays:[7,1]});
 const inactive=deepseekAutomationView({id:'a',sessionId:'s',title:'任务',prompt:'检查',kind:'daily',time:'09:00:00.000',timeZone:'Asia/Shanghai',scheduledAt:'2026-11-05T01:00:00Z',status:'inactive'});
 assert.equal(inactive.canPause,false);assert.equal(inactive.ended,true);assert.equal(inactive.nextRunAt,null);
 assert.deepEqual(zcodeAutomationSelection('zcode::account%3Abigmodel-start-plan/GLM-5.3-Flash','high'),{providerId:'account:bigmodel-start-plan',modelId:'GLM-5.3-Flash',options:{reasoningLevel:'high'}});
 assert.throws(()=>zcodeAutomationSelection('codex::gpt-test'),/请选择 ZCode/);
});

test('gateway schedules are dormant without tasks, wait for busy sessions, and persist dispatch progress',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-harness-schedule-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;process.env.CODEX_MOBILE_CONTROL_HOME=directory;
 let service;
 try{
  const thread={id:'antigravity-test',title:'测试会话',projectPath:directory,status:'running',updatedAt:new Date().toISOString()};
  const calls=[];
  const options={threads:()=>[thread],target:async()=>thread,run:async(task,requestId)=>calls.push({id:task.id,requestId})};
  service=new HarnessAutomations(options);await service.start();assert.equal(service.timer,undefined);
  const task=await service.save(undefined,{name:'只读检查',prompt:'检查进度',threadId:thread.id,schedule:{frequency:'MINUTELY',interval:1}});
  assert.equal((await service.list('antigravity')).automations.length,1);
  assert.equal((await service.list('claude')).automations.length,0);
  assert.deepEqual((await service.targets('',60,'antigravity')).threads.map(row=>row.id),[thread.id]);
  assert.deepEqual((await service.targets('',60,'zcode')).threads,[]);
  const stored=service.tasks.find(row=>row.id===task.id);stored.nextRunAt=Date.now()-1000;
  await service.tick();assert.equal(calls.length,0);
  thread.status='completed';await service.tick();assert.equal(calls.length,1);assert.match(calls[0].requestId,/^schedule:gateway-/);
  assert(stored.nextRunAt>Date.now());await service.tick();assert.equal(calls.length,1);
  service.close();service=new HarnessAutomations(options);await service.start();await service.tick();assert.equal(calls.length,1);
  await service.save(task.id,{status:'PAUSED'});assert.equal(service.timer,undefined);
  await service.delete(task.id);assert.equal(JSON.parse(await fs.readFile(path.join(directory,'harness-automations.json'),'utf8')).length,0);
 }finally{service?.close();if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;await fs.rm(directory,{recursive:true,force:true});}
});

test('task destinations include current saved names independently of sidebar pages',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-target-'));
 try{
  const task=await saveAutomation(undefined,{name:'任务',prompt:'检查',threadId:'archived-thread',schedule:{frequency:'HOURLY',interval:1}},home);
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  try{
   db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,cwd TEXT,archived INTEGER)');
   db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run('archived-thread','实际会话名','旧标题','F:/project',1);
   let [listed]=await listAutomations(home);
   assert.equal(listed.id,task.id);assert.equal(listed.threadTitle,'实际会话名');assert.equal(listed.threadPath,'F:/project');
   db.prepare('UPDATE threads SET name=? WHERE id=?').run('新会话名','archived-thread');
   [listed]=await listAutomations(home);assert.equal(listed.threadTitle,'新会话名');
  }finally{db.close();}
 }finally{await fs.rm(home,{recursive:true,force:true});}
});

test('manual dispatch is idempotent, refuses busy targets, and preserves the scheduled occurrence',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-manual-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;process.env.CODEX_MOBILE_CONTROL_HOME=directory;
 let service;
 try{
  const thread={id:'antigravity-manual',title:'隔离验证',projectPath:directory,status:'idle',updatedAt:new Date().toISOString()};
  const calls=[];service=new HarnessAutomations({threads:()=>[thread],target:async()=>thread,run:async(task,id)=>calls.push(id)});
  await service.start();
  const task=await service.save(undefined,{name:'手动检查',prompt:'检查',threadId:thread.id,schedule:{frequency:'MINUTELY',interval:10}});
  const stored=JSON.stringify(service.tasks);
  await Promise.all([service.runNow(task.id,'same-request',task.updatedAt),service.runNow(task.id,'same-request',task.updatedAt)]);
  assert.equal(calls.length,1);assert.equal(JSON.stringify(service.tasks),stored);
  thread.status='running';await assert.rejects(service.runNow(task.id,'busy-request',task.updatedAt),/正在执行/);
  assert.equal(calls.length,1);
  thread.status='idle';await assert.rejects(service.runNow(task.id,'stale-request',task.updatedAt-1),/状态已改变/);
 }finally{service?.close();if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;await fs.rm(directory,{recursive:true,force:true});}
});

async function withNativeFailure(work){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-native-recovery-'));
 const keys=['ZCODE_DATA_BASE_DIR','ZCODE_STORAGE_DIR','CODEX_MOBILE_CONTROL_HOME'];
 const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 process.env.ZCODE_DATA_BASE_DIR=directory;delete process.env.ZCODE_STORAGE_DIR;
 process.env.CODEX_MOBILE_CONTROL_HOME=path.join(directory,'mobile');
 await fs.mkdir(path.join(directory,'.zcode','v2'),{recursive:true});
 await fs.mkdir(path.join(directory,'.zcode','cli','db'),{recursive:true});
 const db=new DatabaseSync(path.join(directory,'.zcode','v2','tasks-index.sqlite'));
 const sessions=new DatabaseSync(path.join(directory,'.zcode','cli','db','db.sqlite'));
 const now=Date.now();
 try{
  db.exec(`CREATE TABLE automations(automation_id TEXT PRIMARY KEY,prompt TEXT,workspace_path TEXT,model_selection TEXT,mode TEXT,running INTEGER,enabled INTEGER,target_task_id TEXT,lifecycle_status TEXT,updated_at INTEGER,location_kind TEXT,host_id TEXT,bot_delivery_target TEXT,additional_directories TEXT);
   CREATE TABLE automation_runs(run_id TEXT PRIMARY KEY,automation_id TEXT,dispatch_status TEXT,session_id TEXT,outcome TEXT,error TEXT,created_at INTEGER,updated_at INTEGER,model_selection TEXT);`);
  sessions.exec('CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT);CREATE TABLE input_history(session_id TEXT,time_created INTEGER,text TEXT);');
  const selection={providerId:'account:bigmodel-start-plan',modelId:'GLM-5.3-Flash',options:{reasoningLevel:'max'}};
  db.prepare("INSERT INTO automations VALUES(?,?,?,?,?,0,0,NULL,?,?,'local',NULL,NULL,NULL)").run('task','repair Pi',directory,JSON.stringify(selection),'yolo','failed',now);
  db.prepare('INSERT INTO automation_runs VALUES(?,?,?,NULL,NULL,?,?,?,NULL)').run('run','task','failed_to_dispatch','Automation 模型选择不可用，请重新选择模型与思考档位',now-1000,now);
  await work({directory,db,sessions,now,selection});
 }finally{
  sessions.close();db.close();
  for(const key of keys)if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];
  await fs.rm(directory,{recursive:true,force:true});
 }
}

test('native recovery only accepts an unsubmitted terminal model-selection failure',async()=>{
 await withNativeFailure(async({db,sessions,now,selection,directory})=>{
  assert.deepEqual(await zcodeFailedDispatchesAsync(now),[{automationId:'task',runId:'run',prompt:'repair Pi',workspacePath:directory,modelSelection:selection,mode:'yolo'}]);
  const task=db.prepare('SELECT * FROM automations').get(),run=db.prepare('SELECT * FROM automation_runs').get();
  const reject=async sql=>{try{db.exec(sql);assert.deepEqual(await zcodeFailedDispatchesAsync(now),[],sql);}finally{
   db.exec('DELETE FROM automation_runs;DELETE FROM automations');
   db.prepare('INSERT INTO automations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(task));
   db.prepare('INSERT INTO automation_runs VALUES(?,?,?,?,?,?,?,?,?)').run(...Object.values(run));
  }};
  await reject("UPDATE automation_runs SET session_id='already-sent'");
  await reject("UPDATE automation_runs SET dispatch_status='dispatching'");
  await reject("UPDATE automation_runs SET error='abnormal activity blocked'");
  await reject("UPDATE automation_runs SET outcome='completed'");
  await reject("UPDATE automation_runs SET model_selection='{}'");
  await reject("UPDATE automation_runs SET updated_at=updated_at-1200001");
  await reject("UPDATE automations SET running=1");
  await reject("UPDATE automations SET enabled=1");
  await reject("UPDATE automations SET lifecycle_status='paused'");
  await reject("UPDATE automations SET updated_at=updated_at+1000");
  await reject("UPDATE automations SET target_task_id='bound-session'");
  await reject("UPDATE automations SET location_kind='remote'");
  await reject("UPDATE automations SET host_id='remote-host'");
  await reject("UPDATE automations SET bot_delivery_target='{}'");
  await reject("UPDATE automations SET additional_directories='[\"F:/other\"]'");
  await reject("UPDATE automations SET model_selection='{}'");
  await reject("UPDATE automations SET model_selection='not-json'");
  await reject("INSERT INTO automation_runs SELECT 'new-run',automation_id,'dispatched','new-session',NULL,NULL,created_at+1,updated_at,NULL FROM automation_runs");
  sessions.prepare('INSERT INTO session VALUES(?,?)').run('manual',directory);
  sessions.prepare('INSERT INTO input_history VALUES(?,?,?)').run('manual',now,'repair Pi\nmanual continuation');
  assert.deepEqual(await zcodeFailedDispatchesAsync(now),[],'a manual alternate-channel send prevents a duplicate');
  assert.equal(db.prepare('SELECT dispatch_status FROM automation_runs').get().dispatch_status,'failed_to_dispatch','native evidence remains unchanged');
 });
});

test('native recovery waits for an idle workspace and deduplicates across scans and restarts',async()=>{
 await withNativeFailure(async({directory})=>{
  const calls=[],threads=[{id:'zcode-live',status:'running',projectPath:directory}];
  const file=path.join(directory,'receipts.json');
  let receipts=new CommandReceipts(file),service;
  const options={threads:()=>threads,target:async()=>undefined,run:async()=>{},recoverNativeZcode:async(task,requestId)=>{
   if(await receipts.get(requestId))return;
   await receipts.run({type:'thread.start',requestId,model:task.modelSelection.modelId,effort:task.modelSelection.options.reasoningLevel},async()=>{calls.push({task,requestId});},()=>{});
  }};
  try{
   service=new HarnessAutomations(options);
   await service.tick();assert.equal(calls.length,0);
   threads[0].status='idle';service.nextNativeRecoveryAt=0;
   await service.tick();assert.equal(calls.length,1);
   assert.equal(calls[0].requestId,'zcode-recovery:run');assert.equal(calls[0].task.mode,'yolo');
   service.nextNativeRecoveryAt=0;await service.tick();assert.equal(calls.length,1);
   service.close();receipts.close();receipts=new CommandReceipts(file);service=new HarnessAutomations(options);
   await service.tick();assert.equal(calls.length,1,'persisted receipt prevents a resend after restart');
  }finally{service?.close();receipts.close();}
 });
});

test('agy-desktop automations stay isolated from antigravity CLI, normalize legacy tasks, and wait for idle before dispatch',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-agy-desktop-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;process.env.CODEX_MOBILE_CONTROL_HOME=directory;
 let service;
 try{
  const desktopA={id:'antigravity-desk-a',title:'桌面任务A',projectPath:'',status:'running',updatedAt:'2026-12-01T00:00:00.000Z'};
  const desktopB={id:'antigravity-desk-b',title:'桌面任务B',projectPath:'F:/work',status:'idle',updatedAt:'2026-12-01T01:00:00.000Z'};
  const cliThread={id:'antigravity-cli-1',title:'CLI会话',projectPath:'F:/cli',status:'idle',updatedAt:'2026-12-01T02:00:00.000Z'};
  const all=[desktopA,desktopB,cliThread];
  const harnessOf=id=>id.startsWith('antigravity-desk-')?'agy-desktop':id.startsWith('antigravity-')?'antigravity':'codex';
  const legacyId='gateway-legacy-agy-desktop',now=Date.now()+60000;
  await fs.writeFile(path.join(directory,'harness-automations.json'),JSON.stringify([{
   id:legacyId,name:'旧版桌面任务',prompt:'检查桌面状态',status:'ACTIVE',threadId:desktopA.id,harness:'antigravity',
   schedule:{frequency:'MINUTELY',interval:5},anchor:now,nextRunAt:now,lastRunAt:null,updatedAt:100,
  }]));
  const runs=[];
  service=new HarnessAutomations({
   threads:()=>all,
   harnessOf,
   target:async id=>all.find(t=>t.id===id),
   run:async(task,requestId)=>{runs.push({task,requestId});},
  });
  await service.start();
  const desktopTargets=await service.targets('',60,'agy-desktop');
  assert.deepEqual(desktopTargets.threads.map(t=>t.id),[desktopB.id,desktopA.id]);
  const cliTargets=await service.targets('',60,'antigravity');
  assert.deepEqual(cliTargets.threads.map(t=>t.id),[cliThread.id]);
  const legacyList=await service.list('agy-desktop');
  assert.equal(legacyList.automations.length,1);
  assert.equal(legacyList.automations[0].harness,'agy-desktop');
  assert.equal((await service.list('antigravity')).automations.length,0);
  await assert.rejects(service.runNow(legacyId,'11111111-1111-4111-8111-111111111111',100),/正在执行/);
  desktopA.status='idle';
  const manual=await service.runNow(legacyId,'11111111-1111-4111-8111-111111111111',100);
  assert.equal(manual.status,'dispatched');assert.equal(runs.length,1);
  const created=await service.save(undefined,{name:'桌面定时',prompt:'巡检工作区',threadId:desktopB.id,schedule:{frequency:'MINUTELY',interval:10}});
  assert.equal(created.harness,'agy-desktop');assert.equal(created.threadId,desktopB.id);
  await assert.rejects(service.save(created.id,{threadId:cliThread.id}),/相同执行器/);
  await assert.rejects(service.save(created.id,{model:'antigravity::desktop/test'}),/会话模型/);
  await service.save(created.id,{threadId:desktopA.id});
  assert.equal((await service.list('agy-desktop')).automations.find(t=>t.id===created.id)?.threadId,desktopA.id);
  service.tasks.find(t=>t.id===created.id).nextRunAt=Date.now()-1000;
  await service.tick();
  assert.equal(runs.length,2);
  assert.equal(runs[1].task.threadId,desktopA.id);
  assert.equal(permittedPublicRequest('GET','/api/automations?harness=agy-desktop'),true);
 }finally{service?.close();if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;await fs.rm(directory,{recursive:true,force:true});}
});
