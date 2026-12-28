import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {readPartialPickerCatalog} from '../src/services/modelCatalog.ts';
import {registerModelDirectory} from '../src/routes/modelDirectory.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';

const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-model-directory-'));
const before={CODEX_HOME:process.env.CODEX_HOME,CODEX_MOBILE_CONTROL_AGENTS:process.env.CODEX_MOBILE_CONTROL_AGENTS,CODEX_MOBILE_CONTROL_HOME:process.env.CODEX_MOBILE_CONTROL_HOME,USERPROFILE:process.env.USERPROFILE};
process.env.CODEX_HOME=home;
process.env.CODEX_MOBILE_CONTROL_HOME=home;
process.env.USERPROFILE=home;
process.env.CODEX_MOBILE_CONTROL_AGENTS='antigravity';
after(async()=>{for(const [key,value] of Object.entries(before)){if(value===undefined)delete process.env[key];else process.env[key]=value;}await fs.rm(home,{recursive:true,force:true});});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

test('full directory shares only concurrent equivalent reads and releases failures',async()=>{
  const gate=deferred(), calls=[], url='/api/models?agents=all';
  const cli={model:'antigravity::cli'},desktop={model:'antigravity::desktop/test'};
  let fail=false,merged=0;
  const agents={
    async models(refresh){calls.push(refresh);await gate.promise;if(fail)throw Error('offline');return [cli];},
    async pickerCatalog(_refresh,_public,options){
      if(options)return {models:[],pending:['antigravity'],backends:[]};
      merged++;return {models:[desktop],pending:[],backends:[]};
    },
  };
  const app=Fastify();registerModelDirectory(app,{request:async()=>({data:[]})},agents);
  const read=(suffix='')=>app.inject(url+suffix).then(response=>response.json());
  try{
    await app.ready();
    const all=Promise.all([read(),read(),read('&refresh=1'),read('&refresh=1')]);
    const partial=await read('&partial=1');
    assert(partial.pending.includes('antigravity'));
    assert.deepEqual(calls,[false,true]);
    gate.resolve();
    for(const result of await all)assert.deepEqual(result.models.map(row=>row.model),[cli.model,desktop.model]);
    assert.equal(merged,2);
    fail=true;assert.deepEqual((await read()).models,[]);
    fail=false;assert.equal((await read()).models.length,2);
    assert.deepEqual(calls,[false,true,false,false]);
  }finally{gate.resolve();await app.close();}
});

test('partial Codex reads share work, finish without a slow source, and retain success on failure',async()=>{
  const gate=deferred();let reads=0;
  const codex={request:async()=>{reads++;return gate.promise;}};
  const result=await readPartialPickerCatalog(codex);
  assert.equal(result.pending,true);assert.deepEqual(result.models,[]);assert.equal(reads,1);
  gate.resolve({data:[{model:'gpt-6.1-sol',displayName:'Sol',supportedReasoningEfforts:[]}]});
  const complete=await readPartialPickerCatalog(codex);
  assert.equal(complete.pending,false);assert.equal(complete.models[0].harness,'codex');assert.equal(reads,1);
  codex.request=async()=>{throw Error('provider offline');};
  const failure=await readPartialPickerCatalog(codex,true);
  assert.equal(failure.pending,false);assert.equal(failure.models[0].model,'gpt-6.1-sol');assert.match(failure.error,/offline/);
  assert.equal((await readPartialPickerCatalog(codex)).pending,false);
});

test('a slow Harness cannot block the Codex picker; later polls include the completed Harness',async()=>{
  const gate=deferred();let reads=0;
  const discover=async(_command,args)=>{
    if(args[0]==='models'){reads++;await gate.promise;return {exitCode:0,stdout:'gemini-4-flash-high\tGemini 4 Flash (High)',stderr:''};}
    return {exitCode:0,stdout:'{}',stderr:''};
  };
  const agents=new AgentSessions({}, {publish(){}},undefined,discover,undefined,async()=>({command:'fixture-agy',source:'fixture'}));
  const codex={request:async()=>({data:[{model:'gpt-6.1-sol',displayName:'Sol',supportedReasoningEfforts:[]}]})};
  const app=Fastify();registerModelDirectory(app,codex,agents);
  try{
    const started=performance.now();
    const first=(await app.inject('/api/models?agents=all&partial=1')).json();
    assert(performance.now()-started<2000,'partial directory exceeded its bounded HTTP wait');
    assert(first.models.some(model=>model.model==='gpt-6.1-sol'));
    assert.deepEqual(first.pending,['antigravity','agy-desktop']);assert.equal(reads,1);
    gate.resolve();await agents.models();
    const final=(await app.inject('/api/models?agents=all&partial=1')).json();
    // Desktop/ACP discovery is independent of this CLI fixture and may still
    // be pending after its catalog settles. It must never hold the Codex picker.
    assert(!final.pending.includes('codex'));assert.equal(reads,1);
    assert(final.models.some(model=>model.model==='antigravity::gemini-4-flash'));
    assert(final.models.some(model=>model.model==='gpt-6.1-sol'));
    assert.deepEqual((await app.inject('/api/models?agents=all')).json().models,final.models);
  }finally{gate.resolve();await agents.close();await app.close();}
});

test('AGY desktop directory stays selectable with CLI offline and keeps both model groups separate',async()=>{
 const previous=process.env.USERPROFILE;process.env.USERPROFILE=home;
 const daemon=path.join(home,'.gemini','antigravity','daemon');await fs.mkdir(daemon,{recursive:true});
 await fs.writeFile(path.join(daemon,'hub_1234.json'),JSON.stringify({pid:process.pid,httpPort:1234,csrfToken:'fixture'}));
 const cli={model:'antigravity::gemini-3.8-flash',displayName:'Flash',supportedReasoningEfforts:[]};
 const desktop={model:'antigravity::desktop/gemini-4-argon',displayName:'Argon',supportedReasoningEfforts:[]};
 const backends=[{agent:'antigravity',installed:true,available:false,reason:'CLI login expired'}];
 const agents={models:async()=>[cli],backends:async()=>backends,pickerCatalog:async()=>({models:[cli,desktop],backends,pending:[]})};
 const codex={request:async()=>({data:[]})},app=Fastify();registerModelDirectory(app,codex,agents);
 try{
  for(const suffix of ['', '&partial=1']){
   const response=await app.inject('/api/models?agents=all'+suffix);assert.equal(response.statusCode,200);
   const data=response.json();
   assert.equal(data.models.find(row=>row.model===cli.model).harness,'antigravity');
   const native=data.models.find(row=>row.model===desktop.model);
   assert.equal(native.harness,'agy-desktop');assert.equal(native.available,true);
   assert.equal(data.backends.find(row=>row.agent==='antigravity').available,false);
   assert.equal(data.backends.find(row=>row.agent==='agy-desktop').available,true);
  }
 }finally{await app.close();if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;}
});
