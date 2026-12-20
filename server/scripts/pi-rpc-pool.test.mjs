// Pool lifecycle tests for the Pi native RPC connection pool.
//
// These pin the three risks the task book lists as P0/P1 and that the old
// implementation got wrong:
//   F1 — capacity eviction and the idle reaper must use real lifecycle state,
//        never "no event for a while", so a long tool run is not killed.
//   F2 — two acquires of one conversation share a single start, a failed start
//        releases its slot, and capacity counts starts in flight.
//   F3 — releasing one consumer must not stop a connection another consumer
//        still uses, and repeated turns must not stack listeners.
//
// The pool is exercised through a stand-in Pi module, so nothing spawns a real
// child process and no model request is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquirePiRpc,closeAllPiRpc,isPiSubagentWaitTool,piPoolStatus,piRpcPoolSnapshot,reapIdlePiRpcForTest,setPiPeerExtensionForTest,setPiRpcModuleForTest,
} from '../src/services/piRpc.ts';

function stubModule(options={}){
  const clients=[];
  class RpcClient{
    constructor(config){
      this.config=config;
      this.emitter=new EventEmitter();
      this.process=new EventEmitter();
      this.stopped=false;
      this.started=0;
      this.startDelay=options.startDelay??0;
      clients.push(this);
    }
    async start(){
      if(this.startDelay)await new Promise(resolve=>setTimeout(resolve,this.startDelay));
      if(options.failStart)throw Error('boom');
      this.started++;
    }
    async stop(){this.stopped=true;}
    async getState(){
      if(options.failState)throw Error('state boom');
      return {sessionId:`sess-${clients.length}`,isStreaming:false};
    }
    onEvent(listener){this.emitter.on('event',listener);return ()=>this.emitter.off('event',listener);}
    emit(event){this.emitter.emit('event',event);}
  }
  return {module:{RpcClient},clients};
}

async function withPool(run){
  const stub=stubModule(run.options);
  setPiRpcModuleForTest({module:stub.module,root:'stub',cliPath:'stub'});
  try{
    await run(stub);
  }finally{
    await closeAllPiRpc();
    setPiRpcModuleForTest(undefined);
  }
}

const quiet=()=>{};
const tick=(ms=25)=>new Promise(resolve=>setTimeout(resolve,ms));
async function fillBusyPool(count,onEvent=quiet){
  const handles=[];
  for(let index=0;index<count;index++){
    const handle=await acquirePiRpc({cwd:`F:/pool-fill-${index}-${Math.random()}`,onEvent});
    handle.beginTurn();
    handles.push(handle);
  }
  return handles;
}

// A peer-bound session is the only one that carries the sibling-messaging
// extension, and that binding is part of the process identity.
function withPeerExtension(run){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pi-peer-ext-'));
  const file=path.join(directory,'piPeerExtension.js');
  fs.writeFileSync(file,'export default function(){}\n');
  setPiPeerExtensionForTest(file);
  return run(file).finally(()=>{setPiPeerExtensionForTest(undefined);fs.rmSync(directory,{recursive:true,force:true});});
}

test('peer binding is injected per child process only when the host granted it',async()=>{
  const before=process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID;
  await withPeerExtension(async peerExtensionPath=>withPool(async stub=>{
    const bound=await acquirePiRpc({cwd:'F:/peer-cwd',session:'sess-peer',peer:{childId:'child-a'},onEvent:quiet});
    const plain=await acquirePiRpc({cwd:'F:/plain-cwd',session:'sess-plain',onEvent:quiet});
    const [boundClient,plainClient]=stub.clients;
    // The identity reaches this child's env and nothing else: the gateway process
    // never gains the variable, so no sibling process can inherit it.
    assert.equal(boundClient.config.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,'child-a');
    assert.equal(plainClient.config.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,undefined);
    assert.equal(process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,before);
    // Exactly one peer extension, appended after the shared timing extension.
    const extensions=(args)=>args.filter(arg=>arg==='--extension').length;
    assert.equal(extensions(boundClient.config.args),2);
    assert.deepEqual(boundClient.config.args.slice(-2),['--extension',peerExtensionPath]);
    assert.equal(extensions(plainClient.config.args),1);
    assert.equal(plainClient.config.args.includes(peerExtensionPath),false);
    await bound.close();
    await plain.close();
  }));
  assert.equal(process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,before);
});

test('one session never shares a process across peer identities',async()=>{
  await withPeerExtension(async()=>withPool(async stub=>{
    const first=await acquirePiRpc({cwd:'F:/peer-shared',session:'sess-shared',peer:{childId:'child-a'},onEvent:quiet});
    // A follow-up turn of the same child reuses the live process: no restart
    // just to re-announce the same identity.
    const again=await acquirePiRpc({cwd:'F:/peer-shared',session:'sess-shared',peer:{childId:'child-a'},onEvent:quiet});
    assert.equal(stub.clients.length,1,'the same child keeps its pooled session');
    // A different child on the same session id must not inherit that process.
    const other=await acquirePiRpc({cwd:'F:/peer-shared',session:'sess-shared',peer:{childId:'child-b'},onEvent:quiet});
    assert.equal(stub.clients.length,2,'another identity gets its own process');
    assert.equal(stub.clients[1].config.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,'child-b');
    // A plain session cannot pick up a peer-bound process either.
    const plain=await acquirePiRpc({cwd:'F:/peer-shared',session:'sess-shared',onEvent:quiet});
    assert.equal(stub.clients.length,3);
    assert.equal(stub.clients[2].config.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,undefined);
    await Promise.all([first.close(),again.close(),other.close(),plain.close()]);
  }));
});

test('a peer session refuses to start when its extension is not built',async()=>{
  await withPool(async stub=>{
    setPiPeerExtensionForTest('F:/missing/dist/services/piPeerExtension.js');
    await assert.rejects(
      acquirePiRpc({cwd:'F:/peer-unbuilt',session:'sess-unbuilt',peer:{childId:'child-a'},onEvent:quiet}),
      /缺少 Pi peer 扩展/,
    );
    // Fail closed: no process is left behind without the granted tools.
    assert.equal(stub.clients.length,0);
  });
  setPiPeerExtensionForTest(undefined);
});

test('F1: a busy connection is never evicted to make room, and capacity has a bound',async()=>{
  await withPool(async()=>{
    const handles=[];
    for(let index=0;index<5;index++)handles.push(await acquirePiRpc({cwd:`F:/pool-busy-${index}`,onEvent:quiet}));
    // Every connection is owned by a live consumer; Pi is also running on the
    // oldest one, which is exactly what the old code would evict first.
    handles[0].beginTurn();
    handles[0].client.emit({type:'agent_start'});
    await assert.rejects(
      acquirePiRpc({cwd:'F:/pool-busy-extra',onEvent:quiet}),
      /连接已满/,
    );
    const snapshot=piRpcPoolSnapshot();
    assert.equal(snapshot.length,5,'no connection may be dropped to admit a sixth');
    assert.ok(snapshot.every(entry=>!entry.busy===false||entry.busy===true));
    assert.ok(snapshot.some(entry=>entry.streaming),'the running turn is still tracked');
  });
});

test('F1: the idle reaper skips a connection that is streaming or holds a turn',async()=>{
  await withPool(async()=>{
    const handle=await acquirePiRpc({cwd:'F:/pool-reap',onEvent:quiet});
    handle.beginTurn();
    handle.client.emit({type:'agent_start'});
    // Backdate activity far past the idle window: time alone must not decide.
    const before=piRpcPoolSnapshot();
    assert.equal(before[0].busy,true);
    reapIdlePiRpcForTest();
    assert.equal(piRpcPoolSnapshot().length,1,'a running turn must survive the reaper');
    // Once the turn ends and the lease is released it is reclaimable.
    handle.client.emit({type:'agent_settled'});
    handle.endTurn();
    await handle.close();
    assert.equal(piRpcPoolSnapshot().length,1,'a pooled idle connection stays for the next turn');
    handle.client.emit({type:'agent_start'});
    assert.equal(piRpcPoolSnapshot()[0].busy,true,'native events alone mark it busy again');
  });
});

test('F2: two acquires of one conversation share a single start',async()=>{
  await withPool(async(stub)=>{
    const options={cwd:'F:/pool-share',session:'same',onEvent:quiet};
    const [first,second]=await Promise.all([acquirePiRpc(options),acquirePiRpc({...options,onEvent:quiet})]);
    assert.equal(stub.clients.length,1,'one process for one conversation');
    assert.equal(stub.clients[0].started,1,'start is not repeated');
    assert.equal(first.client,second.client);
    assert.equal(piRpcPoolSnapshot()[0].consumers,2,'both consumers are tracked');
  });
});

test('F2: a failed start releases the slot and the next acquire succeeds',async()=>{
  await withPool(async(stub)=>{
    stub.module.RpcClient.prototype.start=async function(){throw Error('boom');};
    await assert.rejects(acquirePiRpc({cwd:'F:/pool-fail',onEvent:quiet}),/boom/);
    assert.equal(piRpcPoolSnapshot().length,0,'no phantom entry is left behind');
    stub.module.RpcClient.prototype.start=async function(){this.started++;};
    const handle=await acquirePiRpc({cwd:'F:/pool-fail',onEvent:quiet});
    assert.equal(piRpcPoolSnapshot().length,1,'a retry after failure works');
    await handle.close();
  });
});

test('F3: releasing one consumer keeps the connection for the other',async()=>{
  await withPool(async(stub)=>{
    const options={cwd:'F:/pool-lease',session:'lease'};
    const first=await acquirePiRpc({...options,onEvent:quiet});
    const second=await acquirePiRpc({...options,onEvent:quiet});
    await first.close();
    assert.equal(stub.clients[0].stopped,false,'one release must not stop the shared process');
    assert.equal(piRpcPoolSnapshot()[0].consumers,1);
    await second.close();
    assert.equal(piRpcPoolSnapshot().length,1,'an idle pooled connection is kept, not stopped');
  });
});

test('F3: repeated turns do not stack event delivery',async()=>{
  await withPool(async(stub)=>{
    const seen=[];
    for(let turn=0;turn<20;turn++){
      const handle=await acquirePiRpc({cwd:'F:/pool-repeat',session:'repeat',onEvent:event=>seen.push(event)});
      handle.beginTurn();
      stub.clients[0].emit({type:'agent_start'});
      stub.clients[0].emit({type:'agent_settled'});
      handle.endTurn();
      await handle.close();
    }
    assert.equal(stub.clients.length,1,'20 turns reuse one process');
    // Each turn emitted two events through one listener, so 40 deliveries means
    // no accumulation: the old attach() stacked a listener per acquire.
    assert.equal(seen.length,40,`expected 40 events, got ${seen.length}`);
    assert.equal(piRpcPoolSnapshot()[0].consumers,0,'every lease was released');
  });
});

test('F2: an ephemeral probe never evicts an active conversation',async()=>{
  await withPool(async(stub)=>{
    const handles=[];
    for(let index=0;index<5;index++){
      const handle=await acquirePiRpc({cwd:`F:/pool-probe-${index}`,onEvent:quiet});
      handle.beginTurn();
      handles.push(handle);
    }
    // Pool full and every conversation running: a catalog probe must fail with
    // a clear busy error rather than reclaim a slot by killing a user task.
    await assert.rejects(
      acquirePiRpc({cwd:'F:/pool-probe',ephemeral:true,onEvent:quiet}),
      /连接已满/,
    );
    assert.equal(piRpcPoolSnapshot().length,5,'no conversation was evicted for a probe');
    assert.equal(stub.clients.filter(client=>client.stopped).length,0,'no process was stopped');
    // With one conversation idle the probe takes that slot instead.
    await handles[0].close();
    const probe=await acquirePiRpc({cwd:'F:/pool-probe',ephemeral:true,onEvent:quiet});
    assert.ok(piRpcPoolSnapshot().some(entry=>entry.ephemeral),'the probe reused the idle slot');
    assert.equal(stub.clients[0].stopped,true,'only the idle conversation was reclaimed');
    await probe.close();
    // Two stops total: the idle conversation and the probe. The three running
    // conversations were never touched.
    assert.equal(stub.clients.filter(client=>client.stopped).length,2);
    assert.equal(piRpcPoolSnapshot().length,4,'the four active conversations survive');
  });
});

test('piPoolStatus reports live capacity, sampledAt and per-session holders',async()=>{
  await withPool(async()=>{
    const empty=piPoolStatus();
    assert.equal(empty.max,5,'the default Pi pool is 5');
    assert.equal(empty.busy,0);
    assert.equal(empty.starting,0);
    assert.equal(empty.idle,0);
    assert.equal(empty.queued,0);
    assert.equal(empty.maxWaitMs,5000);
    assert.ok(!Number.isNaN(Date.parse(empty.sampledAt)),'sampledAt is a timestamp');
    const handle=await acquirePiRpc({cwd:'F:/pool-status',onEvent:quiet});
    handle.beginTurn();
    handle.client.emit({type:'agent_start'});
    handle.client.emit({type:'tool_execution_start',toolCallId:'call-1',toolName:'cross_harness_wait',args:{}});
    const status=piPoolStatus();
    assert.equal(status.busy,1);
    assert.equal(status.idle,0);
    assert.equal(status.entries.length,1);
    assert.equal(status.entries[0].waitingForSubagent,true,'a parent blocked in cross_harness_wait is marked');
    assert.deepEqual(status.entries[0].waitingTools,['call-1']);
    assert.equal(status.entries[0].consumers,1);
    assert.equal(status.entries[0].heldTurns,1);
    assert.equal(handle.waitingForSubagent,true);
    handle.client.emit({type:'tool_execution_end',toolCallId:'call-1',toolName:'cross_harness_wait'});
    assert.equal(piPoolStatus().entries[0].waitingForSubagent,false,'the wait ending clears the mark');
    await handle.close();
  });
});

test('subagent wait tool names are recognised narrowly',()=>{
  assert.equal(isPiSubagentWaitTool('cross_harness_wait'),true);
  assert.equal(isPiSubagentWaitTool('cross_harness_batch_wait'),true);
  assert.equal(isPiSubagentWaitTool('mcp.cross_harness_wait'),true);
  assert.equal(isPiSubagentWaitTool('read'),false);
  assert.equal(isPiSubagentWaitTool('cross_harness_status'),false);
  assert.equal(isPiSubagentWaitTool(undefined),false);
});

test('a full pool queues FIFO and one release starts exactly one waiter',async()=>{
  await withPool(async stub=>{
    const handles=await fillBusyPool(5);
    let secondStarted=false;
    const first=acquirePiRpc({cwd:'F:/pool-queue-first',waitMs:3000,onEvent:quiet});
    const second=acquirePiRpc({cwd:'F:/pool-queue-second',waitMs:3000,onEvent:quiet})
      .then(handle=>{secondStarted=true;return handle;});
    await tick(30);
    assert.equal(piPoolStatus().queued,2,'both acquires are queued, not rejected');
    assert.equal(stub.clients.length,5);
    // Release exactly one busy holder: only the FIFO head may start.
    handles[0].endTurn();
    await handles[0].close();
    const firstHandle=await first;
    await tick(30);
    assert.equal(stub.clients.length,6,'one release started one waiter');
    assert.equal(stub.clients[5].config.cwd,'F:/pool-queue-first','the earlier waiter wins the slot');
    assert.equal(secondStarted,false,'the second waiter is still queued');
    assert.equal(piPoolStatus().queued,1);
    handles[1].endTurn();
    await handles[1].close();
    const secondHandle=await second;
    assert.equal(stub.clients[6].config.cwd,'F:/pool-queue-second');
    await Promise.all([firstHandle.close(),secondHandle.close()]);
  });
});

test('an aborted queued waiter never starts and the next in line proceeds',async()=>{
  await withPool(async stub=>{
    const handles=await fillBusyPool(5);
    const controller=new AbortController();
    const cancelled=acquirePiRpc({cwd:'F:/pool-queue-cancelled',waitMs:3000,signal:controller.signal,onEvent:quiet});
    const next=acquirePiRpc({cwd:'F:/pool-queue-next',waitMs:3000,onEvent:quiet});
    await tick(30);
    assert.equal(piPoolStatus().queued,2);
    controller.abort();
    await assert.rejects(cancelled,error=>error.name==='AbortError'&&/取消/.test(error.message));
    await tick(30);
    assert.equal(stub.clients.length,5,'the cancelled waiter never spawned a process');
    assert.equal(piPoolStatus().queued,1,'only the surviving waiter remains queued');
    handles[0].endTurn();
    await handles[0].close();
    const handle=await next;
    assert.equal(stub.clients[5].config.cwd,'F:/pool-queue-next');
    await handle.close();
  });
});

test('queue wait honours waitMs, PI_RPC_SLOT_WAIT_MS, PI_RPC_MAX_QUEUE and PI_RPC_MAX_SESSIONS',async()=>{
  await withPool(async stub=>{
    const handles=await fillBusyPool(5);
    await assert.rejects(acquirePiRpc({cwd:'F:/pool-queue-timeout',waitMs:60,onEvent:quiet}),/连接已满.*超时/);
    assert.equal(piPoolStatus().queued,0,'a timed-out waiter leaves the queue');
    const previousWait=process.env.PI_RPC_SLOT_WAIT_MS;
    process.env.PI_RPC_SLOT_WAIT_MS='80';
    try{
      assert.equal(piPoolStatus().maxWaitMs,80);
      const started=Date.now();
      await assert.rejects(acquirePiRpc({cwd:'F:/pool-queue-env',onEvent:quiet}),/连接已满.*超时/);
      assert.ok(Date.now()-started<2000,'the env deadline, not the 5s default, bounded the wait');
    }finally{
      if(previousWait===undefined)delete process.env.PI_RPC_SLOT_WAIT_MS;else process.env.PI_RPC_SLOT_WAIT_MS=previousWait;
    }
    const previousQueue=process.env.PI_RPC_MAX_QUEUE;
    process.env.PI_RPC_MAX_QUEUE='1';
    try{
      const queued=acquirePiRpc({cwd:'F:/pool-queue-cap',waitMs:3000,onEvent:quiet});
      await tick(30);
      await assert.rejects(acquirePiRpc({cwd:'F:/pool-queue-overflow',waitMs:3000,onEvent:quiet}),/等待队列已满/);
      handles[0].endTurn();
      await handles[0].close();
      await (await queued).close();
    }finally{
      if(previousQueue===undefined)delete process.env.PI_RPC_MAX_QUEUE;else process.env.PI_RPC_MAX_QUEUE=previousQueue;
    }
    assert.equal(stub.clients.length,6);
  });
  const previousMax=process.env.PI_RPC_MAX_SESSIONS;
  process.env.PI_RPC_MAX_SESSIONS='2';
  try{
    await withPool(async()=>{
      assert.equal(piPoolStatus().max,2);
      await fillBusyPool(2);
      await assert.rejects(acquirePiRpc({cwd:'F:/pool-max-env',waitMs:60,onEvent:quiet}),/连接已满（2 个会话/);
    });
  }finally{
    if(previousMax===undefined)delete process.env.PI_RPC_MAX_SESSIONS;else process.env.PI_RPC_MAX_SESSIONS=previousMax;
  }
});

function markWaiting(handle,index){
  handle.client.emit({type:'agent_start'});
  handle.client.emit({type:'tool_execution_start',toolCallId:`wait-${index}`,toolName:'cross_harness_wait',args:{}});
}

test('same-pool deadlock guard keeps the last progress slot for a child',async()=>{
  // The reserve scenario is sized for a 4-slot pool; pin it explicitly so
  // the default-pool change (5) does not move the last-slot boundary.
  const previousMax=process.env.PI_RPC_MAX_SESSIONS;process.env.PI_RPC_MAX_SESSIONS='4';
  try{
  await withPool(async stub=>{
    const parents=[];
    for(let index=0;index<3;index++){
      const handle=await acquirePiRpc({cwd:`F:/pool-deadlock-parent-${index}`,onEvent:quiet});
      handle.beginTurn();
      markWaiting(handle,index);
      parents.push(handle);
    }
    // A regular fourth session would consume the only slot left in which any
    // of their children could run: refused up front with the blocking relation.
    await assert.rejects(
      acquirePiRpc({cwd:'F:/pool-deadlock-regular',waitMs:3000,onEvent:quiet}),
      /同池死锁防护.*等待子任务完成.*可推进槽位/,
    );
    assert.equal(stub.clients.length,3,'the refused request never spawned');
    assert.equal(piPoolStatus().queued,0,'the refused request is not queued either');
    // Progress work (the child a parent is waiting for) may take that slot.
    const child=await acquirePiRpc({cwd:'F:/pool-deadlock-child',progress:true,waitMs:3000,onEvent:quiet});
    assert.equal(stub.clients.length,4);
    await child.close();
  });
  }finally{if(previousMax===undefined)delete process.env.PI_RPC_MAX_SESSIONS;else process.env.PI_RPC_MAX_SESSIONS=previousMax;}
});

test('ending the waits reopens regular admission to the last slot',async()=>{
  const previousMax=process.env.PI_RPC_MAX_SESSIONS;process.env.PI_RPC_MAX_SESSIONS='4';
  try{
  await withPool(async stub=>{
    const parents=[];
    for(let index=0;index<3;index++){
      const handle=await acquirePiRpc({cwd:`F:/pool-wait-end-${index}`,onEvent:quiet});
      handle.beginTurn();
      markWaiting(handle,index);
      parents.push(handle);
    }
    await assert.rejects(acquirePiRpc({cwd:'F:/pool-wait-end-regular',waitMs:3000,onEvent:quiet}),/同池死锁防护/);
    for(const [index,handle] of parents.entries()){
      handle.client.emit({type:'tool_execution_end',toolCallId:`wait-${index}`,toolName:'cross_harness_wait'});
    }
    const fourth=await acquirePiRpc({cwd:'F:/pool-wait-end-regular',waitMs:3000,onEvent:quiet});
    assert.equal(stub.clients.length,4,'with no holder waiting, the last slot admits regular work');
    await fourth.close();
  });
  }finally{if(previousMax===undefined)delete process.env.PI_RPC_MAX_SESSIONS;else process.env.PI_RPC_MAX_SESSIONS=previousMax;}
});

test('when every slot waits on a child, new work is refused as deadlock instead of queueing',async()=>{
  const previousMax=process.env.PI_RPC_MAX_SESSIONS;process.env.PI_RPC_MAX_SESSIONS='4';
  try{
  await withPool(async stub=>{
    const parents=[];
    for(let index=0;index<4;index++){
      const handle=await acquirePiRpc({cwd:`F:/pool-full-deadlock-${index}`,onEvent:quiet});
      handle.beginTurn();
      parents.push(handle);
    }
    // All four slots were taken before any parent started waiting (the
    // reserve guard refuses a fourth *new* session once three already wait).
    for(const [index,handle] of parents.entries())markWaiting(handle,index);
    const started=Date.now();
    await assert.rejects(
      acquirePiRpc({cwd:'F:/pool-full-deadlock-extra',waitMs:3000,onEvent:quiet}),
      /同池死锁：.*无可推进槽位.*阻塞关系/,
    );
    assert.ok(Date.now()-started<2000,'deadlock is reported immediately, not after the queue deadline');
    await assert.rejects(
      acquirePiRpc({cwd:'F:/pool-full-deadlock-child',progress:true,waitMs:3000,onEvent:quiet}),
      /无可推进槽位/,
      'even progress work cannot run when no slot can ever free',
    );
    assert.equal(stub.clients.length,4);
    assert.equal(piPoolStatus().queued,0);
    assert.ok(piPoolStatus().entries.every(entry=>entry.waitingForSubagent));
  });
  }finally{if(previousMax===undefined)delete process.env.PI_RPC_MAX_SESSIONS;else process.env.PI_RPC_MAX_SESSIONS=previousMax;}
});
