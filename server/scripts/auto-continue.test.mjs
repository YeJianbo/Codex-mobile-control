// One terminal turn must produce at most one automatic continuation. These
// checks pin the three things that used to fail: a terminal without identity
// (so polls of one completion kept sending), a desktop ZCode turn that is live
// behind a quiet native row, and a continuation sent after the user stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import {latestContinueTurn,continueRequestId,zcodeTerminalKey,planAutoContinue} from '../src/services/autoContinue.ts';

const at=seconds=>new Date(Date.UTC(2026,11,3,0,0,seconds)).toISOString();
const completed=(turnId,seconds,status='completed')=>({type:'turn.completed',threadId:'t',turnId,status,createdAt:at(seconds)});
const started=(turnId,seconds)=>({type:'turn.started',threadId:'t',turnId,createdAt:at(seconds)});
const user=(seconds)=>({type:'user.message',threadId:'t',itemId:'m'+seconds,text:'继续',createdAt:at(seconds)});

test('a terminal turn with an identity is the continuation trigger',()=>{
  assert.deepEqual(latestContinueTurn([started('turn-1',0),completed('turn-1',10)]),{key:'turn:turn-1',status:'completed'});
  // 'error' continues too ("不管如何"), as long as the turn is identified.
  assert.deepEqual(latestContinueTurn([started('turn-1',0),completed('turn-1',10,'error')]),{key:'turn:turn-1',status:'error'});
});

test('a terminal without a turn identity never triggers',()=>{
  // ZCode's live completion event has no turn id. Without the native marker the
  // same completion would otherwise be a new trigger on every poll.
  assert.equal(latestContinueTurn([{type:'turn.completed',threadId:'t',status:'completed',createdAt:at(10)}]),undefined);
  assert.equal(latestContinueTurn([{type:'turn.completed',threadId:'t',status:'error',createdAt:at(10)}]),undefined);
});

test('repeated polls of the same terminal produce the same request id',()=>{
  const events=[started('turn-1',0),completed('turn-1',10)];
  const first=latestContinueTurn(events),second=latestContinueTurn(events.slice());
  assert.equal(first.key,second.key);
  assert.equal(continueRequestId('t',first.key),continueRequestId('t',second.key));
  // A later terminal is a different request, so it may send again.
  const later=latestContinueTurn([...events,started('turn-2',20),completed('turn-2',30)]);
  assert.notEqual(continueRequestId('t',first.key),continueRequestId('t',later.key));
  // The id stays within the receipt's 160-character limit and is thread-scoped.
  assert.match(continueRequestId('t',first.key),/^auto-continue-[0-9a-f]{40}$/);
  assert.notEqual(continueRequestId('a',first.key),continueRequestId('b',first.key));
});

test('a manual stop is not a trigger, even when it is the newest terminal',()=>{
  assert.equal(latestContinueTurn([started('turn-1',0),completed('turn-1',10,'interrupted')]),undefined);
});

test('text typed after the terminal cancels the continuation',()=>{
  // The user already answered or steered: the turn is no longer waiting on us.
  assert.equal(latestContinueTurn([started('turn-1',0),completed('turn-1',10),user(11)]),undefined);
});

test('a turn that is still running has no terminal to continue from',()=>{
  assert.equal(latestContinueTurn([started('turn-1',0)]),undefined);
  // A stop followed by a new turn: the newest lifecycle event is the start.
  assert.equal(latestContinueTurn([started('turn-1',0),completed('turn-1',10,'interrupted'),started('turn-2',20)]),undefined);
});

test('an older terminal behind a newer one only counts once',()=>{
  const events=[started('turn-1',0),completed('turn-1',10),started('turn-2',20),completed('turn-2',30)];
  assert.deepEqual(latestContinueTurn(events),{key:'turn:turn-2',status:'completed'});
});

test('desktop ZCode completion uses its native completion marker as identity',()=>{
  const session={sessionId:'sess_1',completedAt:5000,thread:{status:'completed',updatedAt:at(5)}};
  assert.equal(zcodeTerminalKey(session,'completed'),'zcode:sess_1:5000');
  // No completion time yet: no identity, so the poll keeps waiting.
  assert.equal(zcodeTerminalKey({...session,completedAt:0},'completed'),undefined);
  // The native row is running while the cached status says completed: stale.
  assert.equal(zcodeTerminalKey({...session,thread:{status:'running',updatedAt:at(5)}},'completed'),undefined);
  // Errors settle on the recorded thread time.
  assert.equal(zcodeTerminalKey({...session,thread:{status:'error',updatedAt:at(6)}},'error'),'zcode:sess_1:error:'+at(6));
});

test('a native terminal marker turns an unidentified live completion into one trigger',()=>{
  const session={sessionId:'sess_1',completedAt:5000,thread:{status:'completed',updatedAt:at(5)}};
  const events=[{type:'turn.completed',threadId:'t',status:'completed',createdAt:at(10)}];
  const key=(status)=>zcodeTerminalKey(session,status);
  assert.deepEqual(latestContinueTurn(events,key),{key:'zcode:sess_1:5000',status:'completed'});
  // The native marker advancing means a new turn ended, so a new request id.
  const next=(status)=>zcodeTerminalKey({...session,completedAt:9000},status);
  assert.notEqual(latestContinueTurn(events,key).key,latestContinueTurn(events,next).key);
});

// planAutoContinue drives the production loop; these fixtures cover the states
// the loop must not send from. Everything is injected, so ordering (probe, then
// re-read) is asserted directly instead of through a live gateway.
const decide=(overrides={})=>planAutoContinue({
  threadId:'t',
  snapshot:()=>({events:[started('turn-1',0),completed('turn-1',10)]}),
  switchOn:()=>true,
  pendingDelivery:()=>false,
  status:async()=>'completed',
  ledgerStatus:async()=>'completed',
  ...overrides,
});

test('an idle terminal sends exactly one continuation with a stable id',async()=>{
  const first=await decide(),second=await decide();
  assert.match(first,/^auto-continue-[0-9a-f]{40}$/);
  assert.equal(first,second,'polling one terminal must reuse the same request id');
});

test('a runtime that is running or cannot be confirmed keeps the turn untouched',async()=>{
  assert.equal(await decide({probeRuntime:async()=>'running'}),undefined);
  // A dropped probe is not proof the turn ended: retry next tick, do not send.
  assert.equal(await decide({probeRuntime:async()=>'unknown'}),undefined);
  assert.match(await decide({probeRuntime:async()=>'idle'}),/^auto-continue-/);
});

test('a live ledger status blocks the send even after the probe said idle',async()=>{
  // The turn started between the probe and the submit: the probe result is stale.
  assert.equal(await decide({probeRuntime:async()=>'idle',ledgerStatus:async()=>'running'}),undefined);
});

test('a switch turned off or a queued message during the probe cancels the send',async()=>{
  let probed=false;
  assert.equal(await decide({probeRuntime:async()=>{probed=true;return 'idle';},switchOn:()=>!probed}),undefined);
  let delivered=false;
  assert.equal(await decide({probeRuntime:async()=>{delivered=true;return 'idle';},pendingDelivery:()=>delivered}),undefined);
  // A queued message before the probe stops the check before the runtime call.
  assert.equal(await decide({pendingDelivery:()=>true,probeRuntime:async()=>{throw Error('must not probe');}}),undefined);
});

test('a manual queue waiting, a stopped turn or an unidentified terminal does not send',async()=>{
  assert.equal(await decide({pendingDelivery:()=>true}),undefined);
  assert.equal(await decide({snapshot:()=>({events:[started('turn-1',0),completed('turn-1',10,'interrupted')]})}),undefined);
  assert.equal(await decide({snapshot:()=>({events:[{type:'turn.completed',threadId:'t',status:'completed',createdAt:at(10)}]})}),undefined);
  // A status the client still reports as running/starting is left alone.
  for(const status of ['running','queued','starting'])assert.equal(await decide({status:async()=>status}),undefined,status);
});

test('a turn that started during the probe invalidates the terminal snapshot',async()=>{
  let calls=0;
  const sent=await decide({
    snapshot:()=>({events:++calls===1?[started('turn-1',0),completed('turn-1',10)]:[started('turn-1',0),completed('turn-1',10),started('turn-2',20)]}),
    probeRuntime:async()=>'idle',
  });
  assert.equal(sent,undefined,'the second read must see the new turn and abort');
});

test('a continuation id is deduplicated by the durable receipt across a restart',async()=>{
  // The loop reuses one request id per terminal turn, so the receipt — not the
  // poll loop — decides whether the continuation was sent once. A gateway
  // restart must read the same answer back from disk.
  const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
  const {CommandReceipts}=await import('../src/services/commandReceipts.ts');
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-auto-continue-'));
  const file=path.join(home,'receipts.json');
  const id=continueRequestId('t','turn:turn-1');
  const command={type:'turn.start',threadId:'t',requestId:id,text:'继续'};
  const first=new CommandReceipts(file);
  let runs=0;const replays=[];
  try{
    await first.run(command,async()=>{runs++;},receipt=>replays.push(receipt.requestId));
    // A second poll of the same terminal: accepted receipt replays, no resend.
    await first.run(command,async()=>{runs++;},receipt=>replays.push(receipt.requestId));
    assert.equal(runs,1);
    assert.deepEqual(replays,[id]);
  }finally{first.close();}
  const restarted=new CommandReceipts(file);
  try{
    await restarted.run(command,async()=>{runs++;},receipt=>replays.push(receipt.requestId));
    assert.equal(runs,1,'the restart must not send the same terminal twice');
    assert.deepEqual(replays,[id,id]);
  }finally{restarted.close();await fs.rm(home,{recursive:true,force:true});}
});
