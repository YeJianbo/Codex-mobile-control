// Regression: a trusted remote (Gemini MCP) dispatch to Pi Ember must launch
// at approval=auto instead of dying on the generic Pi full-access gate, and
// must enter the existing scoped launcher (workspace extension only, builtin
// tools off, env-bound workspace root/write grant). Ordinary Pi launches
// without the host-injected Gemini workspace policy keep the full-access
// requirement, and a client command cannot forge the policy. Fixture-only:
// a stand-in Pi RpcClient drives the real AgentSessions -> piRpc -> pool
// launcher path, a temp workspace holds synthetic files, and no real Pi
// process, model request or credential is touched. Run after `npm run build`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AgentSessions} from '../dist/services/agentSessions.js';
import {closeAllPiRpc,setPiRpcModuleForTest} from '../dist/services/piRpc.js';
import {assertSubagentCapability,canonicalPath,geminiWorkspacePolicy,narrowSubagentPolicy} from '../dist/services/subagentPolicy.js';
import piWorkspaceExtension from '../dist/services/piWorkspaceExtension.js';
import {clientCommandSchema} from '../dist/transport/clientCommands.js';

const model='pi::opencode/muse-ember-1.1';

class StubPiClient{
  constructor(config){
    this.config=config;
    this.prompts=[];
    this.setModelCalls=[];
    this.emitter=new EventEmitter();
    this.process=new EventEmitter();
    StubPiClient.instances.push(this);
  }
  async start(){}
  async stop(){}
  async getState(){const at=this.config.args.indexOf('--session-id');return {sessionId:at>=0?this.config.args[at+1]:'pi-sess-fixture',isStreaming:false};}
  async getSessionStats(){return null;}
  async setModel(provider,id){this.setModelCalls.push([provider,id]);return {id};}
  onEvent(listener){this.emitter.on('event',listener);return ()=>this.emitter.off('event',listener);}
  async prompt(text){this.prompts.push(text);queueMicrotask(()=>this.emitter.emit('event',{type:'agent_settled'}));return 'started';}
}
StubPiClient.instances=[];

function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-gemini-dispatch-'));
  const workspace=path.join(root,'workspace');
  fs.mkdirSync(workspace,{recursive:true});
  fs.writeFileSync(path.join(workspace,'fixture.txt'),'fixture text\n');
  const saved={
    PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR,
    CODEX_MOBILE_CONTROL_AGENTS:process.env.CODEX_MOBILE_CONTROL_AGENTS,
    CODEX_MOBILE_CONTROL_AGENT_HOST:process.env.CODEX_MOBILE_CONTROL_AGENT_HOST,
  };
  // An empty Pi home keeps piEcnuEnvironment on its no-config path: the
  // fixture never reads a real models.json or resolves a real credential.
  process.env.PI_CODING_AGENT_DIR=path.join(root,'pi-home');
  process.env.CODEX_MOBILE_CONTROL_AGENTS='pi';
  delete process.env.CODEX_MOBILE_CONTROL_AGENT_HOST;
  StubPiClient.instances.length=0;
  setPiRpcModuleForTest({module:{RpcClient:StubPiClient},root:'stub',cliPath:'stub'});
  const threads=[],meta=new Map(),events=[];
  const store={
    threads,
    readAgentMeta:id=>meta.get(id),
    writeAgentMeta:(id,value)=>meta.set(id,structuredClone(value)),
    findStoredThread:id=>threads.find(thread=>thread.id===id),
    async upsertThread(value){const thread=threads.find(row=>row.id===value.id);if(thread)return Object.assign(thread,value);threads.push(value);return value;},
  };
  const manager=new AgentSessions(store,{publish:event=>events.push(event)},
    ()=>{throw Error('fixture must not spawn a CLI directly');},async()=>({exitCode:0,stdout:'',stderr:''}),async()=>({exitCode:0}),
    async agent=>({command:agent,source:'path'}));
  manager.pickerSources.set('pi',[{model,supportedReasoningEfforts:[]}]);
  manager.pickerStamps.set('pi',manager.agentStamp('pi'));
  manager.pickerChecks.set('pi',{at:Date.now(),stamp:manager.agentStamp('pi')});
  const canonical=canonicalPath(workspace);
  const policies={
    write:narrowSubagentPolicy(geminiWorkspacePolicy(workspace),workspace,{approval:'auto',writablePaths:[workspace]}),
    read:narrowSubagentPolicy(geminiWorkspacePolicy(workspace),workspace,{approval:'auto',readOnly:true,writablePaths:[]}),
  };
  const waitIdle=async id=>{for(let i=0;i<200&&manager.owns(id);i++)await new Promise(resolve=>setTimeout(resolve,5));assert.equal(manager.owns(id),false);};
  const cleanup=async()=>{
    await manager.close();
    await closeAllPiRpc();
    setPiRpcModuleForTest(undefined);
    for(const [key,value] of Object.entries(saved)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    fs.rmSync(root,{recursive:true,force:true});
  };
  return {root,workspace,canonical,threads,meta,events,manager,policies,waitIdle,cleanup};
}

function assertScopedLaunch(client,workspaceRoot,write){
  assert.equal(client.config.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE,workspaceRoot);
  assert.equal(client.config.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE,write?'1':'0');
  assert.equal(client.config.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID,undefined,'a Gemini-scoped Pi session gets no peer surface');
  for(const flag of ['--no-builtin-tools','--no-extensions','--no-mcp','--no-skills','--no-context-files']){
    assert.ok(client.config.args.includes(flag),`launcher keeps ${flag}`);
  }
  const extension=client.config.args[client.config.args.indexOf('--extension')+1];
  assert.ok(extension.endsWith(path.join('dist','services','piWorkspaceExtension.js')),`only the workspace extension loads, got ${extension}`);
  assert.equal(client.config.args.filter(arg=>arg==='--extension').length,1);
}

test('Gemini write dispatch launches Pi Ember scoped at ask/auto, never upgrading to full',async()=>{
  const f=fixture();
  try{
    assert.doesNotThrow(()=>assertSubagentCapability('pi',f.policies.write));
    assert.equal(f.policies.write.approval,'auto');
    assert.deepEqual(f.policies.write.writablePaths,[f.canonical]);
    await f.manager.handle({type:'thread.start',model,permission:'ask',projectPath:f.workspace,initialText:'inspect the fixture',subagentPolicy:f.policies.write});
    const id=f.threads.at(-1).id;
    assert.ok(id.startsWith('pi-'));
    await f.waitIdle(id);
    assert.equal(StubPiClient.instances.length,1,'the Pi launcher was entered exactly once');
    const client=StubPiClient.instances[0];
    assert.equal(client.config.provider,'opencode');
    assert.equal(client.config.model,'muse-ember-1.1');
    assert.deepEqual(client.setModelCalls,[['opencode','muse-ember-1.1']]);
    assert.equal(client.config.cwd,f.workspace);
    assertScopedLaunch(client,f.policies.write.geminiWorkspace,true);
    assert.ok(client.prompts[0].startsWith('Remote workspace task:\n\n'));
    assert.ok(client.prompts[0].includes('inspect the fixture'));
    // The scoped policy is persisted as-is: permission stays ask. The launch
    // succeeded because the workspace policy scopes the tool surface, not
    // because anything was escalated to full access.
    assert.equal(f.meta.get(id).permission,'ask');
    assert.equal(f.meta.get(id).subagentPolicy.geminiWorkspace,f.policies.write.geminiWorkspace);

    // Followup through the persisted host policy (no policy on the command,
    // the ordinary-session shape) re-enters the same scoped launcher.
    await f.manager.handle({type:'turn.start',threadId:id,text:'continue reading',permission:'ask'});
    await f.waitIdle(id);
    // Followup carrying the policy explicitly (the CrossHarness shape) too.
    await f.manager.handle({type:'turn.start',threadId:id,text:'third round',permission:'auto',subagentPolicy:f.policies.write});
    await f.waitIdle(id);
    assert.equal(StubPiClient.instances.length,1,'followups reuse the pooled scoped Pi process');
    assert.equal(client.prompts.length,3);
    assert.ok(client.prompts[1].startsWith('Remote workspace task:\n\n')&&client.prompts[1].includes('continue reading'));
    assert.ok(client.prompts[2].startsWith('Remote workspace task:\n\n')&&client.prompts[2].includes('third round'));
  }finally{await f.cleanup();}
});

test('Gemini read dispatch launches Pi scoped with writes withheld',async()=>{
  const f=fixture();
  try{
    assert.equal(f.policies.read.readOnly,true);
    assert.deepEqual(f.policies.read.writablePaths,[]);
    assert.doesNotThrow(()=>assertSubagentCapability('pi',f.policies.read));
    await f.manager.handle({type:'thread.start',model,permission:'auto',projectPath:f.workspace,initialText:'read only please',subagentPolicy:f.policies.read});
    const id=f.threads.at(-1).id;
    await f.waitIdle(id);
    assert.equal(StubPiClient.instances.length,1);
    assertScopedLaunch(StubPiClient.instances[0],f.policies.read.geminiWorkspace,false);
    assert.equal(StubPiClient.instances[0].prompts.length,1);
    assert.equal(f.meta.get(id).permission,'ask','a scoped read policy still forces ask in the stored permission');
  }finally{await f.cleanup();}
});

test('ordinary Pi launches without the host policy still require full access',async()=>{
  const f=fixture();
  try{
    for(const permission of ['ask','auto',undefined]){
      await assert.rejects(
        f.manager.handle({type:'thread.start',model,permission,projectPath:f.workspace,initialText:'ordinary launch'}),
        /完全访问后使用/,
      );
    }
    // The source string alone is not the exception: without the workspace
    // binding the launcher has no scoped tool surface to fall back on.
    await assert.rejects(
      f.manager.handle({type:'thread.start',model,permission:'auto',projectPath:f.workspace,initialText:'forged source',subagentPolicy:{version:1,approval:'auto',source:'gemini-remote',readOnly:false,writablePaths:[f.canonical]}}),
      /完全访问/,
    );
    assert.equal(StubPiClient.instances.length,0,'no Pi process was started for a rejected launch');
    assert.equal(f.threads.length,0,'no thread was created for a rejected launch');
  }finally{await f.cleanup();}
});

test('a client command cannot forge the Gemini workspace exception',()=>{
  const parsed=clientCommandSchema.parse({
    type:'thread.start',model,permission:'auto',initialText:'x',
    subagentPolicy:{version:1,approval:'auto',source:'gemini-remote',readOnly:false,writablePaths:[],geminiWorkspace:'/tmp/elsewhere'},
    agentTransport:'acp',
  });
  assert.equal(parsed.subagentPolicy,undefined,'the wire schema strips subagentPolicy');
  assert.equal(parsed.agentTransport,undefined,'the wire schema strips agentTransport');
});

test('the Pi workspace extension enforces the env-bound read/write grant',async()=>{
  const f=fixture();
  const savedWrite=process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE;
  const savedRoot=process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE;
  const register=write=>{
    process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE=f.canonical;
    process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE=write?'1':'0';
    const tools=new Map();
    piWorkspaceExtension({registerTool:definition=>tools.set(definition.name,definition)});
    return tools;
  };
  try{
    const writable=register(true);
    assert.deepEqual([...writable.keys()].sort(),['workspace_edit','workspace_list','workspace_read','workspace_write']);
    const read=await writable.get('workspace_read').execute('c1',{path:'fixture.txt'});
    assert.ok(read.content[0].text.includes('fixture text'));
    await writable.get('workspace_write').execute('c2',{path:'made.txt',content:'made inside\n'});
    assert.equal(fs.readFileSync(path.join(f.workspace,'made.txt'),'utf8'),'made inside\n');
    await writable.get('workspace_edit').execute('c3',{path:'fixture.txt',oldText:'fixture text',newText:'edited text'});
    assert.equal(fs.readFileSync(path.join(f.workspace,'fixture.txt'),'utf8'),'edited text\n');
    await assert.rejects(writable.get('workspace_read').execute('c4',{path:'../outside.txt'}),/outside this workspace/);
    await assert.rejects(writable.get('workspace_write').execute('c5',{path:path.join(f.workspace,'absolute.txt'),content:'x'}),/Invalid workspace path/);
    assert.equal(fs.existsSync(path.join(f.root,'outside.txt')),false);

    const readOnly=register(false);
    assert.deepEqual([...readOnly.keys()].sort(),['workspace_list','workspace_read'],'write tools are not registered at all for a read grant');
  }finally{
    if(savedRoot===undefined)delete process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE;else process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE=savedRoot;
    if(savedWrite===undefined)delete process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE;else process.env.CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE=savedWrite;
    await f.cleanup();
  }
});

test('Pi keeps the accepted turn until settlement when state persistence fails during launch',async()=>{
  for(const failure of ['metadata','running']){
    const f=fixture();
    const prompt=StubPiClient.prototype.prompt;
    let client;
    try{
      StubPiClient.prototype.prompt=async function(text){client=this;this.prompts.push(text);return 'started';};
      const store=f.manager.store,write=store.writeAgentMeta,save=store.upsertThread;
      let injected=false;
      store.writeAgentMeta=(id,value)=>{
        if(failure==='metadata'&&!injected&&f.manager.active.has(id)){injected=true;throw Error('fixture meta failure');}
        return write(id,value);
      };
      store.upsertThread=async value=>{
        if(failure==='running'&&!injected&&value.status==='running'){injected=true;throw Error('fixture state failure');}
        return save(value);
      };
      await assert.rejects(f.manager.handle({type:'thread.start',model,permission:'full',projectPath:f.workspace,initialText:'fixture'}),{kind:'uncertain'});
      const id=f.threads.at(-1).id;
      assert(injected);
      assert(f.manager.owns(id));
      assert.equal(client.prompts.length,1);
      client.emitter.emit('event',{type:'agent_settled'});
      await f.waitIdle(id);
      assert.equal(f.events.filter(event=>event.type==='turn.completed').length,1);
    }finally{
      StubPiClient.prototype.prompt=prompt;
      client?.emitter.emit('event',{type:'agent_settled'});
      await f.cleanup();
    }
  }
});
