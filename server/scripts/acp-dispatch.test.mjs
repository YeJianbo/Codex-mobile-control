import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {grokAcp} from '../src/services/grokAcp.ts';
import {officialAcp} from '../src/services/claudeAcp.ts';
import {agyAcp,AgyAcpPool,defaultAgyAcpPool,readAgyAcpCatalog} from '../src/services/agyAcp.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';

test('AGY picker keeps CLI IDs and explicitly routes ACP selections without migrating CLI sessions',async t=>{
 const threads=[],meta=new Map(),events=[];
 const store={threads,readAgentMeta:id=>meta.get(id),writeAgentMeta:(id,value)=>meta.set(id,value),async upsertThread(value){let row=threads.find(row=>row.id===value.id);if(row)Object.assign(row,value);else{row=value;threads.push(row);}return row;}};
 const f=peer(false,{sessionId:'gateway-acp'});
 const manager=new AgentSessions(store,{publish:event=>events.push(event)},()=>f.child);
 t.after(()=>manager.close());
 const catalog={models:[{model:'antigravity::gemini-4-hydrogen',displayName:'Antigravity · Hydrogen',supportedReasoningEfforts:[]}],available:true,reason:''};
 manager.officialModels=async()=>catalog;
 manager.officialCatalogs.set('antigravity',{...catalog,at:Date.now()});
 manager.models=async()=>[];manager.dshBridge.ensure=async()=>false;
 manager.pickerSources.set('antigravity',catalog.models);
 const picker=await manager.pickerCatalog();
 assert(picker.models.some(model=>model.model==='antigravity::gemini-4-hydrogen'));
 assert(picker.models.some(model=>model.model==='antigravity::acp/gemini-4-hydrogen'));
 await manager.validate('antigravity::acp/gemini-4-hydrogen');
 await manager.handle({type:'thread.start',model:'antigravity::acp/gemini-4-hydrogen',initialText:'fixture',permission:'ask'});
 const thread=threads[0];
 for(let i=0;i<100&&manager.owns(thread.id);i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(thread.status,'completed');assert.equal(meta.get(thread.id).transport,'acp');
 assert(f.requests.some(row=>row.method==='session/set_config_option'&&row.params.configId==='model'&&row.params.value==='gemini-4-hydrogen'));
 assert(!f.requests.some(row=>JSON.stringify(row).includes('acp/gemini')));
 threads.push({id:'antigravity-existing',status:'idle'});meta.set('antigravity-existing',{session:'existing-cli',model:'antigravity::gemini-4-hydrogen'});
 await assert.rejects(manager.handle({type:'turn.start',threadId:'antigravity-existing',model:'antigravity::acp/gemini-4-hydrogen',text:'fixture',permission:'full'}),/原会话使用 CLI/);
});

function peer(failMode=false,options={}){
  const {
    modes=failMode?[]:[{id:'default'},{id:'accept-edits'},{id:'auto'},{id:'plan'}],
    image=true,
    loadSession=true,
    sessionId='fixture-session',
    availableModels=[
      {modelId:'gemini-4-argon-low',name:'Gemini 4 Argon (Low)'},
      {modelId:'gemini-4-argon-medium',name:'Gemini 4 Argon (Medium)'},
      {modelId:'gemini-4-argon-high',name:'Gemini 4 Argon (High)'},
      {modelId:'gemini-4-hydrogen-low',name:'Gemini 4 Hydrogen (Low)'},
      {modelId:'gemini-4-hydrogen-medium',name:'Gemini 4 Hydrogen (Medium)'},
      {modelId:'gemini-4-hydrogen-high',name:'Gemini 4 Hydrogen (High)'},
      {modelId:'gemini-4-hydrogen-xhigh',name:'Gemini 4 Hydrogen (XHigh)'},
      {modelId:'gemini-pro-orchestrator-g1-pro',name:'Orchestrator (Argon)'},
      {modelId:'gpt-oss-120b-medium',name:'GPT-OSS 120B (Medium)'},
    ],
    configOptions,
    onPrompt,
    refuseKill=false,
  }=options;
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough(),requests=[];
  let currentModel='gemini-4-argon',currentEffort='medium';
  const buildConfig=()=>configOptions??[
    {
      id:'model',category:'model',type:'select',currentValue:currentModel,
      options:[
        {value:'gemini-4-argon',name:'Gemini 4 Argon'},
        {value:'gemini-4-hydrogen',name:'Gemini 4 Hydrogen'},
        {value:'gemini-pro-orchestrator-g1-pro',name:'Orchestrator (Argon)'},
        {value:'gpt-oss-120b-medium',name:'GPT-OSS 120B (Medium)'},
      ],
    },
    {
      id:'thought_level',category:'thought_level',type:'select',currentValue:currentEffort,
      options:(currentModel==='gemini-4-hydrogen'?['low','medium','high','xhigh']:['low','medium','high']).map(v=>({value:v,name:v})),
    },
  ];
  let finish;const done=new Promise(resolve=>finish=resolve);
  const child={
    stdin,stdout,stderr,exitCode:null,
    then:done.then.bind(done),
    kill(){
      if(refuseKill)return false;
      child.exitCode=0;stdout.end();stderr.end();finish({exitCode:0});return true;
    },
  };
  stdin.on('data',chunk=>{for(const line of chunk.toString().trim().split('\n')){
    if(!line)continue;
    const request=JSON.parse(line);requests.push(request);
    queueMicrotask(()=>{
      if(request.id===undefined)return;
      let result={};
      if(request.method==='initialize')result={agentCapabilities:{loadSession,promptCapabilities:{image},sessionCapabilities:{close:{},resume:{}}}};
      if(request.method==='session/new'||request.method==='session/load'||request.method==='session/resume'){
        result={sessionId,modes:{availableModes:modes,currentModeId:'default'},models:{availableModels,currentModelId:'gemini-4-argon-medium'},configOptions:buildConfig()};
      }
      if(request.method==='session/set_config_option'){
        if(request.params?.configId==='model'){currentModel=request.params.value;currentEffort='medium';}
        if(request.params?.configId==='thought_level'){currentEffort=request.params.value;}
        result={configOptions:buildConfig()};
      }
      if(request.method==='session/prompt'){
        if(onPrompt){
          result=onPrompt({request,stdout,emitUpdate:(update)=>stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,update}})+'\n')});
          if(result&&typeof result.then==='function'){
            void result.then(r=>stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:r})+'\n'));
            return;
          }
        }else{
          stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'session_info_update',title:'AGY native title'}}})+'\n');
          result={stopReason:'end_turn'};
        }
      }
      stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n');
    });
  }});
  return {child,requests};
}

test.after(async()=>{await defaultAgyAcpPool.close().catch(()=>{});});

test('official ACP reports preparation failure without sending and retains the native session',async()=>{
  const f=peer(true),run=officialAcp({agent:'claude',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'test'}],approve:async()=>false},()=>f.child);
  const dispatch=await run.promptDispatch;await run;
  assert.equal(dispatch.phase,'not_started');assert.equal(dispatch.session,'fixture-session');
  assert(!f.requests.some(row=>row.method==='session/prompt'));
});

for(const agent of ['grok','claude'])test(`${agent} ACP confirms only after writing the prompt`,async()=>{
  const f=peer(),options={cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'test'}],approve:async()=>false};
  const run=agent==='grok'?grokAcp(options,()=>f.child):officialAcp({...options,agent:'claude'},()=>f.child);
  const dispatch=await run.promptDispatch;assert.equal(dispatch.phase,'written');assert.equal(dispatch.session,'fixture-session');
  await run;assert(f.requests.some(row=>row.method==='session/prompt'));
});

test('Antigravity ACP forwards its native session title update',async()=>{
  const f=peer(),run=officialAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'test'}],approve:async()=>false},()=>f.child),events=[];
  run.stdout.on('data',chunk=>events.push(...chunk.toString().trim().split('\n').filter(Boolean).map(JSON.parse)));
  await run;
  await defaultAgyAcpPool.forget('fixture-session');
  assert(events.some(event=>event.type==='system'&&event.session_title==='AGY native title'));
});

test('Antigravity ACP catalog builds per-base efforts from availableModels without leaking current model efforts',async()=>{
  const f=peer();
  const catalog=await readAgyAcpCatalog(process.cwd(),()=>f.child);
  assert.equal(catalog.supportsImages,true);
  const argon=catalog.models.find(m=>m.model==='antigravity::gemini-4-argon');
  const hydrogen=catalog.models.find(m=>m.model==='antigravity::gemini-4-hydrogen');
  const orchestrator=catalog.models.find(m=>m.model==='antigravity::gemini-pro-orchestrator-g1-pro');
  const gptOss=catalog.models.find(m=>m.model==='antigravity::gpt-oss-120b-medium');
  assert.deepEqual(argon?.supportedReasoningEfforts.map(e=>e.reasoningEffort),['low','medium','high']);
  assert.deepEqual(hydrogen?.supportedReasoningEfforts.map(e=>e.reasoningEffort),['low','medium','high','xhigh']);
  assert.equal(hydrogen?.defaultReasoningEffort,'medium');
  assert.deepEqual(orchestrator?.supportedReasoningEfforts,[]);
  assert.deepEqual(gptOss?.supportedReasoningEfforts.map(e=>e.reasoningEffort),['medium']);
});

test('Antigravity ACP re-reads configOptions after switching model and maps auto to native auto',async()=>{
  const pool=new AgyAcpPool(300000,4);
  const f=peer();
  const run=agyAcp({agent:'antigravity',cwd:process.cwd(),model:'gemini-4-hydrogen',effort:'xhigh',permission:'auto',content:[{type:'text',text:'hi'}],approve:async()=>false},()=>f.child,undefined,pool);
  const res=await run;
  await pool.close();
  assert.equal(res.exitCode,0);
  const setEffort=f.requests.find(r=>r.method==='session/set_config_option'&&r.params?.configId==='thought_level');
  assert.equal(setEffort?.params?.value,'xhigh');
  const setMode=f.requests.find(r=>r.method==='session/set_mode');
  assert.equal(setMode?.params?.modeId,'auto');
});

test('Antigravity ACP maps thought, text, plan, tool_call, and usage updates completely',async()=>{
  const pool=new AgyAcpPool(300000,4);
  const f=peer(false,{
    onPrompt({emitUpdate}){
      emitUpdate({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'先检查文件'}});
      emitUpdate({sessionUpdate:'plan',entries:[{content:'读取配置',status:'in_progress'}]});
      emitUpdate({sessionUpdate:'tool_call',toolCallId:'tc-1',kind:'edit',title:'edit_file',rawInput:{file_path:'a.ts'}});
      emitUpdate({sessionUpdate:'tool_call_update',toolCallId:'tc-1',status:'completed',content:[{type:'content',content:{type:'text',text:'已修改'}}]});
      emitUpdate({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'完成修改'}});
      emitUpdate({sessionUpdate:'usage_update',used:1200,size:1000000});
      return {stopReason:'end_turn',usage:{inputTokens:100,outputTokens:50,thoughtTokens:20,cachedReadTokens:10,totalTokens:180}};
    },
  });
  const run=agyAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'hi'}],approve:async()=>true},()=>f.child,undefined,pool);
  const events=[];
  run.stdout.on('data',chunk=>events.push(...chunk.toString().trim().split('\n').filter(Boolean).map(JSON.parse)));
  const res=await run;
  await pool.close();
  assert.equal(res.exitCode,0);
  assert(events.some(e=>e.type==='assistant'&&e.message?.content?.[0]?.type==='thinking'&&e.message.content[0].thinking==='先检查文件'));
  assert(events.some(e=>e.type==='plan'&&e.entries?.[0]?.content==='读取配置'));
  assert(events.some(e=>e.type==='assistant'&&e.message?.content?.[0]?.type==='tool_use'&&e.message.content[0].id==='tc-1'));
  assert(events.some(e=>e.type==='user'&&e.message?.content?.[0]?.type==='tool_result'&&e.message.content[0].content==='已修改'));
  assert(events.some(e=>e.type==='assistant'&&e.message?.content?.[0]?.type==='text'&&e.message.content[0].text==='完成修改'));
  const resultEvent=events.find(e=>e.type==='result');
  assert.equal(resultEvent.is_error,false);
  assert.equal(resultEvent.usage.thinking_tokens,20);
  assert.equal(resultEvent.usage.context_window,1000000);
  assert.equal(resultEvent.usage.context_used,1200);
});

test('Antigravity ACP rejects busy session checkout, awaits close on signature mismatch, and enforces LRU cap 4 without evicting active',async()=>{
  const pool=new AgyAcpPool(300000,4);
  let releaseBusy;
  const fBusy=peer(false,{sessionId:'s-busy',onPrompt:()=>new Promise(resolve=>{releaseBusy=()=>resolve({stopReason:'end_turn'});})});
  const rBusy=agyAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'hold'}],approve:async()=>false},()=>fBusy.child,undefined,pool);
  await rBusy.promptDispatch;

  // Concurrent checkout on busy session must reject instead of spawning another process.
  let spawns=0;
  const rDup=agyAcp({agent:'antigravity',cwd:process.cwd(),session:'s-busy',permission:'ask',content:[{type:'text',text:'dup'}],approve:async()=>false},()=>{spawns++;return peer().child;},undefined,pool);
  const dupDispatch=await rDup.promptDispatch;
  const dupRes=await rDup;
  assert.equal(dupDispatch.phase,'not_started');
  assert.equal(dupRes.exitCode,1);
  assert.equal(spawns,0);

  // Create 5 idle sessions while s-busy is active; s-busy must remain, oldest idle s-1 evicted.
  for(const sid of ['s-1','s-2','s-3','s-4','s-5']){
    const f=peer(false,{sessionId:sid});
    assert.equal((await agyAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:sid}],approve:async()=>false},()=>f.child,undefined,pool)).exitCode,0);
  }
  assert.equal(pool.idleCount,4);
  assert.equal(pool.activeCount,1);

  // Signature mismatch (different cwd) closes old idle s-2 before spawning new.
  const fNew=peer(false,{sessionId:'s-2'});
  assert.equal((await agyAcp({agent:'antigravity',cwd:process.cwd()+'-other',session:'s-2',permission:'ask',content:[{type:'text',text:'new-sig'}],approve:async()=>false},()=>fNew.child,undefined,pool)).exitCode,0);

  releaseBusy();
  assert.equal((await rBusy).exitCode,0);
  await pool.close();
  assert.equal(pool.size,0);
});

test('Antigravity ACP bounded close surfaces stop failure and stdio errors do not hang',async()=>{
  const pool=new AgyAcpPool(300000,4);
  const f=peer(false,{sessionId:'stubborn',refuseKill:true});
  const r=agyAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'hi'}],approve:async()=>false},()=>f.child,undefined,pool);
  assert.equal((await r).exitCode,0);
  await assert.rejects(()=>pool.forget('stubborn'),/未能停止/);

  const fErr=peer(false,{sessionId:'io-err',onPrompt:()=>new Promise(()=>{})});
  const rErr=agyAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'hi'}],approve:async()=>false},()=>fErr.child,undefined,pool);
  await rErr.promptDispatch;
  fErr.child.stdin.emit('error',new Error('broken pipe'));
  const resErr=await rErr;
  assert.equal(resErr.exitCode,1);
  await pool.close();
});
