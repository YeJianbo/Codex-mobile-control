import assert from 'node:assert/strict';
import {mkdtempSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {CrossHarnessTasks,completionResultVersion,completionNotificationId} from '../dist/services/crossHarnessTasks.js';
import {FollowupQueue} from '../dist/services/followupQueue.js';
import {SubmissionFailure} from '../dist/services/submissionErrors.js';
import {AgentSessions} from '../dist/services/agentSessions.js';
import {setPiRpcModuleForTest,closeAllPiRpc} from '../dist/services/piRpc.js';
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
  tasks.close();
  reopened=new CrossHarnessTasks(file,{...port,receipt:async()=>undefined});
  const recoveredTask=await reopened.inspect(first.id);
  assert.equal(recoveredTask.state,'running','persisted request events must recover state when a receipt is missing');
  await assert.rejects(reopened.followup(first.id,{id:randomUUID(),text:'unsafe'}),/仍在运行/);
  assert.ok(relations.some(([parent,child])=>parent==='parent-a'&&child===first.childId));
  reopened.close();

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

  const deferredInput={...slowInput,id:randomUUID(),text:'return durable receipt before native launch'};
  let beginDeferred,finishDeferred;
  const deferredStarted=new Promise(resolve=>{beginDeferred=resolve;});
  const deferred=new CrossHarnessTasks(path.join(root,'deferred.sqlite'),{...port,submit:async()=>{
    beginDeferred();await new Promise((_,reject)=>{finishDeferred=reject;});
  }});
  try{
    const admitted=await deferred.create(deferredInput,{acceptEarly:true});
    assert.equal(admitted.state,'starting');assert.equal(admitted.childId,null);
    assert.equal((await deferred.create(deferredInput,{acceptEarly:true})).id,admitted.id);
    assert.equal((await deferred.inspect(admitted.id)).state,'starting');
    await deferredStarted;finishDeferred(Error('Native launch rejected'));
    await new Promise(resolve=>setImmediate(resolve));
    const failed=await deferred.inspect(admitted.id);
    assert.equal(failed.state,'failed');assert.equal(failed.error,'Native launch rejected');
    assert.equal((await deferred.create(deferredInput,{acceptEarly:true})).state,'failed');
  }finally{deferred.close();}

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
  recovery.close();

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
  const concurrency=new CrossHarnessTasks(path.join(root,'concurrency.sqlite'),concurrencyPort);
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

    // Capacity limits (total 8 / parent 4 / harness 4) still hold, including unknown and waiting_approval.
    const capDir=path.join(root,'capacity-shared');
    const p1z1=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'zcode::test',text:'p1z1'});
    const p1z2=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'zcode::test',text:'p1z2'});
    const p1c1=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'codex::gpt-6-sol',text:'p1c1'});
    const p1c2=await concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'codex::gpt-6-sol',text:'p1c2'});
    await assert.rejects(concurrency.create({id:randomUUID(),parentId:'cap-p1',projectPath:capDir,model:'opencode::test',text:'p1-over'}),/父会话子任务已达并发上限/);
    const p2z1=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'zcode::test',text:'p2z1'});
    const p2z2=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'zcode::test',text:'p2z2'});
    await assert.rejects(concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'zcode::test',text:'zcode-over'}),/该 Harness 子任务已达并发上限/);
    const p2c1=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'codex::gpt-6-sol',text:'p2c1'});
    const p2c2=await concurrency.create({id:randomUUID(),parentId:'cap-p2',projectPath:capDir,model:'codex::gpt-6-sol',text:'p2c2'});
    await assert.rejects(concurrency.create({id:randomUUID(),parentId:'cap-p3',projectPath:capDir,model:'opencode::test',text:'total-over'}),/统一子任务已达并发上限/);
    // Mark one task waiting_approval and one unknown: both still occupy capacity.
    concurrencyPending.set(p1z1.childId,1);
    assert.equal((await concurrency.inspect(p1z1.id)).state,'waiting_approval');
    concurrencyRunning.delete(p2z1.childId);concurrencyConnected=false;
    assert.equal((await concurrency.inspect(p2z1.id)).state,'unknown');
    await assert.rejects(concurrency.create({id:randomUUID(),parentId:'cap-p3',projectPath:capDir,model:'opencode::test',text:'still-full'}),/统一子任务已达并发上限/);
    concurrencyConnected=true;
    concurrencyPending.set(p1z1.childId,0);
    const p1z1Events=concurrencyHistory.get(p1z1.childId);
    p1z1Events.push({type:'turn.completed',threadId:p1z1.childId,turnId:p1z1Events.at(-1).turnId,status:'completed',createdAt:new Date(Date.now()+60).toISOString()});
    concurrencyRunning.delete(p1z1.childId);
    assert.equal((await concurrency.inspect(p1z1.id)).state,'completed');
    const p3o1=await concurrency.create({id:randomUUID(),parentId:'cap-p3',projectPath:capDir,model:'opencode::test',text:'slot-freed'});
    assert.equal(p3o1.state,'running');
    assert.ok([p1z2,p1c1,p1c2,p2z2,p2c1,p2c2].every(t=>t.childId));
    for(const [child,events] of concurrencyHistory){if(concurrencyRunning.has(child)||child===p2z1.childId){const start=events.find(e=>e.type==='turn.started');if(!events.some(e=>e.type==='turn.completed'))events.push({type:'turn.completed',threadId:child,turnId:start.turnId,status:'completed',createdAt:new Date(Date.now()+120).toISOString()});concurrencyRunning.delete(child);}}
    for(const id of [p1z2.id,p1c1.id,p1c2.id,p2z1.id,p2z2.id,p2c1.id,p2c2.id,p3o1.id])await concurrency.inspect(id);
    assert.equal(claimCheckDb.prepare('SELECT COUNT(*) n FROM directory_claims').get().n,0);
    claimCheckDb.close();

    const rootDir=path.join(root,'nest-root');
    const rootWrite=await concurrency.create({id:randomUUID(),projectPath:rootDir,text:'root write',...common});
    const nestedWrite=await concurrency.create({id:randomUUID(),parentId:rootWrite.childId,projectPath:rootDir,text:'nested write',model:'zcode::test'});
    assert.equal(nestedWrite.state,'running','nested writes share their ancestor lease without blocking on the parent');
    await finishActive();
    const ancestorReadDir=path.join(root,'nest-read');
    const ancestorRead=await concurrency.create({id:randomUUID(),projectPath:ancestorReadDir,text:'ancestor read',accessMode:'read',...common});
    const nestedRead=await concurrency.create({id:randomUUID(),parentId:ancestorRead.childId,projectPath:ancestorReadDir,text:'nested read',accessMode:'read',model:'zcode::test'});
    assert.equal(nestedRead.state,'running','a read-only descendant may share an ancestor read claim');
    const level3=await concurrency.create({id:randomUUID(),parentId:nestedRead.childId,projectPath:path.join(root,'nest-l3'),text:'level 3',accessMode:'read',model:'zcode::test'});
    assert.equal(level3.state,'running','nesting up to depth three is allowed');
    await assert.rejects(concurrency.create({id:randomUUID(),parentId:level3.childId,projectPath:path.join(root,'nest-l4'),text:'level 4',accessMode:'read',model:'zcode::test'}),/深度上限/);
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
    }finally{migratedClaims.close();}
  }finally{concurrency.close();}
  console.log('cross-harness task isolation and recovery: ok');
}finally{tasks.close();reopened?.close();recovery?.close();failing?.close();legacy?.close();if(path.dirname(path.resolve(root))===path.resolve(tmpdir())&&path.basename(root).startsWith('cross-harness-test-'))rmSync(root,{recursive:true,force:true});}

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
  tasks0.close();
}

// Completion wakes the parent through its durable queue without polling from MCP.
{
  const home=mkdtempSync(path.join(tmpdir(),'cross-harness-wake-')),file=path.join(home,'tasks.sqlite');
  const saved=new Map(),sent=[],receipts=new Map(),events=new Map();
  let parentStatus='running',attempt=0,loseAcknowledgement=true,eventReads=0;
  const store={readFollowups:()=>[...saved.values()].map(v=>({...v})),writeFollowup:(id,value)=>saved.set(id,{...value}),writeFollowupOrder:()=>{},removeFollowup:id=>saved.delete(id)};
  const makeQueue=()=>new FollowupQueue(store,{canSteer:()=>false},async()=>parentStatus,async entry=>sent.push(entry));
  let queue=makeQueue();
  const port={
    submit:async c=>{
      attempt++;const child=c.threadId||'opencode-wake-child';
      receipts.set(c.requestId,{state:'accepted',threadId:child});
      events.set(child,[{type:'turn.started',threadId:child,turnId:'turn-'+attempt,requestId:c.requestId,createdAt:new Date(Date.now()+1).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),requestThread:()=>undefined,events:async id=>{eventReads++;return events.get(id)||[];},running:()=>true,
    allowsUnattributedStart:()=>false,interrupt:async()=>{},relate:()=>{},
    notifyParent:async c=>{
      queue.add({id:c.id,threadId:c.parentId,text:JSON.stringify(c),images:[],files:[]});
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
    tasks.close();queue.close();queue=makeQueue();tasks=new CrossHarnessTasks(file,port);tasks.start();
    await tasks.checkCompletions();
    const snapshots=await Promise.all([tasks.inspect(first.id),tasks.inspect(first.id)]);
    assert(snapshots.every(s=>s.parentNotification.state==='queued'));
    assert.equal(queue.list('parent-wake').length,1,'a lost queue acknowledgement is replayed with the same id');
    parentStatus='completed';await queue.tick();assert.equal(sent.length,1);
    assert.equal(sent[0].model,undefined);assert.equal(sent[0].effort,undefined);assert.equal(sent[0].permission,undefined,'retain parent native settings');
    await tasks.checkCompletions();await queue.tick();assert.equal(sent.length,1);
    await tasks.followup(first.id,{id:randomUUID(),text:'next'});finish('error');
    const failed=await tasks.inspect(first.id);assert.equal(failed.state,'failed');assert.equal(failed.parentNotification.state,'queued');
    parentStatus='interrupted';await queue.tick();assert.equal(sent.length,1,'an explicitly stopped parent must not restart automatically');
    assert.equal(queue.list('parent-wake')[0].status,'failed');
    // A later child round still gets its own notification even after the queue
    // was stopped, and does not erase the previous round's persisted receipt.
    assert.equal(new Set([...saved.keys()]).size,2);
    tasks.close();
    const db=new DatabaseSync(file);db.exec('UPDATE rounds SET notifyParent=0,parentNotifiedAt=NULL');db.close();
    tasks=new CrossHarnessTasks(file,port);tasks.start();await tasks.checkCompletions();
    assert.equal(saved.size,2,'legacy finished rounds are not replayed at startup');
    console.log('cross-harness parent wake queue, deduplication and recovery: ok');
  }finally{tasks.close();queue.close();rmSync(home,{recursive:true,force:true});}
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
    writeAgentMeta:(id,v)=>meta.set(id,structuredClone(v)),
    readFollowups:()=>followups.map(f=>({...f})),
    writeFollowup:(_id,v)=>{const idx=followups.findIndex(x=>x.id===v.id);if(idx>=0)followups[idx]={...v};else followups.push({...v});},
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
  let parentStatus='idle';
  const queue=new FollowupQueue(store,{canSteer:()=>false},async()=>parentStatus,async entry=>{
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
    queue.add({id:'cb-agy',threadId:agyParent,text:'<subagent_notification>done</subagent_notification>',images:[],files:[],sourcePublic:false});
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
    queue.add({id:'cb-pi',threadId:piParent,text:'<subagent_notification>pi done</subagent_notification>',images:[],files:[],sourcePublic:false});
    await queue.tick();await waitIdle(piParent);
    assert(StubPiClient.instances.some(c=>c.prompts.some(p=>p.includes('pi done'))),'ordinary Pi callback inherits saved full permission and runs prompt');
    assert.equal(meta.get(piParent).permission,'full');

    // 3. Explicit ask takes priority over saved meta.permission:'full' on Claude parent.
    await manager.handle({type:'thread.start',model:'claude::default',permission:'full',initialText:'claude parent'});
    const claudeParent=threads.at(-1).id;
    runs.at(-1).finish('done');await waitIdle(claudeParent);
    queue.add({id:'cb-claude-ask',threadId:claudeParent,text:'explicit ask',images:[],files:[],permission:'ask',sourcePublic:false});
    await queue.tick();runs.at(-1).finish('done');await waitIdle(claudeParent);
    const claudeRun=runs.at(-1);
    assert.equal(claudeRun.args[claudeRun.args.indexOf('--permission-mode')+1],'default','explicit ask overrides meta.permission');

    // 4. Restricted subagentPolicy overrides both meta.permission and explicit overrides.
    await manager.handle({type:'thread.start',model:'claude::default',permission:'full',subagentPolicy:{approval:'auto',writablePaths:['src'],canDelegate:false,maxDepth:1,depth:1,parentId:claudeParent,taskId:randomUUID()},initialText:'scoped subagent parent'});
    const scopedParent=threads.at(-1).id;
    runs.at(-1).finish('done');await waitIdle(scopedParent);
    meta.set(scopedParent,{...meta.get(scopedParent),permission:'full'});
    queue.add({id:'cb-scoped',threadId:scopedParent,text:'scoped notify',images:[],files:[],permission:'full',sourcePublic:false});
    await queue.tick();runs.at(-1).finish('done');await waitIdle(scopedParent);
    const scopedRun=runs.at(-1);
    assert.equal(scopedRun.args[scopedRun.args.indexOf('--permission-mode')+1],'default','scoped subagentPolicy forces ask and cannot be widened by meta or command permission');

    console.log('cross-harness real callback inheritance & policy precedence: ok');
  }finally{
    if(prevAgents===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGENTS;else process.env.CODEX_MOBILE_CONTROL_AGENTS=prevAgents;
    queue.close();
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
  const saved=new Map(),sent=[],receipts=new Map(),events=new Map();
  let parentStatus='running',attempt=0,sendMode='ok',guideCount=0;
  const store={
    readFollowups:()=>[...saved.values()].map(v=>({...v})),
    writeFollowup:(id,value)=>saved.set(id,{...value}),
    writeFollowupOrder:()=>{},
    removeFollowup:id=>saved.delete(id),
  };
  let tasks;
  const makeQueue=()=>new FollowupQueue(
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
      onInternalOutcome:(entry,outcome,error)=>{tasks?.recordDeliveryOutcome(entry.id,outcome,error,entry.text);},
    },
  );
  let queue=makeQueue();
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
      queue.add({id:c.id,threadId:c.parentId,text,images:[],files:[],sourcePublic:false,internal:'subagent-result'});
    },
    suppressNotification:(id,threadId)=>queue.suppressInternal(id,threadId),
  };
  tasks=new CrossHarnessTasks(file,port);
  try{
    // Case 1 & 2: internal inspect queues once; explicit parent consumption suppresses pending wakeup.
    const t1=await tasks.create({id:randomUUID(),parentId:'parent-consume',projectPath:path.join(home,'p1'),model:'opencode::test',text:'task-1'});
    events.get(t1.childId).push(
      {type:'message.delta',threadId:t1.childId,turnId:'turn-1',itemId:'m1',text:'8/8 passed',createdAt:new Date(Date.now()+2).toISOString()},
      {type:'turn.completed',threadId:t1.childId,turnId:'turn-1',status:'completed',createdAt:new Date(Date.now()+3).toISOString()},
    );
    const internalView=await tasks.inspect(t1.id);
    assert.equal(internalView.state,'completed');
    assert.equal(internalView.parentNotification.state,'queued','internal inspect must not mark parent consumed');
    assert.equal(saved.size,1);

    const consumedView=await tasks.inspect(t1.id,{consumeByParentId:'parent-consume'});
    assert.equal(consumedView.parentNotification.state,'consumed');
    assert.equal(saved.size,0,'explicit parent read must suppress queued callback');
    parentStatus='idle';
    // add() already consulted the guide once while the parent was busy; that
    // attempt declined and stayed queued. Consumption must not cause any
    // further wakeup attempt or delivery of the consumed version.
    const guideAttemptsBeforeConsume=guideCount;
    await queue.tick();
    await tasks.checkCompletions();
    await queue.tick();
    assert.equal(sent.length,0,'consumed result must not trigger delayed wakeup');
    assert.equal(guideCount,guideAttemptsBeforeConsume,'consumption must not cause further guide attempts');
    assert.equal(guideAttemptsBeforeConsume,1,'the queued result consulted the busy parent exactly once before consumption');

    // Case 3: same version dedupes; terminal error preserves result & delivers new version; stale/orphan ids blocked.
    const db1=new DatabaseSync(file);
    const round1=db1.prepare('SELECT id,notificationId FROM rounds WHERE taskId=?').get(t1.id);
    db1.close();
    assert.equal(tasks.shouldDeliverNotification(round1.notificationId),false,'consumed version cannot deliver');
    const orphanId='cross-result-'+'a'.repeat(64);
    assert.equal(tasks.shouldDeliverNotification(orphanId),false,'unknown cross-result key must not pass unconditionally');

    // Simulate a new result version on the same round (e.g. error with full result preserved).
    // Failures arrive as a bounded error event plus the failed terminal event;
    // turn.completed itself carries no error field in the gateway contract.
    // A busy parent defers add()'s immediate delivery into the queue (the guide
    // declines), keeping the new version queued for the controlled cases below.
    parentStatus='running';
    events.get(t1.childId).push({type:'error',threadId:t1.childId,turnId:'turn-1',message:'AGY流式正文与最终结果不一致',createdAt:new Date(Date.now()+3.5).toISOString()},
      {type:'turn.completed',threadId:t1.childId,turnId:'turn-1',status:'failed',createdAt:new Date(Date.now()+4).toISOString()});
    const newVersionView=await tasks.inspect(t1.id);
    assert.equal(newVersionView.state,'failed');
    assert.equal(newVersionView.error,'AGY流式正文与最终结果不一致');
    assert(newVersionView.result.includes('8/8 passed'),'terminal error must preserve available result');
    assert.equal(newVersionView.parentNotification.state,'queued','new result version must be queued for delivery');
    assert.equal(tasks.shouldDeliverNotification(round1.notificationId),false,'stale version id must be blocked after replacement');

    // Case 5: explicit not_started rejection recovers cleanly without losing callback.
    parentStatus='idle';
    sendMode='not_started';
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
    // Keep the parent busy so t2's notification also defers into the queue
    // instead of being delivered immediately by add().
    parentStatus='running';
    const t2=await tasks.create({id:randomUUID(),parentId:'parent-uncertain',projectPath:path.join(home,'p2'),model:'opencode::test',text:'task-2'});
    events.get(t2.childId).push(
      {type:'message.delta',threadId:t2.childId,turnId:'turn-2',itemId:'m2',text:'done-2',createdAt:new Date(Date.now()+5).toISOString()},
      {type:'turn.completed',threadId:t2.childId,turnId:'turn-2',status:'completed',createdAt:new Date(Date.now()+6).toISOString()},
    );
    await tasks.inspect(t2.id);
    const [inflight]=[...saved.values()].filter(e=>e.threadId==='parent-uncertain');
    assert(inflight);
    saved.set(inflight.id,{...inflight,status:'sending'});
    tasks.close();queue.close();
    queue=makeQueue();tasks=new CrossHarnessTasks(file,port);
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
    assert.equal(tasks.shouldDeliverNotification(completionNotificationId(t2.id,round2.id,v2)),false);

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

    console.log('cross-harness versioned dedupe, consumption receipt & uncertain recovery: ok');
  }finally{
    tasks.close();
    queue.close();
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
    tasks.close();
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
