import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {FollowupQueue} from '../dist/services/followupQueue.js';
import {SessionManager} from '../dist/services/sessionManager.js';
import {SubmissionFailure} from '../dist/services/submissionErrors.js';

const callbackText='<subagent_notification>{"agent_id":"worker","status":{"completed":"done"}}</subagent_notification>';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const memoryStore=(rows=[])=>{
  const saved=new Map(rows.map(row=>[row.id,row]));
  return {saved,readFollowups:()=>[...saved.values()].map(row=>({...row})),writeFollowup:(id,row)=>saved.set(id,{...row}),writeFollowupOrder:()=>{},removeFollowup:id=>saved.delete(id)};
};
const callback=(id='callback')=>({id,threadId:'parent',text:callbackText,images:[],files:[],sourcePublic:false,internal:'subagent-result'});

test('internal results guide a running parent despite a full user queue and failed head',async()=>{
  const rows=Array.from({length:20},(_,index)=>({id:'user-'+index,threadId:'parent',text:'user',images:[],files:[],createdAt:'now',status:index===0?'failed':'queued'}));
  const store=memoryStore(rows),guided=[],started=[];
  const queue=new FollowupQueue(store,{canSteer:()=>true,guideCallback:async(...args)=>{guided.push(args);return true;}},async()=>'running',async row=>started.push(row));
  try{
    queue.add(callback());await flush();
    assert.deepEqual(guided,[['parent',callbackText,'callback']]);assert.equal(started.length,0);
    assert.equal(queue.list('parent').length,20);assert.equal(queue.entry('callback','parent').status,'sent');
    queue.add(callback());await queue.tick();assert.equal(guided.length,1);
    assert.throws(()=>queue.add({id:'over-limit',threadId:'parent',text:'user',images:[],files:[]}),/最多排队/);
  }finally{queue.close();}
});

test('idle parents wake once and stopped or unsupported running parents retain internal results',async()=>{
  let status='running';const started=[],store=memoryStore();
  const queue=new FollowupQueue(store,{canSteer:()=>false,guideCallback:async()=>false},async()=>status,async row=>started.push(row));
  try{
    queue.add(callback());await flush();assert.equal(queue.entry('callback','parent').status,'queued');
    assert.deepEqual(queue.list('parent'),[]);assert.deepEqual(queue.drafts('parent'),[]);
    assert.throws(()=>queue.takeForEditing('callback','parent'),/内部子代理结果/);
    assert.throws(()=>queue.cancel('callback','parent'),/内部子代理结果/);
    status='unknown';await queue.tick();status='interrupted';await queue.tick();assert.equal(started.length,0);
    status='idle';await queue.tick();assert.equal(started.length,1);
    assert.equal(started[0].model,undefined);assert.equal(started[0].effort,undefined);assert.equal(started[0].permission,undefined);
    await queue.tick();assert.equal(started.length,1);
  }finally{queue.close();}
});

test('queue cap and sending-move guards hold the user FIFO in place',async()=>{
  let status='running';const store=memoryStore();
  const queue=new FollowupQueue(store,{canSteer:()=>false},async()=>status,async()=>assert.fail('cap test must not deliver'));
  try{
    for(let index=0;index<20;index++)queue.add({id:'cap-'+index,threadId:'t',text:'m'+index,images:[],files:[]});
    assert.throws(()=>queue.add({id:'cap-overflow',threadId:'t',text:'over',images:[],files:[]}),/最多排队 20 条/);
    assert.equal(queue.list('t').length,20);
  }finally{queue.close();}
  // 移动不能跨过正在发送的消息：head 在发送中时，second 上移被拒。
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const moving=new FollowupQueue(memoryStore(),{canSteer:()=>false},async()=>'idle',async()=>{await gate;});
  try{
    moving.add({id:'head',threadId:'t',text:'head',images:[],files:[]});
    moving.add({id:'second',threadId:'t',text:'second',images:[],files:[]});
    moving.add({id:'third',threadId:'t',text:'third',images:[],files:[]});
    const drain=moving.tick();await flush();
    assert.equal(moving.entry('head','t').status,'sending');
    assert.throws(()=>moving.move('second','t','up'),/不能跨过正在发送的消息/);
    release();await drain;await flush();
    assert.equal(moving.entry('head','t').status,'sent');
    assert.deepEqual(moving.list('t').map(row=>row.id),['second','third']);
  }finally{moving.close();}
});

test('resume entries are delivered immediately even while the runtime reports running',async()=>{
  let status='running';const sent=[],store=memoryStore();
  const queue=new FollowupQueue(store,{canSteer:()=>false},async()=>status,async row=>sent.push(row.id));
  try{
    queue.add({id:'resumed',threadId:'t',text:'排队消息',images:[],files:[]});
    await queue.tick();await flush();
    assert.deepEqual(sent,[],'无 resume 的排队项在 running 门后等待');
    // writer_occupied 自动重试与手动重试都置 resume=true：恢复时轮次可能仍在
    // 运行，语义锚定为"立即投递"，由后端自行决定入笔还是原生排队。
    queue.retry('resumed','t');
    await queue.tick();await flush();
    assert.deepEqual(sent,['resumed']);
  }finally{queue.close();}
});

test('steer refuses plan/fast payloads and uncertain receipts fail with the pending wording',async()=>{
  let status='running';const store=memoryStore();
  const queue=new FollowupQueue(store,{canSteer:()=>false,
    steer:async()=>{throw new SubmissionFailure('uncertain','引导结果待确认，请检查会话后再重试');}},async()=>status,async()=>{});
  try{
    queue.add({id:'plan',threadId:'t',text:'计划引导',images:[],files:[],mode:'plan'});
    await assert.rejects(queue.steer('plan','t'),/此消息指定了计划或速度模式/);
    assert.equal(queue.entry('plan','t').status,'queued');
    queue.add({id:'fast',threadId:'t',text:'快速引导',images:[],files:[],fast:true});
    await assert.rejects(queue.steer('fast','t'),/此消息指定了计划或速度模式/);
    assert.equal(queue.entry('fast','t').status,'queued');
    queue.add({id:'uncertain',threadId:'t',text:'丢失回执',images:[],files:[]});
    await assert.rejects(queue.steer('uncertain','t'),/结果待确认/);
    const entry=queue.entry('uncertain','t');
    assert.equal(entry.status,'failed');
    assert.match(entry.error,/引导结果待确认/);
    // failed 项保留在队列里供重试，只是不再阻塞后续消息的投递。
    assert.equal(queue.list('t').some(row=>row.id==='uncertain'),true);
  }finally{queue.close();}
});

test('a -32010 rejection from a desktop session stays queued and delivers once the turn really ends',async t=>{
  // Only Date is mocked: the drain is driven by explicit ticks while the 10s
  // retry backoff must see wall-clock time advance instantly.
  t.mock.timers.enable({apis:['Date']});
  let status='idle',fail=true;const sent=[],store=memoryStore();
  const queue=new FollowupQueue(store,{canSteer:()=>false},async()=>status,async row=>{
    if(fail)throw Error('A prompt is already running for this session (-32010)');sent.push(row.id);});
  try{
    queue.add({id:'late-user',threadId:'zcode-desktop',text:'排队消息',images:[],files:[]});
    // A stale idle reading let a submit race the fresh turn: ZCode answered
    // -32010. That is writer-occupied — the entry stays queued for retry and
    // no phantom failed turn is published.
    await queue.tick();await flush();
    assert.deepEqual(sent,[]);
    assert.equal(queue.entry('late-user','zcode-desktop').status,'queued');
    assert.equal(queue.entry('late-user','zcode-desktop').error,'当前任务仍在执行，消息已保留并等待本轮完成。');
    // Backoff holds, retries keep the queue alive even while the turn runs on,
    // and delivery succeeds once the desktop session is idle again.
    await t.mock.timers.tick(2000);await queue.tick();await flush();
    assert.deepEqual(sent,[]);assert.equal(queue.entry('late-user','zcode-desktop').status,'queued');
    status='running';
    await t.mock.timers.tick(9000);await queue.tick();await flush();
    assert.deepEqual(sent,[]);assert.equal(queue.entry('late-user','zcode-desktop').status,'queued');
    fail=false;
    await t.mock.timers.tick(11000);await queue.tick();await flush();
    assert.deepEqual(sent,['late-user']);
    assert.equal(queue.entry('late-user','zcode-desktop').status,'sent');
  }finally{queue.close();}
});

test('uncertain internal guidance is not replayed or allowed to block later results',async()=>{
  const store=memoryStore(),guided=[];
  const sessions={canSteer:()=>true,guideCallback:async(id,text,requestId)=>{guided.push(requestId);if(requestId==='unknown')throw Error('turn/steer timeout');return true;}};
  let queue=new FollowupQueue(store,sessions,async()=>'running',async()=>assert.fail('must not start a second turn'));
  try{
    queue.add(callback('unknown'));await flush();assert.equal(queue.entry('unknown','parent').status,'failed');
    queue.add(callback('next'));await flush();assert.deepEqual(guided,['unknown','next']);
    queue.close();queue=new FollowupQueue(store,sessions,async()=>'running',async()=>assert.fail('uncertain submission replayed'));
    await queue.tick();assert.deepEqual(guided,['unknown','next']);
  }finally{queue.close();}
});

test('legacy gateway callbacks are separated without hiding real local messages or quoted notifications',()=>{
  const id='cross-result-'+'a'.repeat(64),store=memoryStore([
    {...callback(id),internal:undefined,status:'editing',createdAt:'now'},
    {id:'local-user',threadId:'parent',text:'a local message',images:[],files:[],sourcePublic:false,status:'queued',createdAt:'now'},
    {id:'quoted',threadId:'parent',text:callbackText+'\n请处理上面的结果',images:[],files:[],sourcePublic:false,status:'queued',createdAt:'now'},
  ]);
  const queue=new FollowupQueue(store,{canSteer:()=>false},async()=>'unknown',async()=>{});
  try{assert.deepEqual(queue.list('parent').map(row=>row.id),['local-user','quoted']);assert.equal(queue.entry(id,'parent').status,'queued');}
  finally{queue.close();}
});

test('callback guidance uses the active native turn and harness capability without changing parent settings',async()=>{
  const guided=[];
  const manager=Object.create(SessionManager.prototype);
  manager.currentTurnId=async()=> 'native-turn';manager.steer=async(...args)=>guided.push(args);
  manager.agents={owns:()=>true,settings:async()=>({canSteer:true}),deepseekSteerable:async()=>false};
  assert.equal(await manager.guideCallback('codex-parent',callbackText,'callback'),true);
  assert.deepEqual(guided[0],['codex-parent',callbackText,[],[],'native-turn','callback']);
  assert.equal(await manager.guideCallback('antigravity-parent',callbackText,'agy-callback'),true);
  assert.equal(await manager.guideCallback('deepseek-parent',callbackText,'dsh-callback'),false);
  manager.currentTurnId=async()=>undefined;
  assert.equal(await manager.guideCallback('codex-parent',callbackText,'idle'),false);
  assert.equal(guided.length,2);
});

test('editing copy survives a lost response and restart without being sent',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-queue-draft-'));
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const {StateStore}=await import('../dist/services/stateStore.js');
  let store=new StateStore();await store.load();
  let status='running';const sent=[];
  const sessions={canSteer:()=>false};
  const send=async message=>{sent.push(message.id);status='running';};
  let queue=new FollowupQueue(store,sessions,async()=>status,send);
  try{
    const original=queue.add({id:'lost-response',threadId:'t',text:'保留的原文',images:[{id:'image',name:'图片.png'}],files:[{id:'file',name:'文档.pdf',mime:'application/pdf',size:17}],model:'model',effort:'high',mode:'plan'});
    const taken=queue.takeForEditing(original.id,'t');
    assert.equal(taken.status,'editing');assert.deepEqual(queue.list('t'),[]);
    // No client acknowledgement: recreate the real SQLite-backed queue.
    queue.close();store.close();store=new StateStore();await store.load();
    queue=new FollowupQueue(store,sessions,async()=>status,send);
    assert.deepEqual(queue.takeForEditing(original.id,'t'),taken);
    assert.equal(queue.drafts('t')[0].text,original.text);
    assert.deepEqual(queue.drafts('t')[0].images,original.images);
    assert.deepEqual(queue.drafts('t')[0].files,original.files);
    queue.add({id:'next',threadId:'t',text:'后续消息',images:[],files:[]});status='completed';
    const deadline=Date.now()+6000;
    while(!sent.length){assert(Date.now()<deadline,'queue consumer timed out');await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(sent,['next'],'the editing copy must not run or obstruct a later queued message');
    queue.finishEditing(original.id,'t');queue.finishEditing(original.id,'t');
    assert.deepEqual(queue.drafts('t'),[]);assert(!store.readFollowups().some(row=>row.id===original.id));
    queue.close();queue.add({id:'write-failure',threadId:'t',text:'写入失败时仍留在队列',images:[],files:[]});
    const write=store.writeFollowup.bind(store);
    store.writeFollowup=(id,row)=>{if(row.status==='editing')throw new Error('disk unavailable');write(id,row);};
    assert.throws(()=>queue.takeForEditing('write-failure','t'),/disk unavailable/);
    assert.equal(queue.list('t')[0].status,'queued');
    assert.throws(()=>queue.finishEditing('write-failure','t'),/尚未取回/);
    assert.equal(store.readFollowups().find(row=>row.id==='write-failure').status,'queued');
  }finally{
    queue.close();store.close();assert.equal(path.dirname(home),os.tmpdir());await fs.rm(home,{recursive:true,force:true});
  }
});
