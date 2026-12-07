// session/send with an explicit modelSelection re-points the ZCode session's
// model and persists for later desktop turns. A queued phone follow-up must
// therefore inherit the session's model unless the command explicitly changes
// it — otherwise desktop sessions silently flip to the phone's last pick.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {zcodeRun} from '../src/services/zcodeClient.ts';
import {zcodeRecoveryInputPrefix,zcodeRecoveryPrompt} from '../src/services/zcodeRecovery.ts';

const usage={inputTokens:120,outputTokens:30,totalTokens:150,reasoningTokens:10,cacheReadTokens:90,cacheCreationTokens:0};
function processMock(onRequest){
 let exit;const done=new Promise(resolve=>exit=resolve),stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
 let buffer='';const requests=[];
 const emit=value=>stdout.write(JSON.stringify(value)+'\n');
 stdin.on('data',data=>{buffer+=data;for(let index;(index=buffer.indexOf('\n'))>=0;){const value=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);requests.push(value);setImmediate(()=>onRequest(value,emit,exit));}});
 return {stdin,stdout,stderr,then:done.then.bind(done),kill:()=>{stdout.end();stderr.end();exit({exitCode:0});},requests,emit,exit};
}
const completion=(request,emit,signal={})=>{
 emit({id:request.id,result:{accepted:true}});
 emit({method:'session/event',params:{sessionId:request.params.sessionId,type:'turn.started',payload:{}}});
 emit({method:'session/event',params:{sessionId:request.params.sessionId,type:'turn.completed',payload:{response:'done'},...signal}});
};

test('an unchanged model inherits the session model instead of re-pointing it',async()=>{
 let child;
 const launch=()=>child=processMock((request,emit)=>{
  emit({id:request.id,result:request.method==='session/usage'?usage:request.method==='session/read'?{projection:{}}:{accepted:true}});
  if(request.method==='session/send')completion(request,emit);
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/GLM-5.3',prompt:'queued follow-up',inheritSessionModel:true,approve:async()=>true,ask:async()=>null},launch);
 assert.equal((await run).exitCode,0);
 const sends=child.requests.filter(row=>row.method==='session/send');
 assert.equal(sends.length,1);
 assert.equal(sends[0].params.modelSelection,undefined,'unchanged model must not carry a modelSelection');
});

test('an explicit model change still carries modelSelection',async()=>{
 let child;
 const launch=()=>child=processMock((request,emit)=>{
  emit({id:request.id,result:request.method==='session/usage'?usage:request.method==='session/read'?{projection:{}}:{accepted:true}});
  if(request.method==='session/send')completion(request,emit);
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_existing',model:'account/deepseek-v4.1-flash',effort:'high',prompt:'switched on purpose',approve:async()=>true,ask:async()=>null},launch);
 assert.equal((await run).exitCode,0);
 const sends=child.requests.filter(row=>row.method==='session/send');
 assert.deepEqual(sends[0].params.modelSelection,{providerId:'account',modelId:'deepseek-v4.1-flash',options:{reasoningLevel:'high'}});
});

test('busy recovery continues in the session without switching the model',async()=>{
 let child,sends=0;
 const launch=()=>child=processMock((request,emit)=>{
  emit({id:request.id,result:request.method==='session/usage'?usage:request.method==='session/read'?{projection:{}}:{accepted:true}});
  if(request.method!=='session/send')return;
  sends++;
  emit({method:'session/event',params:{sessionId:request.params.sessionId,type:'turn.started',payload:{}}});
  emit({method:'session/event',params:{sessionId:request.params.sessionId,type:sends<2?'turn.failed':'turn.completed',payload:sends<2?{error:{message:'Start Plan is busy'}}:{response:'done'}}});
 });
 const run=zcodeRun({executable:{command:'fixture',source:'configured'},cwd:process.cwd(),session:'sess_original',model:'account/GLM-5.3',prompt:'original',approve:async()=>true,ask:async()=>null,recovery:{enabled:async()=>true,delay:()=>0}},launch);
 assert.equal((await run).exitCode,0);assert.equal(sends,2);
 const inputs=child.requests.filter(row=>row.method==='session/send');
 assert.equal(inputs[0].params.modelSelection?.modelId,'GLM-5.3');
 assert.equal(inputs[1].params.content,zcodeRecoveryPrompt);
 assert.equal(inputs[1].params.modelSelection,undefined,'recovery must inherit the session model');
 assert(inputs[1].params.inputId.startsWith(zcodeRecoveryInputPrefix));
});
