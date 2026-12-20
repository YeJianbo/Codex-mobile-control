import test from 'node:test';
import assert from 'node:assert/strict';
import {agentUpdates,modelAgent,threadAgent,publicAgentAllowed,configurePublicAgentAccess,agyFormatToolTitle,unpackCallMcpTool,mcpToolTitle,hasAgySubagentsRow,hasAgyActiveSwarmRow,agyNativeActivityFromText,agyNativeBusy,agyModeFromScreen,agyWantedModeReached} from '../src/services/agentProtocol.ts';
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

test('call_mcp_tool unpacks ToolName/ServerName/Arguments across key spellings and JSON-string forms',()=>{
  assert.deepEqual(unpackCallMcpTool({ServerName:'cross-harness',ToolName:'cross_harness_start',Arguments:{model:'ember',text:'hi'}}),{serverName:'cross-harness',toolName:'cross_harness_start',args:{model:'ember',text:'hi'}});
  assert.deepEqual(unpackCallMcpTool({server_name:'cross-harness',tool_name:'write',args:JSON.stringify({file_path:'a/b.ts'})}),{serverName:'cross-harness',toolName:'write',args:{file_path:'a/b.ts'}});
  assert.deepEqual(unpackCallMcpTool(JSON.stringify({serverName:'s',toolName:'run_command',Arguments:JSON.stringify({command:'npm test'})})),{serverName:'s',toolName:'run_command',args:{command:'npm test'}});
  assert.deepEqual(unpackCallMcpTool({Arguments:{a:1}}),{serverName:undefined,toolName:undefined,args:{a:1}});
  assert.deepEqual(unpackCallMcpTool('not json'),{serverName:undefined,toolName:undefined,args:{}});
  assert.deepEqual(unpackCallMcpTool(undefined),{serverName:undefined,toolName:undefined,args:{}});
});
test('call_mcp_tool titles map known cross-harness tools and keep unknown tools readable',()=>{
  const title=(toolName,args)=>agyFormatToolTitle('call_mcp_tool',{params:{ToolName:toolName,Arguments:args}});
  assert.equal(title('cross_harness_start',{model:'opencode::muse-ember-1.1',text:'job'}),'派发子代理 · ember');
  assert.equal(title('cross_harness_start',{model:'ecnu-max'}),'派发子代理 · ecnu-max');
  assert.equal(title('cross_harness_start',{role:'审查',text:'job'}),'派发子代理 · 审查');
  assert.equal(title('cross_harness_start',{text:'只读命题'}),'派发子代理 · 只读命题');
  assert.equal(title('cross_harness_wait',{taskId:'task-1'}),'等待子代理返回 · task-1');
  assert.equal(title('cross_harness_status',{}),'查看子代理进度');
  assert.equal(title('cross_harness_view',{}),'查看子代理面板');
  assert.equal(title('cross_harness_followup',{targetTaskId:'t-2',text:'继续'}),'向子代理追问 · t-2');
  assert.equal(title('cross_harness_stop',{}),'停止子代理');
  assert.equal(title('cross_harness_models',{}),'查询可用子代理模型');
  assert.equal(title('cross_harness_roles',{}),'查询子代理角色');
  assert.equal(title('cross_harness_approval',{}),'处理子代理审批');
  assert.equal(title('cross_harness_peer_send',{targetTaskId:'peer-1',text:'你好'}),'向其他代理发送消息 · peer-1');
  assert.equal(title('send_peer_message',{text:'你好'}),'向其他代理发送消息 · 你好');
  assert.equal(title('cross_harness_peer_history',{}),'读取代理消息记录');
  assert.equal(title('read_handoff',{handoffId:'h-1'}),'读取交接工件');
  assert.equal(title('cross_harness_peers',{}),'查找可通信代理');
  assert.equal(title('discover_agents',{}),'发现可用代理');
  assert.equal(title('some_unknown_tool',{file_path:'F:/repo/src/x.ts'}),'MCP · some_unknown_tool · x.ts');
  assert.equal(mcpToolTitle({toolName:'some_unknown_tool',args:{}}),'MCP · some_unknown_tool');
  assert.equal(agyFormatToolTitle('call_mcp_tool',{params:{Foo:1}}),'调用 MCP 工具');
  assert.equal(agyFormatToolTitle('view_file',{params:{TargetFile:'F:/repo/a.ts'}}),'查看文件 · a.ts');
});
test('AGY call_mcp_tool surfaces the inner tool title and edited files while keeping raw params in text',()=>{
  const params={ServerName:'codex-office',ToolName:'write',Arguments:{file_path:'F:/repo/out/result.md',content:'hello'}};
  const updates=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:7,state:'DONE',tool_name:'call_mcp_tool',tool_info:{parameters:params,output:'done'}}});
  assert.deepEqual(updates.map(e=>e.kind),['tool','output','complete']);
  assert.equal(updates[0].toolName,'call_mcp_tool');
  assert.equal(updates[0].name,'MCP · write · result.md');
  assert.deepEqual(updates[0].files,['F:/repo/out/result.md']);
  assert.equal(updates[0].text,JSON.stringify(params));
  const startParams={ToolName:'cross_harness_start',Arguments:JSON.stringify({model:'ember',text:'do the job'})};
  const start=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:8,state:'RUNNING',tool_name:'call_mcp_tool',tool_info:{parameters:startParams}}});
  assert.equal(start[0].name,'派发子代理 · ember');
  assert.equal(start[0].text,JSON.stringify(startParams));
  assert.deepEqual(start[0].files,[]);
  const bare=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:9,state:'DONE',tool_name:'call_mcp_tool',tool_info:{parameters:{Other:1}}}});
  assert.equal(bare[0].name,'调用 MCP 工具');
});
test('AGY native busy row detectors mirror upstream subagents and Swarm screen semantics',()=>{
  // has_agy_subagents_row: `· <positive count> subagent(s)`
  assert.equal(hasAgySubagentsRow('? for shortcuts auto · Gemini 4 Neon · xhigh · 2 subagent(s)'),true);
  assert.equal(hasAgySubagentsRow('status · 12 subagent(s) running'),true);
  assert.equal(hasAgySubagentsRow('status · 0 subagent(s)'),false);
  assert.equal(hasAgySubagentsRow('status · 2subagent(s)'),false);
  assert.equal(hasAgySubagentsRow('status · two subagents'),false);
  // has_agy_active_swarm_row: Swarm(...) + 2 spaces + non-Done status + posts suffix
  assert.equal(hasAgyActiveSwarmRow('● Swarm(Count README.md lines and words)  Waiting for posts... · 0 posts · alt+s board'),true);
  assert.equal(hasAgyActiveSwarmRow('● Swarm(Count README.md lines)  coordinator: @words You are respon… · 2 posts · alt+s board'),true);
  assert.equal(hasAgyActiveSwarmRow('● Swarm(Count)  Running · 1 post'),true);
  assert.equal(hasAgyActiveSwarmRow('● Swarm(Count)  Done · 6 posts · alt+s board · alt+x dismiss'),false);
  assert.equal(hasAgyActiveSwarmRow('● Swarm(Count) Waiting · 0 posts'),false);
  assert.equal(hasAgyActiveSwarmRow('● Swarm(Count)  Running · 2 poster'),false);
  assert.equal(hasAgyActiveSwarmRow('xSwarm(Count)  Running · 2 posts'),false);
  assert.equal(hasAgyActiveSwarmRow('? for shortcuts auto · Gemini 4 Neon · xhigh'),false);
  const workers='● Swarm(Count README.md lines)  coordinator: @words You are respon… · 2 posts · alt+s board\n? for shortcuts auto · Gemini 4 Neon · xhigh · 2 subagent(s)';
  assert.equal(agyNativeBusy(workers),true);
  assert.equal(agyNativeActivityFromText(workers),'swarm');
  assert.equal(agyNativeActivityFromText('footer · 3 subagent(s)'),'subagents');
  assert.equal(agyNativeActivityFromText('● Swarm(Count)  Done · 6 posts'),undefined);
  assert.equal(agyNativeActivityFromText(undefined),undefined);
});
test('AGY plan/auto footer mode detection mirrors upstream mode_step',()=>{
  assert.equal(agyModeFromScreen('noise\n? for shortcuts   plan · Gemini 4'),'plan');
  assert.equal(agyModeFromScreen('noise\n? for shortcuts   accept-edits · Gemini 4'),'accept-edits');
  assert.equal(agyModeFromScreen('noise\n? for shortcuts   auto · Gemini 4'),'auto');
  assert.equal(agyModeFromScreen('noise\n? for shortcuts   something · Gemini 4'),'default');
  assert.equal(agyModeFromScreen('no footer here'),undefined);
  assert.equal(agyWantedModeReached('? for shortcuts auto · G','auto'),true);
  assert.equal(agyWantedModeReached('? for shortcuts plan · G','auto'),false);
  assert.equal(agyWantedModeReached('no footer','auto'),undefined);
});
test('AGY native subagent and Swarm activity projects distinctly from thinking and converges on completion',()=>{
  const invoke=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:5,state:'RUNNING',tool_name:'invoke_subagent',tool_info:{parameters:{Prompt:'审查'}}}});
  assert.deepEqual(invoke[0],{kind:'reasoning',id:'5',text:'',status:'running',name:'等待后台子代理'});
  assert.equal(invoke[1].kind,'tool');
  const manage=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:6,state:'ACTIVE',tool_name:'manage_subagents',tool_info:{parameters:{}}}});
  assert.equal(manage[0].name,'等待后台子代理');
  const done=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'tool',step_index:5,state:'DONE',tool_name:'invoke_subagent',tool_info:{parameters:{Prompt:'审查'},output:'finished'}}});
  assert(!done.some(update=>update.name==='等待后台子代理'));
  assert.deepEqual(done.map(update=>update.kind),['tool','output','complete']);
  const swarm=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'agent_response',step_index:7,text_delta:'● Swarm(Count files)  Waiting for posts... · 0 posts'}});
  assert.equal(swarm[0].kind,'reasoning');
  assert.equal(swarm[0].name,'Swarm 执行中');
  assert.equal(swarm[0].status,'running');
  assert.equal(swarm[1].kind,'text');
  const swarmDone=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'agent_response',step_index:7,text_delta:'● Swarm(Count files)  Done · 3 posts'}});
  assert(!swarmDone.some(update=>update.name==='Swarm 执行中'));
  // Ordinary thinking still reports as thinking, never as background delegation.
  const thinking=agentUpdates('antigravity',{event:'step_update',step_update:{step_type:'thinking',step_index:8,state:'ACTIVE'}});
  assert.deepEqual(thinking,[{kind:'reasoning',id:'8',text:'',status:'running',name:'正在思考'}]);
});
test('native plans and upstream retries use shared visible process records',()=>{
  const plan=agentUpdates('opencode',{type:'plan',entries:[{content:'读取文件',status:'completed'},{content:'核对结果',status:'in_progress'}]});
  assert.equal(plan[0].kind,'plan');assert.match(plan[0].text,/✓ 读取文件\n进行中 核对结果/);
  const retry=agentUpdates('claude',{type:'system',subtype:'api_retry',attempt:2,error:{secret:'must not expose'}});
  assert.equal(retry[0].kind,'retry');assert.match(retry[0].text,/第 2 次/);assert(!retry[0].text.includes('secret'));
});
