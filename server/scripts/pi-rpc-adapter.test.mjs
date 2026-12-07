// Pi user sessions now run on Pi's native RPC protocol via its own RpcClient
// instead of the pi-acp adapter. These tests pin the two things that decision
// rests on: the event mapping onto the gateway's unified records, and the fact
// that only agent_settled ends a turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {piRpc} from '../src/services/piRpcAdapter.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {SessionManager} from '../src/services/sessionManager.ts';
import piTimingExtension from '../src/services/piTimingExtension.ts';
import piShellTimeoutExtension from '../src/services/piShellTimeoutExtension.ts';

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
  const acquire=async(options)=>{
    listener=options.onEvent;
    return {client,idleFor:0,exited:false,close:async()=>{}};
  };
  const run=piRpc({
    cwd:'F:/fixture',model:'ecnu/ecnu-plus',content:[{type:'text',text:'hi'}],
    approve:options.approve??(async()=>true),ask:options.ask??(async()=>null),acquire,
    ...(options.controlCommand?{controlCommand:options.controlCommand}:{}),
    ...(options.effort?{effort:options.effort}:{}),
  });
  run.stdout.on('data',(chunk)=>{
    for(const line of chunk.toString('utf8').split('\n'))if(line.trim())records.push(JSON.parse(line));
  });
  const emit=(event)=>listener?.(event);
  return {run,records,emit,prompts,client};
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
  const manager=new AgentSessions({readAgentMeta:()=>({session:'fixture'})},{publish:event=>events.push(event)});
  manager.active.set(id,{process:{steer:async(...args)=>calls.push(args)},stopped:false,turnId:'pi-turn'});
  assert.equal(manager.settings(id).canSteer,true);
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
  assert.deepEqual(calls,[['pi-fixture','hi',[],[],'request','full']]);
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
