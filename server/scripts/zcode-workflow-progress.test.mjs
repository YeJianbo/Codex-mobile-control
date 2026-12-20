import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {zcodeRun} from '../src/services/zcodeClient.ts';
import {zcodeToolStream} from '../src/services/zcodeStream.ts';
import {agentUpdates,planEntriesText} from '../src/services/agentProtocol.ts';
import {zcodeWorkflowProgressSummary,zcodeWorkflowProgressEvent} from '../src/services/zcodeWorkflowProgress.ts';
import {readZcodeNativeEvents,ZcodeNativeSessions} from '../src/services/zcodeNativeSessions.ts';
import {closeHistoryWorkers} from '../src/services/historyWorkers.ts';

// The real ZCode database (read-only) backs every replay assertion below, so
// the mappings are verified against actual workflow runs instead of fixtures.
const realDbDir='C:/Users/YeJianbo/.zcode/cli';
const realDbFile=path.join(realDbDir,'db','db.sqlite');
const realDbAvailable=fs.existsSync(realDbFile);
const openRealDb=()=>new DatabaseSync(realDbFile,{readOnly:true});

function fixture(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-workflow-'));
 const oldBase=process.env.ZCODE_DATA_BASE_DIR,oldConfig=process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,oldPersonal=process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
 const file=path.join(home,'provider.json');fs.writeFileSync(file,JSON.stringify({revision:1,config:{providerConfigRules:{providerRules:[]}}}));
 process.env.ZCODE_DATA_BASE_DIR=home;process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=file;process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=path.join(home,'personal.json');
 t.after(()=>{for(const [key,value] of [['ZCODE_DATA_BASE_DIR',oldBase],['ZCODE_BUILTIN_PROVIDER_CONFIG_FILE',oldConfig],['ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',oldPersonal]])if(value===undefined)delete process.env[key];else process.env[key]=value;fs.rmSync(home,{recursive:true,force:true});});
 return home;
}
function processMock(onRequest,onResponse=()=>{}){
 let exit;const done=new Promise(resolve=>exit=resolve),stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
 let buffer='';const requests=[];
 const emit=value=>stdout.write(JSON.stringify(value)+'\n');
 stdin.on('data',data=>{buffer+=data;for(let index;(index=buffer.indexOf('\n'))>=0;){const value=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);requests.push(value);setImmediate(()=>value.method?onRequest(value,emit,exit):onResponse(value,emit,exit));}});
 return {stdin,stdout,stderr,then:done.then.bind(done),kill:()=>{stdout.end();stderr.end();exit({exitCode:0});},requests,emit,exit};
}
/** One real payload sample per dwf_event kind, plus per-kind ordering for the wire probe. */
function realPayloadSamples(){
 const db=openRealDb();
 try{
  const samples={};
  for(const {type} of db.prepare('SELECT DISTINCT type FROM dwf_event ORDER BY type').all()){
   const row=db.prepare('SELECT payload_json,time_created FROM dwf_event WHERE type=? ORDER BY id LIMIT 1').get(type);
   samples[type]={payload:JSON.parse(row.payload_json),timeCreated:row.time_created};
  }
  return samples;
 }finally{db.close();}
}
const wireOrder=['run-started','run-launched','phase-entered','actor-created','node-queued','node-dispatched','node-executing','node-waiting','node-progress','node-settled','concurrency-changed','usage-updated','log','artifact-published','run-settled','import-cache-closed'];

test('every real workflow.run.progress payload kind maps to a workflow.progress timeline record',async t=>{
 if(!realDbAvailable)return t.skip('real ZCode database not available');
 fixture(t);
 const samples=realPayloadSamples();
 const missing=wireOrder.filter(kind=>!samples[kind]);
 assert.deepEqual(missing,[],`real database must contain every wire kind (missing: ${missing})`);
 const runId=samples['run-started'].payload.runId;
 const traceId='trace-'+runId;
 let child;
 const launch=()=>child=processMock((request,emit)=>{
  const {id,method,params}=request;
  if(method==='session/send'){
   emit({id,result:{accepted:true}});
   wireOrder.forEach((kind,index)=>emit({method:'session/event',params:{sessionId:params.sessionId,type:'workflow.run.progress',
    eventId:`evt-${index}`,seq:index+1,timestamp:samples[kind].timeCreated,traceId,payload:samples[kind].payload}}));
   emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',payload:{response:'done',resultType:'success'}}});
  }else emit({id,result:method==='session/usage'?{inputTokens:1,outputTokens:1,totalTokens:2,reasoningTokens:0,cacheReadTokens:0,cacheCreationTokens:0}:{projection:{}}});
 });
 const run=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 const output=[];run.stdout.on('data',data=>output.push(...data.toString().trim().split('\n').map(JSON.parse)));
 assert.equal((await run).exitCode,0);
 const records=output.filter(row=>row.type==='workflow.progress');
 assert.equal(records.length,wireOrder.length,'all 16 kinds must reach the timeline');
 // runId is only carried on run payloads; later kinds must inherit it.
 assert(records.every(row=>row.runId===runId),'runId attribution must survive every kind');
 assert.deepEqual(records.map(row=>row.kind),wireOrder);
 for(const [index,record] of records.entries()){
  assert.deepEqual(record.payload,samples[record.kind].payload,'native payload must pass through untouched');
  assert.equal(record.seq,index+1);assert.equal(record.traceId,traceId);
  assert.equal(record.timestamp,samples[record.kind].timeCreated);
  const updates=agentUpdates('zcode',record);
  assert.equal(updates.length,1);
  assert.equal(updates[0].kind,'workflow');
  assert.equal(updates[0].workflowKind,record.kind);
  assert.equal(updates[0].runId,runId);
  assert.equal(updates[0].text,zcodeWorkflowProgressSummary(record.kind,record.payload));
  assert(updates[0].text.length>0);
 }
 const textOf=kind=>agentUpdates('zcode',records.find(row=>row.kind===kind))[0].text;
 assert.equal(textOf('run-settled'),'工作流结束：completed');
 assert(textOf('run-launched').includes(samples['run-launched'].payload.phaseNames[0]));
 assert(textOf('artifact-published').includes(samples['artifact-published'].payload.artifact.title));
 assert(textOf('artifact-published').includes('字节'));
 assert(textOf('node-progress').includes(`${samples['node-progress'].payload.toolCalls} 次工具调用`));
 assert(textOf('concurrency-changed').includes(`${samples['concurrency-changed'].payload.previous} → ${samples['concurrency-changed'].payload.next}`));
 assert(textOf('usage-updated').includes(String(samples['usage-updated'].payload.spentTokens)));
 assert(textOf('node-waiting').includes(samples['node-waiting'].payload.cause));
 assert(textOf('log').includes(samples['log'].payload.message));
 assert(textOf('import-cache-closed').includes(samples['import-cache-closed'].payload.cause));
 // The bundle also knows two kinds the local database has never recorded.
 assert.equal(zcodeWorkflowProgressSummary('node-repairing',{instance:{siteId:'ask#9',ordinal:2}}),'节点修复中：ask#9@2');
 assert.equal(zcodeWorkflowProgressSummary('node-nudged',{instance:{siteId:'ask#9'}}),'节点被重新推动：ask#9');
 assert.equal(zcodeWorkflowProgressSummary('never-seen',{}),'工作流事件：never-seen');
 // Repeated node states collapse onto one item per subject; one-shot kinds stay distinct.
 const collapsed=zcodeWorkflowProgressEvent('t',{runId,kind:'node-executing',payload:{type:'node-executing',instance:{siteId:'ask#3',ordinal:1}},seq:1});
 const collapsedAgain=zcodeWorkflowProgressEvent('t',{runId,kind:'node-executing',payload:{type:'node-executing',instance:{siteId:'ask#3',ordinal:1}},seq:2});
 assert.equal(collapsed.itemId,collapsedAgain.itemId);
 assert.notEqual(zcodeWorkflowProgressEvent('t',{runId,kind:'log',payload:{type:'log',message:'a'},seq:3}).itemId,
  zcodeWorkflowProgressEvent('t',{runId,kind:'log',payload:{type:'log',message:'b'},seq:4}).itemId);
 assert.equal(collapsed.runId,runId);assert.equal(collapsed.actorId,undefined);
 assert.equal(zcodeWorkflowProgressEvent('t',{runId,kind:'actor-created',payload:{type:'actor-created',actor:{siteId:'actor#1',ordinal:1},name:'实施工程师'}}).actorId,'actor#1');
});

test('the real workflow run replays from dwf_event rows with identical payloads and ordering',async t=>{
 if(!realDbAvailable)return t.skip('real ZCode database not available');
 const previous=process.env.ZCODE_STORAGE_DIR;
 process.env.ZCODE_STORAGE_DIR=realDbDir;
 t.after(async()=>{await closeHistoryWorkers();if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;});
 const db=openRealDb();
 const parent='sess_3fe5c741-c0c8-4244-8147-dc0b7f7c7f3a';
 const rows=db.prepare('SELECT e.id,e.sequence,e.type,e.payload_json,e.time_created FROM dwf_event e JOIN dwf_run r ON r.id=e.run_id WHERE r.parent_session_id=? ORDER BY e.time_created,e.id').all(parent);
 const run=db.prepare('SELECT id,name FROM dwf_run WHERE parent_session_id=? ORDER BY time_created LIMIT 1').get(parent);
 const childCount=db.prepare("SELECT COUNT(*) n FROM session WHERE task_type='workflow_child'").get().n;
 db.close();
 const events=(await readZcodeNativeEvents(parent,'zcode-replay','completed')).events??[];
 const workflow=events.filter(row=>row.type==='workflow.progress');
 assert.equal(workflow.length,rows.length,'every real dwf_event row must replay');
 for(const [index,event] of workflow.entries()){
  const row=rows[index];
  assert.deepEqual(event.payload,JSON.parse(row.payload_json),`payload ${row.type}#${row.sequence} must survive replay`);
  assert.equal(event.kind,row.type);
  assert.equal(event.seq,row.sequence);
  assert.equal(event.runId,run.id);
  assert.equal(event.runLabel,run.name);
  assert.equal(event.eventId,`zcode-history:${parent}:dwf:${row.id}`);
  assert.equal(event.createdAt,new Date(row.time_created).toISOString());
 }
 // Interleaved by native time across the whole transcript.
 const times=events.map(row=>Date.parse(row.createdAt));
 assert(times.every((at,index)=>index===0||at>=times[index-1]),'replayed events must stay time-ordered');
 assert(events.some(row=>row.type==='user.message'),'the transcript itself still replays');
 const settled=workflow.find(row=>row.kind==='run-settled');
 assert.equal(settled.text,'工作流结束：completed');
 const artifact=workflow.find(row=>row.kind==='artifact-published');
 assert(artifact.text.includes('科研工作台审查报告'));
 const launched=workflow.find(row=>row.kind==='run-launched');
 for(const phase of launched.payload.phaseNames)assert(launched.text.includes(phase));
 // workflow_child sessions join the sidebar with parent + run attribution.
 const index=new ZcodeNativeSessions();
 try{
  const sessions=await index.list();
  const children=sessions.filter(session=>session.thread.subagent?.runId?.startsWith('dwfrun-'));
  assert.equal(children.length,childCount,'every real workflow_child session must be indexed');
  const child=sessions.find(session=>session.sessionId==='sess_dwf-dwfrun-097de18a-e5a4-416c-b90f-0ebffd64ee2c-actor_1_1');
  assert(child,'the real run actor session must appear');
  assert.equal(child.thread.subagent.role,'zcode-workflow');
  assert.equal(child.thread.subagent.runId,'dwfrun-097de18a-e5a4-416c-b90f-0ebffd64ee2c');
  assert.equal(child.thread.subagent.parentThreadId,'zcode-'+parent);
 }finally{index.close();}
});

test('the real todo table replays as the current plan.updated card',async t=>{
 if(!realDbAvailable)return t.skip('real ZCode database not available');
 const previous=process.env.ZCODE_STORAGE_DIR;
 process.env.ZCODE_STORAGE_DIR=realDbDir;
 t.after(async()=>{await closeHistoryWorkers();if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;});
 const db=openRealDb();
 const session=db.prepare('SELECT session_id,COUNT(*) n FROM todo GROUP BY session_id ORDER BY n DESC LIMIT 1').get();
 const todos=db.prepare('SELECT content,status,priority,position,time_updated FROM todo WHERE session_id=? ORDER BY position').all(session.session_id);
 const todoWrites=db.prepare("SELECT COUNT(*) n FROM part WHERE session_id=? AND json_extract(data,'$.tool')='TodoWrite'").get(session.session_id).n;
 db.close();
 assert(todos.length>0,'the fixture session must hold real todo rows');
 const events=(await readZcodeNativeEvents(session.session_id,'zcode-todo','completed')).events??[];
 const plans=events.filter(row=>row.type==='plan.updated');
 assert(plans.length>0,'todo history must surface plan cards');
 const expected=planEntriesText(todos);
 assert.equal(plans.at(-1).text,expected,'the last replayed plan must equal the todo table state');
 assert(plans.at(-1).text.includes('✓')||plans.at(-1).text.includes('进行中')||plans.at(-1).text.includes('待开始'));
 assert.equal(plans.at(-1).title,'任务计划');
 if(todoWrites>0)assert(plans.some(row=>row.eventId.endsWith(':plan')),'TodoWrite tool snapshots replay as plan updates');
});

test('TodoWrite input.todos stream into the existing plan.updated pipeline',()=>{
 const output=[],stream=zcodeToolStream(record=>output.push(record));
 // Real TodoWrite input shape (part call_utXSaSJFabpyRabaUaMukwjN in db.sqlite).
 stream('model.streaming',{kind:'tool_input_start',toolCallId:'call_todo',toolName:'TodoWrite',input:{todos:[
  {content:'Build and verify candidate paper metadata',priority:'high',status:'in_progress'},
  {content:'Extract exact DP notions',priority:'high',status:'pending'}]}});
 const plan=output.find(row=>row.type==='plan');
 assert(plan,'TodoWrite must emit a plan record');
 assert.deepEqual(plan.entries,[{content:'Build and verify candidate paper metadata',priority:'high',status:'in_progress'},
  {content:'Extract exact DP notions',priority:'high',status:'pending'}]);
 // The tool row itself is untouched (still a tool_use record).
 assert(output.some(row=>row.type==='assistant'&&row.message.content[0].type==='tool_use'&&row.message.content[0].name==='TodoWrite'));
 // Duplicate input must not duplicate the card; a changed list emits again.
 const before=output.filter(row=>row.type==='plan').length;
 stream('tool.updated',{toolCallId:'call_todo',toolName:'TodoWrite',kind:'progress',input:{todos:[
  {content:'Build and verify candidate paper metadata',priority:'high',status:'in_progress'},
  {content:'Extract exact DP notions',priority:'high',status:'pending'}]}});
 assert.equal(output.filter(row=>row.type==='plan').length,before,'unchanged todos must dedupe');
 stream('tool.updated',{toolCallId:'call_todo',toolName:'TodoWrite',kind:'progress',input:{todos:[
  {content:'Build and verify candidate paper metadata',priority:'high',status:'completed'},
  {content:'Extract exact DP notions',priority:'high',status:'in_progress'}]}});
 const updated=output.filter(row=>row.type==='plan').at(-1);
 assert.equal(updated.entries[0].status,'completed');
 // The part.upserted path (history-driven tools) produces the same record.
 stream('part.upserted',{part:{type:'tool',callID:'call_todo2',tool:'TodoWrite',state:{status:'completed',input:{todos:[{content:'收尾',status:'pending'}]}}}});
 assert.deepEqual(output.filter(row=>row.type==='plan').at(-1).entries,[{content:'收尾',priority:undefined,status:'pending'}]);
 // Non-plan tools stay silent.
 stream('model.streaming',{kind:'tool_input_start',toolCallId:'call_bash',toolName:'Bash',input:{command:'ls'}});
 assert(!output.some(row=>row.type==='plan'&&row.entries?.[0]?.content==='ls'));
 // And the record flows through the shared plan text mapping.
 assert.equal(agentUpdates('zcode',plan)[0].kind,'plan');
 assert.equal(agentUpdates('zcode',plan)[0].text,'进行中 Build and verify candidate paper metadata\n待开始 Extract exact DP notions');
 assert.equal(planEntriesText([{content:'a',status:'completed'},{content:'b',status:'in_progress'},{content:'c'}]),'✓ a\n进行中 b\n待开始 c');
});

test('timeline_event separators map by their real fields instead of being dropped',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-timeline-')),previous=process.env.ZCODE_STORAGE_DIR;
 process.env.ZCODE_STORAGE_DIR=root;fs.mkdirSync(path.join(root,'db'));
 t.after(async()=>{await closeHistoryWorkers();if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;fs.rmSync(root,{recursive:true,force:true});});
 const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
 db.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
  CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
  CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
  CREATE TABLE todo(session_id TEXT,content TEXT,status TEXT,priority TEXT,position INTEGER,time_created INTEGER,time_updated INTEGER);`);
 const native='sess_timeline',now=1794229169906;
 db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','分隔条会话','interactive',now,now+9000);
 let sequence=0;
 const message=(id,data={},time=now)=>db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(id,native,++sequence,time,time+1,JSON.stringify({role:'assistant',time:{created:time},anchor:{turnId:'t1'},finish:'tool-calls',semantics:{kind:'assistant_response',uiVisibility:'visible'},...data}));
 const part=(id,parent,data,time=now)=>db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run(id,parent,native,0,time,time,JSON.stringify(data));
 message('u1',{role:'user',semantics:{kind:'user_prompt',uiVisibility:'visible'}},now);
 part('u1-text','u1',{type:'text',text:'开始'});
 // A plain assistant turn so the timeline messages sit inside a real turn.
 message('a1',{},now+100);
 part('a1-tool','a1',{type:'tool',callID:'call_x',tool:'Read',state:{status:'completed',input:{path:'a'},output:'ok'}},now+110);
 // Model switch separator (fields mirror msg_part_msvszidw_… in db.sqlite).
 message('sep-model',{time:{created:now+200,completed:now+201},finish:'completed',semantics:{kind:'timeline_event'}},now+200);
 part('sep-model-part','sep-model',{type:'timeline',timelineType:'model_change',display:'separator',status:'completed',
  fromModelSelection:{providerId:'66720fb0',modelId:'grok-4.6',label:'66720fb0/grok-4.6'},
  toModelSelection:{providerId:'fb654efc',modelId:'gpt-5.6-sol',options:{reasoningLevel:'medium'},label:'fb654efc/gpt-5.6-sol'}},now+210);
 // Goal verification separator (fields mirror the goal_verification sample).
 message('sep-goal',{time:{created:now+300,completed:now+301},finish:'completed',semantics:{kind:'timeline_event'}},now+300);
 part('sep-goal-part','sep-goal',{type:'timeline',timelineType:'goal_verification',display:'separator',status:'completed',
  verification:{passed:false,reason:'目标未达成：测试仍然失败'}},now+310);
 // Compaction separator.
 message('sep-compact',{time:{created:now+400,completed:now+401},finish:'interrupted',semantics:{kind:'timeline_event'}},now+400);
 part('sep-compact-part','sep-compact',{type:'timeline',timelineType:'context_compaction',display:'separator',status:'interrupted',
  trigger:'auto',phase:'pre_request',compactReason:'context_limit',preCompactTokenCount:298627},now+410);
 // Turn closes normally afterwards.
 message('a2',{time:{created:now+500,completed:now+501},finish:'stop'},now+500);
 part('a2-text','a2',{type:'text',text:'完成'},now+510);
 db.prepare("UPDATE session SET last_outcome='completed',time_updated=? WHERE id=?").run(now+600,native);
 db.close();
 const events=(await readZcodeNativeEvents(native,'zcode-timeline','completed')).events??[];
 // A model switch is a separator event, not reply text: sending it as
 // message.delta merged it into the assistant's prose on the phone.
 const models=events.filter(row=>row.type==='model.changed');
 assert.equal(models.length,1);
 assert.equal(models[0].fromModel,'grok-4.6');
 assert.equal(models[0].toModel,'gpt-5.6-sol');
 assert.equal(models[0].text,'模型切换：grok-4.6 → gpt-5.6-sol');
 assert.equal(events.filter(row=>row.type==='message.delta'&&row.text.includes('模型切换')).length,0);
 const goals=events.filter(row=>row.itemId==='sep-goal-part:goal');
 assert.deepEqual(goals.map(row=>row.type),['tool.started','tool.completed']);
 assert.equal(goals[0].title,'目标校验未通过');
 assert.equal(goals[0].detail,'目标未达成：测试仍然失败');
 assert.equal(goals[1].status,'error');
 const compact=events.find(row=>row.type==='context.compaction'&&row.eventId.includes('sep-compact'));
 assert.equal(compact.status,'cancelled');
 assert.equal(compact.title,'上下文压缩中断');
 // Three timeline messages with finish/complete must NOT mint turn completions.
 assert.equal(events.filter(row=>row.type==='turn.completed').length,1);
 // The tool row and reply of the enclosing turn still replay.
 assert(events.some(row=>row.type==='tool.started'&&row.itemId==='call_x'));
 assert(events.some(row=>row.type==='message.delta'&&row.text==='完成'));
});

test('fixture todo rows and dwf runs replay into the shared event shapes',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-dwf-')),previous=process.env.ZCODE_STORAGE_DIR;
 process.env.ZCODE_STORAGE_DIR=root;fs.mkdirSync(path.join(root,'db'));
 t.after(async()=>{await closeHistoryWorkers();if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;fs.rmSync(root,{recursive:true,force:true});});
 const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
 db.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,title TEXT,task_type TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER,time_deleted INTEGER,last_outcome TEXT);
  CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
  CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
  CREATE TABLE todo(session_id TEXT,content TEXT,status TEXT,priority TEXT,position INTEGER,time_created INTEGER,time_updated INTEGER);
  CREATE TABLE dwf_run(id TEXT PRIMARY KEY,parent_session_id TEXT,cwd TEXT,name TEXT,script_text TEXT,script_hash TEXT,args_json TEXT,tool_call_id TEXT,resumed_from TEXT,caps_max_concurrency INTEGER,spent_tokens INTEGER,status TEXT,result_json TEXT,failure_json TEXT,time_created INTEGER,time_updated INTEGER);
  CREATE TABLE dwf_event(id integer primary key autoincrement,run_id text not null,sequence integer not null,type text not null,payload_json text not null,time_created integer not null,unique(run_id,sequence));`);
 const now=1794115831144,native='sess_dwf_parent',runId='dwfrun-fixture-1';
 db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(native,'/project','工作流会话','interactive',now,now+3000);
 db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('m1',native,1,now,now,JSON.stringify({role:'user',time:{created:now},anchor:{turnId:'t1'},semantics:{kind:'user_prompt',uiVisibility:'visible'}}));
 db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run('m1-text','m1',native,0,now,now,JSON.stringify({type:'text',text:'跑工作流'}));
 db.prepare('INSERT INTO dwf_run VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(runId,native,'/project','夜间界面优化','','','', '',null,10,111650024,'completed',null,null,now,now+2000);
 const events=[
  [1,'run-started',{type:'run-started',runId,caps:{maxConcurrency:10}},now+10],
  [2,'phase-entered',{type:'phase-entered',name:'回滚到备份',ordinal:1},now+20],
  [3,'node-executing',{type:'node-executing',instance:{siteId:'ask#3',ordinal:3}},now+30],
  [4,'node-progress',{type:'node-progress',instance:{siteId:'ask#3',ordinal:3},turn:1,toolCalls:20,lastTool:{name:'submit_result'}},now+40],
  [5,'run-settled',{type:'run-settled',status:'completed'},now+50]];
 for(const [seq,type,payload,time] of events)db.prepare('INSERT INTO dwf_event(run_id,sequence,type,payload_json,time_created) VALUES(?,?,?,?,?)').run(runId,seq,type,JSON.stringify(payload),time);
 // TodoWrite snapshot + todo table state that differs afterwards.
 db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('m2',native,2,now+60,now+60,JSON.stringify({role:'assistant',time:{created:now+60},anchor:{turnId:'t1'},finish:'tool-calls',semantics:{kind:'assistant_response',uiVisibility:'visible'}}));
 db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run('m2-todo','m2',native,0,now+70,now+70,JSON.stringify({type:'tool',callID:'call_t',tool:'TodoWrite',state:{status:'completed',input:{todos:[{content:'第一步',status:'in_progress'}]}}}));
 db.prepare('INSERT INTO todo VALUES(?,?,?,?,?,?,?)').run(native,'第一步','completed','high',0,now,now+80);
 db.prepare('INSERT INTO todo VALUES(?,?,?,?,?,?,?)').run(native,'第二步','pending','medium',1,now,now+80);
 // A separate session with no todo/workflow extras still maps its transcript
 // without any stitched plan rows.
 const plainNative='sess_plain';
 db.prepare('INSERT INTO session VALUES(?,NULL,?,?,?,?,?,NULL,NULL,NULL)').run(plainNative,'/project','无附加会话','interactive',now,now+100);
 db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run('plain-m1',plainNative,1,now,now,JSON.stringify({role:'user',anchor:{turnId:'t1'},semantics:{uiVisibility:'visible'}}));
 db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?,?)').run('plain-p1','plain-m1',plainNative,0,now,now,JSON.stringify({type:'text',text:'跑工作流'}));
 db.prepare("UPDATE session SET last_outcome='completed',time_updated=? WHERE id=?").run(now+100,native);
 db.close();
 const replayed=(await readZcodeNativeEvents(native,'zcode-dwf','completed')).events??[];
 const workflow=replayed.filter(row=>row.type==='workflow.progress');
 assert.deepEqual(workflow.map(row=>row.kind),['run-started','phase-entered','node-executing','node-progress','run-settled']);
 for(const [index,row] of workflow.entries()){
  assert.deepEqual(row.payload,events[index][2]);
  assert.equal(row.seq,events[index][0]);
  assert.equal(row.runId,runId);assert.equal(row.runLabel,'夜间界面优化');
  assert.equal(row.eventId,`zcode-history:${native}:dwf:${index+1}`);
 }
 assert.equal(workflow.find(row=>row.kind==='node-progress').text,'节点进行中：ask#3@3 第 1 轮 · 20 次工具调用（最近 submit_result）');
 assert(workflow.every(row=>row.turnId==='t1'),'replay workflow events carry the enclosing native turn id');
 // Workflow events interleave with the transcript by time, not append.
 const textIndex=replayed.findIndex(row=>row.type==='user.message');
 const startedIndex=replayed.findIndex(row=>row.type==='workflow.progress');
 const settledIndex=replayed.findLastIndex(row=>row.type==='workflow.progress');
 const endedIndex=replayed.findLastIndex(row=>row.type==='turn.completed');
 assert(startedIndex>textIndex,'workflow rows start after the launching message');
 assert(settledIndex<endedIndex,'the run settles before the replayed turn completes');
 // Plans: the TodoWrite snapshot, then the newer todo-table state.
 const plans=replayed.filter(row=>row.type==='plan.updated');
 assert.deepEqual(plans.map(row=>row.text),['进行中 第一步','✓ 第一步\n待开始 第二步']);
 // A plain transcript session without extras stays free of plan.updated rows.
 const plain=(await readZcodeNativeEvents(plainNative,'thread','completed')).events??[];
 assert.equal(plain.find(row=>row.type==='user.message').text,'跑工作流');
 assert.equal(plain.filter(row=>row.type==='plan.updated').length,0);
});
