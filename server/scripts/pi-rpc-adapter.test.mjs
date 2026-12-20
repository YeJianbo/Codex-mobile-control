// Pi user sessions now run on Pi's native RPC protocol via its own RpcClient
// instead of the pi-acp adapter. These tests pin the two things that decision
// rests on: the event mapping onto the gateway's unified records, and the fact
// that only agent_settled ends a turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {piRpc} from '../src/services/piRpcAdapter.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {SessionManager} from '../src/services/sessionManager.ts';
import piTimingExtension from '../src/services/piTimingExtension.ts';
import piShellTimeoutExtension from '../src/services/piShellTimeoutExtension.ts';
import piPeerExtension,{peerIdentity} from '../src/services/piPeerExtension.ts';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.ts';

test('ECNU Responses omits empty assistant placeholders and retains encrypted reasoning and tool identities',()=>{
  const hooks=new Map();piTimingExtension({on:(name,fn)=>hooks.set(name,fn)});
  const normalize=hooks.get('before_provider_request');
  const empty={type:'message',role:'assistant',content:[{type:'output_text',text:''}]};
  const reasoning={type:'reasoning',id:'rs-original',encrypted_content:'original-encrypted-reasoning',summary:[]};
  const call={type:'function_call',call_id:'call-original',name:'powershell',arguments:'{}'};
  const receipt={type:'function_call_output',call_id:'call-original',output:'ok'};
  const answer={type:'message',role:'assistant',content:[{type:'output_text',text:'Keep this'}]};
  const payload={input:[empty,reasoning,call,receipt,answer],reasoning:{effort:'high'}};
  const result=normalize({payload},{model:{provider:'ecnu',api:'openai-responses'}});
  assert.deepEqual(result.input,[reasoning,call,receipt,answer]);
  assert.equal(result.input[0],reasoning);
  assert.equal(result.reasoning,payload.reasoning);
  assert.equal(payload.input[0],empty);
  assert.equal(normalize({payload},{model:{provider:'openai',api:'openai-responses'}}),undefined);
  assert.equal(normalize({payload},{model:{provider:'ecnu',api:'anthropic-messages'}}),undefined);
  assert.equal(normalize({payload:{input:[answer]}},{model:{provider:'ecnu',api:'openai-responses'}}),undefined);
});

test('Pi timing extension preserves first output and first text per native request',()=>{
  const hooks=new Map();piTimingExtension({on:(name,fn)=>hooks.set(name,fn)});
  const timestamp=Date.now()-1000,message={role:'assistant',timestamp,content:[]};
  hooks.get('message_start')({message});
  hooks.get('message_update')({message,assistantMessageEvent:{type:'thinking_delta',delta:'think'}});
  const beforeText=Date.now();
  hooks.get('message_update')({message,assistantMessageEvent:{type:'text_delta',delta:'answer'}});
  const result=hooks.get('message_end')({message:{...message,durationMs:2000}}).message;
  assert(result.firstOutputMs>=1000);assert(result.firstTextMs>=result.firstOutputMs);assert(result.firstTextMs>=beforeText-timestamp);
  assert.equal(result.durationMs,2000);
  const second={...message,timestamp:timestamp+1};hooks.get('message_start')({message:second});
  const empty=hooks.get('message_end')({message:second}).message;
  assert.equal(empty.firstOutputMs,undefined);assert.equal(empty.firstTextMs,undefined);
});

function harness(options={}){
  const records=[];
  const emitted=[];
  const prompts=[];
  const client={
    setThinkingLevel:async()=>{},
    compact:async()=>({tokensBefore:1}),
    clearQueue:async()=>({steering:[],followUp:[]}),
    abort:async()=>{},
    setModel:async()=>({}),
    prompt:async(...args)=>{prompts.push(args);return prompts.length===1?'started':'queued';},
    getState:async()=>({isStreaming:false}),
    ...(options.stats?{getSessionStats:async()=>options.stats}:{}),
    ...options.client,
  };
  let listener=null;
  let acquired;
  const acquire=async(options)=>{
    acquired=options;
    listener=options.onEvent;
    return {client,idleFor:0,exited:false,close:async()=>{}};
  };
  const run=piRpc({
    cwd:'F:/fixture',model:'ecnu/ecnu-plus',content:[{type:'text',text:'hi'}],
    approve:options.approve??(async()=>true),ask:options.ask??(async()=>null),acquire,
    ...(options.peer?{peer:options.peer}:{}),
    ...(options.controlCommand?{controlCommand:options.controlCommand}:{}),
    ...(options.effort?{effort:options.effort}:{}),
  });
  run.stdout.on('data',(chunk)=>{
    for(const line of chunk.toString('utf8').split('\n'))if(line.trim())records.push(JSON.parse(line));
  });
  const emit=(event)=>listener?.(event);
  return {run,records,emit,prompts,client,acquired:()=>acquired};
}

test('model and thinking-setting failures stop before sending instead of silently using old settings',async()=>{
  for(const method of ['setModel','setThinkingLevel']){
    const f=harness({effort:'high',client:{[method]:async()=>{throw Error('selection rejected');}}});
    const result=await f.run;
    assert.equal(result.exitCode,1);assert.equal(f.prompts.length,0);
    assert.equal((await f.run.promptDispatch).phase,'not_started');
    assert.match(f.records.find(record=>record.type==='result').result,/selection rejected/);
  }
});

test('extension status/widget/editor state channels map to structured records',async()=>{
  const f=harness();
  await f.run.promptDispatch;
  f.emit({type:'extension_ui_request',id:'s1',method:'setStatus',statusKey:'进度',statusText:'正在检查'});
  // Missing statusText is the native "clear this key" signal.
  f.emit({type:'extension_ui_request',id:'s2',method:'setStatus',statusKey:'进度'});
  f.emit({type:'extension_ui_request',id:'w1',method:'setWidget',widgetKey:'git',widgetLines:['main','+3 −1']});
  // Empty lines clear the widget; placement rides along when present.
  f.emit({type:'extension_ui_request',id:'w2',method:'setWidget',widgetKey:'git',widgetLines:[],widgetPlacement:'belowEditor'});
  f.emit({type:'extension_ui_request',id:'e1',method:'set_editor_text',text:'预填内容'});
  f.emit({type:'agent_settled'});
  await f.run;
  const statuses=f.records.filter(record=>record.type==='ext.status');
  assert.deepEqual(statuses[0],{type:'ext.status',key:'进度',text:'正在检查'});
  assert.deepEqual(statuses[1],{type:'ext.status',key:'进度'});
  const widgets=f.records.filter(record=>record.type==='ext.widget');
  assert.deepEqual(widgets[0],{type:'ext.widget',key:'git',lines:['main','+3 −1']});
  assert.deepEqual(widgets[1],{type:'ext.widget',key:'git',lines:[],placement:'belowComposer'});
  assert.deepEqual(f.records.find(record=>record.type==='ext.editor'),{type:'ext.editor',text:'预填内容'});
  // None of the state channels waits for an answer, so no cancelled responses
  // may be written for them.
  assert.equal(f.prompts.length,1);
});
test('a silently clamped thinking level is rejected before prompt submission',async()=>{
 const f=harness({effort:'xhigh',client:{getState:async()=>({thinkingLevel:'high'})}});
 const result=await f.run;
 assert.equal(result.exitCode,1);assert.equal(f.prompts.length,0);
 assert.equal((await f.run.promptDispatch).phase,'not_started');
 assert.match(f.records.find(record=>record.type==='result').result,/high.*xhigh.*不一致/);
 const accepted=harness({effort:'high',client:{getState:async()=>({thinkingLevel:'high'})}});
 assert.equal((await accepted.run.promptDispatch).phase,'written');
 assert.equal(accepted.prompts.length,1);accepted.emit({type:'agent_settled'});await accepted.run;
});

test('manual compaction waits for native completion after the RPC deadline and closes its streams',async()=>{
  const f=harness({controlCommand:'compact',client:{compact:async()=>{f.emit({type:'compaction_start',reason:'manual'});throw Error('Timeout waiting for response to compact. Stderr: ');}}});
  await f.run.promptDispatch;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.records.filter(r=>r.type==='result').length,0);
  assert.equal(f.run.stdout.readableEnded,false);
  f.emit({type:'compaction_end',reason:'manual',result:{summary:'已保存摘要'},aborted:false});
  const result=await f.run;
  assert.equal(result.exitCode,0);assert.equal(f.records.filter(r=>r.type==='result').length,1);
  assert.equal(f.records.find(r=>r.type==='result').is_error,false);
  assert.equal(f.run.stdout.writableEnded,true);
});

test('manual compaction errors close the stream instead of leaving the gateway running',async()=>{
  const f=harness({controlCommand:'compact',client:{compact:async()=>{throw Error('Nothing to compact');}}});
  const result=await f.run;
  assert.equal(result.exitCode,1);assert.equal(f.run.stdout.writableEnded,true);
  assert.equal(f.records.filter(r=>r.type==='result').length,1);
  assert.match(f.records.find(r=>r.type==='result').result,/Nothing to compact/);
});

test('stopping a manual compaction releases its completion wait without duplicate results',async()=>{
  const f=harness({controlCommand:'compact',client:{compact:async()=>new Promise(()=>{})}});
  await f.run.promptDispatch;await f.run.interrupt();await f.run;
  f.emit({type:'compaction_end',reason:'manual',aborted:true});
  assert.equal(f.records.filter(r=>r.type==='result').length,1);
  assert.equal(f.run.stdout.writableEnded,true);
});

test('Pi guidance uses native streamingBehavior on the same live client and preserves images',async()=>{
  const {run,records,emit,prompts}=harness();
  await run.promptDispatch;
  const images=[{type:'image',mimeType:'image/png',data:'aW1hZ2U='}];
  await run.steer('改为检查错误处理',images);
  assert.equal(prompts.length,2);
  assert.deepEqual(prompts[1],['改为检查错误处理',images,'steer']);
  assert.equal(records.filter(r=>r.type==='result').length,0,'guidance must keep the original turn alive');
  emit({type:'agent_settled'});await run;
  await assert.rejects(run.steer('too late'),/不可引导/);
  assert.equal(prompts.length,2,'settled guidance must not become another prompt');
});

test('failed Pi guidance leaves the current run alive and stop disables further guidance',async()=>{
  let calls=0;
  const {run,records,emit}=harness({client:{prompt:async()=>{if(++calls>1)throw Error('native rejected guidance');return 'started';}}});
  await run.promptDispatch;
  await assert.rejects(run.steer('检查'),/native rejected/);
  assert.equal(records.filter(r=>r.type==='result').length,0);
  await assert.rejects(run.steer('   '),/不能为空/);
  await run.interrupt();
  await assert.rejects(run.steer('stopped'),/不可引导/);
  emit({type:'agent_settled'});await run;
});

test('Pi settling while guidance preflight runs does not close the accepted continuation stream',async()=>{
  let calls=0,release;
  const input=new Promise(resolve=>release=resolve);
  const f=harness({client:{prompt:async()=>++calls===1?'started':input}});
  await f.run.promptDispatch;
  const guide=f.run.steer('继续同一会话');
  await new Promise(resolve=>setImmediate(resolve));
  f.emit({type:'agent_settled'});
  assert.equal(f.records.filter(r=>r.type==='result').length,0);
  f.emit({type:'agent_start'});release('started');await guide;
  f.emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'引导后的内容'}});
  assert(f.records.some(r=>r.message?.content?.[0]?.text==='引导后的内容'));
  assert.equal(f.records.filter(r=>r.type==='result').length,0);
  f.emit({type:'agent_settled'});await f.run;
  assert.equal(f.records.filter(r=>r.type==='result').length,1);
});

test('Pi guidance rejected at the settling boundary still finishes the original run',async()=>{
  let calls=0,reject;
  const pending=new Promise((_,fail)=>reject=fail);
  const f=harness({client:{prompt:async()=>++calls===1?'started':pending}});
  await f.run.promptDispatch;
  const guide=f.run.steer('boundary');
  await new Promise(resolve=>setImmediate(resolve));f.emit({type:'agent_settled'});
  reject(Error('invalid guidance'));await assert.rejects(guide,/invalid guidance/);await f.run;
  assert.equal(f.records.filter(r=>r.type==='result').length,1);
});

test('a state probe failure never changes the native guidance delivery receipt',async()=>{
  for(const rejected of [false,true]){
    let calls=0,release,reject;
    const pending=new Promise((resolve,fail)=>{release=resolve;reject=fail;});
    const f=harness({client:{prompt:async()=>++calls===1?'started':pending,getState:async()=>{throw Error('state unavailable');}}});
    const diagnostics=[];f.run.stderr.on('data',chunk=>diagnostics.push(chunk.toString()));
    await f.run.promptDispatch;
    const guide=f.run.steer('boundary');
    await new Promise(resolve=>setImmediate(resolve));f.emit({type:'agent_settled'});
    if(rejected){reject(Error('native rejected'));await assert.rejects(guide,/native rejected/);}
    else{release('queued');await guide;}
    assert.match(diagnostics.join(''),/state unavailable/);
    assert.equal(f.records.filter(r=>r.type==='result').length,0);
    f.emit({type:'agent_settled'});await f.run;
    assert.equal(calls,2);assert.equal(f.records.filter(r=>r.type==='result').length,1);
  }
});

test('gateway routes Pi guidance to its live process and publishes one guided receipt',async()=>{
  const events=[],calls=[];
  const id='pi-fixture';
  const manager=new AgentSessions({readAgentMeta:()=>({session:'fixture'}),readAgentMetaBatch:async ids=>new Map(ids.map(id=>[id,{session:'fixture'}]))},{publish:event=>events.push(event)});
  manager.active.set(id,{process:{steer:async(...args)=>calls.push(args)},stopped:false,turnId:'pi-turn'});
  assert.equal((await manager.settings(id)).canSteer,true);
  assert.deepEqual(await manager.steer(id,'继续查',[],[],'guide-request'),{delivery:'guide'});
  assert.deepEqual(calls,[['继续查',[]]]);
  assert.equal(events.length,1);assert.equal(events[0].steer,true);assert.equal(events[0].requestId,'guide-request');assert.equal(events[0].turnId,'pi-turn');
  manager.active.delete(id);
  await assert.rejects(manager.steer(id,'late'),/不可引导/);await manager.close();
});

test('session manager exposes Pi guidance and forwards it through AgentHost rather than Codex',async()=>{
  const calls=[],codex=new EventEmitter();
  codex.request=()=>{throw Error('Pi must not call Codex RPC');};
  const agents={owns:id=>id==='pi-fixture',steer:async(...args)=>{calls.push(args);return {delivery:'guide'};}};
  const manager=new SessionManager(codex,{publish:()=>{}},{threads:[],approvals:[]},()=>new Map(),undefined,agents);
  assert.equal(manager.canSteer('pi-fixture'),true);
  assert.deepEqual(await manager.steer('pi-fixture','hi',[],[],undefined,'request','full'),{delivery:'guide'});
  assert.deepEqual(calls[0].slice(0,6),['pi-fixture','hi',[],[],'request','full']);
  manager.closeCapacityRetries();
});

test('thinking and text deltas reach the unified stream as separate content kinds',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'message_start',message:{role:'assistant',id:'m1'}});
  emit({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:0,delta:'想一想'}});
  emit({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:1,delta:'答案是'}});
  const assistant=records.filter(r=>r.type==='assistant').flatMap(r=>r.message.content);
  assert.deepEqual(assistant.map(part=>part.type),['thinking','text']);
  assert.equal(assistant[0].thinking,'想一想');
  assert.equal(assistant[1].text,'答案是');
});

test('each Pi thinking block keeps its contentIndex id while its token deltas share one',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'message_start',message:{role:'assistant',id:'m1'}});
  emit({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:0,delta:'**Assessing '}});
  emit({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:0,delta:'root status**'}});
  emit({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:1,delta:'**Preparing the full gateway**'}});
  const thinking=records.filter(r=>r.type==='assistant'&&r.message.content[0]?.type==='thinking');
  assert.deepEqual(thinking.map(r=>r.message.id),['m1:thinking:0','m1:thinking:0','m1:thinking:1']);
  assert.equal(thinking.map(r=>r.message.content[0].thinking).join(''),'**Assessing root status****Preparing the full gateway**');
});

test('tool lifecycle maps to tool_use, streamed output and tool_result',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'tool_execution_start',toolCallId:'c1',toolName:'bash',args:{command:'ls'}});
  emit({type:'tool_execution_update',toolCallId:'c1',partialResult:{content:[{type:'text',text:'partial'}]}});
  emit({type:'tool_execution_end',toolCallId:'c1',result:{content:[{type:'text',text:'done'}]},isError:false});
  const toolUse=records.find(r=>r.type==='assistant'&&r.message.content[0]?.type==='tool_use');
  assert.equal(toolUse.message.content[0].name,'bash');
  assert.deepEqual(toolUse.message.content[0].input,{command:'ls'});
  const streamed=records.find(r=>r.type==='tool_output');
  assert.equal(streamed.text,'partial');
  const result=records.find(r=>r.type==='user'&&r.message.content[0]?.type==='tool_result');
  assert.equal(result.message.content[0].tool_use_id,'c1');
  assert.equal(result.message.content[0].is_error,false);
});

test('only agent_settled ends the turn; agent_end does not',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'agent_start'});
  emit({type:'agent_end',messages:[],willRetry:true});
  assert.equal(records.filter(r=>r.type==='result').length,0,'agent_end 仍可能有重试/压缩/排队工作，不能当作结束');
  emit({type:'agent_settled',aborted:false});
  for(let i=0;i<20&&records.filter(r=>r.type==='result').length===0;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(records.filter(r=>r.type==='result').length,1);
});

test('queue state, compaction and retry are visible instead of silent',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'queue_update',steering:['改方向'],followUp:['再说一句']});
  emit({type:'compaction_start',reason:'threshold'});
  emit({type:'compaction_end',reason:'threshold',result:{summary:'摘要'},aborted:false});
  emit({type:'auto_retry_start',attempt:1,maxAttempts:3,delayMs:2000,errorMessage:'529'});
  // Queue and thinking level are first-class records now, not free-form
  // `system` fields each client had to guess at.
  const queue=records.find(r=>r.type==='queue.updated');
  assert.deepEqual(queue.steering,['改方向']);
  assert.deepEqual(queue.followUp,['再说一句']);
  const compaction=records.filter(r=>r.type==='user').flatMap(r=>r.message.content);
  assert.equal(compaction[0].type,'tool_use');
  assert.equal(compaction[0].name,'压缩上下文');
  assert.equal(compaction[1].content,'摘要');
  assert.equal(compaction[1].tool_use_id,compaction[0].id,"the end record reuses this compaction's id");
  const retry=records.find(r=>r.type==='system'&&r.subtype==='api_retry');
  assert.equal(retry.attempt,1);
  assert.match(retry.message,/第 1\/3 次/);
});

test('a compaction failure is reported as an error, not as success',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'compaction_start',reason:'manual'});
  emit({type:'compaction_end',reason:'manual',aborted:false,errorMessage:'模型不可用'});
  const result=records.find(r=>r.type==='user'&&r.message.content[0]?.type==='tool_result');
  assert.equal(result.message.content[0].is_error,true);
  assert.match(result.message.content[0].content,/压缩失败/);
});

test('settled stats are cumulative while the request size stays the live context',async()=>{
  const stats={tokens:{input:44240,cacheRead:540288,cacheWrite:0,output:7098,total:591626},contextUsage:{tokens:43413,contextWindow:512000}};
  const {run,records,emit}=harness({stats});
  await run.promptDispatch;
  emit({type:'message_update',usage:{input:876,output:553,cacheRead:41984,cacheWrite:0,totalTokens:43413,reasoning:229},assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'ok'}});
  emit({type:'agent_settled'});
  for(let i=0;i<50&&!records.some(r=>r.type==='result');i++)await new Promise(resolve=>setImmediate(resolve));
  const usage=records.find(r=>r.type==='result').usage;
  assert.equal(usage.input_tokens,44240,'settled input is the session total');
  assert.equal(usage.cache_read_input_tokens,540288);
  assert.equal(usage.cumulative,true);
  assert.equal(usage.total_tokens,43413,'total_tokens must remain the latest request, not the session sum');
  assert.equal(usage.context_used,43413);
  assert.equal(usage.context_window,512000);
});

test('cumulative tool progress is sent as a delta, never re-appended',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  const part=(text)=>({content:[{type:'text',text}]});
  emit({type:'tool_execution_start',toolCallId:'t1',toolName:'bash',args:{command:'seq 1 3'}});
  emit({type:'tool_execution_update',toolCallId:'t1',partialResult:part('1\n')});
  emit({type:'tool_execution_update',toolCallId:'t1',partialResult:part('1\n2\n')});
  emit({type:'tool_execution_update',toolCallId:'t1',partialResult:part('1\n2\n3\n')});
  emit({type:'tool_execution_end',toolCallId:'t1',toolName:'bash',result:part('1\n2\n3\n'),isError:false});
  const output=records.filter(r=>r.type==='tool_output'&&r.id==='t1').map(r=>r.text).join('');
  assert.equal(output,'1\n2\n3\n','the tool output must read once, not once per tick');
});

test('a finished tool keeps structured details and images apart from its text',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'tool_execution_start',toolCallId:'t2',toolName:'screenshot',args:{}});
  emit({type:'tool_execution_end',toolCallId:'t2',toolName:'screenshot',isError:false,durationMs:42,
    result:{content:[{type:'text',text:'已截图'},{type:'image',mimeType:'image/png',data:'iVBORw0KGgo='}],details:{width:800,height:600}}});
  const block=records.find(r=>r.type==='user'&&r.message.content[0]?.tool_use_id==='t2').message.content[0];
  assert.equal(block.content,'已截图','text stays the model-facing prose');
  assert.deepEqual(block.details,{width:800,height:600},'structured details survive');
  assert.deepEqual(block.images,[{mimeType:'image/png',data:'iVBORw0KGgo='}],'the image is a separate field');
  assert.equal(block.durationMs,42);
});

test('extension notify is visible and never waits for a reply',async()=>{
  const {run,records,emit,client}=harness();
  await run.promptDispatch;
  const writes=[];
  client.process={stdin:{writable:true,write:line=>writes.push(JSON.parse(line))}};
  emit({type:'extension_ui_request',id:'n1',method:'notify',message:'依赖已更新',notifyType:'warning'});
  await new Promise(resolve=>setImmediate(resolve));
  const use=records.find(r=>r.type==='assistant'&&r.message.content[0]?.id==='pi-notify-n1');
  assert.equal(use.message.content[0].name,'扩展警告','the notify level selects the row label');
  const result=records.find(r=>r.type==='user'&&r.message.content[0]?.tool_use_id==='pi-notify-n1');
  assert.equal(result.message.content[0].content,'依赖已更新');
  assert.equal(writes.length,0,'a fire-and-forget notify must not be answered');
});

test('extension select answers with the protocol value and distinguishes cancel from empty',async()=>{
  const {run,records,emit,client}=harness({client:{}});
  const asks=[];
  const original=run;
  await original.promptDispatch;
  const writes=[];
  client.process={stdin:{writable:true,write:line=>writes.push(JSON.parse(line))}};
  // select: the user picks the label, the extension must receive the value.
  const selectHarness=harness({ask:async params=>{asks.push(params);return {q0:'显示文本'};}});
  await selectHarness.run.promptDispatch;
  selectHarness.client.process={stdin:{writable:true,write:line=>writes.push(JSON.parse(line))}};
  selectHarness.emit({type:'extension_ui_request',id:'s1',method:'select',title:'选一个',options:[{label:'显示文本',value:'raw-value'}]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes.at(-1),{id:'s1',type:'extension_ui_response',value:'raw-value'});
  // input: an empty submission is an answer, not a cancel.
  const inputHarness=harness({ask:async()=>({q0:''})});
  await inputHarness.run.promptDispatch;
  inputHarness.client.process={stdin:{writable:true,write:line=>writes.push(JSON.parse(line))}};
  inputHarness.emit({type:'extension_ui_request',id:'i1',method:'input',title:'名字',placeholder:'例如 build'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes.at(-1),{id:'i1',type:'extension_ui_response',value:''});
  // A missing answer is a cancel.
  const cancelHarness=harness({ask:async()=>null});
  await cancelHarness.run.promptDispatch;
  cancelHarness.client.process={stdin:{writable:true,write:line=>writes.push(JSON.parse(line))}};
  cancelHarness.emit({type:'extension_ui_request',id:'i2',method:'input',title:'名字'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes.at(-1),{id:'i2',type:'extension_ui_response',cancelled:true});
});

test('two compactions get distinct identities instead of merging into one card',async()=>{
  const {run,records,emit}=harness();
  await run.promptDispatch;
  emit({type:'compaction_start',reason:'threshold'});
  emit({type:'compaction_end',reason:'threshold',result:{summary:'第一次'},aborted:false});
  emit({type:'compaction_start',reason:'threshold'});
  emit({type:'compaction_end',reason:'threshold',result:{summary:'第二次'},aborted:false});
  const ids=records.filter(r=>r.type==='user'&&r.message.content[0]?.name==='压缩上下文').map(r=>r.message.content[0].id);
  assert.equal(ids.length,2);
  assert.notEqual(ids[0],ids[1],'each compaction has its own id');
  const ends=records.filter(r=>r.type==='user'&&r.message.content[0]?.type==='tool_result'&&r.message.content[0]?.content?.match?.(/第.次/)).map(r=>r.message.content[0].tool_use_id);
  assert.deepEqual(ends,ids,'each end record matches its own start');
});

// Pi's built-in shell tools have no default timeout; a runaway `find /` across
// /mnt/* hung a session for 21 minutes. The extension supplies the default at
// the tool_call boundary — Pi itself still owns the kill and the error message.
test('shell timeout extension injects the default only when the model omits it',()=>{
  const hooks=new Map();piShellTimeoutExtension({on:(name,fn)=>hooks.set(name,fn)});
  const toolCall=hooks.get('tool_call');
  // Omitted timeout on powershell: the default is injected.
  const ps={toolName:'powershell',input:{command:'wsl find / -name libgcc_s.so.1'}};
  toolCall(ps);
  assert.equal(ps.input.timeout,120,'powershell without a timeout gets 120s');
  // Omitted timeout on bash: same default.
  const bash={toolName:'bash',input:{command:'find /'}};
  toolCall(bash);
  assert.equal(bash.input.timeout,120);
  // An explicit timeout is passed through untouched — long builds must work.
  const explicit={toolName:'bash',input:{command:'npm run build',timeout:1800}};
  toolCall(explicit);
  assert.equal(explicit.input.timeout,1800,'explicit timeout is never overridden');
  // Null is treated as "no answer from the model" and also gets the default.
  const nulled={toolName:'powershell',input:{command:'dir',timeout:null}};
  toolCall(nulled);
  assert.equal(nulled.input.timeout,120);
  // Non-shell tools are untouched.
  const read={toolName:'read',input:{path:'a.txt'}};
  toolCall(read);
  assert.equal(read.input.timeout,undefined,'read must not gain a timeout field');
  // Malformed shell input is left alone rather than patched blindly.
  const malformed={toolName:'bash',input:{timeout:undefined}};
  toolCall(malformed);
  assert.equal(malformed.input.timeout,undefined,'no command means nothing to time');
});

test('shell timeout extension adds the search-scope guidelines once per session',()=>{
  const hooks=new Map();piShellTimeoutExtension({on:(name,fn)=>hooks.set(name,fn)});
  const before=hooks.get('before_agent_start');
  const options={promptGuidelines:[]};
  before({systemPromptOptions:options});
  const once=options.promptGuidelines.length;
  assert.ok(once>=3,'rg, WSL find and explicit-timeout guidance are all present');
  assert.ok(options.promptGuidelines.some(g=>g.includes('/mnt/*')),'warns against scanning Windows mounts');
  assert.ok(options.promptGuidelines.some(g=>g.includes('explicit larger `timeout`')),'asks for explicit timeouts on long builds');
  // before_agent_start fires on every turn; the second pass must not append
  // duplicates.
  before({systemPromptOptions:options});
  assert.equal(options.promptGuidelines.length,once,'re-runs are idempotent');
});

// ---- Pi sibling-messaging extension -------------------------------------
// The gateway binds the sender; the model never names it. These tests run the
// real extension against a loopback fake gateway, and the real Pi extension
// runtime loads the file to prove what the model actually gets.

function fakeGateway(handler){
  const seen=[];
  const server=http.createServer((request,response)=>{
    const chunks=[];
    request.on('data',chunk=>chunks.push(chunk));
    request.on('end',async()=>{
      const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):undefined;
      seen.push({method:request.method,url:request.url,authorization:request.headers.authorization,body});
      // The handler may be async: it delegates to the real task service here.
      const {status=200,payload}=await handler({method:request.method,url:request.url,body});
      response.writeHead(status,{'content-type':'application/json'});
      response.end(JSON.stringify(payload));
    });
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve({server,seen,port:server.address().port})));
}

async function withGateway(home,handler,run){
  const gateway=await fakeGateway(handler);
  fs.mkdirSync(home,{recursive:true});
  fs.writeFileSync(path.join(home,'server.json'),JSON.stringify({port:gateway.port,token:'test-token-0123456789'}));
  const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  try{
    return await run(gateway);
  }finally{
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    await new Promise(resolve=>gateway.server.close(resolve));
  }
}

async function withIdentity(value,run){
  const key='CODEX_MOBILE_CONTROL_PEER_CHILD_ID';
  const previous=process.env[key];
  if(value===undefined)delete process.env[key];
  else process.env[key]=value;
  try{return await run();}
  finally{
    if(previous===undefined)delete process.env[key];
    else process.env[key]=previous;
  }
}

// Collects what the extension registered, without needing a Pi runtime.
function registeringPi(){
  const tools=new Map();
  return {tools,pi:{registerTool:definition=>tools.set(definition.name,definition)}};
}

test('the peer extension registers nothing without a host-injected child binding',()=>{
  assert.equal(peerIdentity({}),undefined);
  assert.equal(peerIdentity({CODEX_MOBILE_CONTROL_PEER_CHILD_ID:'   '}),undefined);
  assert.equal(peerIdentity({CODEX_MOBILE_CONTROL_PEER_CHILD_ID:'bad id with spaces'}),undefined);
  assert.equal(peerIdentity({CODEX_MOBILE_CONTROL_PEER_CHILD_ID:'9f1c0a5e-1111-4222-8333-abcdefabcdef'}),
    '9f1c0a5e-1111-4222-8333-abcdefabcdef');
  return withIdentity(undefined,async()=>{
    const pi=registeringPi();
    piPeerExtension(pi.pi);
    assert.equal(pi.tools.size,0,'an ordinary Pi session keeps its plain tool set');
  });
});

test('the peer extension exposes the bound sibling and Huddle actions',async()=>{
  await withIdentity('child-from-host',async()=>{
    const pi=registeringPi();
    piPeerExtension(pi.pi);
    assert.deepEqual([...pi.tools.keys()].sort(),
      ['cross_harness_peer_history','cross_harness_peer_send','cross_harness_peers','declare_role','discover_agents','huddle_me','publish_event','read_handoff','send_peer_message']);
    for(const [name,definition] of pi.tools){
      assert.equal(typeof definition.execute,'function');
      assert.ok(definition.description?.length>0);
      // The sender is host state, so no tool declares a parameter for it and
      // unknown fields are rejected before execute runs.
      assert.equal(definition.parameters.additionalProperties,false);
      assert.deepEqual(Object.keys(definition.parameters.properties).filter(key=>/child|sender|parent/i.test(key)),[]);
    }
    // cross_harness_peers carries exactly the three optional discovery
    // filters, no required field, and still no sender parameter (checked
    // generically above for every tool).
    const peersParameters=pi.tools.get('cross_harness_peers').parameters;
    assert.deepEqual(peersParameters.properties,{
      query:{type:'string',minLength:1,maxLength:256},
      limit:{type:'number',minimum:1,maximum:500},
      includeIdle:{type:'boolean'},
    });
    assert.equal(peersParameters.required,undefined,'every peers filter is optional');
  });
});

// One fixture from the host payload down to the real authorization: the gateway
// thread id the host injects, a real CrossHarnessTasks record, and the same three
// peer routes index.ts serves. Without this, a scalar fake would happily accept
// an identity the real `peerSender` refuses.
function peerRecordFixture(){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'pi-peer-home-'));
  const project=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pi-peer-project-')));
  const receipts=new Map(),histories=new Map();
  // Pi child sessions: the gateway stores the harness session id as childId, and
  // for Pi that id is the `pi-<uuid>` thread id, not the bare uuid.
  const threadIds=['pi-bc53725a-de68-45b9-a072-c12c99455515','pi-5f5f5f5f-2222-4333-8444-555555555555'];
  let submits=0;
  const port={
    submit:async command=>{
      const child=command.threadId||threadIds[submits]||`child-${++submits}`;
      submits++;
      receipts.set(command.requestId,{state:'accepted',threadId:child});
      histories.set(child,[{type:'turn.started',threadId:child,turnId:`turn-${submits}`,requestId:command.requestId,createdAt:new Date(Date.now()+10).toISOString()}]);
    },
    receipt:async id=>receipts.get(id),
    requestThread:id=>[...histories].find(([,events])=>events.some(event=>event.requestId===id))?.[0],
    events:async id=>histories.get(id)||[],
    running:()=>false,interrupt:async()=>{},relate:()=>{},allowsUnattributedStart:()=>true,
  };
  const tasks=new CrossHarnessTasks(path.join(home,'tasks.sqlite'),port);
  // index.ts routes are thin: parse, then delegate. The authorization tested here
  // is the real one — linked(childId) plus the peerSender parent/project checks.
  const route=async({method,url,body})=>{
    const parsed=new URL(url,'http://127.0.0.1');
    try{
      if(parsed.pathname==='/api/cross-harness/peer/targets'){
        // Mirrors the real route's parsing: only present parameters become
        // peerTargets options, includeIdle is the '0'/'1' enum.
        const options={};
        if(parsed.searchParams.has('query'))options.query=parsed.searchParams.get('query');
        if(parsed.searchParams.has('limit'))options.limit=Number(parsed.searchParams.get('limit'));
        if(parsed.searchParams.has('includeIdle'))options.includeIdle=parsed.searchParams.get('includeIdle')==='1';
        return {payload:{targets:await tasks.peerTargets(parsed.searchParams.get('childId'),options)}};
      }
      if(parsed.pathname==='/api/cross-harness/peer/history'){
        return {payload:{messages:await tasks.peerHistory(parsed.searchParams.get('childId'),Number(parsed.searchParams.get('limit')||20))}};
      }
      if(parsed.pathname==='/api/cross-harness/peer/send'&&method==='POST'){
        return {status:202,payload:await tasks.peerSend(body.childId,body)};
      }
    }catch(error){return {status:400,payload:{error:error.message}};}
    return {status:404,payload:{error:'not found'}};
  };
  return {home,project,tasks,route,threadIds};
}

test('peer tools authorize through the real peerSender with the gateway thread id',async()=>{
  const fixture=peerRecordFixture();
  const [agentThreadId,siblingThreadId]=fixture.threadIds;
  const seed=agentThreadId.replace(/^pi-/,'');
  try{
    const agentTask=await fixture.tasks.create({
      id:'11111111-1111-4111-8111-111111111111',parentId:'pi-parent-session',projectPath:fixture.project,
      model:'zcode::ecnu-max',text:'核对字段',name:'本地任务',
    });
    const sibling=await fixture.tasks.create({
      id:'22222222-2222-4222-8222-222222222222',parentId:'pi-parent-session',projectPath:fixture.project,
      model:'zcode::ecnu-max',text:'兄弟任务',name:'兄弟',
    });
    assert.equal(fixture.tasks.linked(agentThreadId)?.id,agentTask.id,'the record is keyed by the thread id');
    // The bug this fix addresses: the bare uuid is NOT an identity the gateway
    // knows, so a session that announced the seed form could never read a peer.
    assert.equal(fixture.tasks.linked(seed),undefined);
    assert.equal((await fixture.tasks.peerTargets(agentThreadId)).some(row=>row.taskId===sibling.id),true);
    await assert.rejects(fixture.tasks.peerTargets(seed),/不是由网关管理的子任务/);

    await withGateway(fixture.home,fixture.route,async gateway=>{
      // Host binding = the thread id. Everything the model sees must come from it.
      await withIdentity(agentThreadId,async()=>{
        const pi=registeringPi();
        piPeerExtension(pi.pi);
        const peers=await pi.tools.get('cross_harness_peers').execute('call-1',{},undefined,undefined,{});
        const listed=JSON.parse(peers.content[0].text).targets;
        assert.equal(listed.some(row=>row.taskId===sibling.id),true,'the sibling is discoverable');
        assert.equal(listed.some(row=>row.taskId===agentTask.id),false,'a task is never its own peer');
        // A model-supplied identity cannot replace the host binding: the request
        // still carries the injected thread id, which is what authorized above.
        await pi.tools.get('cross_harness_peers').execute('call-2',{childId:seed,sender:seed,parentId:'x'},undefined,undefined,{});
        const history=await pi.tools.get('cross_harness_peer_history').execute('call-3',{limit:5},undefined,undefined,{});
        assert.ok(Array.isArray(JSON.parse(history.content[0].text).messages));
        const siblingRoundsBefore=(await fixture.tasks.inspect(sibling.id)).rounds.length;
        assert.equal(siblingRoundsBefore,1,'the fixture sibling starts from its creation round');
        const sent=await pi.tools.get('cross_harness_peer_send').execute('call-4',{targetTaskId:sibling.id,text:'请核对'},undefined,undefined,{});
        const sentMessage=JSON.parse(sent.content[0].text).message;
        // An ordinary tell is mailbox delivery: it lands in the sibling's
        // inbox (inboxed) without creating a round or starting a turn.
        assert.equal(sentMessage.state,'inboxed');
        assert.equal(sentMessage.deliveryMode,'mailbox');
        assert.equal(sentMessage.targetTaskId,sibling.id);
        await new Promise(resolve=>setTimeout(resolve,20));
        assert.equal((await fixture.tasks.inspect(sibling.id)).rounds.length,siblingRoundsBefore,'mailbox delivery starts no turn on the sibling');
        // query/limit/includeIdle are genuine peerTargets options on this
        // tool, forwarded under the same host binding (gateway.seen[4]/[5]).
        const filtered=await pi.tools.get('cross_harness_peers').execute('call-4b',{query:'兄弟',limit:7},undefined,undefined,{});
        assert.equal(JSON.parse(filtered.content[0].text).targets.some(row=>row.taskId===sibling.id),true,'query keeps the named sibling');
        const runningOnly=await pi.tools.get('cross_harness_peers').execute('call-4c',{includeIdle:false},undefined,undefined,{});
        assert.equal(JSON.parse(runningOnly.content[0].text).targets.some(row=>row.taskId===sibling.id),false,'includeIdle:false drops the idle sibling');
      });
      const urls=gateway.seen.map(call=>call.url);
      assert.equal(urls[0],`/api/cross-harness/peer/targets?childId=${agentThreadId}`);
      assert.equal(urls[1],`/api/cross-harness/peer/targets?childId=${agentThreadId}`,'the model cannot swap the sender');
      assert.equal(gateway.seen[3].body.childId,agentThreadId);
      assert.equal(gateway.seen[3].body.childId===seed,false);
      const filteredUrl=new URL(gateway.seen[4].url,'http://127.0.0.1');
      assert.equal(filteredUrl.searchParams.get('childId'),agentThreadId,'filtered peers still carry the host-bound sender');
      assert.equal(filteredUrl.searchParams.get('query'),'兄弟');
      assert.equal(filteredUrl.searchParams.get('limit'),'7');
      assert.equal(new URL(gateway.seen[5].url,'http://127.0.0.1').searchParams.get('includeIdle'),'0');
      assert.ok(gateway.seen.every(call=>call.authorization==='Bearer test-token-0123456789'));

      // The same three tools under the seed identity are refused by the real
      // peerSender, which is exactly what production reported.
      await withIdentity(seed,async()=>{
        const pi=registeringPi();
        piPeerExtension(pi.pi);
        await assert.rejects(
          pi.tools.get('cross_harness_peers').execute('call-5',{},undefined,undefined,{}),
          /不是由网关管理的子任务/,
        );
        await assert.rejects(
          pi.tools.get('cross_harness_peer_send').execute('call-6',{targetTaskId:'22222222-2222-4222-8222-222222222222',text:'x'},undefined,undefined,{}),
          /不是由网关管理的子任务/,
        );
      });
    });
  }finally{
    await fixture.tasks.close();
    fs.rmSync(fixture.home,{recursive:true,force:true});
    fs.rmSync(fixture.project,{recursive:true,force:true});
  }
});

test('the Pi adapter forwards the gateway thread id to the pool unchanged',async()=>{
  const threadId='pi-bc53725a-de68-45b9-a072-c12c99455515';
  const bound=harness({peer:{childId:threadId}});
  await bound.run.promptDispatch;
  // The extension is told the same string the task record carries — not the
  // `pi-` stripped seed Pi uses for its own session resume.
  assert.deepEqual(bound.acquired().peer,{childId:threadId});
  assert.equal(bound.acquired().peer.childId===threadId.replace(/^pi-/,''),false);
  bound.emit({type:'agent_settled'});await bound.run;
  // A plain Pi session acquires with no peer binding at all.
  const plain=harness();
  await plain.run.promptDispatch;
  assert.equal(plain.acquired().peer,undefined);
  plain.emit({type:'agent_settled'});await plain.run;
});

test('the host binds the raw thread id and never a Gemini-scoped task',()=>{
  // AgentSessions has no seam for the Pi adapter, so the binding contract is
  // pinned at its source: the peer identity is `id` (the stored childId), the
  // Pi resume id stays separate, and a Gemini-scoped task is excluded.
  const source=fs.readFileSync(new URL('../src/services/agentSessions.ts',import.meta.url),'utf8');
  assert.match(source,/const piSessionId=agent==='pi'\?meta\.session\|\|piSessionSeed\(id\):undefined;/);
  // The peer surface is for a Pi child that got one (a subagent task or a
  // workflow step) and for an ordinary gateway-hosted Pi session under its
  // own thread id, never a Gemini-scoped session. Authorization stays with
  // the gateway's task-link / hosted-session registry check on every call.
  assert.match(source,/const piPeer=agent==='pi'&&!binding\.geminiScoped\?\{childId:id,\.\.\.\(piPeerProof\?\{proof:piPeerProof\}:\{\}\),askParent:Boolean\(taskPolicy&&!workflowPeer\)\}:undefined;/);
  // The launcher mints the per-session proof through the host wiring point;
  // without an issuer (agent-host process) no proof is invented.
  assert.match(source,/const issuePeerProof=async\(childId:string\)=>\{try\{return await this\.peerProofIssuer\?\.\(childId\);\}catch\{return undefined;\}\};/);
  // An ordinary gateway-hosted ZCode session reaches the same peer surface
  // through the peer-only descriptor under its own thread id.
  assert.match(source,/const ordinaryZcodePeerOnly=agent==='zcode'&&!binding\.geminiScoped&&!taskPolicy&&!workflowPeer&&command\.execution!=='native-schedule'&&subagentMcpServers\(id,false\)\.length===0\?id:undefined;/);
  assert.equal(/childId:piSessionId/.test(source),false,'the seed/session id must never be the sender');
});

test('the peer extension enforces the shared absolute request deadline',async()=>{
  // The previous version re-implemented the loopback request and lost the
  // deadline, so a gateway that never answered could pin a tool call forever.
  // These assertions run against the shared module the extension imports.
  const shared=await import('../scripts/cross-harness-gateway.mjs');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'pi-peer-deadline-'));
  const hanging=http.createServer(()=>{/* never responds */});
  await new Promise(resolve=>hanging.listen(0,'127.0.0.1',resolve));
  fs.writeFileSync(path.join(home,'server.json'),JSON.stringify({port:hanging.address().port,token:'test-token-0123456789'}));
  const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  try{
    assert.equal(shared.defaultRequestTimeoutMs,45000);
    // An absolute deadline applies even when the caller passes no signal at all.
    await assert.rejects(shared.requestGateway('GET','/api/cross-harness/tasks',undefined,150),/超时或已取消/);
    // A caller's own signal still cancels immediately (before the request starts
    // it surfaces as the abort itself, mid-flight as the timeout/cancel message).
    const controller=new AbortController();
    const pending=shared.requestGateway('GET','/api/cross-harness/tasks',undefined,45000,controller.signal);
    controller.abort();
    await assert.rejects(pending,/超时或已取消|aborted/);
  }finally{
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    await new Promise(resolve=>hanging.close(resolve));
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('the installed Pi runtime loads the peer extension and registers the three tools',async()=>{
  // No model request: the session is created only so Pi builds its real
  // extension runtime and reports the tool set the model would see.
  const piRoot=path.join(process.env.USERPROFILE||os.homedir(),'.codex','tools','harnesses','pi','node_modules',
    '@earendil-works','pi-coding-agent','dist','index.js');
  if(!fs.existsSync(piRoot)){
    assert.ok(true,'Pi is not installed on this machine; the runtime check is skipped');
    return;
  }
  const sdk=await import(pathToFileURL(piRoot).href);
  const extension=fileURLToPath(new URL('../src/services/piPeerExtension.ts',import.meta.url));
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pi-peer-runtime-'));
  const agentDir=path.join(directory,'agent');
  fs.mkdirSync(agentDir,{recursive:true});
  const toolNames=async identity=>withIdentity(identity,async()=>{
    // The extension factories run while the loader reloads, so the binding has to
    // be in the environment before that, exactly as the host sets it at spawn.
    const loader=new sdk.DefaultResourceLoader({cwd:directory,agentDir,additionalExtensionPaths:[extension]});
    await loader.reload();
    const {session}=await sdk.createAgentSession({resourceLoader:loader,sessionManager:sdk.SessionManager.inMemory()});
    try{return session.getAllTools().map(tool=>tool.name);}
    finally{session.dispose();}
  });
  try{
    const bound=await toolNames('child-from-host');
    for(const name of ['cross_harness_peers','cross_harness_peer_history','cross_harness_peer_send']){
      assert.ok(bound.includes(name),`${name} is declared to the model`);
    }
    const plain=await toolNames(undefined);
    for(const name of ['cross_harness_peers','cross_harness_peer_history','cross_harness_peer_send']){
      assert.equal(plain.includes(name),false,`${name} stays out of an ordinary Pi session`);
    }
  }finally{
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
