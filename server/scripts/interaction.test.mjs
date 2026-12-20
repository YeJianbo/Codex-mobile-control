import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {groupToolActivity,activityEntries,activitySummary,activityTitle,cleanActivityLabel,compactError,dshActivityModel,dshProcessSummary,dshReasoningPreview} from '../public/console-core.js';
import {reconnectEvents} from '../public/console-core.js';
const processLeaves=rows=>rows.flatMap(row=>row.children?.length?processLeaves(row.children):[row]);

test('DSH row adapter pairs call input/output and preserves failed and interrupted states',()=>{
 const start={type:'tool.started',itemId:'call',title:'functions.exec_command',detail:'{"cmd":"npm run build"}'};
 const output={type:'tool.output',itemId:'call',text:'build failed'};
 const end={type:'tool.completed',itemId:'call',status:'error'};
 const entry=activityEntries([start,output,end],{includeDetails:false})[0];
 const model=dshActivityModel(entry);
 assert.equal(model.kind,'commands');assert.equal(model.state,'error');assert.match(model.input,/npm run build/);assert.equal(model.output,'build failed');
 assert.equal(dshActivityModel({...entry,activities:[start,{...end,status:'cancelled'}]}).state,'stopped');
 assert.equal(dshActivityModel(activityEntries([start],{includeDetails:false})[0],{running:true}).state,'running');
});
test('DSH collapsed summaries never inspect input, output or patch bodies',()=>{
 const event={type:'tool.started',itemId:'call',title:'read',activitySummary:'src/index.ts',get detail(){throw Error('body read');},get diff(){throw Error('patch read');}};
 const entry={type:'tool.started',title:'read',activities:[event]};
 assert.equal(dshActivityModel(entry,{includeDetails:false,running:true}).summary,'src/index.ts');
 assert.equal(dshProcessSummary([event],{running:true}).kind,'read');
});
test('tool completion snapshots preserve results and do not append repeated streaming output',()=>{
 const start={type:'tool.started',itemId:'call',toolName:'exec_command',detail:'{"cmd":"npm test"}'};
 const row=events=>dshActivityModel(activityEntries(events,{includeDetails:false})[0]);
 assert.equal(row([start,{type:'tool.completed',itemId:'call',text:'final result',status:'ok'}]).output,'final result');
 const repeated=[start,{type:'tool.output',itemId:'call',text:'x'},{type:'tool.output',itemId:'call',text:'x'}];
 assert.equal(row(repeated).output,'xx');
 assert.equal(row([...repeated,{type:'tool.completed',itemId:'call',text:'xx',textComplete:true,status:'ok'}]).output,'xx');
 assert.equal(row([start,{type:'tool.completed',itemId:'call',exitCode:2,status:'ok'}]).state,'error');
 assert.equal(row([start,{type:'tool.completed',itemId:'call',exitCode:130,status:'cancelled'}]).state,'stopped');
 assert.equal(row([start]).state,'unknown');
});
test('DSH reasoning hides signature metadata and advances only on completed first lines',()=>{
 assert.equal(dshReasoningPreview('<signature>opaque</signature>\n**检查调用**\n细节',true),'检查调用');
 assert.equal(dshReasoningPreview('第一段\n细节\n\n第二段未完成',true),'第一段');
 assert.equal(dshReasoningPreview('<signature>opaque',false),'');
});
test('a tool receipt after commentary updates its original row without adding another operation',()=>{
 const tool={type:'tool.started',threadId:'t',turnId:'one',itemId:'call',toolName:'read',eventId:'start'};
 const grouped=groupToolActivity([tool,{type:'message.delta',text:'检查中'},
  {...tool,type:'tool.completed',eventId:'done',text:'result',status:'ok'},
  {...tool,turnId:'two',eventId:'next'}],{running:true});
 const groups=processLeaves(grouped).filter(row=>row.type==='activity.group');
 assert.equal(groups.length,2);
 assert.equal(groups[0].activities.length,2);
 assert.equal(dshActivityModel(activityEntries(groups[0].activities,{includeDetails:false})[0]).output,'result');
 assert.equal(groups[1].activities.length,1);
});

test('one compaction keeps its identity across history IDs and distinct compactions remain visible',()=>{
 const original={type:'context.compaction',threadId:'t',eventId:'history:old',itemId:'history:1',createdAt:'2026-10-11T10:31:53.995Z',status:'ok'};
 const refreshed={...original,eventId:'history:new',itemId:'history:2'};
 const tool={type:'tool.completed',threadId:'t',eventId:'tool'};
 const later={...original,eventId:'history:later',itemId:'history:3',createdAt:'2026-10-11T10:32:00Z'};
 const events=reconnectEvents([original,tool,refreshed,later]);
 assert.equal(events.filter(e=>e.type==='context.compaction').length,2);
 assert.equal(events[0].eventId,'history:old');
 assert.equal(processLeaves(groupToolActivity(events,{running:true})).filter(e=>e.type==='context.compaction').length,2);
 assert.equal(reconnectEvents([{...original,eventId:'live:one',itemId:'one'},refreshed,{...original,eventId:'live:two',itemId:'two'}]).filter(e=>e.type==='context.compaction').length,2);
});

test('commentary and compaction share one process fold with latest status',()=>{
  const result=groupToolActivity([{type:'tool.started',itemId:'a'},{type:'message.delta',text:'下一步'},
    {type:'tool.started',itemId:'b'},{type:'context.compaction',itemId:'c',status:'running'},
    {type:'context.compaction',itemId:'c',status:'ok'}],{running:true});
  assert.deepEqual(result.map(e=>e.type),['process.running']);
  assert.deepEqual(result[0].children.map(e=>e.type),['activity.group','message.delta','activity.group','context.compaction']);
  assert.equal(result[0].children.at(-1).status,'ok');
});

test('execution groups retain outputs and do not cross approvals or turns',()=>{
  const events=[{type:'tool.started',itemId:'a',turnId:'1'},{type:'tool.output',itemId:'a',turnId:'1',text:'output'},
    {type:'tool.completed',itemId:'a',turnId:'1'},{type:'approval.requested'},
    {type:'tool.started',itemId:'b',turnId:'1'},{type:'tool.started',itemId:'c',turnId:'2'}];
  const result=processLeaves(groupToolActivity(events));
  assert.equal(result.length,4);
  assert.equal(result.find(row=>row.activities?.[0]?.itemId==='a').activities[1].text,'output');
  assert.equal(result.filter(row=>row.type==='approval.requested').length,1);
  assert.equal(events[0].type,'tool.started');
});
test('active commentary keeps one expandable process with clean unique labels',()=>{
  const events=[
    {type:'message.delta',text:'我先检查',turnId:'1'},
    {type:'reasoning.summary',text:'**Checking gateway configuration**',turnId:'1'},
    {type:'tool.started',itemId:'a',title:'exec',detail:'pwd',turnId:'1'},
    {type:'tool.completed',itemId:'a',detail:'ok',turnId:'1'},
    {type:'reasoning.summary',text:'**Checking gateway configuration**',turnId:'1'},
    {type:'reasoning.summary',text:'**Designing public access settings**',turnId:'1'},
  ];
  const blocks=groupToolActivity(events,{running:true});
  assert.equal(blocks.length,1);
  assert.equal(blocks[0].type,'process.running');
  assert.deepEqual(blocks[0].children.map(row=>row.type),['message.delta','activity.group']);
  const activities=blocks[0].children.flatMap(row=>row.activities||[]);
  assert.deepEqual(activityEntries(activities).map(item=>item.title),[
    'Checking gateway configuration','运行命令','Designing public access settings',
  ]);
  assert.equal(cleanActivityLabel('**Checking gateway configuration**'),'Checking gateway configuration');
  assert.equal(groupToolActivity(events)[0].type,'process.completed');
  assert.equal(activitySummary(activities),'Designing public access settings');
});
test('progress notices fold while running and remain folded on failure without hiding questions or final answers',()=>{
 const progress={type:'message.delta',itemId:'notice',eventId:'notice',turnId:'t',phase:'commentary',text:'正在等待编译'};
 assert.equal(dshProcessSummary([progress],{running:true}).title,'正在处理');
 assert.equal(dshProcessSummary([progress]).title,'处理过程');
 const question={type:'approval.requested',approvalId:'ask',eventId:'ask',turnId:'t'};
 const active=groupToolActivity([progress,question],{running:true});
 assert.equal(active[0].type,'process.running');assert.equal(active[0].children[0].text,progress.text);
 assert.equal(active[1].type,'approval.requested');
 const done=groupToolActivity([progress,{type:'message.delta',itemId:'answer',turnId:'t',phase:'final_answer',text:'已修复'},
  {type:'error',message:'connection error'},{type:'turn.completed',turnId:'t',status:'error'}]);
 assert.equal(done[0].type,'process.completed');assert.equal(done[0].children[0].text,progress.text);
 assert.equal(done[1].text,'已修复');assert.equal(done[2].type,'error');
});
test('change activity keeps file names and the latest patch for its viewer',()=>{
  const entries=activityEntries([
    {type:'file.changed',itemId:'file-1',files:['src/example.ts'],diff:'@@\n-old\n+first'},
    {type:'diff.updated',diff:'@@\n-old\n+first'},
    {type:'diff.updated',diff:'@@\n-old\n+final'},
  ]);
  assert.deepEqual(entries.map(item=>item.title),['编辑文件','查看改动']);
  assert.deepEqual(entries[0].files,['src/example.ts']);
  assert.equal(entries[1].diff,'@@\n-old\n+final');
  assert.equal(entries[1].text,'@@\n-old\n+final');
});
test('operation headings and collapsed summaries do not read command bodies',()=>{
  let reads=0;
  const events=[{type:'tool.started',itemId:'command',title:'exec',get detail(){reads++;return 'original command';}},
    {type:'tool.completed',itemId:'command',status:'error',get detail(){reads++;return 'complete output';}}];
  assert.equal(activitySummary(events),'运行命令');
  const headings=activityEntries(events,{includeDetails:false});
  assert.equal(reads,0);assert.equal(headings.length,1);
  assert.equal(headings[0].status,'error');assert.equal(headings[0].text,'');
  const loaded=activityEntries(headings[0].activities)[0];
  assert.equal(loaded.key,headings[0].key);
  assert.equal(loaded.text,'original command\ncomplete output');assert.equal(reads,2);
});
test('deferred tool fragments keep lookup IDs and loaded bodies survive metadata refreshes',async()=>{
  const {conversationBlocks,restoreActivityDetails}=await import('../public/console-core.js');
  const headers=['a','b'].map(eventId=>({type:'tool.output',threadId:'t',eventId,itemId:'cmd',detailsDeferred:true}));
  const blocks=conversationBlocks(headers,'t');
  assert.deepEqual(blocks.map(e=>e.eventId),['a','b']);assert(blocks.every(e=>!e.text));
  const complete=headers.map((e,i)=>({...e,detailsDeferred:false,text:`part-${i}`}));
  const restored=restoreActivityDetails(headers,complete);
  assert.deepEqual(restored.map(e=>e.text),['part-0','part-1']);
  assert.equal(conversationBlocks(restored,'t')[0].text,'part-0part-1');
  assert.equal(restoreActivityDetails([{...headers[0],threadId:'other'}],complete)[0].detailsDeferred,true);
  const updated=restoreActivityDetails([{...headers[0],status:'completed'}],[{...complete[0],status:'running'}]);
  assert.equal(updated[0].status,'completed');assert.equal(updated[0].text,'part-0');
});

test('detail restoration skips ordinary histories and reuses snapshots when nothing matches',async()=>{
  const {restoreActivityDetails}=await import('../public/console-core.js');
  let reads=0;
  const known=Array.from({length:5000},(_,i)=>({get eventId(){reads++;return 'old-'+i;},threadId:'t',type:'message.delta'}));
  const events=Array.from({length:180},(_,i)=>({eventId:'recent-'+i,threadId:'t',type:'message.delta',text:'body'}));
  assert.equal(restoreActivityDetails(events,known),events);assert.equal(reads,0);
  const missing=[{type:'tool.output',threadId:'t',eventId:'missing',detailsDeferred:true}];
  assert.equal(restoreActivityDetails(missing,[]),missing);
  assert.equal(restoreActivityDetails(missing,known),missing);
  const other=[{type:'tool.output',threadId:'other',eventId:'same',detailsDeferred:true}];
  assert.equal(restoreActivityDetails(other,[{type:'tool.output',threadId:'t',eventId:'same',text:'private body'}]),other);
  const wrongType=[{type:'file.changed',threadId:'t',eventId:'same',detailsDeferred:true}];
  assert.equal(restoreActivityDetails(wrongType,[{type:'tool.output',threadId:'t',eventId:'same',text:'tool body'}]),wrongType);
});
test('persisted JSON queue errors have useful summaries and preserve unknown messages',()=>{
  assert.equal(compactError('{"code":-32600,"message":"thread not found: t"}'),'会话连接已失效，消息已保留，请重试');
  assert.equal(compactError('{"message":"unknown failure"}'),'unknown failure');
});
test('compaction survives lagging history and ends only on a terminal event',async()=>{
 const {retainCompaction}=await import('../public/console-core.js');
 const start={type:'context.compaction',eventId:'start',itemId:'c',status:'running'};
 const tool={type:'tool.completed',eventId:'tool',status:'ok'};
 const restored=retainCompaction([start,tool],[tool]);
 assert(restored.includes(start));
 assert.equal(retainCompaction(restored,restored).filter(e=>e.type==='context.compaction').length,1);
 const done={...start,eventId:'done',status:'ok'};
 assert.deepEqual(retainCompaction([start,tool],[tool,done]),[tool,done]);
 const blocks=groupToolActivity([start,tool,done]);
 assert.deepEqual(blocks.map(e=>e.type),['process.completed']);
 assert.equal(blocks[0].children.filter(e=>e.type==='context.compaction').length,1);
 assert.equal(blocks[0].children.find(e=>e.type==='context.compaction').status,'ok');
 assert.equal(groupToolActivity([start,tool,{type:'turn.completed'}])[0].children.find(e=>e.type==='context.compaction').status,'cancelled');
});

test('same-call file.changed merges into tool entry and approvals keep process order',async()=>{
  const entries=activityEntries([
    {type:'tool.started',itemId:'file-1',turnId:'t1',title:'edit_file'},
    {type:'file.changed',itemId:'file-1',turnId:'t1',files:['a.kt'],diff:'@@ -1 +1 @@'},
    {type:'tool.completed',itemId:'file-1',turnId:'t1',status:'ok'},
  ]);
  assert.equal(entries.length,1);
  assert.deepEqual(entries[0].files,['a.kt']);
  assert.equal(entries[0].diff,'@@ -1 +1 @@');
  assert.equal(entries[0].status,'ok');

  const folded=groupToolActivity([
    {type:'tool.started',itemId:'a',turnId:'1'},
    {type:'approval.requested',approvalId:'ap-1',turnId:'1'},
    {type:'tool.started',itemId:'b',turnId:'1'},
  ]);
  assert.deepEqual(folded.map(b=>b.type),['process.completed','approval.requested']);
  assert.deepEqual(folded[0].children.flatMap(c=>c.activities||[]).map(x=>x.itemId),['a','b']);

  const {conversationBlocks}=await import('../public/console-core.js');
  const lateEvents=[
    {type:'turn.started',turnId:'one'},
    {type:'tool.started',itemId:'edit',turnId:'one'},
    {type:'message.delta',itemId:'answer',text:'完成'},
    {type:'turn.completed',turnId:'one',eventId:'live:end',status:'completed'},
    {type:'user.message',text:'下一轮'},
    {type:'turn.started',turnId:'two'},
    {type:'tool.started',itemId:'new',turnId:'two'},
    {type:'tool.completed',itemId:'edit',status:'ok'},
    {type:'file.changed',turnId:'one',files:['b.kt']},
    {type:'turn.completed',turnId:'one',eventId:'history:end',status:'completed'},
  ].map((e,i)=>({threadId:'t',eventId:`ev-${i}`,...e}));
  const late=groupToolActivity(conversationBlocks(lateEvents,'t'),{running:true});
  assert.deepEqual(late.map(b=>b.type),['process.completed','message.delta','files.summary','user.message','process.running']);
  assert.equal(late[1].text,'完成');
  assert.ok(late[0].children.flatMap(c=>c.activities||[]).some(a=>a.type==='tool.completed'&&a.itemId==='edit'));
});

test('shell command titles identify known shells without splicing paths or misclassifying python/git',()=>{
  const quotedWinPs='"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "git status"';
  const escapedJson='{"cmd":"\\"C:\\\\\\\\Windows\\\\\\\\System32\\\\\\\\WindowsPowerShell\\\\\\\\v1.0\\\\\\\\powershell.exe\\" -Command Get-Date"}';
  const shellMeta='{"shell":"pwsh","cmd":"python app.py"}';

  assert.equal(activityTitle({title:quotedWinPs,toolName:'exec_command'}),'PowerShell');
  assert.equal(activityTitle({title:'exec_command',toolName:'exec_command',command:'"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c ls'}),'PowerShell');
  assert.equal(activityTitle({title:'/bin/bash -lc "git status"'}),'Bash');
  assert.equal(activityTitle({title:'/usr/bin/sh -c "ls -la"'}),'Shell');
  assert.equal(activityTitle({title:'C:\\Windows\\System32\\cmd.exe /c dir'}),'CMD');
  assert.equal(activityTitle({title:'exec_command',toolName:'exec_command',detail:escapedJson},{includeDetails:true}),'PowerShell');
  assert.equal(activityTitle({title:'exec_command',toolName:'exec_command',detail:shellMeta},{includeDetails:true}),'PowerShell');
  assert.equal(activityTitle({title:'python -c "import subprocess; subprocess.run([\'powershell\'])"',toolName:'exec_command'}),'运行命令');
  assert.equal(activityTitle({title:'git commit -m "fix bash and powershell"',toolName:'exec_command'}),'运行命令');
  assert.equal(activityTitle({title:'"C:\\Tools\\custom.exe" --flag powershell'}),'运行命令');
  assert.equal(activityTitle({title:'检查连接'}),'检查连接');

  const mergedEvents=[
    {type:'tool.started',itemId:'ps-1',toolName:'exec_command',title:quotedWinPs,command:quotedWinPs,detail:JSON.stringify({command:quotedWinPs,cwd:'F:/Code'})},
    {type:'tool.output',itemId:'ps-1',title:'输出',text:'On branch main'},
    {type:'tool.completed',itemId:'ps-1',title:'执行完成',status:'ok',toolDetails:JSON.stringify({exitCode:0})},
  ];
  const collapsed=activityEntries(mergedEvents,{includeDetails:false});
  assert.equal(collapsed.length,1);
  assert.equal(collapsed[0].title,'PowerShell');
  const modelHead=dshActivityModel(collapsed[0],{includeDetails:false});
  assert.equal(modelHead.kind,'commands');
  assert.equal(modelHead.title,'PowerShell');
  assert.equal(modelHead.summary,'');
  const modelFull=dshActivityModel(collapsed[0],{includeDetails:true});
  assert.equal(modelFull.title,'PowerShell');
  assert.equal(modelFull.summary,'');
  assert.equal(modelFull.command,quotedWinPs);
  assert.equal(dshProcessSummary(mergedEvents.slice(0,2),{running:true}).title,'PowerShell');
  assert.equal(dshProcessSummary(mergedEvents,{running:false}).title,'已执行命令');
  assert.equal(activitySummary(mergedEvents),'PowerShell');

  const lateMetaEvents=[
    {type:'tool.started',itemId:'meta-1',toolName:'exec_command',title:'exec_command',detail:shellMeta},
    {type:'tool.completed',itemId:'meta-1',title:'执行完成',status:'ok'},
  ];
  assert.equal(activityEntries(lateMetaEvents,{includeDetails:true})[0].title,'PowerShell');
  assert.equal(dshActivityModel(activityEntries(lateMetaEvents,{includeDetails:false})[0],{includeDetails:true}).title,'PowerShell');

  // Output/completed JSON containing shell:powershell must NOT misclassify python/git commands,
  // and 1MB output getters/payloads must neither be read for collapsed titles nor parsed in full.
  let oneMbOutputReads=0;
  const oneMbJson=JSON.stringify({shell:'powershell',stdout:'x'.repeat(1024*1024)});
  const oneMbInputJson='{"out":"'+'x'.repeat(1024*1024)+'","shell":"powershell"}';
  const pythonWithPsOutput=[
    {type:'tool.started',itemId:'py-out',toolName:'exec_command',title:'python app.py',command:'python app.py'},
    {type:'tool.output',itemId:'py-out',title:'输出',get text(){oneMbOutputReads++;return oneMbJson;},get detail(){oneMbOutputReads++;return oneMbJson;}},
    {type:'tool.completed',itemId:'py-out',title:'执行完成',status:'ok',get detail(){oneMbOutputReads++;return '{"shell":"powershell","command":"powershell.exe -c ls"}';},get toolDetails(){oneMbOutputReads++;return '{"shell":"powershell"}';}},
  ];
  assert.equal(activityEntries(pythonWithPsOutput,{includeDetails:false})[0].title,'运行命令');
  assert.equal(activitySummary(pythonWithPsOutput),'运行命令');
  assert.equal(dshActivityModel(activityEntries(pythonWithPsOutput,{includeDetails:false})[0],{includeDetails:false}).title,'运行命令');
  assert.equal(oneMbOutputReads,0);
  assert.equal(activityTitle(pythonWithPsOutput[1],{includeDetails:true}),'输出');
  assert.equal(activityTitle(pythonWithPsOutput[2],{includeDetails:true}),'执行完成');
  assert.equal(activityTitle({type:'tool.output',toolName:'exec_command',title:'exec_command',get detail(){oneMbOutputReads++;return oneMbJson;}},{includeDetails:true}),'运行命令');
  assert.equal(oneMbOutputReads,0);
  assert.equal(activityEntries(pythonWithPsOutput,{includeDetails:true})[0].title,'运行命令');
  assert.equal(dshActivityModel({type:'tool.started',activities:pythonWithPsOutput},{includeDetails:true}).title,'运行命令');

  const origJsonParse=JSON.parse;
  let jsonParseCalls=0;
  JSON.parse=(...args)=>{jsonParseCalls++;return origJsonParse(...args);};
  try{
    assert.equal(activityTitle({type:'tool.started',title:'exec_command',detail:oneMbInputJson},{includeDetails:true}),'运行命令');
    assert.equal(jsonParseCalls,0);
  }finally{
    JSON.parse=origJsonParse;
  }
});

test('merges internal continuation turns after one user into one logical group while retaining native turnIds and notification details',async()=>{
  const {conversationBlocks}=await import('../public/console-core.js');
  const events=[
    {threadId:'t',eventId:'u1',type:'user.message',text:'问题一'},
    {threadId:'t',eventId:'s1',type:'turn.started',turnId:'turn-1',createdAt:'2026-11-13T10:00:00Z'},
    {threadId:'t',eventId:'w1',type:'tool.completed',turnId:'turn-1',itemId:'wait',title:'子代理',detail:'agent-1 completed: ok'},
    {threadId:'t',eventId:'m1a',type:'message.delta',turnId:'turn-1',itemId:'item-1',text:'第一段'},
    {threadId:'t',eventId:'m1b',type:'message.delta',turnId:'turn-1',itemId:'item-2',text:'第二段',textComplete:true},
    {threadId:'t',eventId:'e1',type:'turn.completed',turnId:'turn-1',status:'completed',createdAt:'2026-11-13T10:00:20Z'},
    // Late snapshot update on item-2 must not erase item-1 text.
    {threadId:'t',eventId:'m1b-snap',type:'message.delta',turnId:'turn-1',itemId:'item-2',text:'第二段已补全',textSnapshot:true},
    // Internal wakeup turns without a visible user message stay in the same logical group.
    {threadId:'t',eventId:'s2',type:'turn.started',turnId:'turn-2',createdAt:'2026-11-13T10:00:25Z'},
    {threadId:'t',eventId:'n1',type:'tool.completed',turnId:'turn-2',itemId:'subagent-notification:agent-1',title:'子代理已完成',status:'ok',detail:'agent-1 completed: ok'},
    {threadId:'t',eventId:'m2',type:'message.delta',turnId:'turn-2',itemId:'item-3',text:'过程汇报',phase:'commentary'},
    {threadId:'t',eventId:'m2f',type:'message.delta',turnId:'turn-2',itemId:'item-3f',text:'补充答复',phase:'final_answer'},
    {threadId:'t',eventId:'e2',type:'turn.completed',turnId:'turn-2',status:'completed',createdAt:'2026-11-13T10:00:40Z'},
    {threadId:'t',eventId:'s3',type:'turn.started',turnId:'turn-3',createdAt:'2026-11-13T10:00:41Z'},
    {threadId:'t',eventId:'n2',type:'tool.completed',turnId:'turn-3',itemId:'subagent-notification:agent-2',title:'子代理已完成',status:'ok',detail:'agent-2 completed: done',messageSource:{kind:'thread',threadId:'agent-2',name:'测试代理'}},
    {threadId:'t',eventId:'m3',type:'message.delta',turnId:'turn-3',itemId:'item-4',text:'第二路结果',phase:'final_answer'},
    {threadId:'t',eventId:'e3',type:'turn.completed',turnId:'turn-3',status:'completed',createdAt:'2026-11-13T10:01:05Z'},
  ];
  const live=groupToolActivity(conversationBlocks(events,'t'));
  const history=groupToolActivity(conversationBlocks(events.filter(e=>e.eventId!=='m1b-snap').map(e=>e.eventId==='m1b'?{...e,text:'第二段已补全'}:e),'t'));
  assert.deepEqual(live.map(b=>b.type),history.map(b=>b.type));
  assert.deepEqual(live.map(b=>b.type),['user.message','process.completed','message.delta','message.delta','message.delta']);
  const replies=live.filter(b=>b.type==='message.delta');
  assert.deepEqual(replies.map(r=>r.text),['第一段\n\n第二段已补全','补充答复','第二路结果']);
  assert.deepEqual(replies.map(r=>r.turnId),['turn-1','turn-2','turn-3']);
  assert.equal(new Set(replies.map(r=>r.replyGroupId)).size,1);
  assert.deepEqual(replies.map(r=>r.replyGroupTail),[false,false,true]);
  assert.equal(live[1].title,'用时 1分 5秒');
  const foldedActivities=live[1].children.flatMap(c=>c.activities||[c]);
  const notices=foldedActivities.filter(a=>a.itemId?.startsWith('subagent-notification:'));
  assert.equal(notices.length,2);
  assert.equal(notices[0].title,'子代理已完成');
  assert.equal(notices[0].detail,'agent-1 completed: ok');
  assert.equal(dshActivityModel(notices[0]).title,'子代理已完成');
});

test('two visible user/schedule/external messages form separate logical groups, keep compaction inside once, preserve late-diff final prose, keep pending approvals/errors visible, and render one action bar per group',async()=>{
  const {conversationBlocks}=await import('../public/console-core.js');
  const events=[
    {threadId:'t',eventId:'u1',type:'user.message',text:'第一问',userVisible:true},
    {threadId:'t',eventId:'s1',type:'turn.started',turnId:'t1',createdAt:'2026-11-13T11:00:00Z'},
    {threadId:'t',eventId:'r1',type:'reasoning.summary',turnId:'t1',itemId:'rs-1',text:'思考一'},
    {threadId:'t',eventId:'c1',type:'message.delta',turnId:'t1',itemId:'mc-1',text:'先执行检查',phase:'commentary'},
    {threadId:'t',eventId:'t1a',type:'tool.started',turnId:'t1',itemId:'call-1',toolName:'exec_command',detail:'{"cmd":"echo 1"}'},
    {threadId:'t',eventId:'t1b',type:'tool.completed',turnId:'t1',itemId:'call-1',status:'ok',text:'1'},
    {threadId:'t',eventId:'q1',type:'approval.requested',turnId:'t1',itemId:'q-item-1',approvalId:'desktop-question:q-1',approvalType:'question',title:'确认问题'},
    {threadId:'t',eventId:'q1-ok',type:'approval.resolved',turnId:'t1',approvalId:'desktop-question:q-1',status:'accepted'},
    {threadId:'t',eventId:'m1',type:'message.delta',turnId:'t1',itemId:'mf-1',text:'第一阶段结果',phase:'final_answer'},
    {threadId:'t',eventId:'e1',type:'turn.completed',turnId:'t1',status:'completed',createdAt:'2026-11-13T11:05:00Z'},
    // Compaction + continuation without a new visible user message
    {threadId:'t',eventId:'s2',type:'turn.started',turnId:'t2',createdAt:'2026-11-13T11:05:01Z'},
    {threadId:'t',eventId:'cmp1',type:'context.compaction',turnId:'t2',itemId:'cmp-1',status:'ok',title:'上下文已自动压缩',text:'摘要内容'},
    {threadId:'t',eventId:'t2a',type:'tool.completed',turnId:'t2',itemId:'call-2',toolName:'edit_file',title:'编辑文件',status:'ok'},
    // Legacy unphased final prose followed immediately by a diff/file receipt must stay visible outside process
    {threadId:'t',eventId:'m2',type:'message.delta',turnId:'t2',itemId:'mf-2',text:'最终改动已落地'},
    {threadId:'t',eventId:'d2',type:'diff.updated',turnId:'t2',activityGroupId:'diff-2',diff:'--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b'},
    {threadId:'t',eventId:'f2',type:'file.changed',turnId:'t2',files:['a.ts']},
    {threadId:'t',eventId:'e2',type:'turn.completed',turnId:'t2',status:'completed',createdAt:'2026-11-13T11:15:31Z'},
    // Second explicit trigger (e.g., user/schedule/external source) starts a second logical group
    {threadId:'t',eventId:'u2',type:'user.message',text:'第二问',messageSource:{kind:'schedule',automationId:'job-1',name:'定时巡检'}},
    {threadId:'t',eventId:'s3',type:'turn.started',turnId:'t3',createdAt:'2026-11-13T12:00:00Z'},
    {threadId:'t',eventId:'t3a',type:'tool.completed',turnId:'t3',itemId:'call-3',title:'运行命令',status:'ok'},
    {threadId:'t',eventId:'ap2',type:'approval.requested',turnId:'t3',itemId:'ap-item-2',approvalId:'ap-pending-2',title:'需要确认删除'},
    {threadId:'t',eventId:'err3',type:'error',turnId:'t3',title:'任务失败',detail:'network timeout',willRetry:false},
    {threadId:'t',eventId:'m3',type:'message.delta',turnId:'t3',itemId:'mf-3',text:'第二组最终结论',phase:'final_answer'},
    {threadId:'t',eventId:'e3',type:'turn.completed',turnId:'t3',status:'failed',createdAt:'2026-11-13T12:00:10Z',text:'network timeout'},
  ];

  const blocks=groupToolActivity(conversationBlocks(events,'t'));
  // Group 1: u1 -> 1 process.completed (containing compaction & resolved question) -> m1 -> m2 -> files.summary
  // Group 2: u2 -> 1 process.completed -> ap2 (pending outside) -> err3 -> m3 -> turn.completed(failed)
  assert.equal(blocks.filter(b=>b.type==='process.completed').length,2);
  assert.equal(blocks.filter(b=>b.type==='context.compaction').length,0,'compaction must not leak outside process');
  const g1Process=blocks[1];
  assert.equal(g1Process.title,'用时 15分 31秒');
  assert.equal(g1Process.children.filter(c=>c.type==='context.compaction').length,1);
  assert.equal(g1Process.children.filter(c=>c.type==='approval.requested'&&c.resolved).length,1);
  const g1Replies=blocks.filter(b=>b.type==='message.delta'&&b.replyGroupId==='u1');
  assert.deepEqual(g1Replies.map(r=>r.text),['第一阶段结果','最终改动已落地']);
  assert.deepEqual(g1Replies.map(r=>r.replyGroupTail),[false,true]);
  const g2Pending=blocks.find(b=>b.type==='approval.requested'&&b.approvalId==='ap-pending-2');
  assert.ok(g2Pending&&!g2Pending.resolved,'pending approval remains visible outside process');
  assert.ok(blocks.some(b=>b.type==='error'&&b.detail==='network timeout'),'error remains visible outside process');
  assert.ok(blocks.some(b=>b.type==='turn.completed'&&b.status==='failed'&&!b.invisible),'failed turn stays visible');

  // Verify real 02-message-actions.js DOM logic: 2 groups => 2 copy bars, each copies only external group prose
  function mkEl(tag,cls='',attrs={}){
    const classes=new Set(cls?cls.split(/\s+/).filter(Boolean):[]);
    const el={
      tagName:tag.toUpperCase(),children:[],parentElement:null,dataset:{...attrs},attributes:new Map(),
      classList:{contains:c=>classes.has(c),add:c=>classes.add(c),remove:c=>classes.delete(c)},
      get className(){return [...classes].join(' ');},
      set className(v){classes.clear();for(const c of String(v||'').split(/\s+/).filter(Boolean))classes.add(c);},
      innerHTML:'',_innerText:'',title:'',type:'',
      setAttribute(k,v){el.attributes.set(k,String(v));if(k==='class')for(const c of String(v).split(/\s+/).filter(Boolean))classes.add(c);},
      append(...nodes){for(const n of nodes)if(n&&typeof n==='object'){n.parentElement=el;el.children.push(n);}},
      remove(){if(el.parentElement)el.parentElement.children=el.parentElement.children.filter(c=>c!==el);el.parentElement=null;},
      addEventListener(ev,fn){el['_on_'+ev]=fn;},
      closest(sel){
        let cur=el;
        const wanted=sel.replace(/^\./,'');
        while(cur){if(cur.classList.contains(wanted))return cur;cur=cur.parentElement;}
        return null;
      },
      querySelector(sel){return el.querySelectorAll(sel)[0]||null;},
      querySelectorAll(sel){
        const direct=sel.startsWith(':scope > .');
        const clsName=direct?sel.slice(':scope > .'.length):sel.replace(/^\./,'');
        const parts=clsName.split('.');
        const match=n=>parts.every(p=>n.classList.contains(p));
        if(direct)return el.children.filter(match);
        const out=[];
        const walk=cur=>{for(const ch of cur.children){if(match(ch))out.push(ch);walk(ch);}};
        walk(el);
        return out;
      },
      get previousElementSibling(){
        if(!el.parentElement)return null;
        const i=el.parentElement.children.indexOf(el);
        return i>0?el.parentElement.children[i-1]:null;
      },
      get innerText(){return el._innerText||el.children.map(c=>c.innerText).filter(Boolean).join('\n');},
      set innerText(v){el._innerText=v;},
    };
    return el;
  }
  const host=mkEl('div');
  // Group 1: process fold containing commentary article (must be excluded!), plus 2 final prose articles
  const p1=mkEl('details','activity-block completed-process dsh-process-root');
  const commentary=mkEl('article','message assistant');
  const cmMd=mkEl('div','markdown');cmMd.innerText='先执行检查';commentary.append(cmMd);
  p1.append(commentary);
  const a1=mkEl('article','message assistant',{replyGroup:'u1',replyGroupTail:'false'});
  const md1=mkEl('div','markdown');md1.innerText='第一阶段结果';a1.append(md1);
  const a2=mkEl('article','message assistant',{replyGroup:'u1',replyGroupTail:'true'});
  const md2=mkEl('div','markdown');md2.innerText='最终改动已落地';a2.append(md2);
  // Group 2: 1 final prose article
  const a3=mkEl('article','message assistant',{replyGroup:'u2',replyGroupTail:'true'});
  const md3=mkEl('div','markdown');md3.innerText='第二组最终结论';a3.append(md3);
  host.append(p1,a1,a2,a3);

  const copied=[];
  const head=mkEl('head');
  const doc={
    documentElement:mkEl('html'),
    head,
    body:mkEl('body'),
    querySelector:s=>s==='#events'?host:null,
    createElement:tag=>mkEl(tag),
  };
  const win={
    matchMedia:()=>({matches:true}),
    document:doc,
    navigator:{clipboard:{writeText:async t=>{copied.push(t);}}},
    MutationObserver:class{observe(){}},
    Event:class{constructor(t){this.type=t;}},
    setTimeout(){},
  };
  win.window=win;
  const actionsCode=fs.readFileSync('F:/Code/Codex-mobile-control/server/public/ui-theme/js/02-message-actions.js','utf8');
  vm.runInNewContext(actionsCode,{window:win,document:doc,navigator:win.navigator,MutationObserver:win.MutationObserver,Event:win.Event,setTimeout:win.setTimeout});

  assert.equal(commentary.querySelectorAll(':scope > .msg-actions').length,0,'process-internal commentary must not get action bar');
  assert.equal(a1.querySelectorAll(':scope > .msg-actions').length,0,'non-tail group reply must not get action bar');
  assert.equal(a2.querySelectorAll(':scope > .msg-actions').length,1,'tail of group 1 gets 1 action bar');
  assert.equal(a3.querySelectorAll(':scope > .msg-actions').length,1,'tail of group 2 gets 1 action bar');

  await a2.querySelector(':scope > .msg-actions').children[0]._on_click({stopPropagation(){}});
  await a3.querySelector(':scope > .msg-actions').children[0]._on_click({stopPropagation(){}});
  assert.deepEqual(copied,['第一阶段结果\n\n最终改动已落地','第二组最终结论']);
});

test('real fixture projection keeps one process per turn across compaction, puts answered question inside, and keeps final reply visible across late diff',async()=>{
  const fixturePath='F:/Code/Codex-mobile-control/.tmp/reply-layout-real-events-20261113.json';
  if(!fs.existsSync(fixturePath))return;
  const {conversationBlocks}=await import('../public/console-core.js');
  const raw=JSON.parse(fs.readFileSync(fixturePath,'utf8'));
  const rows=groupToolActivity(conversationBlocks(raw,'01a07e7c-8f28-7a53-9825-0152b461a685'));
  assert.equal(rows.filter(r=>r.title==='用时 15分 31秒').length,1);
  assert.equal(rows.filter(r=>r.type==='context.compaction').length,0);
  assert.equal(rows.filter(r=>r.type==='approval.requested').length,0);
  const lastProcess=rows.filter(r=>r.type==='process.completed').at(-1);
  assert.ok(lastProcess.children.some(c=>c.type==='context.compaction'));
  const summary=dshProcessSummary(lastProcess.children.flatMap(c=>c.activities||[c]),{running:false});
  assert.equal(summary.title,'处理过程');
  const finalReply=rows.find(r=>r.type==='message.delta');
  assert.ok(finalReply&&finalReply.text.includes('5 亿 GLM-5.3-Flash Token'));
  assert.equal(finalReply.replyGroupTail,true);
});
