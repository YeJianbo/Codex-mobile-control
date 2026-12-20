// ZCode records a model switch as a timeline row, not as reply content. Sending
// it as message.delta merged it into the assistant's prose, so the phone showed
// one long run-on line instead of a separator between turns.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readZcodeNativeEvents} from '../src/services/zcodeNativeSessions.ts';

async function nativeEvents({messages,parts,status='completed',threadId='thread',sessionId='native',timeCreated=1000,timeUpdated=1010}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-model-change-events-')),previous=process.env.ZCODE_STORAGE_DIR;
  process.env.ZCODE_STORAGE_DIR=root;fs.mkdirSync(path.join(root,'db'),{recursive:true});
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  try{
    db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,time_created INTEGER,time_updated INTEGER,time_deleted INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,sequence INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);`);
    db.prepare('INSERT INTO session(id,time_created,time_updated,time_deleted) VALUES(?,?,?,NULL)').run(sessionId,timeCreated,timeUpdated);
    const insertMessage=db.prepare('INSERT INTO message(id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?)');
    messages.forEach((row,index)=>insertMessage.run(row.id,sessionId,typeof row.sequence==='number'?row.sequence:index+1,row.time_created,row.time_updated??row.time_created,typeof row.data==='string'?row.data:JSON.stringify(row.data)));
    const partSequence=new Map(),insertPart=db.prepare('INSERT INTO part(id,message_id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)');
    for(const row of parts){
      let sequence=row.sequence;
      if(typeof sequence!=='number'){sequence=partSequence.get(row.message_id)??0;partSequence.set(row.message_id,sequence+1);}
      insertPart.run(row.id,row.message_id,sessionId,sequence,row.time_created,row.time_updated??row.time_created,typeof row.data==='string'?row.data:JSON.stringify(row.data));
    }
    db.close();
    return (await readZcodeNativeEvents(sessionId,threadId,status)).events??[];
  }finally{
    try{db.close();}catch{}
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
}

async function session(timeline){
  const messages=[{id:'m1',time_created:1000,time_updated:1001,data:JSON.stringify({role:'user',anchor:{turnId:'t1'},time:{created:1000,completed:1001},finish:null})}];
  const parts=[{id:'p1',message_id:'m1',time_created:1000,time_updated:1000,data:JSON.stringify({type:'text',text:'review the code'})}];
  messages.push({id:'m2',time_created:1002,time_updated:1003,data:JSON.stringify({role:'assistant',semantics:{kind:'timeline_event'},anchor:{turnId:'t1'},time:{created:1002,completed:1003},finish:'stop'})});
  parts.push({id:'p2',message_id:'m2',time_created:1002,time_updated:1002,data:JSON.stringify({type:'timeline',...timeline})});
  return nativeEvents({messages,parts});
}

test('a model switch becomes its own separator event, not reply text',async()=>{
  const events=await session({timelineType:'model_change',
    fromModelSelection:{modelId:'zai/GLM-5.3',label:'GLM-5.3'},
    toModelSelection:{modelId:'opencode/deepseek-v4.1-flash',label:'deepseek-v4.1-flash'}});
  const change=events.find(event=>event.type==='model.changed');
  assert.ok(change,'model.changed event missing');
  assert.equal(change.fromModel,'GLM-5.3');
  assert.equal(change.toModel,'deepseek-v4.1-flash');
  assert.equal(change.text,'模型切换：GLM-5.3 → deepseek-v4.1-flash');
  assert.equal(change.itemId,'p2:model');
  // The separator must not leak into the assistant's prose stream.
  assert.equal(events.filter(event=>event.type==='message.delta').length,0);
});

test('a switch with only one side still reports what changed',async()=>{
  const events=await session({timelineType:'model_change',toModelSelection:{modelId:'opencode/deepseek-v4.1-flash'}});
  const change=events.find(event=>event.type==='model.changed');
  assert.equal(change.fromModel,'');
  assert.equal(change.toModel,'deepseek-v4.1-flash');
  assert.equal(change.text,'模型切换：未知 → deepseek-v4.1-flash');
});

test('a failed turn carries its readable reason on turn.completed',async()=>{
  // Native errors nest the text at data.message. Before this contract the phone
  // received a bare {status:'error'} with nothing to show for the failure.
  const messages=[
    {id:'m1',time_created:1000,time_updated:1001,data:JSON.stringify({role:'user',anchor:{turnId:'t1'},time:{created:1000,completed:1001},finish:null})},
    {id:'m2',time_created:1002,time_updated:1003,data:JSON.stringify({role:'assistant',anchor:{turnId:'t1'},
      time:{created:1002,completed:1003},finish:'error',
      error:{name:'AiSdkModelAdapterError',data:{message:'Request workspace is not owned by this CLI',code:'model_request_failed'}}})}];
  const events=await nativeEvents({messages,parts:[],status:'error'});
  const end=events.findLast(event=>event.type==='turn.completed');
  assert.ok(end,'turn.completed missing');
  assert.equal(end.status,'error');
  assert.equal(end.text,'Request workspace is not owned by this CLI');
});

test('a failed turn written with finish=null still terminates and carries the cause',async()=>{
  // Real failed rows have finish=null, time.completed set and an error object.
  // Requiring finish made the projection emit no turn.completed at all, so the
  // chat showed nothing for a failed run.
  const messages=[
    {id:'u1',time_created:1000,time_updated:1001,data:JSON.stringify({role:'user',anchor:{turnId:'t1'},time:{created:1000,completed:1001},finish:null})},
    {id:'a1',time_created:1002,time_updated:1003,data:JSON.stringify({role:'assistant',anchor:{turnId:'t1'},
      time:{created:1002,completed:1003},finish:null,
      error:{name:'AiSdkModelAdapterError',data:{message:'Request workspace is not owned by this CLI',code:'model_request_failed'}}})}];
  const parts=[{id:'p1',message_id:'u1',time_created:1000,time_updated:1000,data:JSON.stringify({type:'text',text:'go'})}];
  const events=await nativeEvents({messages,parts,status:'error'});
  const end=events.findLast(event=>event.type==='turn.completed');
  assert.ok(end,'finish=null 的失败行必须仍产生 turn.completed');
  assert.equal(end.status,'error');
  assert.equal(end.text,'Request workspace is not owned by this CLI');
});

// The runtime can silently reroute a turn to another provider/model (account
// fallback) without writing a model_change row. The replay must still show the
// switch, or the phone keeps displaying the stale pick while another model
// answers for hours.
test('a reroute without a model_change row still becomes a separator',async()=>{
  const messages=[
    {id:'u1',time_created:1000,time_updated:1001,data:JSON.stringify({role:'user',anchor:{turnId:'t1'},time:{created:1000,completed:1001},finish:null})},
    {id:'a1',time_created:1002,time_updated:1003,data:JSON.stringify({role:'assistant',anchor:{turnId:'t1'},
      providerId:'new-provider-2',modelId:'ecnu-max',time:{created:1002,completed:1003},finish:'stop'})},
    {id:'a2',time_created:1004,time_updated:1005,data:JSON.stringify({role:'assistant',anchor:{turnId:'t1'},
      providerId:'account:bigmodel-start-plan',modelId:'GLM-5.3-Flash',time:{created:1004,completed:1005},finish:'stop'})},
    {id:'a3',time_created:1006,time_updated:1007,data:JSON.stringify({role:'assistant',anchor:{turnId:'t1'},
      providerId:'account:bigmodel-start-plan',modelId:'GLM-5.3-Flash',time:{created:1006,completed:1007},finish:'stop'})}];
  const parts=[{id:'p1',message_id:'u1',time_created:1000,time_updated:1000,data:JSON.stringify({type:'text',text:'go'})},
    {id:'p2',message_id:'a1',time_created:1002,time_updated:1002,data:JSON.stringify({type:'text',text:'ecnu reply'})},
    {id:'p3',message_id:'a2',time_created:1004,time_updated:1004,data:JSON.stringify({type:'text',text:'glm reply'})}];
  const events=await nativeEvents({messages,parts});
  const changes=events.filter(event=>event.type==='model.changed');
  assert.equal(changes.length,1,'每次实际换模型只出一条分隔条');
  assert.equal(changes[0].fromModel,'ecnu-max');
  assert.equal(changes[0].toModel,'GLM-5.3-Flash');
  assert.equal(changes[0].itemId,'a2:model-run');
  const glmIndex=events.findIndex(event=>event.type==='message.delta'&&event.text==='glm reply');
  assert.ok(glmIndex>events.indexOf(changes[0]),'分隔条先于它解释的回复');
});

// An explicit switch already carries a native model_change row; the executed
// model tracking must absorb it so the same transition is not shown twice.
test('an explicit model_change row is not duplicated by the executed model tracking',async()=>{
  const messages=[
    {id:'u1',time_created:1000,time_updated:1001,data:JSON.stringify({role:'user',anchor:{turnId:'t1'},time:{created:1000,completed:1001},finish:null})},
    {id:'m2',time_created:1002,time_updated:1003,data:JSON.stringify({role:'assistant',semantics:{kind:'timeline_event'},anchor:{turnId:'t1'},time:{created:1002,completed:1003},finish:'stop'})},
    {id:'a1',time_created:1004,time_updated:1005,data:JSON.stringify({role:'assistant',anchor:{turnId:'t1'},
      providerId:'opencode-go-responses',modelId:'deepseek-v4.1-flash',time:{created:1004,completed:1005},finish:'stop'})}];
  const parts=[{id:'p1',message_id:'u1',time_created:1000,time_updated:1000,data:JSON.stringify({type:'text',text:'go'})},
    {id:'p2',message_id:'m2',time_created:1002,time_updated:1002,data:JSON.stringify({type:'timeline',timelineType:'model_change',
      fromModelSelection:{modelId:'zai/GLM-5.3',label:'GLM-5.3'},toModelSelection:{providerId:'opencode-go-responses',modelId:'deepseek-v4.1-flash',label:'deepseek-v4.1-flash'}})},
    {id:'p3',message_id:'a1',time_created:1004,time_updated:1004,data:JSON.stringify({type:'text',text:'reply'})}];
  const events=await nativeEvents({messages,parts});
  const changes=events.filter(event=>event.type==='model.changed');
  assert.equal(changes.length,1,'显式切换只出原生分隔条，不再补发执行模型分隔条');
  assert.equal(changes[0].itemId,'p2:model');
});
