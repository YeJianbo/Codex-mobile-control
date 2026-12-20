import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {subagentNotificationEvent,resumedSubagentNotification} from '../src/services/messageSource.ts';
import {FollowupQueue} from '../src/services/followupQueue.ts';
import {SubmissionFailure} from '../src/services/submissionErrors.ts';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const waitFor=async(check,timeout=3000)=>{
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline){if(check())return;await sleep(5);}
  assert.fail('waitFor timed out');
};

// Builders mirror the exact texts index.ts notifyParent now generates.
const singleWithSummary=({taskId='task-1',roundId='round-1',summary='摘要正文'}={})=>[
  '子代理已完成：界面修复',
  `子任务：${taskId}`,
  `轮次：${roundId}`,
  '结果摘要：',
  summary,
  `请用状态/读取工具按任务 ID ${taskId} 查看本条结果摘要即可直接采用；仅当缺少关键信息或摘要已截断时，才按任务 ID ${taskId} 读取完整结果后接续，不要重复派发已完成的工作。`,
].join('\n');

const batchText=({batchId='batch-1',receiptId='receipt-1',version='abc123def456',title='子代理批次已完成',summary='#1 甲·completed：甲的结果\n#2 乙·failed：错误：乙失败',ackVersion}={})=>[
  title,
  `批次：${batchId}`,
  `回执：${receiptId}`,
  `版本：${version}`,
  '结果摘要：',
  summary,
  `完整结果用 cross_harness_wait({ batchId: "${batchId}" }) 领取（摘要可直接采用；仅缺信息或截断时领取），如本会话提供 cross_harness_ack 工具，再用 cross_harness_ack({ receiptId: "${receiptId}", version: "${ackVersion??version}" }) 确认回执。`,
].join('\n');

test('batch receipts parse as batch notifications, never as single-task wakes',()=>{
  const text=batchText();
  assert(!text.includes('按任务 ID batch-1 查看'),'batch text must not instruct a single-task read by the batch id');
  const result=subagentNotificationEvent(text,'parent');
  assert.equal(result.type,'tool.completed');
  assert.equal(result.title,'子代理批次已完成');
  assert.equal(result.status,'ok');
  assert.equal(result.itemId,'subagent-batch:batch-1');
  assert.equal(result.messageSource.threadId,'batch-1');
  assert.equal(result.messageSource.name,'子代理批次');
  assert.equal(result.messageSource.resumed,undefined);
  assert.match(result.detail,/批次：batch-1/);
  assert.match(result.detail,/回执：receipt-1/);
  assert.match(result.detail,/版本：abc123def456/);
  assert.match(result.detail,/甲的结果/);
  assert.match(result.detail,/cross_harness_wait\(\{ batchId: "batch-1" \}\)/);
  assert.match(result.detail,/cross_harness_ack\(\{ receiptId: "receipt-1", version: "abc123def456" \}\)/);
  assert.match(result.detail,/摘要可直接采用；仅缺信息或截断时领取/,'batch summary is adoptable as-is; full read is on demand only');
  assert.match(result.detail,/如本会话提供 cross_harness_ack 工具，再用 cross_harness_ack/,'batch ack is instructed only where the ack tool is available');

  assert.equal(subagentNotificationEvent(batchText({title:'子代理批次执行失败'}),'parent').status,'error');
  assert.equal(subagentNotificationEvent(batchText({title:'子代理批次已停止'}),'parent').status,'cancelled');

  const resumed=resumedSubagentNotification(text);
  assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.resumed,true);
  assert.equal(resumedSubagentNotification(resumed),resumed,'resumed marking is idempotent');
  assert.ok(resumed.indexOf('版本：')<resumed.indexOf('已自动接续父任务')&&resumed.indexOf('已自动接续父任务')<resumed.indexOf('结果摘要：'),
    'batch resumed marker lands after 版本： and before the summary');
});

test('batch receipts stay strict: quoted prose and mismatched ack ids are not notifications',()=>{
  assert.equal(subagentNotificationEvent(batchText()+'\n请解释这批结果','parent'),undefined);
  assert.equal(subagentNotificationEvent(batchText({ackVersion:'other-version'}),'parent'),undefined);
  assert.equal(subagentNotificationEvent('请看：\n'+batchText(),'parent'),undefined);
  const noInstruction=batchText().split('\n').slice(0,-1).join('\n');
  assert.equal(subagentNotificationEvent(noInstruction,'parent'),undefined);
});

test('single-task wakes carry a bounded inline summary section',()=>{
  const text=singleWithSummary({summary:'第一段结果\n\n第二段结果\n- 列表项'});
  const result=subagentNotificationEvent(text,'parent');
  assert.equal(result.title,'子代理已完成');
  assert.equal(result.status,'ok');
  assert.equal(result.itemId,'subagent-notification:task-1');
  assert.match(result.detail,/第二段结果/);
  assert.match(result.detail,/按任务 ID task-1 查看/);
  assert.match(result.detail,/查看本条结果摘要即可直接采用/,'terminal wake lets the parent adopt the inline summary directly');
  assert.match(result.detail,/仅当缺少关键信息或摘要已截断时，才按任务 ID task-1 读取完整结果/,'full-result read is conditional on missing/truncated information');
  assert.ok(!text.includes('查看完整结果后接续'),'the old read-first instruction no longer appears in generated terminal wakes');

  const resumed=resumedSubagentNotification(text);
  assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.resumed,true);
  assert.equal(resumedSubagentNotification(resumed),resumed);
  assert.ok(resumed.indexOf('轮次：')<resumed.indexOf('已自动接续父任务')&&resumed.indexOf('已自动接续父任务')<resumed.indexOf('结果摘要：'));

  // The summary section changes nothing about strictness outside it.
  assert.equal(subagentNotificationEvent(text+'\n请解释这条结果','parent'),undefined);
  assert.equal(subagentNotificationEvent(text.split('\n').slice(0,-1).join('\n'),'parent'),undefined,'unterminated/missing instruction is not a notification');
});

const approvalText=({taskId='task-app',roundId='round-app',name='界面修复'}={})=>[
  name?`子代理等待审批：${name}`:'子代理等待审批',
  `子任务：${taskId}`,
  `轮次：${roundId}`,
  '错误：子任务正在等待审批处理，请决定是否批准或调整任务。',
  `请用状态/读取工具按任务 ID ${taskId} 查看该子任务状态并完成待审批操作后接续；处理前不要重复派发已完成的工作，该子任务尚未完成。`,
].join('\n');
const leaseText=({taskId='task-lease',roundId='round-lease'}={})=>[
  '子代理写租约冲突',
  `子任务：${taskId}`,
  `轮次：${roundId}`,
  '错误：写租约冲突：other-task 持有 F:/shared/file.ts',
  `请用状态/读取工具按任务 ID ${taskId} 查看该子任务状态并处理写租约冲突后接续；处理前不要重复派发已完成的工作，该子任务尚未完成。`,
].join('\n');

test('index notifyParent generation: single summary ~250, terminal adoption, conditional batch ack, pending actions kept',()=>{
  const src=fs.readFileSync(path.join(import.meta.dirname,'../src/index.ts'),'utf8');
  const start=src.indexOf('notifyParent:async completion=>{');
  assert.ok(start>=0,'notifyParent section found');
  const section=src.slice(start,src.indexOf('suppressNotification:',start));
  assert.ok(section.includes("boundSummary(completion.result??'',250)"),'single-task summary converges to ~250 chars');
  assert.ok(section.includes("boundSummary(completion.result??'',1200)"),'batch summary bound is a safety cap over the risk-ranked member list');
  assert.ok(section.includes('验收：'));
  assert.doesNotMatch(section,/查看完整结果|完整结果用 cross_harness_wait/);
  assert.ok(section.includes('如本会话提供 cross_harness_ack 工具'),'batch ack keyed to tool availability');
  assert.ok(section.includes('并完成待审批操作后接续'));
  assert.ok(section.includes('并处理写租约冲突后接续'));
  assert.ok(section.includes('该子任务尚未完成'),'urgent notices never fake a terminal state');
});

test('urgent approval and lease notices parse as receipts, resumed or not, alone or merged',()=>{
  const approval=subagentNotificationEvent(approvalText(),'parent');
  assert.equal(approval.type,'tool.completed');
  assert.equal(approval.title,'子代理等待审批');
  assert.equal(approval.status,'ok','a blocked notice is neither a failure nor a cancellation');
  assert.equal(approval.itemId,'subagent-notification:task-app');
  assert.equal(approval.messageSource.name,'界面修复');
  assert.match(approval.detail,/正在等待审批处理/);
  assert.match(approval.detail,/按任务 ID task-app 查看该子任务状态/);
  assert.match(approval.detail,/并完成待审批操作后接续/,'approval wake keeps the pending approval action instead of pretending a terminal state');
  assert.match(approval.detail,/该子任务尚未完成/);
  assert.equal(approval.messageSource.resumed,undefined,'active-turn guidance stays unmarked');

  const lease=subagentNotificationEvent(leaseText(),'parent');
  assert.equal(lease.title,'子代理写租约冲突');
  assert.equal(lease.status,'ok');
  assert.equal(lease.itemId,'subagent-notification:task-lease');
  assert.match(lease.detail,/写租约冲突：other-task 持有/);
  assert.match(lease.detail,/并处理写租约冲突后接续/,'lease wake keeps the pending conflict action');
  assert.match(lease.detail,/该子任务尚未完成/);

  const resumed=resumedSubagentNotification(approvalText());
  const parsedResumed=subagentNotificationEvent(resumed,'parent');
  assert.equal(parsedResumed.messageSource.resumed,true,'idle-delivered urgent wakes parse with the resumed marker');
  assert.equal(resumedSubagentNotification(resumed),resumed,'resumed marking is idempotent for urgent wakes');

  const merged=[
    '子代理结果 · 2 项',
    '',
    '--- 结果 1/2 ---',
    approvalText(),
    '',
    '--- 结果 2/2 ---',
    leaseText(),
  ].join('\n');
  const parsedMerged=subagentNotificationEvent(merged,'parent');
  assert.equal(parsedMerged.title,'子代理结果 · 2 项');
  assert.equal(parsedMerged.status,'ok','urgent blocks aggregate without becoming failures');
  assert.match(parsedMerged.itemId,/task-app/);assert.match(parsedMerged.itemId,/task-lease/);
  assert.match(parsedMerged.detail,/子代理等待审批/);assert.match(parsedMerged.detail,/子代理写租约冲突/);

  // Strictness is unchanged for the new titles: prose or a missing
  // instruction line is not a notification.
  assert.equal(subagentNotificationEvent(approvalText()+'\n顺带解释一下','parent'),undefined);
  assert.equal(subagentNotificationEvent(leaseText().split('\n').slice(0,-1).join('\n'),'parent'),undefined,'unterminated lease notice is not a notification');
});

test('merged wakes parse as one multi-result receipt with aggregated status',()=>{
  const merged=[
    '子代理结果 · 2 项',
    '',
    '--- 结果 1/2 ---',
    singleWithSummary({taskId:'task-a',summary:'甲的摘要'}),
    '',
    '--- 结果 2/2 ---',
    batchText({title:'子代理批次执行失败',summary:'批次失败摘要'}),
  ].join('\n');
  const result=subagentNotificationEvent(merged,'parent');
  assert.equal(result.type,'tool.completed');
  assert.equal(result.title,'子代理结果 · 2 项');
  assert.equal(result.status,'error','one failed block aggregates to error');
  assert.match(result.detail,/甲的摘要/);
  assert.match(result.detail,/批次失败摘要/);
  assert.match(result.itemId,/task-a/);
  assert.match(result.itemId,/batch-1/);
  assert.equal(result.messageSource?.resumed,undefined);

  const resumed=resumedSubagentNotification(merged);
  assert.ok(resumed.startsWith('子代理结果 · 2 项\n已自动接续父任务\n'));
  assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.resumed,true);
  assert.equal(resumedSubagentNotification(resumed),resumed);

  const wrongCount=merged.replace('子代理结果 · 2 项','子代理结果 · 3 项');
  assert.equal(subagentNotificationEvent(wrongCount,'parent'),undefined);
  const proseBeforeBlocks=['子代理结果 · 2 项','你好','--- 结果 1/2 ---',singleWithSummary(),'--- 结果 2/2 ---',batchText()].join('\n');
  assert.equal(subagentNotificationEvent(proseBeforeBlocks,'parent'),undefined);
});

const memoryStore=()=>{
  const saved=new Map();
  const writeFollowup=(id,row,insert=false)=>{
    if(insert){
      const existing=saved.get(id);
      if(existing)return {...existing};
      saved.set(id,{...row});
      return undefined;
    }
    saved.set(id,{...row});
  };
  return {
    saved,
    readFollowups:()=>[...saved.values()].map(row=>({...row})),
    readActiveFollowups:includePending=>[...saved.values()].filter(row=>row.status!=='sent'||includePending&&row._outcomePending==='sent').map(row=>({...row})),
    confirmFollowupOutcome:entry=>{delete saved.get(entry.id)._outcomePending;},
    readFollowup:id=>{const row=saved.get(id);return row?{...row}:undefined;},
    writeFollowup,
    writeFollowupOrder:rows=>{for(const row of rows)saved.set(row.id,{...row});},
    removeFollowup:(id,threadId)=>{const row=saved.get(id);if(!row||row.threadId===threadId)saved.delete(id);},
  };
};
const internalRow=(id,text)=>({id,threadId:'parent',text,images:[],files:[],sourcePublic:false,internal:'subagent-result'});

async function makeQueue({window=60,maxWait=200,sendImpl,shouldDeliverInternal,steerImpl,status}={}){
  const store=memoryStore(),sent=[],attempts=[],outcomes=[];
  const queue=await FollowupQueue.open(
    store,
    {canSteer:()=>false,...(steerImpl?{steer:steerImpl}:{})},
    typeof status==='function'?status:async()=>status??'idle',
    async entry=>{
      attempts.push(entry.id);
      if(sendImpl)await sendImpl(entry);
      sent.push({...entry});
    },
    {
      coalesceWindowMs:window,
      coalesceMaxWaitMs:maxWait,
      ...(shouldDeliverInternal?{shouldDeliverInternal}:{}),
      onInternalOutcome:(entry,outcome,error)=>outcomes.push([entry.id,outcome,error]),
    },
  );
  return {queue,store,sent,attempts,outcomes};
}

test('a burst of internal wakes coalesces into one merged send',async()=>{
  const {queue,store,sent,outcomes}=await makeQueue({window:70,maxWait:250});
  try{
    await queue.add(internalRow('wake-a',singleWithSummary({taskId:'task-a',summary:'结果 A'})));
    await queue.add(internalRow('wake-b',singleWithSummary({taskId:'task-b',summary:'结果 B'})));
    await flush();await flush();
    assert.equal(sent.length,0,'the first wake is held inside its coalescing window');
    await waitFor(()=>sent.length===1);
    assert.equal(sent.length,1,'both wakes ride one merged delivery');
    assert.equal(sent[0].id,'wake-a','merged delivery keeps the first entry as its request identity');
    assert.ok(sent[0].text.startsWith('子代理结果 · 2 项'));
    assert.match(sent[0].text,/task-a/);assert.match(sent[0].text,/结果 A/);
    assert.match(sent[0].text,/task-b/);assert.match(sent[0].text,/结果 B/);
    assert.equal(store.saved.get('wake-a').status,'sent');
    assert.equal(store.saved.get('wake-b').status,'sent');
    assert.deepEqual(outcomes.map(([id,outcome])=>[id,outcome]),[['wake-a','sent'],['wake-b','sent']]);
    const parsed=subagentNotificationEvent(resumedSubagentNotification(sent[0].text),'parent');
    assert.equal(parsed.title,'子代理结果 · 2 项');
    assert.equal(parsed.messageSource.resumed,true);
  }finally{queue.close();}
});

test('a lone internal wake still sends verbatim after its window',async()=>{
  const {queue,sent,outcomes}=await makeQueue({window:50,maxWait:120});
  try{
    const text=singleWithSummary({taskId:'task-solo',summary:'唯一结果'});
    await queue.add(internalRow('wake-solo',text));
    await waitFor(()=>sent.length===1);
    assert.equal(sent[0].text,text);
    assert.deepEqual(outcomes.map(([id,outcome])=>[id,outcome]),[['wake-solo','sent']]);
  }finally{queue.close();}
});

test('user-queued messages are never delayed by the internal coalescing window',async()=>{
  const {queue,sent}=await makeQueue({window:90,maxWait:200});
  try{
    await queue.add(internalRow('wake-held',singleWithSummary({taskId:'task-held'})));
    await flush();await flush();
    await queue.add({id:'user-1',threadId:'parent',text:'用户排队消息',images:[],files:[]});
    await waitFor(()=>sent.some(entry=>entry.id==='user-1'));
    assert.equal(sent[0].id,'user-1','the user message jumps the held internal wake');
    assert.ok(!sent.some(entry=>entry.id==='wake-held'),'the internal wake is still held right after the user send');
    await waitFor(()=>sent.some(entry=>entry.id==='wake-held'));
    assert.deepEqual(sent.map(entry=>entry.id),['user-1','wake-held']);
  }finally{queue.close();}
});

test('steady arrivals cannot push the merged wake past the max-wait cap',async()=>{
  const {queue,sent}=await makeQueue({window:60,maxWait:110});
  try{
    const startedAt=Date.now();
    await queue.add(internalRow('cap-a',singleWithSummary({taskId:'task-cap-a',summary:'A'})));
    await sleep(40);
    await queue.add(internalRow('cap-b',singleWithSummary({taskId:'task-cap-b',summary:'B'})));
    await sleep(40);
    await queue.add(internalRow('cap-c',singleWithSummary({taskId:'task-cap-c',summary:'C'})));
    await waitFor(()=>sent.length===1);
    const elapsed=Date.now()-startedAt;
    assert.ok(elapsed<450,`merged wake arrived at ${elapsed}ms despite the 110ms cap`);
    assert.ok(sent[0].text.startsWith('子代理结果 · 3 项'));
    assert.match(sent[0].text,/task-cap-c/);
  }finally{queue.close();}
});

test('an uncertain merged failure marks every merged entry failed with its outcome callback',async()=>{
  const {queue,store,attempts,outcomes}=await makeQueue({
    window:50,maxWait:120,
    sendImpl:async()=>{throw new SubmissionFailure('uncertain','网关超时，结果待确认');},
  });
  try{
    await queue.add(internalRow('fail-a',singleWithSummary({taskId:'task-fail-a'})));
    await queue.add(internalRow('fail-b',singleWithSummary({taskId:'task-fail-b'})));
    await waitFor(()=>store.saved.get('fail-a')?.status==='failed');
    assert.equal(store.saved.get('fail-b').status,'failed');
    assert.deepEqual(attempts,['fail-a'],'exactly one merged attempt was made');
    assert.deepEqual(outcomes.map(([id,outcome])=>[id,outcome]),[['fail-a','uncertain'],['fail-b','uncertain']]);
  }finally{queue.close();}
});

test('undeliverable group members are suppressed while the rest still deliver',async()=>{
  const {queue,store,sent,outcomes}=await makeQueue({
    window:50,maxWait:120,
    shouldDeliverInternal:entry=>entry.id!=='wake-suppressed',
  });
  try{
    const good=singleWithSummary({taskId:'task-good',summary:'保留的结果'});
    await queue.add(internalRow('wake-good',good));
    await queue.add(internalRow('wake-suppressed',singleWithSummary({taskId:'task-suppressed'})));
    await waitFor(()=>sent.length===1);
    assert.equal(sent[0].text,good,'the surviving wake sends verbatim as a single');
    assert.equal(store.saved.get('wake-suppressed'),undefined,'the suppressed entry leaves the durable store');
    assert.deepEqual(outcomes.map(([id,outcome])=>[id,outcome]),[['wake-good','sent']]);
  }finally{queue.close();}
});

test('merged text stays within the total budget by truncating per-item summaries',async()=>{
  const {queue,sent}=await makeQueue({window:40,maxWait:100});
  try{
    const word='x'.repeat(3000);
    await queue.add(internalRow('long-a',singleWithSummary({taskId:'task-long-a',summary:`甲${word}`})));
    await queue.add(internalRow('long-b',singleWithSummary({taskId:'task-long-b',summary:`乙${word}`})));
    await waitFor(()=>sent.length===1);
    assert.ok(sent[0].text.length<=4200,`merged text length ${sent[0].text.length} exceeds the ~4000 budget`);
    assert.match(sent[0].text,/本项摘要已截断/);
    const parsed=subagentNotificationEvent(sent[0].text,'parent');
    assert.equal(parsed?.title,'子代理结果 · 2 项','truncated blocks still parse as one merged receipt');
    assert.match(parsed.detail,/按任务 ID task-long-a 查看/);
    assert.match(parsed.detail,/按任务 ID task-long-b 查看/);
  }finally{queue.close();}
});

test('an explicit tick flushes the coalescing window as one merged send',async()=>{
  const {queue,sent}=await makeQueue({window:5000,maxWait:9000});
  try{
    await queue.add(internalRow('tick-a',singleWithSummary({taskId:'task-tick-a'})));
    await queue.add(internalRow('tick-b',singleWithSummary({taskId:'task-tick-b'})));
    await flush();await flush();
    await queue.tick();
    assert.equal(sent.length,1);
    assert.ok(sent[0].text.startsWith('子代理结果 · 2 项'));
  }finally{queue.close();}
});

test('urgent and ordinary results stay queued while busy, then share one idle turn',async()=>{
  let status='running';
  const steers=[];
  const {queue,store,sent,outcomes}=await makeQueue({
    window:40,maxWait:120,status:async()=>status,
    steerImpl:async()=>{steers.push(1);return {delivery:'guide'};},
  });
  try{
    await queue.add(internalRow('wake-ordinary',singleWithSummary({taskId:'task-ordinary',summary:'普通完成'})));
    await queue.add({...internalRow('wake-urgent',singleWithSummary({taskId:'task-urgent',summary:'致命失败摘要'})),urgent:true});
    await queue.add({...internalRow('wake-batch',batchText({batchId:'batch-urgent',summary:'紧急批次摘要'})),urgent:true});
    await flush();await queue.tick();await flush();
    assert.equal(steers.length,0);
    assert.equal(sent.length,0);
    assert.deepEqual(outcomes,[]);
    for(const id of ['wake-ordinary','wake-urgent','wake-batch'])assert.equal(store.saved.get(id).status,'queued');
    status='idle';
    queue.wake('parent');
    await waitFor(()=>sent.length===1);
    assert.match(sent[0].text,/普通完成/);assert.match(sent[0].text,/致命失败摘要/);assert.match(sent[0].text,/紧急批次摘要/);
    assert.equal(outcomes.filter(([,outcome])=>outcome==='sent').length,3);
    assert.equal(steers.length,0);
  }finally{queue.close();}
});

test('urgent on a user entry is stripped and never steers',async()=>{
  const steers=[];
  const {queue,store,sent}=await makeQueue({
    window:50,maxWait:120,status:'running',
    steerImpl:async()=>{steers.push(1);return {delivery:'guide'};},
  });
  try{
    await queue.add({id:'user-urgent',threadId:'parent',text:'用户排队消息',images:[],files:[],urgent:true});
    await flush();await flush();await flush();
    assert.equal(steers.length,0);
    assert.equal(sent.length,0,'a user entry still waits for the next turn while the parent runs');
    assert.equal(store.saved.get('user-urgent').urgent,undefined,'urgency is an internal-lane flag only');
    assert.equal(store.saved.get('user-urgent').status,'queued');
  }finally{queue.close();}
});

test('a turn-end wake clears the running-deferral cadence for parked internal wakes',async()=>{
  let threadStatus='running';
  const {queue,sent}=await makeQueue({window:40,maxWait:100,status:async()=>threadStatus});
  try{
    await queue.add(internalRow('wake-deferred',singleWithSummary({taskId:'task-deferred',summary:'停车待收'})));
    await flush();await flush();await flush();
    assert.equal(sent.length,0);
    assert.ok(queue.retryAfter.get('wake-deferred')>Date.now(),'running deferral parks the wake on the recheck cadence');
    threadStatus='idle';
    const startedAt=Date.now();
    queue.wake('parent');
    await waitFor(()=>sent.length===1);
    assert.ok(Date.now()-startedAt<3000,'the turn-end wake delivers promptly instead of waiting out the 5s cadence');
    assert.equal(sent[0].id,'wake-deferred');
  }finally{queue.close();}
});

test('a zero coalescing window delivers the ready group immediately, still merged',async()=>{
  const {queue,sent}=await makeQueue({window:0,maxWait:0});
  try{
    await queue.add(internalRow('zero-a',singleWithSummary({taskId:'task-zero-a'})));
    await queue.add(internalRow('zero-b',singleWithSummary({taskId:'task-zero-b'})));
    await waitFor(()=>sent.length===1);
    assert.ok(sent[0].text.startsWith('子代理结果 · 2 项'));
  }finally{queue.close();}
});
