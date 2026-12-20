import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {harnessAcp,readHarnessCatalog} from '../src/services/harnessAcp.ts';
import {findAgentExecutable} from '../src/services/agentExecutable.ts';
import {modelAgent,threadAgent} from '../src/services/agentProtocol.ts';
import {modelHarness} from '../public/model-identity.js';

function fixture({question=false,authError=false,usage=true}={}){
 const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough(),requests=[];
 let resolve,model='provider/reasoner',effort='high',promptId;
 const done=new Promise(r=>resolve=r),child={stdin,stdout,stderr,then:done.then.bind(done),kill(){stdout.end();stderr.end();resolve({exitCode:0});return true;}};
 stdin.on('finish',()=>child.kill());
 const reply=message=>stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
 const config=()=>[{id:'model',category:'model',currentValue:model,options:['provider/reasoner','provider/basic'].map(value=>({value,name:value}))},...(model==='provider/reasoner'?[{id:'effort',category:'thought_level',currentValue:effort,options:['low','high'].map(value=>({value,name:value}))}]:[])];
 const finish=()=>reply({id:promptId,result:{stopReason:'end_turn',usage:{inputTokens:999999,outputTokens:999,cachedReadTokens:888888},...(usage?{_meta:{usage:{inputTokens:17,outputTokens:3,cacheReadTokens:9,cacheWriteTokens:2}}}:{})}});
 stdin.on('data',data=>{for(const line of data.toString().trim().split('\n')){
  const message=JSON.parse(line);requests.push(message);
  queueMicrotask(()=>{
   if(message.method==='initialize')reply({id:message.id,result:{agentCapabilities:{loadSession:true,promptCapabilities:{image:true},sessionCapabilities:{resume:{},close:{}}}}});
   else if(['session/new','session/resume'].includes(message.method))reply(authError?{id:message.id,error:{code:-32000,message:'Not authenticated. Run `cmd login` in a terminal first.'}}:{id:message.id,result:{sessionId:'native',configOptions:config(),modes:{currentModeId:'bypass',availableModes:['default','bypass','plan'].map(id=>({id,name:id}))}}});
   else if(message.method==='session/set_config_option'){
    if(message.params.configId==='model')model=message.params.value;else effort=message.params.value;
    reply({id:message.id,result:{configOptions:config()}});
   }else if(message.method==='session/prompt'){
    promptId=message.id;
    reply({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'usage_update',size:1000000,used:28000}}});
    reply({id:100,method:'session/request_permission',params:{sessionId:'native',toolCall:question?{toolCallId:'question',rawInput:{question:'Which target?'}}:{toolCallId:'edit',kind:'edit',rawInput:{path:'result.txt'},locations:[{path:'result.txt'}]},options:question?[{optionId:'option_0',kind:'allow_once',name:'First'},{optionId:'option_1',kind:'allow_once',name:'Second'}]:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}});
   }else if(message.id===100){finish();}
   else if(message.method)reply({id:message.id,result:{}});
  });
 }});
 return {requests,launch:(command,args)=>{assert.deepEqual(args,['acp','--no-auto-update']);return child;}};
}

test('Command Code catalog uses native per-model effort, closes its session and never prompts',async()=>{
 const f=fixture(),catalog=await readHarnessCatalog('commandcode','fixture',process.cwd(),f.launch);
 assert.equal(catalog.supportsPlanMode,true);assert.equal(catalog.supportsImages,true);
 assert.deepEqual(catalog.models.find(m=>m.model==='commandcode::provider/reasoner').supportedReasoningEfforts.map(e=>e.reasoningEffort),['low','high']);
 assert.deepEqual(catalog.models.find(m=>m.model==='commandcode::provider/basic').supportedReasoningEfforts,[]);
 assert(f.requests.some(r=>r.method==='session/close'));assert(!f.requests.some(r=>r.method==='session/prompt'));
});

test('Command Code resumes, resets native policy, and records only this turn including cache writes',async()=>{
 const f=fixture(),lines=[];
 const run=harnessAcp({agent:'commandcode',command:'fixture',cwd:process.cwd(),session:'native',model:'provider/reasoner',effort:'low',permission:'ask',content:[{type:'text',text:'test'}],approve:async()=>false},f.launch);
 run.stdout.on('data',data=>lines.push(...data.toString().trim().split('\n').map(JSON.parse)));
 assert.equal((await run).exitCode,0);
 assert(f.requests.some(r=>r.method==='session/resume'));
 assert.equal(f.requests.find(r=>r.method==='session/set_mode').params.modeId,'default');
 assert.equal(f.requests.find(r=>r.id===100).result.outcome.optionId,'reject_once');
 const u=lines.find(r=>r.type==='result').usage;
 assert.deepEqual([u.input_tokens,u.output_tokens,u.cache_read_input_tokens,u.cache_creation_input_tokens,u.context_window],[17,3,9,2,1000000]);
});

test('Command Code full access preserves questions and does not substitute cumulative usage',async()=>{
 const f=fixture({question:true,usage:false}),lines=[];
 const run=harnessAcp({agent:'commandcode',command:'fixture',cwd:process.cwd(),permission:'full',content:[{type:'text',text:'test'}],approve:async()=>{throw Error('Not a tool permission');},ask:async()=>({'Which target?':'Second'})},f.launch);
 run.stdout.on('data',data=>lines.push(...data.toString().trim().split('\n').map(JSON.parse)));
 assert.equal((await run).exitCode,0);
 assert.equal(f.requests.find(r=>r.method==='session/set_mode').params.modeId,'bypass');
 assert.equal(f.requests.find(r=>r.id===100).result.outcome.optionId,'option_1');
 assert.equal(lines.find(r=>r.type==='result').usage.input_tokens,undefined);
});

test('Command Code auth errors name the real Windows command and prevent prompt dispatch',async()=>{
 const f=fixture({authError:true});
 await assert.rejects(readHarnessCatalog('commandcode','fixture',process.cwd(),f.launch),/command-code login/);
 assert(!f.requests.some(r=>r.method==='session/prompt'));
});

test('Command Code discovery and identities never use Windows cmd.exe or fall back to Codex',async()=>{
 const temp=mkdtempSync(path.join(os.tmpdir(),'cmc-commandcode-')),file=path.join(temp,'cmdc'+(process.platform==='win32'?'.cmd':''));
 writeFileSync(file,'');const previous=process.env.CODEX_MOBILE_CONTROL_COMMANDCODE_BIN;
 delete process.env.CODEX_MOBILE_CONTROL_COMMANDCODE_BIN;
 try{
  const names=[];
  const executable=await findAgentExecutable('commandcode',async(_command,args)=>{names.push(args[0]);return {stdout:args[0]==='cmdc'?file:''};});
  assert.equal(executable.command,file);assert.deepEqual(names,['command-code','cmdc']);
  assert.equal(modelAgent('commandcode::provider/reasoner'),'commandcode');assert.equal(threadAgent('commandcode-123'),'commandcode');assert.equal(modelHarness('commandcode::provider/reasoner'),'commandcode');
 }finally{if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_COMMANDCODE_BIN;else process.env.CODEX_MOBILE_CONTROL_COMMANDCODE_BIN=previous;rmSync(temp,{recursive:true,force:true});}
});

test('Command Code conversation events use durable external history and survive reload',async()=>{
 const home=mkdtempSync(path.join(os.tmpdir(),'cmc-commandcode-history-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 let store;
 try{
  const {StateStore}=await import('../src/services/stateStore.ts');
  const {DatabaseSync}=await import('node:sqlite');
  const id='commandcode-history-test',event={type:'user.message',threadId:id,eventId:'test-message',text:'persist me'};
  store=new StateStore();await store.load();await store.appendEvent(event);
  const db=new DatabaseSync(path.join(home,'state.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) AS n FROM agent_history WHERE thread_id=?').get(id).n,1);}finally{db.close();}
  assert.equal((await store.eventsForIds(id,['test-message']))[0].text,'persist me');
  store.close();store=new StateStore();await store.load();
  assert((await store.readThreadEvents(id)).some(r=>r.text==='persist me'));
 }finally{
  await (await import('../src/services/historyWorkers.ts')).closeHistoryWorkers();store?.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  rmSync(home,{recursive:true,force:true});
 }
});
