import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {randomUUID,createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Script} from 'node:vm';
import {createCrossHarnessMcpServer,parentThreadId} from './cross-harness-mcp.mjs';
import {createPanelHost} from './cross-harness-panel-host.mjs';

const taskId=randomUUID();
const calls=[];
let task={id:taskId,parentId:'parent-a',projectPath:'C:/private/project',model:'zcode::demo/model',effort:'high',state:'running',result:'',createdAt:new Date().toISOString(),rounds:[]};
let approvals=[];
let questions=[];
let fakeWaitGuidance=null;
let batchTasks={};
const batchSecondId=randomUUID();
const api=async(method,pathname,body,timeoutMs,_signal,headers)=>{
  calls.push({method,pathname,body,timeoutMs,headers});
  const url=new URL(pathname,'http://gateway.test');
  if(url.pathname.startsWith('/api/assistant-tasks/'))return {request:{threadId:'parent-a'}};
  if(url.pathname==='/api/approvals')return {approvals};
  if(url.pathname.startsWith('/api/approvals/')&&method==='POST'){
    const approval=approvals.find(row=>url.pathname.split('/')[3]===row.id);
    if(approval)approval.status='accepted';
    return {ok:true};
  }
  if(url.pathname==='/api/cross-harness/roles')return {roles:[{id:'fixture',name:'Fixture',model:'claude::opus',effort:'high',skills:[]}]};
  if(url.pathname==='/api/cross-harness/peer/targets')return {targets:[{taskId:'11111111-1111-4111-8111-111111111111',name:'B',model:'zcode::test',childId:'sibling-child',virtual:false}]};
  if(url.pathname==='/api/cross-harness/peer/history')return {messages:[{messageId:'message-1',direction:'incoming',state:'delivered',text:'fixture',createdAt:new Date().toISOString()}]};
  if(url.pathname==='/api/cross-harness/peer/send')return {message:{messageId:'message-2',direction:'outgoing',state:'queued',text:body.text,createdAt:new Date().toISOString()},duplicate:false};
  if(url.pathname==='/api/cross-harness/huddle/read-handoff')return {handoff:{handoffId:body.handoffId,fromAgentId:'agent-a',text:'结论已确认。'.repeat(40)+' server/src/routes/crossHarnessTasks.ts:42 https://example.test/spec',generation:2}};
  if(url.pathname==='/api/cross-harness/models')return {models:[
    {model:'codex::gpt-6',harness:'codex',available:true},
    {model:'claude::opus',harness:'claude',displayName:'Claude · Opus',providerName:'Anthropic',available:true,contextWindow:1000000,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
    {model:'zcode::off',harness:'zcode',available:false},
    {model:'pi::custom',harness:'pi',displayName:'Pi · Custom',providerName:'Pi',available:true,supportedReasoningEfforts:[],dispatch:{available:false,reason:'Pi 适配器暂不支持统一层派发权限'}},
    {model:'pi::mini',harness:'pi',displayName:'Pi · Mini',providerName:'Pi',available:true,supportedReasoningEfforts:[{reasoningEffort:'high'}],dispatch:{available:true,reason:'',scope:'full-only',concurrency:{harness:'pi',model:'pi::mini',globalMax:8,perHarnessMax:2,activeByHarness:1,queuedByHarness:0,sharedGroups:[{name:'upstream-x',max:1,active:1,queued:0}]}},
      allowedFields:['readOnly','writablePaths'],pool:{max:4,busy:1,idle:2,queued:0},maxWaitMs:300000,peer:{canReceive:'mailbox'}},
  ],allowedFields:['readOnly','writablePaths','approval','effort','model'],maxWaitMs:300000,schemaVersion:2,concurrency:{policy:{globalMax:8,perParentMax:4},activeCount:1,queuedCount:0,active:{total:1},queued:{total:0}}};
  if(url.pathname==='/api/cross-harness/tasks'&&method==='GET')return {tasks:[task]};
  if(url.pathname==='/api/cross-harness/tasks/progress')return {
    lines:task.state==='completed'?['[子任务 1/1·完成] unit']:[],
    ...(body.parentId==='parent-a'&&questions.length?{questions}:{}),
  };
  if(url.pathname==='/api/cross-harness/tasks'&&method==='POST'){
    // Mirror the gateway route: display name prefers the free-form label
    // over the preset role name (name: body.label ?? role?.name).
    const roleName=body.role==='fixture'?'Fixture':undefined;
    task={...task,...body,id:taskId,state:'starting',name:body.label??roleName??task.name??null,parentNotification:{state:'pending'}};
    return {task};
  }
  if(url.pathname==='/api/cross-harness/tasks/batch'&&method==='POST')return {batchId:body.id,parentId:body.parentId,wakeOn:body.wakeOn,delivery:body.delivery,createdAt:new Date().toISOString(),
    members:body.tasks.map((member,index)=>({taskId:randomUUID(),roundId:randomUUID(),ordinal:index,label:member.label??null,model:member.model,state:'starting',result:'',resultVersion:null}))};
  if(url.pathname==='/api/cross-harness/tasks/ack'&&method==='POST'){
    // Mirror the gateway route: the receipt is only visible to its own parent.
    if(body.parentId!=='parent-a')throw Error('回执不存在或不属于当前会话');
    return {receiptId:body.receiptId,version:body.version,alreadyAcked:false,batchId:'batch-fixture',consumed:3};
  }
  if(url.pathname==='/api/cross-harness/tasks/wait'&&url.searchParams.get('batchId'))return {batchId:url.searchParams.get('batchId'),wakeOn:'all',delivery:'callback',mode:url.searchParams.get('mode')||'all',
    tasks:[{...task,id:batchSecondId,parentId:'parent-a',state:'completed'}],
    members:[{taskId:batchSecondId,roundId:'round-batch-1',ordinal:0,label:'成员 B',state:'completed',terminal:true,delivered:true}],
    pending:[],blocked:[],cursor:'cursor-2',receipt:{receiptId:'cross-batch-'+'a'.repeat(64),version:'v1',state:'completed',createdAt:new Date().toISOString()}};
  if(url.pathname==='/api/cross-harness/tasks/wait'){
    const ids=(url.searchParams.get('taskIds')||'').split(',').filter(Boolean);
    return {tasks:ids.map(id=>batchTasks[id]||{...task,id,parentId:'parent-a'}),mode:url.searchParams.get('mode')||'any',...(fakeWaitGuidance?{waitGuidance:[fakeWaitGuidance]}:{})};
  }
  if(url.pathname.endsWith('/wait')){
    const known=url.searchParams.get('knownVersion');
    if(known)return {task:{...task,id:taskId,parentId:'parent-a',state:'completed',roundId:'round-unread-1',version:known,unchanged:true},unchanged:true,version:known};
    return {task,...(fakeWaitGuidance?{waitGuidance:fakeWaitGuidance}:{})};
  }
  if(url.pathname.endsWith('/followup')){task={...task,state:'starting'};return {task};}
  if(url.pathname.endsWith('/stop')){task={...task,state:'interrupted'};return {task};}
  if(url.pathname.endsWith('/hide'))return {ok:true};
  if(url.pathname.startsWith('/api/cross-harness/tasks/')){
    const known=url.searchParams.get('knownVersion');
    if(known)return {task:{...task,id:taskId,parentId:'parent-a',state:'completed',roundId:'round-unread-1',version:known,unchanged:true},unchanged:true,version:known,roundId:'round-unread-1'};
    return {task};
  }
  throw Error(`Unexpected request ${method} ${pathname}`);
};
const server=createCrossHarnessMcpServer({api,peerProofFile:':memory:',env:{},consoleBase:'https://127.0.0.1:4000'});
const client=new Client({name:'cross-harness-mcp-test',version:'1.0.0'});
const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport),client.connect(clientTransport)]);
const approvalServer=createCrossHarnessMcpServer({api,peerProofFile:':memory:',env:{},consoleBase:'https://127.0.0.1:4000',enableUiApproval:true});
const approvalClient=new Client({name:'cross-harness-mcp-approval-test',version:'1.0.0'});
const [approvalClientTransport,approvalServerTransport]=InMemoryTransport.createLinkedPair();
await Promise.all([approvalServer.connect(approvalServerTransport),approvalClient.connect(approvalClientTransport)]);
const call=(name,args={},threadId)=>client.callTool({name,arguments:args,...(threadId?{_meta:{threadId}}:{})});
const approvalCall=(name,args={},threadId)=>approvalClient.callTool({name,arguments:args,...(threadId?{_meta:{threadId}}:{})});
const read=result=>JSON.parse(result.content[0].text);

try{
  assert.equal(calls.length,0,'MCP startup must not contact the gateway before an explicit tool call');
  const permission=read(await call('cross_harness_models',{},randomUUID()));
  assert.deepEqual(permission,{parentDelegation:{mode:'explicit'}});
  assert.equal(calls.length,0,'permission checks must not request the catalog or probe progress');
  const models=read(await call('cross_harness_models',{full:true}));
  assert.deepEqual(models.models.map(row=>row.harness),['codex','claude','pi']);
  assert.equal(models.models[2].dispatch.scope,'full-only');
  assert.match(models.restrictedArgsNotice,/full-only/);
  assert.match(models.restrictedArgsNotice,/pi/,'full-only harnesses surface a restricted-args notice without changing the model rows');
  // Catalog metadata this client does not interpret is relayed verbatim, so a
  // caller never has to guess a narrowing field, a wait bound or a pool reading.
  assert.deepEqual(models.models[2].allowedFields,['readOnly','writablePaths'],'model-level narrowing fields pass through unchanged');
  assert.deepEqual(models.models[2].pool,{max:4,busy:1,idle:2,queued:0},'pool capacity readings pass through unchanged');
  assert.equal(models.models[2].maxWaitMs,300000);
  assert.deepEqual(models.models[2].peer,{canReceive:'mailbox'});
  assert.deepEqual(models.allowedFields,['readOnly','writablePaths','approval','effort','model'],'the directory-level narrowing contract is relayed too');
  assert.equal(models.maxWaitMs,300000);assert.equal(models.schemaVersion,2);
  assert.deepEqual(models.concurrency,{policy:{globalMax:8,perParentMax:4},activeCount:1,queuedCount:0,active:{total:1},queued:{total:0}},'top-level concurrency pool is relayed');
  assert.deepEqual(models.models[2].dispatch.concurrency,{harness:'pi',model:'pi::mini',globalMax:8,perHarnessMax:2,activeByHarness:1,queuedByHarness:0,sharedGroups:[{name:'upstream-x',max:1,active:1,queued:0}]},'per-model concurrency slice inside dispatch is relayed');
  assert.equal(models.concurrency.activeCount,1,'top-level concurrency pool is relayed verbatim');
  assert.equal(models.models[2].dispatch.concurrency.perHarnessMax,2,'per-model concurrency slice inside dispatch is preserved');
  assert.equal(models.models[2].dispatch.concurrency.sharedGroups[0].name,'upstream-x');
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
  const labelledStart=read(await call('cross_harness_start',{model:'claude::opus',text:'Labelled review',label:'界面修复'},'parent-a'));
  const labelled=calls.filter(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks').at(-1);
  assert.equal(labelled.body.label,'界面修复','label is forwarded as the free-form display label');
  assert.equal(labelled.body.role,undefined,'a display label never has to masquerade as a preset role');
  assert.equal(labelledStart.name,'界面修复','label becomes the task display name');
  const roleStart=read(await call('cross_harness_start',{role:'fixture',text:'Role review'},'parent-a'));
  const roleCreate=calls.filter(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks').at(-1);
  assert.equal(roleCreate.body.role,'fixture');
  assert.equal(roleCreate.body.model,'claude::opus','preset role lookup still derives the model when none is passed');
  assert.equal(roleStart.name,'Fixture','without a label the preset role name stays the display name');
  const roleLabelledStart=read(await call('cross_harness_start',{role:'fixture',model:'claude::opus',text:'Role plus label',label:'临时核查'},'parent-a'));
  assert.equal(roleLabelledStart.name,'临时核查','label wins over the preset role name for display');
  read(await call('cross_harness_start',{model:'claude::opus',text:'Fallback review',fallbackModels:['claude::opus','codex::gpt-6'],maxRetries:3,clientRequestId:'fallback-handle-1'},'parent-a'));
  const fallbackCreate=calls.filter(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks').at(-1);
  assert.deepEqual(fallbackCreate.body.fallbackModels,['claude::opus','codex::gpt-6'],'explicit fallback authorization is forwarded to the gateway');
  assert.equal(fallbackCreate.body.maxRetries,3);
  assert.equal((await call('cross_harness_start',{model:'claude::opus',text:'Too many fallbacks',fallbackModels:Array.from({length:9},(_,i)=>`m${i}`)},'parent-a')).isError,true,'fallbackModels is capped at eight');
  assert.equal((await call('cross_harness_start',{model:'claude::opus',text:'Too long',label:'x'.repeat(81)},'parent-a')).isError,true,'label is capped at 80 characters');

  const status=read(await call('cross_harness_status',{taskId},'parent-a'));
  assert.equal(status.state,'starting');
  task={...task,state:'starting',childId:'claude-child',actualModel:'actual-model',usage:{total:123}};
  const panel=await call('cross_harness_view',{taskId},'parent-a');
  assert.equal(panel.structuredContent.tasks[0].consoleUrl,'https://127.0.0.1:4000/console#thread=claude-child');
  assert.equal(panel.structuredContent.tasks[0].actualModel,'actual-model');
  task={...task,state:'queued',queueReason:'统一并发已达上限 globalMax=8',queuePosition:3,queuedAt:new Date().toISOString()};
  const queuedStatus=read(await call('cross_harness_status',{taskId},'parent-a'));
  assert.equal(queuedStatus.state,'queued','queued state is presented to the parent');
  assert.equal(queuedStatus.queueReason,'统一并发已达上限 globalMax=8');
  assert.equal(queuedStatus.queuePosition,3);
  assert.ok(queuedStatus.queuedAt);
  task={...task,state:'waiting_approval'};
  approvals=[{id:'read-approval',threadId:'claude-child',status:'pending',approvalType:'command',title:'read',detail:'{}'},
    {id:'other-approval',threadId:'another-child',status:'pending',approvalType:'command',title:'write',detail:'{}'}];
  const waiting=read(await call('cross_harness_status',{taskId},'parent-a'));
  assert.deepEqual(waiting.approvals.map(row=>row.id),['read-approval']);
  const defaultToolList=await client.listTools();
  assert.equal(defaultToolList.tools.some(row=>row.name==='cross_harness_approval'),false,'default shared MCP server must not expose UI approval');
  const before=calls.filter(row=>row.method==='POST'&&row.pathname.startsWith('/api/approvals/')).length;
  const defaultRejected=await call('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-a');
  assert.equal(defaultRejected.isError,true,'default model entry must strictly reject UI approval');
  assert.equal(calls.filter(row=>row.method==='POST'&&row.pathname.startsWith('/api/approvals/')).length,before,'rejected default approval must never reach the gateway');
  assert.equal((await approvalCall('cross_harness_approval',{taskId,approvalId:'other-approval',decision:'accept'},'parent-a')).isError,true);
  assert.equal((await approvalCall('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-b')).isError,true);
  assert.equal(calls.filter(row=>row.method==='POST'&&row.pathname.startsWith('/api/approvals/')).length,before,'cross-task decisions must never reach the gateway');
  assert.equal((await approvalCall('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-a')).isError,undefined);
  assert.deepEqual(calls.filter(row=>row.pathname==='/api/approvals/read-approval/resolve').at(-1).body,{decision:'accept'});
  assert.equal((await approvalCall('cross_harness_approval',{taskId,approvalId:'read-approval',decision:'accept'},'parent-a')).isError,true,'resolved approvals cannot be replayed');
  approvals=[{id:'question-approval',threadId:'claude-child',status:'pending',approvalType:'question',title:'question',detail:'{}'}];
  assert.equal((await approvalCall('cross_harness_approval',{taskId,approvalId:'question-approval',decision:'accept'},'parent-a')).isError,true,'questions require actual answers');
  const answers={q0:{answers:['keep read-only']}};
  assert.equal((await approvalCall('cross_harness_approval',{taskId,approvalId:'question-approval',decision:'accept',answers},'parent-a')).isError,undefined);
  assert.deepEqual(calls.find(row=>row.pathname==='/api/approvals/question-approval/answer').body,{threadId:'claude-child',answers});
  const originalTask=task;
  task={...task,roundId:'native-round',childId:'codex-child'};
  const ask={taskId,roundId:task.roundId,approvalId:'native-question',answer:'use A'};
  const question={id:'choose_path',question:'[ask_parent] Which path?'};
  for(const test of [{...question,isSecret:true},{...question,question:'User question'},question]){
    approvals=[{id:ask.approvalId,threadId:task.childId,status:'pending',method:'item/tool/requestUserInput',approvalType:'question',detail:JSON.stringify({questions:[test]})}];
    const response=await call('cross_harness_answer',ask,'parent-a');
    assert.equal(Boolean(response.isError),test!==question);
  }
  assert.deepEqual(calls.filter(row=>row.pathname==='/api/approvals/native-question/answer').map(row=>row.body),[
    {threadId:task.childId,answers:{choose_path:{answers:['use A']}}},
  ]);
  task=originalTask;
  const toolList=await client.listTools();
  const approvalToolList=await approvalClient.listTools();
  assert.deepEqual(approvalToolList.tools.find(row=>row.name==='cross_harness_approval')._meta.ui.visibility,['app']);
  const waitToolDef=toolList.tools.find(row=>row.name==='cross_harness_wait');
  assert.equal(waitToolDef.inputSchema.properties.timeoutMs.maximum,300000,'wait timeout is relaxed to five minutes');
  assert.equal(waitToolDef.inputSchema.properties.timeoutMs.default,15000,'wait default stays at 15000 for existing callers');
  assert.equal(waitToolDef.inputSchema.properties.taskIds.type,'array');
  assert.equal(waitToolDef.inputSchema.properties.taskIds.maxItems,16,'batch wait accepts at most 16 tasks');
  assert.deepEqual(waitToolDef.inputSchema.properties.mode.enum,['any','all']);
  assert.match(waitToolDef.description,/自动唤醒.*timeoutMs.*taskIds/,'wait description documents auto-wake plus caller-chosen timeout and batch ids');
  const startToolDef=toolList.tools.find(row=>row.name==='cross_harness_start');
  assert.equal(startToolDef.inputSchema.properties.label.type,'string');
  assert.equal(startToolDef.inputSchema.properties.label.maxLength,80);
  assert.match(startToolDef.inputSchema.properties.role.description,/仅填 cross_harness_roles/);
  assert.match(startToolDef.inputSchema.properties.role.description,/不要填这里/,'role is documented as preset ids only, not a free-form job tag');
  assert.match(startToolDef.inputSchema.properties.label.description,/展示名/);
  assert.match(startToolDef.description,/自动唤醒.*直接结束本轮/,'start description documents that completion wakes the parent automatically');
  assert.equal(startToolDef.inputSchema.properties.fallbackModels.type,'array','start exposes explicit fallback authorization');
  assert.equal(startToolDef.inputSchema.properties.fallbackModels.maxItems,8);
  assert.equal(startToolDef.inputSchema.properties.maxRetries.maximum,5);
  assert.match(startToolDef.description,/cross_harness_wait.*taskIds/);
  assert.equal(startToolDef.inputSchema.properties.fallbackModels.type,'array','start exposes fallback authorization');
  assert.equal(startToolDef.inputSchema.properties.fallbackModels.maxItems,8);
  assert.equal(startToolDef.inputSchema.properties.maxRetries.maximum,5);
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
  const beforeProbeFreeFollowup=calls.length;
  read(await call('cross_harness_followup',{taskId,text:'Continue without a pre-probe'},'parent-a'));
  const probeFreeCalls=calls.slice(beforeProbeFreeFollowup);
  assert.equal(probeFreeCalls.filter(row=>row.method==='GET'&&row.pathname.startsWith('/api/cross-harness/tasks/')).length,0,'followup must not pre-probe the task; the gateway route asserts ownership');
  assert.equal(probeFreeCalls.filter(row=>row.method==='POST'&&row.pathname.endsWith('/followup')).length,1,'followup submits exactly once');
  assert.equal((await call('cross_harness_followup',{taskId,text:'Wrong parent'},'parent-b')).isError,true,'the followup response ownership check still rejects another parent');
  read(await call('cross_harness_wait',{taskId,timeoutMs:1000},'parent-a'));
  assert.match(calls.find(row=>row.pathname.includes('/wait?')).pathname,/parentId=parent-a/);
  read(await call('cross_harness_stop',{taskId},'parent-a'));
  assert.equal(calls.find(row=>row.pathname.endsWith('/stop')).body.parentId,'parent-a');
  read(await call('cross_harness_archive',{taskId},'parent-a'));
  assert.equal(calls.find(row=>row.pathname.endsWith('/hide')).body.parentId,'parent-a');

  const conflictServer=createCrossHarnessMcpServer({api,peerProofFile:':memory:',env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'parent-a'}});
  const conflictClient=new Client({name:'cross-harness-mcp-conflict-test',version:'1.0.0'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  await Promise.all([conflictServer.connect(st),conflictClient.connect(ct)]);
  const conflict=await conflictClient.callTool({name:'cross_harness_list',arguments:{},_meta:{threadId:'parent-b'}});
  assert.equal(conflict.isError,true,'disagreeing parent bindings must fail closed');
  await Promise.all([conflictClient.close(),conflictServer.close()]);

  const receiptServer=createCrossHarnessMcpServer({api,peerProofFile:':memory:',env:{CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID:'bound-request'}});
  const receiptClient=new Client({name:'receipt-binding',version:'1'}),[rt,rs]=InMemoryTransport.createLinkedPair();
  await Promise.all([receiptServer.connect(rs),receiptClient.connect(rt)]);
  assert.equal((await receiptClient.callTool({name:'cross_harness_list',arguments:{}})).isError,undefined);
  assert.equal((await receiptClient.callTool({name:'cross_harness_list',arguments:{},_meta:{threadId:'parent-b'}})).isError,true);
  await Promise.all([receiptClient.close(),receiptServer.close()]);

  // Progress is a tail block, not part of the original JSON or a result claim.
  task={...task,state:'running',parentNotification:{state:'pending'},rounds:[{id:'round-unread-1',createdAt:new Date().toISOString(),accessMode:null}]};
  const beforeList=calls.length;
  const listedRunning=read(await call('cross_harness_list',{},'parent-a'));
  assert.equal(listedRunning.unreadNotifications,undefined,'running tasks report parentNotification pending but have no persisted terminal receipt: no unread false positive');
  assert(calls.slice(beforeList).some(row=>row.pathname==='/api/cross-harness/tasks/progress'&&row.body.parentId==='parent-a'),'progress uses the bound parent');
  const listCalls=calls.slice(beforeList).filter(row=>row.method==='GET'&&row.pathname.startsWith('/api/cross-harness/tasks?'));
  assert(listCalls.length>0&&listCalls.every(row=>row.pathname.includes('consume=0')),'list reads never consume');
  const questionNotice={id:'cross-question-fixture:round-unread-1',text:JSON.stringify({
    taskId,roundId:'round-unread-1',approvalId:'question-fixture',question:'Which scope should I use?',
  })};
  questions=[questionNotice];
  const withQuestion=await call('cross_harness_list',{},'parent-a');
  assert.equal(withQuestion.content[0].text,JSON.stringify(withQuestion.structuredContent));
  assert.equal(withQuestion.content.at(-1).text,questionNotice.text,'a pending work question includes the identifiers needed to answer it');
  assert(!(await call('cross_harness_list',{},'parent-a')).content.some(item=>item.text===questionNotice.text),'a pending question is appended only once');
  questions=[];
  task={...task,state:'completed'};
  const listed=await call('cross_harness_list',{},'parent-a');
  assert.equal(listed.content[0].text,JSON.stringify(listed.structuredContent));
  assert.equal(listed.content.at(-1).text,'[子任务 1/1·完成] unit');
  const beforeView=calls.length;
  read(await call('cross_harness_view',{taskId},'parent-a'));
  assert(calls.slice(beforeView).some(row=>row.pathname.includes(`/${taskId}?`)&&row.pathname.includes('consume=0')),'panel view of one task is read-only');
  const beforeStatus=calls.length;
  read(await call('cross_harness_status',{taskId},'parent-a'));
  const statusCalls=calls.slice(beforeStatus);
  assert(statusCalls.some(row=>row.pathname===`/api/cross-harness/tasks/${taskId}?parentId=parent-a&detail=compact`),'explicit status is the consuming read for that task round (compact by default)');
  assert(statusCalls.some(row=>row.pathname==='/api/cross-harness/tasks/progress'),'status can carry progress of other rounds');
  assert(statusCalls.filter(row=>row.pathname.startsWith('/api/cross-harness/tasks?')).every(row=>row.pathname.includes('consume=0')),'status unread-summary probe stays read-only');
  const beforeRoundStatus=calls.length;
  read(await call('cross_harness_status',{taskId,roundId:'round-unread-1',expectedVersion:'version-1'},'parent-a'));
  assert(calls.slice(beforeRoundStatus).some(row=>row.pathname===`/api/cross-harness/tasks/${taskId}?parentId=parent-a&roundId=round-unread-1&expectedVersion=version-1&detail=compact`),'round-specific status forwards roundId+expectedVersion so only that round can be claimed');
  const beforeWait=calls.length;
  read(await call('cross_harness_wait',{taskId,timeoutMs:1000},'parent-a'));
  const waitCalls=calls.slice(beforeWait);
  assert(waitCalls.some(row=>row.pathname.includes(`/${taskId}?`)&&row.pathname.includes('consume=0')),'wait opening probe is read-only');
  const waitEndpoint=waitCalls.find(row=>row.pathname.includes('/wait?'));
  assert(waitEndpoint&&!waitEndpoint.pathname.includes('consume=0'),'wait polling/final read stays inside the gateway endpoint; MCP does not consume twice');
  read(await call('cross_harness_wait',{taskId,timeoutMs:1000,roundId:'round-unread-1',expectedVersion:'version-1'},'parent-a'));
  assert(calls.some(row=>row.pathname.includes('/wait?')&&row.pathname.includes('roundId=round-unread-1')&&row.pathname.includes('expectedVersion=version-1')),'round-specific wait forwards roundId+expectedVersion; polling and the final claim stay on that round');
  // Relaxed timeout: a single-task wait past the old 30s cap forwards
  // timeoutMs unchanged and opens the gateway HTTP window at +10000ms,
  // which is what lets it outlive the gateway client's 45s default.
  const beforeLongWait=calls.length;
  const longWait=read(await call('cross_harness_wait',{taskId,timeoutMs:120000},'parent-a'));
  assert.equal(longWait.taskId,taskId,'single taskId wait stays backward compatible');
  const longWaitCall=calls.slice(beforeLongWait).find(row=>row.pathname.includes('/wait?'));
  assert.match(longWaitCall.pathname,/timeoutMs=120000/);
  assert.equal(longWaitCall.timeoutMs,130000,'gateway request deadline is timeoutMs+10000');
  assert.equal((await call('cross_harness_wait',{taskId,timeoutMs:300001},'parent-a')).isError,true,'timeoutMs is capped at 300000');
  assert.equal((await call('cross_harness_wait',{},'parent-a')).isError,true,'wait without taskId or taskIds fails');
  // P1 query budget + P0 guidance passthrough: parent-facing status/list/
  // wait default to a ~250-char conclusion with capped files/evidence/
  // references, detail=full returns the complete result on demand, an
  // explicit knownVersion answers short when unchanged, and the MCP card
  // (view) keeps complete reading. The streak itself is route-owned; here
  // the fake gateway supplies the guidance the route would attach.
  const savedBudgetTask={...task};
  try{
    const longResult=`结论：修复完成。${'补充说明。'.repeat(80)} 文件 server/src/routes/crossHarnessTasks.ts:42 与 server/scripts/cross-harness-mcp.mjs https://example.test/spec?q=1`;
    const expectedVersion=createHash('sha256').update(JSON.stringify(['completed',longResult,''])).digest('hex').slice(0,16);
    task={...task,state:'completed',result:longResult,error:undefined,parentNotification:{state:'pending'},rounds:[{id:'round-unread-1',createdAt:new Date().toISOString(),accessMode:null}]};
    const compactStatus=read(await call('cross_harness_status',{taskId},'parent-a'));
    assert.equal(compactStatus.detail,'compact');
    assert.equal(compactStatus.result,undefined,'default status must not return the full result');
    assert.ok([...compactStatus.resultSummary].length<=250,'compact conclusion is capped at about 250 chars');
    assert.equal(compactStatus.resultTruncated,true);
    assert.ok(compactStatus.resultChars>250);
    assert.equal(compactStatus.version,expectedVersion,'compact version matches the gateway result-version algorithm');
    assert.ok(compactStatus.files.length<=8&&compactStatus.files.some(file=>file.includes('crossHarnessTasks.ts')),'files are extracted and capped');
    assert.ok(compactStatus.evidence.length<=4&&compactStatus.evidence.some(ref=>ref.includes(':42')),'evidence refs are extracted and capped');
    assert.ok(compactStatus.references.length<=4&&compactStatus.references[0].startsWith('https://'),'references are extracted and capped');
    const fullStatus=read(await call('cross_harness_status',{taskId,detail:'full'},'parent-a'));
    assert.equal(fullStatus.result,longResult,'detail=full returns the complete result on demand');
    const knownStatus=read(await call('cross_harness_status',{taskId,knownVersion:expectedVersion},'parent-a'));
    assert.equal(knownStatus.unchanged,true,'explicit knownVersion answers short when the version is unchanged');
    assert.equal(knownStatus.version,expectedVersion);assert.equal(knownStatus.result,undefined);assert.equal(knownStatus.resultSummary,undefined,'the unchanged short response carries no body');
    const compactList=read(await call('cross_harness_list',{},'parent-a'));
    assert.equal(compactList.tasks[0].detail,'compact');assert.equal(compactList.tasks[0].result,undefined,'list defaults to the compact budget shape');
    const card=await call('cross_harness_view',{taskId},'parent-a');
    assert.equal(card.structuredContent.tasks[0].result,longResult,'the MCP card keeps complete reading');
    fakeWaitGuidance={action:'stop_polling',consecutiveTimeouts:2,taskId,state:'running',delivery:'callback',message:'同一父会话、同一轮次已连续两次等待超时仍在运行：请停止短轮询并结束本轮，等待完成回调推送。'};
    task={...task,state:'running',result:''};
    const guidedWait=read(await call('cross_harness_wait',{taskId,timeoutMs:1000},'parent-a'));
    assert.equal(guidedWait.waitGuidance.action,'stop_polling','route stop-polling guidance is passed through to the parent');
    assert.match(guidedWait.waitGuidance.message,/停止短轮询/);
    fakeWaitGuidance=null;
    const knownWait=read(await call('cross_harness_wait',{taskId,knownVersion:expectedVersion,timeoutMs:1000},'parent-a'));
    assert.equal(knownWait.unchanged,true);assert.equal(knownWait.version,expectedVersion);
    assert.equal((await call('cross_harness_wait',{taskIds:[taskId,batchSecondId],knownVersion:expectedVersion},'parent-a')).isError,true,'knownVersion stays single-task or batch-receipt only');
    const budgetTools=await client.listTools();
    const waitBudgetTool=budgetTools.tools.find(row=>row.name==='cross_harness_wait');
    assert.deepEqual(waitBudgetTool.inputSchema.properties.detail.enum,['compact','full'],'wait exposes the detail budget switch');
    assert.match(waitBudgetTool.description,/停止轮询/,'wait description documents the anti-spin guidance');
    assert.match(waitBudgetTool.description,/180000-300000/,'wait-only guidance keeps one long wait instead of losing the result');
    const statusBudgetTool=budgetTools.tools.find(row=>row.name==='cross_harness_status');
    assert.ok(statusBudgetTool.inputSchema.properties.knownVersion,'status exposes the knownVersion unchanged probe');
    assert.deepEqual(statusBudgetTool.inputSchema.properties.detail.enum,['compact','full']);
  }finally{fakeWaitGuidance=null;task=savedBudgetTask;}
  // Batch wait: one gateway request carries every id plus mode; the server
  // blocking semantics (any = first terminal, all = every terminal) are
  // exercised against the route itself, here the MCP contract is the
  // single forwarded request and the full snapshot array.
  batchTasks={[taskId]:{...task,id:taskId,state:'completed'},[batchSecondId]:{...task,id:batchSecondId,state:'running'}};
  const beforeBatchAny=calls.length;
  const anyWait=read(await call('cross_harness_wait',{taskIds:[taskId,batchSecondId],mode:'any',timeoutMs:60000},'parent-a'));
  assert.equal(anyWait.mode,'any');
  assert.deepEqual(anyWait.tasks.map(row=>row.taskId),[taskId,batchSecondId],'any returns snapshots for the whole batch');
  assert.equal(anyWait.tasks[0].state,'completed');assert.equal(anyWait.tasks[1].state,'running');
  const batchAnyCalls=calls.slice(beforeBatchAny);
  assert.equal(batchAnyCalls.filter(row=>row.pathname.includes('/wait?')).length,1,'batch wait must not loop single-task waits');
  const batchAnyEndpoint=batchAnyCalls.find(row=>row.pathname.startsWith('/api/cross-harness/tasks/wait?'));
  assert(batchAnyEndpoint,'batch wait uses the batch gateway endpoint');
  assert.equal(new URL(batchAnyEndpoint.pathname,'http://gateway.test').searchParams.get('taskIds'),`${taskId},${batchSecondId}`);
  assert.match(batchAnyEndpoint.pathname,/mode=any/);
  assert.equal(batchAnyEndpoint.timeoutMs,70000);
  assert.equal(batchAnyCalls.filter(row=>row.method==='GET'&&row.pathname.includes('/api/cross-harness/tasks/')&&row.pathname.includes('consume=0')).length,2,'each batch id is probe-checked read-only before waiting');
  batchTasks={[taskId]:{...task,id:taskId,state:'completed'},[batchSecondId]:{...task,id:batchSecondId,state:'failed'}};
  const beforeBatchAll=calls.length;
  const allWait=read(await call('cross_harness_wait',{taskIds:[taskId,batchSecondId],mode:'all',timeoutMs:60000},'parent-a'));
  assert.equal(allWait.mode,'all');
  assert.deepEqual(allWait.tasks.map(row=>row.state),['completed','failed']);
  const batchAllCalls=calls.slice(beforeBatchAll);
  assert.equal(batchAllCalls.filter(row=>row.pathname.includes('/wait?')).length,1);
  assert.match(batchAllCalls.find(row=>row.pathname.startsWith('/api/cross-harness/tasks/wait?')).pathname,/mode=all/);
  const beforeRoundBatch=calls.length;
  assert.equal((await call('cross_harness_wait',{taskIds:[taskId,batchSecondId],roundId:'round-1'},'parent-a')).isError,true,'round-specific claiming stays single-task only');
  assert.equal(calls.slice(beforeRoundBatch).filter(row=>row.pathname.includes('/wait?')).length,0,'a rejected batch wait never reaches the gateway wait endpoint');
  assert.equal((await call('cross_harness_wait',{taskIds:Array.from({length:17},()=>randomUUID())},'parent-a')).isError,true,'batch wait is capped at 16 tasks');

  // Batch dispatch through MCP: every member is validated against the live
  // catalog first, a member role resolves to its preset model, and one request
  // carries the whole set under a stable retry handle.
  const batchHandle='batch-retry-1';
  const batchStarted=read(await call('cross_harness_batch_start',{wakeOn:'all',delivery:'callback',clientRequestId:batchHandle,fallbackModels:['claude::opus'],maxRetries:2,tasks:[
    {model:'claude::opus',effort:'high',text:'成员 A',fallbackModels:['pi::mini'],maxRetries:1},
    {role:'fixture',text:'成员 B',label:'成员 B'},
    {model:'pi::mini',text:'成员 C'},
  ]},'parent-a'));
  const batchPost=calls.filter(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks/batch').at(-1);
  assert.equal(batchPost.body.id,batchHandle,'the batch keeps the caller handle for retries');
  assert.equal(batchPost.body.parentId,'parent-a');
  assert.equal(batchPost.body.projectPath,undefined,'the batch never accepts a workspace path from tool input');
  assert.equal(batchPost.body.wakeOn,'all');assert.equal(batchPost.body.delivery,'callback');
  assert.deepEqual(batchPost.body.tasks.map(row=>row.model),['claude::opus','claude::opus','pi::mini'],'a member role resolves to its preset model');
  assert.equal(batchPost.body.tasks[1].label,'成员 B');assert.equal(batchPost.body.tasks[1].role,'fixture');
  assert.equal(batchPost.body.tasks[0].effort,'high');
  assert.deepEqual(batchPost.body.fallbackModels,['claude::opus'],'batch-level fallback authorization is forwarded');
  assert.equal(batchPost.body.maxRetries,2);
  assert.deepEqual(batchPost.body.tasks[0].fallbackModels,['pi::mini'],'member-level fallback authorization wins for that member');
  assert.equal(batchPost.body.tasks[0].maxRetries,1);
  assert.equal(batchStarted.batchId,batchHandle,'the batch id is the caller handle, so a retry addresses the same batch');
  assert.equal(batchStarted.wakeOn,'all');assert.equal(batchStarted.delivery,'callback');
  assert.deepEqual(batchStarted.tasks.map(row=>row.ordinal),[0,1,2]);
  const beforeDefault=calls.length;
  read(await call('cross_harness_start',{text:'gateway default'},'parent-a'));
  read(await call('cross_harness_batch_start',{tasks:[{text:'gateway default'}]},'parent-a'));
  const defaultCalls=calls.slice(beforeDefault);
  assert.ok(!defaultCalls.some(row=>row.pathname.includes('/models')),'default dispatch skips the catalog');
  assert.equal(defaultCalls.find(row=>row.pathname==='/api/cross-harness/tasks').body.model,undefined);
  assert.equal(defaultCalls.find(row=>row.pathname==='/api/cross-harness/tasks/batch').body.tasks[0].model,undefined);
  assert.equal((await call('cross_harness_batch_start',{tasks:[{model:'pi::custom',text:'no dispatch'}]},'parent-a')).isError,true,'a member model that cannot dispatch is rejected with its reason');
  assert.equal((await call('cross_harness_batch_start',{tasks:[{model:'claude::opus',effort:'low',text:'bad effort'}]},'parent-a')).isError,true,'member effort is validated against that model');
  assert.equal(calls.filter(row=>row.pathname==='/api/cross-harness/tasks/batch').length,2,'a rejected member never posts a partial batch');

  // Explicit acknowledgement is a separate, version-scoped action.
  const ackReceipt='cross-batch-'+'a'.repeat(64);
  const acked=read(await call('cross_harness_ack',{receiptId:ackReceipt,version:'v1'},'parent-a'));
  const ackPost=calls.filter(row=>row.method==='POST'&&row.pathname==='/api/cross-harness/tasks/ack').at(-1);
  assert.deepEqual(ackPost.body,{parentId:'parent-a',receiptId:ackReceipt,version:'v1'},'the gateway receives the bound parent plus the exact receipt version');
  assert.equal(acked.alreadyAcked,false);assert.equal(acked.consumed,3);
  assert.equal((await call('cross_harness_ack',{receiptId:ackReceipt,version:'v1'},'parent-b')).isError,true,'an acknowledgement cannot be replayed through another parent binding');

  // Batch wait: members and rounds come from the gateway, while mode/cursor are
  // forwarded verbatim and the snapshot is presented like any other wait.
  const beforeBatchWait=calls.length;
  const batchWait=read(await call('cross_harness_wait',{batchId:'batch-fixture',mode:'all',cursor:'cursor-1',timeoutMs:5000},'parent-a'));
  const batchWaitCall=calls.slice(beforeBatchWait).find(row=>row.pathname.startsWith('/api/cross-harness/tasks/wait?'));
  const batchWaitQuery=new URL(batchWaitCall.pathname,'http://gateway.test').searchParams;
  assert.equal(batchWaitQuery.get('batchId'),'batch-fixture');
  assert.equal(batchWaitQuery.get('cursor'),'cursor-1','the continuation cursor is forwarded unchanged');
  assert.equal(batchWaitQuery.get('mode'),'all');
  assert.equal(batchWaitCall.timeoutMs,15000,'the batch wait window is timeoutMs+10000');
  assert.equal(batchWait.batchId,'batch-fixture');
  assert.deepEqual(batchWait.pending,[]);assert.deepEqual(batchWait.blocked,[]);
  assert.equal(batchWait.cursor,'cursor-2','the response carries the next continuation cursor');
  assert.equal(batchWait.receipt.receiptId,ackReceipt);
  assert.equal(batchWait.tasks[0].taskId,batchSecondId,'batch members are presented like any other task');
  assert.equal((await call('cross_harness_wait',{batchId:'batch-fixture',taskId},'parent-a')).isError,true,'batchId cannot be combined with a taskId');
  assert.equal((await call('cross_harness_wait',{cursor:'cursor-1'},'parent-a')).isError,true,'a continuation cursor requires batchId');
  const waitDefs=(await client.listTools()).tools.find(row=>row.name==='cross_harness_wait');
  assert.equal(waitDefs.inputSchema.properties.batchId.type,'string');
  assert.equal(waitDefs.inputSchema.properties.cursor.type,'string');
  assert.match(waitDefs.description,/batchId.*固定.*轮次/,'batch waiting is documented as pinning members and rounds');
  const batchToolDef=(await client.listTools()).tools.find(row=>row.name==='cross_harness_batch_start');
  assert.equal(batchToolDef.inputSchema.properties.tasks.maxItems,16);
  assert.deepEqual(batchToolDef.inputSchema.properties.wakeOn.enum,['each','all']);
  assert.deepEqual(batchToolDef.inputSchema.properties.delivery.enum,['wait','callback','passive','passive_then_barrier']);
  assert.match(batchToolDef.description,/只形成一份逻辑回执/);
  assert.equal(batchToolDef.inputSchema.properties.fallbackModels.type,'array','batch exposes top-level fallback authorization');
  assert.equal(batchToolDef.inputSchema.properties.maxRetries.maximum,5);
  assert.equal(batchToolDef.inputSchema.properties.tasks.items.properties.fallbackModels.type,'array','batch members expose per-member fallback authorization');
  assert.equal(batchToolDef.inputSchema.properties.fallbackModels.type,'array','batch exposes top-level fallback authorization');
  assert.equal(batchToolDef.inputSchema.properties.maxRetries.maximum,5);
  assert.equal(batchToolDef.inputSchema.properties.tasks.items.properties.fallbackModels.type,'array','members expose fallback authorization');
  assert.equal(batchToolDef.inputSchema.properties.fallbackModels.type,'array','batch exposes top-level fallback authorization');
  assert.equal(batchToolDef.inputSchema.properties.fallbackModels.maxItems,8);
  assert.equal(batchToolDef.inputSchema.properties.maxRetries.maximum,5);
  assert.equal(batchToolDef.inputSchema.properties.tasks.items.properties.fallbackModels.type,'array','batch members expose per-member fallback authorization');
  const ackToolDef=(await client.listTools()).tools.find(row=>row.name==='cross_harness_ack');
  assert.deepEqual(Object.keys(ackToolDef.inputSchema.properties).sort(),['receiptId','version']);
  assert.equal(ackToolDef.annotations?.idempotentHint,true,'acknowledgement is declared idempotent');
  task={...task,state:'starting',rounds:[]};

  // Peer entry point: only the three peer tools, sender always the injected
  // child binding, and no way for tool input or SDK metadata to name it.
  const peerServer=createCrossHarnessMcpServer({api,env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'child-a',CODEX_MOBILE_CONTROL_PEER_PROOF:'proof-a-fixture'},peerOnly:true});
  const peerClient=new Client({name:'peer-only',version:'1'}),[pt,ps]=InMemoryTransport.createLinkedPair();
  await Promise.all([peerServer.connect(ps),peerClient.connect(pt)]);
  try{
    const peerTools=await peerClient.listTools();
    assert.deepEqual(peerTools.tools.map(row=>row.name).sort(),['cross_harness_peer_history','cross_harness_peer_send','cross_harness_peers','declare_role','discover_agents','hive_blind_answer','hive_broadcast','hive_group_events','hive_room_tasks','huddle_me','propose_huddle_room','publish_event','read_handoff','send_peer_message'],'peer-only entry exposes peer tools and no parent task tools');
    const sendTool=peerTools.tools.find(row=>row.name==='cross_harness_peer_send');
    assert.equal(sendTool.inputSchema.properties.childId,undefined,'the peer schema never accepts a sender identity');
    assert.deepEqual(sendTool.inputSchema.required.includes('childId'),false);
    const peers=read(await peerClient.callTool({name:'cross_harness_peers',arguments:{}}));
    assert.equal(peers.targets[0].taskId,'11111111-1111-4111-8111-111111111111');
    assert.equal(calls.at(-1).pathname,'/api/cross-harness/peer/targets?childId=child-a','discovery is scoped to the injected child');
    assert.deepEqual(calls.at(-1).headers,{'x-peer-session-proof':'proof-a-fixture'},'the injected per-session proof rides as a header on peer calls');
    assert.equal(JSON.stringify(peers).includes('proof-a-fixture'),false,'the proof never appears in tool output');
    read(await peerClient.callTool({name:'cross_harness_peer_history',arguments:{limit:50}}));
    assert.equal(calls.at(-1).pathname,'/api/cross-harness/peer/history?childId=child-a&limit=50');
    read(await peerClient.callTool({name:'cross_harness_peers',arguments:{query:' B ',limit:5,includeIdle:false}}));
    assert.equal(calls.at(-1).pathname,'/api/cross-harness/peer/targets?childId=child-a&query=B&limit=5&includeIdle=0','discovery query/limit/includeIdle options reach the gateway endpoint');
    const peersTool=peerTools.tools.find(row=>row.name==='cross_harness_peers');
    assert.equal(peersTool.inputSchema.properties.query.type,'string');
    assert.equal(peersTool.inputSchema.properties.limit.type,'integer');
    assert.equal(peersTool.inputSchema.properties.includeIdle.type,'boolean');
    read(await peerClient.callTool({name:'cross_harness_peer_history',arguments:{limit:10,markRead:true}}));
    assert.equal(calls.at(-1).pathname,'/api/cross-harness/peer/history?childId=child-a&limit=10&markRead=1','explicit recipient read forwards markRead=1');
    read(await peerClient.callTool({name:'cross_harness_peer_history',arguments:{limit:10}}));
    assert.equal(calls.at(-1).pathname,'/api/cross-harness/peer/history?childId=child-a&limit=10','history previews omit markRead by default');
    assert.equal(peerTools.tools.find(row=>row.name==='cross_harness_peer_history').inputSchema.properties.markRead.type,'boolean');
    const handoffCompact=read(await peerClient.callTool({name:'read_handoff',arguments:{handoffId:'handoff-long'}}));
    assert.equal(handoffCompact.handoff.detail,'compact','long handoff text defaults to the compact budget shape');
    assert.ok([...handoffCompact.handoff.text].length<=250);
    assert.equal(handoffCompact.handoff.textTruncated,true);
    assert.ok(handoffCompact.handoff.files.some(file=>file.includes('crossHarnessTasks.ts')));
    assert.deepEqual(peerTools.tools.find(row=>row.name==='read_handoff').inputSchema.properties.detail.enum,['compact','full'],'read_handoff exposes detail for on-demand full text');
    const handoffFull=read(await peerClient.callTool({name:'read_handoff',arguments:{handoffId:'handoff-long',detail:'full'}}));
    assert.ok([...handoffFull.handoff.text].length>250,'detail=full returns the complete handoff text');
    assert.match(peerTools.tools.find(row=>row.name==='send_peer_message').description,/忙时.*不打断.*自然空闲.*ask.*tell 达到设定条数后合并唤醒/);
    assert.match(sendTool.description,/忙时.*不打断.*自然空闲.*ask.*tell 达到设定条数后合并唤醒/);
    assert.equal((await peerClient.callTool({name:'cross_harness_peer_history',arguments:{limit:101}})).isError,true,'peer history reads stay bounded');
    read(await peerClient.callTool({name:'cross_harness_peer_send',arguments:{targetTaskId:'gemini-peer',text:'  核对字段  ',replyTo:'message-1',clientRequestId:'peer-1'}}));
    assert.deepEqual(calls.at(-1).body,{childId:'child-a',targetTaskId:'gemini-peer',text:'核对字段',replyTo:'message-1',clientRequestId:'peer-1'},'the gateway receives the injected child and only the declared fields');
    assert.deepEqual(calls.at(-1).headers,{'x-peer-session-proof':'proof-a-fixture'},'peer send carries the same header proof and no proof field in the body');
    assert.equal((await peerClient.callTool({name:'cross_harness_peer_send',arguments:{targetTaskId:'x'.repeat(257),text:'x'}})).isError,true,'peer targets are bounded participant ids: a task uuid, a live session id, or the virtual Gemini peer');
    read(await peerClient.callTool({name:'cross_harness_peer_send',arguments:{targetTaskId:'gemini-peer',text:'伪造身份',childId:'other-child'}}));
    assert.equal(calls.at(-1).body.childId,'child-a','a childId in tool input never replaces the injected sender');
    assert.equal((await peerClient.callTool({name:'cross_harness_peers',arguments:{},_meta:{threadId:'child-b'}})).isError,true,'SDK metadata that disagrees with the injected child must fail closed');
    assert.equal((await peerClient.callTool({name:'cross_harness_list',arguments:{}})).isError,true,'peer-only entry cannot reach the parent task tools');
  }finally{await Promise.all([peerClient.close(),peerServer.close()]);}

  const unboundPeer=createCrossHarnessMcpServer({api,env:{},peerOnly:true});
  const unboundClient=new Client({name:'peer-unbound',version:'1'}),[ubt,ubs]=InMemoryTransport.createLinkedPair();
  await Promise.all([unboundPeer.connect(ubs),unboundClient.connect(ubt)]);
  try{
    const unbound=await unboundClient.callTool({name:'cross_harness_peers',arguments:{}});
    assert.equal(unbound.isError,true,'a harness without the gateway child binding must not send peer messages');
    assert.match(unbound.content[0].text,/没有网关注入的子会话绑定/);
    assert.equal((await unboundClient.callTool({name:'cross_harness_peers',arguments:{},_meta:{threadId:'child-a'}})).isError,true,'SDK metadata alone is not a trusted sender binding');
  }finally{await Promise.all([unboundClient.close(),unboundPeer.close()]);}

  // Claude Desktop launches its own user-level peer-only entry: the desktop
  // host id is the binding and the local proof store mints the session proof.
  const desktopProofHome=mkdtempSync(path.join(tmpdir(),'cmc-mcp-desktop-proof-'));
  const desktopPeer=createCrossHarnessMcpServer({api,env:{CLAUDE_CODE_HOST_SESSION_ID:'local_11111111-2222-4333-8444-555555555555'},peerOnly:true,desktopHost:true,peerProofFile:path.join(desktopProofHome,'cross-harness.sqlite')});
  const desktopClient=new Client({name:'peer-desktop',version:'1'}),[dt,ds]=InMemoryTransport.createLinkedPair();
  await Promise.all([desktopPeer.connect(ds),desktopClient.connect(dt)]);
  try{
    read(await desktopClient.callTool({name:'cross_harness_peers',arguments:{}}));
    const target=calls.findLast(row=>row.pathname.startsWith('/api/cross-harness/peer/targets?'));
    assert.equal(target.pathname,'/api/cross-harness/peer/targets?childId=claude-desktop-11111111-2222-4333-8444-555555555555');
    const proof=target.headers?.['x-peer-session-proof'];
    assert.equal(typeof proof,'string');
    const {PeerProofStore}=await import('../dist/services/peerProofStore.js');
    const verifier=new PeerProofStore(path.join(desktopProofHome,'cross-harness.sqlite'));
    try{assert.equal(verifier.verify('claude-desktop-11111111-2222-4333-8444-555555555555',proof),true);}finally{verifier.close();}
    assert.equal((await desktopClient.callTool({name:'cross_harness_peers',arguments:{},_meta:{threadId:'claude-other'}})).isError,true,'SDK metadata that disagrees with the desktop binding fails closed');
  }finally{await Promise.all([desktopClient.close(),desktopPeer.close()]);rmSync(desktopProofHome,{recursive:true,force:true});}

  // Full-server main/ordinary session (no injected child env): the sender is
  // the host-attested boundParent session, and this MCP process mints its
  // proof host-side through the shared PeerProofStore -- never from a model
  // argument, never exempted by merely naming the session.
  const proofHome=mkdtempSync(path.join(tmpdir(),'cmc-mcp-bound-proof-'));
  const mainPeerServer=createCrossHarnessMcpServer({api,env:{},peerProofFile:path.join(proofHome,'cross-harness.sqlite')});
  const mainPeerClient=new Client({name:'main-peer',version:'1'}),[mpt,mps]=InMemoryTransport.createLinkedPair();
  await Promise.all([mainPeerServer.connect(mps),mainPeerClient.connect(mpt)]);
  try{
    const noMeta=await mainPeerClient.callTool({name:'cross_harness_peer_send',arguments:{targetTaskId:'gemini-peer',text:'无绑定'}});
    assert.equal(noMeta.isError,true,'full-server peer send without a host binding fails closed');
    const sent=await mainPeerClient.callTool({name:'cross_harness_peer_send',arguments:{targetTaskId:'gemini-peer',text:'主会话消息',childId:'spoofed-id',clientRequestId:'main-1'},_meta:{threadId:'main-session-1'}});
    assert.equal(sent.isError,undefined);
    const lastSend=calls.findLast(row=>row.pathname==='/api/cross-harness/peer/send');
    assert.equal(lastSend.pathname,'/api/cross-harness/peer/send');
    assert.equal(lastSend.body.childId,'main-session-1','a model-supplied childId never overrides the bound parent');
    const proof=lastSend.headers?.['x-peer-session-proof'];
    assert.equal(typeof proof,'string');assert(proof.length>=20,'host-side minting attaches a real session proof');
    assert.equal(JSON.stringify(lastSend.body).includes(proof),false,'the proof never rides in the body');
    assert.equal(JSON.stringify(sent).includes(proof),false,'the proof never appears in tool output');
    const {PeerProofStore}=await import('../dist/services/peerProofStore.js');
    const verifier=new PeerProofStore(path.join(proofHome,'cross-harness.sqlite'));
    try{assert.equal(verifier.verify('main-session-1',proof),true,'the minted proof verifies against the shared store the gateway uses');}finally{verifier.close();}
    await mainPeerClient.callTool({name:'cross_harness_peers',arguments:{},_meta:{threadId:'main-session-1'}});
    assert.equal(calls.findLast(row=>row.pathname.startsWith('/api/cross-harness/peer/targets?')).headers['x-peer-session-proof'],proof,'one MCP process keeps one stable bound proof');
    assert.match(calls.findLast(row=>row.pathname.startsWith('/api/cross-harness/peer/targets?')).pathname,/childId=main-session-1/);
  }finally{await Promise.all([mainPeerClient.close(),mainPeerServer.close()]);rmSync(proofHome,{recursive:true,force:true});}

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

  // The real panel host must actually connect to the trusted MCP server with
  // UI approval enabled; an unused option would fail this local loopback check.
  const panelHome=mkdtempSync(path.join(tmpdir(),'cmc-panel-approval-'));
  const panelTaskId=randomUUID(),panelApprovalId='panel-approval';
  let panelApproved=false,panelDecision;
  const panelGateway=createServer(async(req,res)=>{
    const sendJson=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    try{
      if(req.headers.authorization!=='Bearer panel-test-token')return sendJson(401,{error:'unauthorized'});
      const url=new URL(req.url,'http://127.0.0.1');
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=raw?JSON.parse(raw):{};
      if(req.method==='GET'&&url.pathname===`/api/cross-harness/tasks/${panelTaskId}`)return sendJson(200,{task:{id:panelTaskId,parentId:'parent-a',projectPath:'C:/private/project',model:'claude::opus',childId:'panel-child',state:'waiting_approval',createdAt:new Date().toISOString(),rounds:[]}});
      if(req.method==='GET'&&url.pathname==='/api/approvals')return sendJson(200,{approvals:panelApproved?[]:[{id:panelApprovalId,threadId:'panel-child',status:'pending',approvalType:'command',title:'read',detail:'{}'}]});
      if(req.method==='POST'&&url.pathname===`/api/approvals/${panelApprovalId}/resolve`){panelApproved=true;panelDecision=body;return sendJson(200,{ok:true});}
      if(req.method==='POST'&&url.pathname==='/api/cross-harness/tasks/progress')return sendJson(200,{lines:[]});
      return sendJson(404,{error:`Unexpected request ${req.method} ${url.pathname}`});
    }catch(error){return sendJson(400,{error:String(error.message||error)});}
  });
  await new Promise((resolve,reject)=>{panelGateway.once('error',reject);panelGateway.listen(0,'127.0.0.1',resolve);});
  const previousPanelHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=panelHome;
  writeFileSync(path.join(panelHome,'server.json'),JSON.stringify({token:'panel-test-token',port:panelGateway.address().port}));
  const panelHost=await createPanelHost();
  try{
    const created=await (await fetch(panelHost.base+'/views',{method:'POST',headers:{authorization:'Bearer '+panelHost.token,'content-type':'application/json'},body:JSON.stringify({parentId:'parent-a'})})).json();
    const viewUrl=new URL(created.viewUrl),ticket=viewUrl.hash.slice(1);viewUrl.hash='';
    assert.equal((await fetch(viewUrl)).status,200);
    const panelPost=(route,body,cookie)=>fetch(new URL(route,viewUrl),{method:'POST',headers:{origin:panelHost.base,'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)});
    const exchange=await panelPost('connect',{ticket});
    assert.equal(exchange.status,200);
    const cookie=exchange.headers.get('set-cookie').split(';',1)[0];
    const response=await panelPost('call',{name:'cross_harness_approval',arguments:{taskId:panelTaskId,approvalId:panelApprovalId,decision:'accept'}},cookie);
    assert.equal(response.status,200);
    const payload=await response.json();
    assert.equal(payload.isError,undefined,JSON.stringify(payload));
    assert.equal(panelApproved,true,'the real panel connection reaches the gateway approval endpoint');
    assert.deepEqual(panelDecision,{decision:'accept'});
  }finally{
    await panelHost.close();
    if(previousPanelHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousPanelHome;
    await new Promise(resolve=>panelGateway.close(resolve));
    rmSync(panelHome,{recursive:true,force:true});
  }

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
  assert.ok(tools.length>=22,'the packaged stdio server exposes delegation, peer, bus, and Gemini advisor tools');
  assert.equal(tools.some(tool=>tool.name==='cross_harness_approval'),false,'the packaged default stdio entry must not expose UI approval');
  // The batch and ack tool contracts are asserted above against the in-memory
  // server; the packaged bundle is regenerated by the plugin build step.
  for(const name of ['cross_harness_gemini_ready','cross_harness_gemini_start','cross_harness_gemini_status']){
    assert.ok(tools.some(tool=>tool.name===name),`missing ${name}`);
  }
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
  assert.match(startTool?.description,/完成后自动唤醒；等回调时直接结束本轮/);
  const followupTool=tools.find(tool=>tool.name==='cross_harness_followup');
  assert.match(followupTool?.inputSchema?.properties?.text?.description,/只写本轮改动.*验收标准/);
  assert.equal(followupTool?.inputSchema?.properties?.clientRequestId?.type,'string','the packaged followup tool exposes a stable retry handle');
  assert.match(tools.find(tool=>tool.name==='cross_harness_wait')?.description,/依赖子任务结果.*回调/);
  console.log('cross-harness MCP binding, scope, catalog, and lifecycle tools: ok');
}finally{await Promise.all([client.close(),server.close(),approvalClient.close(),approvalServer.close()]);}
