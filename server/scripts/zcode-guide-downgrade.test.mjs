// Native guide inbox admission and next-turn queues share an inputAccepted reply.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zcodeRun} from '../src/services/zcodeClient.ts';
import {zcodeGuideDelivery} from '../src/services/zcodeRuntime.ts';
import {submissionFailureKind} from '../src/services/submissionErrors.ts';

const usage={inputTokens:10,outputTokens:5,totalTokens:15,reasoningTokens:0,cacheReadTokens:0,cacheCreationTokens:0};
function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-guide-'));
  const values={ZCODE_DATA_BASE_DIR:home,ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:path.join(home,'provider.json'),ZCODE_PERSONAL_PROVIDER_CONFIG_FILE:path.join(home,'personal.json'),CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG:path.join(home,'bridge.json')};
  const previous=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));
  fs.writeFileSync(values.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,JSON.stringify({revision:1,config:{providerConfigRules:{providerRules:[]}}}));Object.assign(process.env,values);
  t.after(()=>{for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;fs.rmSync(home,{recursive:true,force:true});});
}
function processMock(onRequest){
  let exit;const done=new Promise(resolve=>exit=resolve),stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
  let buffer='',turn=0;
  const emit=value=>stdout.write(JSON.stringify(value)+'\n');
  stdin.on('data',data=>{buffer+=data;for(let index;(index=buffer.indexOf('\n'))>=0;){const value=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);setImmediate(()=>onRequest(value,emit,exit));}});
  return {stdin,stdout,stderr,then:done.then.bind(done),kill:()=>{stdout.end();stderr.end();exit({exitCode:0});},emit,exit,nextTurn:()=>++turn};
}
const base=(request,emit)=>{emit({id:request.id,result:request.method==='session/usage'?usage:request.method==='session/read'?{projection:{}}:{accepted:true}});};
const startTurn=(child,emit)=>{
  const turn=child.nextTurn();
  emit({method:'session/event',params:{sessionId:'sess_guided',type:'turn.started',payload:{turn}}});
  return turn;
};

test('a guide accepted into the native queue is not thrown back into the gateway queue',async t=>{
  fixture(t);
  let child,answer;
  const launch=()=>child=processMock((request,emit)=>{
    if(request.method==='v4/command'){
      // accepted, but ZCode chose to queue it because the turn had ended.
      emit({id:request.id,result:{status:'accepted',result:{admittedDelivery:'queue',fallbackReasonCode:'guide.turnInterrupted'}}});
      return;
    }
    base(request,emit);
    if(request.method==='session/send')startTurn(child,emit);
  });
  const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_guided',
    model:'account/GLM-5.3',prompt:'long task',approve:async()=>true,ask:async()=>null},launch);
  answer=run.then(()=>undefined);
  await run.promptDispatch;
  assert.equal(await run.steer('insert this'),'queue');
  child.emit({method:'session/event',params:{sessionId:'sess_guided',type:'turn.completed',payload:{response:'done'}}});
  assert.equal((await answer)===undefined,true);
});

test('current native queue receipts resolve guide, drained guide and actual fallback by command identity',async()=>{
  for(const drained of [false,true]){
    const input={pendingInputId:'queue_ours',delivery:'guide',intent:{sourceCommandId:'ours',admittedDelivery:'guide'}};
    const events=[
      {type:'turn.steerQueued',payload:{pendingInputId:'unrelated',delivery:'queue'}},
      drained?{type:'turn.steerDrained',payload:{drainedInputs:[input]}}:{type:'turn.steerQueued',payload:input},
    ];
    let duplicate=false;
    const request=async(method,params)=>{assert.equal(method,'session/events');assert.deepEqual(params,duplicate?{sessionId:'sess'}:{sessionId:'sess',afterSeq:22});return {events};};
    assert.equal(await zcodeGuideDelivery(request,'sess','ours',{status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'ours'}},22),'guide');
    events.push({type:'session.updated',payload:{pendingInputId:'queue_ours',intent:{sourceCommandId:'ours',admittedDelivery:'queue'},fallbackReasonCode:'guide.turnInterrupted'}});
    duplicate=true;
    assert.equal(await zcodeGuideDelivery(request,'sess','ours',{status:'duplicate',result:{type:'inputAccepted',delivery:'queue',inputId:'ours'}},22),'queue');
  }
});

test('an accepted input with an unreadable or unrelated receipt stays uncertain rather than replayable',async()=>{
  for(const request of [async()=>{throw Error('connection closed');},async()=>({events:[{type:'turn.steerQueued',payload:{delivery:'guide'}}]})]){
    await assert.rejects(zcodeGuideDelivery(request,'sess','ours',{status:'accepted',result:{type:'inputAccepted',delivery:'queue'}}),error=>submissionFailureKind(error)==='uncertain');
  }
});

test('managed guide preserves its id and resolves the real native inbox event',async t=>{
  fixture(t);
  let child;
  const launch=()=>child=processMock((request,emit)=>{
    if(request.method==='v4/command'){
      assert.equal(request.params.commandId,'mobile-input');
      emit({method:'session/event',params:{sessionId:'sess_guided',type:'turn.steerQueued',payload:{pendingInputId:'queue_mobile-input',delivery:'guide',intent:{sourceCommandId:'mobile-input',admittedDelivery:'guide'}}}});
      emit({id:request.id,result:{status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-input'}}});return;
    }
    if(request.method==='session/events'){
      emit({id:request.id,result:{events:[{type:'turn.steerQueued',payload:{pendingInputId:'queue_mobile-input',delivery:'guide',intent:{sourceCommandId:'mobile-input',admittedDelivery:'guide'}}}]}});return;
    }
    base(request,emit);if(request.method==='session/send')startTurn(child,emit);
  });
  const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_guided',model:'account/GLM-5.3',prompt:'long task',approve:async()=>true,ask:async()=>null},launch);
  const done=run.then(()=>undefined);await run.promptDispatch;
  assert.equal(await run.steer('insert this',[],'mobile-input'),'guide');
  child.emit({method:'session/event',params:{sessionId:'sess_guided',type:'turn.steerDrained',payload:{pendingInputIds:['queue_mobile-input']}}});
  child.emit({method:'session/event',params:{sessionId:'sess_guided',type:'turn.completed',payload:{response:'done'}}});await done;
});

test('a guide ZCode really admitted resolves with the guide delivery',async t=>{
  fixture(t);
  let child;
  const launch=()=>child=processMock((request,emit)=>{
    if(request.method==='v4/command'){emit({id:request.id,result:{status:'accepted',result:{admittedDelivery:'guide'}}});return;}
    base(request,emit);
    if(request.method==='session/send')startTurn(child,emit);
  });
  const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_guided',
    model:'account/GLM-5.3',prompt:'long task',approve:async()=>true,ask:async()=>null},launch);
  const done=run.then(()=>undefined);
  await run.promptDispatch;
  assert.equal(await run.steer('insert this'),'guide');
  child.emit({method:'session/event',params:{sessionId:'sess_guided',type:'turn.completed',payload:{response:'done'}}});
  await done;
});
