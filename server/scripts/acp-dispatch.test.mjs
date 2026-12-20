import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {PassThrough} from 'node:stream';
import {grokAcp} from '../src/services/grokAcp.ts';
import {officialAcp} from '../src/services/claudeAcp.ts';
import {agyAcp,AgyAcpPool,defaultAgyAcpPool,readAgyAcpCatalog} from '../src/services/agyAcp.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {AgentHostClient,AgentHostServer,agentHostInfoPath,randomHostToken} from '../src/services/agentHostProtocol.ts';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.ts';
import {StateStore} from '../src/services/stateStore.ts';
import {agyCatalogModelId,isAgyAcpModel,withWorkflowAgyAcp} from '../src/services/assistantModelCatalog.ts';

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
    sessionId:initialSessionId='fixture-session',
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
  let sessionId=initialSessionId;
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
      if(request.method==='initialize')result={agentInfo:options.agentInfo,agentCapabilities:{loadSession,promptCapabilities:{image},sessionCapabilities:{close:{},resume:{}}}};
      if(request.method==='session/new'||request.method==='session/load'||request.method==='session/resume'){
        if(request.method!=='session/new')sessionId=request.params.sessionId;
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

test('AGY overlapping prompts keep one active turn and retain output after the first end_turn',async t=>{
  const calls=[];
  const f=peer(false,{sessionId:'overlap',agentInfo:{name:'Antigravity ACP Server',version:'1.5.30'},
    onPrompt:({request,emitUpdate})=>new Promise(resolve=>calls.push({request,emitUpdate,resolve}))});
  const pool=new AgyAcpPool();t.after(()=>pool.close());
  const turn=agyAcp({agent:'antigravity',cwd:process.cwd(),content:[{type:'text',text:'first'}],approve:async()=>false},()=>f.child,undefined,pool);
  let out='';turn.stdout.on('data',chunk=>out+=chunk);
  await turn.promptDispatch;
  const ack=turn.steer('second');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.map(c=>c.request.params.prompt[0].text),['first','second']);
  calls[0].resolve({stopReason:'end_turn',usage:{outputTokens:2}});
  await ack;
  assert(!out.includes('"type":"result"'));
  calls[1].emitUpdate({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'after-steer'}});
  calls[1].resolve({stopReason:'end_turn',usage:{outputTokens:3}});
  assert.equal((await turn).exitCode,0);
  assert.match(out,/after-steer/);
  const results=out.trim().split('\n').map(line=>JSON.parse(line)).filter(r=>r.type==='result');
  assert.equal(results.length,1);assert.equal(results[0].usage.output_tokens,5);
  assert.equal(turn.steer,undefined);
  assert(!f.requests.some(r=>r.method==='session/cancel'));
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
  assert.equal(catalog.supportsPlan,true);
  assert.equal(catalog.supportsResume,true);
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

test('workflow catalog exposes only live AGY ACP models under explicit dispatch ids',()=>{
  const cli={model:'antigravity::gemini-4-argon',displayName:'Antigravity · Argon',supportedReasoningEfforts:[{reasoningEffort:'high'}]};
  const catalog={models:[cli,{model:'zcode::ecnu',displayName:'ECNU',supportedReasoningEfforts:[]}],defaultModel:'zcode::ecnu',loading:false,pendingSources:[]};
  const official={models:[{model:'antigravity::gemini-4-hydrogen',displayName:'Antigravity · Hydrogen',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'xhigh'}],defaultReasoningEffort:'medium'}],available:true,reason:'',supportsPlan:true,supportsResume:false};
  const live=withWorkflowAgyAcp(catalog,official);
  assert.equal(live.models.length,3);
  const acp=live.models.find(model=>model.model==='antigravity::acp/gemini-4-hydrogen');
  assert(acp,'ACP model missing');
  assert.equal(acp.transport,'acp');assert.equal(acp.providerId,'antigravity-acp');assert.equal(acp.available,true);assert.equal(acp.supportsPlan,true);
  assert.deepEqual(acp.supportedReasoningEfforts.map(entry=>entry.reasoningEffort),['low','xhigh']);
  assert.equal(acp.defaultReasoningEffort,'medium');
  assert.equal(agyCatalogModelId(acp.model),'antigravity::gemini-4-hydrogen');
  assert.equal(isAgyAcpModel(acp.model),true);assert.equal(isAgyAcpModel(cli.model),false);
  assert.deepEqual(live.agyAcp,{available:true,reason:'',supportsPlan:true,supportsResume:false});
  const offline=withWorkflowAgyAcp(catalog,{...official,available:false,reason:'请先登录 Antigravity'});
  assert.equal(offline.models.length,2,'unavailable ACP catalog must not add selectable ids');
  assert.equal(offline.agyAcp.available,false);assert.match(offline.agyAcp.reason,/登录/);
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

test('AGY ACP workflow step injects peer-only MCP on new and cold-resume, strips parent env, and keeps ordinary/Claude paths separate',async t=>{
  const prevParent=process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
  const prevSubagentMcp=process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP;
  process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID='leaked-gateway-parent';
  process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP='1';
  const threads=[],meta=new Map(),events=[],launches=[];
  const store={threads,readAgentMeta:id=>meta.get(id),writeAgentMeta:(id,value)=>meta.set(id,value),async upsertThread(value){let row=threads.find(row=>row.id===value.id);if(row)Object.assign(row,value);else{row=value;threads.push(row);}return row;}};
  const manager=new AgentSessions(store,{publish:event=>events.push(event)},(command,args,launchOpts)=>{
    const f=peer(false,{sessionId:`agy-sess-${launches.length+1}`});
    launches.push({command,args,launchOpts,requests:f.requests});
    return f.child;
  });
  t.after(async()=>{
    if(prevParent===undefined)delete process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
    else process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID=prevParent;
    if(prevSubagentMcp===undefined)delete process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP;
    else process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP=prevSubagentMcp;
    await manager.close().catch(()=>{});
  });
  const catalog={models:[{model:'antigravity::gemini-4-hydrogen',displayName:'Antigravity · Hydrogen',supportedReasoningEfforts:[]}],available:true,reason:''};
  manager.officialModels=async()=>catalog;
  manager.officialCatalogs.set('antigravity',{...catalog,at:Date.now()});
  manager.models=async()=>[];manager.dshBridge.ensure=async()=>false;
  manager.pickerSources.set('antigravity',catalog.models);

  // 1. Workflow turn 1 (from command.workflowPeer): injects peer-only MCP with child thread id, clears parent env.
  await manager.handle({
    type:'thread.start',
    model:'antigravity::acp/gemini-4-hydrogen',
    projectPath:process.cwd(),
    initialText:'step 1',
    permission:'ask',
    workflowPeer:{runId:'run-agy-1',nodeId:'n1'},
  });
  const wfThread=threads[0];
  for(let i=0;i<100&&manager.owns(wfThread.id);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(wfThread.status,'completed');
  assert.deepEqual(meta.get(wfThread.id).workflowPeer,{runId:'run-agy-1',nodeId:'n1'});
  assert.equal(launches[0].launchOpts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined);
  const wfNew=launches[0].requests.find(r=>r.method==='session/new');
  assert.equal(wfNew.params.mcpServers.length,1);
  assert.equal(wfNew.params.mcpServers[0].name,'codex-mobile-control-peer');
  assert.match(wfNew.params.mcpServers[0].args[0],/cross-harness-peer-mcp\.mjs$/);
  assert.deepEqual(wfNew.params.mcpServers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:wfThread.id}]);

  // 2. Workflow turn 2 cold recovery (from meta.workflowPeer after clearing pool): resume also uses peer-only MCP.
  await manager.agyAcp.close();
  await manager.handle({
    type:'turn.start',
    threadId:wfThread.id,
    model:'antigravity::acp/gemini-4-hydrogen',
    projectPath:process.cwd(),
    text:'follow-up turn',
    permission:'ask',
  });
  for(let i=0;i<100&&manager.owns(wfThread.id);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(launches.length,2);
  assert.equal(launches[1].launchOpts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined);
  const wfResume=launches[1].requests.find(r=>r.method==='session/resume'||r.method==='session/load');
  assert.equal(wfResume.params.mcpServers.length,1);
  assert.equal(wfResume.params.mcpServers[0].name,'codex-mobile-control-peer');
  assert.deepEqual(wfResume.params.mcpServers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:wfThread.id}]);

  // 3. Ordinary non-workflow AGY ACP keeps subagent MCP and parent env binding.
  await manager.handle({
    type:'thread.start',
    model:'antigravity::acp/gemini-4-hydrogen',
    projectPath:process.cwd(),
    initialText:'ordinary agy acp',
    permission:'ask',
  });
  const ordThread=threads[1];
  for(let i=0;i<100&&manager.owns(ordThread.id);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(launches.length,3);
  assert.equal(launches[2].launchOpts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,ordThread.id);
  const ordNew=launches[2].requests.find(r=>r.method==='session/new');
  assert.equal(ordNew.params.mcpServers.length,1);
  assert.equal(ordNew.params.mcpServers[0].name,'codex-mobile-control-subagents');

  // 4. Official Claude ACP keeps ordinary subagent MCP path untouched.
  const claudeLaunches=[];
  const claudeRun=officialAcp({
    agent:'claude',
    cwd:process.cwd(),
    permission:'ask',
    content:[{type:'text',text:'claude test'}],
    parentThreadId:'claude-parent-1',
    subagentMcp:true,
    approve:async()=>false,
  },(cmd,args,opts)=>{
    const f=peer(false,{sessionId:'claude-s1'});
    claudeLaunches.push({opts,requests:f.requests});
    return f.child;
  });
  await claudeRun;
  assert.equal(claudeLaunches[0].opts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,'claude-parent-1');
  const claudeNew=claudeLaunches[0].requests.find(r=>r.method==='session/new');
  assert.equal(claudeNew.params.mcpServers[0].name,'codex-mobile-control-subagents');
});

test('AGY ACP peer-only mode suppresses parent env/subagent MCP and isolates warm pool by peer binding',async t=>{
  const prevParent=process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
  process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID='leaked-env-parent';
  const pool=new AgyAcpPool(300000,4);
  t.after(async()=>{
    if(prevParent===undefined)delete process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
    else process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID=prevParent;
    await pool.close().catch(()=>{});
  });

  // Even when parentThreadId/subagentMcp are passed alongside peerOnlyMcpThreadId,
  // agyAcp clears the general parent env/MCP and injects only peerOnlyMcpServers.
  let spawns=0;
  const pooledLaunches=[];
  const spawnFor=(sessionId)=>(cmd,args,opts)=>{
    spawns++;
    const f=peer(false,{sessionId});
    pooledLaunches.push({opts,requests:f.requests});
    return f.child;
  };
  assert.equal((await agyAcp({agent:'antigravity',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'1'}],parentThreadId:'must-be-cleared',subagentMcp:true,peerOnlyMcpThreadId:'child-a',approve:async()=>false},spawnFor('s-peer'),undefined,pool)).exitCode,0);
  assert.equal(spawns,1);
  assert.equal(pooledLaunches[0].opts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined);
  const newPeer=pooledLaunches[0].requests.find(r=>r.method==='session/new');
  assert.equal(newPeer.params.mcpServers.length,1);
  assert.equal(newPeer.params.mcpServers[0].name,'codex-mobile-control-peer');
  assert.deepEqual(newPeer.params.mcpServers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'child-a'}]);

  // Same session + same peerOnlyMcpThreadId hits warm pool.
  assert.equal((await agyAcp({agent:'antigravity',cwd:process.cwd(),session:'s-peer',permission:'ask',content:[{type:'text',text:'2'}],peerOnlyMcpThreadId:'child-a',approve:async()=>false},spawnFor('s-peer'),undefined,pool)).exitCode,0);
  assert.equal(spawns,1);

  // Same session + different peerOnlyMcpThreadId misses pool signature and spawns fresh connection.
  assert.equal((await agyAcp({agent:'antigravity',cwd:process.cwd(),session:'s-peer',permission:'ask',content:[{type:'text',text:'3'}],peerOnlyMcpThreadId:'child-b',approve:async()=>false},spawnFor('s-peer'),undefined,pool)).exitCode,0);
  assert.equal(spawns,2);
  const resumeB=pooledLaunches[1].requests.find(r=>r.method==='session/resume'||r.method==='session/load');
  assert.deepEqual(resumeB.params.mcpServers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'child-b'}]);

  // Same session switching to ordinary parentThreadId also misses pool signature and spawns fresh connection.
  assert.equal((await agyAcp({agent:'antigravity',cwd:process.cwd(),session:'s-peer',permission:'ask',content:[{type:'text',text:'4'}],parentThreadId:'ordinary-parent',subagentMcp:true,approve:async()=>false},spawnFor('s-peer'),undefined,pool)).exitCode,0);
  assert.equal(spawns,3);
  assert.equal(pooledLaunches[2].opts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,'ordinary-parent');
  const resumeOrd=pooledLaunches[2].requests.find(r=>r.method==='session/resume'||r.method==='session/load');
  assert.equal(resumeOrd.params.mcpServers[0].name,'codex-mobile-control-subagents');
});

test('hidden workflow node resumes only on matched workflowPeer via real StateStore and AgentHost IPC',async t=>{
  const prevHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  const prevParent=process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
  const tempHome=fs.mkdtempSync(path.join(os.tmpdir(),'agy-hidden-ipc-'));
  const projectDir=path.join(tempHome,'project');
  fs.mkdirSync(projectDir,{recursive:true});
  process.env.CODEX_MOBILE_CONTROL_HOME=tempHome;
  process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID='leaked-ipc-parent';

  const store=new StateStore();
  await store.load();
  const launches=[];
  const events=[];
  const catalog={models:[{model:'antigravity::gemini-4-hydrogen',displayName:'Antigravity · Hydrogen',supportedReasoningEfforts:[]}],available:true,reason:''};
  const scope=`agy-hidden-${randomUUID().slice(0,8)}`;
  let server;
  let remote;
  const lockFile=agentHostInfoPath(scope).replace(/\.json$/,'.lock');
  const infoFile=agentHostInfoPath(scope);

  const agents=new AgentSessions(store,{publish(event){events.push(event);server?.publish(event);}},(command,args,launchOpts)=>{
    const f=peer(false,{sessionId:`agy-ipc-sess-${launches.length+1}`});
    launches.push({command,args,launchOpts,requests:f.requests});
    return f.child;
  });
  agents.officialModels=async()=>catalog;
  agents.officialCatalogs.set('antigravity',{...catalog,at:Date.now()});
  agents.models=async()=>[];
  agents.pickerSources.set('antigravity',catalog.models);
  agents.onThreadCreated=async(requestId,threadId)=>{
    store.hideThread(threadId);
    server?.threadCreated(requestId,threadId);
  };

  server=new AgentHostServer(randomHostToken(),JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,async(method,params)=>{
    if(method==='officialModels')return await agents.officialModels(params[0],params[1]===true);
    if(method==='handle')return await agents.handle(params[0]);
    throw Error(`unsupported ${method}`);
  },()=>[],()=>{});

  t.after(async()=>{
    remote?.close();
    server?.close();
    await agents.close().catch(()=>{});
    store.close();
    fs.rmSync(lockFile,{force:true});
    fs.rmSync(infoFile,{force:true});
    if(prevHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME=prevHome;
    if(prevParent===undefined)delete process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID;
    else process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID=prevParent;
    fs.rmSync(tempHome,{recursive:true,force:true});
  });

  await server.listen(scope);
  fs.mkdirSync(path.dirname(lockFile),{recursive:true});
  fs.writeFileSync(lockFile,String(process.pid));
  remote=new RemoteAgentSessions(
    ()=> {},
    (onEvent,onRunning,onCreated,_scope,onDisconnect)=>new AgentHostClient(onEvent,onRunning,onCreated,onDisconnect,scope),
  );
  remote.setHarnessEnabledCheck(()=>true);

  // 1. Initial hidden workflow step over real TCP IPC.
  await remote.handle({
    type:'thread.start',
    requestId:'req-ipc-1',
    model:'antigravity::acp/gemini-4-hydrogen',
    projectPath:projectDir,
    initialText:'hidden step turn 1',
    permission:'ask',
    workflowPeer:{runId:'run-ipc-1',nodeId:'n1'},
  });
  const createdEvent=events.find(e=>e.type==='thread.started');
  assert.ok(createdEvent?.threadId);
  const wfThreadId=createdEvent.threadId;
  for(let i=0;i<100&&agents.owns(wfThreadId);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(store.threads.some(t=>t.id===wfThreadId),false,'workflow node stays excluded from store.threads');
  assert.equal(launches.length,1);
  assert.equal(launches[0].launchOpts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined);
  const firstNew=launches[0].requests.find(r=>r.method==='session/new');
  assert.equal(firstNew.params.mcpServers.length,1);
  assert.equal(firstNew.params.mcpServers[0].name,'codex-mobile-control-peer');
  assert.deepEqual(firstNew.params.mcpServers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:wfThreadId}]);

  // 2. Cold follow-up over real TCP IPC with matching workflowPeer and omitted projectPath uses persisted cwd.
  await agents.agyAcp.close();
  await remote.handle({
    type:'turn.start',
    requestId:'req-ipc-2',
    threadId:wfThreadId,
    model:'antigravity::acp/gemini-4-hydrogen',
    text:'hidden step turn 2',
    permission:'ask',
    workflowPeer:{runId:'run-ipc-1',nodeId:'n1'},
  });
  for(let i=0;i<100&&agents.owns(wfThreadId);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(launches.length,2);
  assert.equal(launches[1].launchOpts.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,undefined);
  assert.equal(launches[1].launchOpts.cwd,projectDir);
  const secondResume=launches[1].requests.find(r=>r.method==='session/resume'||r.method==='session/load');
  assert.equal(secondResume.params.mcpServers.length,1);
  assert.equal(secondResume.params.mcpServers[0].name,'codex-mobile-control-peer');
  assert.deepEqual(secondResume.params.mcpServers[0].env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:wfThreadId}]);

  // 3. Ordinary command, mismatched workflowPeer, and mismatched projectPath are all refused.
  await assert.rejects(
    remote.handle({type:'turn.start',requestId:'req-ipc-no-peer',threadId:wfThreadId,model:'antigravity::acp/gemini-4-hydrogen',text:'no marker',permission:'ask'}),
    /会话不存在/,
  );
  await assert.rejects(
    remote.handle({type:'turn.start',requestId:'req-ipc-wrong-run',threadId:wfThreadId,model:'antigravity::acp/gemini-4-hydrogen',text:'wrong run',permission:'ask',workflowPeer:{runId:'run-other',nodeId:'n1'}}),
    /会话不存在/,
  );
  await assert.rejects(
    remote.handle({type:'turn.start',requestId:'req-ipc-wrong-node',threadId:wfThreadId,model:'antigravity::acp/gemini-4-hydrogen',text:'wrong node',permission:'ask',workflowPeer:{runId:'run-ipc-1',nodeId:'n9'}}),
    /会话不存在/,
  );
  await assert.rejects(
    agents.handle({type:'turn.start',requestId:'req-ipc-wrong-cwd',threadId:wfThreadId,projectPath:path.join(tempHome,'other'),model:'antigravity::acp/gemini-4-hydrogen',text:'wrong dir',permission:'ask',workflowPeer:{runId:'run-ipc-1',nodeId:'n1'}}),
    /项目目录不匹配/,
  );

  // 4. Hidden coordinator / unbound thread cannot enter even if caller supplies a workflowPeer marker.
  await store.upsertThread({id:'antigravity-coordinator-hidden',projectPath:projectDir,title:'coord',status:'idle'});
  store.hideThread('antigravity-coordinator-hidden');
  store.writeAgentMeta('antigravity-coordinator-hidden',{model:'antigravity::acp/gemini-4-hydrogen',transport:'acp',permission:'ask'});
  await assert.rejects(
    agents.handle({type:'turn.start',requestId:'req-coord-spoof',threadId:'antigravity-coordinator-hidden',model:'antigravity::acp/gemini-4-hydrogen',text:'spoof',permission:'ask',workflowPeer:{runId:'run-ipc-1',nodeId:'n1'}}),
    /会话不存在/,
  );

  // 5. Uses store.findStoredThread exclusively (ignores any findThreadIncludingHidden shim), while archived or deleted workflow nodes are still refused.
  let usedFindThreadIncludingHidden=false;
  let usedFindStoredThread=0;
  const origFindStored=store.findStoredThread.bind(store);
  store.findThreadIncludingHidden=()=>{
    usedFindThreadIncludingHidden=true;
    return undefined;
  };
  store.findStoredThread=(threadId)=>{
    usedFindStoredThread++;
    return origFindStored(threadId);
  };
  await agents.handle({
    type:'turn.start',
    requestId:'req-ipc-3',
    threadId:wfThreadId,
    projectPath:projectDir,
    model:'antigravity::acp/gemini-4-hydrogen',
    text:'hidden step turn 3',
    permission:'ask',
    workflowPeer:{runId:'run-ipc-1',nodeId:'n1'},
  });
  for(let i=0;i<100&&agents.owns(wfThreadId);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(usedFindThreadIncludingHidden,false);
  assert.equal(usedFindStoredThread,1);
  store.findStoredThread=origFindStored;
  delete store.findThreadIncludingHidden;

  // 6. Hidden workflow coordinator resumes with workflowCoordinator marker without peer MCP, and cannot accept workflowPeer.
  const coordLaunchesBefore=launches.length;
  await remote.handle({
    type:'thread.start',
    requestId:'req-coord-1',
    model:'antigravity::acp/gemini-4-hydrogen',
    projectPath:projectDir,
    initialText:'coord turn 1',
    permission:'ask',
    workflowCoordinator:{workflowId:'wf-ipc-1'},
  });
  const coordStarted=events.find(e=>e.type==='thread.started'&&e.threadId!==wfThreadId);
  assert.ok(coordStarted?.threadId);
  const coordThreadId=coordStarted.threadId;
  for(let i=0;i<100&&agents.owns(coordThreadId);i++)await new Promise(resolve=>setTimeout(resolve,5));
  await agents.agyAcp.close();
  await remote.handle({
    type:'turn.start',
    requestId:'req-coord-2',
    threadId:coordThreadId,
    projectPath:projectDir,
    model:'antigravity::acp/gemini-4-hydrogen',
    text:'coord turn 2',
    permission:'ask',
    workflowCoordinator:{workflowId:'wf-ipc-1'},
  });
  for(let i=0;i<100&&agents.owns(coordThreadId);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(launches.length,coordLaunchesBefore+2);
  const coordTurn2Resume=launches[coordLaunchesBefore+1].requests.find(r=>r.method==='session/resume'||r.method==='session/load');
  assert.equal(coordTurn2Resume.params.mcpServers.length,0,'coordinator follow-up must never mount peer MCP');
  await assert.rejects(
    remote.handle({type:'turn.start',requestId:'req-coord-wrong-wf',threadId:coordThreadId,projectPath:projectDir,model:'antigravity::acp/gemini-4-hydrogen',text:'wrong wf',permission:'ask',workflowCoordinator:{workflowId:'wf-other'}}),
    /会话不存在/,
  );
  await assert.rejects(
    remote.handle({type:'turn.start',requestId:'req-coord-as-peer',threadId:coordThreadId,projectPath:projectDir,model:'antigravity::acp/gemini-4-hydrogen',text:'as peer',permission:'ask',workflowPeer:{runId:'run-ipc-1',nodeId:'n1'}}),
    /会话不存在/,
  );

  const wfThreadRecord=origFindStored(wfThreadId);
  await store.archiveThread(wfThreadId,wfThreadRecord);
  await assert.rejects(
    agents.handle({type:'turn.start',requestId:'req-archived',threadId:wfThreadId,model:'antigravity::acp/gemini-4-hydrogen',text:'archived',permission:'ask',workflowPeer:{runId:'run-ipc-1',nodeId:'n1'}}),
    /会话不存在/,
  );

  await store.restoreThread(wfThreadId);
  store.hideThread(wfThreadId);
  await store.deleteThread(wfThreadId);
  await assert.rejects(
    agents.handle({type:'turn.start',requestId:'req-deleted',threadId:wfThreadId,model:'antigravity::acp/gemini-4-hydrogen',text:'deleted',permission:'ask',workflowPeer:{runId:'run-ipc-1',nodeId:'n1'}}),
    /会话不存在/,
  );
});
