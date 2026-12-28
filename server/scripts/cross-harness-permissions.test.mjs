// Targeted checks for the unified subagent permission layer (Review P2-1/P2-4).
// Catalog dispatch truthfulness, approval scope enforcement, attribution
// annotation, single-decision entry, pending counts, terminal cleanup and the
// opt-in initiating-side MCP injection. Port level only: real end-to-end
// dispatch across harnesses is verified separately.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {AssistantModelCatalog} from '../dist/services/assistantModelCatalog.js';
import {AgentSessions,subagentWriteTargets,subagentWriteBlocked} from '../dist/services/agentSessions.js';
import {subagentMcpServers,subagentMcpEnabled} from '../dist/services/harnessAcp.js';
import {writeRemoteAutoApproval} from '../dist/services/remoteApprovalSettings.js';
import {buildSubagentTaskText,withQuestionChannel} from '../dist/services/subagentPrompt.js';
import {renderSubagentRole} from '../dist/services/subagentRoles.js';

// Keep every shared-state lookup (cross-harness sqlite, server.json) inside a
// throwaway home so the test never reads or writes the real gateway data.
const home=mkdtempSync(path.join(tmpdir(),'cross-harness-permissions-'));
const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME,previousAgentHost=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST;
process.env.CODEX_MOBILE_CONTROL_HOME=home;
process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP='0';
// Deploy scripts export AGENT_HOST=1 into the caller's environment. A test
// process that inherits it runs recoverOrphanApprovals and expires every
// agent- approval the tests create — never run these tests as an agent host.
delete process.env.CODEX_MOBILE_CONTROL_AGENT_HOST;
after(()=>{
  if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
  if(previousAgentHost===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGENT_HOST;else process.env.CODEX_MOBILE_CONTROL_AGENT_HOST=previousAgentHost;
});
const writable=path.join(home,'writable');
const outside=path.join(home,'outside');

function fakeStore(threads=[],sessionUsage=undefined){
  const approvals=[];
  const store={
    threads,approvals,sessionUsage,
    async addApproval(input){const approval={...input,status:'pending',createdAt:new Date().toISOString()};approvals.push(approval);return approval;},
    async resolveApproval(id,decision){
      const approval=approvals.find(item=>item.id===id);
      if(!approval)throw Error('审批不存在');
      if(approval.status!=='pending')throw Error('审批已经处理，请刷新状态');
      approval.status=decision==='accept'?'accepted':'declined';approval.resolvedAt=new Date().toISOString();return approval;
    },
    async expireApproval(id){const approval=approvals.find(item=>item.id===id);if(approval&&approval.status==='pending'){approval.status='expired';approval.resolvedAt=new Date().toISOString();}},
    readAgentMeta(){return {};},
    async readAgentMetaBatch(ids){return new Map(ids.map(id=>[id,store.readAgentMeta(id)]));},
    async upsertThread(thread){return thread;},
  };
  return store;
}
function activeAgent(store,hub=publish=>{}){
  const agents=new AgentSessions(store,{publish:hub},()=>{throw Error('此测试不启动 CLI');});
  return agents;
}

test('catalog models declare real unified dispatch ability',async()=>{
  const external=[['grok','grok::g1'],['deepseek','deepseek::d1'],['hermes','hermes::h1'],['opencode','opencode::o1'],['pi','pi::p1'],['acp','acp::custom-1::m1']];
  const catalog=new AssistantModelCatalog({
    codex:async()=>[],
    external:async()=>({models:external.map(([agent,model])=>({model,displayName:agent})),backends:external.map(([agent])=>({agent,name:agent,installed:true,available:true,reason:''}))}),
    claude:async()=>({models:[{model:'claude::c1',displayName:'claude'}],available:true,reason:''}),
    antigravity:async()=>({models:[{model:'antigravity::gemini-x',displayName:'antigravity'}],available:true,reason:''}),
  });
  const snapshot=await catalog.read();
  const byModel=Object.fromEntries(snapshot.models.map(model=>[model.model,model]));
  assert.equal(byModel['pi::p1'].dispatch.scope,'tool-gate');
  const fullOnly=['acp::custom-1::m1','antigravity::gemini-x'];
  for(const model of fullOnly){
    const dispatch=byModel[model]?.dispatch;
    assert.ok(dispatch,`${model} 缺少 dispatch 能力声明`);
    assert.equal(dispatch.available,true,`${model} 应支持直接派发`);
    assert.equal(dispatch.scope,'full-only');
  }
  for(const model of ['grok::g1','deepseek::d1','hermes::h1','opencode::o1','claude::c1']){
    const dispatch=byModel[model]?.dispatch;
    assert.ok(dispatch,`${model} 缺少 dispatch 能力声明`);
    assert.equal(dispatch.available,true,`${model} 应可派发：${dispatch.reason}`);
    assert.equal(dispatch.reason,'');
  }
});

test('write targets are extracted and enforced against writablePaths',()=>{
  const policy={writablePaths:[writable]};
  assert.deepEqual(subagentWriteTargets({kind:'edit',locations:[{path:'a.txt'},{path:'b/c.txt'}]}),['a.txt','b/c.txt']);
  assert.deepEqual(subagentWriteTargets({title:'Write',rawInput:{file_path:'x.txt',command:'ls'}}),['x.txt']);
  // No policy → nothing is auto-decided by scope.
  assert.equal(subagentWriteBlocked({rawInput:{file_path:outside}},undefined,home),false);
  // Inside scope passes; outside is blocked; readOnly blocks every write.
  assert.equal(subagentWriteBlocked({title:'Write',rawInput:{file_path:path.join(writable,'ok.txt')}},policy,home),false);
  assert.equal(subagentWriteBlocked({title:'Write',rawInput:{file_path:path.join(outside,'x.txt')}},policy,home),true);
  assert.equal(subagentWriteBlocked({title:'Write',rawInput:{file_path:path.join(writable,'ok.txt')}},{readOnly:true},home),true);
  // Relative ACP edit locations resolve against the session cwd; traversal out is blocked.
  assert.equal(subagentWriteBlocked({kind:'edit',locations:[{path:'nested/a.txt'}]},policy,writable),false);
  assert.equal(subagentWriteBlocked({kind:'edit',locations:[{path:'../escape.txt'}]},policy,writable),true);
  // Declared policy without writable grants is read-only.
  assert.equal(subagentWriteBlocked({rawInput:{file_path:path.join(writable,'a')}},{writablePaths:[]},home),true);
  // Read-only tasks still read: non-mutating tool kinds are never blocked by scope.
  assert.equal(subagentWriteBlocked({kind:'read',rawInput:{file_path:path.join(outside,'doc.md')}},{readOnly:true},home),false);
  assert.equal(subagentWriteBlocked({kind:'search',rawInput:{path:outside}},{readOnly:true},home),false);
  // Mutating kinds stay blocked under readOnly.
  assert.equal(subagentWriteBlocked({kind:'edit',locations:[{path:'a.txt'}]},{readOnly:true},home),true);
  // Shell/unknown writes cannot bypass an explicit scope through approval.
  assert.equal(subagentWriteBlocked({title:'Bash',rawInput:{command:'rm -rf x'}},policy,home),true);
});

test('approval requests carry subagent attribution and out-of-scope writes never ask',async()=>{
  const store=fakeStore([{id:'grok-child-1',projectPath:home}]);
  const events=[];
  const agents=activeAgent(store,event=>events.push(event));
  agents.annotateApproval=threadId=>threadId==='grok-child-1'
    ?{rootParentId:'parent-1',parentTaskId:'task-1',roundId:'round-1',policy:{writablePaths:[writable]}}
    :undefined;
  agents.active.set('grok-child-1',{process:{interrupt:async()=>{}},stopped:false,turnId:'turn-1'});

  // Out-of-scope file write: denied outright, no pending approval is created.
  assert.equal(await agents.approve('grok-child-1',{toolCall:{title:'Write',rawInput:{file_path:path.join(outside,'x.txt')}}}),false);
  assert.equal(store.approvals.length,0);
  assert.equal(agents.pendingApprovals('grok-child-1'),0);

  // In-scope write becomes one attributed approval ("哪个子代理请求什么").
  const decision=agents.approve('grok-child-1',{toolCall:{title:'Write',rawInput:{file_path:path.join(writable,'ok.txt')}}});
  await new Promise(resolve=>setTimeout(resolve,20));
  const record=store.approvals.find(item=>item.status==='pending');
  assert.ok(record,'范围内写入应产生待审批记录');
  assert.equal(record.title,'子代理任务 · Write');
  const detail=JSON.parse(record.detail);
  assert.equal(detail.subagent.rootParentId,'parent-1');
  assert.equal(detail.subagent.parentTaskId,'task-1');
  assert.equal(detail.subagent.roundId,'round-1');
  assert.deepEqual(detail.toolCall,{file_path:path.join(writable,'ok.txt')});
  assert.equal(agents.pendingApprovals('grok-child-1'),1);

  // The decision lands exactly once; a repeated allow/deny is rejected.
  await agents.resolveApproval(record.id,'accept');
  assert.equal(await decision,true);
  await assert.rejects(agents.resolveApproval(record.id,'decline'),/审批已失效/);
  assert.equal(agents.pendingApprovals('grok-child-1'),0);
  assert.equal(store.approvals.find(item=>item.id===record.id).status,'accepted');
  assert.ok(events.some(event=>event.type==='approval.requested'&&event.title==='子代理任务 · Write'));
  assert.ok(events.some(event=>event.type==='approval.resolved'&&event.approvalId===record.id&&event.decision==='accept'));

  // Interrupting the turn declines whatever is still pending (no fake todos).
  const pending=agents.approve('grok-child-1',{toolCall:{kind:'read',title:'Read',rawInput:{file_path:path.join(writable,'ok.txt')}}});
  await new Promise(resolve=>setTimeout(resolve,20));
  const second=store.approvals.find(item=>item.status==='pending');
  assert.ok(second);
  await agents.handle({type:'turn.interrupt',threadId:'grok-child-1'});
  assert.equal(await pending,false);
  assert.equal(second.status,'declined');
  assert.equal(agents.pendingApprovals('grok-child-1'),0);
});

test('parent full approval covers hosted subagents without widening read-only scope',async()=>{
  const store=fakeStore([{id:'opencode-auto',projectPath:home}]);
  const agents=activeAgent(store);
  agents.annotateApproval=()=>({parentTaskId:'auto-task',policy:{approval:'full',readOnly:true,writablePaths:[]}});
  agents.active.set('opencode-auto',{stopped:false,turnId:'auto-turn'});
  await writeRemoteAutoApproval(true);
  try{
    assert.equal(await agents.approve('opencode-auto',{toolCall:{toolCallId:'read-1',kind:'read',title:'read',rawInput:{filePath:outside}}}),true);
    assert.equal(store.approvals.length,0);
    assert.equal(await agents.approve('opencode-auto',{toolCall:{toolCallId:'edit-1',kind:'edit',locations:[{path:'a.txt'}]}}),false);
    assert.equal(await agents.approve('opencode-auto',{toolCall:{toolCallId:'bash-1',kind:'execute',title:'bash',rawInput:{command:'mock'}}}),false);
    assert.equal(store.approvals.length,0);
    const question=agents.askQuestions('opencode-auto',{questions:[{question:'Which result should be kept?'}]});
    await new Promise(resolve=>setTimeout(resolve,10));
    const pending=store.approvals.find(row=>row.status==='pending');
    assert.equal(pending.approvalType,'question','automatic tool approval must not invent a user answer');
    await agents.resolveApproval(pending.id,'decline');
    assert.equal(await question,null);
  }finally{await writeRemoteAutoApproval(false);await agents.close();}
});

test('desktop automatic approval never overrides a delegated parent ask policy',async()=>{
  const store=fakeStore([{id:'opencode-parent-ask',projectPath:home}]);
  const agents=activeAgent(store);
  agents.annotateApproval=()=>({policy:{approval:'ask',readOnly:true,writablePaths:[]}});
  agents.active.set('opencode-parent-ask',{stopped:false,turnId:'parent-ask-turn'});
  await writeRemoteAutoApproval(true);
  try{
    const decision=agents.approve('opencode-parent-ask',{toolCall:{kind:'read',title:'read',rawInput:{filePath:outside}}});
    await new Promise(resolve=>setTimeout(resolve,10));
    const pending=store.approvals.find(row=>row.status==='pending');
    assert.ok(pending,'parent ask remains actionable even while the desktop switch is enabled');
    await agents.resolveApproval(pending.id,'decline');assert.equal(await decision,false);
  }finally{await writeRemoteAutoApproval(false);await agents.close();}
});

test('automatic task policy recognizes read tools from ACP title as well as kind',async()=>{
  const store=fakeStore([{id:'opencode-auto-title',projectPath:home}]);
  const agents=activeAgent(store);
  agents.annotateApproval=()=>({policy:{approval:'auto',readOnly:true,writablePaths:[]}});
  agents.active.set('opencode-auto-title',{stopped:false,turnId:'auto-turn'});
  try{
    assert.equal(await agents.approve('opencode-auto-title',{toolCall:{toolCallId:'read-2',kind:'other',title:'read',rawInput:{filePath:outside}}}),true);
    assert.equal(store.approvals.length,0);
  }finally{await agents.close();}
});

test('agent-host fallback resolves attribution and policy from shared state',async()=>{
  // The gateway wiring is unavailable inside the agent-host process, so the
  // fallback reads session_usage_relations plus a read-only cross-harness db.
  const db=new DatabaseSync(path.join(home,'cross-harness.sqlite'));
  db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,childId TEXT UNIQUE,createdAt TEXT NOT NULL,hidden INTEGER NOT NULL DEFAULT 0,accessMode TEXT NOT NULL DEFAULT 'write',writablePaths TEXT,taskPolicy TEXT);
    CREATE TABLE rounds(id TEXT PRIMARY KEY,taskId TEXT NOT NULL,requestId TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,createdAt TEXT NOT NULL,localError TEXT,localState TEXT);`);
  db.prepare('INSERT INTO tasks(id,parentId,projectPath,model,childId,createdAt,accessMode,writablePaths) VALUES(?,?,?,?,?,?,?,?)')
    .run('task-9','parent-root',home,'claude::c1','claude-child-9',new Date().toISOString(),'write',JSON.stringify([writable]));
  db.prepare('INSERT INTO tasks(id,parentId,projectPath,model,childId,createdAt,accessMode) VALUES(?,?,?,?,?,?,?)')
    .run('task-10','parent-root',home,'claude::c1','claude-child-10',new Date().toISOString(),'read');
  db.prepare('INSERT INTO rounds(id,taskId,requestId,fingerprint,createdAt) VALUES(?,?,?,?,?)').run('round-9','task-9','req-9','digest',new Date().toISOString());
  db.close();

  const store=fakeStore([{id:'claude-child-9',projectPath:home}],{ancestors:threadId=>threadId==='claude-child-9'?['mid-9','parent-root']:[]});
  const events=[];
  const agents=activeAgent(store,event=>events.push(event));
  agents.active.set('claude-child-9',{process:{interrupt:async()=>{}},stopped:false,turnId:'turn-9'});

  // Out-of-scope write denied via the fallback policy; in-scope write annotated.
  assert.equal(await agents.approve('claude-child-9',{toolCall:{title:'Edit',rawInput:{file_path:path.join(outside,'x.txt')}}}),false);
  const decision=agents.approve('claude-child-9',{toolCall:{title:'Edit',rawInput:{file_path:path.join(writable,'y.txt')}}});
  await new Promise(resolve=>setTimeout(resolve,20));
  const record=store.approvals.find(item=>item.status==='pending');
  assert.ok(record);
  const detail=JSON.parse(record.detail);
  assert.equal(detail.subagent.rootParentId,'parent-root');
  assert.equal(detail.subagent.parentTaskId,'task-9');
  assert.equal(detail.subagent.roundId,'round-9');
  await agents.resolveApproval(record.id,'decline');
  assert.equal(await decision,false);
  await agents.close();
});

test('read-only fallback derives from the real accessMode column',async()=>{
  const writable=path.join(home,'allowed');
  const db=new DatabaseSync(path.join(home,'cross-harness.sqlite'));
  db.prepare('INSERT OR REPLACE INTO tasks(id,parentId,projectPath,model,childId,createdAt,accessMode) VALUES(?,?,?,?,?,?,?)').run('task-ro','parent-root',home,'claude::c1','claude-child-ro',new Date().toISOString(),'read');
  db.close();
  const store=fakeStore([{id:'claude-child-ro',projectPath:home}],{ancestors:()=>['parent-root']});
  const agents=activeAgent(store,()=>{});
  agents.active.set('claude-child-ro',{process:{interrupt:async()=>{}},stopped:false,turnId:'t'});
  // accessMode='read' blocks writes outright...
  assert.equal(await agents.approve('claude-child-ro',{toolCall:{kind:'edit',locations:[{path:'a.txt'}]}}),false);
  // ...while read-kind tools keep working (fall through to the normal ask chain).
  const asked=agents.approve('claude-child-ro',{toolCall:{kind:'read',rawInput:{file_path:path.join(home,'doc.md')}}});
  await new Promise(resolve=>setTimeout(resolve,20));
  const record=store.approvals.find(item=>item.status==='pending');
  assert.ok(record,'read tool on a read-only task still asks instead of being auto-denied');
  await agents.resolveApproval(record.id,'decline');
  assert.equal(await asked,false);
  await agents.close();
});

test('current task permission overrides stale stream metadata and remains scope restricted',async()=>{
  const db=new DatabaseSync(path.join(home,'cross-harness.sqlite'));
  const full={version:1,approval:'full',source:'explicit-user-full-access',readOnly:false,writablePaths:null};
  db.prepare('INSERT INTO tasks(id,parentId,projectPath,model,childId,createdAt,accessMode,taskPolicy) VALUES(?,?,?,?,?,?,?,?)').run('task-live','parent-root',home,'opencode::o1','opencode-live',new Date().toISOString(),'write',JSON.stringify(full));
  const store=fakeStore([{id:'opencode-live',projectPath:home}]);
  store.readAgentMeta=()=>({permission:'ask',subagentPolicy:{...full,approval:'ask',source:'old-launch-snapshot'}});
  const agents=activeAgent(store,()=>{});
  agents.active.set('opencode-live',{process:{},stopped:false,turnId:'live'});
  try{
    assert.equal(await agents.approve('opencode-live',{toolCall:{toolCallId:'one',kind:'execute',rawInput:{command:'node -v'}}}),true);
    assert.equal(await agents.approve('opencode-live',{toolCall:{toolCallId:'two',kind:'edit',locations:[{path:'x.ts'}]}}),true);
    const settings=await agents.settings('opencode-live');
    assert.equal(store.approvals.length,0);assert.equal(settings.permission,'full');
    assert.equal(settings.subagentPolicy.source,'explicit-user-full-access');
    db.prepare('UPDATE tasks SET taskPolicy=? WHERE id=?').run(JSON.stringify({...full,readOnly:true,writablePaths:[]}), 'task-live');
    assert.equal(await agents.approve('opencode-live',{toolCall:{toolCallId:'three',kind:'edit',locations:[{path:'x.ts'}]}}),false);
    assert.equal(store.approvals.length,0);
  }finally{await agents.close();db.close();}
});

test('initiating-side MCP injection stays off unless explicitly enabled',()=>{
  // Default and explicit-off: no MCP server reaches session/new|load.
  assert.equal(subagentMcpEnabled(),false);
  assert.deepEqual(subagentMcpServers('grok-thread-1'),[]);
  // server.json crossHarnessMcp:true opts in; the entry binds the trusted thread id.
  writeFileSync(path.join(home,'server.json'),JSON.stringify({crossHarnessMcp:true}));
  assert.equal(subagentMcpEnabled(),true);
  const [server]=subagentMcpServers('grok-thread-1');
  assert.equal(server.name,'codex-mobile-control-subagents');
  assert.equal(path.basename(server.command),process.platform==='win32'?'cmc-mcp-stdio.exe':'cmc-mcp-stdio');
  assert.deepEqual(server.args,[process.execPath,'--gateway']);
  assert.deepEqual(server.env,[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:'grok-thread-1'}]);
  // Without a trusted parent thread identity nothing is injected.
  assert.deepEqual(subagentMcpServers(undefined),[]);
  // The environment switch works without server.json.
  writeFileSync(path.join(home,'server.json'),JSON.stringify({}));
  assert.equal(subagentMcpEnabled(),false);
  process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP='1';
  assert.equal(subagentMcpEnabled(),true);
  assert.equal(subagentMcpServers('deepseek-thread-2').length,1);
  process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP='0';
  assert.equal(subagentMcpEnabled(),false);
});

test('subagent task text states the real scope and keeps the task verbatim',()=>{
  const taskText='修复 build 脚本并汇报结果';
  const scoped=buildSubagentTaskText({round:'create',taskText,projectPath:home,policy:{version:1,approval:'ask',source:'test',readOnly:false,writablePaths:[writable]},roleContext:'角色：审阅者'});
  assert.ok(scoped.includes(`项目目录：${home}`),'create context carries the real project path');
  assert.ok(scoped.includes('逐项审批'),'ask policy is described as per-item approval');
  assert.ok(scoped.includes(writable),'writable paths are stated as facts');
  assert.ok(scoped.includes('父会话实际授予'),'the policy is stated as the effective authorization');
  assert.ok(scoped.includes('部署、重启或发布须有父任务明确授权'),'deploy/restart limits preserve explicitly authorized work');
  assert.ok(scoped.includes('角色：审阅者'),'role context is kept');
  assert.ok(scoped.endsWith(`本轮任务：\n${taskText}`),'the task text stays verbatim at the end');
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(scoped),'no timestamps injected into the prompt');

  const full=buildSubagentTaskText({round:'create',taskText,projectPath:home,policy:{version:1,approval:'full',source:'test',readOnly:false,writablePaths:null},roleContext:null});
  assert.ok(full.includes('无需再次确认'),'full access is described without re-asking for ordinary reads/writes');
  assert.ok(full.includes('按本任务授权执行'),'unrestricted scope is not falsely narrowed to the project directory');
  assert.ok(!full.includes('只读'),'full context must not claim read-only restrictions');
  assert.ok(!full.includes('AGENTS.md'),'the wrapper does not direct a search for repository rules');

  const followup={round:'followup',taskText,projectPath:home,policy:{version:1,approval:'full',source:'test',readOnly:true,writablePaths:[]}};
  const narrow=buildSubagentTaskText(followup);
  assert.ok(narrow.startsWith('继续同一子任务：以本轮权限为准。'),'followup keeps a fixed short prefix');
  assert.ok(narrow.includes('以本轮权限为准'),'followup uses current authority');
  assert.ok(narrow.includes('只读'),'narrowed read-only round states the restriction');
  assert.ok(!buildSubagentTaskText({...followup,roleContext:'角色：审阅者',parentContext:'旧交接'}).includes('角色：审阅者'),'normal followup relies on the existing conversation');
  const recovery=buildSubagentTaskText({...followup,restore:true,roleContext:'角色：审阅者'});
  assert.ok(recovery.includes('角色：审阅者'),'a recovery can restore the selected role context');
  assert.equal(scoped.split('\n\n')[0],full.split('\n\n')[0]);
  assert.equal(scoped.split('\n\n')[0],recovery.split('\n\n')[0]);
  const native=withQuestionChannel(scoped,'zcode',false,false);
  assert.equal(native.split('\n\n')[0],scoped.split('\n\n')[0]);
  assert.ok(native.includes('[ask_parent]'));
  assert.ok(withQuestionChannel(recovery,'pi',false,false).includes('cross_harness_ask_parent'));
  assert.ok(!withQuestionChannel(recovery,'zcode',true,false).includes('[ask_parent]'));
  assert.equal(withQuestionChannel(narrow,'zcode',false,false),narrow);
  for(const section of ['只做分工，不再委派','保留其他人的改动','验证：实际检查及结果','未验：缺口或阻塞','进展：','已授权的批次/工作流/Peer']){
    assert.ok(!narrow.includes(section),'a completed turn already has the common collaboration rules');
    assert.ok(buildSubagentTaskText({...followup,restore:true}).includes(section),'recovery restores the original collaboration rules');
  }
  assert.ok(narrow.endsWith(`本轮任务：\n${taskText}`),'followup also keeps the task verbatim');
});

test('renderSubagentRole passes name and notes as model-config reference only',()=>{
  const base={id:'reviewer',name:'审阅者',model:'claude::c1'};
  assert.equal(renderSubagentRole({...base,instructions:'审阅代码变更'}),'角色：审阅者\n审阅代码变更');
  const withNotes=renderSubagentRole({...base,notes:'  偏好简短输出  '});
  assert.ok(withNotes.includes('模型配置：审阅者'),'notes-only configuration is presented as model config, not a role');
  assert.ok(!withNotes.includes('角色：'),'notes-only must not be framed as a role');
  assert.ok(withNotes.includes('用途备注'),'notes content is passed');
  assert.ok(withNotes.includes('偏好简短输出'),'notes content is passed');
  const instructed=renderSubagentRole({...base,instructions:'审阅',notes:'偏短输出'});
  assert.ok(instructed.startsWith('角色：审阅者\n审阅'),'instructions keep the role framing');
  assert.ok(instructed.includes('模型配置（审阅者）用途备注'),'notes accompany instructions as config hints');
  const withSkills=renderSubagentRole({...base,notes:'n',skills:[{name:'debug',content:'步骤'}]});
  assert.ok(withSkills.includes('本任务选择的技能')&&withSkills.includes('### debug'));
  assert.equal(renderSubagentRole(base),'','an empty role renders no invented context');
});

test.after(async()=>{
  // The read-only cross-harness sqlite handle must be released before removal.
  await new Promise(resolve=>setTimeout(resolve,50));
  try{rmSync(home,{recursive:true,force:true});}catch{/* Windows may hold the temp dir briefly */}
});
