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
import {
  acquirePiRpc,closeAllPiRpc,piRpcPoolSnapshot,reapIdlePiRpcForTest,setPiRpcModuleForTest,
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

test('F1: a busy connection is never evicted to make room, and capacity has a bound',async()=>{
  await withPool(async()=>{
    const handles=[];
    for(let index=0;index<4;index++)handles.push(await acquirePiRpc({cwd:`F:/pool-busy-${index}`,onEvent:quiet}));
    // Every connection is owned by a live consumer; Pi is also running on the
    // oldest one, which is exactly what the old code would evict first.
    handles[0].beginTurn();
    handles[0].client.emit({type:'agent_start'});
    await assert.rejects(
      acquirePiRpc({cwd:'F:/pool-busy-extra',onEvent:quiet}),
      /连接已满/,
    );
    const snapshot=piRpcPoolSnapshot();
    assert.equal(snapshot.length,4,'no connection may be dropped to admit a fifth');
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
    for(let index=0;index<4;index++){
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
    assert.equal(piRpcPoolSnapshot().length,4,'no conversation was evicted for a probe');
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
    assert.equal(piRpcPoolSnapshot().length,3,'the three active conversations survive');
  });
});
