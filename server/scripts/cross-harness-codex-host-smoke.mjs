// Real Codex -> stdio MCP metadata, with a loopback model fixture. No external
// model requests, existing chat, gateway, or account configuration are changed.
import {spawn} from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const here=path.dirname(fileURLToPath(import.meta.url));
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-codex-parent-'));
const probe=path.join(temp,'probe.jsonl');let requests=0;
const backend=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const request=JSON.parse(body);requests++;
  if(requests>4){res.writeHead(500);res.end('unexpected fixture request');return;}
  const tools=request.tools||[];
  await fs.writeFile(path.join(temp,'request.json'),JSON.stringify(request,null,2));
  const namespace=tools.find(t=>t.type==='namespace'&&t.tools?.some(tool=>tool.name==='cross_harness_list'));
  const tool=tools.find(t=>t.name?.endsWith('cross_harness_list'))||namespace?.tools.find(t=>t.name==='cross_harness_list');
  const hasResult=JSON.stringify(request.input).includes('function_call_output');
  let output;
  if(!hasResult&&tool)output=[{id:'fc_fixture',type:'function_call',call_id:'call_fixture',...(namespace?{namespace:namespace.name}:{}),name:tool.name,arguments:'{}'}];
  else output=[{id:'msg_fixture',type:'message',role:'assistant',content:[{type:'output_text',text:'fixture complete',annotations:[]}],status:'completed'}];
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const send=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
  send('response.created',{response:{id:'resp_'+requests,status:'in_progress',model:'fixture'}});
  for(const [output_index,item] of output.entries()){send('response.output_item.added',{output_index,item});send('response.output_item.done',{output_index,item});}
  send('response.completed',{response:{id:'resp_'+requests,status:'completed',output,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}});res.end();
});
await new Promise(resolve=>backend.listen(0,'127.0.0.1',resolve));
const port=backend.address().port;
const exe=process.argv[2]||process.env.CODEX_BIN||'codex';
await fs.writeFile(path.join(temp,'config.toml'),[
  'model = "fixture"','model_provider = "fixture"','approval_policy = "never"',
  '[features]','code_mode = false','remote_plugin = false',
  '[model_providers.fixture]','name = "fixture"',`base_url = "http://127.0.0.1:${port}/v1"`,'wire_api = "responses"','requires_openai_auth = false',
  '[mcp_servers.subagents]',`command = ${JSON.stringify(process.execPath)}`,`args = [${JSON.stringify(path.join(here,'cross-harness-host-fixture.mjs'))}]`,
  '[mcp_servers.subagents.env]',`CMC_PARENT_PROBE_FILE = ${JSON.stringify(probe)}`,
].join('\n'));
let child;
try{
  child=spawn(exe,['exec','--json','--skip-git-repo-check','--dangerously-bypass-approvals-and-sandbox','Invoke cross_harness_list once.'],{cwd:temp,env:{...process.env,CODEX_HOME:temp},windowsHide:true,stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
  const timer=setTimeout(()=>child.kill(),45000);
  const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});clearTimeout(timer);
  assert.equal(code,0,err.slice(-2500));
  const events=out.split('\n').filter(Boolean).map(line=>JSON.parse(line));
  const started=events.find(event=>event.type==='thread.started');assert(started?.thread_id,out);
  const calls=(await fs.readFile(probe,'utf8').catch(()=>{throw Error('No MCP call: '+out+'\n'+err+'\nfixture: '+temp);})).trim().split('\n').map(JSON.parse);
  assert.equal(calls[0].parentId,started.thread_id,'real Codex metadata must match its native thread');
  console.log(JSON.stringify({host:'codex-cli',parentId:started.thread_id,metadataVerified:true,modelRequests:requests,externalRequests:0}));
}finally{child?.kill();await new Promise(resolve=>backend.close(resolve));}
