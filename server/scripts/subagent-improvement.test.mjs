import assert from 'node:assert/strict';
import test from 'node:test';
import {AgentSessions} from '../dist/services/agentSessions.js';
import {agentChildEnvironment} from '../dist/services/agentChildEnv.js';
import {zcodeConfigStamp} from '../dist/services/zcodeRefreshPolicy.js';
import {deepseekConfigStamp} from '../dist/services/deepseekDesktopConfig.js';
import {opencodeConfigStamp} from '../dist/services/opencodeConfig.js';
import {customAcpStamp} from '../dist/services/customAcp.js';

const noLaunch=async(command,args,options)=>{
  if(command==='taskkill.exe')return {exitCode:0,stdout:'',stderr:''};
  throw Error('unexpected launch '+command);
};
const makeSessions=()=>{
  const sessions=new AgentSessions(
    {threads:[],readAgentMeta:()=>({}),writeAgentMeta:()=>{},upsertThread:async()=>({})},
    {publish:()=>{}},
    noLaunch,noLaunch,noLaunch,
    async agent=>({command:'C:/fake/'+agent+'.exe',args:[],source:'test'}),
  );
  return sessions;
};

test('agentChildEnvironment strips cross-product credentials but keeps own namespace and explicit extras',()=>{
  const saved={...process.env};
  try{
    Object.assign(process.env,{ANTHROPIC_API_KEY:'a',ANTHROPIC_BASE_URL:'u',ANTHROPIC_MODEL:'m',OPENAI_API_KEY:'o',ZCODE_CREDENTIAL_SECRET:'z',ECNU_API_KEY:'e',HTTP_PROXY:'p',CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'t1'});
    const deepseek=agentChildEnvironment('deepseek',{DSH_PERMISSION_MODE:'workspace-write'});
    assert.ok(!('ANTHROPIC_API_KEY' in deepseek)&&!('OPENAI_API_KEY' in deepseek)&&!('ZCODE_CREDENTIAL_SECRET' in deepseek)&&!('ECNU_API_KEY' in deepseek));
    assert.ok(!('ANTHROPIC_BASE_URL' in deepseek)&&!('ANTHROPIC_MODEL' in deepseek));
    assert.equal(deepseek.HTTP_PROXY,'p');assert.equal(deepseek.DSH_PERMISSION_MODE,'workspace-write');
    assert.equal(deepseek.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID,'t1');
    const claude=agentChildEnvironment('claude');
    assert.equal(claude.ANTHROPIC_API_KEY,'a');assert.equal(claude.ANTHROPIC_BASE_URL,'u');assert.equal(claude.ANTHROPIC_MODEL,'m');
    assert.ok(!('OPENAI_API_KEY' in claude));
    const zcode=agentChildEnvironment('zcode');
    assert.equal(zcode.ZCODE_CREDENTIAL_SECRET,'z');assert.ok(!('ANTHROPIC_API_KEY' in zcode));
    const pi=agentChildEnvironment('pi',{ECNU_API_KEY:'explicit'});
    assert.equal(pi.ECNU_API_KEY,'explicit');assert.ok(!('ANTHROPIC_API_KEY' in pi));
    const custom=agentChildEnvironment('acp');
    assert.equal(custom.OPENAI_API_KEY,'o');assert.equal(custom.ANTHROPIC_API_KEY,'a');
    const agy=agentChildEnvironment('antigravity');
    assert.ok(!('ANTHROPIC_API_KEY' in agy)&&!('OPENAI_API_KEY' in agy));
  }finally{for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];Object.assign(process.env,saved);}
});

test('AgentSessions.close terminates only its own active child processes',async()=>{
  const sessions=makeSessions();
  const killed=[];
  sessions.terminate=async(command,args)=>{
    killed.push([command,args.join(' ')]);
    return {exitCode:0,stdout:'',stderr:''};
  };
  sessions.active.set('claude-owned',{process:{pid:4242},stopped:false,turnId:'t1'});
  sessions.active.set('claude-other',{process:{pid:5151},stopped:false,turnId:'t2'});
  await sessions.close();
  assert.equal(killed.length,2);
  assert.ok(killed.some(([,line])=>line.includes('/PID 4242')));
  assert.ok(killed.some(([,line])=>line.includes('/PID 5151')));
  assert.ok(killed.every(([command])=>command==='taskkill.exe'));
});

test('modelsForAgent re-reads one agent against a new stamp while a full round is in flight',async()=>{
  const sessions=makeSessions();
  sessions.catalog={at:Date.now(),models:[{model:'zcode::old',displayName:'old',supportedReasoningEfforts:[]}],deepseekStamp:deepseekConfigStamp(),opencodeStamp:opencodeConfigStamp(),customStamp:customAcpStamp(),zcodeStamp:zcodeConfigStamp()};
  // The stored source was read against an older config than agentStamp reports.
  sessions.pickerStamps.set('zcode','stale-stamp');
  sessions.pickerSources.set('zcode',[{model:'zcode::old',displayName:'old',supportedReasoningEfforts:[]}]);
  // A full discovery round is already running for unrelated harnesses.
  sessions.catalogRead=Promise.resolve([]);
  let targeted=0;
  sessions.readAgentModels=async agent=>{
    assert.equal(agent,'zcode');targeted++;
    return {models:[{model:'zcode::fresh',displayName:'fresh',supportedReasoningEfforts:[{reasoningEffort:'low'}]}],stamp:sessions.agentStamp('zcode'),succeeded:true};
  };
  const models=await sessions.modelsForAgent('zcode');
  assert.equal(targeted,1);
  assert.deepEqual(models.map(model=>model.model),['zcode::fresh']);
  assert.equal(sessions.pickerStamps.get('zcode'),sessions.agentStamp('zcode'));
  assert.ok(!sessions.pickerReads.has('zcode'),'targeted read must release its pickerReads entry');
});

test('modelsForAgent keeps failing retryable when the targeted read cannot settle the stamp',async()=>{
  const sessions=makeSessions();
  sessions.catalog={at:Date.now(),models:[],deepseekStamp:deepseekConfigStamp(),opencodeStamp:opencodeConfigStamp(),customStamp:customAcpStamp(),zcodeStamp:zcodeConfigStamp()};
  sessions.pickerStamps.set('zcode','stale-stamp');
  sessions.catalogRead=Promise.resolve([]);
  sessions.readAgentModels=async()=>({models:[],stamp:'never-matches',succeeded:true});
  await assert.rejects(sessions.modelsForAgent('zcode'),error=>error.retryable===true);
});
