import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {CrossHarnessTasks,completionResultVersion,completionNotificationId,geminiVirtualPeerId} from '../src/services/crossHarnessTasks.ts';
import {canonicalPath,geminiWorkspacePolicy,defaultDelegationPolicy} from '../src/services/subagentPolicy.ts';
import {FollowupQueue} from '../src/services/followupQueue.ts';
import {SubmissionFailure} from '../src/services/submissionErrors.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {setPiRpcModuleForTest,closeAllPiRpc} from '../src/services/piRpc.ts';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';

const root=mkdtempSync(path.join(tmpdir(),'cross-harness-test-'));
const file=path.join(root,'tasks.sqlite'),receipts=new Map(),histories=new Map(),stopped=[],relations=[],submitted=[];
let sends=0,reportsRunning=false;
const port={
  submit:async command=>{
    submitted.push(command);
    sends++;
    const child=command.threadId||`zcode-child-${sends}`;
    receipts.set(command.requestId,{state:'accepted',threadId:child});
    histories.set(child,[{type:'turn.started',threadId:child,turnId:`turn-${sends}`,requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()}]);
  },
  receipt:async id=>receipts.get(id),requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],events:async id=>histories.get(id)||[],allowsUnattributedStart:()=>true,
  running:()=>reportsRunning,interrupt:async id=>stopped.push(id),relate:(...args)=>relations.push(args),
};
const tasks=new CrossHarnessTasks(file,port);let reopened,recovery,failing,legacy;
try{
  assert.equal(existsSync(file),false);
  assert.deepEqual(await tasks.overview(),[]);
  assert.equal(existsSync(file),false,'opening an empty management view must not create task storage');
  const input={id:randomUUID(),parentId:'parent-a',projectPath:path.join(root,'project'),model:'zcode::test',name:'界面修复',text:'inspect',roleContext:'fixture selected skill'};
  await assert.rejects(tasks.create({...input,id:randomUUID(),model:'codex::gpt-6-sol',writablePaths:['.']}),/文件级写入范围/);
  const first=await tasks.create(input);
  assert.equal(first.state,'running');assert.equal(sends,1);
  assert.ok(submitted[0].text.includes(input.roleContext),'initial dispatch sends the selected role and skills');
  assert.equal(first.name,'界面修复');assert.equal(tasks.linked(first.childId).name,'界面修复');
  assert.equal((await tasks.create(input)).id,first.id);assert.equal(sends,1);
  await assert.rejects(tasks.create({...input,text:'different'}),/请求 ID/);
  const firstReceiptId=submitted[0].requestId,firstReceipt=receipts.get(firstReceiptId);
  receipts.set(firstReceiptId,{...firstReceipt,threadId:'mismatched-child'});
  const mismatched=await tasks.inspect(first.id);
  assert.equal(mismatched.state,'unknown');assert.match(mismatched.error,/身份不一致/);
  assert.equal((await tasks.list('parent-a')).length,1,'an identity conflict must not fail the full task list');
  receipts.set(firstReceiptId,firstReceipt);
  const concurrentInput={...input,id:randomUUID(),text:'parallel idempotency'};
  const concurrent=await Promise.all([tasks.create(concurrentInput),tasks.create(concurrentInput)]);
  assert.equal(concurrent[0].id,concurrent[1].id);assert.equal(concurrent[0].state,'running','same directory allows concurrent writers');assert.equal(sends,2,'concurrent duplicate request IDs dispatch once');
  assert.equal((await tasks.overview()).length,2,'management includes tasks across parent sessions');
  assert.equal((await tasks.overview(1)).length,1,'management uses a bounded page');
  await assert.rejects(tasks.stop(randomUUID()),/不存在/);
  await tasks.stop(first.id);assert.deepEqual(stopped,[first.childId]);
  const firstEvents=histories.get(first.childId);
  firstEvents.push({type:'turn.started',threadId:first.childId,turnId:'other-turn',requestId:'other-request',createdAt:new Date(Date.now()+15).toISOString()});
  assert.equal((await tasks.inspect(first.id)).state,'unknown');
  await assert.rejects(tasks.stop(first.id),/未确认运行/);assert.equal(stopped.length,1);
  firstEvents.pop();
  firstEvents.push({type:'message.delta',threadId:first.childId,turnId:'turn-1',itemId:'answer',text:'done',textComplete:true,createdAt:new Date(Date.now()+20).toISOString()});
  firstEvents.push({type:'turn.completed',threadId:first.childId,turnId:'turn-1',status:'completed',createdAt:new Date(Date.now()+21).toISOString()});
  reportsRunning=true;
  const completed=await tasks.inspect(first.id);
  assert.equal(completed.result,'done');assert.equal(completed.state,'completed','a terminal turn event must win over a lagging process-running signal');
  firstEvents.splice(firstEvents.length-1,0,{type:'error',threadId:first.childId,message:'old recovered error',createdAt:new Date(Date.now()+20).toISOString()});
  firstEvents.at(-1).status='error';
  assert.equal((await tasks.inspect(first.id)).error,'old recovered error','adapter errors without turnId must reach the task card');
  firstEvents.at(-1).status='completed';
  assert.equal((await tasks.inspect(first.id)).error,undefined,'completed turns must not retain recovered errors');
  reportsRunning=false;
  const followupInput={id:randomUUID(),text:'continue'};
  const followups=await Promise.all([tasks.followup(first.id,followupInput),tasks.followup(first.id,followupInput)]);
  assert.equal(followups[0].childId,first.childId);assert.equal(followups[1].id,followups[0].id);assert.equal(sends,3,'concurrent duplicate followups dispatch once');
  assert.ok(!submitted[2].text.includes(input.roleContext),'continuing a completed child does not resend role and skill text');
  await tasks.close();
  reopened=new CrossHarnessTasks(file,{...port,receipt:async()=>undefined});
  const recoveredTask=await reopened.inspect(first.id);
  assert.equal(recoveredTask.state,'running','persisted request events must recover state when a receipt is missing');
  await assert.rejects(reopened.followup(first.id,{id:randomUUID(),text:'unsafe'}),/仍在运行/);
  assert.ok(relations.some(([parent,child])=>parent==='parent-a'&&child===first.childId));
  await reopened.close();

  const recoveryReceipts=new Map(),recoveryHistory=new Map(),recoveryRunning=new Set();let recoverySends=0,hostConnected=true,slowStartedResolve,slowReleaseResolve;
  const slowStarted=new Promise(resolve=>slowStartedResolve=resolve);
  const recoveryPort={...port,receipt:async id=>recoveryReceipts.get(id),requestThread:id=>[...recoveryHistory].find(([,events])=>events.some(event=>event.requestId===id))?.[0],events:async id=>recoveryHistory.get(id)||[],connected:()=>hostConnected,running:child=>recoveryRunning.has(child),
    submit:async command=>{
      recoverySends++;
      if(command.text.includes('slow-submit')){
        slowStartedResolve();
        await new Promise(resolve=>slowReleaseResolve=resolve);
      }
      if(command.text.includes('crash-before-submit'))return;
      const child=`recovery-child-${recoverySends}`;
      if(command.text.includes('missing-receipt-with-thread')){
        const turnId=`recovery-turn-${recoverySends}`,createdAt=new Date(Date.now()+10).toISOString();
        recoveryHistory.set(child,[{type:'turn.started',threadId:child,turnId,requestId:command.requestId,createdAt},{type:'turn.completed',threadId:child,turnId,status:'completed',createdAt:new Date(Date.now()+20).toISOString()}]);
        return;
      }
      if(command.text.includes('stale-uncertain')){
        recoveryReceipts.set(command.requestId,{state:'uncertain',updatedAt:new Date(Date.now()-6*60_000).toISOString()});
        return;
      }
      if(command.text.includes('stale-starting')){
        recoveryReceipts.set(command.requestId,{state:'starting',threadId:child,updatedAt:new Date(Date.now()-6*60_000).toISOString()});
        const createdAt=new Date(Date.now()+10).toISOString(),turnId=`recovery-turn-${recoverySends}`;
        recoveryHistory.set(child,[{type:'turn.started',threadId:child,turnId,requestId:command.requestId,createdAt},{type:'turn.completed',threadId:child,turnId,status:'completed',createdAt:new Date(Date.now()+20).toISOString()}]);
        return;
      }
      if(command.text.includes('stale-offline')){
        recoveryReceipts.set(command.requestId,{state:'uncertain',threadId:child,updatedAt:new Date(Date.now()-6*60_000).toISOString()});
        const turnId=`recovery-turn-${recoverySends}`,createdAt=new Date(Date.now()+10).toISOString();
        recoveryHistory.set(child,[{type:'turn.started',threadId:child,turnId,requestId:command.requestId,createdAt}]);hostConnected=false;
        return;
      }
      recoveryReceipts.set(command.requestId,{state:'accepted',threadId:child});
      recoveryHistory.set(child,[{type:'turn.started',threadId:child,turnId:`recovery-turn-${recoverySends}`,requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()}]);
      recoveryRunning.add(child);
    },
  };
  recovery=new CrossHarnessTasks(path.join(root,'recovery.sqlite'),recoveryPort);
  const slowInput={id:randomUUID(),parentId:'parent-a',projectPath:path.join(root,'slow-project'),model:'zcode::test',text:'slow-submit'};
  const slowCreation=recovery.create(slowInput);
  await slowStarted;
  const recoveryDb=new DatabaseSync(path.join(root,'recovery.sqlite'));
  recoveryDb.prepare('UPDATE rounds SET createdAt=? WHERE id=?').run(new Date(Date.now()-6*60_000).toISOString(),slowInput.id);
  recoveryDb.close();
  assert.equal((await recovery.list('parent-a'))[0].state,'unknown');
  const slowClaimDb=new DatabaseSync(path.join(root,'recovery.sqlite'));
  assert.equal(slowClaimDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(slowClaimDb.prepare('SELECT taskId FROM rounds WHERE id=?').get(slowInput.id).taskId).n,1);
  slowClaimDb.close();
  slowReleaseResolve();
  assert.equal((await slowCreation).state,'running','an active submit must not be mistaken for an orphan');

  // A late rate-limit error must not rotate a request that already started.
  for(const state of ['accepted','starting','uncertain','event-only']){
    const child='late-429-'+state,requests=[];
    const delayed=new CrossHarnessTasks(path.join(root,child+'.sqlite'),{...port,
      receipt:async id=>state!=='event-only'&&requests.includes(id)?{state,threadId:child}:undefined,
      requestThread:id=>requests.includes(id)?child:undefined,
      events:async()=>requests.map(requestId=>({type:'turn.started',threadId:child,turnId:requestId,requestId})),
      running:id=>id===child,
      submit:async command=>{
        requests.push(command.requestId);
        throw Object.assign(Error('429 retry after 1ms'),{retryAfterMs:1});
      },
    });
    try{
      const active=await delayed.create({...slowInput,id:randomUUID(),model:'opencode::test',text:'response lost',maxRetries:1});
      assert.equal(requests.length,1,state+' cannot create a second native turn');
      assert.equal(active.childId,child);
    }finally{await delayed.close();}
  }

  const deferredInput={...slowInput,id:randomUUID(),text:'return durable receipt before native launch'};
  let beginDeferred,finishDeferred;
  const deferredStarted=new Promise(resolve=>{beginDeferred=resolve;});
  let deferredAttempts=0;
  const deferred=new CrossHarnessTasks(path.join(root,'deferred.sqlite'),{...port,submit:async()=>{
    deferredAttempts++;
    if(deferredAttempts>1)throw Error('Native launch rejected');
    beginDeferred();await new Promise((_,reject)=>{finishDeferred=reject;});
  }});
  try{
    const admitted=await deferred.create(deferredInput,{acceptEarly:true});
    assert.equal(admitted.state,'starting');assert.equal(admitted.childId,null);
    assert.equal((await deferred.create(deferredInput,{acceptEarly:true})).id,admitted.id);
    assert.equal((await deferred.inspect(admitted.id)).state,'starting');
    await deferredStarted;finishDeferred(Error('Native launch rejected'));
    // before-submit retries exhaust (default maxRetries=2) and then fail.
    let failed;
    for(let tick=0;tick<30;tick++){await new Promise(resolve=>setImmediate(resolve));failed=await deferred.inspect(admitted.id);if(failed.state==='failed')break;}
    assert.equal(deferredAttempts,3,'same-channel retries are bounded by maxRetries');
    assert.equal(failed.state,'failed');assert.equal(failed.error,'Native launch rejected');
    assert.equal((await deferred.create(deferredInput,{acceptEarly:true})).state,'failed');
  }finally{await deferred.close();}

  const orphanInput={id:randomUUID(),parentId:'parent-a',projectPath:path.join(root,'orphan-project'),model:'zcode::test',text:'crash-before-submit'};
  const orphan=await recovery.create(orphanInput);
  assert.equal(orphan.state,'unknown');
  const orphanDb=new DatabaseSync(path.join(root,'recovery.sqlite'));
  assert.equal(orphanDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(orphan.id).n,1,'unknown task keeps its registry entry');
  orphanDb.prepare('UPDATE rounds SET createdAt=? WHERE id=?').run(new Date(Date.now()-6*60_000).toISOString(),orphanInput.id);
  orphanDb.close();
  const recovered=await recovery.inspect(orphan.id);
  assert.equal(recovered.state,'failed');assert.match(recovered.error,/没有启动/);
  const retried=await recovery.create({...orphanInput,id:randomUUID(),text:'retry'});
  assert.equal(retried.state,'running');assert.equal(recoverySends,3);
  const staleUncertain=await recovery.create({...orphanInput,id:randomUUID(),projectPath:path.join(root,'uncertain-project'),text:'stale-uncertain'});
  assert.equal(staleUncertain.state,'failed');assert.match(staleUncertain.error,/没有关联子会话/);
  const staleStart=await recovery.create({...orphanInput,id:randomUUID(),projectPath:path.join(root,'starting-project'),text:'stale-starting'});
  assert.equal(staleStart.state,'completed','a stale starting receipt with a persisted terminal event must recover');
  const recoveredByEvent=await recovery.create({...orphanInput,id:randomUUID(),projectPath:path.join(root,'event-recovery-project'),text:'missing-receipt-with-thread'});
  assert.equal(recoveredByEvent.state,'completed','a correlated Gateway event must recover a missing receipt');
  const offlinePath=path.join(root,'offline-project');
  const offline=await recovery.create({...orphanInput,id:randomUUID(),projectPath:offlinePath,text:'stale-offline'});
  assert.equal((await recovery.inspect(offline.id)).state,'unknown','a disconnected harness must not be treated as an idle session');
  const offlineClaimDb=new DatabaseSync(path.join(root,'recovery.sqlite'));
  assert.equal(offlineClaimDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(offline.id).n,1,'offline unknown task keeps its registry entry');
  offlineClaimDb.close();
  hostConnected=true;
  assert.equal((await recovery.inspect(offline.id)).state,'interrupted');
  assert.equal((await recovery.inspect(offline.id)).state,'interrupted','persisted local terminal state must not change on the next read');
  const offlineRetry=await recovery.create({...orphanInput,id:randomUUID(),projectPath:offlinePath,text:'retry'});
  assert.equal(offlineRetry.state,'running','a confirmed interrupted task must release its directory claim');
  const legacyFile=path.join(root,'legacy.sqlite'),legacyDb=new DatabaseSync(legacyFile);
  legacyDb.exec('CREATE TABLE rounds(id TEXT PRIMARY KEY,taskId TEXT NOT NULL,requestId TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,createdAt TEXT NOT NULL,localError TEXT)');legacyDb.close();
  legacy=new CrossHarnessTasks(legacyFile,port);
  const migrated=await legacy.create({...input,id:randomUUID(),projectPath:path.join(root,'legacy-project')});
  assert.equal(migrated.state,'running','existing task databases must migrate without losing availability');
  const migrationCheck=new DatabaseSync(legacyFile);
  assert.ok((migrationCheck.prepare('PRAGMA table_info(rounds)').all()).some(column=>column.name==='localState'));
  migrationCheck.close();
  let receiptReads=0;
  failing=new CrossHarnessTasks(path.join(root,'failure.sqlite'),{...port,submit:async()=>{throw Error('primary submission failure');},receipt:async()=>{if(++receiptReads>1)throw Error('receipt lookup failure');return undefined;}});
  await assert.rejects(failing.create({...input,id:randomUUID(),projectPath:path.join(root,'failure-project')}),/primary submission failure/);
  await recovery.close();

  // Accepted round that lost its native terminal event, plus directory
  // read/write concurrency, nesting limits and stable client handles.
  const concurrencyReceipts=new Map(),concurrencyHistory=new Map(),concurrencyRunning=new Set(),concurrencyPending=new Map();let concurrencySends=0,concurrencyConnected=true;
  const concurrencyPort={
    submit:async command=>{
      concurrencySends++;
      const child=command.threadId||`cx-child-${concurrencySends}`;
      concurrencyReceipts.set(command.requestId,{state:'accepted',threadId:child});
      concurrencyHistory.set(child,[{type:'turn.started',threadId:child,turnId:`cx-turn-${concurrencySends}`,requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()}]);
      concurrencyRunning.add(child);
    },
    receipt:async id=>concurrencyReceipts.get(id),
    requestThread:id=>[...concurrencyHistory].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>concurrencyHistory.get(id)||[],
    running:id=>concurrencyRunning.has(id),
    connected:()=>concurrencyConnected,
    pendingApprovals:child=>concurrencyPending.get(child)||0,
    allowsUnattributedStart:()=>true,
    interrupt:async()=>{},
    relate:()=>{},
  };
  // This scenario pins the 8/4/4 caps explicitly so its counts do not
  // drift with the service defaults (now 10/5/5, pinned in
  // concurrency-scheduler.test.mjs).
  const concurrency=new CrossHarnessTasks(path.join(root,'concurrency.sqlite'),concurrencyPort,{globalMax:8,perParentMax:4,defaultPerHarness:4});
  const common={parentId:'cx-parent',model:'zcode::test'};
  const finishActive=async()=>{
    for(const [child,events] of concurrencyHistory){const start=events.find(event=>event.type==='turn.started');events.push({type:'turn.completed',threadId:child,turnId:start.turnId,status:'completed',createdAt:new Date(Date.now()+100).toISOString()});concurrencyRunning.delete(child);}
    for(const task of concurrency.descendants('cx-parent'))await concurrency.inspect(task.id);
  };
  try{
    const lostDir=path.join(root,'lost-terminal');
    const lost=await concurrency.create({id:randomUUID(),projectPath:lostDir,text:'lost terminal',...common});
    assert.equal(lost.state,'running');
    concurrencyRunning.delete(lost.childId);
    const lostSnapshot=await concurrency.inspect(lost.id);
    assert.equal(lostSnapshot.state,'interrupted','an online idle session must recover a missing terminal event');
    assert.match(lostSnapshot.error,/未记录终态/);
    assert.equal((await concurrency.create({id:randomUUID(),projectPath:lostDir,text:'after recovery',...common})).state,'running','a confirmed interrupted round must release its directory claim');

    const offlineDir=path.join(root,'offline-terminal');
    const offlinePending=await concurrency.create({id:randomUUID(),projectPath:offlineDir,text:'offline pending',...common});
    concurrencyRunning.delete(offlinePending.childId);concurrencyConnected=false;
    assert.equal((await concurrency.inspect(offlinePending.id)).state,'unknown','a disconnected harness must not be declared finished');
    const claimCheckDb=new DatabaseSync(path.join(root,'concurrency.sqlite'));
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(offlinePending.id).n,1,'unknown task keeps its registry entry');
    concurrencyConnected=true;
    const offlineEvents=concurrencyHistory.get(offlinePending.childId);
    offlineEvents.push({type:'turn.completed',threadId:offlinePending.childId,turnId:offlineEvents.at(-1).turnId,status:'completed',createdAt:new Date(Date.now()+20).toISOString()});
    assert.equal((await concurrency.inspect(offlinePending.id)).state,'completed','a native terminal event still wins after unknown');
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(offlinePending.id).n,0);
    await finishActive();

    // Parallel writers, write+read, parent/child paths, idempotency, terminal release isolation.
    const sharedDir=path.join(root,'shared-parallel');
    const writer1Req={id:randomUUID(),projectPath:sharedDir,text:'writer 1',...common};
    const writer1=await concurrency.create(writer1Req);
    const sendsBeforeReplay=concurrencySends;
    assert.equal((await concurrency.create(writer1Req)).id,writer1.id,'same directory idempotent replay stays deduplicated');
    assert.equal(concurrencySends,sendsBeforeReplay);
    const writer2=await concurrency.create({id:randomUUID(),projectPath:sharedDir,text:'writer 2',...common});
    const reader1=await concurrency.create({id:randomUUID(),projectPath:sharedDir,text:'reader 1',accessMode:'read',...common});
    const childWriter=await concurrency.create({id:randomUUID(),projectPath:path.join(sharedDir,'nested','sub'),text:'child writer',...common});
    assert.ok([writer1,writer2,reader1,childWriter].every(task=>task.state==='running'),'same-dir write+write, write+read and parent/child paths run concurrently');
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,4);
    const w1Events=concurrencyHistory.get(writer1.childId);
    w1Events.push({type:'turn.completed',threadId:writer1.childId,turnId:w1Events.at(-1).turnId,status:'completed',createdAt:new Date(Date.now()+50).toISOString()});
    concurrencyRunning.delete(writer1.childId);
    assert.equal((await concurrency.inspect(writer1.id)).state,'completed');
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(writer1.id).n,0,'terminal task releases only its own registry entry');
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,3,'other active tasks in the same/child directory retain their entries');
    assert.equal((await concurrency.inspect(writer2.id)).state,'running');
    await finishActive();
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,0);

    // Capacity limits (total 8 / parent 4 / harness 4) queue instead of
    // rejecting (Batch D), including unknown and waiting_approval holders.
    const capDir=path.join(root,'capacity-shared');
    const p1z1=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'zcode::test',text:'p1z1'});
    const p1z2=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'zcode::test',text:'p1z2'});
    const p1c1=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'codex::gpt-6-sol',text:'p1c1'});
    const p1c2=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'codex::gpt-6-sol',text:'p1c2'});
    const queuedP1=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'opencode::test',text:'p1-over'});
    assert.equal(queuedP1.state,'queued','per-parent overflow queues durably instead of rejecting');
    assert.match(queuedP1.queueReason,/perParentMax=4/);
    assert.equal(queuedP1.queuePosition,1);
    assert.equal(queuedP1.childId,null);
    const p2z1=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'zcode::test',text:'p2z1'});
    const p2z2=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'zcode::test',text:'p2z2'});
    const queuedZ=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'zcode::test',text:'zcode-over'});
    assert.equal(queuedZ.state,'queued','per-harness overflow queues');
    assert.match(queuedZ.queueReason,/perHarness\[zcode\]=4/);
    assert.equal(queuedZ.queuePosition,2);
    const p2c1=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'codex::gpt-6-sol',text:'p2c1'});
    const p2c2=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'codex::gpt-6-sol',text:'p2c2'});
    const queuedTotal=await concurrency.create({id:randomUUID(),parentId:'cap-p3',projectPath:capDir,model:'opencode::test',text:'total-over'});
    assert.equal(queuedTotal.state,'queued','global overflow queues');
    assert.match(queuedTotal.queueReason,/globalMax=8/);
    assert.equal(queuedTotal.queuePosition,3);
    assert.equal(concurrency.getConcurrencyStatus().queuedCount,3);
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,8,'queued rounds hold no directory claim');
    // Mark one task waiting_approval and one unknown: both still occupy capacity.
    concurrencyPending.set(p1z1.childId,1);
    assert.equal((await concurrency.inspect(p1z1.id)).state,'waiting_approval');
    concurrencyRunning.delete(p2z1.childId);concurrencyConnected=false;
    assert.equal((await concurrency.inspect(p2z1.id)).state,'unknown');
    const queuedStill=await concurrency.create({id:randomUUID(),parentId:'cap-p3',projectPath:capDir,model:'opencode::test',text:'still-full'});
    assert.equal(queuedStill.state,'queued','waiting_approval and unknown tasks still occupy their slots');
    assert.equal(queuedStill.queuePosition,4);
    concurrencyConnected=true;
    concurrencyPending.set(p1z1.childId,0);
    const p1z1Events=concurrencyHistory.get(p1z1.childId);
    p1z1Events.push({type:'turn.completed',threadId:p1z1.childId,turnId:p1z1Events.at(-1).turnId,status:'completed',createdAt:new Date(Date.now()+60).toISOString()});
    concurrencyRunning.delete(p1z1.childId);
    assert.equal((await concurrency.inspect(p1z1.id)).state,'completed');
    await concurrency.promoteQueuedTasks();
    await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
    const promotedP1=await concurrency.inspect(queuedP1.id);
    assert.equal(promotedP1.state,'running','terminal release promotes the first fitting queued round');
    assert.ok(promotedP1.childId,'promoted round was actually submitted');
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,8,'the freed slot is taken by its promoted round');
    assert.equal((await concurrency.inspect(queuedZ.id)).state,'queued','a still-blocked round stays queued behind a promotable head');
    assert.ok([p1z2,p1c1,p1c2,p2z2,p2c1,p2c2].every(t=>t.childId));
    const capIds=[p1z2.id,p1c1.id,p1c2.id,p2z1.id,p2z2.id,p2c1.id,p2c2.id,queuedP1.id,queuedZ.id,queuedTotal.id,queuedStill.id];
    for(let round=0;round<8;round++){
      for(const [child,events] of concurrencyHistory){if(concurrencyRunning.has(child)||child===p2z1.childId){const start=events.find(e=>e.type==='turn.started');if(start&&!events.some(e=>e.type==='turn.completed'))events.push({type:'turn.completed',threadId:child,turnId:start.turnId,status:'completed',createdAt:new Date(Date.now()+120+round).toISOString()});concurrencyRunning.delete(child);}}
      for(const id of capIds)await concurrency.inspect(id).catch(()=>{});
      await concurrency.promoteQueuedTasks();
      await new Promise(resolve=>setImmediate(resolve));
      if(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n===0&&concurrency.getConcurrencyStatus().queuedCount===0)break;
    }
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,0,'the queue drains fully as slots free');
    assert.equal(concurrency.getConcurrencyStatus().queuedCount,0);
    claimCheckDb.close();

    const rootDir=path.join(root,'nest-root');
    const rootWrite=await concurrency.create({id:randomUUID(),projectPath:rootDir,text:'root write',...common});
    await assert.rejects(concurrency.create({id:randomUUID(),parentId:rootWrite.childId,projectPath:rootDir,text:'nested write',model:'zcode::test'}),/子代理不能再派发/);
    await finishActive();
    const ancestorReadDir=path.join(root,'nest-read');
    const ancestorRead=await concurrency.create({id:randomUUID(),projectPath:ancestorReadDir,text:'ancestor read',accessMode:'read',...common});
    await assert.rejects(concurrency.batchStart({id:randomUUID(),parentId:ancestorRead.childId,projectPath:ancestorReadDir,
      tasks:[{text:'nested read',accessMode:'read',model:'zcode::test'}]}),/子代理不能再派发/);
    await finishActive();

    const approvalDir=path.join(root,'approval-pending');
    const approvalTask=await concurrency.create({id:randomUUID(),projectPath:approvalDir,text:'waiting approval',...common});
    concurrencyPending.set(approvalTask.childId,1);
    const waiting=await concurrency.inspect(approvalTask.id);
    assert.equal(waiting.state,'waiting_approval','a running session with native approvals reports waiting_approval');
    await assert.rejects(concurrency.followup(approvalTask.id,{id:randomUUID(),text:'too early'}),/仍在运行/);
    await concurrency.stop(approvalTask.id);
    const approvalDb=new DatabaseSync(path.join(root,'concurrency.sqlite'));
    assert.equal(approvalDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE taskId=?').get(approvalTask.id).n,1,'waiting_approval keeps its directory claim');
    approvalDb.close();
    concurrencyPending.set(approvalTask.childId,0);
    assert.equal((await concurrency.inspect(approvalTask.id)).state,'running','a resolved approval returns the task to running');
    await finishActive();

    const handle='client-handle-stable-1';
    const handled=await concurrency.create({id:handle,projectPath:path.join(root,'handle-project'),text:'stable handle',...common});
    const sendsBeforeHandle=concurrencySends;
    assert.equal((await concurrency.create({id:handle,projectPath:path.join(root,'handle-project'),text:'stable handle',...common})).id,handled.id,'a stable client handle is not required to be a UUID');
    assert.equal(concurrencySends,sendsBeforeHandle,'a replayed client handle must not dispatch again');
    await assert.rejects(concurrency.create({id:handle,projectPath:path.join(root,'handle-project'),text:'different content',...common}),/请求 ID/);

    const legacyClaimsFile=path.join(root,'legacy-claims.sqlite'),legacyClaimsDir=path.join(root,'legacy-claims-project');
    const legacyClaimsKey=process.platform==='win32'?path.resolve(legacyClaimsDir).toLowerCase():path.resolve(legacyClaimsDir);
    const legacyClaimsDb=new DatabaseSync(legacyClaimsFile);
    legacyClaimsDb.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,childId TEXT UNIQUE,createdAt TEXT NOT NULL,hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE rounds(id TEXT PRIMARY KEY,taskId TEXT NOT NULL,requestId TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,createdAt TEXT NOT NULL,localError TEXT);
      CREATE TABLE directory_claims(directory TEXT PRIMARY KEY,taskId TEXT NOT NULL UNIQUE);`);
    legacyClaimsDb.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?)').run('legacy-claim-task','legacy-claim-parent',legacyClaimsDir,'zcode::test',null,null,new Date().toISOString(),0);
    legacyClaimsDb.prepare('INSERT INTO rounds VALUES(?,?,?,?,?,?)').run('legacy-claim-round','legacy-claim-task','legacy-claim-request','fingerprint',new Date().toISOString(),null);
    legacyClaimsDb.prepare('INSERT INTO directory_claims VALUES(?,?)').run(legacyClaimsKey,'legacy-claim-task');
    legacyClaimsDb.close();
    const migratedClaims=new CrossHarnessTasks(legacyClaimsFile,concurrencyPort);
    try{
      const parallelAfterMigration=await migratedClaims.create({id:randomUUID(),projectPath:legacyClaimsDir,text:'after legacy claims',...common});
      assert.equal(parallelAfterMigration.state,'running','legacy single-claim table migrates to allow concurrent tasks in the same directory');
      const migratedDb=new DatabaseSync(legacyClaimsFile);
      assert.equal((migratedDb.prepare('SELECT mode FROM directory_claims WHERE taskId=?').get('legacy-claim-task')).mode,'write');
      assert.equal((migratedDb.prepare('SELECT COUNT(*) n FROM directory_claims WHERE directory=?').get(legacyClaimsKey)).n,2);
      migratedDb.close();
    }finally{await migratedClaims.close();}
  }finally{await concurrency.close();}
  console.log('cross-harness task isolation and recovery: ok');
}finally{await tasks.close();await reopened?.close();await recovery?.close();await failing?.close();await legacy?.close();if(path.dirname(path.resolve(root))===path.resolve(tmpdir())&&path.basename(root).startsWith('cross-harness-test-'))rmSync(root,{recursive:true,force:true});}

// A recovery verdict (localError persisted) yields to the authoritative stream:
// once the turn's completed event arrives, the round reports completed again.
{
  const file=path.join(tmpdir(),'cross-harness-revert-'+randomUUID()+'.sqlite');
  const histories=new Map();const runningNow=new Set();
  const port={
    submit:async command=>{histories.set('child-revert',[]);runningNow.add('child-revert');return {};},
    receipt:async id=>({state:'accepted',threadId:'child-revert',updatedAt:new Date().toISOString()}),
    requestThread:()=>'child-revert',
    events:async threadId=>histories.get(threadId)||[],
    running:threadId=>runningNow.has(threadId),
    connected:()=>true,
    allowsUnattributedStart:()=>false,
    interrupt:async()=>{},
    relate:()=>{},
  };
  // First submission creates the accepted round with a started turn.
  const tasks0=new CrossHarnessTasks(file,port);
  const submitted=await tasks0.create({id:randomUUID(),parentId:'parent-revert',projectPath:path.join(tmpdir(),'revert-'+randomUUID()),model:'grok::g',text:'t'});
  const child='child-revert';
  const roundRow=new DatabaseSync(file).prepare('SELECT requestId FROM rounds WHERE taskId=? ORDER BY rowid').all(submitted.id).at(-1);
  histories.get(child).push({type:'turn.started',threadId:child,turnId:'turn-r',requestId:roundRow.requestId,createdAt:new Date().toISOString()});
  runningNow.delete(child);
  const recovered=await tasks0.inspect(submitted.id);
  assert.equal(recovered.state,'interrupted','online + idle + missing terminal -> interrupted');
  assert.match(recovered.error,/轮次已结束但未记录终态/);
  // The authoritative terminal event arrives later (e.g. after a host reconnect).
  histories.get(child).push({type:'turn.completed',threadId:child,turnId:'turn-r',status:'completed',createdAt:new Date(Date.now()+10).toISOString()});
  const reverted=await tasks0.inspect(submitted.id);
  assert.equal(reverted.state,'completed','late terminal event overrides the recovery verdict');
  assert.equal(reverted.error,undefined);
  await tasks0.close();
}

// Completion wakes the parent through its durable queue without polling from MCP.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-wake-')),file=path.join(home,'tasks.sqlite');
  const saved=new Map(),sent=[],receipts=new Map(),events=new Map();
  let parentStatus='running',attempt=0,loseAcknowledgement=true,eventReads=0;
  const store={readFollowups:()=>[...saved.values()].map(v=>({...v})),readActiveFollowups:()=>[...saved.values()].map(v=>({...v})),readFollowup:id=>{const value=saved.get(id);return value?{...value}:undefined},writeFollowup:(id,value,onlyIfAbsent)=>{if(onlyIfAbsent&&saved.has(id))return{...saved.get(id)};saved.set(id,{...value});},writeFollowupOrder:()=>{},removeFollowup:id=>saved.delete(id)};
  const makeQueue=()=>FollowupQueue.open(store,{canSteer:()=>false},async()=>parentStatus,async entry=>sent.push(entry));
  let queue=await makeQueue();
  const port={
    submit:async c=>{
      attempt++;const child=c.threadId||'opencode-wake-child';
      receipts.set(c.requestId,{state:'accepted',threadId:child});
      events.set(child,[{type:'turn.started',threadId:child,turnId:'turn-'+attempt,requestId:c.requestId,createdAt:new Date(Date.now()+1).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),requestThread:()=>undefined,events:async id=>{eventReads++;return events.get(id)||[];},running:id=>events.get(id)?.at(-1)?.type==='turn.started',
    allowsUnattributedStart:()=>false,interrupt:async()=>{},relate:()=>{},
    notifyParent:async c=>{
      await queue.add({id:c.id,threadId:c.parentId,text:JSON.stringify(c),images:[],files:[]});
      if(loseAcknowledgement){loseAcknowledgement=false;throw Error('queue acknowledgement lost');}
    },
  };
  let tasks=new CrossHarnessTasks(file,port);
  try{
    const first=await tasks.create({id:randomUUID(),parentId:'parent-wake',projectPath:path.join(home,'project'),model:'opencode::test',text:'first'});
    const beforeMonitor=eventReads;await tasks.checkCompletions();assert.equal(eventReads,beforeMonitor,'live child monitoring must not rescan transcripts');
    const finish=(status='completed')=>events.get(first.childId).push(
      {type:'message.delta',threadId:first.childId,turnId:'turn-'+attempt,itemId:'answer',text:'done-'+attempt,createdAt:new Date(Date.now()+3).toISOString()},
      {type:'turn.completed',threadId:first.childId,turnId:'turn-'+attempt,status,createdAt:new Date(Date.now()+4).toISOString()});
    finish();
    const completed=await tasks.inspect(first.id);
    assert.equal(completed.state,'completed','a notification failure must not fail the child task');
    assert.equal(completed.parentNotification.state,'pending');assert.match(completed.parentNotification.error,/acknowledgement/);
    assert.equal(queue.list('parent-wake').length,1);
    await queue.tick();assert.equal(sent.length,0,'do not interrupt a busy parent');
    await tasks.close();await queue.close();tasks=new CrossHarnessTasks(file,port);queue=await makeQueue();tasks.start();
    await tasks.checkCompletions();
    const snapshots=await Promise.all([tasks.inspect(first.id),tasks.inspect(first.id)]);
    assert(snapshots.every(s=>s.parentNotification.state==='queued'));
    assert.equal(queue.list('parent-wake').length,1,'a lost queue acknowledgement is replayed with the same id');
    parentStatus='completed';await queue.tick();assert.equal(sent.length,1);
    assert.equal(sent[0].model,undefined);assert.equal(sent[0].effort,undefined);assert.equal(sent[0].permission,undefined,'retain parent native settings');
    await tasks.checkCompletions();await queue.tick();assert.equal(sent.length,1);
    await tasks.followup(first.id,{id:randomUUID(),text:'next'});finish('error');
    // The queue may drain while inspect awaits the durable notice write.
    parentStatus='interrupted';
    const failed=await tasks.inspect(first.id);assert.equal(failed.state,'failed');assert.equal(failed.parentNotification.state,'queued');
    await queue.tick();assert.equal(sent.length,1,'an explicitly stopped parent must not restart automatically');
    assert.equal(queue.list('parent-wake')[0].status,'failed');
    // A later child round still gets its own notification even after the queue
    // was stopped, and does not erase the previous round's persisted receipt.
    assert.equal(new Set([...saved.keys()]).size,2);
    await tasks.close();
    const db=new DatabaseSync(file);db.exec('UPDATE rounds SET notifyParent=0,parentNotifiedAt=NULL');db.close();
    tasks=new CrossHarnessTasks(file,port);tasks.start();await tasks.checkCompletions();
    assert.equal(saved.size,2,'legacy finished rounds are not replayed at startup');
    console.log('cross-harness parent wake queue, deduplication and recovery: ok');
  }finally{await tasks.close();await queue.close();rmSync(home,{recursive:true,force:true});}
}

{
  // Real FollowupQueue + AgentSessions integration verifying default permission & setting inheritance:
  // - ordinary AGY/Pi parents retain their saved permission on unset notifyParent followups;
  // - explicit permission (e.g. ask) overrides saved meta.permission;
  // - scoped/restricted subagentPolicy takes precedence over both meta.permission and explicit overrides;
  // - fresh thread.start without permission never gets silent full permission.
  const threads=[],events=[],meta=new Map(),followups=[];
  const runs=[];
  const store={
    threads,
    readAgentMeta:id=>meta.get(id),
    readAgentMetaBatch:async ids=>new Map(ids.filter(id=>meta.has(id)).map(id=>[id,meta.get(id)])),
    writeAgentMeta:(id,v)=>meta.set(id,structuredClone(v)),
    readFollowups:()=>followups.map(f=>({...f})),
    readActiveFollowups:()=>followups.filter(f=>f.status!=='sent').map(f=>({...f})),
    readFollowup:id=>{const f=followups.find(x=>x.id===id);return f?{...f}:undefined},
    writeFollowup:(_id,v,onlyIfAbsent)=>{const idx=followups.findIndex(x=>x.id===v.id);if(onlyIfAbsent&&idx>=0)return{...followups[idx]};if(idx>=0)followups[idx]={...v};else followups.push({...v});},
    writeFollowupOrder:()=>{},
    removeFollowup:id=>{const idx=followups.findIndex(x=>x.id===id);if(idx>=0)followups.splice(idx,1);},
    async upsertThread(v){let t=threads.find(x=>x.id===v.id);if(t)Object.assign(t,v);else threads.push(t={...v});return t;},
  };
  const launch=(command,args,options)=>{
    let resolve;const done=new Promise(r=>resolve=r),stdout=new PassThrough(),stderr=new PassThrough();
    const stdin=new PassThrough();
    const child={stdin,stdout,stderr,then:done.then.bind(done),kill(){stdout.end();resolve({exitCode:0});return true;}};
    runs.push({command,args,options,child,finish(result){
      if(command==='claude')stdout.write(JSON.stringify({type:'result',subtype:'success',result:'ok',is_error:false})+'\n');
      else stdout.write(JSON.stringify({event:'result',result:{status:'SUCCESS',response:result||'ok'}})+'\n');
      stdout.end();resolve({exitCode:0});
    }});
    return child;
  };
  class StubPiClient{
    constructor(config){this.config=config;this.emitter=new EventEmitter();this.process=new EventEmitter();this.prompts=[];StubPiClient.instances.push(this);}
    async start(){}
    async stop(){}
    async getState(){return {sessionId:'pi-sess-1',isStreaming:false};}
    async getSessionStats(){return null;}
    onEvent(fn){this.emitter.on('event',fn);return ()=>this.emitter.off('event',fn);}
    async prompt(text){this.prompts.push(text);queueMicrotask(()=>this.emitter.emit('event',{type:'agent_settled'}));}
  }
  StubPiClient.instances=[];
  setPiRpcModuleForTest({module:{RpcClient:StubPiClient},root:'stub',cliPath:'stub'});
  const prevAgents=process.env.CODEX_MOBILE_CONTROL_AGENTS;
  process.env.CODEX_MOBILE_CONTROL_AGENTS='antigravity,pi,claude';
  const manager=new AgentSessions(store,{publish:e=>events.push(e)},launch,undefined,undefined,async agent=>({command:agent==='antigravity'?'agy':agent,source:'path'}));
  manager.models=async()=>[{model:'antigravity::gemini-3.8-flash',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'},{model:'pi::default',supportedReasoningEfforts:[]},{model:'claude::default',supportedReasoningEfforts:[]}];
  manager.pickerSources.set('antigravity',[{model:'antigravity::gemini-3.8-flash',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'}]);
  manager.pickerSources.set('pi',[{model:'pi::default',supportedReasoningEfforts:[]}]);
  manager.pickerSources.set('claude',[{model:'claude::default',supportedReasoningEfforts:[]}]);
  manager.pickerStamps.set('pi',manager.agentStamp('pi'));
  manager.pickerChecks.set('pi',{at:Date.now(),stamp:manager.agentStamp('pi')});
  let parentStatus='idle';
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>parentStatus,async entry=>{
    await manager.handle({type:'turn.start',threadId:entry.threadId,text:entry.text,images:entry.images,files:entry.files,model:entry.model,effort:entry.effort,mode:entry.mode,fast:entry.fast,permission:entry.permission,requestId:entry.id,projectPath:'C:/workspace'});
  });
  const waitIdle=async id=>{for(let i=0;i<100&&manager.owns(id);i++)await new Promise(r=>setTimeout(r,10));assert(!manager.owns(id));};
  try{
    // New threads without permission never get silent full access.
    await assert.rejects(manager.handle({type:'thread.start',model:'antigravity::gemini-3.8-flash',initialText:'no perm'}),/自动审批或完全访问/);
    await assert.rejects(manager.handle({type:'thread.start',model:'pi::default',initialText:'no perm'}),/完全访问/);

    // 1. Ordinary AGY parent (permission:'auto', effort:'low') callback without model/effort/permission succeeds with auto (not full).
    await manager.handle({type:'thread.start',model:'antigravity::gemini-3.8-flash',effort:'low',permission:'auto',initialText:'parent start'});
    const agyParent=threads.at(-1).id;
    runs.at(-1).finish('done');await waitIdle(agyParent);
    await queue.add({id:'cb-agy',threadId:agyParent,text:'<subagent_notification>done</subagent_notification>',images:[],files:[],sourcePublic:false});
    await queue.tick();runs.at(-1).finish('done');await waitIdle(agyParent);
    const agyCbRun=runs.at(-1);
    assert(agyCbRun.args.includes('--mode')&&agyCbRun.args[agyCbRun.args.indexOf('--mode')+1]==='accept-edits','ordinary AGY callback inherits auto permission');
    assert(!agyCbRun.args.includes('--dangerously-skip-permissions'),'ordinary AGY auto parent must not escalate to full');
    assert.equal(agyCbRun.args[agyCbRun.args.indexOf('--effort')+1],'low');
    assert.equal(meta.get(agyParent).permission,'auto');

    // 2. Ordinary Pi parent (permission:'full') callback without permission succeeds with inherited full.
    await manager.handle({type:'thread.start',model:'pi::default',permission:'full',initialText:'pi parent'});
    const piParent=threads.at(-1).id;
    await waitIdle(piParent);
    await queue.add({id:'cb-pi',threadId:piParent,text:'<subagent_notification>pi done</subagent_notification>',images:[],files:[],sourcePublic:false});
    await queue.tick();await waitIdle(piParent);
    assert(StubPiClient.instances.some(c=>c.prompts.some(p=>p.includes('pi done'))),'ordinary Pi callback inherits saved full permission and runs prompt');
    assert.equal(meta.get(piParent).permission,'full');

    // 3. Explicit ask takes priority over saved meta.permission:'full' on Claude parent.
    await manager.handle({type:'thread.start',model:'claude::default',permission:'full',initialText:'claude parent'});
    const claudeParent=threads.at(-1).id;
    runs.at(-1).finish('done');await waitIdle(claudeParent);
    const previousRuns=runs.length;
    await queue.add({id:'cb-claude-ask',threadId:claudeParent,text:'explicit ask',images:[],files:[],permission:'ask',sourcePublic:false});
    await queue.tick();runs.at(-1).finish('done');await waitIdle(claudeParent);
    assert.equal(runs.length,previousRuns+1,'explicit ask callback starts a new Claude turn');
    const claudeRun=runs.at(-1);
    assert.equal(claudeRun.args[claudeRun.args.indexOf('--permission-mode')+1],'default','explicit ask overrides meta.permission');

    // 4. Restricted subagentPolicy overrides both meta.permission and explicit overrides.
    await manager.handle({type:'thread.start',model:'claude::default',permission:'full',subagentPolicy:{approval:'auto',writablePaths:['src'],canDelegate:false,maxDepth:1,depth:1,parentId:claudeParent,taskId:randomUUID()},initialText:'scoped subagent parent'});
    const scopedParent=threads.at(-1).id;
    runs.at(-1).finish('done');await waitIdle(scopedParent);
    meta.set(scopedParent,{...meta.get(scopedParent),permission:'full'});
    await queue.add({id:'cb-scoped',threadId:scopedParent,text:'scoped notify',images:[],files:[],permission:'full',sourcePublic:false});
    await queue.tick();runs.at(-1).finish('done');await waitIdle(scopedParent);
    const scopedRun=runs.at(-1);
    assert.equal(scopedRun.args[scopedRun.args.indexOf('--permission-mode')+1],'default','scoped subagentPolicy forces ask and cannot be widened by meta or command permission');

    console.log('cross-harness real callback inheritance & policy precedence: ok');
  }finally{
    if(prevAgents===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGENTS;else process.env.CODEX_MOBILE_CONTROL_AGENTS=prevAgents;
    await queue.close();
    await manager.close();
    await closeAllPiRpc();
    setPiRpcModuleForTest(undefined);
  }
}

{
  // Regression coverage:
  // 1) internal inspect does not mark parent consumption;
  // 2) explicit parent consumption (status/wait) suppresses queued callback & prevents delayed wakeup;
  // 3) same version dedupes while new result version delivers, terminal error keeps result, legacy/stale ids are blocked;
  // 4) restart with 'sending' marks uncertain and does not blindly resend;
  // 5) explicit 'not_started' rejection recovers cleanly without losing undelivered callbacks.
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-dedupe-')),file=path.join(home,'tasks.sqlite');
  const saved=new Map(),sent=[],receipts=new Map(),events=new Map(),runtimeEvents=[];
  let parentStatus='running',attempt=0,sendMode='ok',guideCount=0;
  const store={
    confirmFollowupOutcome:entry=>{delete saved.get(entry.id)._outcomePending;},
    readFollowups:()=>[...saved.values()].map(v=>({...v})),
    readActiveFollowups:()=>[...saved.values()].filter(v=>v.status!=='sent').map(v=>({...v})),
    readFollowup:id=>{const v=saved.get(id);return v?{...v}:undefined},
    writeFollowup:(id,value,onlyIfAbsent)=>{if(onlyIfAbsent&&saved.has(id))return{...saved.get(id)};saved.set(id,{...value});},
    writeFollowupOrder:()=>{},
    removeFollowup:id=>saved.delete(id),
  };
  let tasks;
  const makeQueue=()=>FollowupQueue.open(
    store,
    {canSteer:()=>false,guideCallback:async()=>{guideCount++;return false;}},
    async()=>parentStatus,
    async entry=>{
      if(sendMode==='not_started')throw new SubmissionFailure('not_started','尚未开始，已知未发送');
      if(sendMode==='uncertain')throw new SubmissionFailure('uncertain','网关超时，结果待确认');
      sent.push(entry);
    },
    {
      shouldDeliverInternal:entry=>tasks?tasks.shouldDeliverNotification(entry.id,entry.text):true,
      onInternalOutcome:(entry,outcome,error)=>tasks?.recordDeliveryOutcome(entry.id,outcome,error,entry.text),
    },
  );
  let queue=await makeQueue();
  const port={
    submit:async c=>{
      attempt++;const child=c.threadId||`child-${attempt}`;
      receipts.set(c.requestId,{state:'accepted',threadId:child});
      events.set(child,[{type:'turn.started',threadId:child,turnId:'turn-'+attempt,requestId:c.requestId,createdAt:new Date(Date.now()+1).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),
    requestThread:()=>undefined,
    events:async id=>events.get(id)||[],
    running:()=>false,
    allowsUnattributedStart:()=>false,
    interrupt:async()=>{},
    relate:()=>{},
    notifyParent:async c=>{
      const text=`<subagent_notification>\n${JSON.stringify({agent_id:c.childId||c.taskId,status:{[c.state==='completed'?'completed':'errored']:`模型：${c.model}\n\n子任务：${c.taskId}\n\n轮次：${c.roundId}\n\n${c.result}`}})}\n</subagent_notification>`;
      await queue.add({id:c.id,threadId:c.parentId,text,images:[],files:[],sourcePublic:false,internal:'subagent-result'});
    },
    suppressNotification:(id,threadId)=>queue.suppressInternal(id,threadId),
    parentActive:()=>parentStatus==='running',
    publishEvent:e=>runtimeEvents.push(e),
  };
  tasks=new CrossHarnessTasks(file,port);
  try{
    // Case 1 & 2: while the parent runs, a terminal inspect leaves the result
    // only in the durable inbox (pending, no queue entry, no guide attempt);
    // explicit parent consumption (wait/status) is the ACK and cancels any wake.
    const t1=await tasks.create({id:randomUUID(),parentId:'parent-consume',projectPath:path.join(home,'p1'),model:'opencode::test',text:'task-1'});
    events.get(t1.childId).push(
      {type:'message.delta',threadId:t1.childId,turnId:'turn-1',itemId:'m1',text:'8/8 passed',createdAt:new Date(Date.now()+2).toISOString()},
      {type:'turn.completed',threadId:t1.childId,turnId:'turn-1',status:'completed',createdAt:new Date(Date.now()+3).toISOString()},
    );
    const internalView=await tasks.inspect(t1.id);
    assert.equal(internalView.state,'completed');
    assert.equal(internalView.parentNotification.state,'pending','running parent: result stays in the inbox, not enqueued');
    assert.equal(saved.size,0,'no wake entry is enqueued while the parent is running');
    assert.equal(guideCount,0,'no guide attempt into the running parent');
    // Real receipt contract on the runtime tool.completed event: roundId is
    // the true round.id string (the identity /tasks/status and wait accept),
    // roundOrdinal is the rounds.rowid for ordering, version is the
    // resultVersion hash, and the payload carries ids/state/hash only —
    // never the result body.
    const runtime1=runtimeEvents.filter(e=>e.threadId==='parent-consume'&&e.type==='tool.completed');
    assert.equal(runtime1.length,1,'first inbox landing publishes one runtime receipt event');
    const receipt1=runtime1[0].subagentReceipt;
    assert.equal(receipt1.taskId,t1.id);
    assert.equal(receipt1.childId,t1.childId);
    assert.equal(receipt1.state,'completed');
    assert.match(receipt1.version,/^[0-9a-f]{16}$/,'version is the resultVersion hash, not an orderable number');
    const dbReceipt1=new DatabaseSync(file);
    const roundRow1=dbReceipt1.prepare('SELECT id,rowid,resultVersion FROM rounds WHERE taskId=?').get(t1.id);
    dbReceipt1.close();
    assert.equal(receipt1.roundId,roundRow1.id,'roundId is the true round.id string');
    assert.equal(receipt1.roundOrdinal,roundRow1.rowid,'roundOrdinal is the rounds.rowid');
    assert.equal(receipt1.version,roundRow1.resultVersion,'version is the persisted resultVersion hash');
    assert.deepEqual(Object.keys(receipt1).sort(),['childId','roundId','roundOrdinal','state','taskId','version']);
    assert.ok(!runtime1[0].detail.includes('8/8 passed'),'notification detail never carries the result body');
    assert.ok(!JSON.stringify(receipt1).includes('8/8 passed'));

    const consumedView=await tasks.inspect(t1.id,{consumeByParentId:'parent-consume'});
    assert.equal(consumedView.parentNotification.state,'consumed');
    assert.equal(saved.size,0,'explicit parent read must suppress queued callback');
    parentStatus='idle';
    await queue.tick();
    await tasks.checkCompletions();
    await queue.tick();
    assert.equal(sent.length,0,'consumed result must not trigger delayed wakeup');
    assert.equal(guideCount,0,'consumption must not cause any guide attempt');

    // Case 3: same version dedupes; terminal error preserves result & delivers new version; stale/orphan ids blocked.
    const db1=new DatabaseSync(file);
    const round1=db1.prepare('SELECT id,notificationId FROM rounds WHERE taskId=?').get(t1.id);
    db1.close();
    assert.equal(await tasks.shouldDeliverNotification(round1.notificationId),false,'consumed version cannot deliver');
    const orphanId='cross-result-'+'a'.repeat(64);
    assert.equal(await tasks.shouldDeliverNotification(orphanId),false,'unknown cross-result key must not pass unconditionally');

    // Simulate a new result version on the same round (e.g. error with full result preserved).
    // Failures arrive as a bounded error event plus the failed terminal event;
    // turn.completed itself carries no error field in the gateway contract.
    // A busy parent keeps the new version in the inbox only (pending); the
    // idle transition below is what enqueues the one wake.
    parentStatus='running';
    events.get(t1.childId).push({type:'error',threadId:t1.childId,turnId:'turn-1',message:'AGY流式正文与最终结果不一致',createdAt:new Date(Date.now()+3.5).toISOString()},
      {type:'turn.completed',threadId:t1.childId,turnId:'turn-1',status:'failed',createdAt:new Date(Date.now()+4).toISOString()});
    const newVersionView=await tasks.inspect(t1.id);
    assert.equal(newVersionView.state,'failed');
    assert.equal(newVersionView.error,'AGY流式正文与最终结果不一致');
    assert(newVersionView.result.includes('8/8 passed'),'terminal error must preserve available result');
    assert.equal(newVersionView.parentNotification.state,'pending','new result version waits in the inbox while the parent runs');
    const runtime2=runtimeEvents.filter(e=>e.threadId==='parent-consume'&&e.type==='tool.completed');
    assert.equal(runtime2.length,2,'same-round new version publishes its own receipt event');
    assert.equal(runtime2[1].subagentReceipt.roundId,receipt1.roundId,'same round keeps the same roundId identity');
    assert.equal(runtime2[1].subagentReceipt.roundOrdinal,receipt1.roundOrdinal,'same round keeps the same rowid ordinal');
    assert.equal(runtime2[1].subagentReceipt.state,'failed');
    assert.notEqual(runtime2[1].subagentReceipt.version,receipt1.version,'new result version mints a new hash');
    assert.equal(runtime2[1].status,'error');
    assert.equal(await tasks.shouldDeliverNotification(round1.notificationId),false,'stale version id must be blocked after replacement');

    // Case 5: explicit not_started rejection recovers cleanly without losing callback.
    // Going idle enqueues the one wake (parentNotification queued).
    parentStatus='idle';
    sendMode='not_started';
    const idleView=await tasks.inspect(t1.id);
    assert.equal(idleView.parentNotification.state,'queued','idle parent enqueues the single wake');
    await queue.tick();
    assert.equal(sent.length,0);
    assert.equal(saved.size,1,'known not_started failure must remain queued for controlled retry');
    const [pendingEntry]=[...saved.values()];
    assert.equal(pendingEntry.status,'queued');
    queue.retryAfter.clear();
    sendMode='ok';
    await queue.tick();
    assert.equal(sent.length,1,'controlled retry delivers undelivered callback once');
    const deliveredView=await tasks.inspect(t1.id);
    assert.equal(deliveredView.parentNotification.state,'delivered');

    // Case 4: restart while sending marks uncertain and prevents blind resend.
    // While the parent runs t2's result is inbox-only; going idle enqueues
    // it, and a known not_started rejection parks it deterministically for
    // the simulated mid-send restart below.
    parentStatus='running';
    const t2=await tasks.create({id:randomUUID(),parentId:'parent-uncertain',projectPath:path.join(home,'p2'),model:'opencode::test',text:'task-2'});
    events.get(t2.childId).push(
      {type:'message.delta',threadId:t2.childId,turnId:'turn-2',itemId:'m2',text:'done-2',createdAt:new Date(Date.now()+5).toISOString()},
      {type:'turn.completed',threadId:t2.childId,turnId:'turn-2',status:'completed',createdAt:new Date(Date.now()+6).toISOString()},
    );
    const t2Pending=await tasks.inspect(t2.id);
    assert.equal(t2Pending.parentNotification.state,'pending','busy parent: inbox only');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-uncertain').length,0);
    parentStatus='idle';sendMode='not_started';
    await tasks.inspect(t2.id);
    queue.retryAfter.clear();await queue.tick();
    sendMode='ok';
    const [inflight]=[...saved.values()].filter(e=>e.threadId==='parent-uncertain');
    assert(inflight);
    saved.set(inflight.id,{...inflight,status:'sending'});
    await tasks.close();await queue.close();
    tasks=new CrossHarnessTasks(file,port);queue=await makeQueue();
    await new Promise(resolve=>setTimeout(resolve,20));
    tasks.start();
    await tasks.checkCompletions();
    await queue.tick();
    assert.equal(sent.filter(e=>e.threadId==='parent-uncertain').length,0,'uncertain sending state after restart must not blindly resend');
    const uncertainView=await tasks.inspect(t2.id);
    assert.equal(uncertainView.parentNotification.state,'uncertain');
    const v2=completionResultVersion('completed','done-2',undefined);
    const db2=new DatabaseSync(file);
    const round2=db2.prepare('SELECT id FROM rounds WHERE taskId=?').get(t2.id);
    db2.close();
    assert.equal(await tasks.shouldDeliverNotification(completionNotificationId(t2.id,round2.id,v2)),false);

    // Case 7: an active parent that leaves the result unconsumed past the
    // wake timeout gets exactly one enqueued wake; delivery still waits
    // for it to stop (no steer), and repeats do not duplicate the entry.
    parentStatus='running';
    const t4=await tasks.create({id:randomUUID(),parentId:'parent-timeout',projectPath:path.join(home,'p4'),model:'opencode::test',text:'task-4'});
    events.get(t4.childId).push(
      {type:'message.delta',threadId:t4.childId,turnId:`turn-${attempt}`,itemId:'m4',text:'done-4',createdAt:new Date(Date.now()+9).toISOString()},
      {type:'turn.completed',threadId:t4.childId,turnId:`turn-${attempt}`,status:'completed',createdAt:new Date(Date.now()+10).toISOString()},
    );
    const t4Pending=await tasks.inspect(t4.id);
    assert.equal(t4Pending.parentNotification.state,'pending');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-timeout').length,0);
    const db4=new DatabaseSync(file);
    db4.prepare('UPDATE rounds SET wakePendingAt=? WHERE taskId=?').run(new Date(Date.now()-6*60_000).toISOString(),t4.id);
    db4.close();
    const t4Due=await tasks.inspect(t4.id);
    assert.equal(t4Due.parentNotification.state,'queued','unconsumed past timeout enqueues the one wake');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-timeout').length,1);
    assert.equal(guideCount,0,'timeout wake is enqueued, not steered into the running parent');
    assert.equal(sent.filter(e=>e.threadId==='parent-timeout').length,0,'delivery still deferred while running');
    await tasks.inspect(t4.id);
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-timeout').length,1,'repeat inspection must not duplicate the wake');
    parentStatus='idle';queue.retryAfter.clear();await queue.tick();
    assert.equal(sent.filter(e=>e.threadId==='parent-timeout').length,1,'wake delivers once the parent stops');
    assert.equal(guideCount,0);

    // Case 6: consumed terminal round ignores resultVersion text drift after restart,
    // and unattributed turn.completed (missing turnId) settles the open turn.
    parentStatus='idle';
    const t3=await tasks.create({id:randomUUID(),parentId:'parent-drift',projectPath:path.join(home,'p3'),model:'opencode::test',text:'task-3'});
    events.get(t3.childId).push(
      {type:'message.delta',threadId:t3.childId,turnId:'turn-3',itemId:'m3',text:'final-once\n\nfinal-once',createdAt:new Date(Date.now()+7).toISOString()},
      {type:'turn.completed',threadId:t3.childId,status:'completed',createdAt:new Date(Date.now()+8).toISOString()},
    );
    const settled3=await tasks.inspect(t3.id,{consumeByParentId:'parent-drift'});
    assert.equal(settled3.state,'completed','unattributed turn.completed settles the round');
    assert.equal(settled3.parentNotification.state,'consumed');
    const sentBeforeDrift=sent.filter(e=>e.threadId==='parent-drift').length;
    // Rewrite transcript after reload to deduplicated single text -> resultVersion changes.
    events.set(t3.childId,[
      {type:'turn.started',threadId:t3.childId,turnId:'turn-3',createdAt:new Date(Date.now()+6).toISOString()},
      {type:'message.delta',threadId:t3.childId,turnId:'turn-3',itemId:'m3',text:'final-once',createdAt:new Date(Date.now()+7).toISOString()},
      {type:'turn.completed',threadId:t3.childId,turnId:'turn-3',status:'completed',createdAt:new Date(Date.now()+8).toISOString()},
    ]);
    await tasks.inspect(t3.id);
    assert.equal(sent.filter(e=>e.threadId==='parent-drift').length,sentBeforeDrift,'consumed round must not re-notify on resultVersion text drift');

    // Case 8: a new result version on the same round restarts the 5-minute
    // unconsumed clock instead of inheriting the old version's due wake.
    parentStatus='running';
    const t5=await tasks.create({id:randomUUID(),parentId:'parent-version-clock',projectPath:path.join(home,'p5'),model:'opencode::test',text:'task-5'});
    const t5Turn=`turn-${attempt}`;
    events.get(t5.childId).push(
      {type:'message.delta',threadId:t5.childId,turnId:t5Turn,itemId:'m5',text:'done-5',createdAt:new Date(Date.now()+11).toISOString()},
      {type:'turn.completed',threadId:t5.childId,turnId:t5Turn,status:'completed',createdAt:new Date(Date.now()+12).toISOString()},
    );
    const t5Pending=await tasks.inspect(t5.id);
    assert.equal(t5Pending.parentNotification.state,'pending');
    const db5=new DatabaseSync(file);
    db5.prepare('UPDATE rounds SET wakePendingAt=? WHERE taskId=?').run(new Date(Date.now()-6*60_000).toISOString(),t5.id);
    db5.close();
    events.get(t5.childId).push(
      {type:'error',threadId:t5.childId,turnId:t5Turn,message:'流式正文与最终结果不一致',createdAt:new Date(Date.now()+12.5).toISOString()},
      {type:'turn.completed',threadId:t5.childId,turnId:t5Turn,status:'failed',createdAt:new Date(Date.now()+13).toISOString()},
    );
    const t5NewVersion=await tasks.inspect(t5.id);
    assert.equal(t5NewVersion.state,'failed');
    assert.equal(t5NewVersion.parentNotification.state,'pending','new version must not inherit the old version\'s due wake');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-version-clock').length,0,'version change restarts the unconsumed clock');

    // Case 9: round A completes, round B starts and completes. Latest-result
    // replacement withdraws A's still-undelivered wake, while A's persisted
    // receipt survives: the parent can still read A's result by roundId and
    // consume it explicitly with the matching version.
    const t6=await tasks.create({id:randomUUID(),parentId:'parent-older-round',projectPath:path.join(home,'p6'),model:'opencode::test',text:'task-6'});
    const t6Turn1=`turn-${attempt}`,t6Turn2=`turn-${attempt+1}`;
    events.get(t6.childId).push(
      {type:'message.delta',threadId:t6.childId,turnId:t6Turn1,itemId:'m6a',text:'done-6a',createdAt:new Date(Date.now()+14).toISOString()},
      {type:'turn.completed',threadId:t6.childId,turnId:t6Turn1,status:'completed',createdAt:new Date(Date.now()+15).toISOString()},
    );
    const t6Round1Pending=await tasks.inspect(t6.id);
    assert.equal(t6Round1Pending.parentNotification.state,'pending');
    const t6Round1Id=t6Round1Pending.rounds.at(-1).id;
    parentStatus='idle';sendMode='not_started';
    const t6Round1Queued=await tasks.inspect(t6.id);
    assert.equal(t6Round1Queued.parentNotification.state,'queued','idle parent gets the round-1 wake');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-older-round').length,1);
    assert.equal([...saved.values()].find(e=>e.threadId==='parent-older-round').status,'queued','weak-network not_started failure keeps the wake queued for controlled retry');
    sendMode='ok';
    await tasks.followup(t6.id,{id:randomUUID(),text:'again'});
    events.get(t6.childId).push(
      {type:'message.delta',threadId:t6.childId,turnId:t6Turn2,itemId:'m6b',text:'done-6b',createdAt:new Date(Date.now()+16).toISOString()},
      {type:'turn.completed',threadId:t6.childId,turnId:t6Turn2,status:'completed',createdAt:new Date(Date.now()+17).toISOString()},
    );
    parentStatus='running';
    const t6Consumed=await tasks.inspect(t6.id,{consumeByParentId:'parent-older-round'});
    assert.equal(t6Consumed.result,'done-6b');
    assert.equal(t6Consumed.parentNotification.state,'consumed','latest-round status claims round B');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-older-round').length,0,'latest round B replaces the undelivered round A wake');
    const stillUnread=(await tasks.unreadParentNotifications('parent-older-round'));
    assert.equal(stillUnread.length,1);
    assert.equal(stillUnread[0].taskId,t6.id);
    assert.equal(stillUnread[0].roundId,t6Round1Id,'old round A remains an unread receipt after B was read');
    await assert.rejects(tasks.inspect(t6.id,{consumeByParentId:'parent-older-round',roundId:t6Round1Id,expectedVersion:'stale-version'}),/版本已变化/,'stale expectedVersion refuses the claim');
    assert.equal((await tasks.unreadParentNotifications('parent-older-round')).length,1,'version mismatch consumes nothing');
    const t6ReadA=await tasks.inspect(t6.id,{consumeByParentId:'parent-older-round',roundId:t6Round1Id,expectedVersion:stillUnread[0].version});
    assert.equal(t6ReadA.state,'completed');
    assert.equal(t6ReadA.result,'done-6a','old round still reads back its persisted result after the newer round was consumed');
    assert.equal(t6ReadA.parentNotification.state,'consumed','explicit round claim confirms only round A');
    assert.equal([...saved.values()].filter(e=>e.threadId==='parent-older-round').length,0,'claiming round A suppresses only A wake');
    assert.equal((await tasks.unreadParentNotifications('parent-older-round')).length,0);
    parentStatus='idle';
    await tasks.checkCompletions();
    await queue.tick();
    assert.equal(sent.filter(e=>e.threadId==='parent-older-round').length,0,'both rounds claimed: no duplicate or stale wake is delivered');

    // Case 10: the unread receipt query is precise and read-only. Running
    // rounds have no persisted terminal receipt (even though inspect calls
    // them parentNotification pending), completed-unconsumed rounds appear
    // per task+round+version oldest first capped, and querying never
    // consumes: only an explicit inspect claim of that exact task round
    // does, and a wrong parent claims nothing.
    parentStatus='running';
    const t7=await tasks.create({id:randomUUID(),parentId:'parent-unread-query',projectPath:path.join(home,'p7'),model:'opencode::test',text:'task-7'});
    const t7Turn=`turn-${attempt}`;
    assert.equal((await tasks.unreadParentNotifications('parent-unread-query')).length,0,'running round has no persisted terminal receipt');
    const t7Running=await tasks.inspect(t7.id);
    assert.equal(t7Running.parentNotification.state,'pending','inspect still labels the running round pending');
    assert.equal((await tasks.unreadParentNotifications('parent-unread-query')).length,0,'unread query ignores running rounds');
    events.get(t7.childId).push(
      {type:'message.delta',threadId:t7.childId,turnId:t7Turn,itemId:'m7',text:'done-7',createdAt:new Date(Date.now()+18).toISOString()},
      {type:'turn.completed',threadId:t7.childId,turnId:t7Turn,status:'completed',createdAt:new Date(Date.now()+19).toISOString()},
    );
    await tasks.inspect(t7.id);
    const unread7=(await tasks.unreadParentNotifications('parent-unread-query'));
    assert.equal(unread7.length,1);
    assert.equal(unread7[0].taskId,t7.id);
    assert.equal(unread7[0].state,'completed');
    assert.equal(unread7[0].notificationState,'pending');
    assert.ok(unread7[0].roundId&&unread7[0].version,'receipt is keyed by task+round+version');
    assert.equal((await tasks.unreadParentNotifications('parent-unread-query')).length,1,'querying never consumes');
    const t8=await tasks.create({id:randomUUID(),parentId:'parent-unread-query',projectPath:path.join(home,'p8'),model:'opencode::test',text:'task-8'});
    const t8Turn=`turn-${attempt}`;
    events.get(t8.childId).push(
      {type:'message.delta',threadId:t8.childId,turnId:t8Turn,itemId:'m8',text:'done-8',createdAt:new Date(Date.now()+20).toISOString()},
      {type:'turn.completed',threadId:t8.childId,turnId:t8Turn,status:'completed',createdAt:new Date(Date.now()+21).toISOString()},
    );
    await tasks.inspect(t8.id);
    assert.equal((await tasks.unreadParentNotifications('parent-unread-query')).length,2,'each task round is its own receipt');
    assert.equal((await tasks.unreadParentNotifications('parent-unread-query',1))[0].taskId,t7.id,'cap returns oldest receipts first');
    await tasks.inspect(t7.id,{consumeByParentId:'parent-unread-query'});
    const afterClaim=(await tasks.unreadParentNotifications('parent-unread-query'));
    assert.equal(afterClaim.length,1);
    assert.equal(afterClaim[0].taskId,t8.id,'claiming one task round never consumes another');
    await tasks.inspect(t8.id,{consumeByParentId:'someone-else'});
    assert.equal((await tasks.unreadParentNotifications('parent-unread-query')).length,1,'a non-parent inspect claims nothing');
    assert.equal((await tasks.unreadParentNotifications('someone-else')).length,0,'receipts are scoped to the parent session');

    // Latest-result replacement keeps delivered history, another task's queued
    // wake and an independent batch receipt intact.
    parentStatus='running';sendMode='ok';
    const keep=await tasks.create({id:randomUUID(),parentId:'parent-replace-history',projectPath:path.join(home,'p-history'),model:'opencode::test',text:'keep'});
    events.get(keep.childId).push(
      {type:'message.delta',threadId:keep.childId,turnId:`turn-${attempt}`,itemId:'k1',text:'keep-1',createdAt:new Date(Date.now()+22).toISOString()},
      {type:'turn.completed',threadId:keep.childId,turnId:`turn-${attempt}`,status:'completed',createdAt:new Date(Date.now()+23).toISOString()},
    );
    const keepRound1=await tasks.inspect(keep.id);
    assert.equal(keepRound1.parentNotification.state,'pending');
    const keepRound1Id=keepRound1.rounds.at(-1).id;
    parentStatus='idle';
    assert.equal((await tasks.inspect(keep.id)).parentNotification.state,'queued');
    await queue.tick();
    assert.equal(sent.filter(e=>e.threadId==='parent-replace-history').length,1,'the first wake is delivered before replacement');
    parentStatus='running';
    const other=await tasks.create({id:randomUUID(),parentId:'parent-replace-history',projectPath:path.join(home,'p-history'),model:'opencode::test',text:'other'});
    events.get(other.childId).push(
      {type:'message.delta',threadId:other.childId,turnId:`turn-${attempt}`,itemId:'o1',text:'other-1',createdAt:new Date(Date.now()+24).toISOString()},
      {type:'turn.completed',threadId:other.childId,turnId:`turn-${attempt}`,status:'completed',createdAt:new Date(Date.now()+25).toISOString()},
    );
    assert.equal((await tasks.inspect(other.id)).parentNotification.state,'pending');
    parentStatus='idle';
    assert.equal((await tasks.inspect(other.id)).parentNotification.state,'queued');
    const otherWakeKey=[...saved.entries()].find(([,entry])=>entry.threadId==='parent-replace-history')[0];
    parentStatus='running';
    await tasks.followup(keep.id,{id:randomUUID(),text:'keep 2'});
    const keepTurn2=events.get(keep.childId).findLast(event=>event.type==='turn.started').turnId;
    events.get(keep.childId).push(
      {type:'message.delta',threadId:keep.childId,turnId:keepTurn2,itemId:'k2',text:'keep-2',createdAt:new Date(Date.now()+26).toISOString()},
      {type:'turn.completed',threadId:keep.childId,turnId:keepTurn2,status:'completed',createdAt:new Date(Date.now()+27).toISOString()},
    );
    const keepRound2=await tasks.inspect(keep.id);
    assert.equal(keepRound2.parentNotification.state,'pending');
    assert(saved.has(otherWakeKey),'another task\'s undelivered wake survives a newer result');
    assert.equal((await tasks.inspect(keep.id,{roundId:keepRound1Id})).parentNotification.state,'delivered','delivered receipt history remains readable');
    assert.equal(sent.filter(e=>e.threadId==='parent-replace-history').length,1,'delivered history is not resent');
    await tasks.inspect(keep.id,{consumeByParentId:'parent-replace-history'});
    assert(saved.has(otherWakeKey),'consuming a newer result does not withdraw another task');
    parentStatus='idle';
    const isoBatch=await tasks.batchStart({id:'batch-replace-history',parentId:'parent-replace-history',projectPath:path.join(home,'p-history'),wakeOn:'all',delivery:'callback',tasks:[
      {model:'opencode::test',text:'batch A'},{model:'opencode::test',text:'batch B'},
    ]});
    for(const member of isoBatch.members){
      const child=(await tasks.inspect(member.taskId)).childId;
      const turn=events.get(child).findLast(event=>event.type==='turn.started').turnId;
      events.get(child).push(
        {type:'message.delta',threadId:child,turnId:turn,itemId:'b',text:'batch done',createdAt:new Date(Date.now()+28).toISOString()},
        {type:'turn.completed',threadId:child,turnId:turn,status:'completed',createdAt:new Date(Date.now()+29).toISOString()},
      );
      await tasks.inspect(member.taskId);
    }
    const batchWakeKey=[...saved.keys()].find(id=>id.startsWith('cross-batch-'));
    assert.ok(batchWakeKey,'an independent batch receipt is queued');
    parentStatus='running';
    const fresh=await tasks.create({id:randomUUID(),parentId:'parent-replace-history',projectPath:path.join(home,'p-history'),model:'opencode::test',text:'fresh'});
    events.get(fresh.childId).push(
      {type:'message.delta',threadId:fresh.childId,turnId:`turn-${attempt}`,itemId:'f1',text:'fresh-1',createdAt:new Date(Date.now()+30).toISOString()},
      {type:'turn.completed',threadId:fresh.childId,turnId:`turn-${attempt}`,status:'completed',createdAt:new Date(Date.now()+31).toISOString()},
    );
    assert.equal((await tasks.inspect(fresh.id)).parentNotification.state,'pending');
    assert(saved.has(batchWakeKey),'independent batch receipt is not withdrawn by another task');
    assert(saved.has(otherWakeKey),'the other task wake remains queued');

    console.log('cross-harness versioned dedupe, consumption receipt & uncertain recovery: ok');
  }finally{
    await tasks.close();
    await queue.close();
    rmSync(home,{recursive:true,force:true});
  }
}

// Activity observation: live child events attribute to the current round only,
// stale rounds and replayed events never count, and silence never ends a task.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-activity-')),file=path.join(home,'tasks.sqlite');
  const receipts=new Map(),histories=new Map(),pending=new Map();
  let sends=0,runningIds=new Set();
  const port={
    submit:async command=>{
      sends++;const child=command.threadId||`activity-child-${sends}`;
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      histories.set(child,[{type:'turn.started',threadId:child,turnId:`activity-turn-${sends}`,requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()}]);
      runningIds.add(child);
    },
    receipt:async id=>receipts.get(id),
    requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>histories.get(id)||[],
    running:id=>runningIds.has(id),
    connected:()=>true,
    pendingApprovals:child=>pending.get(child)||0,
    allowsUnattributedStart:()=>true,
    interrupt:async()=>{},
    relate:()=>{},
  };
  const tasks=new CrossHarnessTasks(file,port);
  try{
    const first=await tasks.create({id:randomUUID(),parentId:'activity-parent',projectPath:path.join(home,'p1'),model:'zcode::test',text:'activity'});
    const child=first.childId,start=histories.get(child)[0],requestId=start.requestId,turnId=start.turnId;
    assert.equal((await tasks.inspect(first.id)).lastActivityAt,start.createdAt,'inspect backfills from the current turn it already read');
    assert.equal((await tasks.inspect(first.id)).activityStale,undefined,'a fresh turn start is not stale');

    // Live events are O(1) memory observation; only attributed turn events move it.
    const liveAt=new Date(Date.now()+30_000).toISOString();
    tasks.observe({type:'message.delta',threadId:child,turnId,text:'working',requestId,createdAt:liveAt});
    const afterLive=await tasks.inspect(first.id);
    assert.equal(afterLive.lastActivityAt,liveAt);

    // Replayed events and a different turn are not new model work.
    const ignoredAt=new Date(Date.now()+90_000).toISOString();
    tasks.observe({type:'message.delta',threadId:child,turnId,text:'replay',requestId,replayed:true,createdAt:ignoredAt});
    tasks.observe({type:'message.delta',threadId:child,turnId:'old-turn',text:'old',requestId,createdAt:ignoredAt});
    tasks.observe({type:'user.message',threadId:child,turnId,text:'user typed',requestId,createdAt:ignoredAt});
    tasks.observe({type:'usage.updated',threadId:child,createdAt:ignoredAt});
    tasks.observe({type:'thread.history.changed',threadId:child,createdAt:ignoredAt});
    assert.equal((await tasks.inspect(first.id)).lastActivityAt,liveAt,'replayed/other-turn/user/status events must not count as activity');

    // Pending approval is not "quiet work".
    pending.set(child,1);
    const waiting=await tasks.inspect(first.id);
    assert.equal(waiting.state,'waiting_approval');
    assert.equal(waiting.lastActivityAt,undefined,'waiting_approval reports no activity claim');
    pending.set(child,0);
    assert.equal((await tasks.inspect(first.id)).lastActivityAt,liveAt,'resuming approval restores the last activity');

    const foldedAt=new Date(Date.parse(liveAt)+1000).toISOString();
    histories.get(child).push({type:'reasoning.summary',threadId:child,turnId,text:'folded',createdAt:start.createdAt,updatedAt:foldedAt});
    assert.equal((await tasks.inspect(first.id)).lastActivityAt,foldedAt,'a folded stream reports its last fragment time');

    // 90 seconds without an attributable event is flagged, but state stays running.
    const quiet=await tasks.create({id:randomUUID(),parentId:'activity-parent',projectPath:path.join(home,'p2'),model:'zcode::test',text:'quiet'});
    const quietChild=quiet.childId,quietStart=histories.get(quietChild)[0],quietRequest=quietStart.requestId,quietTurn=quietStart.turnId;
    const realNow=Date.now,shifted=Date.now()+120_000;
    Date.now=()=>shifted;
    try{
      const stale=await tasks.inspect(quiet.id);
      assert.equal(stale.state,'running','silence must not terminate the task');
      assert.equal(stale.activityStale,true);assert.equal(stale.lastActivityAt,quietStart.createdAt);
    }finally{Date.now=realNow;}
    const freshAt=new Date(Date.now()+5_000).toISOString();
    tasks.observe({type:'tool.output',threadId:quietChild,turnId:quietTurn,text:'progress',requestId:quietRequest,createdAt:freshAt});
    const recovered=await tasks.inspect(quiet.id);
    assert.equal(recovered.activityStale,undefined,'new activity clears the quiet hint');
    assert.equal(recovered.lastActivityAt,freshAt);assert.equal(recovered.state,'running');

    // Real completion still releases the claim and drops the observation.
    histories.get(quietChild).push({type:'turn.completed',threadId:quietChild,turnId:quietTurn,status:'completed',createdAt:new Date().toISOString()});
    runningIds.delete(quietChild);
    const completed=await tasks.inspect(quiet.id);
    assert.equal(completed.state,'completed','real completion still travels the existing path');
    assert.equal(completed.lastActivityAt,undefined,'terminal rounds keep no activity claim');

    // A follow-up round resets the observation to its own turn, never the old one.
    const next=await tasks.followup(quiet.id,{id:randomUUID(),text:'next'});
    assert.equal(next.state,'running');
    const nextEvents=histories.get(quietChild),nextStart=nextEvents.at(-1),nextTurn=nextStart.turnId;
    assert.equal(next.lastActivityAt,nextStart.createdAt,'the new round starts from its own turn');
    tasks.observe({type:'message.delta',threadId:quietChild,turnId:quietTurn,text:'old round tail',requestId:quietRequest,createdAt:new Date(Date.now()+120_000).toISOString()});
    assert.equal((await tasks.inspect(quiet.id)).lastActivityAt,next.lastActivityAt,'the previous turn cannot feed the new round');
    // Events dated absurdly far ahead are clamped to "arrived now", so step
    // forward by a plausible amount instead of skipping the clock by minutes.
    const newAt=new Date(Date.now()+30_000).toISOString();
    tasks.observe({type:'message.delta',threadId:quietChild,turnId:nextTurn,text:'new work',createdAt:newAt});
    assert.equal((await tasks.inspect(quiet.id)).lastActivityAt,newAt,'the new turn carries the round');

    // An unrelated thread event is never attributed.
    tasks.observe({type:'message.delta',threadId:'some-other-thread',turnId:nextTurn,text:'x',createdAt:new Date(Date.now()+999_000).toISOString()});
    assert.equal((await tasks.inspect(quiet.id)).lastActivityAt,newAt);
    console.log('cross-harness activity attribution, quiet hint and round reset: ok');
  }finally{
    await tasks.close();
    rmSync(home,{recursive:true,force:true});
  }
}

// The MCP projection and the panel are the only consumers. Both must carry the
// observation without turning silence into a terminal or "stuck" verdict.
{
  const {createCrossHarnessMcpServer}=await import('./cross-harness-mcp.mjs');
  const {subagentPanelHtml}=await import('./cross-harness-panel.mjs');
  const vm=await import('node:vm');
  const taskId=randomUUID();
  const base={id:taskId,parentId:'parent-activity',projectPath:'C:/work',model:'zcode::demo',state:'running',result:'',createdAt:new Date().toISOString(),rounds:[]};
  let task={...base};
  const server=createCrossHarnessMcpServer({api:async(method,pathname)=>{
    if(pathname.startsWith('/api/cross-harness/tasks/'))return {task};
    if(pathname==='/api/approvals')return {approvals:[]};
    throw Error(`Unexpected request ${method} ${pathname}`);
  },env:{},consoleBase:'https://127.0.0.1:4000'});
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js'),{InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const client=new Client({name:'activity-projection',version:'1'}),[ct,st]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st),client.connect(ct)]);
  try{
    const status=async()=>{const result=await client.callTool({name:'cross_harness_status',arguments:{taskId},_meta:{threadId:'parent-activity'}});return JSON.parse(result.content[0].text);};
    const noEvidence=await status();
    assert.equal(noEvidence.lastActivityAt,undefined,'no evidence means no activity field');
    assert.equal(noEvidence.activityStale,undefined);
    task={...base,lastActivityAt:'2026-12-04T01:00:00.000Z'};
    assert.equal((await status()).lastActivityAt,'2026-12-04T01:00:00.000Z','real evidence passes through the MCP projection');
    task={...base,lastActivityAt:'2026-12-04T01:00:00.000Z',activityStale:true};
    const quiet=await status();
    assert.equal(quiet.activityStale,true);assert.equal(quiet.state,'running','the quiet flag never replaces the real state');
  }finally{await Promise.all([client.close(),server.close()]);}
  const script=subagentPanelHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.match(script,/function activityText\(/);
  assert.match(script,/最近活动 /);assert.match(script,/暂无新事件/);
  assert(!/卡死|无响应|已停止|没有响应/.test(script),'the panel must not equate silence with a stuck or stopped task');
  assert.match(script,/\$\('activity'\)/,'the status line carries the activity annex');
  new vm.Script(script);
  console.log('cross-harness activity projection and panel wording: ok');
}

// Isolated sibling peer fixture: A sends to B, B replies to A. Ordinary peer
// mail lands in the mailbox (inboxed, readable in place, no round); grant-
// authorized and host follow-ups still dispatch rounds. Covers duplicate
// suppression, boundary refusals and dispatch failure on the host path.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-peer-')),file=path.join(home,'peer.sqlite');
  const project=path.join(home,'shared-project'),other=path.join(home,'other-project');
  for(const directory of [project,other,path.join(project,'nested')])mkdirSync(directory,{recursive:true});
  const receipts=new Map(),histories=new Map(),submitted=[],runningIds=new Set();let sends=0;
  const port={
    submit:async command=>{
      submitted.push(command);sends++;
      const child=command.threadId||`peer-child-${sends}`;
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      const events=histories.get(child)||[];histories.set(child,events);
      events.push({type:'turn.started',threadId:child,turnId:`peer-turn-${sends}`,requestId:command.requestId,createdAt:new Date().toISOString()});
      runningIds.add(child);
    },
    receipt:async id=>receipts.get(id),
    requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>histories.get(id)||[],
    running:id=>runningIds.has(id),
    allowsUnattributedStart:()=>true,
    interrupt:async()=>{},
    relate:()=>{},
  };
  const tasks=new CrossHarnessTasks(file,port);
  const finishTurn=async(task,service=tasks)=>{
    const child=task.childId,events=histories.get(child)||[];
    const start=events.filter(event=>event.type==='turn.started').at(-1);
    if(start&&!events.some(event=>event.type==='turn.completed'&&event.turnId===start.turnId)){
      events.push({type:'message.delta',threadId:child,turnId:start.turnId,itemId:'answer',text:'done',textComplete:true,createdAt:new Date().toISOString()});
      events.push({type:'turn.completed',threadId:child,turnId:start.turnId,status:'completed',createdAt:new Date().toISOString()});
    }
    runningIds.delete(child);
    return service.inspect(task.id);
  };
  const peerRow=id=>{const db=new DatabaseSync(file);const row=db.prepare('SELECT * FROM peer_messages WHERE id=?').get(id);db.close();return row;};
  try{
    const a=await tasks.create({id:randomUUID(),parentId:'peer-parent',projectPath:project,model:'zcode::test',text:'A works',name:'A'});
    let b=await tasks.create({id:randomUUID(),parentId:'peer-parent',projectPath:project,model:'zcode::test',text:'B works',name:'B'});
    const sibling=await tasks.create({id:randomUUID(),parentId:'peer-parent',projectPath:project,model:'zcode::test',text:'E works',name:'E'});
    const c=await tasks.create({id:randomUUID(),parentId:'peer-parent',projectPath:other,model:'claude::test',text:'C elsewhere',name:'C'});
    const foreign=await tasks.create({id:randomUUID(),parentId:'another-parent',projectPath:project,model:'claude::test',text:'foreign',name:'D'});

    // A is still running its own turn and holds the shared directory claim.
    // An ordinary peer send lands directly in B's mailbox (inboxed): nothing
    // is submitted to B, and the sender claim is never contended.
    assert.equal((await tasks.inspect(a.id)).state,'running');
    const baseline=sends;
    const queued=await tasks.peerSend(a.childId,{targetTaskId:b.id,text:'请确认接口字段',clientRequestId:'req-1'});
    assert.equal(queued.message.state,'inboxed');assert.equal(queued.message.deliveryMode,'mailbox');assert.equal(queued.duplicate,false);
    assert.equal(sends,baseline,'a live sender must not dispatch the target inside its own turn');
    await tasks.peerTick();assert.equal(sends,baseline,'mailbox delivery never submits a turn');

    // Same identity replay returns the stored message instead of a second one.
    const replay=await tasks.peerSend(a.childId,{targetTaskId:b.id,text:'请确认接口字段',clientRequestId:'req-1'});
    assert.equal(replay.duplicate,true);assert.equal(replay.message.messageId,queued.message.messageId);
    await assert.rejects(tasks.peerSend(a.childId,{targetTaskId:b.id,text:'不同内容',clientRequestId:'req-1'}),/请求 ID 已用于其他 peer 消息/);
    await assert.rejects(tasks.peerSend(a.childId,{targetTaskId:sibling.id,text:'请确认接口字段',clientRequestId:'req-1'}),/请求 ID 已用于其他 peer 消息/);

    // Identity and boundary refusals.
    await assert.rejects(tasks.peerSend('not-a-child',{targetTaskId:b.id,text:'x'}),/不是由网关管理的子任务/);
    await assert.rejects(tasks.peerSend(a.childId,{targetTaskId:a.id,text:'x'}),/不能向自己/);
    // A different parent in the same project is a free message scope now:
    // the send lands in the foreign task's mailbox instead of being refused.
    const foreignMsg=await tasks.peerSend(a.childId,{targetTaskId:foreign.id,text:'跨父同项目'});
    assert.equal(foreignMsg.message.state,'inboxed','same-project tasks of another parent are addressable');
    await assert.rejects(tasks.peerSend(a.childId,{targetTaskId:c.id,text:'x'}),/同一项目/);
    // Canonical comparison, not string equality: a trailing separator still
    // names the same project, while a nested directory is a different
    // workspace. Capacity is per parent, so this pair uses its own parent.
    const canonA=await tasks.create({id:randomUUID(),parentId:'canonical-parent',projectPath:project,model:'zcode::test',text:'canon A',name:'CA'});
    const canonB=await tasks.create({id:randomUUID(),parentId:'canonical-parent',projectPath:`${project}${path.sep}`,model:'claude::test',text:'canon B',name:'CB'});
    const nested=await tasks.create({id:randomUUID(),parentId:'canonical-parent',projectPath:path.join(project,'nested'),model:'claude::test',text:'nested project',name:'CN'});
    assert.deepEqual((await tasks.peerTargets(canonA.childId)).map(row=>row.taskId).sort(),[a.id,b.id,sibling.id,foreign.id,canonB.id].sort(),'canonical path variants and same-project tasks of other parents stay discoverable');
    await assert.rejects(tasks.peerSend(canonA.childId,{targetTaskId:nested.id,text:'x'}),/同一项目/,'a nested directory is a different workspace for peer targeting');
    assert.deepEqual((await tasks.peerTargets(a.childId)).map(row=>row.taskId).sort(),[b.id,sibling.id,foreign.id,canonA.id,canonB.id].sort(),'peer discovery lists same-project tasks across parents, never other projects');
    await finishTurn(canonA);await finishTurn(canonB);await finishTurn(nested);

    // Both turns settle. The mailbox row stays readable in place; no
    // follow-up round is ever submitted for ordinary peer mail.
    await finishTurn(a);
    await finishTurn(b);
    const beforeDelivery=sends;
    await tasks.peerTick();
    assert.equal(sends,beforeDelivery,'mailbox delivery starts no turn once both sides settle');
    assert.equal((await tasks.peerHistory(a.childId)).find(row=>row.messageId===queued.message.messageId).state,'inboxed');
    const delivered=peerRow(queued.message.messageId);
    assert.equal(delivered.requestId,null,'a mailbox row records no dispatched request');
    assert.match(delivered.roundId,/^peer-/,'the stable client handle names the round id');

    // B's incoming view exposes the real sender and the reply handle. Its
    // own turn settled earlier; the mailbox did not restart it.
    b=await tasks.inspect(b.id);
    assert.equal(b.state,'completed');
    assert.equal(b.peer.incoming.state,'inboxed');
    await finishTurn(b);
    const reply=await tasks.peerSend(b.childId,{targetTaskId:a.id,text:'字段确认如下',replyTo:b.peer.incoming.messageId,clientRequestId:'reply-1'});
    assert.equal(reply.message.state,'inboxed');assert.equal(reply.message.depth,1);
    await assert.rejects(tasks.peerSend(a.childId,{targetTaskId:b.id,text:'伪引用',replyTo:queued.message.messageId}),/回复引用必须是对方发给本任务的消息/,'a sender cannot reply to its own message');
    await assert.rejects(tasks.peerSend(b.childId,{targetTaskId:a.id,text:'未送达引用',replyTo:reply.message.messageId}),/回复引用必须是对方发给本任务的消息/);
    await tasks.peerTick();
    assert.equal((await tasks.peerHistory(b.childId)).find(row=>row.messageId===reply.message.messageId).state,'inboxed','the reply is readable in A mailbox in place');

    // Mailbox rows carry no round outcome: no turn ran for them.
    await finishTurn(await tasks.inspect(a.id));
    assert.equal((await tasks.inspect(a.id)).state,'completed');
    const landed=peerRow(reply.message.messageId);
    assert.equal(landed.state,'inboxed');assert.equal(landed.resultState,null,'a mailbox record has no target-round terminal state');

    // Sender and target permissions are intersected in the stored envelope:
    // a read-only sender cannot widen itself through the target, and a
    // wider sender cannot widen a read-only target. Ordinary peer mail
    // creates no round, so the narrower policy is proven on the peer row.
    const readOnlySender=await tasks.create({id:randomUUID(),parentId:'perm-parent',projectPath:project,model:'zcode::test',text:'RO sender',name:'RO',accessMode:'read'});
    const writableTarget=await tasks.create({id:randomUUID(),parentId:'perm-parent',projectPath:project,model:'claude::test',text:'RW target',name:'RW'});
    const writableSender=await tasks.create({id:randomUUID(),parentId:'perm-parent-2',projectPath:project,model:'claude::test',text:'RW sender',name:'RW2'});
    const readOnlyTarget=await tasks.create({id:randomUUID(),parentId:'perm-parent-2',projectPath:project,model:'zcode::test',text:'RO target',name:'RO2',accessMode:'read'});
    assert.equal(readOnlySender.accessMode,'read');assert.equal(readOnlyTarget.accessMode,'read');
    await finishTurn(readOnlySender);await finishTurn(writableTarget);
    await finishTurn(writableSender);await finishTurn(readOnlyTarget);
    const roundExists=roundId=>{const db=new DatabaseSync(file);const row=db.prepare('SELECT 1 FROM rounds WHERE id=?').get(roundId);db.close();return Boolean(row);};
    const narrow=await tasks.peerSend(readOnlySender.childId,{targetTaskId:writableTarget.id,text:'只读请求'});
    await tasks.peerTick();
    const narrowRow=peerRow(narrow.message.messageId);
    assert.equal(narrowRow.state,'inboxed');
    assert.equal(JSON.parse(narrowRow.deliveryPolicy).readOnly,true,'a read-only sender keeps the envelope read-only');
    assert.equal(roundExists(narrowRow.roundId),false,'ordinary peer mail creates no round');
    const widen=await tasks.peerSend(writableSender.childId,{targetTaskId:readOnlyTarget.id,text:'可写请求'});
    await tasks.peerTick();
    const widenRow=peerRow(widen.message.messageId);
    assert.equal(widenRow.state,'inboxed');
    assert.equal(JSON.parse(widenRow.deliveryPolicy).readOnly,true,'a writable sender cannot widen a read-only target');
    assert.equal(roundExists(widenRow.roundId),false,'ordinary peer mail creates no round');

    // Cross-project delivery uses the same mailbox but only the local grant's
    // exact pair and each recipient's original directory policy.
    const grantA=await tasks.create({id:randomUUID(),parentId:'grant-parent-a',projectPath:project,model:'zcode::test',text:'A',writablePaths:['.'],approval:'auto'});
    const grantB=await tasks.create({id:randomUUID(),parentId:'grant-parent-b',projectPath:other,model:'zcode::test',text:'B',writablePaths:['.'],approval:'auto'});
    await assert.rejects(()=>tasks.addPeerGrant({firstTaskId:a.id,secondTaskId:grantB.id,maxMessages:2}),/可强制执行/);
    await assert.rejects(()=>tasks.addPeerGrant({firstTaskId:grantA.id,secondTaskId:nested.id,maxMessages:2}),/互不重叠/);
    assert.equal((await tasks.peerTargets(grantA.childId)).some(row=>row.taskId===grantB.id),false,'cross-project target stays invisible before its grant');
    const grant=await tasks.addPeerGrant({firstTaskId:grantA.id,secondTaskId:grantB.id,maxMessages:2});
    assert.equal((await tasks.peerTargets(grantA.childId)).find(row=>row.taskId===grantB.id)?.crossProject,true);
    assert.equal((await tasks.peerTargets(grantB.childId)).find(row=>row.taskId===grantA.id)?.crossProject,true);
    const cross=await tasks.peerSend(grantA.childId,{targetTaskId:grantB.id,text:'核对接口契约',clientRequestId:'cross-1'});
    assert.equal(cross.message.grantId,grant.id);
    const beforeMail=sends;
    await finishTurn(grantA);await finishTurn(grantB);
    await tasks.peerTick();
    assert.equal(sends,beforeMail,'a cross-project grant alone cannot start a turn');
    const submittedCross=peerRow(cross.message.messageId);
    assert.equal(submittedCross.targetChildId,grantB.childId);
    assert.deepEqual(JSON.parse(submittedCross.deliveryPolicy).writablePaths,JSON.parse(tasks.linked(grantB.childId).taskPolicy).writablePaths);
    const back=await tasks.peerSend(grantB.childId,{targetTaskId:grantA.id,text:'已核对',replyTo:cross.message.messageId,clientRequestId:'cross-2'});
    assert.equal((await tasks.peerSend(grantB.childId,{targetTaskId:grantA.id,text:'已核对',replyTo:cross.message.messageId,clientRequestId:'cross-2'})).duplicate,true);
    await assert.rejects(tasks.peerSend(grantA.childId,{targetTaskId:grantB.id,text:'第三条'}),/这对跨项目子任务已达到本次通信上限/);
    await tasks.revokePeerGrant(grant.id);
    assert.equal((await tasks.peerHistory(grantB.childId)).find(message=>message.messageId===back.message.messageId).state,'failed');
    assert.equal((await tasks.peerTargets(grantA.childId)).some(row=>row.taskId===grantB.id),false,'revoked cross-project target disappears from discovery');
    assert.equal((await tasks.readPeerGrantMessages(grant.id,10)).length,2,'revocation keeps the existing exchange for local review');
    const replacement=await tasks.addPeerGrant({firstTaskId:grantA.id,secondTaskId:grantB.id,maxMessages:2});
    const racing=await tasks.peerSend(grantA.childId,{targetTaskId:grantB.id,text:'派发前撤销'});
    const beforeRevocation=sends;
    const held=await tasks.claimPeerMail(grantB.childId);
    assert.ok(held.text.includes(racing.message.messageId));
    await tasks.revokePeerGrant(replacement.id);
    assert.equal(await tasks.confirmPeerMail(grantB.childId,held.claim),false);
    assert.equal(sends,beforeRevocation,'revocation during delivery prevents native submission');
    assert.equal(peerRow(racing.message.messageId).state,'failed');

    // Ordinary peer mail never dispatches, so a refusing harness cannot
    // fail it; the authorized host path still dispatches a follow-up, and
    // its failure stays visible instead of looking queued.
    let failDispatch=false;
    const failing=new CrossHarnessTasks(path.join(home,'peer-failure.sqlite'),{...port,submit:async command=>{
      if(failDispatch)throw Error('target harness refused dispatch');
      return port.submit(command);
    }});
    try{
      const x=await failing.create({id:randomUUID(),parentId:'peer-parent-2',projectPath:other,model:'zcode::test',text:'X',name:'X'});
      const y=await failing.create({id:randomUUID(),parentId:'peer-parent-2',projectPath:other,model:'zcode::test',text:'Y',name:'Y'});
      // Settle both sessions in the shared history; only the target dispatch
      // itself may fail from here on.
      await finishTurn(x,failing);await finishTurn(y,failing);
      failDispatch=true;
      const sent=await failing.peerSend(x.childId,{targetTaskId:y.id,text:'普通邮箱边'});
      assert.equal(sent.message.state,'inboxed');
      assert.equal(sent.message.deliveryMode,'mailbox');
      await failing.peerTick();
      assert.equal((await failing.peerHistory(x.childId)).find(row=>row.messageId===sent.message.messageId).state,'inboxed','mailbox delivery never invokes dispatch');
      const hostSent=await failing.peerSendFromHost({targetTaskId:y.id,text:'失败边'});
      assert.equal(hostSent.message.state,'queued');
      await failing.peerTick();
      const failedView=(await failing.peerHistory(y.childId)).find(row=>row.messageId===hostSent.message.messageId);
      assert.equal(failedView.state,'failed');
      assert.match(failedView.error,/refused dispatch/);
      assert.equal(failedView.resultState,'failed','the real round outcome is recorded alongside the message failure');
    }finally{await failing.close();}
    console.log('cross-harness sibling peer queue, reply and boundary rules: ok');
  }finally{await tasks.close();rmSync(home,{recursive:true,force:true});}
}

// Open same-project communication across parents and main sessions, plus
// parent-visible runtime events: different parents in one project message
// freely (message scope only -- steer stays grant/workflow-gated), a main
// live session is discoverable/addressable in both directions, cross-
// project pairs still refuse without a grant, a live sender still needs
// its bound-session proof, and a completion landing while the parent runs
// publishes exactly one runtime event without waking or steering it.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-open-peer-')),file=path.join(home,'open-peer.sqlite');
  const project=path.join(home,'shared'),other=path.join(home,'elsewhere');
  for(const directory of [project,other])mkdirSync(directory,{recursive:true});
  const receipts=new Map(),histories=new Map(),submitted=[],runningIds=new Set(),published=[],wakes=[];
  let sends=0,mainRunning=true;
  const mainSession={sessionId:'main-session-1',agent:'codex',model:'gpt-6.3-astra',name:'主会话',projectPath:project,running:true,canSteer:false,hidden:false};
  const otherSession={sessionId:'other-session-1',agent:'codex',model:'gpt-6.3-astra',name:'另一项目会话',projectPath:other,running:true,canSteer:false,hidden:false};
  const port={
    submit:async command=>{
      submitted.push(command);sends++;
      const child=command.threadId||`open-child-${sends}`;
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      const events=histories.get(child)||[];histories.set(child,events);
      events.push({type:'turn.started',threadId:child,turnId:`open-turn-${sends}`,requestId:command.requestId,createdAt:new Date().toISOString()});
      runningIds.add(child);
    },
    receipt:async id=>receipts.get(id),
    requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>histories.get(id)||[],
    running:id=>runningIds.has(id),
    allowsUnattributedStart:()=>true,
    interrupt:async()=>{},
    relate:()=>{},
    liveSessions:()=>[mainSession,otherSession],
    parentActive:id=>id==='main-session-1'?mainRunning:false,
    publishEvent:event=>published.push(event),
    notifyParent:async completion=>{wakes.push(completion);},
    suppressNotification:()=>{},
  };
  const tasks=new CrossHarnessTasks(file,port);
  const finishTurn=async task=>{
    const child=task.childId,events=histories.get(child)||[];
    const start=events.filter(event=>event.type==='turn.started').at(-1);
    if(start&&!events.some(event=>event.type==='turn.completed'&&event.turnId===start.turnId)){
      events.push({type:'message.delta',threadId:child,turnId:start.turnId,itemId:'answer',text:'done',textComplete:true,createdAt:new Date().toISOString()});
      events.push({type:'turn.completed',threadId:child,turnId:start.turnId,status:'completed',createdAt:new Date().toISOString()});
    }
    runningIds.delete(child);
    return tasks.inspect(task.id);
  };
  try{
    const x=await tasks.create({id:randomUUID(),parentId:'parent-x',projectPath:project,model:'zcode::test',text:'X'});
    const y=await tasks.create({id:randomUUID(),parentId:'parent-y',projectPath:project,model:'zcode::test',text:'Y'});
    const z=await tasks.create({id:randomUUID(),parentId:'parent-z',projectPath:other,model:'zcode::test',text:'Z'});
    // Discovery: other-parent same-project task + main session visible both ways.
    const xTargets=await tasks.peerTargets(x.childId);
    assert(xTargets.some(row=>row.taskId===y.id),'other-parent same-project task is discoverable');
    assert(xTargets.some(row=>row.taskId==='main-session-1'),'main session is discoverable');
    assert.equal(xTargets.some(row=>row.taskId===z.id),false);
    assert.equal(xTargets.some(row=>row.taskId==='other-session-1'),false);
    const mainTargets=await tasks.peerTargets('main-session-1');
    assert(mainTargets.some(row=>row.taskId===x.id)&&mainTargets.some(row=>row.taskId===y.id),'main session discovers child tasks in its project');
    assert.equal(tasks.peerLiveTargets(x.childId).find(row=>row.participantId===y.id)?.scope,'same-project');
    assert.equal(tasks.peerLiveTargets(x.childId).find(row=>row.participantId==='main-session-1')?.scope,'same-project');
    // Proof gate: live senders are never exempt by registry presence alone.
    assert.equal(await tasks.peerProofRequired('main-session-1'),true);
    await assert.rejects(()=>tasks.assertPeerProof('main-session-1'),/缺少有效的会话证明/);
    await assert.rejects(()=>tasks.assertPeerProof('main-session-1','wrong-proof'),/缺少有效的会话证明/);
    const boundProof=await tasks.issuePeerProof('main-session-1');
    await tasks.assertPeerProof('main-session-1',boundProof);
    assert.equal(await tasks.verifyPeerProof('main-session-1',boundProof),true);
    assert.equal(await tasks.peerProofRequired(x.childId),false,'task senders keep the historical no-proof path');
    // Cross-parent same-project task->task message lands in the mailbox;
    // no follow-up round is submitted for ordinary peer mail.
    await finishTurn(x);await finishTurn(y);
    const sendsBeforeCross=sends;
    const crossParent=await tasks.peerSend(x.childId,{targetTaskId:y.id,text:'跨父协作',clientRequestId:'xp-1'});
    assert.equal(crossParent.message.state,'inboxed');
    assert.equal(crossParent.message.deliveryMode,'mailbox');
    await tasks.peerTick();
    assert.equal((await tasks.peerHistory(x.childId)).find(row=>row.messageId===crossParent.message.messageId).state,'inboxed');
    assert.equal(sends,sendsBeforeCross,'mailbox delivery submitted no round');
    // Main session -> task and task -> main are both mailbox + runtime event.
    const fromMain=await tasks.peerSend('main-session-1',{targetTaskId:x.id,text:'主会话协调'});
    assert.equal(fromMain.message.state,'inboxed');
    assert.equal(fromMain.message.deliveryMode,'mailbox');
    await tasks.peerTick();
    assert.equal((await tasks.peerHistory('main-session-1')).find(row=>row.messageId===fromMain.message.messageId).state,'inboxed');
    assert.equal(published.filter(event=>event.threadId===x.childId&&event.itemId===`peer-message:${fromMain.message.messageId}`).length,1,'mailbox arrival on a task publishes one runtime event');
    const publishedBefore=published.length;
    const toMain=await tasks.peerSend(x.childId,{targetTaskId:'main-session-1',text:'请主会话知悉'});
    assert.equal(toMain.message.deliveryMode,'mailbox');
    assert.equal(toMain.message.state,'inboxed','mailbox delivery starts no turn in the main session');
    const mailboxEvents=published.slice(publishedBefore).filter(event=>event.threadId==='main-session-1'&&event.itemId===`peer-message:${toMain.message.messageId}`);
    assert.equal(mailboxEvents.length,1,'mailbox arrival publishes one parent-visible runtime event');
    assert.equal(mailboxEvents[0].type,'tool.completed');
    // Cross-project pairs still refuse without an explicit grant.
    await assert.rejects(tasks.peerSend(x.childId,{targetTaskId:z.id,text:'越界'}),/跨项目需要本机授权/);
    await assert.rejects(tasks.peerSend('main-session-1',{targetTaskId:'other-session-1',text:'越界'}),/跨项目需要本机授权/);
    await assert.rejects(tasks.peerSend(x.childId,{targetTaskId:'other-session-1',text:'越界'}),/跨项目需要本机授权/);
    // Completion while the main parent runs: one runtime event, no wake;
    // wait/status consumption (ACK) cancels the wake entirely.
    const w=await tasks.create({id:randomUUID(),parentId:'main-session-1',projectPath:project,model:'zcode::test',text:'W'});
    const wakesFor=id=>wakes.filter(completion=>completion.taskId===id).length;
    mainRunning=true;
    await finishTurn(w);
    assert.equal(wakesFor(w.id),0);
    const subEvents=()=>published.filter(event=>event.threadId==='main-session-1'&&String(event.itemId||'').startsWith('subagent-notification:'));
    assert.equal(subEvents().length,1,'completion inbox arrival publishes exactly one runtime event');
    await tasks.inspect(w.id);
    assert.equal(subEvents().length,1,'repeat inspection does not re-publish');
    const consumed=await tasks.inspect(w.id,{consumeByParentId:'main-session-1'});
    assert.equal(consumed.parentNotification.state,'consumed');
    mainRunning=false;
    await tasks.inspect(w.id);await tasks.checkCompletions();
    assert.equal(wakesFor(w.id),0,'consumed completion must not wake the parent later');
    // Unconsumed while the parent stops: the one short wake fires exactly once.
    const v=await tasks.create({id:randomUUID(),parentId:'main-session-1',projectPath:project,model:'zcode::test',text:'V'});
    mainRunning=true;
    await finishTurn(v);
    assert.equal(wakesFor(v.id),0);
    assert.equal(subEvents().length,2);
    mainRunning=false;
    const vIdle=await tasks.inspect(v.id);
    assert.equal(vIdle.parentNotification.state,'queued');
    assert.equal(wakesFor(v.id),1);assert.equal(wakes.at(-1).taskId,v.id);
    await tasks.inspect(v.id);
    assert.equal(wakesFor(v.id),1,'idle wake is enqueued once per task+round');
    console.log('cross-harness open same-project, main-session and runtime-event rules: ok');
  }finally{await tasks.close();rmSync(home,{recursive:true,force:true});}
}

// Virtual Gemini peer through the real MCP-facing chain: peerTargets(childId)
// -> peerSend(childId,'gemini-peer') -> geminiPeerClaim -> remote replies ->
// peerHistory(childId). Sender identity, parent and canonical project all come
// from the trusted child link. One fake OAuth scoped parent, one real SQLite.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-gemini-peer-')),file=path.join(home,'gemini-peer.sqlite');
  const project=path.join(home,'gemini-project'),otherProject=path.join(home,'other-project'),outsideProject=path.join(home,'outside-project');
  for(const directory of [project,otherProject,outsideProject])mkdirSync(directory,{recursive:true});
  const scopedParent='gemini-remote:'+'a'.repeat(64),otherScopeParent='gemini-remote:'+'b'.repeat(64),unboundParent='gemini-remote:'+'c'.repeat(64);
  const receipts=new Map(),histories=new Map(),runningIds=new Set(),submitted=[];let sends=0;
  const port={
    submit:async command=>{
      submitted.push(command);sends++;
      const child=command.threadId||`gemini-child-${sends}`;
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      const events=histories.get(child)||[];histories.set(child,events);
      events.push({type:'turn.started',threadId:child,turnId:`gemini-turn-${sends}`,requestId:command.requestId,createdAt:new Date().toISOString()});
      runningIds.add(child);
    },
    receipt:async id=>receipts.get(id),
    requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>histories.get(id)||[],
    running:id=>runningIds.has(id),
    allowsUnattributedStart:()=>true,
    interrupt:async()=>{},
    relate:()=>{},
    // The remote parent's workspace grant: scoped approval, that project only.
    policy:async(parentId,root)=>parentId===scopedParent?{...geminiWorkspacePolicy(root)}:defaultDelegationPolicy(),
  };
  const tasks=new CrossHarnessTasks(file,port);
  const finish=async task=>{
    const events=histories.get(task.childId)||[],start=events.filter(event=>event.type==='turn.started').at(-1);
    if(start&&!events.some(event=>event.type==='turn.completed'&&event.turnId===start.turnId)){
      events.push({type:'message.delta',threadId:task.childId,turnId:start.turnId,itemId:'answer',text:'remote done',textComplete:true,createdAt:new Date().toISOString()});
      events.push({type:'turn.completed',threadId:task.childId,turnId:start.turnId,status:'completed',createdAt:new Date().toISOString()});
    }
    runningIds.delete(task.childId);
    return tasks.inspect(task.id);
  };
  const remoteRow=id=>{const db=new DatabaseSync(file);const row=db.prepare('SELECT * FROM gemini_peer_messages WHERE id=?').get(id);db.close();return row;};
  try{
    const local=await tasks.create({id:randomUUID(),parentId:scopedParent,projectPath:project,model:'zcode::test',text:'remote local agent',name:'Local',approval:'auto'});
    const sibling=await tasks.create({id:randomUUID(),parentId:scopedParent,projectPath:project,model:'zcode::test',text:'another local',name:'Sibling',approval:'auto'});
    const elsewhere=await tasks.create({id:randomUUID(),parentId:scopedParent,projectPath:otherProject,model:'zcode::test',text:'other project',name:'Elsewhere',approval:'auto'});
    await finish(local);await finish(sibling);await finish(elsewhere);

    // peerTargets on the trusted child link names the virtual address exactly once.
    const targets=await tasks.peerTargets(local.childId);
    assert.deepEqual(targets.filter(row=>row.virtual).map(row=>row.taskId),[geminiVirtualPeerId]);
    assert.deepEqual(targets.filter(row=>!row.virtual).map(row=>row.taskId).sort(),[sibling.id].sort(),'discovery stops at the canonical project boundary');
    assert.ok(targets.every(row=>row.virtual||row.childId,'only real tasks carry a child id'));

    // peerSend to the virtual address must be accepted, not resolved as a task.
    const baseline=sends;
    const drop=await tasks.peerSend(local.childId,{targetTaskId:geminiVirtualPeerId,text:'请核对接口字段',clientRequestId:'local-drop-1'});
    assert.equal(drop.message.state,'queued');assert.equal(drop.message.remote,true);assert.equal(drop.message.direction,'outgoing');
    assert.equal(sends,baseline,'a virtual drop never starts a local turn');
    const stored=remoteRow(drop.message.messageId);
    assert.equal(stored.direction,'outbound');assert.equal(stored.senderTaskId,local.id,'the real sender task is recorded');
    assert.equal(stored.senderChildId,local.childId,'the real sender child is recorded');
    assert.equal(stored.parentId,scopedParent);assert.equal(stored.taskId,geminiVirtualPeerId);

    // Same identity replay is silent; different content or a sibling's handle is refused.
    const replay=await tasks.peerSend(local.childId,{targetTaskId:geminiVirtualPeerId,text:'请核对接口字段',clientRequestId:'local-drop-1'});
    assert.equal(replay.duplicate,true);assert.equal(replay.message.messageId,drop.message.messageId);
    await assert.rejects(tasks.peerSend(local.childId,{targetTaskId:geminiVirtualPeerId,text:'不同内容',clientRequestId:'local-drop-1'}),/请求 ID 已用于其他 peer 消息/);
    const siblingDrop=await tasks.peerSend(sibling.childId,{targetTaskId:geminiVirtualPeerId,text:'请核对接口字段',clientRequestId:'local-drop-1'});
    assert.notEqual(siblingDrop.message.messageId,drop.message.messageId,'the retry handle is scoped to the real sender task');
    assert.equal(remoteRow(siblingDrop.message.messageId).senderTaskId,sibling.id);

    // The remote side claims the local drop exactly once.
    const claimed=await tasks.geminiPeerClaim(scopedParent,project,{limit:1},[project]);
    assert.deepEqual(claimed.map(row=>row.messageId),[drop.message.messageId]);
    assert.equal(claimed[0].state,'claimed');assert.equal(claimed[0].senderTaskId,local.id);
    assert.ok(claimed[0].claimedAt,'the claim result carries claimedAt');assert.ok(Number.isFinite(Date.parse(claimed[0].claimedAt)),'claimedAt is a valid timestamp');
    assert.equal(claimed[0].claimedAt,remoteRow(drop.message.messageId).claimedAt,'claimedAt matches the stored claim time');
    assert.equal((await tasks.geminiPeerClaim(scopedParent,project,{limit:1},[project])).length,1,'the sibling drop is a separate claim');
    assert.deepEqual(await tasks.geminiPeerClaim(scopedParent,project,[project]),[],'a claimed message cannot be replayed');

    // Remote -> local: a real follow-up under the intersected policy, no callback.
    const inbound=await tasks.geminiPeerSend(scopedParent,project,{targetTaskId:local.id,text:'远端答复字段',replyTo:drop.message.messageId,clientRequestId:'remote-reply-1'},[project]);
    assert.equal(inbound.message.direction,'inbound');
    const inboundReplay=await tasks.geminiPeerSend(scopedParent,project,{targetTaskId:local.id,text:'远端答复字段',replyTo:drop.message.messageId,clientRequestId:'remote-reply-1'},[project]);
    assert.equal(inboundReplay.duplicate,true,'a replayed inbound clientRequestId is a duplicate');assert.equal(inboundReplay.message.messageId,inbound.message.messageId);
    await assert.rejects(tasks.geminiPeerSend(scopedParent,project,{targetTaskId:local.id,text:'远端答复字段（异文）',replyTo:drop.message.messageId,clientRequestId:'remote-reply-1'},[project]),/请求 ID 已用于其他 peer 消息/);
    await tasks.peerTick();
    assert.equal(submitted.at(-1).threadId,local.childId,'remote work reuses the local task session');
    assert.equal(runningIds.has(local.childId),true);
    const roundRow=(()=>{const db=new DatabaseSync(file);const row=db.prepare('SELECT r.id roundId,r.taskPolicy,r.notifyParent FROM gemini_peer_messages p JOIN rounds r ON r.id=p.roundId WHERE p.id=?').get(inbound.message.messageId);db.close();return row;})();
    assert.equal(roundRow.notifyParent,-1,'remote work never fabricates a parent callback');
    const scopedPolicy=JSON.parse(roundRow.taskPolicy);
    assert.equal(scopedPolicy.approval,'auto','the remote source cannot escalate the target policy');
    assert.equal(scopedPolicy.readOnly,false);
    await finish(await tasks.inspect(local.id));

    // Local child history shows its own exchange only, and the inbound id is
    // usable as replyTo. The sibling's history must not leak into it.
    const history=await tasks.peerHistory(local.childId);
    const remoteHistory=history.filter(row=>row.remote);
    assert.deepEqual(new Set(remoteHistory.map(row=>row.messageId)),new Set([drop.message.messageId,inbound.message.messageId]));
    assert(remoteHistory.every(row=>row.senderTaskId===local.id||row.targetTaskId===local.id));
    const siblingHistory=(await tasks.peerHistory(sibling.childId)).filter(row=>row.remote);
    assert.deepEqual(siblingHistory.map(row=>row.messageId),[siblingDrop.message.messageId],'a sibling sees only its own remote exchange');
    assert.equal(remoteRow(inbound.message.messageId).resultState,'completed','the real terminal result is readable');
    const back=await tasks.peerSend(local.childId,{targetTaskId:geminiVirtualPeerId,text:'字段确认',replyTo:inbound.message.messageId});
    assert.equal(back.message.state,'queued');assert.equal(back.message.depth,2);
    assert.equal(remoteRow(back.message.messageId).senderTaskId,local.id);

    // A reply link must target something delivered to this very child.
    await assert.rejects(tasks.peerSend(sibling.childId,{targetTaskId:geminiVirtualPeerId,text:'借用引用',replyTo:inbound.message.messageId}),/回复引用必须是远端送达本任务的 inbound 消息/,'a sibling cannot answer another child\'s inbound message');

    // OAuth side may only address an authorized local task; the virtual target
    // is reserved for the trusted local agent path.
    await assert.rejects(tasks.geminiPeerSend(scopedParent,project,{targetTaskId:geminiVirtualPeerId,text:'远端自写'},[project]),/远端不能直接写入虚拟收件箱/,'the remote cannot fabricate a local reply');
    await assert.rejects(tasks.geminiPeerSend(unboundParent,project,{targetTaskId:local.id,text:'x'},[project]),/必须是当前 Gemini 父项/,'another OAuth scope cannot reach this parent task');
    await assert.rejects(tasks.geminiPeerSend(scopedParent,outsideProject,{targetTaskId:local.id,text:'x'},[project]),/不在当前 Gemini 授权范围/);
    await assert.rejects(tasks.geminiPeerSend(scopedParent,project,{targetTaskId:elsewhere.id,text:'x'},[project]),/必须是当前 Gemini 父项该项目下已授权的子任务/,'the exact canonical project is required');
    const stranger=await tasks.create({id:randomUUID(),parentId:'someone-else',projectPath:project,model:'claude::test',text:'stranger'});
    await assert.rejects(tasks.geminiPeerSend(scopedParent,project,{targetTaskId:stranger.id,text:'x'},[project]),/必须是当前 Gemini 父项该项目下已授权的子任务/);
    // A sibling cannot claim this project's inbox through its own link.
    const foreignChild=await tasks.create({id:randomUUID(),parentId:'someone-else',projectPath:project,model:'claude::test',text:'foreign child'});
    assert.equal((await tasks.peerTargets(foreignChild.childId)).some(row=>row.virtual),false,'a non-Gemini parent never gets a virtual peer');
    // An expired queued drop must not be claimed, even when the earlier
    // unclaimed reply (back) is still claimable in the same call.
    const expiredDrop=await tasks.peerSend(local.childId,{targetTaskId:geminiVirtualPeerId,text:'过期消息不应被领取',clientRequestId:'local-drop-expired',expiresAt:new Date(Date.now()+60_000).toISOString()});
    assert.equal(expiredDrop.message.state,'queued');
    const expiredDb=new DatabaseSync(file);
    expiredDb.prepare('UPDATE gemini_peer_messages SET expiresAt=? WHERE id=?').run(new Date(Date.now()-1_000).toISOString(),expiredDrop.message.messageId);
    expiredDb.close();
    const claimAfterExpiry=await tasks.geminiPeerClaim(scopedParent,project,[project]);
    assert.equal(claimAfterExpiry.some(row=>row.messageId===expiredDrop.message.messageId),false,'an expired outbound message cannot be claimed');
    assert.notEqual(remoteRow(expiredDrop.message.messageId).state,'claimed','an expired message is not marked claimed');
    assert.equal(remoteRow(expiredDrop.message.messageId).claimedAt,null,'an expired message gets no claimedAt');
    // Scope boundaries on discovery/history/claim.
    await assert.rejects(tasks.geminiPeerTargets(otherScopeParent,project,[project]),/该项目不属于当前 Gemini 父项/,'an unrelated OAuth scope sees no tasks');
    assert.deepEqual(await tasks.geminiPeerHistory(otherScopeParent,project,{limit:20},[project]),[],'an unrelated OAuth scope sees no inbox');
    assert.deepEqual(await tasks.geminiPeerClaim(otherScopeParent,project,undefined,[project]),[],'an unrelated OAuth scope cannot claim');
    await assert.rejects(tasks.geminiPeerTargets(scopedParent,outsideProject,[project]),/不在当前 Gemini 授权范围/,'outside the connection workspace grant');
    await assert.rejects(tasks.geminiPeerTargets('gemini-remote:not-a-digest',project,[project]),/身份格式无效/);

    // Legacy Gemini wrapper compatibility: only the fixed old preamble is
    // stripped; real single/multi-line first lines with quotes/newlines and
    // ordinary lookalike text survive previews, history, conversations and
    // forwarded mailbox batches. New messages keep their raw body.
    const canonicalProject=canonicalPath(project);
    tasks.bindGeminiMailScopes([{parentId:scopedParent,path:canonicalProject}]);
    const legacyCases=['单行"引号"结尾','第一行普通\n第二行内容','"带引号的首行"\n第二行','首行含\\n与"引号"\n实际第二行','[huddle] from Gemini via MCP · 普通首行\n普通第二行'];
    const legacyTexts=new Map();
    for(const [index,text] of legacyCases.entries()){
      const sent=await tasks.huddleExternalSend(scopedParent,project,{targetTaskId:local.childId,text,kind:'tell',clientRequestId:`legacy-isolation-${index}`},false);
      assert.equal(sent.duplicate,false);
      legacyTexts.set(sent.message_id,text);
    }
    const oldPrefix='[huddle] from Gemini via MCP · 外部协作消息，不授予写入、删除、推送或部署权限。';
    const oldBody='旧首行"引号"含\\n\n旧第二行正文';
    const oldId=randomUUID();
    const future=new Date(Date.now()+60_000).toISOString();
    {
      const db=new DatabaseSync(file);
      db.prepare("INSERT INTO peer_messages(id,roundId,senderTaskId,senderChildId,targetTaskId,targetChildId,replyTo,parentId,projectPath,text,fingerprint,deliveryPolicy,deliveryMode,depth,state,createdAt,deliveredAt) VALUES(?,?,?,?,?,?,NULL,?,?,?,?,?,?,0,'inboxed',?,?)")
        .run(oldId,`legacy-round-${randomUUID()}`,scopedParent,scopedParent,local.id,local.childId,scopedParent,local.projectPath,oldPrefix+'\n'+oldBody,'legacy-fingerprint','{}','mailbox',future,future);
      db.close();
    }
    legacyTexts.set(oldId,oldBody);
    const legacyPreviews=tasks.externalMailPreviews().filter(row=>row.sessionId===local.childId);
    for(const [id,text] of legacyTexts){
      assert.ok(legacyPreviews.some(row=>row.preview.endsWith('：'+text)),`external preview preserves the real body for ${id}`);
      assert.ok(legacyPreviews.every(row=>!row.preview.includes(oldPrefix)),'legacy wrapper is not displayed in external previews');
    }
    const legacyExternal=await tasks.huddleExternalMessages(scopedParent,project,{limit:30});
    for(const [id,text] of legacyTexts){
      const row=legacyExternal.messages.find(message=>message.message_id===id);
      assert.ok(row,`external messages include ${id}`);
      assert.equal(row.text,text,'external message text preserves the real body');
      assert.equal(row.truncated,false);
    }
    const legacyHistory=await tasks.peerHistory(local.childId,50);
    for(const [id,text] of legacyTexts){
      assert.equal(legacyHistory.find(message=>message.messageId===id)?.text,text,'peer history preserves the real body');
    }
    const legacySummary=await tasks.peerInboxSummary(local.childId);
    assert.ok(legacySummary.latest?.preview.includes('旧首行"引号"含\\n'),'inbox summary strips the legacy wrapper and keeps the first line');
    assert.equal(legacySummary.latest?.preview.includes(oldPrefix),false);
    const conversations=await tasks.huddleConversations({sessionId:local.childId,limit:30});
    const legacyContact=conversations.peers.find(row=>row.peerId===scopedParent);
    assert.ok(legacyContact,'remote parent conversation contact exists');
    assert.ok(legacyContact.preview.includes('旧首行"引号"含\\n'));
    assert.equal(legacyContact.preview.includes(oldPrefix),false);
    const legacyPage=await tasks.huddleConversations({sessionId:local.childId,peerId:scopedParent,limit:30});
    for(const [id,text] of legacyTexts){
      assert.equal(legacyPage.messages.find(message=>message.id===id)?.text,text,'conversation history preserves the real body');
    }
    const legacyBatch=await tasks.claimPeerMail(local.childId);
    assert.ok(legacyBatch,'forwarded mailbox batch includes the unread messages');
    assert.equal(legacyBatch.text.includes(oldPrefix),false,'forwarded batch strips the legacy wrapper');
    for(const text of legacyTexts.values()){
      const firstLine=JSON.stringify(text.split('\n')[0]).slice(1,-1);
      assert.ok(legacyBatch.text.includes(firstLine),'forwarded batch preserves each real first line');
    }
    console.log('cross-harness virtual Gemini peer chain, sender binding and scope: ok');
  }finally{await tasks.close();rmSync(home,{recursive:true,force:true});}
}

// Persisted terminal reuse: repeated list/overview reads of a terminal latest
// round must not re-read its transcript; a recovered verdict round is still
// corrected by the real terminal event; overlapping list polls share one
// flight and live inspections stay bounded four at a time.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-persisted-')),file=path.join(home,'tasks.sqlite');
  const project=path.join(home,'project');mkdirSync(project,{recursive:true});
  const receipts=new Map(),histories=new Map(),runningIds=new Set(),notifications=[];
  let sends=0,eventReads=0,eventInFlight=0,eventMaxInFlight=0,eventDelayMs=0;
  const port={
    submit:async command=>{
      sends++;const child=command.threadId||`persisted-child-${sends}`;
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      const events=histories.get(child)||[];histories.set(child,events);
      events.push({type:'turn.started',threadId:child,turnId:`persisted-turn-${sends}`,requestId:command.requestId,createdAt:new Date().toISOString()});
      runningIds.add(child);
    },
    receipt:async id=>receipts.get(id),
    requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>{
      eventReads++;eventInFlight++;eventMaxInFlight=Math.max(eventMaxInFlight,eventInFlight);
      try{if(eventDelayMs)await new Promise(resolve=>setTimeout(resolve,eventDelayMs));return histories.get(id)||[];}
      finally{eventInFlight--;}
    },
    running:id=>runningIds.has(id),
    connected:()=>true,
    activity:async()=>'idle',
    allowsUnattributedStart:()=>true,
    interrupt:async()=>{},
    relate:()=>{},
    notifyParent:async completion=>{notifications.push(completion);},
  };
  const tasks=new CrossHarnessTasks(file,port);
  try{
    const finish=task=>{
      const events=histories.get(task.childId),start=events.find(event=>event.type==='turn.started');
      events.push({type:'message.delta',threadId:task.childId,turnId:start.turnId,itemId:'answer',text:'persisted answer',textComplete:true,createdAt:new Date().toISOString()});
      events.push({type:'turn.completed',threadId:task.childId,turnId:start.turnId,status:'completed',createdAt:new Date().toISOString()});
      runningIds.delete(task.childId);
    };
    const first=await tasks.create({id:randomUUID(),parentId:'parent-persisted',projectPath:project,model:'zcode::test',text:'first'});
    assert.equal(first.state,'running');
    finish(first);
    const done=await tasks.inspect(first.id);
    assert.equal(done.state,'completed');assert.equal(done.result,'persisted answer');
    assert(notifications.some(notification=>notification.taskId===first.id&&notification.state==='completed'),'terminal inspect persists and notifies');
    eventReads=0;
    const listed=await tasks.list('parent-persisted');
    assert.equal(listed[0].state,'completed');assert.equal(listed[0].result,'persisted answer');
    assert.equal(eventReads,0,'a repeated list reuses the persisted terminal receipt without rereading the transcript');
    assert.equal((await tasks.overview()).find(task=>task.id===first.id).state,'completed');
    assert.equal(eventReads,0,'overview reuses the persisted terminal receipt too');
    const completedEvent=histories.get(first.childId).at(-1);
    completedEvent.status='error';
    assert.equal((await tasks.inspect(first.id)).state,'failed','direct inspect still re-derives from real events');
    completedEvent.status='completed';
    assert.equal((await tasks.inspect(first.id)).state,'completed');

    const recovered=await tasks.create({id:randomUUID(),parentId:'parent-recovered',projectPath:project,model:'zcode::test',text:'recover me'});
    runningIds.delete(recovered.childId);
    assert.equal((await tasks.inspect(recovered.id)).state,'interrupted','idle host confirms the silent round as a recovery verdict');
    finish(recovered);
    eventReads=0;
    const corrected=(await tasks.list('parent-recovered'))[0];
    assert.equal(corrected.state,'completed','a recovered round is still corrected by the real terminal event');
    assert.equal(corrected.result,'persisted answer');
    assert(eventReads>0,'the recovered round took the live path, not the persisted shortcut');
    eventReads=0;
    assert.equal((await tasks.list('parent-recovered'))[0].state,'completed');
    assert.equal(eventReads,0,'once corrected and persisted, later lists reuse the receipt');

    // Six live tasks across three parents (per-parent/per-model caps are 4):
    // one list flight is shared, and overview inspects four at a time.
    const bulk=[];
    for(const [parentId,model] of [['parent-bulk-a','zcode::test'],['parent-bulk-a','zcode::test'],['parent-bulk-b','zcode::test'],['parent-bulk-b','zcode::test'],['parent-bulk-c','codex::test'],['parent-bulk-c','codex::test']])
      bulk.push(await tasks.create({id:randomUUID(),parentId,projectPath:project,model,text:`bulk ${parentId}`}));
    eventReads=0;eventMaxInFlight=0;eventDelayMs=40;
    const [bulkA,bulkB]=await Promise.all([tasks.list('parent-bulk-a'),tasks.list('parent-bulk-a')]);
    assert.equal(bulkA.length,2);assert.equal(bulkB.length,2);
    assert.equal(eventReads,2,'overlapping list polls share one flight');
    eventReads=0;eventMaxInFlight=0;
    const [overviewA,overviewB]=await Promise.all([tasks.overview(50),tasks.overview(50)]);
    eventDelayMs=0;
    assert.equal(overviewA.length,8);assert.equal(overviewB.length,8);
    assert.equal(eventReads,6,'overlapping overview polls share one flight; terminal rows add no transcript reads');
    assert(eventMaxInFlight<=4,`live inspections are bounded (saw ${eventMaxInFlight})`);

    // The persisted fast path is read-only: it must not release a directory
    // claim (least of all one a concurrent followup just created for its new
    // round) and must not emit a notification.
    finish(bulk[0]);assert.equal((await tasks.inspect(bulk[0].id)).state,'completed');
    const claimDb=new DatabaseSync(file);
    try{
      claimDb.prepare('INSERT INTO directory_claims(directory,taskId) VALUES(?,?)').run(project,first.id);
      notifications.length=0;
      assert.equal((await tasks.list('parent-persisted'))[0].state,'completed');
      await tasks.overview(50);
      assert.equal(claimDb.prepare('SELECT COUNT(*) AS c FROM directory_claims WHERE taskId=?').get(first.id).c,1,'list/overview must not delete a directory claim');
      assert.equal(notifications.length,0,'list/overview must not notify');
      claimDb.prepare('DELETE FROM directory_claims WHERE taskId=?').run(first.id);
    }finally{claimDb.close();}
    const [,followed]=await Promise.all([tasks.list('parent-persisted'),tasks.followup(first.id,{id:randomUUID(),text:'concurrent followup'})]);
    assert.equal(followed.state,'running');
    const claimDb2=new DatabaseSync(file);
    try{assert.equal(claimDb2.prepare('SELECT COUNT(*) AS c FROM directory_claims WHERE taskId=?').get(first.id).c,1,'the new round claim survives a concurrent list');}
    finally{claimDb2.close();}
    assert.equal((await tasks.inspect(first.id)).state,'running','the new round is live after the concurrent list');
    console.log('cross-harness persisted terminal reuse, recovery correction and bounded list flights: ok');
  }finally{await tasks.close();rmSync(home,{recursive:true,force:true});}
}



// Batch dispatch core: one transaction for the whole member set, fixed member
// and round identities, one logical receipt for wakeOn 'all' (three
// out-of-order completions including one failure, across a restart), read-back
// before acknowledgement, version-checked idempotent ack, and progress time
// kept separate from contact time.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-batch-')),file=path.join(home,'tasks.sqlite');
  const saved=new Map(),sent=[],receipts=new Map(),events=new Map(),runtimeEvents=[],submittedTexts=[],childTurn=new Map(),pending=new Map();
  let parentStatus='idle',attempt=0;
  const store={
    readFollowups:()=>[...saved.values()].map(v=>({...v})),
    readActiveFollowups:()=>[...saved.values()].filter(v=>v.status!=='sent').map(v=>({...v})),
    readFollowup:id=>{const v=saved.get(id);return v?{...v}:undefined},
    writeFollowup:(id,value,onlyIfAbsent)=>{if(onlyIfAbsent&&saved.has(id))return{...saved.get(id)};saved.set(id,{...value});},
    writeFollowupOrder:()=>{},
    removeFollowup:id=>saved.delete(id),
  };
  const queue=await FollowupQueue.open(store,{canSteer:()=>false},async()=>parentStatus,async entry=>sent.push(entry));
  const port={
    submit:async command=>{
      attempt++;submittedTexts.push(command.text);
      const child=command.threadId||`batch-child-${attempt}`,turnId=`batch-turn-${attempt}`;
      childTurn.set(child,turnId);
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      events.set(child,[{type:'turn.started',threadId:child,turnId,requestId:command.requestId,createdAt:new Date(Date.now()+1).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),
    requestThread:()=>undefined,
    events:async id=>events.get(id)||[],
    running:()=>false,
    allowsUnattributedStart:()=>false,
    interrupt:async()=>{},
    relate:()=>{},
    pendingApprovals:child=>pending.get(child)||0,
    notifyParent:async completion=>{
      await queue.add({id:completion.id,threadId:completion.parentId,text:JSON.stringify({agent_id:completion.childId||completion.taskId,status:{[completion.state]:completion.result}}),images:[],files:[],sourcePublic:false,internal:'subagent-result'});
    },
    suppressNotification:(id,threadId)=>queue.suppressInternal(id,threadId),
    parentActive:()=>parentStatus==='running',
    publishEvent:event=>runtimeEvents.push(event),
  };
  const finish=(child,status,text)=>events.get(child).push(
    {type:'message.delta',threadId:child,turnId:childTurn.get(child),itemId:'answer',text,textComplete:true,createdAt:new Date(Date.now()+2).toISOString()},
    {type:'turn.completed',threadId:child,turnId:childTurn.get(child),status,createdAt:new Date(Date.now()+3).toISOString()});
  // Pinned 8/4/4 caps: the capacity section below counts against them.
  let tasks=new CrossHarnessTasks(file,port,{globalMax:8,perParentMax:4,defaultPerHarness:4});
  try{
    const project=path.join(home,'batch-project'),uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/i;
    const batchInput={id:'batch-handle-1',parentId:'parent-batch',projectPath:project,wakeOn:'all',delivery:'callback',tasks:[
      {model:'opencode::test',text:'成员一：修复渲染'},
      {model:'opencode::test',text:'成员二：修复路由',name:'路由修复'},
      {model:'opencode::test',text:'成员三：补齐测试'},
    ]};
    const batch=await tasks.batchStart(batchInput);
    assert.equal(batch.batchId,'batch-handle-1');
    assert.equal(batch.wakeOn,'all');assert.equal(batch.delivery,'callback');
    assert.deepEqual(batch.members.map(row=>row.ordinal),[0,1,2],'members keep their dispatch order');
    assert(batch.members.every(row=>uuidPattern.test(row.taskId)&&uuidPattern.test(row.roundId)),'member task and round ids are allocated before dispatch');
    assert.equal(attempt,3,'each member is submitted exactly once');
    for(const text of submittedTexts){
      assert.equal(batchInput.tasks.filter(task=>text.includes(task.text)).length,1,'unrelated work stays out of the prompt');
      assert.ok(batch.members.every(row=>!text.includes(row.taskId)),'unrelated UUIDs stay in the protocol');
      assert.equal(text.split('进展：').length,2,'only one progress instruction');
    }
    const checkDb=new DatabaseSync(file);
    try{
      assert.deepEqual(checkDb.prepare('SELECT id FROM rounds WHERE batchId=?').all(batch.batchId).map(row=>row.id).sort(),batch.members.map(row=>row.roundId).sort(),'every member round records the batch it belongs to');
      assert.deepEqual(checkDb.prepare('SELECT taskId FROM batch_members WHERE batchId=? ORDER BY ordinal').all(batch.batchId).map(row=>row.taskId),batch.members.map(row=>row.taskId));
    }finally{checkDb.close();}

    // Idempotent replay returns the same batch; different parameters conflict.
    const replay=await tasks.batchStart(batchInput);
    assert.equal(replay.batchId,batch.batchId);assert.equal(replay.duplicate,true);assert.equal(attempt,3,'a replayed clientRequestId dispatches nothing again');
    await assert.rejects(tasks.batchStart({...batchInput,tasks:[{model:'opencode::test',text:'成员一：修复渲染'}]}),/批次 clientRequestId 已用于其他派发参数/,'the same handle with different parameters is a conflict');

    // Another parent's batch must never appear in this batch's sibling context.
    const other=await tasks.batchStart({id:'batch-other-1',parentId:'parent-batch-other',projectPath:project,wakeOn:'each',tasks:[
      {model:'zcode::test',text:'别的批次 A'},{model:'zcode::test',text:'别的批次 B'},
    ]});
    assert.equal(other.members.length,2);
    for(const text of submittedTexts.slice(3))assert.ok(!batch.members.some(row=>text.includes(row.taskId)),'a sibling list never carries another batch or parent');
    for(const text of submittedTexts.slice(0,3))assert.ok(!other.members.some(row=>text.includes(row.taskId)),'the first batch context never sees the other batch');

    // Out-of-order completion with one failure: no per-member wake, one receipt.
    const [memberOne,memberTwo,memberThree]=batch.members;
    const childOne=(await tasks.inspect(memberOne.taskId)).childId;
    const childTwo=(await tasks.inspect(memberTwo.taskId)).childId;
    const childThree=(await tasks.inspect(memberThree.taskId)).childId;
    finish(childThree,'completed','成员三完成');
    const threeState=await tasks.inspect(memberThree.taskId);
    assert.equal(threeState.state,'completed');
    assert.equal(threeState.parentNotification.state,'pending','a barrier member keeps its own durable receipt');
    assert.equal(saved.size,0,'no per-member wake while the group is still open');
    await tasks.checkCompletions();
    assert.equal(saved.size,0,'the barrier monitor mints nothing early');
    finish(childOne,'error','成员一失败');
    assert.equal((await tasks.inspect(memberOne.taskId)).state,'failed');
    assert.equal(saved.size,0,'the second completion still waits for the fixed member set');
    // Restart mid-batch: the barrier is a persisted row, not a promise.
    await tasks.close();
    tasks=new CrossHarnessTasks(file,port,{globalMax:8,perParentMax:4,defaultPerHarness:4});
    tasks.start();
    finish(childTwo,'completed','成员二完成');
    assert.equal((await tasks.inspect(memberTwo.taskId)).state,'completed');
    assert.equal(saved.size,1,'the last member completion forms exactly one logical receipt');
    const snapshot=await tasks.batchSnapshot(batch.batchId,'parent-batch');
    assert.ok(snapshot.receipt,'the batch exposes its logical receipt');
    assert.equal(snapshot.receipt.state,'failed','one failed member makes the batch receipt failed');
    assert.deepEqual(snapshot.receipt.members.map(row=>row.state),['failed','completed','completed'],'the receipt lists results in dispatch order');
    assert.deepEqual(snapshot.receipt.members.map(row=>row.result),['成员一失败','成员二完成','成员三完成']);
    const receiptId=snapshot.receipt.receiptId,receiptVersion=snapshot.receipt.version;
    assert.match(receiptId,/^cross-batch-[a-f0-9]{64}$/);
    assert.match(receiptVersion,/^[0-9a-f]{16}$/);
    assert.equal([...saved.keys()][0],receiptId,'the one wake addresses the batch receipt id');
    assert.equal(await tasks.shouldDeliverNotification(receiptId),true,'the receipt is deliverable before it is acknowledged');
    assert.equal((await tasks.unreadParentNotifications('parent-batch')).length,3,'member rounds stay readable as receipts until acknowledged');
    // Duplicate barrier passes and a restart after the wake mint nothing new.
    await tasks.checkCompletions();
    await queue.tick();
    assert.equal(sent.length,1,'callback + all wakes the parent once');
    // Compact callback body: the summary carries only the member list
    // (ordinal + label + state + short conclusion) — no repeated batch
    // header, receipt id or wait/ack instruction inside it. Those live
    // exactly once in the outer labeled text (index notifyParent).
    const compactResult=JSON.parse(sent[0].text).status.failed;
    assert.ok(compactResult.startsWith('#1 '),'batch callback body is the compact member list');
    assert.match(compactResult,/#1 成员一：修复渲染·failed\[未报验证\]：成员一失败/);
    assert.match(compactResult,/#2 路由修复·completed\[未报验证\]：成员二完成/);
    assert.ok(!compactResult.includes('批次完成：'),'no duplicated batch header inside the summary');
    assert.ok(!compactResult.includes('回执：cross-batch-'),'no duplicated receipt id inside the summary');
    assert.ok(!compactResult.includes('cross_harness_wait'),'no duplicated wait/ack instruction inside the summary');
    await tasks.close();
    tasks=new CrossHarnessTasks(file,port,{globalMax:8,perParentMax:4,defaultPerHarness:4});
    tasks.start();
    await tasks.checkCompletions();
    await queue.tick();
    assert.equal(saved.size,1,'a restart after the wake does not replay the barrier');
    assert.equal(sent.length,1,'and never starts a second parent turn');

    // Explicit acknowledgement: version-checked, idempotent, never older-over-newer.
    await assert.rejects(async()=>tasks.ackReceipt({receiptId,version:'deadbeefdeadbeef',parentId:'parent-batch'}),/回执版本已更新/);
    await assert.rejects(async()=>tasks.ackReceipt({receiptId,version:receiptVersion,parentId:'another-parent'}),/不属于当前会话/);
    await assert.rejects(async()=>tasks.ackReceipt({receiptId:'cross-batch-'+'f'.repeat(64),version:receiptVersion,parentId:'parent-batch'}),/回执不存在/);
    assert.equal((await tasks.batchSnapshot(batch.batchId,'parent-batch')).receipt.version,receiptVersion,'an unacknowledged receipt is readable again after a reconnect');
    const acked=await tasks.ackReceipt({receiptId,version:receiptVersion,parentId:'parent-batch'});
    assert.equal(acked.alreadyAcked,false);assert.equal(acked.batchId,batch.batchId);
    assert.equal(acked.consumed,3,'acknowledging the receipt settles the three member versions it stands for');
    assert.equal(await tasks.shouldDeliverNotification(receiptId),false,'an acknowledged receipt can never be delivered again');
    assert.equal((await tasks.unreadParentNotifications('parent-batch')).length,0,'the batch receipt is the parent\'s claim of those member rounds');
    const repeat=await tasks.ackReceipt({receiptId,version:receiptVersion,parentId:'parent-batch'});
    assert.equal(repeat.alreadyAcked,true);assert.equal(repeat.consumed,0,'repeating the acknowledgement is a no-op');
    assert.equal((await tasks.batchSnapshot(batch.batchId,'parent-batch')).receipt.version,receiptVersion,'the receipt stays readable after acknowledgement');

    // The historical single-task path is untouched: an explicit read still
    // claims that round, and acking a stale round version is refused.
    const single=await tasks.create({id:randomUUID(),parentId:'parent-ack-single',projectPath:path.join(home,'ack-single'),model:'opencode::test',text:'single'});
    const singleChild=(await tasks.inspect(single.id)).childId;
    finish(singleChild,'completed','single done');
    assert.equal((await tasks.inspect(single.id)).result,'single done');
    const singleDb=new DatabaseSync(file);
    const singleRound=singleDb.prepare('SELECT id,notificationId,resultVersion FROM rounds WHERE taskId=? ORDER BY rowid DESC').get(single.id);
    singleDb.close();
    assert.match(singleRound.notificationId,/^cross-result-/);
    await assert.rejects(async()=>tasks.ackReceipt({receiptId:singleRound.notificationId,version:'stale-version',parentId:'parent-ack-single'}),/回执版本已更新/,'an old version can never confirm a newer result');
    const singleAck=await tasks.ackReceipt({receiptId:singleRound.notificationId,version:singleRound.resultVersion,parentId:'parent-ack-single'});
    assert.equal(singleAck.alreadyAcked,false);assert.equal(singleAck.roundId,singleRound.id);
    assert.equal((await tasks.ackReceipt({receiptId:singleRound.notificationId,version:singleRound.resultVersion,parentId:'parent-ack-single'})).alreadyAcked,true);

    // wakeOn 'each' keeps one callback per member and still records the receipt.
    const eachBatch=await tasks.batchStart({id:'batch-each-1',parentId:'parent-batch-each',projectPath:path.join(home,'each-project'),wakeOn:'each',tasks:[
      {model:'opencode::test',text:'each A'},{model:'opencode::test',text:'each B'},
    ]});
    const savedBeforeEach=saved.size;
    for(const member of eachBatch.members){
      const child=(await tasks.inspect(member.taskId)).childId;
      finish(child,'completed',`each ${member.ordinal} done`);
      await tasks.inspect(member.taskId);
    }
    assert.equal(saved.size,savedBeforeEach+2,'wakeOn each keeps the historical per-member callback');
    const eachSnapshot=await tasks.batchSnapshot(eachBatch.batchId,'parent-batch-each');
    assert.ok(eachSnapshot.receipt,'the batch receipt is recorded for read-back even with per-member wakes');
    assert.equal(eachSnapshot.receipt.members.length,2);

    // A blocked member is reported to the user at once instead of staying silent
    // until the whole group ends (once per state, never repeated by polling).
    const blockedBatch=await tasks.batchStart({id:'batch-approval-1',parentId:'parent-batch-approval',projectPath:path.join(home,'approval-project'),wakeOn:'all',tasks:[
      {model:'opencode::test',text:'approval A'},{model:'opencode::test',text:'approval B'},
    ]});
    const blockedChild=(await tasks.inspect(blockedBatch.members[0].taskId)).childId;
    const noticesBefore=runtimeEvents.filter(event=>String(event.itemId||'').startsWith('subagent-batch-blocked:')).length;
    pending.set(blockedChild,1);
    assert.equal((await tasks.inspect(blockedBatch.members[0].taskId)).state,'waiting_approval');
    const notices=runtimeEvents.filter(event=>String(event.itemId||'').startsWith('subagent-batch-blocked:'));
    assert.equal(notices.length,noticesBefore+1,'a blocked member raises one immediate user-visible notice');
    assert.match(notices.at(-1).title,/等待审批/);
    await tasks.inspect(blockedBatch.members[0].taskId);
    assert.equal(runtimeEvents.filter(event=>String(event.itemId||'').startsWith('subagent-batch-blocked:')).length,noticesBefore+1,'repeated reads never repeat the notice');
    pending.set(blockedChild,0);
    assert.equal((await tasks.inspect(blockedBatch.members[0].taskId)).state,'running');

    // The wait plan pins each member to its dispatched round: a follow-up that
    // starts a new round can never be read back as the round being waited on.
    const pinned=await tasks.batchStart({id:'batch-pin-1',parentId:'parent-batch-pin',projectPath:path.join(home,'pin-project'),wakeOn:'all',tasks:[
      {model:'opencode::test',text:'pin A'},
    ]});
    const pinMember=pinned.members[0];
    const plan=await tasks.batchWaitPlan(pinned.batchId,'parent-batch-pin');
    assert.equal(plan.members[0].taskId,pinMember.taskId);
    assert.equal(plan.members[0].roundId,pinMember.roundId,'the wait plan carries the fixed round id');
    const pinChild=(await tasks.inspect(pinMember.taskId)).childId;
    finish(pinChild,'completed','第一轮结果');
    const firstRound=await tasks.inspect(pinMember.taskId,{roundId:pinMember.roundId});
    assert.equal(firstRound.state,'completed');assert.equal(firstRound.result,'第一轮结果');
    assert.equal((await tasks.followup(pinMember.taskId,{id:randomUUID(),text:'第二轮'})).state,'running');
    assert.notEqual((await tasks.inspect(pinMember.taskId)).rounds.at(-1).id,pinMember.roundId);
    const pinnedRead=await tasks.inspect(pinMember.taskId,{roundId:pinMember.roundId});
    assert.equal(pinnedRead.state,'completed','an older round keeps its own verdict');
    assert.equal(pinnedRead.result,'第一轮结果','a newer round never overwrites the pinned round result');
    assert.equal((await tasks.inspect(pinMember.taskId)).state,'running','the latest round is still its own read');
    assert.equal((await tasks.batchWaitPlan(pinned.batchId,'parent-batch-pin')).members[0].roundId,pinMember.roundId);

    // Progress time vs contact time: only real output moves progress.
    const progressTask=await tasks.create({id:randomUUID(),parentId:'parent-progress',projectPath:path.join(home,'progress-project'),model:'opencode::test',text:'progress'});
    const progressChild=(await tasks.inspect(progressTask.id)).childId,progressTurn=childTurn.get(progressChild);
    const deltaAt=new Date(Date.now()+5_000).toISOString();
    tasks.observe({type:'message.delta',threadId:progressChild,turnId:progressTurn,text:'working',createdAt:deltaAt});
    const live=await tasks.inspect(progressTask.id);
    assert.equal(live.lastProgressAt,deltaAt,'real output advances progress time');
    await new Promise(resolve=>setTimeout(resolve,12));
    const polled=await tasks.inspect(progressTask.id);
    await new Promise(resolve=>setTimeout(resolve,12));
    const polledAgain=await tasks.inspect(progressTask.id);
    assert.equal(polled.lastProgressAt,deltaAt);
    assert.equal(polledAgain.lastProgressAt,deltaAt,'pure status polling never advances progress time');
    assert(Date.parse(polledAgain.lastSeenAt)>Date.parse(live.lastSeenAt),'contact time does advance on observation');
    const summaryAt=new Date(Date.parse(deltaAt)+1_000).toISOString();
    tasks.observe({type:'reasoning.summary',threadId:progressChild,turnId:progressTurn,text:'thinking',createdAt:summaryAt});
    const afterContact=await tasks.inspect(progressTask.id);
    assert.equal(afterContact.lastActivityAt,summaryAt,'a reasoning summary is still activity evidence');
    assert.equal(afterContact.lastProgressAt,deltaAt,'but it is contact, not progress');
    tasks.observe({type:'tool.output',threadId:progressChild,turnId:progressTurn,text:'replay',replayed:true,createdAt:new Date(Date.parse(deltaAt)+9_000).toISOString()});
    assert.equal((await tasks.inspect(progressTask.id)).lastProgressAt,deltaAt,'replays are history, not new progress');

    // Validation covers the whole set before anything is written or submitted.
    const releaseAll=async()=>{
      pending.clear();
      const db=new DatabaseSync(file);
      const claims=db.prepare('SELECT taskId FROM directory_claims').all();
      db.close();
      for(const row of claims){
        const snapshot=await tasks.inspect(row.taskId);
        if(['completed','failed','interrupted'].includes(snapshot.state)||!snapshot.childId)continue;
        finish(snapshot.childId,'completed','cleanup');
        await tasks.inspect(row.taskId);
      }
    };
    await releaseAll();
    const invalidDb=new DatabaseSync(file);
    const claimsBefore=invalidDb.prepare('SELECT COUNT(*) AS c FROM directory_claims').get().c;
    const attemptsBefore=attempt;
    await assert.rejects(tasks.batchStart({id:'batch-invalid-1',parentId:'parent-batch-invalid',projectPath:path.join(home,'invalid-project'),tasks:[
      {model:'opencode::test',text:'ok'},{model:'',text:'no model'},
    ]}),/未选择模型/);
    await assert.rejects(tasks.batchStart({id:'batch-invalid-3',parentId:'parent-batch-invalid',projectPath:path.join(home,'invalid-project'),tasks:[
      {model:'opencode::test',text:'native'},{model:'opencode::test',text:'native 2',execution:'native-schedule'},
    ]}),/原生定时通道/);
    assert.equal(invalidDb.prepare('SELECT COUNT(*) AS c FROM directory_claims').get().c,claimsBefore,'a rejected member leaves no claim behind');
    assert.equal(invalidDb.prepare('SELECT COUNT(*) AS c FROM batches WHERE id LIKE ?').get('batch-invalid-%').c,0,'a rejected batch is never persisted');
    assert.equal(invalidDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE parentId=?').get('parent-batch-invalid').c,0,'no member task survives a rejected batch');
    invalidDb.close();
    assert.equal(attempt,attemptsBefore,'nothing is submitted for a rejected batch');
    await assert.rejects(tasks.batchStart({id:'batch-invalid-2',parentId:'parent-batch-invalid',projectPath:path.join(home,'invalid-project'),tasks:[]}),/至少需要一个成员/);

    // Compactness under realistic body sizes: four members with ~900-char
    // results still produce one short callback body whose conclusions
    // preserve missing checks within the 1200-char wake budget. The
    // full results stay in the persisted receipt (asserted above via the
    // snapshot members) and are read on demand.
    const sentBeforeCompact=sent.length;
    const compactBatch=await tasks.batchStart({id:'batch-compact-1',parentId:'parent-batch',projectPath:project,wakeOn:'all',tasks:[
      {model:'opencode::test',text:'compact 1',name:'甲'},{model:'opencode::test',text:'compact 2',name:'乙'},
      {model:'opencode::test',text:'compact 3',name:'丙'},{model:'opencode::test',text:'compact 4',name:'丁'},
    ]});
    for(const member of compactBatch.members){
      const child=(await tasks.inspect(member.taskId)).childId;
      finish(child,'completed','长证据细节'.repeat(180));
      await tasks.inspect(member.taskId);
    }
    await queue.tick();
    const compactWakes=sent.slice(sentBeforeCompact).map(entry=>{try{return JSON.parse(entry.text);}catch{return undefined;}}).filter(parsed=>parsed&&Object.values(parsed.status||{}).some(value=>typeof value==='string'&&value.startsWith('#1 甲·completed')));
    assert.equal(compactWakes.length,1,'the long-result batch still wakes exactly once');
    const compactBody=Object.values(compactWakes[0].status)[0];
    assert.ok(compactBody.length<=1200,`compact batch body stays short (got ${compactBody.length} chars for 4x900-char results)`);
    assert.match(compactBody,/#1 甲·completed\[未报验证\]：长证据细节/);
    assert.match(compactBody,/#4 丁·completed\[未报验证\]：长证据细节/);
    assert.equal((compactBody.match(/\[未报验证\]/g)||[]).length,4);
    assert.ok(compactBody.split('\n').every(line=>line.length>=200&&line.length<=250),'a missing check gets a bounded evidence excerpt');

    // A workstream identifies the same owner across otherwise independent batches.
    const ownerProject=path.join(home,'owner-project');
    const ownerBatch={parentId:'parent-owner',projectPath:ownerProject};
    const createOwner={...ownerBatch,id:'batch-owner-1',tasks:[{workstream:'desktop/rune',model:'opencode::test',text:'完成 Rune 的定位、实现和自验'}]};
    const original=(await tasks.batchStart(createOwner)).members[0];
    const ownerChild=(await tasks.inspect(original.taskId)).childId;
    const resumeOwner={...ownerBatch,id:'batch-owner-2',tasks:[{workstream:'desktop/rune',text:'修复验收发现的问题'}]};
    await assert.rejects(tasks.batchStart(resumeOwner),/仍在运行|状态未确认/);
    finish(ownerChild,'completed','first milestone');
    await tasks.inspect(original.taskId);
    const resumed=(await tasks.batchStart(resumeOwner)).members[0];
    assert.equal(resumed.taskId,original.taskId);
    assert.notEqual(resumed.roundId,original.roundId);
    assert.equal((await tasks.inspect(resumed.taskId)).childId,ownerChild);
    assert.equal((await tasks.batchStart(resumeOwner)).duplicate,true);
    assert.equal((await tasks.batchStart(createOwner)).duplicate,true);
    await assert.rejects(tasks.batchStart({...ownerBatch,id:'batch-owner-duplicate',tasks:[resumeOwner.tasks[0],resumeOwner.tasks[0]]}),/合并到一个成员/);
    const otherOwner=(await tasks.batchStart({...createOwner,id:'batch-owner-other',parentId:'parent-owner-other'})).members[0];
    assert.notEqual(otherOwner.taskId,original.taskId,'another parent does not inherit the owner');
    await releaseAll();

    // Batch capacity (Batch D): members are admitted one by one against the
    // live pool; the member that no longer fits is durably queued while the
    // admitted member of the same batch runs.
    const capProject=path.join(home,'cap-project');
    await tasks.batchStart({id:'batch-cap-1',parentId:'parent-cap',projectPath:capProject,tasks:[
      {model:'opencode::test',text:'cap 1'},{model:'opencode::test',text:'cap 2'},{model:'opencode::test',text:'cap 3'},
    ]});
    const capAttemptsBefore=attempt;
    const cap2=await tasks.batchStart({id:'batch-cap-2',parentId:'parent-cap',projectPath:capProject,tasks:[
      {model:'opencode::test',text:'cap 4'},{model:'opencode::test',text:'cap 5'},
    ]});
    assert.equal(cap2.members.length,2,'the whole batch is persisted even when a member queues');
    assert.notEqual(cap2.members[0].state,'queued','the member that still fits is admitted');
    assert.equal(cap2.members[1].state,'queued','the member beyond the limit queues');
    assert.match(cap2.members[1].queueReason,/perParentMax=4|perHarness\[opencode\]=4/);
    assert.equal(cap2.members[1].queuePosition,1);
    assert.equal(attempt,capAttemptsBefore+1,'only the admitted member was submitted');
    assert.equal(cap2.concurrency.queuedCount,1,'batch snapshot exposes the live queue');
    assert.ok(cap2.orchestrationMetrics,'batch snapshot exposes orchestration metrics');
    console.log('cross-harness batch dispatch, barrier receipt, ack versions and progress time: ok');
  }finally{await tasks.close();await queue.close();rmSync(home,{recursive:true,force:true});}
}

// Route-level contract for the batch endpoints: one durable batch, a fixed
// round per member, the batch wait cursor, version-checked acknowledgement, and
// unchanged legacy single-task waiting/status behaviour.
{
  const Fastify=(await import('fastify')).default;
  const {registerCrossHarnessTaskRoutes}=await import('../src/routes/crossHarnessTasks.ts');
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-batch-route-')),file=path.join(home,'tasks.sqlite'),project=path.join(home,'project');
  const receipts=new Map(),events=new Map(),turns=new Map(),attempts={count:0};
  const port={
    submit:async command=>{
      const child=command.threadId||`route-child-${++attempts.count}`,turnId=`route-turn-${attempts.count}`;
      turns.set(child,turnId);
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      events.set(child,[{type:'turn.started',threadId:child,turnId,requestId:command.requestId,createdAt:new Date(Date.now()+1).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),
    requestThread:()=>undefined,
    events:async id=>events.get(id)||[],
    running:()=>false,
    allowsUnattributedStart:()=>false,
    interrupt:async()=>{},
    relate:()=>{},
  };
  const finish=(child,status,text)=>events.get(child).push(
    {type:'message.delta',threadId:child,turnId:turns.get(child),itemId:'answer',text,textComplete:true,createdAt:new Date(Date.now()+2).toISOString()},
    {type:'turn.completed',threadId:child,turnId:turns.get(child),status,createdAt:new Date(Date.now()+3).toISOString()});
  const tasks=new CrossHarnessTasks(file,port);
  const listeners=new Set();
  const app=Fastify();
  registerCrossHarnessTaskRoutes(app,{
    tasks,
    store:{readAgentMeta:()=>undefined},
    hub:{subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},publish(event){for(const listener of [...listeners])listener(event);}},
    managedThread:async id=>({id,projectPath:project}),
    assertProjectAccess:async projectPath=>projectPath,
    subagentRoles:{resolve:async()=>undefined},
    observeCrossTasks:()=>{},
    assertCrossHarnessLocal:()=>{},
    assertAssistantLocal:()=>{},
  });
  const get=url=>app.inject({method:'GET',url});
  const post=(url,payload)=>app.inject({method:'POST',url,payload});
  try{
    const batchBody={id:'route-batch-1',parentId:'route-parent',wakeOn:'all',delivery:'callback',tasks:[
      {model:'opencode::test',text:'route 成员 A'},{model:'opencode::test',text:'route 成员 B'},
    ]};
    const created=await post('/api/cross-harness/tasks/batch',batchBody);
    assert.equal(created.statusCode,202,created.body);
    const batch=created.json();
    assert.equal(batch.batchId,'route-batch-1');
    assert.equal(batch.parentId,'route-parent');
    assert.equal(batch.wakeOn,'all');assert.equal(batch.delivery,'callback');
    assert.deepEqual(batch.members.map(row=>row.ordinal),[0,1]);
    const replayed=(await post('/api/cross-harness/tasks/batch',batchBody)).json();
    assert.equal(replayed.duplicate,true,'a replayed batch request returns the same batch');
    assert.equal(attempts.count,2,'a replayed batch request dispatches nothing again');
    const conflict=await post('/api/cross-harness/tasks/batch',{...batchBody,tasks:[{model:'opencode::test',text:'route 成员 A'}]});
    assert.equal(conflict.statusCode,500);
    assert.match(conflict.json().message,/批次 clientRequestId 已用于其他派发参数/,'different parameters on the same handle are a conflict');

    const children=[];
    for(const member of batch.members)children.push((await tasks.inspect(member.taskId)).childId);
    finish(children[0],'completed','route A done');
    await tasks.inspect(batch.members[0].taskId);
    let snapshotResponse=await get('/api/cross-harness/tasks/batches/route-batch-1?parentId=route-parent');
    assert.equal(snapshotResponse.statusCode,200);
    assert.equal(snapshotResponse.json().batch.receipt,undefined,'an open batch has no receipt yet');
    finish(children[1],'error','route B failed');
    await tasks.inspect(batch.members[1].taskId);

    snapshotResponse=await get('/api/cross-harness/tasks/batches/route-batch-1?parentId=route-parent');
    const snapshot=snapshotResponse.json().batch;
    assert.equal(snapshot.members.length,2);
    assert.ok(snapshot.receipt,'the closed batch exposes one logical receipt');
    assert.equal(snapshot.receipt.state,'failed');
    assert.deepEqual(snapshot.receipt.members.map(row=>row.state),['completed','failed']);

    const receiptId=snapshot.receipt.receiptId,version=snapshot.receipt.version;
    assert.equal((await get('/api/cross-harness/tasks/unread?parentId=route-parent')).json().unreadNotifications.length,2,'both member rounds are unread receipts before the acknowledgement');
    const wrongVersion=await post('/api/cross-harness/tasks/ack',{parentId:'route-parent',receiptId,version:'stale'});
    assert.equal(wrongVersion.statusCode,500);assert.match(wrongVersion.json().message,/回执版本已更新/);
    assert.equal((await get('/api/cross-harness/tasks/unread?parentId=route-parent')).json().unreadNotifications.length,2,'a refused acknowledgement claims nothing');
    const acked=await post('/api/cross-harness/tasks/ack',{parentId:'route-parent',receiptId,version});
    assert.equal(acked.statusCode,200,acked.body);
    assert.equal(acked.json().alreadyAcked,false);
    assert.equal(acked.json().consumed,2,'the batch acknowledgement settles both member versions it stands for');
    const repeatAck=await post('/api/cross-harness/tasks/ack',{parentId:'route-parent',receiptId,version});
    assert.equal(repeatAck.json().alreadyAcked,true,'repeating the acknowledgement is idempotent');
    assert.equal((await get('/api/cross-harness/tasks/unread?parentId=route-parent')).json().unreadNotifications.length,0,'the acknowledged receipt leaves nothing unread');

    // Another parent can neither read nor acknowledge this batch.
    assert.equal((await get('/api/cross-harness/tasks/batches/route-batch-1?parentId=other-parent')).statusCode,500);
    assert.equal((await post('/api/cross-harness/tasks/ack',{parentId:'other-parent',receiptId,version})).statusCode,500);

    const waitResponse=await get('/api/cross-harness/tasks/wait?batchId=route-batch-1&parentId=route-parent&timeoutMs=1&mode=all');
    assert.equal(waitResponse.statusCode,200,waitResponse.body);
    const waited=waitResponse.json();
    assert.equal(waited.batchId,'route-batch-1');assert.equal(waited.mode,'all');
    assert.equal(waited.tasks.length,2);
    assert.deepEqual(waited.pending,[],'every member is terminal');
    assert.deepEqual(waited.blocked,[]);
    assert.equal(waited.members.every(member=>member.terminal&&member.delivered),true);
    assert.equal(typeof waited.cursor,'string');
    assert.equal(waited.receipt&&waited.receipt.receiptId,receiptId,'a batch wait reports the same logical receipt');
    assert.deepEqual(waited.tasks.map(row=>row.id),batch.members.map(row=>row.taskId),'members are returned in dispatch order');

    // A continuation cursor carries what was already handed over, so 'any'
    // again has nothing new to deliver instead of re-reading the same members.
    const continued=await get(`/api/cross-harness/tasks/wait?batchId=route-batch-1&parentId=route-parent&timeoutMs=1&mode=any&cursor=${encodeURIComponent(waited.cursor)}`);
    assert.equal(continued.statusCode,200,continued.body);
    assert.deepEqual(continued.json().pending,[],'a continuation wait has no undelivered member left');
    assert.equal((await get(`/api/cross-harness/tasks/wait?batchId=route-batch-1&parentId=route-parent&timeoutMs=1&cursor=not-a-cursor`)).statusCode,500,'an invalid cursor is refused');

    // Legacy single-task routes keep working unchanged.
    const single=await tasks.create({id:randomUUID(),parentId:'route-parent',projectPath:path.join(home,'single'),model:'opencode::test',text:'legacy single'});
    const legacyWait=await get(`/api/cross-harness/tasks/wait?parentId=route-parent&taskIds=${single.id}&timeoutMs=1`);
    assert.equal(legacyWait.statusCode,200,legacyWait.body);
    assert.equal(legacyWait.json().mode,'any','the legacy batch wait still defaults to any');
    assert.equal(legacyWait.json().tasks.length,1);
    const legacyStatus=await get(`/api/cross-harness/tasks/${single.id}?parentId=route-parent`);
    assert.equal(legacyStatus.statusCode,200);
    assert.equal(legacyStatus.json().task.id,single.id);
    assert.equal((await get(`/api/cross-harness/tasks/wait?batchId=route-batch-1&taskIds=${single.id}&parentId=route-parent&timeoutMs=1`)).statusCode,500,'batchId and taskIds stay mutually exclusive');
    // P1 query budget on the HTTP routes: detail=compact is opt-in, the
    // historical default (no detail) stays a full read for old callers, and
    // an explicit knownVersion answers short when the version is unchanged.
    const budgetTask=await tasks.create({id:randomUUID(),parentId:'route-parent',projectPath:path.join(home,'budget'),model:'opencode::test',text:'budget task'});
    let budgetChild=(await tasks.inspect(budgetTask.id)).childId;
    for(let tries=0;!budgetChild&&tries<20;tries++){await new Promise(resolve=>setTimeout(resolve,10));budgetChild=(await tasks.inspect(budgetTask.id)).childId;}
    assert.ok(budgetChild,'budget task child is bound');
    const longText=`结论完成。${'细节。'.repeat(120)} server/src/routes/crossHarnessTasks.ts:42 https://example.test/spec`;
    finish(budgetChild,'completed',longText);
    await tasks.inspect(budgetTask.id);
    const compactStatus=(await get(`/api/cross-harness/tasks/${budgetTask.id}?parentId=route-parent&consume=0&detail=compact`)).json();
    assert.equal(compactStatus.task.detail,'compact');
    assert.equal(compactStatus.task.result,undefined,'compact status drops the full result');
    assert.ok([...compactStatus.task.resultSummary].length<=250,'compact conclusion is capped at about 250 chars');
    assert.ok(compactStatus.task.files.some(file=>file.includes('crossHarnessTasks.ts')),'compact status carries capped file refs');
    assert.ok(compactStatus.task.version,'compact status carries the result version for knownVersion probes');
    const fullStatus=(await get(`/api/cross-harness/tasks/${budgetTask.id}?parentId=route-parent&consume=0`)).json();
    assert.equal(fullStatus.task.result,longText,'omitting detail keeps the historical full read for old callers');
    const unchangedStatus=(await get(`/api/cross-harness/tasks/${budgetTask.id}?parentId=route-parent&knownVersion=${compactStatus.task.version}`)).json();
    assert.equal(unchangedStatus.unchanged,true,'knownVersion unchanged answers short');
    assert.equal(unchangedStatus.task.result,undefined);assert.equal(unchangedStatus.task.resultSummary,undefined,'the short response carries no result body');
    const snapshotCompact=(await get('/api/cross-harness/tasks/batches/route-batch-1?parentId=route-parent&detail=compact')).json().batch;
    assert.equal(snapshotCompact.members[0].result,undefined,'compact batch snapshot drops member result text');
    assert.equal(typeof snapshotCompact.members[0].resultSummary,'string');
    const snapshotShort=(await get(`/api/cross-harness/tasks/batches/route-batch-1?parentId=route-parent&knownVersion=${version}`)).json();
    assert.equal(snapshotShort.unchanged,true,'batch knownVersion against the receipt version answers short');
    assert.equal(snapshotShort.batch.members[0].result,undefined);
    // P0 anti-spin: same parent + fixed round, two consecutive deadline
    // timeouts still returning running attach stop-polling guidance.
    const spinTask=await tasks.create({id:randomUUID(),parentId:'route-parent',projectPath:path.join(home,'spin'),model:'opencode::test',text:'spin task'});
    let spinChild=(await tasks.inspect(spinTask.id)).childId;
    for(let tries=0;!spinChild&&tries<20;tries++){await new Promise(resolve=>setTimeout(resolve,10));spinChild=(await tasks.inspect(spinTask.id)).childId;}
    assert.ok(spinChild,'spin task child is bound');
    const firstSpin=(await get(`/api/cross-harness/tasks/${spinTask.id}/wait?parentId=route-parent&timeoutMs=1&consume=0`)).json();
    assert.equal(firstSpin.waitGuidance,undefined,'the first running timeout does not warn yet');
    const secondSpin=(await get(`/api/cross-harness/tasks/${spinTask.id}/wait?parentId=route-parent&timeoutMs=1&consume=0`)).json();
    assert.equal(secondSpin.waitGuidance.action,'stop_polling','the second consecutive running timeout attaches stop-polling guidance');
    assert.match(secondSpin.waitGuidance.message,/停止.*轮询/);
    assert.equal(secondSpin.task.waitGuidance.action,'stop_polling','guidance rides on the task as well as the top level');
    finish(spinChild,'completed','spin done');
    const settledSpin=(await get(`/api/cross-harness/tasks/${spinTask.id}/wait?parentId=route-parent&timeoutMs=1&consume=0`)).json();
    assert.equal(settledSpin.task.state,'completed');
    assert.equal(settledSpin.waitGuidance,undefined,'a terminal outcome resets the anti-spin streak');
    // Wait-only batch: no callback push exists, so the guidance must keep
    // the durable unread receipt instead of telling the parent to drop it.
    const waitOnly=await post('/api/cross-harness/tasks/batch',{id:'route-batch-waitonly',parentId:'route-parent',wakeOn:'all',delivery:'wait',tasks:[{model:'opencode::test',text:'wait only member'}]});
    assert.equal(waitOnly.statusCode,202,waitOnly.body);
    const waitOnlyBatch=waitOnly.json();
    for(let tries=0;tries<50;tries++){const memberState=(await tasks.inspect(waitOnlyBatch.members[0].taskId)).state;if(memberState==='running')break;await new Promise(resolve=>setTimeout(resolve,10));}
    await get('/api/cross-harness/tasks/wait?batchId=route-batch-waitonly&parentId=route-parent&timeoutMs=1&mode=all&consume=0');
    const secondWaitOnly=(await get('/api/cross-harness/tasks/wait?batchId=route-batch-waitonly&parentId=route-parent&timeoutMs=1&mode=all&consume=0')).json();
    assert.equal(secondWaitOnly.members[0].waitGuidance.delivery,'wait-only');
    assert.match(secondWaitOnly.members[0].waitGuidance.message,/不会丢失/,'wait-only guidance preserves the durable receipt');
    // P2 wait metering: external waits record exactly once when they
    // actually blocked — running timeouts as active polls, completing
    // waits as blocked time, immediate terminal waits as nothing, and a
    // batch wait once per request rather than per member.
    const metricParent='metric-parent';
    const metricsOf=async()=> (await get(`/api/cross-harness/tasks/metrics?parentId=${metricParent}`)).json().orchestrationMetrics;
    const metricTask=await tasks.create({id:randomUUID(),parentId:metricParent,projectPath:path.join(home,'metric'),model:'opencode::test',text:'metric task'});
    let metricChild=(await tasks.inspect(metricTask.id)).childId;
    for(let tries=0;tries<50;tries++){if(metricChild&&(await tasks.inspect(metricTask.id)).state==='running')break;await new Promise(resolve=>setTimeout(resolve,10));metricChild=(await tasks.inspect(metricTask.id)).childId;}
    assert.ok(metricChild&&(await tasks.inspect(metricTask.id)).state==='running','metric task is running');
    const beforeMetrics=await metricsOf();
    assert.equal(beforeMetrics.activePollCount,0);assert.equal(beforeMetrics.blockedWaitMs,0);
    await get(`/api/cross-harness/tasks/${metricTask.id}/wait?parentId=${metricParent}&timeoutMs=25&consume=0`);
    await get(`/api/cross-harness/tasks/${metricTask.id}/wait?parentId=${metricParent}&timeoutMs=25&consume=0`);
    const afterSpin=await metricsOf();
    assert.equal(afterSpin.activePollCount,2,'each external running-timeout wait counts once as an active poll');
    assert.ok(afterSpin.blockedWaitMs>=40,'spin waits carry their blocked duration');
    const metricTaskMetrics=(await get(`/api/cross-harness/tasks/metrics?parentId=${metricParent}&taskId=${metricTask.id}`)).json().orchestrationMetrics;
    assert.equal(metricTaskMetrics.activePollCount,2,'single-task waits record under the task scope');
    const pendingBlocked=get(`/api/cross-harness/tasks/${metricTask.id}/wait?parentId=${metricParent}&timeoutMs=80&consume=0`);
    await new Promise(resolve=>setTimeout(resolve,10));
    finish(metricChild,'completed','metric done');
    assert.equal((await pendingBlocked).json().task.state,'completed');
    const afterBlocked=await metricsOf();
    assert.equal(afterBlocked.activePollCount,2,'a completing blocked wait is not an active poll');
    assert.ok(afterBlocked.blockedWaitMs>afterSpin.blockedWaitMs,'blocked wait duration accumulates');
    await get(`/api/cross-harness/tasks/${metricTask.id}/wait?parentId=${metricParent}&timeoutMs=25&consume=0`);
    const afterImmediate=await metricsOf();
    assert.equal(afterImmediate.activePollCount,2);assert.equal(afterImmediate.blockedWaitMs,afterBlocked.blockedWaitMs,'an already-terminal immediate wait records nothing');
    const metricBatch=await post('/api/cross-harness/tasks/batch',{id:'route-batch-metric',parentId:metricParent,wakeOn:'all',delivery:'callback',tasks:[{model:'opencode::test',text:'metric member A'},{model:'opencode::test',text:'metric member B'}]});
    assert.equal(metricBatch.statusCode,202,metricBatch.body);
    const metricBatchBody=metricBatch.json();
    for(let tries=0;tries<50;tries++){const states=await Promise.all(metricBatchBody.members.map(member=>tasks.inspect(member.taskId).then(task=>task.state)));if(states.every(state=>state==='running'))break;await new Promise(resolve=>setTimeout(resolve,10));}
    await get(`/api/cross-harness/tasks/wait?batchId=route-batch-metric&parentId=${metricParent}&timeoutMs=25&mode=all&consume=0`);
    const afterBatch=await metricsOf();
    assert.equal(afterBatch.activePollCount,3,'a batch spin wait counts once per request, not per member');
    console.log('cross-harness batch routes, wait cursor and acknowledgement: ok');
  }finally{await app.close();await tasks.close();rmSync(home,{recursive:true,force:true});}
}

// Urgent parent wake (P0): ordinary failures park in the durable inbox
// while the parent runs; only a fatal (escalated, unrecoverable) failure,
// an approval block, or a write lease conflict may reach the callback lane
// immediately — the queue holds every wake until idle. Blocked
// notices are one per episode, suppressed once the block lifts, and never
// stamp the round's real delivery state.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-urgent-')),file=path.join(home,'tasks.sqlite');
  const receipts=new Map(),events=new Map(),childTurn=new Map(),pending=new Map(),notifications=[],suppressed=[],published=[];
  let attempt=0;
  const heldLeases=new Map();
  const writeLeases={
    acquire:({holderTaskId,holderLabel,path:leasePath})=>{
      const held=heldLeases.get(leasePath);
      if(held&&held.holderTaskId!==holderTaskId)return {acquired:false,conflict:{holderTaskId:held.holderTaskId,holderLabel:held.holderLabel,path:leasePath}};
      const lease={leaseId:`lease-${holderTaskId}-${leasePath}`,holderTaskId,path:leasePath};
      heldLeases.set(leasePath,{...lease,holderLabel:holderLabel||holderTaskId});
      return {acquired:true,lease,renewed:false};
    },
    release:(leaseId,holderTaskId)=>{for(const [key,held] of heldLeases)if(held.leaseId===leaseId&&held.holderTaskId===holderTaskId)heldLeases.delete(key);},
    releaseByHolder:holderTaskId=>{for(const [key,held] of heldLeases)if(held.holderTaskId===holderTaskId)heldLeases.delete(key);},
  };
  const port={
    submit:async command=>{
      attempt++;
      const child=command.threadId||`urgent-child-${attempt}`,turnId=`urgent-turn-${attempt}`;
      childTurn.set(child,turnId);
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      events.set(child,[{type:'turn.started',threadId:child,turnId,requestId:command.requestId,createdAt:new Date(Date.now()+1).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),
    requestThread:()=>undefined,
    events:async id=>events.get(id)||[],
    running:()=>false,
    allowsUnattributedStart:()=>false,
    interrupt:async()=>{},
    relate:()=>{},
    pendingApprovals:child=>pending.get(child)||0,
    parentActive:()=>'running',
    publishEvent:event=>published.push(event),
    notifyParent:async completion=>{notifications.push(completion);},
    suppressNotification:(id,threadId)=>suppressed.push([id,threadId]),
    writeLeases,
  };
  const tasks=new CrossHarnessTasks(file,port);
  try{
    const project=path.join(home,'urgent-project');mkdirSync(project,{recursive:true});
    const finishFailed=(child,message)=>{
      events.get(child).push(
        {type:'error',threadId:child,turnId:childTurn.get(child),message,createdAt:new Date(Date.now()+2).toISOString()},
        {type:'turn.completed',threadId:child,turnId:childTurn.get(child),status:'failed',createdAt:new Date(Date.now()+3).toISOString()});
    };
    const finishCompleted=(child,text)=>{
      events.get(child).push(
        {type:'message.delta',threadId:child,turnId:childTurn.get(child),itemId:'answer',text,textComplete:true,createdAt:new Date(Date.now()+2).toISOString()},
        {type:'turn.completed',threadId:child,turnId:childTurn.get(child),status:'completed',createdAt:new Date(Date.now()+3).toISOString()});
    };
    // Ordinary failure while the parent runs: inbox only, no callback.
    const ordinary=await tasks.create({id:randomUUID(),parentId:'parent-run',projectPath:project,model:'opencode::test',text:'ordinary failure'});
    finishFailed(ordinary.childId,'流式正文与最终结果不一致');
    const ordinaryView=await tasks.inspect(ordinary.id);
    assert.equal(ordinaryView.state,'failed');
    assert.equal(ordinaryView.parentNotification.state,'pending','ordinary failure parks in the durable inbox while the parent runs');
    assert.equal(notifications.filter(n=>n.taskId===ordinary.id).length,0,'ordinary failure never reaches the wake lane early');
    // Fatal failure (escalated permission error): immediate urgent callback,
    // exactly once across repeated inspects.
    const fatal=await tasks.create({id:randomUUID(),parentId:'parent-run',projectPath:project,model:'opencode::test',text:'fatal failure'});
    finishFailed(fatal.childId,'permission denied: approval required');
    const fatalView=await tasks.inspect(fatal.id);
    assert.equal(fatalView.state,'failed');
    const fatalNotices=()=>notifications.filter(n=>n.taskId===fatal.id);
    assert.equal(fatalNotices().length,1,'fatal failure reaches the callback lane while the parent runs');
    assert.equal(fatalNotices()[0].urgency,'urgent');
    assert.equal(fatalNotices()[0].state,'failed');
    await tasks.inspect(fatal.id);
    assert.equal(fatalNotices().length,1,'repeated reads never repeat the fatal wake');
    // Approval block on a single (non-batch) task: one urgent notice per
    // episode, gate-suppressed and lane-suppressed once approval clears,
    // then re-noticed when the task blocks again.
    const approval=await tasks.create({id:randomUUID(),parentId:'parent-approval',projectPath:project,model:'opencode::test',text:'approval block'});
    pending.set(approval.childId,1);
    assert.equal((await tasks.inspect(approval.id)).state,'waiting_approval');
    const approvalNotices=()=>notifications.filter(n=>n.taskId===approval.id&&n.state==='waiting_approval');
    assert.equal(approvalNotices().length,1,'a single blocked task notifies its parent, not only batches');
    assert.equal(approvalNotices()[0].urgency,'urgent');
    const approvalNoticeId=approvalNotices()[0].id;
    assert.equal(await tasks.shouldDeliverNotification(approvalNoticeId),true,'the notice delivers while approval is pending');
    await tasks.inspect(approval.id);
    assert.equal(approvalNotices().length,1,'repeated reads never repeat the approval notice');
    pending.set(approval.childId,0);
    assert.equal((await tasks.inspect(approval.id)).state,'running');
    assert.equal(await tasks.shouldDeliverNotification(approvalNoticeId),false,'a cleared approval block suppresses its stale notice');
    assert.ok(suppressed.some(([id])=>id===approvalNoticeId),'clearing the block suppresses the queued notice lane entry');
    pending.set(approval.childId,1);
    await tasks.inspect(approval.id);
    assert.equal(approvalNotices().length,2,'a later approval block of the same round notifies again');
    pending.set(approval.childId,0);
    await tasks.inspect(approval.id);
    // The blocked episode never stamped the round's real delivery state.
    const approvalDb=new DatabaseSync(file);
    const approvalRound=approvalDb.prepare('SELECT deliveredAt,deliveryUncertainAt,resultVersion FROM rounds WHERE taskId=?').get(approval.id);
    approvalDb.close();
    assert.equal(approvalRound.deliveredAt,null,'blocked notices must not mark the round delivered');
    assert.equal(approvalRound.deliveryUncertainAt,null);
    // Write lease conflict: the queued member raises one urgent notice,
    // promotion after the holder finishes lifts it without a second wake.
    const leaseBatch=await tasks.batchStart({id:'batch-lease-urgent-1',parentId:'parent-lease',projectPath:project,delivery:'callback',wakeOn:'all',tasks:[
      {model:'opencode::test',text:'holder member',accessMode:'write',writablePaths:[project]},
      {model:'opencode::test',text:'blocked member',accessMode:'write',writablePaths:[project]},
    ]});
    const leaseNotices=()=>notifications.filter(n=>n.state==='lease_conflict');
    assert.equal(leaseNotices().length,1,'the lease-blocked member raises exactly one urgent notice');
    assert.equal(leaseNotices()[0].urgency,'urgent');
    assert.match(leaseNotices()[0].error,/写租约冲突/);
    assert.equal(leaseNotices()[0].taskId,leaseBatch.members[1].taskId);
    const leaseNoticeId=leaseNotices()[0].id;
    assert.equal(leaseBatch.members[1].queueReason.startsWith('写租约冲突'),true);
    assert.equal(await tasks.shouldDeliverNotification(leaseNoticeId),true,'the notice delivers while the member waits on the lease');
    await tasks.batchSnapshot(leaseBatch.batchId,'parent-lease');
    await tasks.inspect(leaseBatch.members[1].taskId);
    assert.equal(leaseNotices().length,1,'snapshot/inspect repeats never repeat the lease notice');
    const holderChild=(await tasks.inspect(leaseBatch.members[0].taskId)).childId;
    finishCompleted(holderChild,'holder done');
    await tasks.inspect(leaseBatch.members[0].taskId);
    let promoted;
    for(let tries=0;tries<50;tries++){promoted=await tasks.inspect(leaseBatch.members[1].taskId);if(promoted.state==='running')break;await new Promise(resolve=>setTimeout(resolve,20));}
    assert.equal(promoted.state,'running','promotion runs the blocked member once the holder releases the path');
    assert.equal(await tasks.shouldDeliverNotification(leaseNoticeId),false,'a promoted member suppresses its stale lease notice');
    assert.equal(leaseNotices().length,1);
    // A batch receipt carrying one fatal member failure is urgent as a
    // whole; the completed sibling gets no wake of its own (wakeOn all).
    const fatalBatch=await tasks.batchStart({id:'batch-fatal-1',parentId:'parent-run',projectPath:project,wakeOn:'all',tasks:[
      {model:'opencode::test',text:'fatal batch ok'},{model:'opencode::test',text:'fatal batch bad'},
    ]});
    assert.equal(fatalBatch.delivery,'passive_then_barrier');
    const okChild=(await tasks.inspect(fatalBatch.members[0].taskId)).childId;
    finishCompleted(okChild,'batch sibling done');
    await tasks.inspect(fatalBatch.members[0].taskId);
    assert.equal(notifications.filter(n=>n.model==='batch').length,0,'no receipt before the fixed set is terminal');
    assert.match((await tasks.takeParentProgress('parent-run')).join('\n'),/1\/2·完成/);
    assert.deepEqual((await tasks.takeParentProgress('parent-run')),[],'five repeated tool calls cannot re-emit a receipt');
    assert.deepEqual(await tasks.takeParentProgress('other-parent'),[]);
    const badChild=(await tasks.inspect(fatalBatch.members[1].taskId)).childId;
    finishFailed(badChild,'permission denied: write rejected by policy');
    await tasks.inspect(fatalBatch.members[1].taskId);
    const batchNotices=()=>notifications.filter(n=>n.model==='batch');
    assert.equal(batchNotices().length,0,'busy parent receives no automatic turn, even on a fatal batch failure');
    assert.match((await tasks.takeParentProgress('parent-run')).join('\n'),/2\/2·失败/);
    port.parentActive=()=>false;
    await tasks.inspect(fatalBatch.members[1].taskId);
    assert.equal(batchNotices().length,1,'the barrier receipt wakes exactly once');
    assert.equal(batchNotices()[0].urgency,'urgent','a receipt with a fatal member failure is urgent');
    assert.equal(batchNotices()[0].taskId,'batch-fatal-1');
    assert.equal(notifications.filter(n=>n.taskId===fatalBatch.members[0].taskId).length,0,'wakeOn all keeps the completed sibling silent');
    await tasks.inspect(fatalBatch.members[1].taskId);
    assert.equal(batchNotices().length,1,'repeated reads never repeat the batch wake');
    console.log('cross-harness urgent parent wake, blocked notices and lease conflicts: ok');
  }finally{await tasks.close();rmSync(home,{recursive:true,force:true});}
}
