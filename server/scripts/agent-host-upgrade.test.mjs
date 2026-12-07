import test from 'node:test';
import assert from 'node:assert/strict';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.ts';

function fixture(isDelegated,interactionThread){
  const clients=new Map(),calls=[],published=[],state={usage:null};
  const factory=(event,running,created,scope)=>{
    const client={outdated:!scope,connected:false,runningIds:new Set(),event,running,created,
      async connect(){this.connected=true;},
      async request(method,params){
        this.connected=true;calls.push({scope,method,params});
        const models=scope?[{model:'zcode::account/GLM-5.3'}]:[{model:'antigravity::gemini'},{model:'zcode::old/model'}];
        const backends=scope?[{agent:'zcode',available:true,activeCount:0}]:[{agent:'antigravity',available:true,activeCount:1},{agent:'zcode',available:false,activeCount:0}];
        if(method==='models')return models;
        if(method==='backends'||method==='health')return backends;
        if(method==='pickerCatalog')return {models,backends,pending:[]};
        if(method==='usage')return state.usage;
      },
      async restartIfIdle(){},close(){this.connected=false;},
    };
    clients.set(scope,client);return client;
  };
  const remote=new RemoteAgentSessions(event=>published.push(event),factory,isDelegated,interactionThread);
  return {remote,clients,calls,published,state};
}

test('an old host Pi snapshot is projected into prompt totals until the host upgrades',async()=>{
  const {remote,state}=fixture();state.usage={quota:{windows:[]},tokens:{input:44240,cached:540288,output:7098,total:51338,last:591626,contextWindow:512000,context:43413}};
  try{
    await remote.ready();
    const usage=await remote.usage('pi-32388ead-3aac-48d3-bd6d-4f951ed2b6a2','pi');
    assert.equal(usage.tokens.input,584528);
    assert.equal(usage.tokens.total,591626);
    assert.equal(usage.tokens.last,43413);
    assert.equal(usage.tokens.cacheAccounting,'in-input');
  }finally{await remote.close();}
});

test('a current host snapshot is passed through without counting cache twice',async()=>{
  const {remote,state}=fixture();state.usage={quota:{windows:[]},tokens:{input:584528,cached:540288,output:7098,total:591626,last:43413,contextWindow:512000,context:43413,cacheAccounting:'in-input'}};
  try{
    await remote.ready();
    const usage=await remote.usage('pi-32388ead-3aac-48d3-bd6d-4f951ed2b6a2','pi');
    assert.equal(usage.tokens.input,584528);
    assert.equal(usage.tokens.total,591626);
  }finally{await remote.close();}
});

test('old primary keeps its AGY task while current ZCode handles models, sends and approvals',async()=>{
  const {remote,clients,calls}=fixture(),primary=clients.get(''),current=clients.get('zcode');
  try{
    await remote.ready();primary.running(['antigravity-running']);
    const picker=await remote.pickerCatalog(true);
    assert.deepEqual(picker.models.map(row=>row.model),['antigravity::gemini','zcode::account/GLM-5.3']);
    assert.equal(picker.backends.find(row=>row.agent==='zcode').available,true);
    assert.equal((await remote.backends()).find(row=>row.agent==='zcode').available,true);
    assert.equal((await remote.health()).find(row=>row.agent==='antigravity').activeCount,1);
    current.running(['zcode-running']);
    assert.ok(remote.owns('antigravity-running'));assert.ok(remote.owns('zcode-running'));
    await remote.handle({type:'turn.start',model:'zcode::account/GLM-5.3'});
    assert.equal(calls.at(-1).scope,'zcode');
    await remote.handle({type:'turn.interrupt',threadId:'antigravity-running'});
    assert.equal(calls.at(-1).scope,'');
    current.event({type:'approval.requested',threadId:'zcode-running',approvalId:'approval-zcode'});
    await remote.resolveApproval('approval-zcode','accept');assert.equal(calls.at(-1).scope,'zcode');
    current.event({type:'approval.requested',threadId:'zcode-running',approvalId:'question-zcode',approvalType:'question'});
    await remote.answerQuestions('question-zcode',{q0:{answers:['继续']}});assert.equal(calls.at(-1).scope,'zcode');
    primary.event({type:'thread.started',threadId:'zcode-desktop',thread:{status:'running'}});
    assert.equal(remote.owns('zcode-desktop'),false);
  }finally{await remote.close();}
});

test('persisted approval ownership restores the delegated host after gateway reconnect',async()=>{
  const {remote,calls}=fixture(id=>id==='pi-child',id=>id==='persisted-approval'?'pi-child':undefined);
  try{
    await remote.resolveApproval('persisted-approval','accept');
    assert.equal(calls.at(-1).scope,'subagents');
    await remote.answerQuestions('persisted-approval',{q:{answers:['继续']}});
    assert.equal(calls.at(-1).scope,'subagents');
  }finally{await remote.close();}
});

test('OpenCode uses the installed build while existing tasks remain on the draining primary',async()=>{
  const {remote,clients,calls}=fixture();
  try{
    await remote.ready();const primary=clients.get('');
    primary.running(['opencode-running','zcode-running']);
    await remote.handle({type:'turn.interrupt',threadId:'opencode-running'});
    assert.equal(calls.at(-1).scope,'');
    await remote.handle({type:'turn.start',threadId:'opencode-idle',model:'opencode::opencode/free'});
    assert.equal(calls.at(-1).scope,'opencode');
    const current=clients.get('opencode');
    current.event({type:'turn.started',threadId:'opencode-idle'});
    current.event({type:'approval.requested',threadId:'opencode-idle',approvalId:'opencode-approval'});
    await remote.resolveApproval('opencode-approval','accept');assert.equal(calls.at(-1).scope,'opencode');
    primary.outdated=false;
    await remote.handle({type:'turn.interrupt',threadId:'opencode-idle'});assert.equal(calls.at(-1).scope,'opencode');
    await remote.handle({type:'turn.start',model:'opencode::opencode/free'});assert.equal(calls.at(-1).scope,'');
    assert(remote.owns('zcode-running'));
  }finally{await remote.close();}
});

test('upgraded primary receives new tasks while an existing scoped task finishes on its owner',async()=>{
  const {remote,clients,calls}=fixture(),primary=clients.get(''),current=clients.get('zcode');
  try{
    await remote.ready();current.running(['zcode-running']);current.connected=true;primary.outdated=false;
    await remote.models();assert.equal(current.connected,true);
    await remote.handle({type:'turn.interrupt',threadId:'zcode-running'});assert.equal(calls.at(-1).scope,'zcode');
    await remote.handle({type:'turn.start',model:'zcode::account/GLM-5.3'});assert.equal(calls.at(-1).scope,'');
    current.event({type:'turn.completed',threadId:'zcode-running',status:'completed'});
    await remote.models();assert.equal(current.connected,false);
  }finally{await remote.close();}
});

test('explicit delegation lazily uses a current host and preserves the primary task',async()=>{
  const {remote,clients,calls}=fixture();
  try{
    await remote.ready();const primary=clients.get('');primary.running(['antigravity-parent']);
    assert.equal(clients.has('subagents'),false,'ordinary use must not create a delegation host');
    await remote.handle({type:'thread.start',model:'pi::ecnu',subagentPolicy:{version:1,approval:'full',source:'delegation-default',readOnly:false,writablePaths:null}});
    assert.equal(calls.at(-1).scope,'subagents');assert.equal(calls.at(-1).method,'handle');
    const delegated=clients.get('subagents');delegated.created('request','pi-child');
    delegated.event({type:'turn.started',threadId:'pi-child'});
    delegated.event({type:'approval.requested',threadId:'pi-child',approvalId:'agent-child'});
    await remote.resolveApproval('agent-child','accept');assert.equal(calls.at(-1).scope,'subagents');
    delegated.event({type:'turn.completed',threadId:'pi-child',status:'completed'});
    await remote.settings('pi-child');assert.equal(calls.at(-1).scope,'subagents','finished child stays on its host');
    assert.equal(remote.owns('antigravity-parent'),true);
    await remote.handle({type:'turn.interrupt',threadId:'antigravity-parent'});assert.equal(calls.at(-1).scope,'');
  }finally{await remote.close();}
});
