import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CrossHarnessTasks} from '../dist/services/crossHarnessTasks.js';
import {defaultDelegationPolicy,narrowSubagentPolicy,intersectSubagentPolicies,assertSubagentCapability,assertDispatchScopeAllowsPolicy,geminiWorkspacePolicy,policyFromNative,readNativeParentPolicy} from '../src/services/subagentPolicy.ts';
import {AssistantModelCatalog,allowedFieldsForScope,assistantDispatch} from '../src/services/assistantModelCatalog.ts';
import {subagentWriteBlocked} from '../dist/services/agentSessions.js';
import {projectDeepseekSessionRows} from '../dist/services/deepseekNativeSessions.js';

const root=mkdtempSync(path.join(tmpdir(),'cmc-policy-test-'));
const project=path.join(root,'project'),allowed=path.join(project,'allowed'),outside=path.join(root,'outside');
for(const folder of [project,allowed,outside])mkdirSync(folder,{recursive:true});
test.after(()=>rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:50}));
test('all harnesses accept unconfigured direct delegation; scope remains opt-in',()=>{
  for(const agent of ['codex','claude','antigravity','grok','deepseek','hermes','opencode','zcode','pi','acp'])assert.doesNotThrow(()=>assertSubagentCapability(agent,defaultDelegationPolicy()));
  assert.doesNotThrow(()=>assertSubagentCapability('pi',narrowSubagentPolicy(defaultDelegationPolicy(),project,{readOnly:true})));
  assert.doesNotThrow(()=>assertSubagentCapability('pi',narrowSubagentPolicy(defaultDelegationPolicy(),project,{writablePaths:['allowed']})));
  assert.throws(()=>assertSubagentCapability('pi',{...defaultDelegationPolicy(),approval:'ask'}),/逐项工具审批/);
  for(const agent of ['antigravity','acp'])assert.throws(()=>assertSubagentCapability(agent,narrowSubagentPolicy(defaultDelegationPolicy(),project,{readOnly:true})),/不支持只读/);
});
test('invalid stored approval cannot grant a child full access',()=>{
  const valid=defaultDelegationPolicy(), invalid={...valid,approval:'unrecognized'};
  assert.throws(()=>narrowSubagentPolicy(invalid,project,{approval:'full'}));
  assert.throws(()=>intersectSubagentPolicies(invalid,valid));
  assert.throws(()=>intersectSubagentPolicies(valid,invalid));
});
test('full-only models refuse readOnly/writablePaths narrowing before creation',()=>{
  // full-only = no per-tool gate, so a narrowed request would silently run
  // with full access if let through. Every narrowing form is refused up front.
  for(const agent of ['antigravity','acp','commandcode']){
    assert.throws(()=>assertSubagentCapability(agent,narrowSubagentPolicy(defaultDelegationPolicy(),project,{readOnly:true})),/full-only.*不支持只读/);
    assert.throws(()=>assertSubagentCapability(agent,narrowSubagentPolicy(defaultDelegationPolicy(),project,{writablePaths:['allowed']})),/不支持只读或文件范围限制/);
    assert.throws(()=>assertSubagentCapability(agent,narrowSubagentPolicy(defaultDelegationPolicy(),project,{writablePaths:[]})),/full-only/);
    assert.throws(()=>assertSubagentCapability(agent,{...defaultDelegationPolicy(),approval:'ask'}),/full-only.*approval=ask/);
    assert.doesNotThrow(()=>assertSubagentCapability(agent,defaultDelegationPolicy()),`${agent} unrestricted full delegation still passes`);
  }
  // The scope-level seam names the rejected fields for callers that already
  // resolved a model dispatch scope.
  assert.throws(()=>assertDispatchScopeAllowsPolicy('full-only','pi',{...defaultDelegationPolicy(),readOnly:true}),/拒绝按 readOnly=true/);
  assert.doesNotThrow(()=>assertDispatchScopeAllowsPolicy('full-only','pi',defaultDelegationPolicy()));
  assert.doesNotThrow(()=>assertDispatchScopeAllowsPolicy('tool-gate','pi',{...defaultDelegationPolicy(),readOnly:true,writablePaths:[]}));
});
test('tool-gate and native-readonly keep enforcing narrowing natively',()=>{
  for(const agent of ['claude','grok','deepseek','hermes','opencode','zcode']){
    assert.doesNotThrow(()=>assertSubagentCapability(agent,narrowSubagentPolicy(defaultDelegationPolicy(),project,{readOnly:true})),`${agent} is tool-gated`);
    assert.doesNotThrow(()=>assertSubagentCapability(agent,narrowSubagentPolicy(defaultDelegationPolicy(),project,{writablePaths:['allowed']})),`${agent} enforces writablePaths per tool`);
  }
  assert.doesNotThrow(()=>assertSubagentCapability('codex',narrowSubagentPolicy(defaultDelegationPolicy(),project,{readOnly:true})),'codex native read-only sandbox');
  assert.throws(()=>assertSubagentCapability('codex',narrowSubagentPolicy(defaultDelegationPolicy(),project,{writablePaths:['allowed']})),/不支持文件级写入范围/);
});
test('Pi remote workspace honours readOnly but refuses subpath allowlists',()=>{
  const remote=geminiWorkspacePolicy(project);
  assert.doesNotThrow(()=>assertSubagentCapability('pi',remote));
  assert.doesNotThrow(()=>assertSubagentCapability('pi',narrowSubagentPolicy(remote,project,{readOnly:true})),'readOnly maps to the workspace write flag');
  assert.doesNotThrow(()=>assertSubagentCapability('pi',narrowSubagentPolicy(remote,project,{writablePaths:[project]})),'the workspace root itself is representable');
  assert.throws(()=>assertSubagentCapability('pi',narrowSubagentPolicy(remote,project,{writablePaths:['allowed']})),/子路径白名单/);
});
test('catalog declares allowedFields, maxWaitMs and live pool capacity per scope',async()=>{
  assert.deepEqual(allowedFieldsForScope('full-only'),[]);
  assert.deepEqual(allowedFieldsForScope('native-readonly'),['readOnly','approval']);
  assert.deepEqual(allowedFieldsForScope('tool-gate'),['readOnly','writablePaths','approval']);
  const fakePiPool={
    max:4,busy:1,starting:1,idle:2,queued:3,queueMax:16,maxWaitMs:5000,minProgressSlots:1,
    sampledAt:'2026-12-12T00:00:00.000Z',
    entries:[{key:'f:/some/local/project::new',sessionId:'s1',busy:true,waitingForSubagent:true,waitingTools:['w'],streaming:true,retrying:false,compacting:false,heldTurns:1,dialogs:0,consumers:1,ephemeral:false,idleFor:5}],
  };
  const model=id=>({model:id,displayName:id,supportedReasoningEfforts:[]});
  const catalog=new AssistantModelCatalog({
    codex:async()=>[model('gpt-6.1-sol')],
    external:async()=>({models:[model('pi::p1'),model('grok::g1')],backends:[{agent:'pi',name:'Pi',installed:true,available:true,reason:''},{agent:'grok',name:'Grok',installed:true,available:true,reason:''}]}),
    claude:async()=>({models:[],available:true,reason:''}),
    antigravity:async()=>({models:[],available:true,reason:''}),
  },{piPoolStatus:()=>fakePiPool});
  const snapshot=await catalog.read();
  const byModel=Object.fromEntries(snapshot.models.map(row=>[row.model,row]));
  assert.equal(byModel['pi::p1'].dispatch.scope,'tool-gate');
  assert.deepEqual(byModel['pi::p1'].dispatch.allowedFields,['readOnly','writablePaths']);
  assert.equal(byModel['pi::p1'].dispatch.maxWaitMs,5000);
  assert.equal(byModel['pi::p1'].dispatch.pool.limited,true);
  assert.equal(byModel['pi::p1'].dispatch.pool.max,4);
  assert.equal(byModel['pi::p1'].dispatch.pool.busy,1);
  assert.equal(byModel['pi::p1'].dispatch.pool.queued,3);
  assert.equal(byModel['pi::p1'].dispatch.pool.sampledAt,fakePiPool.sampledAt);
  assert.equal(byModel['pi::p1'].dispatch.pool.entries[0].waitingForSubagent,true);
  assert.equal(byModel['pi::p1'].dispatch.pool.entries[0].key,undefined,'published pool entries omit local-path pool keys');
  assert.deepEqual(byModel['gpt-6.1-sol'].dispatch.allowedFields,['readOnly','approval']);
  assert.equal(byModel['gpt-6.1-sol'].dispatch.maxWaitMs,null);
  assert.equal(byModel['gpt-6.1-sol'].dispatch.pool.limited,false,'codex has no fixed pool to invent counts for');
  assert.equal(byModel['gpt-6.1-sol'].dispatch.pool.max,null);
  assert.equal(byModel['gpt-6.1-sol'].dispatch.pool.active,null);
  assert.deepEqual(byModel['grok::g1'].dispatch.allowedFields,['readOnly','writablePaths','approval']);
  assert.equal(snapshot.pools.pi.limited,true);
  assert.equal(snapshot.pools.pi.queued,3);
  assert.equal(snapshot.pools.grok.limited,false);
  assert.equal(snapshot.piPool.maxWaitMs,5000);
  assert.equal(snapshot.backends.find(row=>row.agent==='pi').pool.max,4);
  assert.equal(assistantDispatch('pi',fakePiPool).pool.queued,3,'the standalone dispatch helper samples the same pool shape');
});
test('native custom policy uses actual full access, not a mode label',async()=>{
  const file=path.join(root,'rollout.jsonl');writeFileSync(file,JSON.stringify({type:'turn_context',payload:{approval_policy:'never',sandbox_policy:{type:'danger-full-access'}}})+'\n');
  assert.equal((await readNativeParentPolicy(file,project)).approval,'full');
  assert.equal(policyFromNative({approval_policy:'on-request',sandbox_policy:{type:'read-only'}},project,'test').readOnly,true);
  for(const context of [
    {approval_policy:'on-request',approvals_reviewer:'user',sandbox_policy:{type:'danger-full-access'},permission_profile:{type:'disabled'}},
    {approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'dangerFullAccess'},permissionProfile:{type:'disabled'}},
    {approval_policy:'on-request',sandbox_policy:{type:'danger-full-access'}},
  ])assert.equal(policyFromNative(context,project,'test').approval,'full','unrestricted on-request must not ask on every ordinary tool');
  assert.equal(policyFromNative({approval_policy:'untrusted',sandbox_policy:{type:'danger-full-access'},permission_profile:{type:'disabled'}},project,'test').approval,'ask');
  assert.equal(policyFromNative({approval_policy:'on-request',approvals_reviewer:'auto_review',sandbox_policy:{type:'danger-full-access'}},project,'test').approval,'auto');
  assert.equal(policyFromNative({approval_policy:'on-request',sandbox_policy:{type:'workspace-write'}},project,'test').approval,'ask');
  writeFileSync(file,JSON.stringify({type:'turn_context',payload:{approval_policy:'on-request',sandbox_policy:{type:'danger-full-access'},permission_profile:{type:'disabled'}}})+'\n');
  assert.equal((await readNativeParentPolicy(file,project)).approval,'full');
});

test('parent grants approval modes explicitly without changing file scope',()=>{
  const parent=policyFromNative({approval_policy:'on-request',sandbox_policy:{type:'danger-full-access'},permission_profile:{type:'disabled'}},project,'test');
  assert.equal(narrowSubagentPolicy(parent,project).approval,'full');
  const review=narrowSubagentPolicy(parent,project,{approval:'full',readOnly:true});
  assert.equal(review.approval,'full');assert.equal(review.readOnly,true);assert.deepEqual(review.writablePaths,[]);
  assert.equal(narrowSubagentPolicy(parent,project,{approval:'ask'}).approval,'ask');
  assert.equal(narrowSubagentPolicy(parent,project,{approval:'auto'}).approval,'auto');
  assert.throws(()=>narrowSubagentPolicy({...parent,approval:'ask'},project,{approval:'full'}),/不能超过继承/);
});
test('scoped writes reject shell, unknown tools, traversal and junction escape',()=>{
  const policy=narrowSubagentPolicy(defaultDelegationPolicy(),project,{writablePaths:['allowed']});
  assert.equal(subagentWriteBlocked({kind:'edit',locations:[{path:'allowed/file.txt'}]},policy,project),false);
  assert.equal(subagentWriteBlocked({kind:'execute',rawInput:{command:'write anything'}},policy,project),true);
  assert.equal(subagentWriteBlocked({title:'unknown'},policy,project),true);
  assert.equal(subagentWriteBlocked({title:'unknown',rawInput:{path:'allowed/file.txt',script:'unverified'}},policy,project),true,'an attached in-scope path does not make an unknown tool safe');
  assert.equal(subagentWriteBlocked({title:'Write',rawInput:{file_path:'allowed/file.txt',content:'ok'}},policy,project),false,'recognized native file tools remain usable');
  assert.throws(()=>narrowSubagentPolicy(policy,project,{writablePaths:['../outside']}),/项目内/);
  symlinkSync(outside,path.join(allowed,'escape'),process.platform==='win32'?'junction':'dir');
  assert.equal(subagentWriteBlocked({kind:'edit',locations:[{path:'allowed/escape/file.txt'}]},policy,project),true);
});
const projectTokens=async(rows)=>{
  const session=await projectDeepseekSessionRows([{type:'session',version:4,id:'tokens',cwd:'F:/fixture'},...rows],'fixture','',1000);
  return session?.tokens??null;
};
test('DSH native usage replaces duplicate snapshots and includes cache reads once',async()=>{
  const row=(id,usage)=>({type:'assistant/message',data:{message:{id},usage}});
  const tokens=await projectTokens([row('a',{inputTokens:1,outputTokens:0,totalTokens:1}),row('a',{inputTokens:8670,outputTokens:17,totalTokens:8687}),row('b',{inputTokens:63,outputTokens:20,cacheReadTokens:8640,totalTokens:8723})]);
  assert.deepEqual(tokens,{input:17373,cached:8640,output:37,reasoning:null,total:17410,context:8723,contextWindow:null,contextState:'reported'});
  assert.equal(await projectTokens([]),null,'missing reports remain unknown');
});
test('DSH current context comes from the latest request and its model window',async()=>{
  const usage=(id,totalTokens,source)=>({type:'assistant/message',data:{message:{id,source},usage:{inputTokens:100,cacheReadTokens:totalTokens-200,outputTokens:100,totalTokens}}});
  const tokens=await projectTokens([
    {type:'model/selection',data:{provider:'p',model:'m1'}},
    {type:'request/context',data:{provider:'p',model:'m1',contextWindow:200000}},
    usage('a',12345,{provider:'p',model:'m1'}),usage('b',54321,{provider:'p',model:'m1'}),
  ]);
  assert.equal(tokens.total,66666,'cumulative usage still sums every request');
  assert.equal(tokens.cached,66266,'cache reads remain cumulative');
  assert.equal(tokens.context,54321,'context is the newest request, not the session sum');
  assert.equal(tokens.contextWindow,200000);
  assert.equal(tokens.contextState,'reported');
});
test('DSH context is withheld after compaction and resumes on new native usage',async()=>{
  const usage=(id,totalTokens)=>({type:'assistant/message',data:{message:{id,source:{provider:'p',model:'m'}},usage:{inputTokens:100,cacheReadTokens:totalTokens-200,outputTokens:100,totalTokens}}});
  const compacted=await projectTokens([
    {type:'request/context',data:{provider:'p',model:'m',contextWindow:200000}},
    usage('old',90000),{type:'compaction/start',data:{compactionId:'c'}},{type:'compaction/end',data:{compactionId:'c'}},
  ]);
  assert.equal(compacted.total,90000,'cumulative usage survives compaction');
  assert.equal(compacted.context,null,'pre-compaction occupancy is not current');
  assert.equal(compacted.contextWindow,200000);
  assert.equal(compacted.contextState,'awaiting_usage');
  const resumed=await projectTokens([
    {type:'request/context',data:{provider:'p',model:'m',contextWindow:200000}},
    usage('old',90000),{type:'compaction/end',data:{compactionId:'c'}},usage('new',12000),
  ]);
  assert.equal(resumed.context,12000);assert.equal(resumed.contextState,'reported');
});
test('DSH model switch hides the old model occupancy and window until the next request',async()=>{
  const before=await projectTokens([
    {type:'request/context',data:{provider:'p',model:'m1',contextWindow:200000}},
    {type:'assistant/message',data:{message:{id:'a',source:{provider:'p',model:'m1'}},usage:{inputTokens:100,cacheReadTokens:40000,outputTokens:100,totalTokens:40200}}},
    {type:'model/selection',data:{provider:'p',model:'m2'}},
  ]);
  assert.equal(before.context,null,'old occupancy cannot describe the new model');
  assert.equal(before.contextWindow,null,'old window cannot describe the new model');
  assert.equal(before.contextState,'awaiting_usage');
  const after=await projectTokens([
    {type:'request/context',data:{provider:'p',model:'m1',contextWindow:200000}},
    {type:'assistant/message',data:{message:{id:'a',source:{provider:'p',model:'m1'}},usage:{inputTokens:100,cacheReadTokens:40000,outputTokens:100,totalTokens:40200}}},
    {type:'model/selection',data:{provider:'p',model:'m2'}},
    {type:'request/context',data:{provider:'p',model:'m2',contextWindow:500000}},
    {type:'assistant/message',data:{message:{id:'b',source:{provider:'p',model:'m2'}},usage:{inputTokens:100,cacheReadTokens:5000,outputTokens:100,totalTokens:5200}}},
  ]);
  assert.equal(after.context,5200);assert.equal(after.contextWindow,500000);assert.equal(after.contextState,'reported');
});

test('native activity overrides an unrelated online host during recovery',async()=>{
  let activity='running';const receipts=new Map(),events=[];
  const tasks=new CrossHarnessTasks(path.join(root,'native-activity.sqlite'),{
    submit:async command=>{receipts.set(command.requestId,{state:'accepted',threadId:'native-child'});events.push({type:'turn.started',threadId:'native-child',turnId:'turn',requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()});},
    receipt:async id=>receipts.get(id),requestThread:()=>undefined,events:async()=>events,running:()=>false,connected:()=>true,activity:async()=>activity,allowsUnattributedStart:()=>false,interrupt:async()=>{},relate:()=>{},
  });
  try{
    const task=await tasks.create({id:'native-activity',parentId:'parent',projectPath:project,model:'gpt-6.1-sol',text:'inspect'});
    assert.equal(task.state,'running');
    activity='unknown';assert.equal((await tasks.inspect(task.id)).state,'unknown','online CLI host cannot confirm a disconnected native task finished');
    activity='running';assert.equal((await tasks.inspect(task.id)).state,'running','a live native task must keep its lease');
    activity='idle';assert.equal((await tasks.inspect(task.id)).state,'interrupted','native idle confirmation recovers the missing terminal event');
  }finally{await tasks.close();}
});
test('followup persists the narrowed policy and cannot widen it again',async()=>{
  const file=path.join(root,'tasks.sqlite'),receipts=new Map(),histories=new Map(),submitted=[];let sequence=0;
  const service=new CrossHarnessTasks(file,{
    submit:async command=>{submitted.push(command);const child=command.threadId||'zcode-child-'+(++sequence),turn='t-'+submitted.length,time=Date.now()+10;
      receipts.set(command.requestId,{state:'accepted',threadId:child});histories.set(child,[{type:'turn.started',threadId:child,turnId:turn,requestId:command.requestId,createdAt:new Date(time).toISOString()},{type:'turn.completed',threadId:child,turnId:turn,status:'completed',createdAt:new Date(time+1).toISOString()}]);},
    receipt:async id=>receipts.get(id),requestThread:()=>undefined,events:async id=>histories.get(id)||[],running:()=>false,connected:()=>true,allowsUnattributedStart:()=>false,interrupt:async()=>{},relate:()=>{},
  });
  try{
    const first=await service.create({id:'create',parentId:'root',projectPath:project,model:'zcode::demo',text:'inspect',writablePaths:['allowed'],approval:'full'});
    assert.equal(JSON.parse(first.taskPolicy).approval,'full');
    const next=await service.followup(first.id,{id:'followup',text:'read',accessMode:'read',approval:'ask'});
    assert.equal(next.accessMode,'read');assert.equal(JSON.parse(next.taskPolicy).readOnly,true);
    assert.equal(submitted.at(-1).subagentPolicy.readOnly,true);
    assert.equal(submitted.at(-1).subagentPolicy.approval,'ask');
    await assert.rejects(service.followup(first.id,{id:'widen',text:'write',accessMode:'write'}),/不能扩大/);
    const resumed=new CrossHarnessTasks(file,{...service.port});
    try{assert.equal(JSON.parse((await resumed.inspect(first.id)).taskPolicy).readOnly,true);}finally{await resumed.close();}
    const db=new DatabaseSync(file,{readOnly:true});assert.equal(db.prepare('SELECT taskPolicy FROM rounds ORDER BY rowid DESC LIMIT 1').get().taskPolicy,next.taskPolicy);db.close();
  }finally{await service.close();}
});
