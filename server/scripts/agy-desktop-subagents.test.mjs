import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const PARENT='11111111-1111-4111-8111-111111111111';
const CHILD='22222222-2222-4222-8222-222222222222';
const GRANDCHILD='66666666-6666-4666-8666-666666666666';
const ORPHAN='33333333-3333-4333-8333-333333333333';
const SELF_PARENT='77777777-7777-4777-8777-777777777777';
const LOSER='44444444-4444-4444-8444-444444444444';
const CLI_ROW='55555555-5555-4555-8555-555555555555';

// Minimal protobuf writer for the step_payload shapes conversationEvents reads:
// step 15 body (field 20) carries text (1) and tool calls (7: callId 1, name 2, params 3);
// the header (field 5) carries created (1) / completed (8) timestamps.
function varint(value){
  let n=BigInt(value);const out=[];
  do{let byte=Number(n&127n);n>>=7n;if(n)byte|=128;out.push(byte);}while(n>0n);
  return Buffer.from(out);
}
const fieldBytes=(num,data)=>{const buf=Buffer.isBuffer(data)?data:Buffer.from(data,'utf8');return Buffer.concat([varint((num<<3)|2),varint(buf.length),buf]);};
const fieldVarint=(num,value)=>Buffer.concat([varint((num<<3)|0),varint(value)]);
const strField=(num,text)=>fieldBytes(num,text);
const timestampBuf=sec=>Buffer.concat([fieldVarint(1,sec),fieldVarint(2,0)]);
const stepHeader=(created,completed)=>Buffer.concat([fieldBytes(1,timestampBuf(created)),fieldBytes(8,timestampBuf(completed))]);
const toolCall=(callId,name,params)=>Buffer.concat([strField(1,callId),strField(2,name),strField(3,params)]);
function agentStepPayload(tools){
  const created=1767225600,completed=1767225660;
  const body=Buffer.concat([strField(1,'处理中'),...tools.map(tool=>fieldBytes(7,tool))]);
  return Buffer.concat([fieldBytes(20,body),fieldBytes(5,stepHeader(created,completed))]);
}
function userStepPayload(text){
  const created=1767225540,completed=1767225550;
  const input=strField(2,text);
  return Buffer.concat([fieldBytes(19,input),fieldBytes(5,stepHeader(created,completed))]);
}

const paramsStart=JSON.stringify({Arguments:{model:'pi::fixture',text:'审查构建脚本并给出结论'},ServerName:'cmc-gateway-subagents_cmc',ToolName:'cross_harness_start'});
const paramsWait=JSON.stringify({Arguments:{taskId:'task-123'},ServerName:'cmc-gateway-subagents_cmc',ToolName:'cross_harness_wait'});
const paramsFollowup=JSON.stringify({toolName:'cross_harness_followup',arguments:JSON.stringify({text:'再跑一遍测试'})});
const paramsGeneric=JSON.stringify({Arguments:{query:'天气'},ServerName:'weather',ToolName:'web_search'});
const paramsInvoke=JSON.stringify({Prompt:'独立复查任务'});
const paramsBatch=JSON.stringify({Arguments:{clientRequestId:'batch-1',text:'三项并行审查'},ServerName:'cmc',ToolName:'cross_harness_batch_start'});
const paramsAck=JSON.stringify({Arguments:{receiptId:'receipt-1'},ServerName:'cmc',ToolName:'cross_harness_ack'});
const paramsStatus=JSON.stringify({Arguments:{taskId:'task-123'},ServerName:'cmc',ToolName:'cross_harness_status'});
const paramsPeerSend=JSON.stringify({Arguments:{targetTaskId:'peer-1',text:'你好'},ServerName:'cmc',ToolName:'cross_harness_peer_send'});
const paramsSendPeer=JSON.stringify({Arguments:{text:'你好'},ServerName:'cmc',ToolName:'send_peer_message'});
const paramsEdit=JSON.stringify({Arguments:{CodeContent:'# 报告',TargetFile:'F:/repo/src/report.md'},ServerName:'local',ToolName:'write_to_file'});
const paramsWrite=JSON.stringify({Arguments:{content:'hello',file_path:'F:/repo/out/result.md'},ServerName:'codex-office',ToolName:'write'});
const paramsCommand=JSON.stringify({Arguments:{CommandLine:'npm run typecheck',Cwd:'F:/repo'},ServerName:'local',ToolName:'run_command'});
const paramsUnknown=JSON.stringify({Arguments:{file_path:'F:/repo/src/x.ts'},ServerName:'misc',ToolName:'some_unknown_tool'});

test('AGY desktop surfaces native subagents under their parent and reads call_mcp_tool subagent calls',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agy-desktop-subagents-'));
  const previousUserProfile=process.env.USERPROFILE;
  try{
    process.env.USERPROFILE=home;
    const root=path.join(home,'.gemini','antigravity');
    const conversations=path.join(root,'conversations');
    fs.mkdirSync(conversations,{recursive:true});
    fs.mkdirSync(path.join(home,'.gemini','antigravity-cli','conversations'),{recursive:true});

    const summaries=new DatabaseSync(path.join(root,'conversation_summaries.db'));
    summaries.exec(`CREATE TABLE conversation_summaries(
      conversation_id TEXT PRIMARY KEY,title TEXT NOT NULL DEFAULT '',preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,last_modified_time TEXT NOT NULL DEFAULT '',last_user_input_time TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT '',source TEXT NOT NULL DEFAULT '',
      killed INTEGER NOT NULL DEFAULT 0,not_fully_idle INTEGER NOT NULL DEFAULT 0,
      winning_conversation_id TEXT NOT NULL DEFAULT '',nesting_depth INTEGER NOT NULL DEFAULT 0,
      parent_conversation_id TEXT NOT NULL DEFAULT '')`);
    const insert=summaries.prepare(`INSERT INTO conversation_summaries
      (conversation_id,title,preview,step_count,last_modified_time,last_user_input_time,workspace_uris,status,source,killed,not_fully_idle,winning_conversation_id,nesting_depth,parent_conversation_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const row=(id,over={})=>{
      const v={title:'',preview:'',step_count:1,last_modified_time:'2026-01-01 10:00:00+00:00',last_user_input_time:'',workspace_uris:'[]',status:'',source:'',killed:0,not_fully_idle:0,winning_conversation_id:'',nesting_depth:0,parent_conversation_id:'',...over};
      insert.run(id,v.title,v.preview,v.step_count,v.last_modified_time,v.last_user_input_time,v.workspace_uris,v.status,v.source,v.killed,v.not_fully_idle,v.winning_conversation_id,v.nesting_depth,v.parent_conversation_id);
    };
    row(PARENT,{title:'父会话主线',winning_conversation_id:PARENT,last_modified_time:'2026-01-03 10:00:00+00:00'});
    row(CHILD,{title:'  子代理审查任务  ',nesting_depth:1,parent_conversation_id:PARENT,last_modified_time:'2026-01-03 11:00:00+00:00'});
    row(GRANDCHILD,{preview:'孙代任务预览',nesting_depth:2,parent_conversation_id:CHILD,last_modified_time:'2026-01-03 12:00:00+00:00'});
    row(ORPHAN,{title:'无归属深层碎片',nesting_depth:2,parent_conversation_id:'',last_modified_time:'2026-01-03 13:00:00+00:00'});
    row(SELF_PARENT,{title:'父指向自身的碎片',nesting_depth:1,parent_conversation_id:SELF_PARENT,last_modified_time:'2026-01-03 14:00:00+00:00'});
    row(LOSER,{title:'被覆盖的分支',nesting_depth:0,parent_conversation_id:'',winning_conversation_id:PARENT,last_modified_time:'2026-01-03 15:00:00+00:00'});
    row(CLI_ROW,{title:'CLI 来源行',source:'CORTEX_TRAJECTORY_SOURCE_CLI',last_modified_time:'2026-01-03 16:00:00+00:00'});
    summaries.close();

    for(const id of [PARENT,CHILD,GRANDCHILD,ORPHAN,SELF_PARENT,LOSER,CLI_ROW]){
      const db=new DatabaseSync(path.join(conversations,id+'.db'));
      db.exec('CREATE TABLE steps(idx INTEGER,step_type INTEGER,status INTEGER,step_payload BLOB)');
      if(id===PARENT){
        const insertStep=db.prepare('INSERT INTO steps(idx,step_type,status,step_payload) VALUES (?,?,0,?)');
        insertStep.run(1,14,userStepPayload('开始处理'));
        insertStep.run(2,15,agentStepPayload([
          toolCall('call-start','call_mcp_tool',paramsStart),
          toolCall('call-wait','call_mcp_tool',paramsWait),
          toolCall('call-follow','call_mcp_tool',paramsFollowup),
          toolCall('call-generic','call_mcp_tool',paramsGeneric),
          toolCall('call-batch','call_mcp_tool',paramsBatch),
          toolCall('call-ack','call_mcp_tool',paramsAck),
          toolCall('call-status','call_mcp_tool',paramsStatus),
          toolCall('call-peer','call_mcp_tool',paramsPeerSend),
          toolCall('call-send-peer','call_mcp_tool',paramsSendPeer),
          toolCall('call-edit','call_mcp_tool',paramsEdit),
          toolCall('call-write','call_mcp_tool',paramsWrite),
          toolCall('call-command','call_mcp_tool',paramsCommand),
          toolCall('call-unknown','call_mcp_tool',paramsUnknown),
          toolCall('call-invoke','invoke_subagent',paramsInvoke),
        ]));
      }
      db.close();
    }

    const {AgyDesktopSessions}=await import('../src/services/agyDesktopSessions.ts');
    const {agentUpdates}=await import('../src/services/agentProtocol.ts');
    const {subagentSidebarPage}=await import('../src/services/subagentThreads.ts');
    const sessions=new AgyDesktopSessions();
    const listed=await sessions.listAsync(true);
    const byId=new Map(listed.map(session=>[session.thread.id,session]));

    // Parents, valid children and grandchildren surface; orphans, the losing
    // winning-branch, and CLI-source rows do not leak as ordinary roots.
    assert.deepEqual([...byId.keys()].sort(),[
      'antigravity-'+CHILD,'antigravity-'+GRANDCHILD,'antigravity-'+PARENT,
    ].sort());
    assert.equal(byId.get('antigravity-'+PARENT).thread.subagent,undefined);
    assert.deepEqual(byId.get('antigravity-'+CHILD).thread.subagent,{
      parentThreadId:'antigravity-'+PARENT,role:'原生子代理',nickname:'',task:'子代理审查任务',
    });
    assert.deepEqual(byId.get('antigravity-'+GRANDCHILD).thread.subagent,{
      parentThreadId:'antigravity-'+CHILD,role:'原生子代理',nickname:'',task:'孙代任务预览',
    });
    // The sidebar nests the child in the parent's family instead of paging it
    // as a separate root.
    const family=subagentSidebarPage([byId.get('antigravity-'+PARENT).thread,byId.get('antigravity-'+CHILD).thread],1,()=>false);
    assert.equal(family.rows.length,2);
    assert.equal(family.hasMore,false);

    // Deletion/mirror bookkeeping stays consistent: rows still in the
    // summaries index are never "confirmed deleted", but orphans (listed in
    // summaryIds, absent from desktopIds) read as unavailable mirrors.
    assert.equal(sessions.isConfirmedDeleted('antigravity-'+ORPHAN),false);
    assert.equal(sessions.isConfirmedDeleted('antigravity-'+CHILD),false);
    assert.equal(sessions.isUnavailableMirror('antigravity-'+ORPHAN),true);
    assert.equal(sessions.isUnavailableMirror('antigravity-'+CHILD),false);

    assert.ok(await sessions.summaryAsync('antigravity-'+CHILD));
    assert.equal(await sessions.summaryAsync('antigravity-'+ORPHAN),null);
    assert.equal(await sessions.summaryAsync('antigravity-'+SELF_PARENT),null);
    assert.equal(await sessions.summaryAsync('antigravity-'+LOSER),null);

    const childRead=(await sessions.readAsync('antigravity-'+CHILD));
    assert.equal(childRead.thread.subagent.parentThreadId,'antigravity-'+PARENT);
    assert.equal(childRead.thread.subagent.task,'子代理审查任务');
    assert.equal((await sessions.readAsync('antigravity-'+ORPHAN)),null);
    assert.equal((await sessions.readAsync('antigravity-'+SELF_PARENT)),null);
    assert.equal((await sessions.readAsync('antigravity-'+LOSER)),null);
    assert.equal((await sessions.readAsync('antigravity-'+CLI_ROW)),null);

    const parentRead=(await sessions.readAsync('antigravity-'+PARENT));
    assert.equal(parentRead.thread.subagent,undefined);
    const started=parentRead.events.filter(event=>event.type==='tool.started');
    const start=started.find(event=>event.toolName==='call_mcp_tool'&&event.detail===paramsStart);
    assert.ok(start,'cross_harness_start via call_mcp_tool must be emitted');
    assert.equal(start.subagent,true);
    assert.equal(start.title,'派发子代理 · fixture');
    const wait=started.find(event=>event.detail===paramsWait);
    assert.equal(wait.subagent,true);
    assert.equal(wait.title,'等待子代理返回 · task-123');
    const followup=started.find(event=>event.detail===paramsFollowup);
    assert.equal(followup.subagent,true);
    assert.equal(followup.title,'向子代理追问 · 再跑一遍测试');
    const generic=started.find(event=>event.detail===paramsGeneric);
    assert.equal(generic.title,'MCP · web_search · 天气');
    assert.ok(!generic.subagent);
    const invoke=started.find(event=>event.toolName==='invoke_subagent');
    assert.equal(invoke.subagent,true);
    assert.match(invoke.title,/调用子代理/);
    const completed=parentRead.events.filter(event=>event.type==='tool.completed');
    assert.equal(completed.find(event=>event.title===start.title)?.subagent,true);
    // Desktop and the AGY CLI stream share unpackCallMcpTool/mcpToolTitle and
    // editedFilePaths, so the same call_mcp_tool params must title, flag and
    // list files identically on both paths. The CLI update carries no
    // subagent flag, so that expectation is stated per case here.
    const cliTool=raw=>agentUpdates('antigravity',{event:'step_update',step_update:{step_index:1,state:'RUNNING',step_type:'tool',tool_info:{parameters:JSON.parse(raw)},tool_name:'call_mcp_tool'}}).find(update=>update.kind==='tool');
    const alignment=[
      [paramsStart,true],[paramsWait,true],[paramsFollowup,true],[paramsGeneric,false],
      [paramsBatch,true],[paramsAck,true],[paramsStatus,true],[paramsPeerSend,true],[paramsSendPeer,true],
      [paramsEdit,false],[paramsWrite,false],[paramsCommand,false],[paramsUnknown,false],
    ];
    for(const [raw,subagent] of alignment){
      const desktop=started.find(event=>event.detail===raw);
      assert.ok(desktop,`missing desktop call_mcp_tool event for ${raw}`);
      const cli=cliTool(raw);
      assert.equal(desktop.title,cli.name,`desktop/CLI title mismatch for ${raw}`);
      assert.deepEqual(desktop.files??[],cli.files??[],`desktop/CLI files mismatch for ${raw}`);
      assert.equal(desktop.subagent??false,subagent,`subagent mismatch for ${raw}`);
      const done=completed.find(event=>event.title===desktop.title);
      assert.ok(done,`missing desktop completion for ${raw}`);
      assert.equal(done.subagent??false,subagent,`completed subagent mismatch for ${raw}`);
      assert.deepEqual(done.files??[],cli.files??[],`completed files mismatch for ${raw}`);
    }
  }finally{
    if(previousUserProfile===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previousUserProfile;
    fs.rmSync(home,{recursive:true,force:true});
  }
});

function makeDesktopFixtureHome(){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agy-desktop-batchd-'));
  const root=path.join(home,'.gemini','antigravity');
  const conversations=path.join(root,'conversations');
  fs.mkdirSync(conversations,{recursive:true});
  fs.mkdirSync(path.join(home,'.gemini','antigravity-cli','conversations'),{recursive:true});
  const summaries=new DatabaseSync(path.join(root,'conversation_summaries.db'));
  summaries.exec(`CREATE TABLE conversation_summaries(
    conversation_id TEXT PRIMARY KEY,title TEXT NOT NULL DEFAULT '',preview TEXT NOT NULL DEFAULT '',
    step_count INTEGER NOT NULL DEFAULT 0,last_modified_time TEXT NOT NULL DEFAULT '',last_user_input_time TEXT NOT NULL DEFAULT '',
    workspace_uris TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT '',source TEXT NOT NULL DEFAULT '',
    killed INTEGER NOT NULL DEFAULT 0,not_fully_idle INTEGER NOT NULL DEFAULT 0,
    winning_conversation_id TEXT NOT NULL DEFAULT '',nesting_depth INTEGER NOT NULL DEFAULT 0,
    parent_conversation_id TEXT NOT NULL DEFAULT '')`);
  const insert=summaries.prepare(`INSERT INTO conversation_summaries
    (conversation_id,title,preview,step_count,last_modified_time,last_user_input_time,workspace_uris,status,source,killed,not_fully_idle,winning_conversation_id,nesting_depth,parent_conversation_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const row=(id,over={})=>{
    const v={title:'',preview:'',status:'',nesting_depth:0,parent_conversation_id:'',...over};
    insert.run(id,v.title,v.preview,1,'2026-01-03 10:00:00+00:00','', '[]',v.status,'',0,0,'',v.nesting_depth,v.parent_conversation_id);
  };
  const conversation=(id,fill)=>{
    const db=new DatabaseSync(path.join(conversations,id+'.db'));
    db.exec('CREATE TABLE steps(idx INTEGER,step_type INTEGER,status INTEGER,step_payload BLOB)');
    fill?.(db);
    db.close();
  };
  return {home,summaries,row,conversation};
}

test('AGY desktop parent stays running while a native descendant runs and converges when it finishes',async assertionDone=>{
  const fixture=makeDesktopFixtureHome();
  const previousUserProfile=process.env.USERPROFILE;
  try{
    process.env.USERPROFILE=fixture.home;
    fixture.row(PARENT,{title:'父会话'});
    fixture.row(CHILD,{title:'子代理',nesting_depth:1,parent_conversation_id:PARENT});
    fixture.row(GRANDCHILD,{title:'孙代',nesting_depth:2,parent_conversation_id:CHILD,status:'RUNNING'});
    for(const id of [PARENT,CHILD,GRANDCHILD])fixture.conversation(id);
    fixture.summaries.close();
    const {AgyDesktopSessions,effectiveAgyDesktopStatuses}=await import('../src/services/agyDesktopSessions.ts');
    // Pure propagation: the running grandchild holds child and parent running.
    const effective=effectiveAgyDesktopStatuses([
      {conversation_id:PARENT,status:'',killed:0,not_fully_idle:0,nesting_depth:0,parent_conversation_id:''},
      {conversation_id:CHILD,status:'',killed:0,not_fully_idle:0,nesting_depth:1,parent_conversation_id:PARENT},
      {conversation_id:GRANDCHILD,status:'RUNNING',killed:0,not_fully_idle:0,nesting_depth:2,parent_conversation_id:CHILD},
    ]);
    assert.equal(effective.get(PARENT),'running');
    assert.equal(effective.get(CHILD),'running');
    assert.equal(effective.get(GRANDCHILD),'running');
    const sessions=new AgyDesktopSessions();
    const byId=new Map((await sessions.listAsync(true)).map(session=>[session.thread.id,session.thread]));
    assert.equal(byId.get('antigravity-'+PARENT).status,'running');
    assert.equal(byId.get('antigravity-'+CHILD).status,'running');
    assert.equal((await sessions.summaryAsync('antigravity-'+PARENT)).status,'running');
    assert.equal((await sessions.summaryAsync('antigravity-'+CHILD)).status,'running');
    assert.equal((await sessions.readAsync('antigravity-'+PARENT)).thread.status,'running');
    // Every descendant converges: the family returns to idle.
    const db=new DatabaseSync(path.join(fixture.home,'.gemini','antigravity','conversation_summaries.db'));
    db.prepare('UPDATE conversation_summaries SET status=? WHERE conversation_id=?').run('',GRANDCHILD);
    db.close();
    const converged=new AgyDesktopSessions();
    assert.equal((await converged.listAsync(true)).find(session=>session.thread.id==='antigravity-'+PARENT).thread.status,'idle');
    assert.equal((await converged.summaryAsync('antigravity-'+PARENT)).status,'idle');
    assert.equal((await converged.readAsync('antigravity-'+PARENT)).thread.status,'idle');
  }finally{
    if(previousUserProfile===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previousUserProfile;
    fs.rmSync(fixture.home,{recursive:true,force:true});
  }
});

test('AGY desktop unfinished native subagent step keeps the last turn running until it converges',async()=>{
  const fixture=makeDesktopFixtureHome();
  const previousUserProfile=process.env.USERPROFILE;
  try{
    process.env.USERPROFILE=fixture.home;
    fixture.row(PARENT,{title:'Swarm 父会话'});
    const callBuf=Buffer.concat([strField(1,'swarm-call'),strField(2,'invoke_subagent'),strField(3,paramsInvoke)]);
    const header=Buffer.concat([stepHeader(1767225600,1767225660),fieldBytes(4,callBuf)]);
    const payload132=status=>Buffer.concat([
      fieldBytes(5,header),fieldVarint(4,status),
      fieldBytes(140,fieldBytes(2,fieldBytes(1,'Swarm(并行审查)  Waiting for posts... · 0 posts'))),
    ]);
    fixture.conversation(PARENT,db=>{
      const insertStep=db.prepare('INSERT INTO steps(idx,step_type,status,step_payload) VALUES (?,?,?,?)');
      insertStep.run(1,14,0,userStepPayload('启动 Swarm'));
      insertStep.run(2,15,0,agentStepPayload([toolCall('swarm-call','invoke_subagent',paramsInvoke)]));
      insertStep.run(3,132,2,payload132(2));
    });
    fixture.summaries.close();
    const {AgyDesktopSessions}=await import('../src/services/agyDesktopSessions.ts');
    const sessions=new AgyDesktopSessions();
    const running=(await sessions.readAsync('antigravity-'+PARENT));
    assert.equal(running.thread.status,'running');
    const startedRunning=running.events.find(event=>event.type==='tool.started'&&event.toolName==='invoke_subagent');
    assert.ok(startedRunning);
    assert.equal(startedRunning.status,'running');
    assert(!running.events.some(event=>event.type==='tool.completed'&&event.toolName==='invoke_subagent'));
    assert(!running.events.some(event=>event.type==='turn.completed'));
    // The native step finishes: turn and tool converge to terminal events.
    const db=new DatabaseSync(path.join(fixture.home,'.gemini','antigravity','conversations',PARENT+'.db'));
    db.prepare('UPDATE steps SET status=3,step_payload=? WHERE idx=3').run(payload132(3));
    db.close();
    const converged=(await sessions.readAsync('antigravity-'+PARENT));
    assert.equal(converged.thread.status,'idle');
    assert.ok(converged.events.some(event=>event.type==='tool.completed'&&event.toolName==='invoke_subagent'));
    assert.ok(converged.events.some(event=>event.type==='turn.completed'));
  }finally{
    if(previousUserProfile===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previousUserProfile;
    fs.rmSync(fixture.home,{recursive:true,force:true});
  }
});
