import test from 'node:test';
import assert from 'node:assert/strict';
import {ZcodeDesktopSteer} from '../dist/services/zcodeDesktopSteer.js';

const native={sessionId:'sess_hold',thread:{id:'zcode_hold',projectPath:'/project'}};
const find=async id=>id===native.thread.id?native:undefined;
const snap=(status,extra={})=>({projection:{sessionId:native.sessionId,status,currentTurnId:status==='running'?'turn_1':undefined,...extra}});
// holdTurn resolves to the long-lived work promise; awaiting it twice is how a
// caller observes "attached now, released when the turn ends".
const settle=async promised=>{const work=await promised;return {work,awaited:await work};};

test('the turn hold stays attached until the turn ends',async()=>{
  // The regression: deliver() attached, sent, and disconnected. An approval or
  // question raised seconds later had no peer, so ZCode waited its full
  // interaction timeout and failed the tool ("Permission request failed") —
  // which left the session stuck in plan mode with the plan never approved.
  let attachments=0,releases=0,reads=0,turn='running';
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>{
    attachments++;
    try{
      return await operation(async(method)=>{
        if(method==='session/read'){reads++;return turn==='running'?snap('running'):snap('idle');}
        return {};
      },undefined,async()=>({decision:'allow'}));
    }finally{releases++;}
  },find,async()=>null);
  const holding=service.holdTurn('zcode_hold',{approve:async()=>true},{startWaitMs:200,maxMs:5000,pollMs:20});
  await new Promise(resolve=>setTimeout(resolve,200));
  assert.equal(attachments,1,'the hold attaches exactly one runtime peer');
  assert.equal(releases,0,'the peer is still attached while the turn runs');
  assert.ok(reads>=2,'the hold keeps checking whether the turn is still live');
  turn='completed';
  const {awaited}=await settle(holding);
  assert.equal(awaited,undefined);
  assert.equal(releases,1,'the peer is released only after the turn ends');
});

test('a second hold for the same session reuses the attached peer',async()=>{
  let attachments=0;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>{
    attachments++;
    return operation(async(method)=>method==='session/read'?snap('running'):{},undefined,async()=>({decision:'allow'}));
  },find,async()=>null);
  // Both calls race before the first hold has registered, so the dedupe has to
  // survive concurrent callers — the send path and a queued guide can overlap.
  const holds=await Promise.all([
    service.holdTurn('zcode_hold',{approve:async()=>true},{startWaitMs:100,maxMs:200,pollMs:20}),
    service.holdTurn('zcode_hold',{approve:async()=>true},{startWaitMs:100,maxMs:200,pollMs:20}),
  ]);
  assert.equal(attachments,1,'one peer per session');
  assert.equal(holds[0],holds[1],'a repeat hold returns the peer already attached');
  await Promise.all(holds.map(async promised=>{await promised;}));
});

test('an unhandled interaction is refused instead of killing the turn',async()=>{
  // A -32601 protocol error tore down the connection and with it every later
  // approval. An explicit cancel lets ZCode report a normal tool failure.
  const service=new ZcodeDesktopSteer(async()=>null,find,async()=>null);
  const result=await service.interaction('interaction/unknownKind',{},undefined);
  assert.deepEqual(result,{action:'cancel'});
});

test('plan approval is presented as an approve-plan action and grants on allow',async()=>{
  const seen=[];
  const service=new ZcodeDesktopSteer(async()=>null,find,async()=>null);
  const allowed=await service.interaction('interaction/requestPermission',
    {toolName:'ExitPlanMode',input:{plan:'# 计划\n做点什么'},toolCallId:'call_1',requestId:'req_1'},
    {approve:async params=>{seen.push(params);return true;}});
  assert.deepEqual(allowed,{decision:'allow'});
  assert.equal(seen[0].toolCall.title,'批准计划并开始执行');
  assert.match(seen[0].toolCall.rawInput.plan,/做点什么/);
  // Denying a plan keeps the session in plan mode by returning deny.
  const denied=await service.interaction('interaction/requestPermission',
    {toolName:'ExitPlanMode',input:{plan:'x'},toolCallId:'call_2'},{approve:async()=>false});
  assert.deepEqual(denied,{decision:'deny'});
});
