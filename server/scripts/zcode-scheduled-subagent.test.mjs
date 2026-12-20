import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {readZcodeScheduledRun} from '../dist/services/zcodeScheduledRun.js';
import {CrossHarnessTasks} from '../dist/services/crossHarnessTasks.js';
import {randomUUID} from 'node:crypto';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-scheduled-subagent-'));
const files={runs:path.join(dir,'runs.sqlite'),sessions:path.join(dir,'sessions.sqlite')};
const runs=new DatabaseSync(files.runs),db=new DatabaseSync(files.sessions);
try{
  runs.exec('CREATE TABLE automation_runs(run_id TEXT,automation_id TEXT,created_at INTEGER,session_id TEXT,outcome TEXT,dispatch_status TEXT,error TEXT)');
  db.exec(`CREATE TABLE session_input(id TEXT,session_id TEXT,status TEXT,promoted_message_id TEXT);
    CREATE TABLE message(id TEXT,session_id TEXT,data TEXT);
    CREATE TABLE part(id TEXT,session_id TEXT,message_id TEXT,time_updated INTEGER,data TEXT);
    CREATE TABLE turn_usage(session_id TEXT,turn_id TEXT,status TEXT,input_tokens INTEGER,output_tokens INTEGER,computed_total_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER,cache_creation_input_tokens INTEGER);
    CREATE TABLE model_usage(session_id TEXT,turn_id TEXT,error_message TEXT,started_at INTEGER);`);
  const read=(cursor)=>readZcodeScheduledRun('a','s',cursor,files);
  assert.equal(read().status,'scheduled');
  db.prepare('INSERT INTO turn_usage VALUES(?,?,?,?,?,?,?,?,?)').run('s','old','completed',100,2,102,0,0,0);
  runs.prepare('INSERT INTO automation_runs VALUES(?,?,?,?,?,?,?)').run('r','a',1,'s','completed','dispatched',null);
  assert.equal(read().status,'dispatched','scheduler admission cannot complete a model turn');
  runs.prepare('UPDATE automation_runs SET session_id=NULL').run();
  assert.equal(readZcodeScheduledRun('a',undefined,undefined,files).status,'dispatched','unbound admission is not model completion');
  runs.prepare("UPDATE automation_runs SET session_id='s'").run();
  db.prepare('INSERT INTO session_input VALUES(?,?,?,?)').run('queue_r','s','admitted',null);
  assert.equal(read().status,'queued');
  db.prepare('INSERT INTO message VALUES(?,?,?)').run('user','s',JSON.stringify({role:'user',anchor:{turnId:'new'}}));
  db.prepare("UPDATE session_input SET status='promoted',promoted_message_id='user'").run();
  assert.equal(read().status,'started','a previous completed turn cannot finish the new round');
  db.prepare('INSERT INTO message VALUES(?,?,?)').run('assistant','s',JSON.stringify({role:'assistant',anchor:{turnId:'new'}}));
  db.prepare('INSERT INTO message VALUES(?,?,?)').run('old-assistant','s',JSON.stringify({role:'assistant',anchor:{turnId:'old'}}));
  db.prepare('INSERT INTO part VALUES(?,?,?,?,?)').run('old-part','s','old-assistant',11,JSON.stringify({type:'text',text:'must not leak'}));
  const insert=db.prepare('INSERT INTO part VALUES(?,?,?,?,?)');
  for(let i=0;i<130;i++)insert.run('p'+String(i).padStart(3,'0'),'s','assistant',10+i,JSON.stringify({type:'text',text:'new '+i}));
  let snapshot=read();assert.equal(snapshot.parts.length,128);assert.equal(snapshot.drained,false);assert.equal(snapshot.parts.some(x=>x.id==='old-part'),false);
  snapshot=read(snapshot.cursor);assert.equal(snapshot.parts.length,2);assert.equal(snapshot.drained,true);
  db.prepare('INSERT INTO turn_usage VALUES(?,?,?,?,?,?,?,?,?)').run('s','new','completed',12,3,15,1,5,0);
  snapshot=read(snapshot.cursor);assert.equal(snapshot.status,'completed');assert.equal(snapshot.usage.total_tokens,15);
  runs.prepare("UPDATE automation_runs SET session_id='other'").run();
  assert.throws(()=>read(),/不同会话/);
  const submitted=[],receipts=new Map(),events=new Map();let live=true,nativeState='running';
  const tasksFile=path.join(dir,'cross.sqlite');
  const tasks=new CrossHarnessTasks(tasksFile,{
    submit:async command=>{live=true;submitted.push(command);receipts.set(command.requestId,{state:'accepted',threadId:'zcode-native-fixture'});events.set('zcode-native-fixture',[{type:'turn.started',threadId:'zcode-native-fixture',turnId:'gateway-turn',requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()}]);},
    receipt:async id=>receipts.get(id),requestThread:()=>undefined,events:async id=>events.get(id)||[],running:()=>live,connected:()=>true,
    nativeState:async()=>({state:nativeState,result:nativeState==='completed'?'native result':''}),interrupt:async()=>{},relate:()=>{},allowsUnattributedStart:()=>false,
  });
  try{
    const input={id:randomUUID(),parentId:'parent',model:'zcode::account/model',projectPath:dir,text:'fixture',execution:'native-schedule'};
    const task=await tasks.create(input);assert.equal(submitted[0].execution,'native-schedule');
    await tasks.create(input);assert.equal(submitted.length,1);
    live=false;assert.equal((await tasks.inspect(task.id)).state,'running','a detached observer must not stop native work');
    nativeState='completed';assert.equal((await tasks.inspect(task.id)).result,'native result');
    await tasks.followup(task.id,{id:randomUUID(),text:'continue'});assert.equal(submitted.at(-1).execution,'native-schedule','followup preserves the native channel');
    assert.equal(submitted.at(-1).threadId,task.childId);
    await assert.rejects(tasks.create({...input,id:randomUUID(),readOnly:true,accessMode:'read'}),/完全访问/);
  }finally{await tasks.close();fs.unlinkSync(tasksFile);}
  console.log('native schedule admission, round binding, bounded progress and usage: ok');
}finally{db.close();runs.close();for(const file of Object.values(files))fs.unlinkSync(file);fs.rmdirSync(dir);}
