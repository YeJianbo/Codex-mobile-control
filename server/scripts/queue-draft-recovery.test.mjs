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
  const writeFollowup=(id,row,insert=false)=>{
    if(insert){
      const existing=saved.get(id);
      if(existing)return {...existing};
      saved.set(id,{...row});
      return undefined;
    }
    saved.set(id,{...row});
  };
  return {saved,readFollowups:()=>[...saved.values()].map(row=>({...row})),readActiveFollowups:()=>[...saved.values()].filter(row=>row.status!=='sent').map(row=>({...row})),readFollowup:id=>{const row=saved.get(id);return row?{...row}:undefined;},writeFollowup,writeFollowupOrder:rows=>{for(const row of rows)saved.set(row.id,{...row});},removeFollowup:(id,threadId)=>{const row=saved.get(id);if(!row||row.threadId===threadId)saved.delete(id);}};
};
const callback=(id='callback')=>({id,threadId:'parent',text:callbackText,images:[],files:[],sourcePublic:false,internal:'subagent-result'});

test('internal results never guide a running parent; queued user messages keep priority when idle',async()=>{
  const rows=Array.from({length:20},(_,index)=>({id:'user-'+index,threadId:'parent',text:'user',images:[],files:[],createdAt:'now',status:index===0?'failed':'queued'}));
  const store=memoryStore(rows),guided=[],started=[];
  let status='running';
  const queue=await FollowupQueue.open(store,{canSteer:()=>true,guideCallback:async(...args)=>{guided.push(args);return true;}},async()=>status,async row=>started.push(row));
  try{
    await queue.add(callback());await flush();
    assert.deepEqual(guided,[],'a running parent must not be steered or bubbled into');assert.equal(started.length,0);
    assert.equal(queue.list('parent').length,20);assert.equal((await queue.entry('callback','parent')).status,'queued');
    await queue.add(callback());await queue.tick();assert.equal(guided.length,0);assert.equal(started.length,0);
    await assert.rejects(queue.add({id:'over-limit',threadId:'parent',text:'user',images:[],files:[]}),/最多排队/);
    // Idle: the user's own queued messages drain first; the wake follows last.
    status='idle';queue.retryAfter.clear();
    for(let i=0;i<25&&!started.some(row=>row.id==='callback');i++)await queue.tick();
    assert.deepEqual(guided,[],'idle delivery goes through send, never guide');
    assert.deepEqual(started.map(row=>row.id),[...Array.from({length:19},(_,index)=>'user-'+(index+1)),'callback']);
    assert.equal((await queue.entry('callback','parent')).status,'sent');
  }finally{queue.close();}
});

test('idle parents wake once and stopped or unsupported running parents retain internal results',async()=>{
  let status='running';const started=[],store=memoryStore();
  const queue=await FollowupQueue.open(store,{canSteer:()=>false,guideCallback:async()=>false},async()=>status,async row=>started.push(row));
  try{
    await queue.add(callback());await flush();assert.equal((await queue.entry('callback','parent')).status,'queued');
    assert.deepEqual(queue.list('parent'),[]);assert.deepEqual(queue.drafts('parent'),[]);
    await assert.rejects(queue.takeForEditing('callback','parent'),/内部子代理结果/);
    await assert.rejects(queue.cancel('callback','parent'),/内部子代理结果/);
    status='unknown';await queue.tick();status='interrupted';await queue.tick();assert.equal(started.length,0);
    status='idle';queue.retryAfter.clear();await queue.tick();assert.equal(started.length,1);
    assert.equal(started[0].model,undefined);assert.equal(started[0].effort,undefined);assert.equal(started[0].permission,undefined);
    await queue.tick();assert.equal(started.length,1);
  }finally{queue.close();}
});

test('queue cap and sending-move guards hold the user FIFO in place',async()=>{
  let status='running';const store=memoryStore();
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>status,async()=>assert.fail('cap test must not deliver'));
  try{
    for(let index=0;index<20;index++)await queue.add({id:'cap-'+index,threadId:'t',text:'m'+index,images:[],files:[]});
    await assert.rejects(queue.add({id:'cap-overflow',threadId:'t',text:'over',images:[],files:[]}),/最多排队 20 条/);
    assert.equal(queue.list('t').length,20);
  }finally{queue.close();}
  // 移动不能跨过正在发送的消息：head 在发送中时，second 上移被拒。
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const moving=await FollowupQueue.open(memoryStore(),{canSteer:()=>false},async()=>'idle',async()=>{await gate;});
  try{
    await moving.add({id:'head',threadId:'t',text:'head',images:[],files:[]});
    await moving.add({id:'second',threadId:'t',text:'second',images:[],files:[]});
    await moving.add({id:'third',threadId:'t',text:'third',images:[],files:[]});
    const drain=moving.tick();await flush();
    assert.equal((await moving.entry('head','t')).status,'sending');
    await assert.rejects(moving.move('second','t','up'),/不能跨过正在发送的消息/);
    release();await drain;await flush();
    assert.equal((await moving.entry('head','t')).status,'sent');
    assert.deepEqual(moving.list('t').map(row=>row.id),['second','third']);
  }finally{moving.close();}
});

test('resume entries are delivered immediately even while the runtime reports running',async()=>{
  let status='running';const sent=[],store=memoryStore();
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>status,async row=>sent.push(row.id));
  try{
    await queue.add({id:'resumed',threadId:'t',text:'排队消息',images:[],files:[]});
    await queue.tick();await flush();
    assert.deepEqual(sent,[],'无 resume 的排队项在 running 门后等待');
    // writer_occupied 自动重试与手动重试都置 resume=true：恢复时轮次可能仍在
    // 运行，语义锚定为"立即投递"，由后端自行决定入笔还是原生排队。
    await queue.retry('resumed','t');
    await queue.tick();await flush();
    assert.deepEqual(sent,['resumed']);
  }finally{queue.close();}
});

test('steer refuses plan/fast payloads and uncertain receipts fail with the pending wording',async()=>{
  let status='running';const store=memoryStore();
  const queue=await FollowupQueue.open(store,{canSteer:()=>false,
    steer:async()=>{throw new SubmissionFailure('uncertain','引导结果待确认，请检查会话后再重试');}},async()=>status,async()=>{});
  try{
    await queue.add({id:'plan',threadId:'t',text:'计划引导',images:[],files:[],mode:'plan'});
    await assert.rejects(queue.steer('plan','t'),/此消息指定了计划或速度模式/);
    assert.equal((await queue.entry('plan','t')).status,'queued');
    await queue.add({id:'fast',threadId:'t',text:'快速引导',images:[],files:[],fast:true});
    await assert.rejects(queue.steer('fast','t'),/此消息指定了计划或速度模式/);
    assert.equal((await queue.entry('fast','t')).status,'queued');
    await queue.add({id:'uncertain',threadId:'t',text:'丢失回执',images:[],files:[]});
    await assert.rejects(queue.steer('uncertain','t'),/结果待确认/);
    const entry=await queue.entry('uncertain','t');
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
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>status,async row=>{
    if(fail)throw Error('A prompt is already running for this session (-32010)');sent.push(row.id);});
  try{
    await queue.add({id:'late-user',threadId:'zcode-desktop',text:'排队消息',images:[],files:[]});
    // A stale idle reading let a submit race the fresh turn: ZCode answered
    // -32010. That is writer-occupied — the entry stays queued for retry and
    // no phantom failed turn is published.
    await queue.tick();await flush();
    assert.deepEqual(sent,[]);
    assert.equal((await queue.entry('late-user','zcode-desktop')).status,'queued');
    assert.equal((await queue.entry('late-user','zcode-desktop')).error,'当前任务仍在执行，消息已保留并等待本轮完成。');
    // Backoff holds, retries keep the queue alive even while the turn runs on,
    // and delivery succeeds once the desktop session is idle again.
    await t.mock.timers.tick(2000);await queue.tick();await flush();
    assert.deepEqual(sent,[]);assert.equal((await queue.entry('late-user','zcode-desktop')).status,'queued');
    status='running';
    await t.mock.timers.tick(9000);await queue.tick();await flush();
    assert.deepEqual(sent,[]);assert.equal((await queue.entry('late-user','zcode-desktop')).status,'queued');
    fail=false;
    await t.mock.timers.tick(11000);await queue.tick();await flush();
    assert.deepEqual(sent,['late-user']);
    assert.equal((await queue.entry('late-user','zcode-desktop')).status,'sent');
  }finally{queue.close();}
});

test('internal results are never steered into a running parent and survive restart queued',async()=>{
  const store=memoryStore(),guided=[],started=[];
  let status='running';
  const sessions={canSteer:()=>true,guideCallback:async(id,text,requestId)=>{guided.push(requestId);throw Error('guide must not be called for internal wakes');}};
  let queue=await FollowupQueue.open(store,sessions,async()=>status,async row=>started.push(row));
  try{
    await queue.add(callback('unknown'));await flush();assert.equal((await queue.entry('unknown','parent')).status,'queued');
    await queue.add(callback('next'));await flush();assert.deepEqual(guided,[],'no guidance attempt while the parent runs');
    assert.equal((await queue.entry('next','parent')).status,'queued');assert.deepEqual(started,[]);
    queue.close();queue=await FollowupQueue.open(store,sessions,async()=>status,async row=>started.push(row));
    await queue.tick();assert.deepEqual(guided,[]);assert.deepEqual(started,[]);
    assert.equal((await queue.entry('unknown','parent')).status,'queued','never-attempted wakes are not marked uncertain after restart');
    status='idle';queue.retryAfter.clear();await queue.tick();
    assert.deepEqual(started.map(row=>row.id),['unknown']);
    assert.match(started[0].text,/子代理结果 · 2 项/);
    assert.equal((await queue.entry('unknown','parent')).status,'sent');
    assert.equal((await queue.entry('next','parent')).status,'sent');
    await queue.tick();assert.equal(started.length,1);assert.deepEqual(guided,[]);
  }finally{queue.close();}
});

test('legacy gateway callbacks are separated without hiding real local messages or quoted notifications',async()=>{
  const id='cross-result-'+'a'.repeat(64),store=memoryStore([
    {...callback(id),internal:undefined,status:'editing',createdAt:'now'},
    {id:'local-user',threadId:'parent',text:'a local message',images:[],files:[],sourcePublic:false,status:'queued',createdAt:'now'},
    {id:'quoted',threadId:'parent',text:callbackText+'\n请处理上面的结果',images:[],files:[],sourcePublic:false,status:'queued',createdAt:'now'},
  ]);
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>'unknown',async()=>{});
  try{assert.deepEqual(queue.list('parent').map(row=>row.id),['local-user','quoted']);assert.equal((await queue.entry(id,'parent')).status,'queued');}
  finally{queue.close();}
});

const shortCallbackText=[
  '子代理已完成：界面修复',
  '模型：deepseek::ecnu',
  '子任务：task-1',
  '轮次：round-1',
  '子任务会话：child-1',
  '完整结果不在本消息中。请用状态/读取工具按任务 ID task-1 查看完整结果后接续父任务，不要重复派发已完成的工作。',
].join('\n');

test('short-format legacy callbacks stay queued while running and deliver verbatim after the user queue; quoted short text stays a user message',async()=>{
  const id='cross-result-'+'b'.repeat(64),store=memoryStore([
    {id,threadId:'parent',text:shortCallbackText,images:[],files:[],sourcePublic:false,status:'editing',createdAt:'now'},
    {id:'quoted-short',threadId:'parent',text:shortCallbackText+'\n请解释这条结果',images:[],files:[],sourcePublic:false,status:'queued',createdAt:'now'},
  ]);
  const guided=[],started=[];
  let status='running';
  const queue=await FollowupQueue.open(store,{canSteer:()=>true,guideCallback:async(...args)=>{guided.push(args);return true;}},async()=>status,async row=>started.push(row));
  try{
    await flush();await flush();
    assert.deepEqual(guided,[],'no steer/bubble into a running parent');assert.deepEqual(started,[]);
    assert.equal((await queue.entry(id,'parent')).status,'queued');
    assert.deepEqual(queue.list('parent').map(row=>row.id),['quoted-short']);
    status='idle';queue.retryAfter.clear();await queue.tick();await queue.tick();
    assert.deepEqual(guided,[]);
    assert.deepEqual(started.map(row=>row.id),['quoted-short',id],'the user message precedes the internal wake');
    assert.equal(started.at(-1).text,shortCallbackText,'wake text is delivered verbatim for structured parsing');
  }finally{queue.close();}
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
  let queue=await FollowupQueue.open(store,sessions,async()=>status,send);
  try{
    const original=await queue.add({id:'lost-response',threadId:'t',text:'保留的原文',images:[{id:'image',name:'图片.png'}],files:[{id:'file',name:'文档.pdf',mime:'application/pdf',size:17}],model:'model',effort:'high',mode:'plan'});
    const taken=await queue.takeForEditing(original.id,'t');
    assert.equal(taken.status,'editing');assert.deepEqual(queue.list('t'),[]);
    // No client acknowledgement: recreate the real SQLite-backed queue.
    queue.close();store.close();store=new StateStore();await store.load();
    queue=await FollowupQueue.open(store,sessions,async()=>status,send);
    assert.deepEqual(await queue.takeForEditing(original.id,'t'),taken);
    assert.equal(queue.drafts('t')[0].text,original.text);
    assert.deepEqual(queue.drafts('t')[0].images,original.images);
    assert.deepEqual(queue.drafts('t')[0].files,original.files);
    await queue.add({id:'next',threadId:'t',text:'后续消息',images:[],files:[]});status='completed';
    const deadline=Date.now()+6000;
    while(!sent.length){assert(Date.now()<deadline,'queue consumer timed out');await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(sent,['next'],'the editing copy must not run or obstruct a later queued message');
    await queue.finishEditing(original.id,'t');await queue.finishEditing(original.id,'t');
    assert.deepEqual(queue.drafts('t'),[]);assert(!(await store.readFollowup(original.id)));
    queue.close();await queue.add({id:'write-failure',threadId:'t',text:'写入失败时仍留在队列',images:[],files:[]});
    const write=store.writeFollowup.bind(store);
    store.writeFollowup=async(id,row,insert)=>{if(row.status==='editing')throw new Error('disk unavailable');return write(id,row,insert);};
    await assert.rejects(queue.takeForEditing('write-failure','t'),/disk unavailable/);
    assert.equal(queue.list('t')[0].status,'queued');
    await assert.rejects(queue.finishEditing('write-failure','t'),/尚未取回/);
    assert.equal((await store.readFollowup('write-failure')).status,'queued');
  }finally{
    queue.close();store.close();delete process.env.CODEX_MOBILE_CONTROL_HOME;assert.equal(path.dirname(home),os.tmpdir());await fs.rm(home,{recursive:true,force:true});
  }
});

test('future dueAt waits without status checks and blocked threads back off instead of polling every 1.5s',async()=>{
  const t0=Date.now(),statusCalls={ta:[],tb:[]},sent=[];
  let tbStatus='running';
  const queue=await FollowupQueue.open(memoryStore(),{canSteer:()=>false},async id=>{statusCalls[id].push(Date.now()-t0);return id==='tb'?tbStatus:'idle';},async row=>{sent.push([row.id,Date.now()-t0]);});
  try{
    await queue.add({id:'due',threadId:'ta',text:'稍后发送',images:[],files:[],dueAt:new Date(t0+1800).toISOString()});
    await queue.add({id:'blocked',threadId:'tb',text:'等待本轮',images:[],files:[]});
    await new Promise(resolve=>setTimeout(resolve,700));
    assert.deepEqual(sent,[],'future dueAt must not be sent early by another thread tick');
    assert.deepEqual(statusCalls.ta,[],'no status check before dueAt');
    await new Promise(resolve=>setTimeout(resolve,2700));
    assert.deepEqual(sent.map(([id])=>id),['due']);
    assert.ok(sent[0][1]>=1600,'due entry sent before its dueAt: '+sent[0][1]);
    assert.ok(statusCalls.ta.length>=1&&statusCalls.ta[0]>=1600,'status checked before dueAt');
    assert.equal(statusCalls.tb.length,2,'running thread rechecks must back off, not poll every 1.5s: calls at '+statusCalls.tb.join(','));
    assert.ok(statusCalls.tb[0]<700,'ready entry must be attempted promptly, first status check at '+statusCalls.tb[0]);
    await new Promise(resolve=>setTimeout(resolve,1500));
    assert.equal(statusCalls.tb.length,3,'blocked rechecks at 0/1.5/4.5s: calls at '+statusCalls.tb.join(','));
    assert.ok(statusCalls.tb[2]-statusCalls.tb[1]>=2500,'second blocked recheck must back off beyond 1.5s: gap '+(statusCalls.tb[2]-statusCalls.tb[1]));
    tbStatus='idle';queue.wake('tb');
    const deadline=Date.now()+3000;
    while(!sent.some(([id])=>id==='blocked')){assert(Date.now()<deadline,'wake did not deliver blocked entry');await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(sent.map(([id])=>id),['due','blocked']);
  }finally{queue.close();}
});

test('wake respects retryAfter and a closed queue stays silent',async t=>{
  t.mock.timers.enable({apis:['Date']});
  let fail=true,statusCalls=0;const sent=[],store=memoryStore();
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>{statusCalls++;return 'idle';},async row=>{
    if(fail)throw Error('A prompt is already running for this session (-32010)');sent.push(row.id);});
  try{
    await queue.add({id:'retry-gated',threadId:'t',text:'重试门',images:[],files:[]});
    await queue.tick();await flush();
    assert.equal((await queue.entry('retry-gated','t')).status,'queued');
    queue.wake('t');await flush();
    assert.deepEqual(sent,[],'wake must not cross retryAfter');
    fail=false;
    await t.mock.timers.tick(11000);
    queue.wake('t');await flush();
    assert.deepEqual(sent,['retry-gated'],'wake delivers once retryAfter has passed');
    queue.close();
    const callsAfterClose=statusCalls;
    queue.wake('t');await flush();
    assert.equal(statusCalls,callsAfterClose,'a closed queue must not wake');
  }finally{queue.close();}
});
