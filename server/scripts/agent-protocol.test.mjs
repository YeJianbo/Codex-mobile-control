import test from 'node:test';
import assert from 'node:assert/strict';
import {agentUpdates,modelAgent,threadAgent,publicAgentAllowed,configurePublicAgentAccess} from '../src/services/agentProtocol.ts';
test('agent routing never changes an existing Codex thread',()=>{
  assert.equal(modelAgent('antigravity::claude-sonnet-4-6'),'antigravity');
  assert.equal(threadAgent('01a07e7c-abc'),'codex');
  assert.equal(threadAgent('claude-123'),'claude');
});
test('AGY streams public text, thinking, and tool lifecycle without cross-contamination',()=>{
  const delta=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'thinking',step_index:2,thinking_delta:'plan step'}});
  assert.deepEqual(delta,[{kind:'reasoning',id:'2',text:'plan step'}]);
  const snap=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'thinking',step_index:2,thinking:'plan step full'}});
  assert.deepEqual(snap,[{kind:'reasoning',id:'2',text:'plan step full',snapshot:true}]);
  const statusOnly=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'thinking',step_index:2,state:'ACTIVE'}});
  assert.deepEqual(statusOnly,[{kind:'reasoning',id:'2',text:'',status:'running',name:'正在思考'}]);
  const mixed=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'agent_response',step_index:3,thinking_delta:'thought ',text_delta:'hello'}});
  assert.deepEqual(mixed,[{kind:'reasoning',id:'3',text:'thought '},{kind:'text',id:'3',text:'hello'}]);
  const tool=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:4,state:'DONE',tool_name:'read',tool_info:{output:'value'}}});
  assert.deepEqual(tool.map(e=>e.kind),['tool','output','complete']);
});
test('Claude and Grok messages preserve tool ids and failures without exposing thinking',()=>{
  for(const agent of ['claude','grok']){
    const events=agentUpdates(agent,{type:'assistant',message:{id:'m',content:[{type:'thinking',thinking:'hidden'},{type:'text',text:'visible'},{type:'tool_use',id:'t',name:'Read',input:{path:'a'}}]}});
    // Thinking is its own collapsed stream, not answer text: both clients keep
    // it in a separate 思考 row. It must never be folded into message.delta.
    assert.deepEqual(events.map(event=>event.kind),['reasoning','text','tool']);
    assert.equal(events[0].text,'hidden');assert.equal(events[2].id,'t');
    assert.equal(agentUpdates(agent,{type:'result',is_error:true,result:'denied'})[0].error,true);
  }
});

test('AGY structured output, failed tools and malformed final records remain readable',()=>{
  const updates=agentUpdates('antigravity',{step_update:{step_type:'tool',step_index:1,state:'FAILED',tool_name:'view_file',tool_info:{output:{message:'denied'}}}});
  assert.equal(updates[1].text,'{"message":"denied"}');assert.equal(updates[2].error,true);
  assert.equal(agentUpdates('antigravity',{event:'result'})[1].error,true);
  assert.equal(agentUpdates('antigravity',{event:'result',result:{status:'FAILED',error:{message:'provider'}}})[1].text,'{"message":"provider"}');
});

test('authenticated public execution defaults to every harness, with independent reversible controls',()=>{
  const agents=['codex','antigravity','claude','grok','deepseek','hermes','opencode'];
  try{
    for(const agent of agents)assert(publicAgentAllowed(agent));
    configurePublicAgentAccess({claude:false,opencode:false});
    for(const agent of agents)assert.equal(publicAgentAllowed(agent),!['claude','opencode'].includes(agent));
    configurePublicAgentAccess({claude:true});assert(publicAgentAllowed('claude'));assert(publicAgentAllowed('opencode'));
  }finally{configurePublicAgentAccess();}
});

test('native plans and upstream retries use shared visible process records',()=>{
  const plan=agentUpdates('opencode',{type:'plan',entries:[{content:'读取文件',status:'completed'},{content:'核对结果',status:'in_progress'}]});
  assert.equal(plan[0].kind,'plan');assert.match(plan[0].text,/✓ 读取文件\n进行中 核对结果/);
  const retry=agentUpdates('claude',{type:'system',subtype:'api_retry',attempt:2,error:{secret:'must not expose'}});
  assert.equal(retry[0].kind,'retry');assert.match(retry[0].text,/第 2 次/);assert(!retry[0].text.includes('secret'));
});
