// AGY 桌面/CLI 通道串线定向回归：通道归属以原生会话为准，污染 meta 安全恢复，
// 跨通道选择在发送前拦截，桌面新建/续发保持原生路由。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {agyDesktopModelSelection,agyDesktopPageSelection,agyDesktopSummarySelection,agyDesktopTurnSelection,agyDesktopSessions,watchAgyDesktopSessions} from '../src/services/agyDesktopSessions.ts';
import {findDesktopConfig,findDesktopPickerModel} from '../src/services/agyDesktopSend.ts';

const fixtureExecutable=async()=>({command:'agy',source:'path'});
const cliId='antigravity-e7512db4-3500-4956-ba7d-c238113a705c';
const desktopId='antigravity-aaaa1111-2222-3333-4444-555555555555';

test('桌面模型标识拆分保留模型名和推理档位',()=>{
  assert.deepEqual(agyDesktopModelSelection('gemini-4-hydrogen-high'),{model:'antigravity::desktop/gemini-4-hydrogen',effort:'high',base:'gemini-4-hydrogen'});
  assert.deepEqual(agyDesktopModelSelection('antigravity::desktop/claude-sonnet-5-5-low'),{model:'antigravity::desktop/claude-sonnet-5-5',effort:'low',base:'claude-sonnet-5-5'});
  assert.deepEqual(agyDesktopModelSelection('gemini-pro-orchestrator-g1-pro'),{model:'antigravity::desktop/gemini-pro-orchestrator-g1-pro',effort:'',base:'gemini-pro-orchestrator-g1-pro'});
  assert.deepEqual(agyDesktopModelSelection('Gemini 4 Neon (Medium)'),{model:'antigravity::desktop/gemini-4-neon',effort:'medium',base:'gemini-4-neon'});
  assert.deepEqual(agyDesktopModelSelection('antigravity::desktop/Gemini 4 Neon (Medium)'),{model:'antigravity::desktop/gemini-4-neon',effort:'medium',base:'gemini-4-neon'});
});

test('桌面轨迹变化会发布模型和档位并写入会话状态',async()=>{
  const id='antigravity-12345678-1234-1234-1234-123456789abc';
  const thread={id,title:'desktop',status:'idle',projectPath:''};
  const metadata=new Map();
  const events=[];
  let revision='one',model='gemini-4-hydrogen-medium';
  const store={threads:[thread],isThreadHidden:()=>false,upsertThread:async input=>Object.assign(thread,input),sidebarAgentMeta:async ids=>new Map(ids.filter(id=>metadata.has(id)).map(id=>[id,metadata.get(id)])),mergeAgentMetaBatch:async updates=>{for(const {id,model,effort} of updates)metadata.set(id,{...(metadata.get(id)||{}),model,effort});},hasAgentHistoryBatch:async()=>new Set(),forgetNativeMirror:async()=>{},forgetNativeMirrorsIfUnused:async ids=>new Set(ids)};
  const sessions={listAsync:async()=>[{sessionId:'12345678-1234-1234-1234-123456789abc',revision,events:[],thread}],summaryAsync:async()=>({sessionId:'12345678-1234-1234-1234-123456789abc',status:'idle',model,revision}),isConfirmedDeleted:()=>false};
  let close=watchAgyDesktopSessions(store,{publish:(event,persist)=>events.push({event,persist})},()=>false,sessions);
  try{
    for(let attempt=0;attempt<40&&!events.some(row=>row.event.type==='model.changed');attempt++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(events.filter(row=>row.event.type==='model.changed').length,0,'initial snapshot must establish state without a false change');
    revision='two';model='gemini-4-hydrogen-high';
    for(let attempt=0;attempt<20&&!events.some(row=>row.event.type==='model.changed');attempt++)await new Promise(resolve=>setTimeout(resolve,260));
    const change=events.find(row=>row.event.type==='model.changed')?.event;
    assert.equal(change?.fromModel,'antigravity::desktop/gemini-4-hydrogen');
    assert.equal(change?.toModel,'antigravity::desktop/gemini-4-hydrogen');
    assert.equal(change?.fromEffort,'medium');
    assert.equal(change?.toEffort,'high');
    assert.equal(change?.thinkingLevel,'high');
    assert.equal(metadata.get(id).effort,'high');
  }finally{await close();}
});

test('AGY 使用目录别名，并在活动回合保留已接收的模型选择',async t=>{
  assert.deepEqual(agyDesktopModelSelection('gemini-4-helium'),{model:'antigravity::desktop/gemini-helium',base:'gemini-helium',effort:''});
  assert.deepEqual(agyDesktopSummarySelection({modelLabel:'Gemini Hydrogen (Medium)'}),{model:'antigravity::desktop/gemini-4-hydrogen',base:'gemini-4-hydrogen',effort:'medium'});
  const id='antigravity-12345678-1234-4321-1234-123456789abc';
  const thread={id,title:'desktop',status:'idle',projectPath:''};
  const events=[];
  const metadata={model:'antigravity::desktop/gemini-helium',effort:'medium'};
  const store={threads:[thread],isThreadHidden:()=>false,upsertThread:async input=>Object.assign(thread,input),sidebarAgentMeta:async()=>new Map([[id,metadata]]),mergeAgentMetaBatch:async updates=>{for(const {model,effort} of updates)Object.assign(metadata,{model,effort});}};
  let revision='initial',status='idle',model='gemini-4-helium',modelLabel='Gemini Helium (Medium)';
  const sessions={listAsync:async()=>[{revision,thread:{...thread,status}}],summaryAsync:async()=>({model,modelLabel})};
  t.mock.timers.enable({apis:['setInterval']});
  const close=watchAgyDesktopSessions(store,{publish:event=>events.push(event)},()=>false,sessions);
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  const tick=async()=>{t.mock.timers.tick(5000);await settle();};
  try{
    await settle();
    revision='started';status='running';model='gemini-4-hydrogen';modelLabel='Gemini Hydrogen (Medium)';
    await tick();
    assert.deepEqual(agyDesktopPageSelection({model,modelLabel},metadata),metadata);
    assert.equal(metadata.model,'antigravity::desktop/gemini-helium');
    assert.equal(events.filter(e=>e.type==='model.changed').length,0);
    metadata.model='antigravity::desktop/gemini-4-hydrogen';
    status='idle';model='gemini-4-helium';modelLabel='Gemini Helium (Medium)';
    await tick();
    assert.equal(metadata.model,'antigravity::desktop/gemini-4-hydrogen','a canceled selection leaves the accepted preference intact');
    assert.equal(events.filter(e=>e.type==='model.changed').length,0);
    revision='new-native-model';model='gemini-hydrogen';modelLabel='Gemini Hydrogen (Low)';
    await tick();
    const changes=events.filter(e=>e.type==='model.changed');
    assert.equal(changes.length,1);
    assert.equal(changes[0].toModel,'antigravity::desktop/gemini-4-hydrogen');
    assert.equal(metadata.effort,'low');
  }finally{await close();}
});

// isDesktopSession / summary read the desktop stores under USERPROFILE, so every
// test runs against a private home: a summaries row marks desktop ownership and
// a trajectory file in the CLI store marks CLI ownership (CLI wins).
async function withNativeHome(){
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'agy-channel-guard-'));
  const previous=process.env.USERPROFILE,previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  const roots=['LOCALAPPDATA','ProgramFiles','ProgramFiles(x86)'].map(key=>[key,process.env[key]]);
  for(const [key] of roots)process.env[key]=home;
  process.env.USERPROFILE=home;
  process.env.CODEX_MOBILE_CONTROL_HOME=path.join(home,'app-data');
  const summaries=path.join(home,'.gemini','antigravity','conversation_summaries.db');
  await fs.mkdir(path.dirname(summaries),{recursive:true});
  const db=new DatabaseSync(summaries);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,preview TEXT,step_count INTEGER,
    last_modified_time TEXT,last_user_input_time TEXT,workspace_uris TEXT,status TEXT,source TEXT,killed INTEGER,
    not_fully_idle INTEGER,winning_conversation_id TEXT,nesting_depth INTEGER,parent_conversation_id TEXT)`);
  db.close();
  return {async markDesktop(session){
    const rows=new DatabaseSync(summaries);
    rows.prepare('INSERT INTO conversation_summaries(conversation_id,source) VALUES (?,\'\')').run(session);
    rows.close();
  },async markCli(session){
    const dir=path.join(home,'.gemini','antigravity-cli','conversations');
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,session+'.db'),'');
  },async cleanup(){
    for(const [key,value] of roots){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    await fs.rm(home,{recursive:true,force:true});
  }};
}

function fixture(metadata,threads){
  const events=[],runs=[];
  const store={threads,readAgentMeta:id=>metadata.get(id),readAgentMetaBatch:async ids=>new Map(ids.filter(id=>metadata.has(id)).map(id=>[id,metadata.get(id)])),writeAgentMeta:(id,v)=>metadata.set(id,structuredClone(v)),
    async upsertThread(value){let t=threads.find(t=>t.id===value.id);if(t)Object.assign(t,value);else threads.push(t={...value});return t;}};
  const launch=(_command,args)=>{
    let resolve;const done=new Promise(r=>resolve=r);
    const stdout=new PassThrough(),stderr=new PassThrough();
    const child={stdin:new PassThrough(),stdout,stderr,then:done.then.bind(done),
      kill(){stdout.end();resolve({exitCode:1})},
      line(value){stdout.write(JSON.stringify(value)+'\n')},
      finish(exitCode=0){stdout.end();resolve({exitCode})}};
    runs.push({child,args});return child;
  };
  const manager=new AgentSessions(store,{publish:e=>events.push(e)},launch,undefined,undefined,fixtureExecutable);
  const cliModels=[{model:'antigravity::gemini-3-pro',supportedReasoningEfforts:['low','medium','high'].map(reasoningEffort=>({reasoningEffort})),defaultReasoningEffort:'medium'}];
  manager.models=async()=>cliModels;
  manager.pickerSources.set('antigravity',cliModels);
  const settle=async id=>{for(let i=0;i<200&&manager.owns(id);i++)await new Promise(r=>setTimeout(r,5));assert(!manager.owns(id));};
  return {manager,events,runs,settle};
}

test('历史 CLI 会话发送桌面模型在启动前拦截，并按 CLI 上报模型恢复通道',async()=>{
  const home=await withNativeHome();
  const metadata=new Map([[cliId,{session:'cli-conv',model:'antigravity::desktop/gemini-3.8-flash',effort:'high',actualModel:'gemini-3-pro-high',permission:'auto'}]]);
  const threads=[{id:cliId,title:'github-skill',status:'error',projectPath:''}];
  const {manager,runs}=fixture(metadata,threads);
  try{
    await home.markCli(cliId.slice('antigravity-'.length));
    await assert.rejects(manager.handle({type:'turn.start',threadId:cliId,model:'antigravity::desktop/gemini-3.8-flash',effort:'high',text:'hi',permission:'auto'}),/桌面模型仅适用于 AGY 桌面会话/);
    // Nothing reached the CLI: no child was spawned with the desktop model id.
    assert.equal(runs.length,0);
    // Even the failed send restored the channel from the CLI's own last report.
    const meta=metadata.get(cliId);
    assert.equal(meta.model,'antigravity::gemini-3-pro');
    assert.equal(meta.effort,'high');
    const settings=await manager.settings(cliId);
    assert.equal(settings.model,'antigravity::gemini-3-pro');
    assert.equal(settings.effort,'high');
  }finally{await manager.close();await home.cleanup();}
});

test('CLI 会话用真实通道模型续发：模型与高档位按 CLI 目录传递',async()=>{
  const home=await withNativeHome();
  const metadata=new Map([[cliId,{session:'cli-conv',model:'antigravity::gemini-3-pro',effort:'high',permission:'auto'}]]);
  const threads=[{id:cliId,title:'t',status:'idle',projectPath:''}];
  const {manager,runs,settle}=fixture(metadata,threads);
  try{
    await home.markCli(cliId.slice('antigravity-'.length));
    await manager.handle({type:'turn.start',threadId:cliId,model:'antigravity::gemini-3-pro',effort:'high',text:'hi',permission:'auto'});
    assert.equal(runs.length,1);
    const args=runs[0].args;
    assert.equal(args[args.indexOf('--model')+1],'gemini-3-pro');
    assert.equal(args[args.indexOf('--effort')+1],'high');
    assert.equal(args[args.indexOf('--conversation')+1],'cli-conv');
    runs[0].child.line({event:'result',result:{status:'SUCCESS',response:'ok',conversation_id:'cli-conv'}});
    runs[0].child.finish();
    await settle(cliId);
  }finally{await manager.close();await home.cleanup();}
});

test('桌面原生会话续发仍走桌面路由，不落 CLI',async()=>{
  const home=await withNativeHome();
  const metadata=new Map([[desktopId,{model:'antigravity::desktop/gemini-3.8-flash',effort:'high',permission:'auto'}]]);
  const {manager,runs}=fixture(metadata,[]);
  try{
    await home.markDesktop(desktopId.slice('antigravity-'.length));
    await assert.rejects(manager.handle({type:'turn.start',threadId:desktopId,text:'hi',permission:'auto'}),/未安装 Antigravity/);
    assert.equal(runs.length,0);
  }finally{await manager.close();await home.cleanup();}
});

test('网关新建桌面会话的续发在原生目录未就绪时仍保持桌面路由',async()=>{
  const home=await withNativeHome();
  const metadata=new Map([[desktopId,{model:'antigravity::desktop/gemini-3.8-flash',effort:'high',permission:'full'}]]);
  const {manager,runs}=fixture(metadata,[]);
  try{
    // No summaries row yet (native store lagging behind creation): the desktop
    // selection without a CLI session id still routes to the desktop turn.
    await assert.rejects(manager.handle({type:'turn.start',threadId:desktopId,text:'hi',permission:'full'}),/未安装 Antigravity/);
    assert.equal(runs.length,0);
  }finally{await manager.close();await home.cleanup();}
});

test('新建 AGY 桌面会话在未安装时直接失败，不回退 CLI',async()=>{
  const home=await withNativeHome();
  const threads=[];
  const {manager,runs}=fixture(new Map(),threads);
  try{
    await assert.rejects(manager.handle({type:'thread.start',model:'antigravity::desktop/gemini-3.8-flash',effort:'high',initialText:'hi',permission:'auto',projectPath:''}),/未安装 Antigravity/);
    assert.equal(runs.length,0);
    assert.equal(threads.length,0);
  }finally{await manager.close();await home.cleanup();}
});

test('桌面会话校验拒绝 CLI 模型，ACP 会话拒绝桌面模型',async()=>{
  const home=await withNativeHome();
  const metadata=new Map([['antigravity-bbbb2222-3333-4444-5555-666666666666',{transport:'acp',session:'acp-1',model:'antigravity::acp/gemini'}]]);
  const {manager}=fixture(metadata,[]);
  try{
    await home.markDesktop(desktopId.slice('antigravity-'.length));
    await assert.rejects(manager.validate('antigravity::gemini-3-pro',desktopId),/只能选择 Antigravity 桌面模型/);
    await assert.rejects(manager.validate('antigravity::desktop/gemini-3.8-flash','antigravity-bbbb2222-3333-4444-5555-666666666666'),/桌面模型仅适用于 AGY 桌面会话/);
  }finally{await manager.close();await home.cleanup();}
});

test('污染 meta 缺少 CLI 上报模型时保持原值并要求重选，不静默换模型',async()=>{
  const home=await withNativeHome();
  const metadata=new Map([[cliId,{session:'cli-conv',model:'antigravity::desktop/gemini-3.8-flash',effort:'high'}]]);
  const threads=[{id:cliId,title:'t',status:'error',projectPath:''}];
  const {manager,runs}=fixture(metadata,threads);
  try{
    await home.markCli(cliId.slice('antigravity-'.length));
    await assert.rejects(manager.handle({type:'turn.start',threadId:cliId,text:'hi',permission:'auto'}),/桌面模型仅适用于 AGY 桌面会话/);
    assert.equal(runs.length,0);
    // No recoverable CLI model: the polluted selection is kept so the user is
    // prompted to re-pick, never silently switched.
    assert.equal(metadata.get(cliId).model,'antigravity::desktop/gemini-3.8-flash');
  }finally{await manager.close();await home.cleanup();}
});

test('桌面无思考强度模型可正常通过档位校验进入发送链路',async()=>{
  const home=await withNativeHome();
  const http=await import('node:http');
  const server=http.createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    const method=req.url?.split('/').pop();
    if(method==='GetAllCascadeTrajectories')return res.end(JSON.stringify({trajectorySummaries:{}}));
    if(method==='GetCascadeModelConfigData')return res.end(JSON.stringify({clientModelConfigs:[{modelId:'gemini-pro-orchestrator',label:'Orchestrator (Carbon)',modelOrAlias:{model:'MODEL_PLACEHOLDER_M667'}}]}));
    res.statusCode=404;res.end(JSON.stringify({message:'unknown'}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const daemon=path.join(process.env.USERPROFILE,'.gemini','antigravity','daemon');
  await fs.mkdir(daemon,{recursive:true});
  await fs.writeFile(path.join(daemon,`hub_${port}.json`),JSON.stringify({pid:process.pid,httpPort:port,csrfToken:'tok'}));
  const metadata=new Map([[desktopId,{model:'antigravity::desktop/gemini-pro-orchestrator',effort:'',permission:'full'}]]);
  const {manager}=fixture(metadata,[]);
  // A directory cannot execute. Exercise the not-started path without launching an installed LS.
  const oldLs=process.env.CODEX_MOBILE_CONTROL_AGY_DESKTOP_LS;
  process.env.CODEX_MOBILE_CONTROL_AGY_DESKTOP_LS=daemon;
  try{
    await home.markDesktop(desktopId.slice('antigravity-'.length));
    await manager.validate('antigravity::desktop/gemini-pro-orchestrator',desktopId);
    await assert.rejects(manager.handle({type:'turn.start',threadId:desktopId,model:'antigravity::desktop/gemini-pro-orchestrator-unknown',text:'hi',permission:'full'}),/不在可用目录中/);
    // Reaches agyDesktopMetadata (and stops at mock host without a real language_server),
    // proving the effort check did not reject an effort-less desktop model.
    await assert.rejects(manager.handle({type:'turn.start',threadId:desktopId,model:'antigravity::desktop/gemini-pro-orchestrator',text:'hi',permission:'full'}),/AGY 桌面端暂不可达/);
  }finally{
    if(oldLs===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGY_DESKTOP_LS;
    else process.env.CODEX_MOBILE_CONTROL_AGY_DESKTOP_LS=oldLs;
    await new Promise(resolve=>server.close(resolve));
    await manager.close();await home.cleanup();
  }
});

test('桌面回合结束时 watcher 发布 turn.completed 并清掉卡住的运行状态',async()=>{
  const id='antigravity-bbbb2222-3333-4444-5555-666666666666';
  const thread={id,title:'desktop turn',status:'running',projectPath:'',updatedAt:'2026-11-17T00:00:00.000Z'};
  const events=[];let status='running';
  const store={threads:[thread],isThreadHidden:()=>false,upsertThread:async input=>Object.assign(thread,input),sidebarAgentMeta:async()=>new Map(),mergeAgentMetaBatch:async()=>{},hasAgentHistoryBatch:async()=>new Set(),forgetNativeMirror:async()=>{},forgetNativeMirrorsIfUnused:async ids=>new Set(ids)};
  const sessions={listAsync:async()=>[{sessionId:id.slice('antigravity-'.length),revision:'same',events:[],thread:{...thread,status,updatedAt:'2026-11-17T00:01:00.000Z'}}],
    summaryAsync:async()=>({sessionId:id.slice('antigravity-'.length),status,revision:'same'}),isConfirmedDeleted:()=>false};
  const close=watchAgyDesktopSessions(store,{publish:(event,persist)=>events.push({event,persist})},()=>false,sessions);
  try{
    await new Promise(resolve=>setTimeout(resolve,60));
    assert.equal(events.filter(row=>row.event.type==='turn.completed').length,0,'a still running turn must not report an end');
    // Desktop turns end inside the desktop app; this process never sees a
    // terminal event. Only the native summary can release the running state.
    status='completed';
    // The watcher polls every 5s; allow one full cycle plus margin.
    for(let attempt=0;attempt<160&&!events.some(row=>row.event.type==='turn.completed');attempt++)await new Promise(resolve=>setTimeout(resolve,100));
    const end=events.find(row=>row.event.type==='turn.completed')?.event;
    assert.equal(end?.status,'completed');
    assert.equal(thread.status,'completed');
    // Repeating the pass must not spam the same turn end.
    const count=events.filter(row=>row.event.type==='turn.completed').length;
    await new Promise(resolve=>setTimeout(resolve,60));
    assert.equal(events.filter(row=>row.event.type==='turn.completed').length,count);
  }finally{await close();}
});

// Model spellings seen in real desktop stores (2026-11): the id used by the
// catalog, the trajectory's internal id, and the display label all need to
// resolve to the same config or the console's send is refused before the RPC.
const desktopCatalogFixture=[
  {modelId:'gemini-4-hydrogen-high',label:'Gemini 4 Hydrogen (High)',modelOrAlias:{model:'MODEL_PLACEHOLDER_M525'}},
  {modelId:'gemini-4-hydrogen-medium',label:'Gemini 4 Hydrogen (Medium)',modelOrAlias:{model:'MODEL_PLACEHOLDER_M526'}},
  {modelId:'gemini-pro-orchestrator',label:'Orchestrator (Carbon)',modelOrAlias:{model:'MODEL_PLACEHOLDER_M667'}},
  {modelId:'gemini-pro-orchestrator-argon',label:'Orchestrator (Argon)',modelOrAlias:{model:'MODEL_PLACEHOLDER_M681'}},
  {modelId:'claude-opus-5-5-medium',label:'Claude Opus 5.5 (Medium)',modelOrAlias:{model:'MODEL_PLACEHOLDER_M401'}},
  {modelId:'gpt-oss-120b-medium',label:'GPT-OSS 120B (Medium)',modelOrAlias:{model:'MODEL_OPENAI_GPT_OSS_120B_MEDIUM'}},
];
const pickerFixture=()=>{
  const models=new Map();
  // The live catalog/picker carry catalog ids only; `…-g1-pro` is a
  // trajectory-only spelling and resolves through its label instead.
  for(const config of desktopCatalogFixture){
    const match=/-(low|medium|high|xhigh|max)$/.exec(config.modelId);
    const effort=match?.[1],base=match?config.modelId.slice(0,-effort.length-1):config.modelId;
    const template={model:`antigravity::desktop/${base}`,displayName:`Antigravity · ${config.label.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)$/i,'')}`,providerId:'antigravity-desktop',providerName:'Antigravity'};
    const previous=models.get(base);
    if(previous)previous.supportedReasoningEfforts.push({reasoningEffort:effort});
    else models.set(base,{...template,supportedReasoningEfforts:effort?[{reasoningEffort:effort}]:[],defaultReasoningEffort:effort});
  }
  return [...models.values()];
};

test('桌面模型目录按 id、轨迹内部 id 和展示名都能解析到同一个配置',()=>{
  const byKey=(selection)=>{const config=findDesktopConfig(desktopCatalogFixture,selection);assert(config,JSON.stringify(selection));return config.modelOrAlias.model;};
  assert.equal(byKey({model:'antigravity::desktop/gemini-4-hydrogen',effort:'high'}),'MODEL_PLACEHOLDER_M525');
  assert.equal(byKey({model:'gemini-4-hydrogen-tiered',effort:'high'}),'MODEL_PLACEHOLDER_M525');
  // A reasoning level inherited from another model must not make a model
  // without variants (Orchestrator) unresolvable.
  assert.equal(byKey({model:'antigravity::desktop/gemini-pro-orchestrator',effort:'high'}),'MODEL_PLACEHOLDER_M667');
  assert.equal(byKey({model:'gemini-pro-orchestrator-g1-pro',label:'Orchestrator (Argon)'}),'MODEL_PLACEHOLDER_M681');
  // The label's parenthetical names the variant; it must not be collapsed onto
  // whichever sibling happens to have the longest id.
  assert.equal(byKey({model:'gemini-pro-orchestrator-g1-pro',label:'Orchestrator (Carbon)'}),'MODEL_PLACEHOLDER_M667');
  assert.equal(byKey({model:'antigravity::desktop/claude-opus-5.5',effort:'medium',label:'Claude Opus 5.5 (Medium)'}),'MODEL_PLACEHOLDER_M401');
});

test('桌面选择器把轨迹里的内部 id 归到可发送的模型条目',()=>{
  const picker=pickerFixture();
  assert.equal(findDesktopPickerModel(picker,{model:'antigravity::desktop/gemini-4-hydrogen',label:'Gemini 4 Hydrogen (High)'}).model,'antigravity::desktop/gemini-4-hydrogen');
  assert.equal(findDesktopPickerModel(picker,{model:'antigravity::desktop/gemini-4-hydrogen-tiered',label:'Gemini 4 Hydrogen (High)'}).model,'antigravity::desktop/gemini-4-hydrogen');
  // Orchestrator variants are separate bases, so the label (not the drifted id)
  // has to select the entry.
  assert.equal(findDesktopPickerModel(picker,{model:'antigravity::desktop/gemini-pro-orchestrator-g1-pro',label:'Orchestrator (Argon)'}).model,'antigravity::desktop/gemini-pro-orchestrator-argon');
  assert.equal(findDesktopPickerModel(picker,{model:'antigravity::desktop/not-a-model'}),undefined);
});

test('轨迹模型 id 与展示名合成为模型+档位，不把别的模型的档位带过来',()=>{
  assert.deepEqual(agyDesktopSummarySelection({model:'gemini-4-hydrogen',modelLabel:'Gemini 4 Hydrogen (High)'}),
    {model:'antigravity::desktop/gemini-4-hydrogen',effort:'high',base:'gemini-4-hydrogen'});
  assert.deepEqual(agyDesktopSummarySelection({model:'claude-opus-5-5-medium'}),
    {model:'antigravity::desktop/claude-opus-5-5',effort:'medium',base:'claude-opus-5-5'});
  assert.equal(agyDesktopSummarySelection({model:'gemini-pro-orchestrator',modelLabel:'Orchestrator (Carbon)'}).effort,'');
});

test('原生轨迹模型摘要跳过取消的生成，并分别读取模型 id 和展示名',async()=>{
  const home=await withNativeHome();
  const session='cccc3333-4444-5555-6666-777777777777';
  const field=(tag,payload)=>{
    const encode=value=>{const out=[];while(value>127){out.push((value&127)|128);value>>>=7;}out.push(value);return Buffer.from(out);};
    return Buffer.concat([encode(tag<<3|2),encode(payload.length),payload]);
  };
  const blob=field(1,Buffer.concat([field(19,Buffer.from('gemini-4-hydrogen')),field(21,Buffer.from('Gemini 4 Hydrogen (High)'))]));
  const canceled=Buffer.concat([field(1,field(21,Buffer.from('Gemini Helium (Medium)'))),field(5,Buffer.from('canceled'))]);
  await home.markDesktop(session);
  const dir=path.join(process.env.USERPROFILE,'.gemini','antigravity','conversations');
  await fs.mkdir(dir,{recursive:true});
  const db=new DatabaseSync(path.join(dir,session+'.db'));
  try{
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
    const insert=db.prepare('INSERT INTO gen_metadata(idx,data) VALUES (?,?)');
    insert.run(1,blob);
    insert.run(2,canceled);
  }finally{db.close();}
  try{
    const summary=await agyDesktopSessions.summaryAsync('antigravity-'+session);
    assert.equal(summary.model,'gemini-4-hydrogen');
    assert.equal(summary.modelLabel,'Gemini 4 Hydrogen (High)');
    assert.equal(summary.effort,'high');
    const read=(await agyDesktopSessions.readAsync('antigravity-'+session));
    assert.equal(read.modelLabel,'Gemini 4 Hydrogen (High)');
    assert.equal(read.effort,'high');
  }finally{await home.cleanup();}
});

test('换模型发送时不继承上一个模型的思考档位',()=>{
  const meta={model:'antigravity::desktop/gemini-4-hydrogen',effort:'high'};
  // Same model keeps its stored level.
  assert.deepEqual(agyDesktopTurnSelection({commandModel:'antigravity::desktop/gemini-4-hydrogen',meta}),
    {model:'antigravity::desktop/gemini-4-hydrogen',base:'gemini-4-hydrogen',effort:'high'});
  // Orchestrator has no levels; the Hydrogen level must not follow it.
  assert.deepEqual(agyDesktopTurnSelection({commandModel:'antigravity::desktop/gemini-pro-orchestrator',meta}),
    {model:'antigravity::desktop/gemini-pro-orchestrator',base:'gemini-pro-orchestrator',effort:''});
  // The native conversation level is only inherited for the same base.
  assert.equal(agyDesktopTurnSelection({commandModel:'antigravity::desktop/gemini-4-neon',summary:{model:'gemini-4-hydrogen',modelLabel:'Gemini 4 Hydrogen (High)'}}).effort,'');
  assert.equal(agyDesktopTurnSelection({commandModel:'antigravity::desktop/gemini-4-hydrogen',summary:{model:'gemini-4-hydrogen',modelLabel:'Gemini 4 Hydrogen (High)'}}).effort,'high');
  // A text-only send with no stored model follows the trajectory's level and
  // collapses the internal `…-tiered` id onto the catalog base.
  assert.deepEqual(agyDesktopTurnSelection({summary:{model:'gemini-4-hydrogen-tiered-high',modelLabel:'Gemini 4 Hydrogen (High)'}}),
    {model:'antigravity::desktop/gemini-4-hydrogen',base:'gemini-4-hydrogen',effort:'high'});
  // Dots in a label must not replace the id that the catalog actually uses.
  assert.deepEqual(agyDesktopSummarySelection({model:'claude-opus-5-5-medium',modelLabel:'Claude Opus 5.5 (Medium)'}),
    {model:'antigravity::desktop/claude-opus-5-5',base:'claude-opus-5-5',effort:'medium'});
});

test('桌面端多轮轨迹独立保留 turn.completed 完成时间与 step 132 verbal 结构',async()=>{
  const home=await withNativeHome();
  const session='dddd4444-5555-6666-7777-888888888888';
  const varint=value=>{
    let v=BigInt(value);const out=[];
    while(v>127n){out.push(Number(v&127n)|128);v>>=7n;}
    out.push(Number(v));return Buffer.from(out);
  };
  const pbStr=(tag,val)=>{const b=Buffer.isBuffer(val)?val:Buffer.from(String(val));return Buffer.concat([varint((tag<<3)|2),varint(b.length),b]);};
  const pbInt=(tag,val)=>Buffer.concat([varint((tag<<3)|0),varint(val)]);
  const ts=sec=>Buffer.concat([pbInt(1,sec),pbInt(2,0)]);
  const hdr=(createdSec,completedSec,call)=>[pbStr(1,ts(createdSec)),...(completedSec?[pbStr(8,ts(completedSec))]:[]),...(call?[pbStr(4,call)]:[])];
  const dir=path.join(process.env.USERPROFILE,'.gemini','antigravity','conversations');
  await fs.mkdir(dir,{recursive:true});
  const summaries=new DatabaseSync(path.join(process.env.USERPROFILE,'.gemini','antigravity','conversation_summaries.db'));
  summaries.prepare('INSERT INTO conversation_summaries(conversation_id,title,status,last_modified_time,source) VALUES (?,?,?,?,?)')
    .run(session,'Verbal Test','IDLE','2026-11-29T00:05:00.000Z','');
  summaries.close();

  const t1Start=1795900000,t1ToolStart=1795900002,t1ToolEnd=1795900007,t1MidEnd=1795900010,t1FinalEnd=1795900025;
  const t2Start=1795901000,t2End=1795901012;
  const db=new DatabaseSync(path.join(dir,session+'.db'));
  try{
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
    const ins=db.prepare('INSERT INTO steps(idx,step_type,status,step_payload) VALUES (?,?,?,?)');
    // Turn 1: user -> commentary+tools -> step 132 verbal results -> final answer
    ins.run(1,14,3,Buffer.concat([pbStr(5,Buffer.concat(hdr(t1Start,0,null))),pbStr(19,pbStr(2,'first prompt'))]));
    const callCmd=Buffer.concat([pbStr(1,'call_cmd'),pbStr(2,'run_command'),pbStr(3,'{"CommandLine":"echo ok","Cwd":"F:\\\\demo"}')]);
    const callPlan=Buffer.concat([pbStr(1,'call_plan'),pbStr(2,'update_steps'),pbStr(3,'{"steps":[]}')]);
    const callEdit=Buffer.concat([pbStr(1,'call_edit'),pbStr(2,'edit_file'),pbStr(3,'{"Path":"F:\\\\demo\\\\app.ts","Target":"a","Replacement":"b"}')]);
    ins.run(2,15,3,Buffer.concat([
      pbStr(5,Buffer.concat(hdr(t1Start+1,t1MidEnd,null))),
      pbStr(20,Buffer.concat([pbStr(1,'正在检查环境…'),pbStr(3,'thinking'),pbStr(7,callCmd),pbStr(7,callPlan),pbStr(7,callEdit)])),
    ]));
    const cmdF3=Buffer.concat([pbStr(5,'Ran'),pbStr(9,pbStr(1,'check demo status')),pbStr(10,pbStr(3,Buffer.concat([pbStr(1,'echo ok'),pbStr(2,'F:\\demo'),pbInt(3,1),pbStr(4,'boom')])))]);
    ins.run(3,132,3,Buffer.concat([pbInt(4,3),pbStr(5,Buffer.concat(hdr(t1ToolStart,t1ToolEnd,callCmd))),pbStr(140,pbStr(2,Buffer.concat([pbStr(1,'Created At: x\nCompleted At: y\nboom'),pbStr(3,cmdF3)])))]));
    const planF3=Buffer.concat([pbStr(1,'2 steps'),pbStr(2,'- [x] first\n- [ ] second\n')]);
    ins.run(4,132,3,Buffer.concat([pbInt(4,3),pbStr(5,Buffer.concat(hdr(t1ToolEnd,t1ToolEnd+1,callPlan))),pbStr(140,pbStr(2,Buffer.concat([pbStr(1,'OK'),pbStr(3,planF3)])))]));
    const editF3=Buffer.concat([pbStr(5,'Edited'),pbStr(9,pbStr(4,Buffer.concat([pbStr(1,'file:///F:/demo/app.ts'),pbStr(2,Buffer.concat([pbInt(1,5),pbInt(2,2)]))])))]);
    ins.run(5,132,3,Buffer.concat([pbInt(4,3),pbStr(5,Buffer.concat(hdr(t1ToolEnd+1,t1ToolEnd+3,callEdit))),pbStr(140,pbStr(2,Buffer.concat([pbStr(1,'Made 1 replacement'),pbStr(3,editF3)])))]));
    ins.run(6,15,3,Buffer.concat([pbStr(5,Buffer.concat(hdr(t1ToolEnd+4,t1FinalEnd,null))),pbStr(20,pbStr(1,'第一轮已完成。'))]));
    // Turn 2: user -> final answer
    ins.run(7,14,3,Buffer.concat([pbStr(5,Buffer.concat(hdr(t2Start,0,null))),pbStr(19,pbStr(2,'second prompt'))]));
    ins.run(8,15,3,Buffer.concat([pbStr(5,Buffer.concat(hdr(t2Start+1,t2End,null))),pbStr(20,pbStr(1,'第二轮答复。'))]));
  }finally{db.close();}
  try{
    const {events}=(await agyDesktopSessions.readAsync('antigravity-'+session));
    const turnEnds=events.filter(e=>e.type==='turn.completed');
    assert.equal(turnEnds.length,2);
    assert.notEqual(turnEnds[0].turnId,turnEnds[1].turnId,'every turn must keep its own unique turnId');
    assert.equal(turnEnds[0].createdAt,new Date(t1FinalEnd*1000).toISOString(),'turn 1 must end at its real header.8 timestamp, not turn 2 start');
    assert.equal(turnEnds[1].createdAt,new Date(t2End*1000).toISOString());

    const deltas=events.filter(e=>e.type==='message.delta');
    assert.equal(deltas[0].phase,'commentary');
    assert.equal(deltas[1].phase,'final_answer');
    assert.equal(deltas[2].phase,'final_answer');

    const cmdStart=events.find(e=>e.type==='tool.started'&&e.toolName==='run_command');
    const cmdOut=events.find(e=>e.type==='tool.output'&&e.toolName==='run_command');
    const cmdEnd=events.find(e=>e.type==='tool.completed'&&e.toolName==='run_command');
    assert.equal(cmdStart?.title,'运行 · check demo status');
    assert.equal(cmdStart?.turnId,turnEnds[0].turnId);
    assert.equal(cmdStart?.createdAt,new Date(t1ToolStart*1000).toISOString());
    assert.equal(cmdEnd?.createdAt,new Date(t1ToolEnd*1000).toISOString());
    assert.equal(cmdOut?.text,'boom');
    assert.equal(cmdEnd?.status,'error');
    assert.equal(cmdEnd?.exitCode,1);
    assert.equal(cmdEnd?.durationMs,(t1ToolEnd-t1ToolStart)*1000);

    const plan=events.find(e=>e.type==='plan.updated');
    assert.equal(plan?.title,'任务清单 · 2 步');
    assert.equal(plan?.text,'✓ first\n待开始 second');

    const editEnd=events.find(e=>e.type==='tool.completed'&&e.toolName==='edit_file');
    assert.equal(editEnd?.title,'编辑 · app.ts');
    assert.deepEqual(editEnd?.fileChanges,[{path:path.normalize('F:\\demo\\app.ts'),added:5,removed:2}]);
    assert.match(editEnd?.diff||'',/-a[\s\S]*\+b/);
  }finally{await home.cleanup();}
});

test('desktopMediaInputs 编码上传图片并随桌面步骤 Media 还原缩略图附件（含纯发图）',async()=>{
  const home=await withNativeHome();
  const {desktopMediaInputs}=await import('../src/services/imageUploads.ts');
  const {recoverMobileUploadImages,mergeDeepSeekThreadEvents}=await import('../src/services/mobileHistory.ts');
  const uploadDir=path.join(home.dir||'','app-data','uploads');
  // Resolve upload dir inside CODEX_MOBILE_CONTROL_HOME
  const realUploadDir=path.join(process.env.CODEX_MOBILE_CONTROL_HOME,'uploads');
  await fs.mkdir(realUploadDir,{recursive:true});
  const imageId='11111111-2222-4333-8444-555555555555.png';
  const pngBytes=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82]);
  await fs.writeFile(path.join(realUploadDir,imageId),pngBytes);

  const media=await desktopMediaInputs([{id:imageId,name:'screen.png'}]);
  assert.equal(media.length,1);
  assert.equal(media[0].mimeType,'image/png');
  assert.equal(media[0].inlineData,pngBytes.toString('base64'));
  assert.equal(media[0].displayName,'screen.png');
  assert.equal(media[0].uri,path.resolve(realUploadDir,imageId).replaceAll('\\','/'));

  // Write desktop SQLite trajectory step_type=14 with f9 Media (no text: image-only prompt)
  const session='99999999-1111-2222-3333-444444444444';
  const summaries=path.join(process.env.USERPROFILE,'.gemini','antigravity','conversation_summaries.db');
  const sumDb=new DatabaseSync(summaries);
  sumDb.prepare('INSERT INTO conversation_summaries(conversation_id,title,status,source,step_count) VALUES (?,?,?,?,?)').run(session,'纯图测试','CASCADE_RUN_STATUS_IDLE','',2);
  sumDb.close();
  const pbVarint=n=>{const out=[];while(n>=128){out.push((n&127)|128);n>>>=7;}out.push(n);return Buffer.from(out);};
  const pbTag=(f,w)=>pbVarint(f*8+w);
  const pbStr=(f,v)=>{const b=Buffer.isBuffer(v)?v:Buffer.from(String(v),'utf8');return Buffer.concat([pbTag(f,2),pbVarint(b.length),b]);};
  const pbInt=(f,v)=>Buffer.concat([pbTag(f,0),pbVarint(v)]);
  const ts=sec=>Buffer.concat([pbInt(1,sec)]);
  const convDbPath=path.join(process.env.USERPROFILE,'.gemini','antigravity','conversations',session+'.db');
  await fs.mkdir(path.dirname(convDbPath),{recursive:true});
  const convDb=new DatabaseSync(convDbPath);
  convDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_payload BLOB)');
  const mediaProto=Buffer.concat([pbStr(1,'image/png'),pbStr(5,media[0].uri),pbStr(9,'screen.png')]);
  const userInput=Buffer.concat([pbStr(2,''),pbStr(9,mediaProto)]);
  convDb.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(0,14,3,Buffer.concat([pbStr(5,pbStr(1,ts(1796000000))),pbStr(19,userInput)]));
  convDb.close();

  try{
    const {events}=(await agyDesktopSessions.readAsync('antigravity-'+session));
    const nativeUser=events.find(e=>e.type==='user.message');
    assert.ok(nativeUser,'纯图 user_input 必须保留原生 user.message');
    assert.equal(nativeUser.text,'');
    assert.deepEqual(nativeUser.attachments,[{name:'screen.png',path:path.resolve(realUploadDir,imageId)}]);
    const receipt={type:'user.message',threadId:'antigravity-'+session,requestId:'req-img-only',text:'',images:[{id:imageId,name:'screen.png'}],createdAt:new Date(1796000000*1000).toISOString()};
    const restored=await recoverMobileUploadImages(mergeDeepSeekThreadEvents(events,[receipt],false,true));
    const users=restored.filter(e=>e.type==='user.message');
    assert.equal(users.length,1);
    assert.equal(users[0].requestId,'req-img-only');
    assert.deepEqual(users[0].images,[{id:imageId,name:'screen.png'}]);
    assert.equal(users[0].attachments,undefined);
  }finally{await home.cleanup();}
});
