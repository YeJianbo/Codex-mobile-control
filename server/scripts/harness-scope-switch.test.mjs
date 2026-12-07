import test from 'node:test';
import assert from 'node:assert/strict';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.ts';

function host(log,scope){
  return {
    scope,connected:false,version:'fixture',revision:'fixture',
    get outdated(){return false;},
    async connect(){log.push('connect:'+scope);this.connected=true;},
    async request(method){log.push(method+':'+scope);
      if(method==='health')return [{agent:'codex',activeCount:0},{agent:'claude',activeCount:1},{agent:'antigravity',activeCount:0},{agent:'zcode',activeCount:0},{agent:'opencode',activeCount:0}];
      if(method==='models')return [{model:'codex::gpt'},{model:'claude::sonnet'},{model:'zcode::glm'}];
      if(method==='backends')return [{agent:'codex'},{agent:'claude'},{agent:'zcode'}];
      if(method==='pickerCatalog')return {models:[{model:'claude::sonnet'},{model:'codex::gpt'}],pending:['zcode','claude'],backends:[{agent:'codex'},{agent:'claude'}]};
      return null;},
    close(){log.push('close:'+scope);this.connected=false;},
    async restartIfIdle(){},
  };
}

function subject(){
  const log=[];
  const value=new RemoteAgentSessions(()=>{},(events,running,created,scope)=>host(log,scope));
  return {log,value};
}

test('a closed harness is refused even while the primary host is current',()=>{
  const {value}=subject();
  // The primary is not outdated here, which is the normal running state. The
  // old code only checked the switch inside the outdated branch, so a turn
  // routed through forThread() slipped through.
  value.setHarnessEnabledCheck(agent=>agent!=='claude');
  assert.throws(()=>value.connected('claude-abc'),/已在网关中关闭/);
  assert.doesNotThrow(()=>value.connected('codex-abc'));
});

test('every non-scoped harness is gated, not just zcode and opencode',()=>{
  const {value}=subject();
  value.setHarnessEnabledCheck(agent=>agent!=='antigravity'&&agent!=='deepseek');
  assert.throws(()=>value.assertHarnessEnabled('antigravity'),/Antigravity Cli 已在网关中关闭/);
  assert.throws(()=>value.assertHarnessEnabled('deepseek'),/已在网关中关闭/);
  assert.doesNotThrow(()=>value.assertHarnessEnabled('claude'));
  assert.doesNotThrow(()=>value.assertHarnessEnabled('codex'),'codex is the gateway runtime and is never switchable');
});

test('a closed non-scoped harness is dropped from health, models and picker',async()=>{
  const {value}=subject();
  value.setHarnessEnabledCheck(agent=>agent!=='claude');
  const health=await value.health(false,false);
  assert.equal(health.some(row=>row.agent==='claude'),false);
  assert.equal(health.some(row=>row.agent==='codex'),true);
  const models=await value.models(false);
  assert.equal(models.some(row=>row.model.startsWith('claude::')),false);
  assert.equal(models.some(row=>row.model.startsWith('codex::')),true);
  const picker=await value.pickerCatalog(false,false);
  assert.equal(picker.pending.includes('zcode'),true);
  assert.equal(picker.backends.some(row=>row.agent==='codex'),true);
});

test('re-enabling restores catalogue rows',async()=>{
  const {value}=subject();
  value.setHarnessEnabledCheck(agent=>agent!=='claude');
  assert.equal((await value.health(false,false)).some(row=>row.agent==='claude'),false);
  value.setHarnessEnabledCheck(()=>true);
  assert.equal((await value.health(false,false)).some(row=>row.agent==='claude'),true);
});

test('a closed scope is refused before any host connects',async()=>{
  const {log,value}=subject();
  value.setScopeEnabled('zcode',false);
  await assert.rejects(()=>value.handle({type:'turn.start',threadId:'zcode-abc',model:'zcode::x'}),/ZCode 已在网关中关闭/);
  assert.equal(log.filter(entry=>entry.startsWith('connect:zcode')).length,0);
});
