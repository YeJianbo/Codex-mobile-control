// Exercises two native Pi contracts against a REAL Pi process with an isolated
// local OpenAI-compatible endpoint (no real model, no user session touched):
//
//   1. T01 tool chain: prompt → model tool call → Pi executes the tool natively
//      → tool result → final text, all observed as unified adapter records.
//   2. B10 extension status channels: a test extension calls ctx.ui
//      setStatus/setWidget/setEditorText and the raw RPC events must carry the
//      exact field names the gateway adapter maps (statusKey/statusText,
//      widgetKey/widgetLines/widgetPlacement, text).
//
// Run with `node --import tsx scripts/pi-native-channels-smoke.mjs` (src, same
// loader convention as pi-local-smoke.mjs); plain node falls back to dist.
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
const {piRpc}=await import('../src/services/piRpcAdapter.ts').catch(()=>import('../dist/services/piRpcAdapter.js'));
const {closeAllPiRpc,piRpcModule}=await import('../src/services/piRpc.ts').catch(()=>import('../dist/services/piRpc.js'));

const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-pi-channels-smoke-'));
const TOOL_MARKER='TOOL_MARKER_42';
let requests=0;
// Request 1 carries Pi's own tool list and no tool result yet: answer with a
// tool call using the name Pi declared. Request 2 carries the tool result.
const server=http.createServer((request,response)=>{
  let body='';
  request.on('data',chunk=>{body+=chunk;});
  request.on('end',()=>{
    const payload=JSON.parse(body||'{}');
    const hasToolResult=(payload.messages||[]).some(message=>message.role==='tool');
    const tool=payload.tools?.find(entry=>entry.function&&/bash|shell|powershell|execute/i.test(entry.function.name))||payload.tools?.[0];
    response.writeHead(200,{'content-type':'text/event-stream'});
    const event=value=>response.write(`data: ${JSON.stringify(value)}\n\n`);
    event({id:'chunk',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]});
    if(!hasToolResult&&tool){
      event({id:'chunk',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{
        tool_calls:[{index:0,id:'call_1',type:'function',function:{name:tool.function.name,arguments:JSON.stringify({command:`echo ${TOOL_MARKER}`})}},
      ]},finish_reason:null}]});
      event({id:'chunk',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]});
    }else{
      event({id:'chunk',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{content:'TOOL_OK'},finish_reason:null}]});
      event({id:'chunk',object:'chat.completion.chunk',created:1,model:'local-test',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}});
    }
    response.end('data: [DONE]\n\n');
  });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const port=server.address().port;
process.env.PI_CODING_AGENT_DIR=dir;
await fs.writeFile(path.join(dir,'models.json'),JSON.stringify({providers:{localtest:{baseUrl:`http://127.0.0.1:${port}/v1`,api:'openai-completions',apiKey:'local-only',models:[{id:'local-test',name:'Local test',contextWindow:8192,maxTokens:512}]}}}));
await fs.writeFile(path.join(dir,'settings.json'),JSON.stringify({defaultProvider:'localtest',defaultModel:'local-test',quietStartup:true}));
// The test extension writes one of each state channel the gateway maps.
const extensionFile=path.join(dir,'ext-channels-extension.mjs');
await fs.writeFile(extensionFile,[
  'export default function(pi){',
  '  const write=(_event,ctx)=>{',
  `    ctx.ui.setStatus('smoke','EXT_STATUS_OK');`,
  `    ctx.ui.setWidget('smoke',['EXT_WIDGET_LINE_1','EXT_WIDGET_LINE_2'],{placement:'belowEditor'});`,
  `    ctx.ui.setEditorText('EXT_EDITOR_OK');`,
  '  };',
  "  pi.on('session_start',write);",
  "  pi.on('before_agent_start',write);",
  '}',
].join('\n'));

/** Collect the adapter's JSONL records for one run. */
async function runOnce(options){
  const run=piRpc({cwd:dir,model:'localtest/local-test',permission:'full',content:[{type:'text',text:options.text}],approve:async()=>false,...(options.session?{session:options.session}:{})});
  const records=[];
  run.stdout.on('data',chunk=>{
    for(const line of chunk.toString('utf8').split('\n'))if(line.trim())records.push(JSON.parse(line));
  });
  const dispatch=await run.promptDispatch;
  const result=await run;
  return {result,records,dispatch};
}

try{
  // 1. T01: a real native turn with a tool call, executed by Pi, ended by a
  //    final model answer.
  const first=await runOnce({text:'Run the echo tool, then report the marker.'});
  const assistantText=first.records.filter(r=>r.type==='assistant').flatMap(r=>r.message?.content||[]).filter(part=>part.type==='text').map(part=>part.text).join('');
  const toolCalls=first.records.filter(r=>r.type==='assistant').flatMap(r=>r.message?.content||[]).filter(part=>part.type==='tool_use');
  const toolResults=first.records.filter(r=>r.type==='user').flatMap(r=>r.message?.content||[]).filter(part=>part.type==='tool_result');
  const toolOutputs=first.records.filter(r=>r.type==='tool_output').map(r=>r.text||'').join('');
  if(first.result.exitCode!==0)throw Error(`tool turn failed: ${JSON.stringify(first.records).slice(-1500)}`);
  if(!toolCalls.length||!toolResults.length)throw Error(`no native tool execution observed: ${JSON.stringify(first.records.filter(r=>['tool_output','assistant','user'].includes(r.type))).slice(-800)}`);
  if(!`${toolOutputs}\n${JSON.stringify(first.records)}`.includes(TOOL_MARKER))throw Error(`tool output lost the marker: ${toolOutputs.slice(-400)}`);
  if(!assistantText.includes('TOOL_OK'))throw Error(`final answer missing after tool run: ${assistantText.slice(-400)}`);
  if(!first.records.some(r=>r.type==='result'&&!r.is_error))throw Error('turn did not end with a successful result record');
  const session=first.dispatch.session;
  if(!session)throw Error('no native session id reported');

  // 2. B10: raw RPC events for the three state channels from a real extension.
  const {module,cliPath}=await piRpcModule();
  const events=[];
  const client=new module.RpcClient({
    cliPath,
    cwd:dir,
    args:['--session-id',randomUUID(),'--extension',extensionFile],
    env:process.env,
  });
  client.onEvent(event=>events.push(event));
  await client.start();
  await client.prompt('Mark the channels.',undefined).catch(()=>undefined);
  await client.abort().catch(()=>undefined);
  await new Promise(resolve=>setTimeout(resolve,500));
  await client.stop().catch(()=>undefined);
  const uiRequests=events.filter(event=>event.type==='extension_ui_request');
  const status=uiRequests.find(event=>event.method==='setStatus');
  const widget=uiRequests.find(event=>event.method==='setWidget');
  const editor=uiRequests.find(event=>event.method==='set_editor_text');
  if(!status||status.statusKey!=='smoke'||status.statusText!=='EXT_STATUS_OK')throw Error(`setStatus wire shape mismatch: ${JSON.stringify(status)}`);
  if(!widget||widget.widgetKey!=='smoke'||JSON.stringify(widget.widgetLines)!==JSON.stringify(['EXT_WIDGET_LINE_1','EXT_WIDGET_LINE_2'])||widget.widgetPlacement!=='belowEditor')throw Error(`setWidget wire shape mismatch: ${JSON.stringify(widget)}`);
  if(!editor||editor.text!=='EXT_EDITOR_OK')throw Error(`set_editor_text wire shape mismatch: ${JSON.stringify(editor)}`);

  console.log(JSON.stringify({ok:true,transport:'pi-native-rpc',toolCalls:toolCalls.length,toolName:toolCalls[0]?.name||'',session,statusChannels:{setStatus:true,setWidget:true,setEditorText:true}}));
  process.exitCode=0;
}catch(error){
  console.error(JSON.stringify({ok:false,error:String(error&&error.message||error)}));
  process.exitCode=1;
}finally{
  await closeAllPiRpc().catch(()=>undefined);
  await new Promise(resolve=>server.close(resolve));
  for(let attempt=0;attempt<10;attempt++){
    try{
      const relative=path.relative(os.tmpdir(),dir);
      if(relative.startsWith('cmc-pi-channels-smoke-')&&!relative.includes(path.sep))await fs.rm(dir,{recursive:true,force:true});
      break;
    }catch(error){
      if(attempt===9)console.warn(`临时目录未清理：${error.message}`);
      await new Promise(resolve=>setTimeout(resolve,200));
    }
  }
}
