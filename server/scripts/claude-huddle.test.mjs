import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {officialAcp,readOfficialAcpCatalog} from '../src/services/claudeAcp.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {claudeDesktopSessions} from '../src/services/claudeDesktopSessions.ts';
import {claudePeerInbox} from '../src/services/claudePeerInbox.ts';
import {installClaudeDesktopPeer,uninstallClaudeDesktopPeer} from './install-claude-desktop-peer.mjs';

const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-claude-huddle-'));
process.env.CODEX_MOBILE_CONTROL_HOME=isolatedHome;
process.on('exit',()=>fs.rmSync(isolatedHome,{recursive:true,force:true}));

function peer(options={}){
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough(),requests=[];
  let sessionId=options.sessionId||'claude-fixture-session';
  let currentModel='claude-sonnet-5',currentEffort='high';
  const models=options.models||[{value:'claude-sonnet-5',name:'Sonnet 5'},{value:'claude-opus-5',name:'Opus 5'}];
  const levelsFor=model=>model==='claude-opus-5'?['low','medium','high','max']:['low','medium','high'];
  const config=()=>[
    {id:'model',category:'model',type:'select',currentValue:currentModel,options:models},
    {id:'thought_level',category:'thought_level',type:'select',currentValue:currentEffort,options:levelsFor(currentModel).map(value=>({value,name:value}))},
  ];
  let finish;const done=new Promise(resolve=>finish=resolve);
  const child={stdin,stdout,stderr,exitCode:null,then:done.then.bind(done),kill(){if(child.exitCode!=null)return true;child.exitCode=0;stdout.end();stderr.end();finish({exitCode:0});return true;}};
  stdin.on('data',chunk=>{for(const line of chunk.toString().trim().split('\n')){
    if(!line)continue;
    const request=JSON.parse(line);requests.push(request);
    queueMicrotask(()=>{
      if(request.id===undefined)return;
      let result={};
      if(request.method==='initialize')result={agentCapabilities:{loadSession:true,promptCapabilities:{image:true}},_meta:{steering:{supported:options.steer!==false}}};
      if(request.method==='session/new'||request.method==='session/load'){
        if(request.method==='session/load')sessionId=request.params.sessionId;
        result={sessionId,modes:{availableModes:[{id:'default'},{id:'acceptEdits'},{id:'bypassPermissions'},{id:'plan'}]},configOptions:config()};
        if(options.commands)setTimeout(()=>{
          const update={sessionUpdate:'available_commands_update',availableCommands:options.commands.map(name=>({name}))};
          stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,update}})+'\n');
        },5);
      }
      if(request.method==='session/set_config_option'){
        if(request.params.configId==='model')currentModel=request.params.value;
        if(request.params.configId==='thought_level')currentEffort=request.params.value;
        result={configOptions:config()};
      }
      if(request.method==='_session/steering')result={outcome:options.steerOutcome||'injected'};
      if(request.method==='session/prompt'){
        if(options.onPrompt){
          const outcome=options.onPrompt({request,stdout,emitUpdate:update=>stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,update}})+'\n')});
          if(outcome&&typeof outcome.then==='function'){void outcome.then(value=>stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:value})+'\n'));return;}
          result=outcome||{stopReason:'end_turn'};
        }else result={stopReason:'end_turn'};
      }
      stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n');
    });
  }});
  return {child,requests};
}

const waitFor=async(predicate,label='condition')=>{
  for(let i=0;i<300;i++){
    const value=await predicate();
    if(value)return value;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  throw Error(`等待超时：${label}`);
};
const records=run=>{const list=[];run.stdout.on('data',chunk=>list.push(...chunk.toString().trim().split('\n').filter(Boolean).map(JSON.parse)));return list;};

test('Claude ACP injects only the peer-only MCP with its proof and prompt hooks',async()=>{
  const f=peer();
  const run=officialAcp({agent:'claude',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'hello'}],parentThreadId:'claude-parent',subagentMcp:false,peerOnlyMcpThreadId:'claude-thread',peerProof:'proof-value',peerHookThread:'claude-thread',approve:async()=>false},()=>f.child);
  await run;
  const create=f.requests.find(row=>row.method==='session/new');
  assert.equal(create.params.mcpServers.length,1);
  assert.equal(create.params.mcpServers[0].name,'codex-mobile-control-peer');
  const env=Object.fromEntries(create.params.mcpServers[0].env.map(entry=>[entry.name,entry.value]));
  assert.equal(env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,'claude-thread');
  assert.equal(env.CODEX_MOBILE_CONTROL_PEER_PROOF,'proof-value');
  const hooks=create.params._meta?.claudeCode?.options?.settings?.hooks;
  assert(hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command.includes('--thread claude-thread'));
  assert(hooks?.PostToolUse?.[0]?.hooks?.[0]?.command.includes('claude-peer-hook.mjs'));
});

test('Claude ACP maps thought chunks, plans, assistant text and commands',async()=>{
  const f=peer({onPrompt:({emitUpdate})=>{
    emitUpdate({sessionUpdate:'available_commands_update',availableCommands:[{name:'compact'},{name:'help'}]});
    emitUpdate({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'想一想'}});
    emitUpdate({sessionUpdate:'plan',entries:[{content:'第一步',status:'pending',priority:'high'}]});
    emitUpdate({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'完成'}});
    return {stopReason:'end_turn'};
  }});
  const run=officialAcp({agent:'claude',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'hello'}],approve:async()=>false},()=>f.child);
  const events=records(run);
  await run;
  await waitFor(()=>events.some(event=>event.type==='commands'),'commands event');
  assert.deepEqual(events.find(event=>event.type==='commands').commands,['compact','help']);
  assert(events.some(event=>event.type==='assistant'&&event.message.content.some(block=>block.type==='thinking'&&block.thinking==='想一想')));
  assert(events.some(event=>event.type==='assistant'&&event.message.content.some(block=>block.type==='text'&&block.text==='完成')));
  assert.deepEqual(events.find(event=>event.type==='plan').entries,[{content:'第一步',status:'pending',priority:'high'}]);
});

test('Claude ACP steering injects into the running turn through _session/steering',async()=>{
  let releasePrompt;
  const f=peer({onPrompt:()=>new Promise(resolve=>{releasePrompt=resolve;})});
  const run=officialAcp({agent:'claude',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'start'}],approve:async()=>false},()=>f.child);
  await waitFor(()=>f.requests.some(row=>row.method==='session/prompt'),'session/prompt');
  await run.steer('follow up',[{mimeType:'image/png',data:'aGk='}]);
  const steer=f.requests.find(row=>row.method==='_session/steering');
  assert.equal(steer.params.sessionId,'claude-fixture-session');
  assert.deepEqual(steer.params.prompt,[{type:'text',text:'follow up'},{type:'image',mimeType:'image/png',data:'aGk='}]);
  releasePrompt({stopReason:'end_turn'});
  await run;
});

test('Claude ACP rejects steering when the adapter does not advertise it',async()=>{
  let releasePrompt;
  const f=peer({steer:false,onPrompt:()=>new Promise(resolve=>{releasePrompt=resolve;})});
  const run=officialAcp({agent:'claude',cwd:process.cwd(),permission:'ask',content:[{type:'text',text:'start'}],approve:async()=>false},()=>f.child);
  await waitFor(()=>f.requests.some(row=>row.method==='session/prompt'),'session/prompt');
  await assert.rejects(run.steer('nope'),/不支持运行中引导/);
  releasePrompt({stopReason:'end_turn'});
  await run;
});

test('Claude ACP catalog exposes capabilities and probes effort levels per model',async()=>{
  const f=peer({commands:['compact','model','help']});
  const catalog=await readOfficialAcpCatalog('claude',process.cwd(),()=>f.child);
  assert.equal(catalog.supportsImages,true);
  assert.equal(catalog.supportsSteer,true);
  assert.equal(catalog.supportsResume,true);
  assert.equal(catalog.supportsPlan,true);
  assert.deepEqual(catalog.supportedCommands,['compact','model','help']);
  const sonnet=catalog.models.find(model=>model.model==='claude::claude-sonnet-5');
  const opus=catalog.models.find(model=>model.model==='claude::claude-opus-5');
  assert.deepEqual(sonnet.supportedReasoningEfforts.map(level=>level.reasoningEffort),['low','medium','high']);
  assert.deepEqual(opus.supportedReasoningEfforts.map(level=>level.reasoningEffort),['low','medium','high','max']);
  assert.equal(f.requests.at(-1).method,'session/set_config_option');
  assert.equal(f.requests.at(-1).params.value,'claude-sonnet-5');
});

function fixture(t,launch){
  const threads=[],metadata=new Map(),events=[];
  const store={
    threads,readAgentMeta:id=>metadata.get(id),
    readAgentMetaBatch:async ids=>new Map(ids.filter(id=>metadata.has(id)).map(id=>[id,metadata.get(id)])),
    writeAgentMeta:(id,value)=>metadata.set(id,structuredClone(value)),
    async upsertThread(value){let row=threads.find(row=>row.id===value.id);if(row)Object.assign(row,value);else{row={...value};threads.push(row);}return row;},
    async addApproval(){},async resolveApproval(){},
  };
  const manager=new AgentSessions(store,{publish:event=>events.push(event)},launch,undefined,undefined,async agent=>({command:agent==='antigravity'?'agy':agent,source:'path'}));
  manager.officialModels=async()=>({models:[{model:'claude::claude-sonnet-5',displayName:'Claude · Sonnet 5',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}],available:true,reason:''});
  manager.models=async()=>[];
  manager.dshBridge.ensure=async()=>false;
  t.after(()=>manager.close());
  return {manager,store,threads,metadata,events,settle:async id=>{for(let i=0;i<400&&manager.owns(id);i++)await new Promise(resolve=>setTimeout(resolve,5));}};
}

test('gateway-hosted Claude sessions receive peer-only MCP, proof, hooks and steer',async t=>{
  const launches=[];
  let releasePrompt;
  const f=fixture(t,(command,args,opts)=>{
    const p=peer({onPrompt:()=>new Promise(resolve=>{releasePrompt=resolve;})});
    launches.push({command,args,opts,requests:p.requests,p});
    return p.child;
  });
  f.manager.peerProofIssuer=id=>`proof-${id}`;
  await f.manager.handle({type:'thread.start',model:'claude::claude-sonnet-5',permission:'ask',initialText:'hello',agentTransport:'acp'});
  const id=f.threads.at(-1).id;
  const launch=await waitFor(()=>launches[0]?.requests.some(row=>row.method==='session/prompt')&&launches[0],'claude session prompt');
  assert.equal(launch.opts.env.CODEX_MOBILE_CONTROL_GATEWAY_LAUNCHED,'1');
  const created=launch.requests.find(row=>row.method==='session/new');
  assert.equal(created.params.mcpServers.length,1);
  assert.equal(created.params.mcpServers[0].name,'codex-mobile-control-peer');
  const env=Object.fromEntries(created.params.mcpServers[0].env.map(entry=>[entry.name,entry.value]));
  assert.equal(env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,id);
  assert.equal(env.CODEX_MOBILE_CONTROL_PEER_PROOF,`proof-${id}`);
  const hooks=created.params._meta?.claudeCode?.options?.settings?.hooks;
  assert(hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command.includes(`--thread ${id}`));
  assert.deepEqual(await f.manager.steer(id,'more detail'),{delivery:'guide'});
  assert(launch.requests.some(row=>row.method==='_session/steering'&&row.params.prompt[0].text==='more detail'));
  releasePrompt({stopReason:'end_turn'});
  await f.settle(id);
});

test('Claude compact sends the advertised slash command through the ACP session',async t=>{
  const launches=[];
  const f=fixture(t,(command,args,opts)=>{
    const p=peer();
    launches.push({opts,requests:p.requests});
    return p.child;
  });
  await f.manager.handle({type:'thread.start',model:'claude::claude-sonnet-5',projectPath:process.cwd(),permission:'ask',initialText:'hello',agentTransport:'acp'});
  const id=f.threads.at(-1).id;
  await waitFor(()=>launches.length===1&&!f.manager.owns(id),'first claude turn');
  f.manager.commandCapabilities.set('claude',['compact','help']);
  await f.manager.control(id,{kind:'compact'});
  await waitFor(()=>launches.length===2&&!f.manager.owns(id),'compact turn');
  const prompt=launches[1].requests.find(row=>row.method==='session/prompt');
  assert.deepEqual(prompt.params.prompt,[{type:'text',text:'/compact'}]);
});

test('Claude Desktop threads resume the shared session only while no desktop peer is live',async t=>{
  const launches=[];
  const f=fixture(t,(command,args,opts)=>{
    const p=peer({sessionId:'cli-uuid'});
    launches.push({opts,requests:p.requests});
    return p.child;
  });
  const id='claude-desktop-11111111-2222-4333-8444-555555555555';
  await f.store.upsertThread({id,projectPath:process.cwd(),title:'desktop',status:'idle'});
  t.after(()=>{delete claudeDesktopSessions.find;delete claudeDesktopSessions.hasLivePeer;delete claudeDesktopSessions.desktopMeta;});
  claudeDesktopSessions.find=async()=>({sessionId:'local_11111111-2222-4333-8444-555555555555',cliSessionId:'cli-uuid',file:'fixture.jsonl',revision:'r',model:'claude::claude-sonnet-5',effort:'high',thread:{id,title:'desktop',projectPath:process.cwd(),status:'idle',createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'}});
  claudeDesktopSessions.desktopMeta=()=>({permissionMode:'bypassPermissions'});
  claudeDesktopSessions.hasLivePeer=()=>true;
  await assert.rejects(f.manager.handle({type:'turn.start',threadId:id,text:'from phone'}),/正在桌面端运行/);
  claudeDesktopSessions.hasLivePeer=()=>false;
  await f.manager.handle({type:'turn.start',threadId:id,text:'from phone'});
  await waitFor(()=>launches[0]?.requests.some(row=>row.method==='session/prompt'),'desktop resume prompt');
  const load=launches[0].requests.find(row=>row.method==='session/load');
  assert.equal(load.params.sessionId,'cli-uuid');
  assert(launches[0].requests.some(row=>row.method==='session/set_mode'&&row.params.modeId==='bypassPermissions'));
  await f.settle(id);
  assert.equal(f.metadata.get(id).session,'cli-uuid');
  assert.equal(f.metadata.get(id).transport,'acp');
});

test('Claude Desktop picks map raw desktop model ids to ACP catalog aliases',async t=>{
  const launches=[];
  const f=fixture(t,(command,args,opts)=>{
    const p=peer();
    launches.push({requests:p.requests});
    return p.child;
  });
  f.manager.officialModels=async()=>({models:[
    {model:'claude::default',displayName:'Claude · default',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
    {model:'claude::sonnet',displayName:'Claude · sonnet',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
    {model:'claude::opus',displayName:'Claude · opus',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
  ],available:true,reason:''});
  const id='claude-desktop-22222222-3333-4444-8555-666666666666';
  await f.store.upsertThread({id,projectPath:process.cwd(),title:'desktop',status:'idle'});
  t.after(()=>{delete claudeDesktopSessions.find;delete claudeDesktopSessions.hasLivePeer;delete claudeDesktopSessions.desktopMeta;});
  claudeDesktopSessions.find=async()=>({sessionId:'local_22222222-3333-4444-8555-666666666666',cliSessionId:'cli-alias',file:'fixture.jsonl',revision:'r',model:'claude::claude-sonnet-5',effort:'high',thread:{id,title:'desktop',projectPath:process.cwd(),status:'idle',createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'}});
  claudeDesktopSessions.desktopMeta=()=>({permissionMode:'bypassPermissions'});
  claudeDesktopSessions.hasLivePeer=()=>false;
  await f.manager.validate('claude::sonnet',id);
  await f.manager.handle({type:'turn.start',threadId:id,text:'hello'});
  await waitFor(()=>launches[0]?.requests.some(row=>row.method==='session/prompt'),'alias desktop prompt');
  assert(launches[0].requests.some(row=>row.method==='session/set_config_option'&&row.params.configId==='model'&&row.params.value==='sonnet'));
  await f.settle(id);
  assert.equal(f.metadata.get(id).model,'claude::sonnet');
});

test('Claude Desktop live peers take phone turns and guides through the local inbox',async t=>{
  const launches=[],sent=[];
  const f=fixture(t,(command,args,opts)=>{const p=peer();launches.push({opts});return p.child;});
  const id='claude-desktop-33333333-4444-4555-8666-777777777777';
  await f.store.upsertThread({id,projectPath:process.cwd(),title:'desktop',status:'running'});
  const originalSend=claudePeerInbox.send;
  let permissionMode='bypassPermissions';
  claudePeerInbox.send=async input=>{sent.push(input);};
  claudeDesktopSessions.find=async()=>({sessionId:'local_33333333-4444-4555-8666-777777777777',cliSessionId:'cli-live',file:'fixture.jsonl',revision:'r',model:'claude::claude-sonnet-5',effort:'high',thread:{id,title:'desktop',projectPath:process.cwd(),status:'running',createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'}});
  claudeDesktopSessions.desktopMeta=()=>({permissionMode});
  claudeDesktopSessions.hasLivePeer=()=>true;
  claudeDesktopSessions.livePeer=()=>({pid:4242,sessionId:'cli-live',socketPath:'\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef',status:'busy'});
  t.after(()=>{
    claudePeerInbox.send=originalSend;
    delete claudeDesktopSessions.find;delete claudeDesktopSessions.hasLivePeer;delete claudeDesktopSessions.desktopMeta;delete claudeDesktopSessions.livePeer;
  });
  // A live desktop peer owns the session: the inbox message needs no catalog probe or ACP launch.
  f.manager.officialModels=async()=>({models:[],available:false,reason:'no catalog'});
  await f.manager.validate('claude::sonnet',id);
  await f.manager.handle({type:'turn.start',threadId:id,text:'from phone',requestId:'req-inbox'});
  assert.deepEqual(sent,[{pid:4242,sessionId:'cli-live',text:'from phone',fromMode:'bypass'}]);
  assert.equal(launches.length,0);
  const user=f.events.find(event=>event.type==='user.message'&&event.requestId==='req-inbox');
  assert.equal(user?.text,'from phone');
  assert.equal(user?.turnId,undefined);
  assert.equal(f.threads.find(row=>row.id===id).status,'running');
  // Guides also go through the inbox, and the permission class follows the desktop session.
  permissionMode='acceptEdits';
  assert.deepEqual(await f.manager.steer(id,'guide text',[],[],'req-guide'),{delivery:'queue'});
  assert.deepEqual(sent.at(-1),{pid:4242,sessionId:'cli-live',text:'guide text',fromMode:'prompting'});
  assert(f.events.some(event=>event.type==='user.message'&&event.requestId==='req-guide'));
  const settings=await f.manager.settings(id);
  assert.equal(settings.canSteer,true);
  assert.equal(settings.permission,'auto');
  // Inbox frames carry only text; attachments are refused instead of silently dropped.
  await assert.rejects(f.manager.handle({type:'turn.start',threadId:id,text:'with image',images:[{id:'image-1'}]}),/只发送文字/);
  await assert.rejects(f.manager.steer(id,'with file',[],[{path:'a.txt',name:'a.txt'}]),/只发送文字/);
  assert.equal(sent.length,2);
});

test('Claude peer inbox frames use the cross-session user message wire format',()=>{
  const frame=claudePeerInbox.frame({from:'uds:\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef',fromMode:'prompting',text:'你好',msgId:'11111111-2222-4333-8444-555555555555'});
  assert.equal(frame.msgV,1);
  assert.equal(frame.msg_id,'11111111-2222-4333-8444-555555555555');
  assert.equal(frame.type,'user');
  assert.equal(frame.priority,'next');
  assert.equal(frame.from,'uds:\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef');
  assert.equal(frame.message.role,'user');
  assert(frame.message.content.startsWith('<cross-session-message from="uds:\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef" from-name="Codex Mobile Control" from-mode="prompting">\n'));
  assert(frame.message.content.includes('\n\n你好\n</cross-session-message>'));
});

test('Claude Desktop peer installer writes MCP and hooks idempotently and removes them',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-claude-install-'));
  try{
    const env={CLAUDE_CONFIG_DIR:path.join(home,'.claude')};
    const first=installClaudeDesktopPeer(env,home);
    installClaudeDesktopPeer(env,home);
    const global=JSON.parse(fs.readFileSync(first.global,'utf8'));
    assert.equal(global.mcpServers['codex-mobile-control-peer'].type,'stdio');
    assert(global.mcpServers['codex-mobile-control-peer'].args[0].endsWith('claude-desktop-peer-mcp.mjs'));
    const settings=JSON.parse(fs.readFileSync(first.settings,'utf8'));
    for(const event of ['UserPromptSubmit','PostToolUse'])assert.equal(settings.hooks[event].length,1);
    assert(settings.hooks.UserPromptSubmit[0].hooks[0].command.includes('claude-peer-hook.mjs'));
    uninstallClaudeDesktopPeer(env,home);
    const afterGlobal=JSON.parse(fs.readFileSync(first.global,'utf8'));
    assert.equal(afterGlobal.mcpServers['codex-mobile-control-peer'],undefined);
    const afterSettings=JSON.parse(fs.readFileSync(first.settings,'utf8'));
    assert.equal(afterSettings.hooks,undefined);
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('Claude transcript usage counts each response once and folds cache into context',async()=>{
  const {parseClaudeTranscript}=await import('../src/services/claudeSessionTokens.ts');
  const row=(id,model,usage,extra={})=>JSON.stringify({type:'assistant',isSidechain:false,uuid:'u-'+id+'-'+Math.random(),message:{id,model,usage,...extra}});
  const summary=parseClaudeTranscript([
    row('msg_1','deepseek-v4.1-flash',{input_tokens:10,cache_read_input_tokens:100,cache_creation_input_tokens:0,output_tokens:5}),
    row('msg_1','deepseek-v4.1-flash',{input_tokens:10,cache_read_input_tokens:100,cache_creation_input_tokens:0,output_tokens:5}),
    row('msg_2','deepseek-v4.1-flash',{input_tokens:20,cache_read_input_tokens:100,cache_creation_input_tokens:30,output_tokens:7,output_tokens_details:{thinking_tokens:2}}),
    row('msg_3','<synthetic>',{input_tokens:999,output_tokens:999}),
    JSON.stringify({type:'assistant',isSidechain:true,message:{id:'msg_side',model:'deepseek-v4.1-flash',usage:{input_tokens:500,output_tokens:50}}}),
  ]);
  assert.equal(summary.model,'deepseek-v4.1-flash');
  assert.deepEqual(summary.tokens,{input:110+150,cached:200,output:12,reasoning:2,total:260+12,last:157,context:157,contextWindow:null});
});
