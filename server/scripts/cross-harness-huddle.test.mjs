import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createCrossHarnessMcpServer} from './cross-harness-mcp.mjs';

// Huddle client fixture against the documented agent-bus entry
// POST /api/cross-harness/huddle/:action (declare-role / discover-agents /
// read-handoff). The fake gateway below implements exactly that contract;
// the tools under test must forward the injected child binding and proof
// header, never accept a sender or group from tool input, stay inside the
// peer-only surface, and fail closed without a binding. Sending stays on
// cross_harness_peer_send: discover_agents only returns identifiers.

const calls=[];
const agent={agentId:'agent-b',sessionId:'child-b',role:'审查',groupId:'huddle-1'};
const api=async(method,pathname,body,_timeoutMs,_signal,headers)=>{
  calls.push({method,pathname,body,headers});
  const url=new URL(pathname,'http://gateway.test');
  if(url.pathname==='/api/cross-harness/tasks/progress')return {lines:['任务进度']};
  if(url.pathname==='/api/cross-harness/peer/history')return {messages:[{messageId:'msg-1',text:'待确认'}],inboxSummary:{unread:1}};
  if(url.pathname==='/api/cross-harness/huddle/declare-role')return {agent:{...agent,role:body.role}};
  if(url.pathname==='/api/cross-harness/huddle/discover-agents')return {agents:[{...agent,agentId:'agent-a',sessionId:'child-a',waitingReason:'waiting_lease',queuePosition:2,dependsOn:['agent-b']}]};
  if(url.pathname==='/api/cross-harness/huddle/read-handoff')return {handoff:{handoffId:body.handoffId,fromAgentId:'agent-a',text:'实现已完成，请复核',generation:2}};
  if(url.pathname==='/api/cross-harness/peer/send')return {message:{messageId:'message-huddle-1',state:'queued'},duplicate:false,inboxSummary:{unread:0}};
  throw Error(`Unexpected request ${method} ${pathname}`);
};
const read=result=>JSON.parse(result.content[0].text);
const connect=async(env,peerOnly)=>{
  const server=createCrossHarnessMcpServer({api,env,peerOnly});
  const client=new Client({name:'huddle-test',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st),client.connect(ct)]);
  const call=(name,args={},threadId)=>client.callTool({name,arguments:args,...(threadId?{_meta:{threadId}}:{})});
  return {server,client,call,close:()=>Promise.all([client.close(),server.close()])};
};

const proof='huddle-proof-fixture';
const headers={'x-peer-session-proof':proof};
const progress={method:'POST',pathname:'/api/cross-harness/tasks/progress',body:{parentId:'child-a',mail:true},headers};
const assertHuddle=(action,body)=>{
  assert.deepEqual(calls.splice(0),[
    {method:'POST',pathname:'/api/cross-harness/huddle/'+action,body,headers},
    progress,
  ],action+' uses the injected binding and a separate authenticated progress request');
};
let fixture=await connect({CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'child-a',CODEX_MOBILE_CONTROL_PEER_PROOF:proof},true);
try{
  const tools=await fixture.client.listTools();
  assert.deepEqual(tools.tools.map(row=>row.name).sort(),
    ['cross_harness_peer_history','cross_harness_peer_send','cross_harness_peers','declare_role','discover_agents','hive_blind_answer','hive_broadcast','hive_group_events','hive_room_tasks','huddle_me','propose_huddle_room','publish_event','read_handoff','send_peer_message'],
    'peer-only entry gains the Huddle tools plus stage-3 bus and Hive tools and still no parent task tools');
  const declareTool=tools.tools.find(row=>row.name==='declare_role');
  assert.deepEqual(Object.keys(declareTool.inputSchema.properties),['role'],'declare_role accepts only a role label');
  assert.equal(declareTool.inputSchema.properties.childId,undefined,'no tool accepts a sender identity');
  const discoverTool=tools.tools.find(row=>row.name==='discover_agents');
  assert.deepEqual(Object.keys(discoverTool.inputSchema.properties).sort(),['harness','limit','status','workspacePrefix'],'discover_agents 无参数走协作组、带过滤走全机注册表');
  const readTool=tools.tools.find(row=>row.name==='read_handoff');
  assert.deepEqual(Object.keys(readTool.inputSchema.properties),['handoffId','expectedGeneration','detail'],'read_handoff accepts the handoff id plus optional expected generation and detail budget switch');

  const result=await fixture.call('declare_role',{role:'  实现  '});
  assert.deepEqual(result.content.slice(1),[{type:'text',text:'任务进度'}]);
  const declared=read(result);
  assert.equal(declared.agent.role,'实现');
  assert.equal(declared.agent.agentId,'agent-b');
  assertHuddle('declare-role',{childId:'child-a',role:'实现'});
  assert.equal(JSON.stringify(declared).includes(proof),false,'the proof never appears in tool output');

  const discovered=read(await fixture.call('discover_agents',{}));
  assert.deepEqual(discovered.agents.map(row=>row.agentId),['agent-a']);
  assert.equal(discovered.agents[0].waitingReason,'waiting_lease','unified group topology fields (waitingReason/queuePosition/dependsOn) pass through discovery untouched');
  assert.equal(discovered.agents[0].queuePosition,2);
  assert.deepEqual(discovered.agents[0].dependsOn,['agent-b']);
  assertHuddle('discover-agents',{childId:'child-a'});

  const handoff=read(await fixture.call('read_handoff',{handoffId:'handoff-42'}));
  assert.equal(handoff.handoff.text,'实现已完成，请复核');
  assert.equal(handoff.handoff.generation,2);
  assertHuddle('read-handoff',{childId:'child-a',handoffId:'handoff-42'});

  // A forged sender in tool input and disagreeing SDK metadata both lose to
  // the injected binding: the gateway always receives child-a.
  read(await fixture.call('declare_role',{role:'审查',childId:'child-forged'}));
  assertHuddle('declare-role',{childId:'child-a',role:'审查'});
  assert.equal((await fixture.call('discover_agents',{},'child-forged')).isError,true,
    'SDK metadata that disagrees with the injected child fails closed');
  assert.equal((await fixture.call('declare_role',{role:'x'.repeat(81)})).isError,true,'role declarations stay bounded');
  assert.equal((await fixture.call('read_handoff',{handoffId:''})).isError,true,'handoff ids stay bounded');
  assert.equal((await fixture.call('hive_room_tasks',{action:'claim',groupId:'huddle-1'})).isError,true,'claim requires taskId before hitting gateway');
  assert.equal((await fixture.call('hive_room_tasks',{action:'complete',groupId:'huddle-1'})).isError,true,'complete requires taskId before hitting gateway');

  // A discovered agent is addressed only through the existing peer send:
  // same injected sender, same proof header, same idempotency fields.
  read(await fixture.call('cross_harness_peer_send',{targetTaskId:'agent-a',text:'请复核交接',clientRequestId:'huddle-send-1'}));
  assert.deepEqual(calls.splice(0),[{method:'POST',pathname:'/api/cross-harness/peer/send',headers,
    body:{childId:'child-a',targetTaskId:'agent-a',text:'请复核交接',replyTo:undefined,clientRequestId:'huddle-send-1'}}],
    'peer-only send skips the progress probe for an empty inbox');
  const preview=read(await fixture.call('cross_harness_peer_history',{messageId:'msg-1'}));
  assert.equal(preview.inboxSummary.unread,1);
  assert.deepEqual(calls.splice(0),[{method:'GET',pathname:'/api/cross-harness/peer/history?childId=child-a&limit=20&messageId=msg-1',body:undefined,headers}],
    'preview never marks read or requests a mail claim, even with unread mail');
}finally{await fixture.close();}

fixture=await connect({},true);
try{
  const before=calls.length;
  for(const [name,args] of [['declare_role',{role:'实现'}],['discover_agents',{}],['read_handoff',{handoffId:'handoff-1'}],['cross_harness_peer_send',{targetTaskId:'agent-a',text:'x'}]]){
    const result=await fixture.call(name,args);
    assert.equal(result.isError,true,`${name} without the gateway child binding must fail closed`);
    assert.match(result.content[0].text,/没有网关注入的子会话绑定/);
  }
  assert.equal(calls.length,before,'an unbound caller never reaches the gateway');
  assert.equal((await fixture.call('declare_role',{role:'实现'},'child-a')).isError,true,
    'SDK metadata alone is not a trusted sender binding');
}finally{await fixture.close();}

// The full (non-peer-only) server exposes the same three tools beside the
// peer tools; parent task tools keep their existing parent binding.
fixture=await connect({CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'child-a',CODEX_MOBILE_CONTROL_PEER_PROOF:proof},false);
try{
  const tools=await fixture.client.listTools();
  for(const name of ['declare_role','discover_agents','read_handoff','cross_harness_peer_send','cross_harness_peers'])assert.ok(tools.tools.some(row=>row.name===name),`full server exposes ${name}`);
  const discovered=read(await fixture.call('discover_agents',{}));
  assert.equal(discovered.agents[0].groupId,'huddle-1');
  assertHuddle('discover-agents',{childId:'child-a'});
}finally{await fixture.close();}

console.log('cross-harness Huddle MCP forwarding, binding and peer-only surface: ok');
