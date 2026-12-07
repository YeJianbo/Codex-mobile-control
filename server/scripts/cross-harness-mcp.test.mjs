import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Script} from 'node:vm';
import {createCrossHarnessMcpServer,parentThreadId} from './cross-harness-mcp.mjs';

const taskId=randomUUID();
const calls=[];
let task={id:taskId,parentId:'parent-a',projectPath:'C:/private/project',model:'zcode::demo/model',effort:'high',state:'running',result:'',createdAt:new Date().toISOString(),rounds:[]};
let approvals=[];
const api=async(method,pathname,body)=>{
  calls.push({method,pathname,body});
  const url=new URL(pathname,'http://gateway.test');
  if(url.pathname.startsWith('/api/assistant-tasks/'))return {request:{threadId:'parent-a'}};
  if(url.pathname==='/api/approvals')return {approvals};
  if(url.pathname.startsWith('/api/approvals/')&&method==='POST'){
    const approval=approvals.find(row=>url.pathname.split('/')[3]===row.id);
    if(approval)approval.status='accepted';
    return {ok:true};
  }
  if(url.pathname==='/api/cross-harness/roles')return {roles:[{id:'fixture',name:'Fixture',skills:[]}]};
  if(url.pathname==='/api/cross-harness/models')return {models:[
    {model:'codex::gpt-6',harness:'codex',available:true},
    {model:'claude::opus',harness:'claude',displayName:'Claude · Opus',providerName:'Anthropic',available:true,contextWindow:1000000,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
    {model:'zcode::off',harness:'zcode',available:false},
    {model:'pi::custom',harness:'pi',displayName:'Pi · Custom',providerName:'Pi',available:true,supportedReasoningEfforts:[],dispatch:{available:false,reason:'Pi 适配器暂不支持统一层派发权限'}},
  ]};
  if(url.pathname==='/api/cross-harness/tasks'&&method==='GET')return {tasks:[task]};
  if(url.pathname==='/api/cross-harness/tasks'&&method==='POST'){
    task={...task,...body,id:taskId,state:'starting',parentNotification:{state:'pending'}};
    return {task};
  }
  if(url.pathname.endsWith('/wait'))return {task};
  if(url.pathname.endsWith('/followup')){task={...task,state:'starting'};return {task};}
  if(url.pathname.endsWith('/stop')){task={...task,state:'interrupted'};return {task};}
  if(url.pathname.endsWith('/hide'))return {ok:true};
  if(url.pathname.startsWith('/api/cross-harness/tasks/'))return {task};
  throw Error(`Unexpected request ${method} ${pathname}`);
};
const server=createCrossHarnessMcpServer({api,env:{},consoleBase:'https://127.0.0.1:4000'});
const client=new Client({name:'cross-harness-mcp-test',version:'1.0.0'});
const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport),client.connect(clientTransport)]);
const call=(name,args={},threadId)=>client.callTool({name,arguments:args,...(threadId?{_meta:{threadId}}:{})});
const read=result=>JSON.parse(result.content[0].text);

try{
  assert.equal(calls.length,0,'MCP startup must not contact the gateway before an explicit tool call');
  const models=read(await call('cross_harness_models'));
  assert.deepEqual(models.models.map(row=>row.harness),['codex','claude']);
  read(await call('cross_harness_models',{refresh:true}));
  assert(calls.some(row=>row.pathname==='/api/cross-harness/models?refresh=1'),'model refresh must be available through the MCP schema');
  assert.equal((await call('cross_harness_list')).isError,true,'no trusted parent binding must fail closed');
  const agyFirst=randomUUID(),agySecond=randomUUID();
  const agyMetadata=(id,root=agyFirst)=>({_meta:{'antigravity.google/conversation_id':id,'antigravity.google/root_conversation_id':root}});
  assert.equal(parentThreadId(agyMetadata(agyFirst),{},true),`antigravity-${agyFirst}`);
  assert.equal(parentThreadId(agyMetadata(agySecond),{},true),`antigravity-${agySecond}`);
  assert.equal(parentThreadId(agyMetadata(agySecond),{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'parent-a'},true),'parent-a');
  assert.throws(()=>parentThreadId(agyMetadata(agyFirst),{}),/父会话绑定/);
  assert.throws(()=>parentThreadId(agyMetadata('not-a-uuid'),{},true),/父会话绑定/);

  const started=read(await call('cross_harness_start',{model:'claude::opus',effort:'high',text:'Review this change'},'parent-a'));
  assert.equal(started.taskId,taskId);assert.equal(started.harness,'claude');
  assert.deepEqual(started.parentNotification,{state:'pending'});
  assert.deepEqual(models.models[1].dispatch,{available:true},'models without a catalog dispatch field fall back to availability');
  assert.equal((await call('cross_harness_start',{model:'pi::custom',text:'No dispatch'},'parent-a')).isError,true,'a model the catalog cannot dispatch must be rejected with its reason');
  const create=calls.find(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks');
  assert.equal(create.body.parentId,'parent-a');assert.equal(create.body.projectPath,undefined,'workspace path is never accepted from tool input');
  assert.equal(create.body.text,'Review this change','handoff guidance does not rewrite or extend the task');
  const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  assert.match(create.body.id,uuidPattern,'without a client handle the gateway receives a fresh UUID');
  read(await call('cross_harness_start',{model:'claude::opus',text:'Scoped review',readOnly:true,writablePaths:['docs/'],approval:'ask',clientRequestId:'retry-handle-1'},'parent-a'));
  const scoped=calls.filter(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks').at(-1);
  assert.equal(scoped.body.id,'retry-handle-1','a stable client handle replaces the random round id for retries');
  assert.equal(scoped.body.readOnly,true);assert.deepEqual(scoped.body.writablePaths,['docs/']);
  assert.equal(scoped.body.approval,'ask','the parent can explicitly narrow approval at dispatch');

  const status=read(await call('cross_harness_status',{taskId},'parent-a'));
  assert.equal(status.state,'starting');
  task={...task,state:'starting',childId:'claude-child',actualModel:'actual-model',usage:{total:123}};
  const panel=await call('cross_harness_view',{taskId},'parent-a');
  assert.equal(panel.structuredContent.tasks[0].consoleUrl,'https://127.0.0.1:4000/console#thread=claude-child');
  assert.equal(panel.structuredContent.tasks[0].actualModel,'actual-model');
  task={...task,state:'waiting_approval'};
  approvals=[{id:'read-approval',threadId:'claude-child',status:'pending',approvalType:'command',title:'read',detail:'{}'},
    {id:'other-approval',threadId:'another-child',status:'pending',approvalType:'command',title:'write',detail:'{}'}];
  const waiting=read(await call('cross_harness_status',{taskId},'parent-a'));
  assert.deepEqual(waiting.approvals.map(row=>row.id),['read-approval']);
  const before=calls.filter(row=>row.method==='POST'&&row.pathname.startsWith('/api/approvals/')).length;
  assert.equal((await call('cross_harness_approval',{taskId,approvalId:'other-approval',decision:'accept'},'parent-a')).isError,true);
  assert.equal((await call('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-b')).isError,true);
  assert.equal(calls.filter(row=>row.method==='POST'&&row.pathname.startsWith('/api/approvals/')).length,before,'cross-task decisions must never reach the gateway');
  assert.equal((await call('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-a')).isError,undefined);
  assert.equal((await call('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-a')).isError,true,'resolved approvals cannot be replayed');
  approvals=[{id:'question-approval',threadId:'claude-child',status:'pending',approvalType:'question',title:'question',detail:'{}'}];
  assert.equal((await call('cross_harness_approval',{taskId,approvalId:'question-approval',decision:'accept'},'parent-a')).isError,true,'questions require actual answers');
  const answers={q0:{answers:['keep read-only']}};
  assert.equal((await call('cross_harness_approval',{taskId,approvalId:'question-approval',decision:'accept',answers},'parent-a')).isError,undefined);
  assert.deepEqual(calls.find(row=>row.pathname==='/api/approvals/question-approval/answer').body,{threadId:'claude-child',answers});
  const toolList=await client.listTools();
  assert.deepEqual(toolList.tools.find(row=>row.name==='cross_harness_approval')._meta.ui.visibility,['app']);
  task={...task,state:'starting'};
  const resources=await client.listResources();
  assert(resources.resources.some(r=>r.uri==='ui://cross-harness/tasks.html'));
  const html=await client.readResource({uri:'ui://cross-harness/tasks.html'});
  assert.match(html.contents[0].text,/ui\/initialize/);
  new Script(html.contents[0].text.match(/<script>([\s\S]*?)<\/script>/)[1]);
  assert.equal((await call('cross_harness_status',{taskId},'parent-b')).isError,true,'a task cannot be read through another parent binding');
  assert.equal(calls.filter(row=>row.pathname.endsWith('/followup')).length,0);

  read(await call('cross_harness_followup',{taskId,text:'Continue review'},'parent-a'));
  assert.equal(calls.find(row=>row.pathname.endsWith('/followup')).body.parentId,'parent-a');
  read(await call('cross_harness_followup',{taskId,text:'Continue again',readOnly:true,approval:'ask',clientRequestId:'retry-followup-1'},'parent-a'));
  const followupHandle=calls.filter(row=>row.pathname.endsWith('/followup')).at(-1);
  assert.equal(followupHandle.body.id,'retry-followup-1','followup retries can reuse a stable client handle');
  assert.equal(followupHandle.body.readOnly,true);
  assert.equal(followupHandle.body.approval,'ask');
  read(await call('cross_harness_wait',{taskId,timeoutMs:1000},'parent-a'));
  assert.match(calls.find(row=>row.pathname.includes('/wait?')).pathname,/parentId=parent-a/);
  read(await call('cross_harness_stop',{taskId},'parent-a'));
  assert.equal(calls.find(row=>row.pathname.endsWith('/stop')).body.parentId,'parent-a');
  read(await call('cross_harness_archive',{taskId},'parent-a'));
  assert.equal(calls.find(row=>row.pathname.endsWith('/hide')).body.parentId,'parent-a');

  const conflictServer=createCrossHarnessMcpServer({api,env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'parent-a'}});
  const conflictClient=new Client({name:'cross-harness-mcp-conflict-test',version:'1.0.0'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  await Promise.all([conflictServer.connect(st),conflictClient.connect(ct)]);
  const conflict=await conflictClient.callTool({name:'cross_harness_list',arguments:{},_meta:{threadId:'parent-b'}});
  assert.equal(conflict.isError,true,'disagreeing parent bindings must fail closed');
  await Promise.all([conflictClient.close(),conflictServer.close()]);

  const receiptServer=createCrossHarnessMcpServer({api,env:{CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID:'bound-request'}});
  const receiptClient=new Client({name:'receipt-binding',version:'1'}),[rt,rs]=InMemoryTransport.createLinkedPair();
  await Promise.all([receiptServer.connect(rs),receiptClient.connect(rt)]);
  assert.equal((await receiptClient.callTool({name:'cross_harness_list',arguments:{}})).isError,undefined);
  assert.equal((await receiptClient.callTool({name:'cross_harness_list',arguments:{},_meta:{threadId:'parent-b'}})).isError,true);
  await Promise.all([receiptClient.close(),receiptServer.close()]);

  let finishLateCatalog,posts=0;
  const catalogGate=new Promise(resolve=>{finishLateCatalog=resolve;});
  let slowCatalog=true;
  const timeoutServer=createCrossHarnessMcpServer({api:async(method,route)=>{
    if(method==='POST'){posts++;return new Promise(()=>{});}
    if(slowCatalog)return catalogGate;
    return api(method,route);
  },env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'parent-a'},dispatchTimeoutMs:60});
  const timeoutClient=new Client({name:'dispatch-timeout',version:'1'}),[tc,ts]=InMemoryTransport.createLinkedPair();
  await Promise.all([timeoutClient.connect(tc),timeoutServer.connect(ts)]);
  try{
    const start=()=>timeoutClient.callTool({name:'cross_harness_start',arguments:{model:'claude::opus',text:'Review',clientRequestId:'stable-timeout-id'}});
    const waitingCatalog=await start();assert.equal(waitingCatalog.isError,true);assert.match(waitingCatalog.content[0].text,/尚未提交/);
    finishLateCatalog(await api('GET','/api/cross-harness/models'));
    await new Promise(resolve=>setImmediate(resolve));assert.equal(posts,0,'timed-out preflight must never submit later');
    slowCatalog=false;
    const waitingPost=await start();assert.equal(waitingPost.isError,true);assert.match(waitingPost.content[0].text,/stable-timeout-id/);
    assert.equal(posts,1,'an uncertain submission must not be sent again automatically');
  }finally{await Promise.all([timeoutClient.close(),timeoutServer.close()]);}

  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const pluginRoot=path.join(root,'plugins','cross-harness-subagents');
  const manifest=JSON.parse(readFileSync(path.join(pluginRoot,'.codex-plugin','plugin.json'),'utf8'));
  const pluginMcp=JSON.parse(readFileSync(path.join(pluginRoot,'.mcp.json'),'utf8'));
  assert.equal(manifest.mcpServers,'./.mcp.json');
  assert.equal(pluginMcp.mcpServers.codex_mobile_control_subagents.command,'cmd.exe');
  assert.equal(pluginMcp.mcpServers.codex_mobile_control_subagents.args.at(-1),'./launch.cmd');
  assert.equal(pluginMcp.mcpServers.codex_mobile_control_subagents.cwd,'.');
  const bundled=spawnSync(process.execPath,[path.join(pluginRoot,'server.mjs')],{
    input:[
      JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'bundle-smoke',version:'1'}}}),
      JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}),
      JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}}),
    ].join('\n')+'\n',encoding:'utf8',timeout:10000,windowsHide:true,
  });
  assert.equal(bundled.status,0,bundled.stderr);
  const messages=bundled.stdout.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
  const tools=messages.find(message=>message.id===2)?.result?.tools||[];
  assert.equal(tools.length,11,'the packaged stdio server exposes its complete model, role, view, task and approval tool set');
  assert.equal(tools.find(tool=>tool.name==='cross_harness_view')._meta.ui.resourceUri,'ui://cross-harness/tasks.html');
  const modelTool=tools.find(tool=>tool.name==='cross_harness_models');
  assert.equal(modelTool?.inputSchema?.properties?.refresh?.type,'boolean','the packaged model catalog exposes refresh');
  const startTool=tools.find(tool=>tool.name==='cross_harness_start');
  assert.equal(startTool._meta.ui.resourceUri,'ui://cross-harness/tasks.html','dispatch renders the running task in any MCP Apps host');
  assert.equal(startTool?.inputSchema?.properties?.readOnly?.type,'boolean','the packaged start tool exposes readOnly');
  assert.deepEqual(startTool?.inputSchema?.properties?.approval?.enum,['ask','auto','full']);
  assert.equal(startTool?.inputSchema?.properties?.clientRequestId?.type,'string','the packaged start tool exposes a stable retry handle');
  assert.equal(startTool?.inputSchema?.properties?.writablePaths?.type,'array','the packaged start tool exposes writablePaths');
  assert.match(startTool?.inputSchema?.properties?.text?.description,/调查任务.*调用链.*修复任务.*验收条件/);
  assert.match(startTool?.description,/有完成回调时继续互不冲突的工作/);
  const followupTool=tools.find(tool=>tool.name==='cross_harness_followup');
  assert.match(followupTool?.inputSchema?.properties?.text?.description,/只写本轮改动.*验收标准/);
  assert.equal(followupTool?.inputSchema?.properties?.clientRequestId?.type,'string','the packaged followup tool exposes a stable retry handle');
  assert.match(tools.find(tool=>tool.name==='cross_harness_wait')?.description,/依赖子任务结果.*回调/);
  console.log('cross-harness MCP binding, scope, catalog, and lifecycle tools: ok');
}finally{await Promise.all([client.close(),server.close()]);}
