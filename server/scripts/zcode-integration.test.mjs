import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {ZcodeConnection,zcodeRun,readZcodeCatalog,controlZcodeSession,configureZcodeControl,closeZcodeConnections,terminalRecheckDefaults} from '../src/services/zcodeClient.ts';
import {WebSocketServer} from 'ws';
import {zcodeSessionTokens} from '../src/services/zcodeUsage.ts';
import {readZcodeUsage} from '../../components/local-console/src/zcode-usage.mjs';
import {ExternalUsage} from '../../components/local-console/src/external-usage.mjs';
import {requestRecord} from '../../components/local-console/src/request-records.mjs';
import {zcodeToolStream} from '../src/services/zcodeStream.ts';
import {zcodeRecoveryInputPrefix,zcodeRecoveryPrompt} from '../src/services/zcodeRecovery.ts';
import {readZcodeAccount,resetZcodeAccountCache} from '../src/services/zcodeAccount.ts';

function fixture(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-native-'));
 const oldBase=process.env.ZCODE_DATA_BASE_DIR,oldConfig=process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,oldPersonal=process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,oldBridge=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
 const file=path.join(home,'provider.json');fs.writeFileSync(file,JSON.stringify({revision:1,config:{providerConfigRules:{providerRules:[]}}}));
 // Point workspace resolution at an absent bridge config so tests never probe
 // the real shared backend status socket.
 process.env.ZCODE_DATA_BASE_DIR=home;process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=file;process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=path.join(home,'personal.json');process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=path.join(home,'zcode-bridge.json');
 t.after(()=>{for(const [key,value] of [['ZCODE_DATA_BASE_DIR',oldBase],['ZCODE_BUILTIN_PROVIDER_CONFIG_FILE',oldConfig],['ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',oldPersonal],['CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG',oldBridge]])if(value===undefined)delete process.env[key];else process.env[key]=value;fs.rmSync(home,{recursive:true,force:true});});
 return home;
}
const usage={inputTokens:120,outputTokens:30,totalTokens:150,reasoningTokens:10,cacheReadTokens:90,cacheCreationTokens:0};

test('native goal control preserves the session and compaction waits for its real terminal notification',async t=>{
 fixture(t);
 for(const reason of ['session_compacted','session_compact_failed']){
  let child,accepted=false;
  const launch=()=>child=processMock(({id,method,params},emit)=>{
   assert.notEqual(method,'session/send');assert.notEqual(method,'session/create');assert.notEqual(method,'session/close');
   if(method==='session/compact'){
    emit({id,result:{compact:{state:'accepted'}}});
    setTimeout(()=>emit({method:'state.updated',params:{sessionId:params.sessionId,reason}}),10);
   }else emit({id,result:method==='session/goal'?{snapshot:{projection:{target:{targetId:'goal-1',objective:params.objective,status:'active'}}}}:{}});
  });
  const options=[{command:process.execPath,args:['fixture.cjs'],source:'configured'},process.cwd(),'sess_control'];
  await assert.rejects(controlZcodeSession(...options,'session/goal',{action:'set',objective:'完整完成任务'},launch),/需要启用共享后端/);
  assert(!child.requests.some(row=>row.method==='session/goal'||row.method==='session/resume'));
  const goal=await controlZcodeSession(...options,'session/goal',{action:'show',objective:'完整完成任务'},launch);
  assert.equal(goal.snapshot.projection.target.objective,'完整完成任务');
  assert.equal(child.requests.find(row=>row.method==='session/goal').params.sessionId,'sess_control');
  const operation=controlZcodeSession(...options,'session/compact',{},launch,()=>{accepted=true;});
  if(reason==='session_compacted')await operation;else await assert.rejects(operation,/压缩失败/);
  assert(accepted);assert(child.requests.some(row=>row.method==='session/subscribe'));
 }
 const settings=[];
 await configureZcodeControl(async(method,params)=>settings.push({method,params}),'sess_control',{model:'zcode::account%3Astart/GLM-5.3',effort:'max',permission:'full'});
 assert.deepEqual(settings.map(row=>row.method),['session/setModel','session/setMode']);
 assert.equal(settings[0].params.model.providerId,'account:start');
 assert.equal(settings[0].params.model.options.reasoningLevel,'max');
 assert.equal(settings[1].params.mode,'yolo');
});
test('ZCode reads native Coding Plan credential keys and derives idle and highspeed entitlement',async t=>{
 const home=fixture(t),dir=path.join(home,'.zcode','v2');fs.mkdirSync(dir,{recursive:true});
 const providerId='account:bigmodel-individual-coding-plan',idle='account:bigmodel-offpeak-idle-plan',fast='account:bigmodel-highspeed-card';
 const rules=[[providerId,'individual-coding-plan','bigmodel'],[idle,'off-peak','bigmodel'],[fast,'highspeed','bigmodel'],['account:zai-offpeak-idle-plan','off-peak','zai']].map(([providerId,mode,accountType])=>({providerId,config:{access:{type:'zhipu-account',mode,accountType},builtinModelIds:['GLM-5.3']}}));
 fs.writeFileSync(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,JSON.stringify({revision:1,config:{providerConfigRules:{providerRules:rules}}}));
 fs.writeFileSync(path.join(dir,'setting.json'),JSON.stringify({providerFamilyDomain:'bigmodel',providerFamilyConnectionSelections:{bigmodel:{kind:'individual-coding-plan'}}}));
 const credentials={'oauth:bigmodel:user_info':JSON.stringify({id:'fixture-user'}),[`account-provider:coding-plan:${providerId}:account:fixture-user:api-key`]:'fixture-key'};
 fs.writeFileSync(path.join(dir,'credentials.json'),JSON.stringify(credentials));
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});let requests=0;
 globalThis.fetch=async url=>{assert.equal(url,'https://bigmodel.cn/api/biz/subscription/list');requests++;return Response.json({success:true,data:[{status:'VALID',inCurrentPeriod:true,productName:'GLM Coding Plan'}]});};
 const account=await readZcodeAccount(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
 assert.equal(requests,1);
 for(const id of [providerId,idle,fast]){
  assert.equal(account.snapshot.providers[id].access.entitled,true);assert.equal(account.snapshot.states[id].availability,'available');
  const auth=await account.auth({providerId:id,modelSelection:{providerId:id,modelId:'GLM-5.3'}});
  assert.equal(auth.headersApplied,true);assert.equal(auth.requestAuth.apiKey,'fixture-key');
 }
 assert.equal(account.snapshot.providers['account:zai-offpeak-idle-plan'].access.entitled,false);
 const unchanged=await readZcodeAccount(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
 assert.equal(unchanged.snapshot.revision,account.snapshot.revision,'unchanged accounts must not trigger a native account reset');
 credentials[`account-provider:coding-plan:${providerId}:account:fixture-user:api-key`]='next-key';
 fs.writeFileSync(path.join(dir,'credentials.json'),JSON.stringify(credentials));
 const switched=await readZcodeAccount(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
 assert.notEqual(switched.snapshot.revision,account.snapshot.revision,'credential changes must invalidate resident account configuration');
 assert.equal((await account.auth({providerId,modelSelection:{providerId,modelId:'GLM-5.3'}})).headersApplied,false);
 globalThis.fetch=async()=>Response.json({success:true,data:[]});
 // Entitlement is account data, not a credential change. The plan cache keeps
 // the first paid result until its window expires; clear it for this fixture so
 // the expired plan path is tested explicitly.
 resetZcodeAccountCache();
 const expired=await readZcodeAccount(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
 for(const id of [providerId,idle,fast])assert.equal(expired.snapshot.providers[id].access.entitled,false);
});
function processMock(onRequest,onResponse=()=>{}){
 let exit;const done=new Promise(resolve=>exit=resolve),stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
 let buffer='';const requests=[];
 const emit=value=>stdout.write(JSON.stringify(value)+'\n');
 stdin.on('data',data=>{buffer+=data;for(let index;(index=buffer.indexOf('\n'))>=0;){const value=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);requests.push(value);setImmediate(()=>value.method?onRequest(value,emit,exit):onResponse(value,emit,exit));}});
 return {stdin,stdout,stderr,then:done.then.bind(done),kill:()=>{stdout.end();stderr.end();exit({exitCode:0});},requests,emit,exit};
}

test('ZCode preflight failure keeps the created native session and does not submit a prompt',async t=>{
 fixture(t);let child;
 const launch=()=>child=processMock(({id,method},emit)=>emit(method==='session/setMode'?{id,error:{code:-1,message:'fixture failure'}}:{id,result:{}}));
 const run=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),model:'account/GLM-5.3',prompt:'fixture',parentThreadId:'zcode-parent',subagentMcp:true,approve:async()=>true,ask:async()=>null},launch);
 const dispatch=await run.promptDispatch;assert.equal(dispatch.phase,'not_started');assert.match(dispatch.session,/^sess_/);
 assert.equal((await run).exitCode,1);
 assert(!child.requests.some(request=>request.method==='session/send'));
 assert.equal(dispatch.session,child.requests.find(request=>request.method==='session/create').params.sessionId);
 const server=child.requests.find(request=>request.method==='session/create').params.mcpServers[0];
 assert.equal(server.isolation,'session');assert.deepEqual(server.env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'zcode-parent'}]);
});

test('native model catalog reads image capability from the input-format object',async t=>{
 fixture(t);let child;
 const launch=()=>child=processMock(({id,method},emit)=>emit({id,result:method==='session/create'?{settings:{model:{available:[
  {ref:{providerId:'account',modelId:'GLM-5.3'},label:'GLM-5.3',contextWindow:1000000,properties:{inputFormat:{supportsText:true,supportsImage:true}}}
 ]}}}:{}}));
 const catalog=await readZcodeCatalog({command:process.execPath,args:['fixture.cjs'],source:'configured'},process.cwd(),launch);
 assert.equal(catalog.supportsImages,true);assert.equal(catalog.models.length,1);
 assert(child.requests.some(row=>row.method==='session/create'&&row.params.persistence==='deferred'));
 assert(child.requests.some(row=>row.method==='session/close'&&row.params.expectedPersistence==='deferred'));
});

test('OpenCode Go runs and stays in the catalog when the ZCode account cannot be decrypted',async t=>{
 const home=fixture(t),dir=path.join(home,'.zcode','v2');
 const account='account:bigmodel-start-plan',provider='opencode-go-responses',model='deepseek-v4.1-flash';
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(dir,'setting.json'),JSON.stringify({providerFamilyDomain:'bigmodel'}));
 fs.writeFileSync(path.join(dir,'credentials.json'),JSON.stringify({'oauth:bigmodel:user_info':'enc:v2:os:fixture:a.b.c'}));
 fs.writeFileSync(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,JSON.stringify({revision:1,config:{providerConfigRules:{providerRules:[
  {providerId:account,config:{access:{type:'zhipu-account',accountType:'bigmodel',mode:'start-plan'}}}
 ]}}}));
 const executable={command:process.execPath,args:['fixture.cjs'],source:'configured'};
 let child,auth;
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='provider/updateAccountConfig')assert.equal(params.providers[account].access.entitled,false);
  if(method==='session/create'&&params.model)assert.deepEqual(params.model,{providerId:provider,modelId:model,options:{reasoningLevel:'max'}});
  const available=[{ref:{providerId:provider,modelId:model},label:model}];
  emit({id,result:method==='session/create'?{settings:{model:{available}}}:method==='session/read'?{projection:{sessionId:params.sessionId,status:'idle'}}:{}});
  if(method==='session/send'){
   assert.deepEqual(params.modelSelection,{providerId:provider,modelId:model,options:{reasoningLevel:'max'}});
   emit({id:'custom-auth',method:'interaction/requestProviderRuntimeHeaders',params:{providerId:provider}});
  }
 },(row,emit)=>{
  auth=row.result;
  const sessionId=child.requests.find(request=>request.method==='session/send').params.sessionId;
  emit({method:'session/event',params:{sessionId,type:'turn.completed',payload:{response:'done'}}});
 });
 const catalog=await readZcodeCatalog(executable,home,launch);
 assert.deepEqual(catalog.models.map(entry=>entry.model),['zcode::'+provider+'/'+model]);
 const run=zcodeRun({executable,cwd:home,model:provider+'/'+model,effort:'max',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 run.stdout.resume();
 assert.equal((await run).exitCode,0);
 assert.deepEqual(auth,{headersApplied:false});
 assert(!child.requests.some(row=>row.method==='provider/updateAccountConfig'));
 assert.match((await readZcodeAccount(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)).reason,/无法读取 ZCode 本机凭据/);
});

test('ZCode streams a turn, handles approval and questions, and keeps persistent native history',async t=>{
 fixture(t);let child,permission=false,question=false;
 const launch=()=>child=processMock((request,emit)=>{
  const {id,method,params}=request;
  if(method==='session/send'){
   assert.deepEqual(params.attachments,[{kind:'image',localPath:'/fixture/photo.png',mimeType:'image/png',filename:'photo.png',sizeBytes:68}]);
   emit({id,result:{accepted:true}});
   emit({id:'permission',method:'interaction/requestPermission',params:{sessionId:params.sessionId,toolName:'Bash',input:{command:'fixture'}}});
   emit({id:'question',method:'interaction/requestUserInput',params:{sessionId:params.sessionId,questions:[{question:'选择',header:'测试',options:[{label:'A'}]}]}});
   emit({method:'session/event',params:{sessionId:params.sessionId,type:'model.streaming',payload:{kind:'text_delta',delta:'正文',partId:'answer'}}});
   emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',payload:{response:'正文',resultType:'success'}}});
  }else emit({id,result:method==='session/usage'?usage:method==='session/read'?{projection:{contextUsed:42,contextWindow:200000}}:{}});
 });
 const run=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account%3Abigmodel-start-plan/GLM-5.3',prompt:'fixture',images:[{absolutePath:'/fixture/photo.png',mime:'image/png',name:'photo.png',size:68}],approve:async()=>{permission=true;return true;},ask:async()=>{question=true;return {'选择':'A'};}},launch);
 const output=[];run.stdout.on('data',data=>output.push(...data.toString().trim().split('\n').map(JSON.parse)));
 assert.equal((await run.promptDispatch).phase,'written');
 assert.equal((await run).exitCode,0);assert(permission&&question);
 assert(child.requests.some(r=>r.method==='session/resume'&&r.params.sessionId==='sess_existing'));
 assert(!child.requests.some(r=>r.method==='session/create'||r.method==='session/close'));
 const result=output.find(row=>row.type==='result');assert.equal(result.usage.context_used,42);assert.equal(result.usage.total_tokens,150);assert.equal(result.usage.cumulative,true);
 assert.equal(output.filter(row=>row.type==='assistant').map(row=>row.message.content[0].text).join(''),'正文');
 assert.equal(child.requests.find(row=>row.id==='permission').result.decision,'allow');
});

test('a desktop-created session can continue through its inherited subagent config callback',async t=>{
 fixture(t);let child;
 const sid='sess_desktop';
 const launch=()=>child=processMock(({id,method},emit)=>{
  emit({id,result:method==='session/usage'?usage:method==='session/read'?{projection:{contextUsed:42,contextWindow:1000000}}:{accepted:true}});
  if(method==='session/send')emit({id:'subagent-config',method:'subagents/readRuntimeConfig',params:{sessionId:sid}});
 },(response,emit)=>{
  if(response.id!=='subagent-config')return;
  assert.deepEqual(response.result,{kind:'built-in-fallback'});
  emit({method:'session/event',params:{sessionId:sid,type:'model.streaming',payload:{kind:'text_delta',delta:'继续执行',partId:'answer'}}});
  emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',payload:{response:'继续执行',resultType:'success'}}});
 });
 const run=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),session:sid,model:'account/GLM-5.3',prompt:'继续',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=[];run.stdout.on('data',data=>output.push(...data.toString().trim().split('\n').map(JSON.parse)));
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'继续执行');
 assert.equal(child.requests.filter(row=>row.method==='session/send').length,1);
 assert(!child.requests.some(row=>row.method==='session/create'||row.method==='session/stop'||row.method==='session/close'));
});

test('unsupported reverse requests use method-not-found and identify the method without its payload',async()=>{
 const child=processMock(()=>{}),client=new ZcodeConnection({command:'fixture',source:'configured'},process.cwd(),{},async()=>{throw Object.assign(Error('private request payload'),{code:-32601});},()=>child);
 try{
  child.emit({id:'unsupported',method:'optional/futureCapability',params:{private:'sensitive'}});
  await new Promise(resolve=>setImmediate(resolve));
  const response=child.requests.find(row=>row.id==='unsupported');
  assert.equal(response.error.code,-32601);
  assert(response.error.message.includes('optional/futureCapability'));
  assert(!JSON.stringify(response).includes('sensitive'));
  assert(!JSON.stringify(response).includes('private request payload'));
 }finally{client.close();}
});

test('ZCode process exit rejects pending RPC immediately',async()=>{
 const child=processMock(()=>{}),client=new ZcodeConnection({command:'fixture',source:'configured'},process.cwd(),{},async()=>{},()=>child);
 const pending=client.request('session/resume',{sessionId:'missing'});child.exit({exitCode:7});await assert.rejects(pending,/退出 \(7\)/);
});

for(const noPreempt of [false,true])test(noPreempt
 ?'ZCode leaves peer guidance queued without preempting the current turn'
 :'ZCode reports a guide after the native queue accepts sendQueuedNow',async t=>{
 fixture(t);let child,queued=false,promoted=false,markReady,markRead;
 const ready=new Promise(resolve=>markReady=resolve),read=new Promise(resolve=>markRead=resolve);
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/send'){emit({id,result:{accepted:true}});markReady();return;}
  if(method==='v4/command'){
   if(params.type==='sendQueuedNow'){
    const sent=child.requests.find(row=>row.method==='v4/command'&&row.params.type==='sendText');
    assert.equal(params.sessionId,'sess_existing');
    assert.equal(params.payload.queueItemId,'queue_'+sent.params.commandId);
    promoted=true;emit({id,result:{status:'accepted'}});return;
   }
   assert.equal(params.type,'sendText');assert.equal(params.sessionId,'sess_existing');
   assert.equal(params.payload.requestedDelivery,'guide');assert.equal(params.payload.text,'调整方向');
   queued=true;
   emit({method:'session/event',params:{sessionId:'sess_existing',type:'turn.steerQueued',payload:{pendingInputId:'guide',delivery:'queue',intent:{sourceCommandId:params.commandId,admittedDelivery:'queue'}}}});
   emit({id,result:{status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:params.commandId}}});return;
  }
  if(method==='session/events'){emit({id,result:{events:[{type:'turn.steerQueued',payload:{inputId:child.requests.find(row=>row.method==='v4/command').params.commandId,delivery:'queue'}}]}});return;}
  emit({id,result:method==='session/usage'?usage:method==='session/read'?{projection:{}}:{}});
  if(method==='session/read')markRead();
 });
 const run=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account%3Abigmodel-start-plan/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 const output=[];run.stdout.on('data',data=>output.push(...data.toString().trim().split('\n').map(JSON.parse)));
 t.after(()=>run.kill());await ready;
 const delivery=await run.steer('调整方向',[{absolutePath:'/fixture/photo.png',mime:'image/png',name:'photo.png',size:68}],undefined,undefined,undefined,{noPreempt});
 assert.equal(promoted,!noPreempt);
 assert.equal(delivery,noPreempt?'queue':'guide');
 assert.deepEqual(child.requests.find(row=>row.method==='v4/command').params.payload.attachments,[{ref:'/fixture/photo.png',mime:'image/png',fileName:'photo.png',bytes:68}]);
 child.emit({method:'session/event',params:{sessionId:'sess_existing',type:'turn.completed',payload:{response:'第一轮',resultType:'success'}}});
 await read;await new Promise(resolve=>setImmediate(resolve));
 assert(!output.some(row=>row.type==='result'));
 queued=false;
 child.emit({method:'session/event',params:{sessionId:'sess_existing',type:'turn.steerDrained',payload:{pendingInputIds:['guide']}}});
 child.emit({method:'session/event',params:{sessionId:'sess_existing',type:'turn.started',payload:{}}});
 child.emit({method:'session/event',params:{sessionId:'sess_existing',type:'turn.completed',payload:{response:'引导结果',resultType:'success'}}});
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'引导结果');
 assert.equal(child.requests.filter(row=>row.method==='session/send').length,1);
 await assert.rejects(run.steer('已结束'),/不可引导/);
});

function fastTerminalRecheck(t,patch={}){
 const previous={...terminalRecheckDefaults};
 Object.assign(terminalRecheckDefaults,{intervalMs:2,hardAttempts:200,residualAttempts:3,...patch});
 t.after(()=>Object.assign(terminalRecheckDefaults,previous));
}
const collectOutput=run=>{const output=[];run.stdout.on('data',data=>output.push(...data.toString().trim().split('\n').map(JSON.parse)));return output;};
const waitFor=async(check,attempts=300)=>{for(let index=0;index<attempts&&!check();index++)await new Promise(resolve=>setTimeout(resolve,2));assert(check());};

test('a terminal whose projection still shows the same live turn does not finish the run',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let projection={status:'running',currentTurnId:'turn-1'};
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.started',turnId:'turn-1',seq:1,payload:{}}});
  emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',turnId:'turn-1',seq:2,payload:{response:'第一轮结果'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=2);
 assert(!output.some(row=>row.type==='result'),'the run must stay open while the projection still shows the turn live');
 projection={status:'idle'};
 assert.equal((await run).exitCode,0);
 assert.equal(output.filter(row=>row.type==='result').length,1);
 assert.equal(output.find(row=>row.type==='result').result,'第一轮结果');
});

test('a projection with an accepted pending steer input holds the terminal until it clears',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let projection={status:'idle',pendingSteerInputs:[{id:'queue_next'}]};
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method==='session/send')emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',payload:{response:'本轮结果'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=2);
 assert(!output.some(row=>row.type==='result'),'an accepted next input in the projection must not be lost to the first terminal');
 projection={status:'idle'};
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'本轮结果');
});

test('residual projection activity with no live turn finishes after the bounded recheck',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 const projection={status:'idle',target:{status:'active'},pendingPermissions:[{id:'p1'}],backgroundJobs:[{state:'running'}]};
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method==='session/send')emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',payload:{response:'残留结果'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'残留结果');
 assert.equal(reads,4,'initial read plus the three residual rechecks, then the original result stands');
 assert.equal(child.stdin.writableEnded,true,'a busy projection must not keep the connection reusable');
});

test('a delayed terminal from the previous turn does not preempt the live turn',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let projection={status:'running',currentTurnId:'turn-1'};
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await run.promptDispatch;
 const emitEvent=(type,turnId,seq,payload={})=>child.emit({method:'session/event',params:{sessionId:'sess_existing',type,turnId,seq,payload}});
 emitEvent('turn.started','turn-1',1);
 emitEvent('turn.completed','turn-1',2,{response:'旧轮结果'});
 await waitFor(()=>reads>=1);
 projection={status:'running',currentTurnId:'turn-2'};
 emitEvent('turn.started','turn-2',3);
 emitEvent('turn.completed','turn-1',2,{response:'旧轮结果'});
 await new Promise(resolve=>setTimeout(resolve,25));
 assert(!output.some(row=>row.type==='result'),'the stale terminal must not finish the new turn');
 projection={status:'idle'};
 emitEvent('turn.completed','turn-2',4,{response:'新轮结果'});
 assert.equal((await run).exitCode,0);
 assert.equal(output.filter(row=>row.type==='result').length,1);
 assert.equal(output.find(row=>row.type==='result').result,'新轮结果');
});

test('a failed terminal keeps its error after the live projection settles',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let projection={status:'running',currentTurnId:'turn-1'};
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.started',turnId:'turn-1',seq:1,payload:{}}});
  emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.failed',turnId:'turn-1',seq:2,payload:{error:{message:'模型调用失败'}}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=2);
 assert(!output.some(row=>row.type==='result'));
 projection={status:'idle'};
 assert.equal((await run).exitCode,1);
 const result=output.find(row=>row.type==='result');
 assert.equal(result.is_error,true);assert.equal(result.result,'模型调用失败');
});

test('an idle projection finishes a normal terminal on the first read',async t=>{
 fixture(t);let child,reads=0;
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection:{status:'idle'}}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method==='session/send')emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',payload:{response:'正常结果'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'正常结果');
 assert.equal(reads,1);
});

const EXEC_A='exec_11111111-1111-4111-8111-111111111111';
const EXEC_B='exec_22222222-2222-4222-8222-222222222222';
const bgLaunch=(emit,sid,seq,callId,execId,command='sleep 70')=>{
 emit({method:'session/event',params:{sessionId:sid,type:'model.streaming',turnId:'turn-1',seq:seq++,payload:{kind:'tool_call',toolCallId:callId,toolName:'Bash',input:{command,run_in_background:true}}}});
 emit({method:'session/event',params:{sessionId:sid,type:'tool.updated',turnId:'turn-1',seq:seq++,payload:{kind:'result',toolCallId:callId,toolName:'Bash',result:{success:true,content:[{type:'text',text:`Command running in background with ID: ${execId}. Output is being written to: C:\\Temp\\out.log. You will be notified when it completes.`}]}}}});
 return seq;
};
const bgNotification=(child,sid,turnId,seq,execId,response)=>{
 child.emit({method:'session/event',params:{sessionId:sid,type:'turn.started',turnId,seq:seq++,payload:{backgroundSource:'bash',originMeta:{backgroundSource:'bash',workId:execId,title:'fixture'},input:`<task-notification>\n<task-id>${execId}</task-id>\n<status>completed</status>\n</task-notification>`}}});
 child.emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',turnId,seq:seq++,payload:{response}}});
};

test('a background Bash job holds the run until its notification turn settles',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let jobs=[{taskId:EXEC_A,toolCallId:'call_bg',toolName:'Bash',taskKind:'bash',status:'running'}];
 let turnCount=1,eventSeq=40;
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection:{sessionId:params.sessionId,status:'idle',turnCount,backgroundJobs:jobs},runtime:{eventSeq}}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  const sid=params.sessionId;let seq=1;
  emit({method:'session/event',params:{sessionId:sid,type:'turn.started',turnId:'turn-1',seq:seq++,payload:{input:'fixture'}}});
  seq=bgLaunch(emit,sid,seq,'call_bg',EXEC_A);
  emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',turnId:'turn-1',seq:seq++,payload:{response:'ZCODE_BG_LAUNCHED'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=3);
 assert(!output.some(row=>row.type==='result'),'the launch turn must not publish while its owned background job is still running');
 jobs=[{...jobs[0],status:'completed'}];turnCount=2;eventSeq=41;
 bgNotification(child,'sess_existing','turn-2',5,EXEC_A,'后续状态：后台任务已完成，退出码 0。');
 assert.equal((await run).exitCode,0);
 assert.equal(output.filter(row=>row.type==='result').length,1);
 assert.equal(output.find(row=>row.type==='result').result,'后续状态：后台任务已完成，退出码 0。');
});

test('an async native Agent keeps the approval handler after the parent turn completes',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0,approvals=0;
 const sid='sess_existing',agentId='agent_11111111-1111-4111-8111-111111111111';
 let jobs=[{taskId:agentId,toolCallId:'call_agent',toolName:'Agent',taskKind:'subagent',status:'running'}];
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){
   reads++;
   emit({id,result:{projection:{status:'idle',backgroundJobs:jobs}}});
   return;
  }
  if(!method)return;
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  emit({method:'session/event',params:{sessionId:sid,type:'tool.updated',turnId:'turn-1',seq:1,payload:{
   toolCallId:'call_agent',toolName:'Agent',result:{content:[{type:'text',text:`Async agent launched successfully.\nagentId: ${agentId}`}]},
  }}});
  emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',turnId:'turn-1',seq:2,payload:{response:'已派发'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:sid,model:'account/GLM-5.3',prompt:'fixture',
  approve:async()=>{approvals++;return true;},ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=8||output.some(row=>row.type==='result'));
 assert.equal(output.some(row=>row.type==='result'),false,'a live native child must outlast the residual activity timeout');
 child.emit({id:'native-agent-permission',method:'interaction/requestPermission',params:{sessionId:sid,toolName:'Edit',input:{}}});
 await waitFor(()=>child.requests.some(row=>row.id==='native-agent-permission'));
 assert.equal(approvals,1);
 assert.deepEqual(child.requests.find(row=>row.id==='native-agent-permission').result,{decision:'allow'});
 jobs=[{...jobs[0],status:'completed'}];
 bgNotification(child,sid,'turn-2',3,agentId,'子代理已完成');
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'子代理已完成');
});

test('multiple owned background jobs relay through their notification turns',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let jobs=[
  {taskId:EXEC_A,toolCallId:'call_a',toolName:'Bash',taskKind:'bash',status:'running'},
  {taskId:EXEC_B,toolCallId:'call_b',toolName:'Bash',taskKind:'bash',status:'running'},
 ];
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection:{sessionId:params.sessionId,status:'idle',turnCount:1,backgroundJobs:jobs},runtime:{eventSeq:40}}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  const sid=params.sessionId;let seq=1;
  emit({method:'session/event',params:{sessionId:sid,type:'turn.started',turnId:'turn-1',seq:seq++,payload:{input:'fixture'}}});
  seq=bgLaunch(emit,sid,seq,'call_a',EXEC_A);
  seq=bgLaunch(emit,sid,seq,'call_b',EXEC_B,'sleep 90');
  emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',turnId:'turn-1',seq:seq++,payload:{response:'launched both'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=2);
 jobs=[{...jobs[0],status:'completed'},jobs[1]];
 bgNotification(child,'sess_existing','turn-2',10,EXEC_A,'A 已完成');
 const afterFirst=reads;
 await waitFor(()=>reads>=afterFirst+2);
 assert(!output.some(row=>row.type==='result'),'the second owned job is still running after the first notification');
 jobs=[jobs[0],{...jobs[1],status:'failed'}];
 bgNotification(child,'sess_existing','turn-3',12,EXEC_B,'B 后台失败通知');
 assert.equal((await run).exitCode,0);
 assert.equal(output.filter(row=>row.type==='result').length,1);
 assert.equal(output.find(row=>row.type==='result').result,'B 后台失败通知');
});

test('a background job from an earlier run does not block this run',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 const jobs=[{taskId:'exec_99999999-9999-4999-8999-999999999999',toolCallId:'call_other_run',toolName:'Bash',taskKind:'bash',status:'running'}];
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection:{sessionId:params.sessionId,status:'idle',turnCount:3,backgroundJobs:jobs},runtime:{eventSeq:40}}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method==='session/send')emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.completed',payload:{response:'本轮结果'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'本轮结果');
 assert.equal(reads,4,'unowned residual job only gets the short residual recheck');
});

test('an owned job that ends without a notification turn finishes after confirmation',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let jobs=[{taskId:EXEC_A,toolCallId:'call_bg',toolName:'Bash',taskKind:'bash',status:'running'}];
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection:{sessionId:params.sessionId,status:'idle',turnCount:1,backgroundJobs:jobs},runtime:{eventSeq:40}}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  const sid=params.sessionId;let seq=1;
  emit({method:'session/event',params:{sessionId:sid,type:'turn.started',turnId:'turn-1',seq:seq++,payload:{input:'fixture'}}});
  seq=bgLaunch(emit,sid,seq,'call_bg',EXEC_A);
  emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',turnId:'turn-1',seq:seq++,payload:{response:'ZCODE_BG_LAUNCHED'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=2);
 assert(!output.some(row=>row.type==='result'));
 jobs=[{...jobs[0],status:'lost'}];
 await waitFor(()=>output.some(row=>row.type==='result'));
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'ZCODE_BG_LAUNCHED');
});

test('a failed background job reports through its notification turn without failing the run',async t=>{
 fixture(t);fastTerminalRecheck(t);let child,reads=0;
 let jobs=[{taskId:EXEC_A,toolCallId:'call_bg',toolName:'Bash',taskKind:'bash',status:'running'}];
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read'){reads++;emit({id,result:{projection:{sessionId:params.sessionId,status:'idle',turnCount:1,backgroundJobs:jobs},runtime:{eventSeq:40}}});return;}
  emit({id,result:method==='session/usage'?usage:{accepted:true}});
  if(method!=='session/send')return;
  const sid=params.sessionId;let seq=1;
  emit({method:'session/event',params:{sessionId:sid,type:'turn.started',turnId:'turn-1',seq:seq++,payload:{input:'fixture'}}});
  seq=bgLaunch(emit,sid,seq,'call_bg',EXEC_A);
  emit({method:'session/event',params:{sessionId:sid,type:'turn.completed',turnId:'turn-1',seq:seq++,payload:{response:'ZCODE_BG_LAUNCHED'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'fixture',approve:async()=>true,ask:async()=>null},launch);
 t.after(()=>run.kill());const output=collectOutput(run);
 await waitFor(()=>reads>=2);
 jobs=[{...jobs[0],status:'failed'}];
 bgNotification(child,'sess_existing','turn-2',5,EXEC_A,'后台命令失败（退出码 1）');
 assert.equal((await run).exitCode,0);
 assert.equal(output.find(row=>row.type==='result').result,'后台命令失败（退出码 1）');
});

test('ZCode snapshots replace cumulative totals and keep context separate',()=>{
 const first=zcodeSessionTokens({input_tokens:100,output_tokens:20,total_tokens:120,context_used:50,context_window:200000});
 const second=zcodeSessionTokens({input_tokens:140,output_tokens:30,total_tokens:170},first);
 assert.equal(second.total,170);assert.equal(second.input,140);assert.equal(second.last,null);assert.equal(second.context,50);assert.equal(second.contextWindow,200000);
 assert.equal(zcodeSessionTokens({input_tokens:140,output_tokens:30,total_tokens:170},second).total,170);
});

test('native request metering retains timing, failures and stable history across refresh and deletion',async t=>{
 const home=fixture(t),folder=path.join(home,'.zcode','cli','db');fs.mkdirSync(folder,{recursive:true});
 const dbFile=path.join(folder,'db.sqlite'),db=new DatabaseSync(dbFile),now=Date.now();
 db.exec('CREATE TABLE model_usage(id TEXT,session_id TEXT,model_id TEXT,provider_id TEXT,status TEXT,started_at INTEGER,duration_ms INTEGER,time_to_first_token_ms INTEGER,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_input_tokens INTEGER,error_code TEXT)');
 const put=db.prepare('INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
 put.run('r1','s1','GLM-5.3','account:bigmodel-start-plan','completed',now,2000,400,100,20,5,80,'old_timeout');
 put.run('r2','s1','GLM-5.3','account:bigmodel-start-plan','error',now+1,500,null,0,0,0,0,'capacity');db.close();
 const raw=readZcodeUsage(home),row=requestRecord(raw.rows[0],{id:'r1',source:'zcode'});
 assert.equal(row.totalTokens,120);assert.equal(row.averageTPS,10);assert.equal(row.firstTextMs,null);assert.equal(row.firstOutputMs,400);assert.equal(row.provider,'account:bigmodel-start-plan');
 assert.equal(requestRecord(raw.rows[1],{source:'zcode'}).failed,true);
 assert.equal(row.failed,false);assert.equal(row.errorCode,null);
 const history=new ExternalUsage(home,{dir:path.join(home,'history'),refreshMs:0});
 const refreshed=async()=>{
  await history.zcode('year');
  await history.backgroundRefreshes.get('zcode');
  const summary=await history.zcode('year');
  await history.backgroundRefreshes.get('zcode');
  return summary;
 };
 const first=await refreshed(),second=await refreshed();assert.equal(first.totals.requests,2);assert.equal(second.totals.requests,2);assert.equal(second.totals.input,100);
 fs.unlinkSync(dbFile);assert.equal((await refreshed()).totals.requests,2);
});

test('ZCode joins streamed tool inputs, omitted-input lifecycle events and structured results',()=>{
 const records=[],event=zcodeToolStream(record=>records.push(record));
 event('model.streaming',{kind:'tool_call',toolCallId:'call',toolName:'Bash',input:{command:'probe'}});
 event('tool.updated',{kind:'scheduled',toolCallId:'call',toolName:'Bash',inputOmitted:true});
 event('tool.updated',{kind:'started',toolCallId:'call'});
 event('tool.updated',{kind:'progress',toolCallId:'call',outputPreview:{text:'ready',fullText:'ready',totalLines:1,totalBytes:5,linesEstimated:false}});
 event('tool.updated',{kind:'result',toolCallId:'call',result:{success:true,content:[{type:'text',text:'ready\ndone'}]}});
 event('part.upserted',{part:{id:'part',type:'tool',callID:'call',tool:'Bash',state:{status:'completed',input:{command:'probe'},output:'ready\ndone'}}});
 assert.equal(records.filter(row=>row.type==='assistant').length,1);
 assert.deepEqual(records[0].message.content[0].input,{command:'probe'});
 assert.equal(records.filter(row=>row.type==='tool_output').map(row=>row.text).join(''),'ready\ndone');
 assert.equal(records.filter(row=>row.type==='user').length,1);
 event('tool.updated',{kind:'result',toolCallId:'failed',toolName:'Read',result:{success:false,error:{message:'not found'}}});
 assert.equal(records.at(-1).message.content[0].is_error,true);
});

test('ZCode busy recovery stays in the same session beyond eight attempts without rewinding',async t=>{
 fixture(t);let child,sends=0;
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  emit({id,result:method==='session/usage'?usage:method==='session/read'?{projection:{}}:{accepted:true}});
  if(method!=='session/send')return;
  sends++;
  emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.started',payload:{}}});
  emit({method:'session/event',params:{sessionId:params.sessionId,type:sends<11?'turn.failed':'turn.completed',payload:sends<11?{error:{message:'Start Plan is busy and automatic model stream recovery reached the maximum retry count.'}}:{response:'done'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_original',model:'account/GLM-5.3',prompt:'original',approve:async()=>true,ask:async()=>null,recovery:{enabled:async()=>true,delay:()=>0}},launch);
 const records=[];run.stdout.on('data',chunk=>records.push(...chunk.toString().trim().split('\n').map(JSON.parse)));
 assert.equal((await run).exitCode,0);assert.equal(sends,11);
 const inputs=child.requests.filter(row=>row.method==='session/send');
 assert(inputs.every(row=>row.params.sessionId==='sess_original'));
 assert.equal(inputs.filter(row=>row.params.content==='original').length,1);
 assert(inputs.slice(1).every(row=>row.params.content===zcodeRecoveryPrompt&&row.params.inputId.startsWith(zcodeRecoveryInputPrefix)));
 assert(!child.requests.some(row=>row.params?.type==='retryTurn'||row.method==='session/create'));
 assert.equal(records.filter(row=>row.type==='result').length,1);
 assert.equal(records.filter(row=>row.subtype==='api_retry').length,10);
});

test('ZCode waiting recovery stops immediately and disabling recovery prevents another request',async t=>{
 fixture(t);
 for(const action of ['stop','disable']){
  let child,enabled=true,waiting;const ready=new Promise(resolve=>waiting=resolve);
  const launch=()=>child=processMock(({id,method,params},emit)=>{
   emit({id,result:method==='session/usage'?usage:method==='session/read'?{projection:{sessionId:params.sessionId,status:'idle'}}:{}});
   if(method==='session/send')emit({method:'session/event',params:{sessionId:params.sessionId,type:'turn.failed',payload:{error:{message:'Start Plan is busy'}}}});
  });
  const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_original',model:'account/GLM-5.3',prompt:'original',approve:async()=>true,ask:async()=>null,recovery:{enabled:async()=>enabled,delay:()=>action==='stop'?60000:1}},launch);
  run.stdout.on('data',chunk=>{if(chunk.toString().includes('api_retry')){if(action==='disable')enabled=false;waiting();}});
  await ready;if(action==='stop')await run.interrupt();
  assert.equal((await run).exitCode,action==='stop'?0:1);
  assert.equal(child.requests.filter(row=>row.method==='session/send').length,1);
 }
});

test('ZCode stop confirms an idle native projection without waiting for a terminal notification',async t=>{
 fixture(t);let child,stopping=false,paused=false;
 const launch=()=>child=processMock(({id,method,params},emit)=>{
  if(method==='session/read')return emit({id,result:{projection:{sessionId:params.sessionId,status:stopping?'idle':'running',currentTurnId:'turn',target:{status:paused?'paused':'active'}}}});
  if(method==='session/goal')paused=true;
  if(method==='session/stop'){assert(paused);stopping=true;}
  emit({id,result:{}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_original',model:'account/GLM-5.3',prompt:'original',approve:async()=>true,ask:async()=>null},launch,()=>{throw Error('confirmed native stop must not kill a process tree');});
 await run.promptDispatch;await run.interrupt();assert.equal((await run).exitCode,0);
 assert.equal(child.requests.filter(r=>r.method==='session/stop').length,1);
 assert(!child.requests.some(r=>r.method==='session/close'));
});

test('stopping during account setup closes the pending connection and never submits a turn',async t=>{
 fixture(t);let child,opened;const ready=new Promise(resolve=>opened=resolve);
 const launch=()=>child=processMock(({method})=>{assert.equal(method,'provider/updateAccountConfig');opened();});
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),model:'account/GLM-5.3',prompt:'original',approve:async()=>true,ask:async()=>null},launch);
 await ready;await run.interrupt();assert.equal((await run).exitCode,0);
 await new Promise(resolve=>setImmediate(resolve));assert(child.stdout.writableEnded);
 assert(!child.requests.some(r=>r.method==='session/send'||r.method==='session/create'));
});

test('shared turns reuse a session without spawning proxies and rebind approvals before every turn',async t=>{
 const home=fixture(t),previous=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
 const cli=path.join(home,'zcode.cjs'),config=path.join(home,'bridge.json');
 fs.writeFileSync(cli,'// Codex Mobile Control: shared ZCode entry.\nthrow Error("Must not spawn");');
 const server=new WebSocketServer({host:'127.0.0.1',port:0});
 await new Promise(resolve=>server.once('listening',resolve));
 const gatewayRoot=path.resolve(import.meta.dirname,'..');
 fs.writeFileSync(config,JSON.stringify({enabled:true,cli,proxyPath:path.join(gatewayRoot,'scripts/zcode-shared-proxy.mjs'),gatewayRoot}));
 fs.writeFileSync(path.join(home,'endpoint.json'),JSON.stringify({url:'ws://127.0.0.1:'+server.address().port,token:'x'.repeat(64)}));
 process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=config;
 const calls=[],decisions=[],sockets=[];let turns=0,evicted=false;
 server.on('connection',socket=>{
  const pending=new Map();let counted=false;
  socket.on('message',data=>{
   const row=JSON.parse(data.toString());
   // Workspace resolution probes status on its own short-lived connection;
   // only attach connections own sessions, so only those count as sockets.
   if(row.type==='status'){socket.send(JSON.stringify({type:'status',pid:999,runtimes:[{cwd:home,pid:999,state:'running',clients:sockets.length,activeSessions:[],pendingInteractions:[]}]}));return;}
   if(!counted&&row.type==='attach'){counted=true;sockets.push(socket);}
   if(row.type==='attach'){socket.send(JSON.stringify({type:'attached',pid:999}));return;}
   if(row.result&&pending.has(row.id)){
    const {sessionId,turn}=pending.get(row.id);pending.delete(row.id);decisions.push(row.result.decision);
    socket.send(JSON.stringify({method:'session/event',params:{sessionId,type:'model.streaming',payload:{kind:'text_delta',delta:'turn-'+turn}}}));
    socket.send(JSON.stringify({method:'session/event',params:{sessionId,type:'turn.completed',payload:{response:'done'}}}));return;
   }
   calls.push({socket,method:row.method,params:row.params});
   if(row.method==='session/setMode'&&evicted){evicted=false;socket.send(JSON.stringify({id:row.id,error:{code:-32004,message:'Session not resident'}}));return;}
   const result=row.method==='session/usage'?usage:row.method==='session/read'?{projection:{sessionId:row.params.sessionId,status:'idle'}}:{};
   socket.send(JSON.stringify({id:row.id,result}));
   if(row.method==='session/send'){
    const turn=++turns,id='approval-'+turn;pending.set(id,{sessionId:row.params.sessionId,turn});
    socket.send(JSON.stringify({id,method:'interaction/requestPermission',params:{sessionId:row.params.sessionId,toolName:'fixture',input:{}}}));
   }
  });
 });
 t.after(async()=>{closeZcodeConnections();for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve));if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;else process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=previous;});
 const options={executable:{command:process.execPath,args:[cli],source:'configured'},cwd:home,session:'sess_reuse',model:'account/fixture',prompt:'test',ask:async()=>null};
 const outputs=[];
 for(const allow of [true,false]){
  const run=zcodeRun({...options,approve:async()=>allow});let output='';run.stdout.on('data',data=>output+=data);
  assert.equal((await run).exitCode,0);outputs.push(output);
 }
 assert.equal(sockets.length,1);assert.deepEqual(decisions,['allow','deny']);
 assert(outputs[0].includes('turn-1'));assert(!outputs[0].includes('turn-2'));assert(outputs[1].includes('turn-2'));assert(!outputs[1].includes('turn-1'));
 assert.equal(calls.filter(row=>row.method==='provider/updateAccountConfig').length,1);
 // bridge/lease release drops the subscription, even on a reused socket.
 for(const method of ['session/resume','session/subscribe'])assert.equal(calls.filter(row=>row.method===method).length,2,method);
 assert(calls.some(row=>row.method==='bridge/lease'&&row.params.action==='release'&&row.params.sessionId===options.session));
 assert.equal(calls.filter(row=>row.method==='session/setMode').length,2,'reapply permission mode even for a warm session');
 // A different session must have its own subscription and interactive owner.
 const other=zcodeRun({...options,session:'sess_isolated',approve:async()=>true});other.stdout.resume();assert.equal((await other).exitCode,0);assert.equal(sockets.length,2);
 sockets[0].terminate();await new Promise(resolve=>setTimeout(resolve,30));
 const recovered=zcodeRun({...options,approve:async()=>true});recovered.stdout.resume();assert.equal((await recovered).exitCode,0);assert.equal(sockets.length,3);
 const sends=calls.filter(row=>row.method==='session/send').length;
 evicted=true;const restored=zcodeRun({...options,approve:async()=>true});restored.stdout.resume();assert.equal((await restored).exitCode,0);
 assert.equal(sockets.length,3);assert.equal(calls.filter(row=>row.method==='session/send').length,sends+1,'resuming an evicted session must not duplicate a prompt');
 closeZcodeConnections();await new Promise(resolve=>setTimeout(resolve,30));assert.equal(server.clients.size,0);
});

test('resume falls back to the raw thread path when the registered workspace drifted',async t=>{
 const home=fixture(t),previous=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
 const cli=path.join(home,'zcode.cjs'),config=path.join(home,'bridge.json');
 fs.writeFileSync(cli,'// Codex Mobile Control: shared ZCode entry.\nthrow Error("Must not spawn");');
 const server=new WebSocketServer({host:'127.0.0.1',port:0});
 await new Promise(resolve=>server.once('listening',resolve));
 const gatewayRoot=path.resolve(import.meta.dirname,'..');
 fs.writeFileSync(config,JSON.stringify({enabled:true,cli,proxyPath:path.join(gatewayRoot,'scripts/zcode-shared-proxy.mjs'),gatewayRoot}));
 fs.writeFileSync(path.join(home,'endpoint.json'),JSON.stringify({url:'ws://127.0.0.1:'+server.address().port,token:'x'.repeat(64)}));
 process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=config;
 // The runtime registered the repo root; the legacy session was created with
 // the child launch path before workspace resolution existed. Resuming with
 // the derived (parent) workspace must fall back to the registered child.
 const child=path.join(home,'codex');
 const calls=[];const resumeWorkspaces=[];
 server.on('connection',socket=>{
  socket.on('message',data=>{
   const row=JSON.parse(data.toString());
   if(row.type==='status'){socket.send(JSON.stringify({type:'status',pid:999,runtimes:[{cwd:home,pid:999,state:'running',clients:1,activeSessions:[],pendingInteractions:[]}]}));return;}
   if(row.type==='attach'){socket.send(JSON.stringify({type:'attached',pid:999}));return;}
   calls.push({method:row.method,params:row.params});
   if(row.method==='session/resume'){
    resumeWorkspaces.push(row.params?.workspace?.workspacePath);
    if(row.params?.workspace?.workspacePath===home){socket.send(JSON.stringify({id:row.id,error:{code:-32602,message:'Request workspace is not owned by this CLI'}}));return;}
    socket.send(JSON.stringify({id:row.id,result:{}}));return;
   }
   if(row.method==='session/send'){
    socket.send(JSON.stringify({id:row.id,result:{}}));
    socket.send(JSON.stringify({method:'session/event',params:{sessionId:row.params.sessionId,type:'turn.completed',payload:{response:'recovered'}}}));
    return;
   }
   const result=row.method==='session/usage'?{inputTokens:1,outputTokens:1,totalTokens:2}:row.method==='session/read'?{projection:{sessionId:row.params.sessionId,status:'idle'}}:{};
   socket.send(JSON.stringify({id:row.id,result}));
  });
 });
 t.after(async()=>{closeZcodeConnections();for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve));if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;else process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=previous;});
 const run=zcodeRun({executable:{command:process.execPath,args:[cli],source:'configured'},cwd:child,session:'sess_legacy',model:'fixture/model',prompt:'recover',approve:async()=>true,ask:async()=>null});
 let output='';run.stdout.on('data',data=>output+=data);
 assert.equal((await run).exitCode,0);
 assert(output.includes('recovered'),'the turn must complete after the fallback resume');
 assert.deepEqual(resumeWorkspaces,[home,child],'first the derived workspace, then the registered raw path');
 assert.equal(calls.filter(row=>row.method==='session/send').length,1,'exactly one prompt, no duplicate submission');
 closeZcodeConnections();
});

test('peer-only MCP is the only descriptor a delegated ZCode session receives',async t=>{
 fixture(t);
 // Preflight failure keeps the created session, which is enough to inspect the
 // session/create wire descriptor and the CLI environment.
 let child;
 const started=[];
 const launch=(command,args,options)=>{started.push(options.env);child=processMock(({id,method},emit)=>emit(method==='session/setMode'?{id,error:{code:-1,message:'fixture failure'}}:{id,result:{}}));return child;};
 const delegated=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),model:'account/GLM-5.3',prompt:'fixture',peerOnlyMcpThreadId:'child-42',peerProof:'proof-fixture-42',approve:async()=>true,ask:async()=>null},launch);
 await delegated.promptDispatch;await delegated;
 const servers=child.requests.find(request=>request.method==='session/create').params.mcpServers;
 assert.equal(servers.length,1);
 assert.equal(servers[0].name,'codex-mobile-control-peer');
 assert.match(servers[0].args[0],/cross-harness-peer-mcp\.mjs$/);
 assert.deepEqual(servers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'child-42'},{name:'CODEX_MOBILE_CONTROL_PEER_PROOF',value:'proof-fixture-42'}],'the per-session proof rides only in the MCP descriptor env');
 assert.equal(servers[0].isolation,'session');
 // A Gemini-scoped child must not inherit the general control channel through
 // the process environment; the identity lives only in the descriptor.
 assert.equal(started[0].CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined);
 assert.equal(started[0].CODEX_MOBILE_CONTROL_PEER_PROOF,undefined,'the proof never enters the ZCode session process environment');
});

test('a workflow step never leaves a general parent binding in the ZCode process environment',async t=>{
 fixture(t);
 // The real shape: the session caller still names the step's own thread as the
 // parent, so both options are present at once. Only the descriptor may carry the
 // peer identity; the process environment is the CLI's default for every session
 // in the connection and would restore a general dispatch surface there.
 //
 // The host inherits a parent id in its own environment, so that ambient value is
 // what must be proven gone. It is set for this test only and restored after.
 const inherited=process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
 process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID='fixture-ambient-parent';
 t.after(()=>{
   if(inherited===undefined)delete process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
   else process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID=inherited;
 });
 let child;
 const started=[];
 const launch=(command,args,options)=>{started.push(options.env);child=processMock(({id,method},emit)=>emit(method==='session/setMode'?{id,error:{code:-1,message:'fixture failure'}}:{id,result:{}}));return child;};
 const step=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),model:'account/GLM-5.3',prompt:'fixture',parentThreadId:'zcode-workflow-step',peerOnlyMcpThreadId:'zcode-workflow-step',approve:async()=>true,ask:async()=>null},launch);
 await step.promptDispatch;await step;
 const servers=child.requests.find(request=>request.method==='session/create').params.mcpServers;
 assert.equal(servers.length,1);
 assert.equal(servers[0].name,'codex-mobile-control-peer');
 assert.match(servers[0].args[0],/cross-harness-peer-mcp\.mjs$/);
 assert.deepEqual(servers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'zcode-workflow-step'}]);
 assert.equal(started[0].CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined,'the ambient parent id is deleted from the peer-only child env');
 assert.equal(process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,'fixture-ambient-parent','the test process own environment is not modified');
});

test('the general subagent descriptor still binds ordinary tasks',async t=>{
 fixture(t);
 let child;
 const launch=(command,args,options)=>{child=processMock(({id,method},emit)=>emit(method==='session/setMode'?{id,error:{code:-1,message:'fixture failure'}}:{id,result:{}}));return child;};
 const ordinary=zcodeRun({executable:{command:process.execPath,args:['fixture.cjs'],source:'configured'},cwd:process.cwd(),model:'account/GLM-5.3',prompt:'fixture',parentThreadId:'zcode-parent',subagentMcp:true,approve:async()=>true,ask:async()=>null},launch);
 await ordinary.promptDispatch;await ordinary;
 const servers=child.requests.find(request=>request.method==='session/create').params.mcpServers;
 assert.equal(servers.length,1);
 assert.equal(servers[0].name,'codex-mobile-control-subagents');
 assert.equal(path.basename(servers[0].command),process.platform==='win32'?'cmc-mcp-stdio.exe':'cmc-mcp-stdio');
 assert.deepEqual(servers[0].args,[process.execPath,'--gateway']);
 assert.equal(servers[0].isolation,'session');
 assert.deepEqual(servers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'zcode-parent'}]);
});
