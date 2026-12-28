import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.ts';

// Isolate from the developer machine's real ~/.codex-mobile-control/agent-host-*.json files.
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-agent-host-upgrade-'));
const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
process.env.CODEX_MOBILE_CONTROL_HOME=isolatedHome;
test.after(()=>{
  if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
  else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
  fs.rmSync(isolatedHome,{recursive:true,force:true});
});

function fixture(isDelegated,interactionThread){
  const clients=new Map(),calls=[],published=[],state={usage:null};
  const factory=(event,running,created,scope)=>{
    const client={outdated:!scope,connected:false,runningIds:new Set(),event,running,created,
      async connect(){this.connected=true;},
      async connectExisting(){this.connected=true;},
      async request(method,params){
        this.connected=true;calls.push({scope,method,params});
        const models=scope?[{model:'zcode::account/GLM-5.3'}]:[{model:'antigravity::gemini'},{model:'zcode::old/model'}];
        const backends=scope?[{agent:'zcode',available:true,activeCount:0}]:[{agent:'antigravity',available:true,activeCount:1},{agent:'zcode',available:false,activeCount:0}];
        if(method==='models')return models;
        if(method==='backends'||method==='health')return backends;
        if(method==='pickerCatalog')return {models,backends,pending:[]};
        if(method==='usage')return state.usage;
        if(method==='settings')return {canSteer:false};
      },
      async restartIfIdle(){},close(){this.connected=false;},
    };
    clients.set(scope,client);return client;
  };
  const remote=new RemoteAgentSessions(event=>published.push(event),factory,isDelegated,interactionThread,undefined,async agent=>({executable:agent,source:'path'}));
  return {remote,clients,calls,published,state};
}

test('a second upgrade drains the prior scoped owner without retrying a fresh turn',async()=>{
  const {remote,clients,calls}=fixture();
  try{
    await remote.ready();
    await remote.handle({type:'thread.start',model:'claude::sonnet'});
    const old=clients.get('claude');
    old.outdated=true;old.running(['claude-active']);
    await remote.handle({type:'turn.start',threadId:'claude-next',model:'claude::sonnet'});
    const fresh=calls.at(-1).scope;
    assert.match(fresh,/^claude-rev-[a-f0-9]{16}$/);
    assert.equal(calls.filter(c=>c.params[0]?.threadId==='claude-next').length,1);
    await remote.handle({type:'turn.interrupt',threadId:'claude-active'});
    assert.equal(calls.at(-1).scope,'claude');
    assert.equal(old.connected,true);
  }finally{await remote.close();}
});

test('an outdated primary or connect-discovered outdated host switches to the current revision for a fresh turn',async()=>{
  const {remote,clients,calls}=fixture();
  try{
    await remote.ready();
    const primary=clients.get('');
    primary.outdated=true;primary.connected=true;primary.running(['antigravity-active']);
    // Fresh turn on an idle thread must not fail with not_started on an outdated primary.
    await remote.handle({type:'turn.start',threadId:'antigravity-idle',model:'antigravity::gemini'});
    const agyScope=calls.at(-1).scope;
    assert.ok(agyScope==='antigravity'||/^antigravity-rev-[a-f0-9]{16}$/.test(agyScope),`unexpected scope ${agyScope}`);
    // Even if a scoped host is discovered outdated on connect(), switch once to its current revision.
    const agyClient=clients.get(agyScope);
    agyClient.outdated=true;agyClient.version='old';agyClient.connected=true;
    await remote.handle({type:'turn.start',threadId:'antigravity-idle-2',model:'antigravity::gemini'});
    const switched=calls.at(-1).scope;
    assert.notEqual(switched,agyScope);
    assert.match(switched,/^antigravity-rev-[a-f0-9]{16}$/);
    // Active owner keeps draining on the old primary.
    await remote.handle({type:'turn.interrupt',threadId:'antigravity-active'});
    assert.equal(calls.at(-1).scope,'');
    // Unscoped fresh turn directly hitting an outdated primary also switches to primary-rev-*.
    await remote.handle({type:'thread.start'});
    assert.match(calls.at(-1).scope,/^primary-rev-[a-f0-9]{16}$/);
  }finally{await remote.close();}
});

test('an old host Pi snapshot is projected into prompt totals until the host upgrades',async()=>{
  const {remote,state}=fixture();state.usage={quota:{windows:[]},tokens:{input:44240,cached:540288,output:7098,total:51338,last:591626,contextWindow:512000,context:43413}};
  try{
    await remote.ready();
    const usage=await remote.usage('pi-32388ead-3aac-48d3-bd6d-4f951ed2b6a2','pi');
    assert.equal(usage.tokens.input,584528);
    assert.equal(usage.tokens.total,591626);
    assert.equal(usage.tokens.last,43413);
    assert.equal(usage.tokens.cacheAccounting,'in-input');
  }finally{await remote.close();}
});

test('a current host snapshot is passed through without counting cache twice',async()=>{
  const {remote,state}=fixture();state.usage={quota:{windows:[]},tokens:{input:584528,cached:540288,output:7098,total:591626,last:43413,contextWindow:512000,context:43413,cacheAccounting:'in-input'}};
  try{
    await remote.ready();
    const usage=await remote.usage('pi-32388ead-3aac-48d3-bd6d-4f951ed2b6a2','pi');
    assert.equal(usage.tokens.input,584528);
    assert.equal(usage.tokens.total,591626);
  }finally{await remote.close();}
});

test('old primary keeps its AGY task while current ZCode handles models, sends and approvals',async()=>{
  const {remote,clients,calls}=fixture(),primary=clients.get(''),current=clients.get('zcode');
  try{
    await remote.ready();primary.running(['antigravity-running','pi-active']);
    await remote.handle({type:'turn.interrupt',threadId:'pi-active'});
    assert.equal(calls.at(-1).scope,'');
    await remote.handle({type:'huddle.wake',threadId:'pi-completed'});
    assert.equal(calls.at(-1).scope,'pi');
    const picker=await remote.pickerCatalog(true);
    assert.deepEqual(picker.models.map(row=>row.model),['antigravity::gemini','zcode::account/GLM-5.3']);
    assert.equal(picker.backends.find(row=>row.agent==='zcode').available,true);
    assert.equal((await remote.backends()).find(row=>row.agent==='zcode').available,true);
    assert.equal((await remote.health()).find(row=>row.agent==='antigravity').activeCount,1);
    current.running(['zcode-running']);
    assert.ok(remote.owns('antigravity-running'));assert.ok(remote.owns('zcode-running'));
    await remote.handle({type:'turn.start',model:'zcode::account/GLM-5.3'});
    assert.equal(calls.at(-1).scope,'zcode');
    await remote.handle({type:'turn.interrupt',threadId:'antigravity-running'});
    assert.equal(calls.at(-1).scope,'');
    current.event({type:'approval.requested',threadId:'zcode-running',approvalId:'approval-zcode'});
    await remote.resolveApproval('approval-zcode','accept');assert.equal(calls.at(-1).scope,'zcode');
    current.event({type:'approval.requested',threadId:'zcode-running',approvalId:'question-zcode',approvalType:'question'});
    await remote.answerQuestions('question-zcode',{q0:{answers:['继续']}});assert.equal(calls.at(-1).scope,'zcode');
    primary.event({type:'thread.started',threadId:'zcode-desktop',thread:{status:'running'}});
    assert.equal(remote.owns('zcode-desktop'),false);
  }finally{await remote.close();}
});

test('persisted approval ownership restores the delegated host after gateway reconnect',async()=>{
  const {remote,calls}=fixture(id=>id==='pi-child',id=>id==='persisted-approval'?'pi-child':undefined);
  try{
    await remote.resolveApproval('persisted-approval','accept');
    assert.equal(calls.at(-1).scope,'subagents');
    await remote.answerQuestions('persisted-approval',{q:{answers:['继续']}});
    assert.equal(calls.at(-1).scope,'subagents');
  }finally{await remote.close();}
});

test('OpenCode uses the installed build while existing tasks remain on the draining primary',async()=>{
  const {remote,clients,calls}=fixture();
  try{
    await remote.ready();const primary=clients.get('');
    primary.running(['opencode-running','zcode-running']);
    await remote.handle({type:'turn.interrupt',threadId:'opencode-running'});
    assert.equal(calls.at(-1).scope,'');
    await remote.handle({type:'turn.start',threadId:'opencode-idle',model:'opencode::opencode/free'});
    assert.equal(calls.at(-1).scope,'opencode');
    const current=clients.get('opencode');
    current.event({type:'turn.started',threadId:'opencode-idle'});
    current.event({type:'approval.requested',threadId:'opencode-idle',approvalId:'opencode-approval'});
    await remote.resolveApproval('opencode-approval','accept');assert.equal(calls.at(-1).scope,'opencode');
    primary.outdated=false;
    await remote.handle({type:'turn.interrupt',threadId:'opencode-idle'});assert.equal(calls.at(-1).scope,'opencode');
    await remote.handle({type:'turn.start',model:'opencode::opencode/free'});assert.equal(calls.at(-1).scope,'');
    assert(remote.owns('zcode-running'));
  }finally{await remote.close();}
});

test('upgraded primary receives new tasks while an existing scoped task finishes on its owner',async()=>{
  const {remote,clients,calls}=fixture(),primary=clients.get(''),current=clients.get('zcode');
  try{
    await remote.ready();current.running(['zcode-running']);current.connected=true;primary.outdated=false;
    await remote.models();assert.equal(current.connected,true);
    await remote.handle({type:'turn.interrupt',threadId:'zcode-running'});assert.equal(calls.at(-1).scope,'zcode');
    await remote.handle({type:'turn.start',model:'zcode::account/GLM-5.3'});assert.equal(calls.at(-1).scope,'');
    current.event({type:'turn.completed',threadId:'zcode-running',status:'completed'});
    await remote.models();assert.equal(current.connected,false);
  }finally{await remote.close();}
});

test('explicit delegation lazily uses a current host and preserves the primary task',async()=>{
  const {remote,clients,calls}=fixture();
  try{
    await remote.ready();const primary=clients.get('');primary.running(['antigravity-parent']);
    assert.equal(clients.has('subagents'),false,'ordinary use must not create a delegation host');
    await remote.handle({type:'thread.start',model:'pi::ecnu',subagentPolicy:{version:1,approval:'full',source:'delegation-default',readOnly:false,writablePaths:null}});
    assert.equal(calls.at(-1).scope,'subagents');assert.equal(calls.at(-1).method,'handle');
    const delegated=clients.get('subagents');delegated.created('request','pi-child');
    delegated.event({type:'turn.started',threadId:'pi-child'});
    delegated.event({type:'approval.requested',threadId:'pi-child',approvalId:'agent-child'});
    await remote.resolveApproval('agent-child','accept');assert.equal(calls.at(-1).scope,'subagents');
    delegated.event({type:'turn.completed',threadId:'pi-child',status:'completed'});
    await remote.settings('pi-child');assert.equal(calls.at(-1).scope,'subagents','finished child stays on its host');
    assert.equal(remote.owns('antigravity-parent'),true);
    await remote.handle({type:'turn.interrupt',threadId:'antigravity-parent'});assert.equal(calls.at(-1).scope,'');
  }finally{await remote.close();}
});

test('Windows hosts share the read pool without sharing channel ids or reusable credentials',{skip:process.platform!=='win32',timeout:15000},async()=>{
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {hostTransportEnv}=await import('../src/services/rustTransport.ts');
  const {rustRead}=await import('../src/services/rustRead.ts');
  await rustRead('usage',{files:[]});
  const code=`
    import {rustDiagnostics} from '${new URL('../dist/services/rustTransport.js',import.meta.url).href}';
    import {rustRead} from '${new URL('../dist/services/rustRead.js',import.meta.url).href}';
    const keep=setInterval(()=>{},1000);
    try{
      const root=process.argv[1];
      const rows=await rustRead('sidebar_family',{roots:[root],edges:[[root+'-child',root]],linked:[]});
      const d=rustDiagnostics();
      console.log(JSON.stringify({rows,shared:d.sharedReader,read:d.launches.read,secret:!!process.env.CMC_HOST_READER}));
    }finally{clearInterval(keep)}
  `;
  const run=async(root,vars)=>{
    const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','--eval',code,root],{env:{...process.env,...vars},timeout:7000,windowsHide:true});
    return JSON.parse(stdout);
  };
  const [first,second]=await Promise.all([hostTransportEnv(false),hostTransportEnv(false)]);
  const [a,b]=await Promise.all([run('a',first),run('b',second)]);
  assert.deepEqual(a,{rows:['a','a-child'],shared:true,read:0,secret:false});
  assert.deepEqual(b,{rows:['b','b-child'],shared:true,read:0,secret:false});
  assert.deepEqual(await run('c',first),{rows:['c','c-child'],shared:false,read:1,secret:false});
});

test('guest writer drains submitted frames on channel close without an extra process',{skip:process.platform!=='win32',timeout:15000},async()=>{
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {DatabaseSync}=await import('node:sqlite');
  const fs=await import('node:fs/promises'),path=await import('node:path'),os=await import('node:os');
  const {hostTransportEnv}=await import('../src/services/rustTransport.ts');
  const {rustSidebarWrite}=await import('../src/services/rustRead.ts');
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-guest-write-'));
  const file=path.join(home,'state.sqlite'),db=new DatabaseSync(file);
  try{
    db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, status TEXT, updated_at TEXT);
      CREATE TABLE audit(id TEXT);
      CREATE TRIGGER rec AFTER UPDATE ON threads BEGIN INSERT INTO audit VALUES(new.id); END;`);
    const ins=db.prepare("INSERT INTO threads VALUES(?,'running','2020')");
    for(let id=1;id<=20;id++)ins.run(String(id));
    await rustSidebarWrite({file,action:'reconcileInterrupted',id:'absent',checkedAt:'2026'});
    const env=await hostTransportEnv(true);
    assert(env.CMC_HOST_WRITER);
    const code=`
      import {RustChannel,rustDiagnostics} from '${new URL('../dist/services/rustTransport.js',import.meta.url).href}';
      import {once} from 'node:events';
      const lane=new RustChannel({kind:'write',lane:'sidebarWrite',args:['--sidebar']});
      for(let id=1;id<=20;id++)lane.send(JSON.stringify({id,input:{action:'reconcileInterrupted',file:process.argv[1],id:String(id),checkedAt:'2026'}}));
      const done=once(lane,'stop');lane.close();
      const [reason]=await done;
      const d=rustDiagnostics();
      console.log(JSON.stringify([reason,d.sharedWriter,d.launches.write,!!process.env.CMC_HOST_WRITER]));
    `;
    const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','--eval',code,file],{env:{...process.env,...env},windowsHide:true,timeout:8000});
    assert.deepEqual(JSON.parse(stdout),['closed',true,0,false]);
    assert.deepEqual(db.prepare('SELECT id FROM audit ORDER BY rowid').all().map(r=>Number(r.id)),Array.from({length:20},(_,i)=>i+1));
  }finally{
    db.close();await fs.rm(home,{recursive:true,force:true,maxRetries:4});
  }
});
