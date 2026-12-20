import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {endpoint,upstream} from '../../components/local-console/src/server.mjs';
import {Store} from '../../components/local-console/src/store.mjs';
import {functionRelayTools,restoreRelayTools} from '../../components/local-console/src/compatibility.mjs';

const temporary=(prefix,suffix)=>fs.mkdtempSync(path.join(os.tmpdir(),prefix+suffix));

function relayStore(dir,{baseUrl='https://opencode.ai/inference/go/openai',model='deepseek-v4.1-flash'}={}){
  return {dir,data:{compatibility:undefined},
    resolveRoute:()=>({provider:{id:'relay-one',baseUrl},model}),
    credentials:async id=>{assert.equal(id,'relay-one','the relay key is read for the routed provider');return [{id:'default',key:'oc_test_key'}];}};
}

test('relay wire addresses accept a pasted endpoint instead of doubling the path',()=>{
  assert.equal(endpoint('https://api.example.com'),'https://api.example.com/v1/responses');
  assert.equal(endpoint('https://api.example.com/'),'https://api.example.com/v1/responses');
  assert.equal(endpoint('https://api.example.com/coding/v1'),'https://api.example.com/coding/v1/responses');
  assert.equal(endpoint('https://api.example.com/v1/'),'https://api.example.com/v1/responses');
  assert.equal(endpoint('https://opencode.ai/inference/go/openai'),'https://opencode.ai/inference/go/openai/v1/responses');
  // Reported failure: the saved address already carried the wire path, so the old
  // rule produced /inference/openai/v1/responses/v1/responses and a hard 404.
  assert.equal(endpoint('https://opencode.ai/inference/openai/v1/responses'),'https://opencode.ai/inference/openai/v1/responses');
  assert.equal(endpoint('https://api.example.com/v1/responses')+'/compact','https://api.example.com/v1/responses/compact');
});

test('relay requests forward the conversation session upstream and drop unrelated headers',async()=>{
  const dir=temporary('relay-session-','');
  const calls=[];
  const fetchImpl=async(url,init)=>{calls.push({url,init});return new Response('{}',{status:200});};
  try{
    await upstream(relayStore(dir),{model:'relay-one::deepseek-v4.1-flash',input:'ping',stream:false},undefined,
      {requestHeaders:{'session-id':'ses_123',cookie:'private','x-codex-turn-metadata':'private'},fetchImpl});
    assert.equal(calls[0].url,'https://opencode.ai/inference/go/openai/v1/responses');
    assert.equal(calls[0].init.headers.get('x-opencode-session'),'ses_123');
    assert.equal(calls[0].init.headers.get('session-id'),'ses_123');
    assert.equal(calls[0].init.headers.get('authorization'),'Bearer oc_test_key');
    assert.equal(calls[0].init.headers.get('cookie'),null,'client cookies must not reach the relay');
    assert.equal(calls[0].init.headers.get('x-codex-turn-metadata'),null,'client metadata must not reach the relay');
    assert.equal(JSON.parse(calls[0].init.body).model,'deepseek-v4.1-flash','the relay model is rewritten to the alias target');

    await upstream(relayStore(dir),{model:'relay-one::deepseek-v4.1-flash',input:'ping',stream:false},undefined,
      {requestHeaders:{'conversation-id':'ses_456'},fetchImpl});
    assert.equal(calls[1].init.headers.get('x-opencode-session'),'ses_456','conversation-id is accepted when session-id is absent');

    await upstream(relayStore(dir),{model:'relay-one::deepseek-v4.1-flash',input:'ping',stream:false},undefined,
      {requestHeaders:{},fetchImpl});
    assert.equal(calls[2].init.headers.get('x-opencode-session'),null,'no session header is invented when the client sent none');

    await upstream(relayStore(dir),{model:'relay-one::deepseek-v4.1-flash',input:'ping',stream:false},undefined,
      {requestHeaders:{'session-id':'ses_789'},resource:'responses/compact',fetchImpl});
    assert.equal(calls[3].url,'https://opencode.ai/inference/go/openai/v1/responses/compact');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('saving a relay address that already carries the wire path is rejected',async()=>{
  const dir=temporary('relay-store-','');
  try{
    const store=new Store(dir);
    await assert.rejects(store.updateProvider({id:'relay_bad',name:'Bad',baseUrl:'https://opencode.ai/inference/openai/v1/responses',models:['deepseek-v4.1-flash'],enabled:false,contextWindow:272000}),/不要包含 \/responses/);
    await assert.rejects(store.updateProvider({id:'relay_bad',name:'Bad',baseUrl:'https://api.example.com/v1/chat/completions',models:['deepseek-v4.1-flash'],enabled:false,contextWindow:272000}),/不要包含/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('OpenCode accepts Codex freeform tools as functions and restores nonstream calls',async()=>{
 const dir=temporary('relay-custom-','');
 const body={model:'relay-one::muse',input:[{type:'custom_tool_call',call_id:'old',name:'exec',input:'old()'},{type:'custom_tool_call_output',call_id:'old',output:'ok'}],tools:[{type:'custom',name:'exec',description:'Run code',format:{definition:'start: CODE'}},{type:'function',name:'ordinary',parameters:{type:'object'}}]};
 const before=structuredClone(body);
 try{
  const response=await upstream(relayStore(dir,{model:'muse'}),body,undefined,{fetchImpl:async(_url,options)=>{
   const sent=JSON.parse(options.body);
   assert.deepEqual(sent.tools.map(t=>t.type),['function','function']);
   assert.equal(sent.tools[0].parameters.properties.input.type,'string');
   assert.equal(sent.input[0].type,'function_call');assert.equal(sent.input[0].arguments,JSON.stringify({input:'old()'}));
   assert.equal(sent.input[1].type,'function_call_output');
   return new Response(JSON.stringify({output:[{type:'function_call',name:'exec',call_id:'new',arguments:JSON.stringify({input:'print("你好")\n'})},{type:'function_call',name:'ordinary',arguments:'{}'}]}),{headers:{'content-type':'application/json','content-length':'999'}});
  }});
  const output=(await response.json()).output;
  assert.equal(output[0].type,'custom_tool_call');assert.equal(output[0].input,'print("你好")\n');assert.equal(output[0].call_id,'new');assert(!('arguments'in output[0]));
  assert.equal(output[1].type,'function_call');assert.equal(response.headers.get('content-length'),null);
  assert.deepEqual(body,before);
  await upstream(relayStore(dir,{baseUrl:'https://relay.example/v1'}),body,undefined,{fetchImpl:async(_url,options)=>{assert.equal(JSON.parse(options.body).tools[0].type,'custom');return new Response('{}');}});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('OpenCode receives one result when a yielded Codex exec also reports progress',async()=>{
 const dir=temporary('relay-yielded-exec-','');
 const running='Script running with cell ID g4:65\nWall time 31.0 seconds\nOutput:\n';
 const progress='iter 0 state=running len=801';
 const body={model:'relay-one::muse',input:[
  {type:'custom_tool_call',name:'exec',call_id:'yielded',input:'waitForJob()'},
  {type:'custom_tool_call_output',call_id:'yielded',output:running},
  {type:'custom_tool_call_output',name:'exec',call_id:'yielded',output:progress},
  {type:'function_call',name:'wait',call_id:'next',arguments:'{"cell_id":"g4:65"}'},
  {type:'function_call_output',call_id:'next',output:'completed'},
 ]};
 const original=structuredClone(body);
 try{
  await upstream(relayStore(dir,{model:'muse'}),body,undefined,{fetchImpl:async(_url,options)=>{
   const sent=JSON.parse(options.body);
   const outputs=sent.input.filter(item=>item.type==='function_call_output');
   assert.deepEqual(outputs.map(({call_id,output})=>({call_id,output})),[
    {call_id:'yielded',output:running+progress},
    {call_id:'next',output:'completed'},
   ]);
   return new Response('{}');
  }});
  assert.deepEqual(body,original);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('OpenCode omits issuer-only reasoning references while preserving encrypted reasoning and tool history',async()=>{
 const dir=temporary('relay-reasoning-','');
 const body={model:'relay-one::muse',store:false,input:[
  {type:'message',role:'user',content:'Continue the task'},
  {type:'reasoning',id:'rs_expired',summary:[],encrypted_content:null},
  {type:'reasoning',id:'rs_lookup_only',summary:[]},
  {type:'reasoning',id:'rs_empty',encrypted_content:''},
  {type:'reasoning',id:'rs_portable',summary:[],encrypted_content:'encrypted-by-current-provider'},
  {type:'custom_tool_call',name:'exec',call_id:'call_1',input:'echo ok'},
  {type:'custom_tool_call_output',call_id:'call_1',output:'ok'},
 ],tools:[{type:'custom',name:'exec'}]};
 const original=structuredClone(body);
 try{
  await upstream(relayStore(dir,{model:'muse'}),body,undefined,{fetchImpl:async(_url,options)=>{
   const sent=JSON.parse(options.body);
   assert.deepEqual(sent.input.filter(i=>i.type==='reasoning'),[body.input[4]]);
   assert.deepEqual(sent.input.map(i=>i.type),['message','reasoning','function_call','function_call_output']);
   assert.equal(sent.input[2].call_id,'call_1');assert.equal(sent.input[3].output,'ok');
   assert.equal(sent.store,false);return new Response('{}');
  }});
  assert.deepEqual(body,original);
  await upstream(relayStore(dir,{baseUrl:'https://relay.example/v1'}),body,undefined,{fetchImpl:async(_url,options)=>{
   assert.deepEqual(JSON.parse(options.body).input,original.input);return new Response('{}');
  }});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('freeform streaming restores interleaved calls, split UTF-8 and terminal output',async()=>{
 const one='const text = "你好";\n',two='second()';
 const item=(id,text)=>({id,type:'function_call',name:'exec',call_id:id+'-call',arguments:JSON.stringify({input:text})});
 const frames=[
  ...['a','b'].map((id,index)=>({type:'response.output_item.added',output_index:index,item:{...item(id,''),arguments:''}})),
  {type:'response.function_call_arguments.delta',item_id:'a',output_index:0,delta:'{"input":"discarded partial'},
  {type:'response.output_text.delta',delta:'正文'},
  {type:'response.function_call_arguments.done',item_id:'b',output_index:1,arguments:JSON.stringify({input:two})},
  {type:'response.output_item.done',output_index:1,item:item('b',two)},
  {type:'response.function_call_arguments.done',item_id:'a',output_index:0,arguments:JSON.stringify({input:one})},
  {type:'response.output_item.done',output_index:0,item:item('a',one)},
  {type:'response.completed',response:{output:[item('a',one),item('b',two)]}},
 ];
 const bytes=new TextEncoder().encode(frames.map(value=>'event: '+value.type+'\r\ndata: '+JSON.stringify(value)+'\r\n\r\n').join(''));
 const source=new ReadableStream({start(controller){for(let i=0;i<bytes.length;i+=7)controller.enqueue(bytes.slice(i,i+7));controller.close();}});
 const response=await restoreRelayTools(new Response(source,{headers:{'content-type':'text/event-stream'}}),new Set(['exec']));
 const events=(await response.text()).split('\n\n').filter(Boolean).map(frame=>JSON.parse(frame.split('\n').find(line=>line.startsWith('data:')).slice(5)));
 assert(!events.some(e=>e.type.startsWith('response.function_call_arguments')));
 assert.equal(events.find(e=>e.type==='response.output_text.delta').delta,'正文');
 const deltas=events.filter(e=>e.type==='response.custom_tool_call_input.delta');assert.equal(deltas.length,2);
 assert.deepEqual(Object.fromEntries(deltas.map(e=>[e.item_id,e.delta])),{a:one,b:two});
 assert(events.filter(e=>e.type==='response.output_item.done').every(e=>e.item.type==='custom_tool_call'));
 assert.equal(events.at(-1).response.output[0].input,one);
});

test('custom tool choices and namespace declarations keep their names; rejected responses stay intact',async()=>{
 const {body,names}=functionRelayTools({tools:[{type:'namespace',name:'functions',tools:[{type:'custom',name:'exec'}]}],tool_choice:{type:'allowed_tools',tools:[{type:'custom',name:'exec'}]}});
 assert.equal(body.tools[0].tools[0].type,'function');assert.equal(body.tools[0].name,'functions');assert.equal(body.tool_choice.tools[0].type,'function');assert(names.has('exec'));
 const error=new Response('{"error":"rate limited"}',{status:429});assert.equal(await restoreRelayTools(error,names),error);
 const malformed=new Response('{"output":[{"type":"function_call","name":"exec","arguments":"{}"}]}',{headers:{'content-type':'application/json'}});
 await assert.rejects(restoreRelayTools(malformed,names),/没有返回文本 input/);
});
