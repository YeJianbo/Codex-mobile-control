import test from 'node:test';
import assert from 'node:assert/strict';
import {MobileActivityHistory} from '../src/services/mobileActivityHistory.ts';
import {deferLiveActivityDetails} from '../src/services/mobileActivityDetails.ts';

test('closed process ships one summary; its operation list still omits command bodies',()=>{
 const history=new MobileActivityHistory();
 const rows=[{type:'user.message',threadId:'t',text:'question',eventId:'u'},
  {type:'tool.started',threadId:'t',itemId:'cmd',title:'运行命令',detail:'sensitive command body',eventId:'a'},
  {type:'tool.completed',threadId:'t',itemId:'cmd',status:'ok',detail:'long command output',eventId:'b'},
  {type:'message.delta',threadId:'t',text:'answer',eventId:'m'},{type:'turn.completed',threadId:'t',status:'completed',eventId:'done'}];
 const result=history.compact(rows);
 assert.equal(result.length,4);assert.equal(result[1].activityCount,1);
 assert.equal(result[1].activityGroupId,'a|b');
 assert(!JSON.stringify(result).includes('sensitive command'));assert(!JSON.stringify(result).includes('long command output'));
 const operations=history.group('t','a|b');assert.equal(operations.length,2);
 assert.equal(operations[0].title,'运行命令');assert.equal(operations[0].detailsDeferred,true);
 assert(!JSON.stringify(operations).includes('long command output'));
 assert.equal(history.group('another-thread','a|b'),undefined);
 assert.equal(history.compact(rows)[1].eventId,result[1].eventId);
});

test('each patch is scanned once while group metadata preserves replacement counts',()=>{
 const history=new MobileActivityHistory();let reads=0;
 const initial='+++ b/a.ts\n@@ -1 +1 @@\n-old\n'+'+new\n'.repeat(1000);
 const final='+++ b/a.ts\n@@ -1 +1 @@\n-old\n+one\n+two\n';
 const result=history.compact([
  {type:'diff.updated',threadId:'t',eventId:'first',itemId:'edit',get diff(){reads++;return initial;}},
  {type:'file.changed',threadId:'t',eventId:'second',itemId:'edit',files:['a.ts'],get diff(){reads++;return final;}},
  {type:'tool.completed',threadId:'t',eventId:'last',itemId:'other',status:'error',fileChanges:[{path:'b.ts',added:3,removed:0},{path:'a.ts',removed:9}]},
 ]);
 assert.equal(reads,2,'one scan per raw patch, not another scan for every summary layer');
 assert.deepEqual(result[0].fileChanges,[{path:'a.ts',added:2,removed:9},{path:'b.ts',added:3,removed:0}]);
 // 无对应 tool.* 时，diff.updated + 独立 file.changed + other tool 在 Android 展开为 3 行。
 assert.equal(result[0].status,'error');assert.equal(result[0].activityCount,3);
 const group=history.group('t','first|last');assert.equal(group.length,3);
 assert(group.every(event=>event.detailsDeferred&&!event.diff));assert.equal(reads,2);
});

test('collapsed counts use the same tool identity as expanded rows and exclude thought events',()=>{
 const history=new MobileActivityHistory();
 const result=history.compact([
  {type:'tool.started',threadId:'t',commandId:'one',eventId:'a'},
  {type:'tool.output',threadId:'t',commandId:'one',eventId:'b'},
  {type:'tool.completed',threadId:'t',commandId:'one',eventId:'c'},
  {type:'reasoning.summary',threadId:'t',text:'',eventId:'d'},
  {type:'tool.completed',threadId:'t',itemId:'two',eventId:'e'},
 ]);
 assert.equal(result[0].activityCount,2);
 assert.equal(history.group('t','a|e')[1].commandId,'one');
});

test('collapsed process takes a readable sentence from the complete thought instead of the final fragmentation',()=>{
 const history=new MobileActivityHistory();
 const result=history.compact([
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'why',text:'The ZCode status comes from the native session row. ',eventId:'r1'},
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'why',text:'It needs to outlive a reconnect.',eventId:'r2'},
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'why',text:'precisely.',eventId:'r3',detailsDeferred:true},
  {type:'tool.started',threadId:'t',turnId:'turn',itemId:'read',eventId:'a'},
  {type:'tool.completed',threadId:'t',turnId:'turn',itemId:'read',status:'error',eventId:'b'},
 ]);
 assert.equal(result[0].activitySummary,'It needs to outlive a reconnect.');
 assert.equal(result[0].status,'error','a failed child operation remains expandable without replacing the group title');
 const fragmented=history.compact([
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'why',text:'The user asked about status. ',eventId:'r1'},
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'why',text:'precisely.',eventId:'r2',detailsDeferred:true},
 ]);
 assert.notEqual(fragmented[0].activitySummary,'precisely.');
});

test('collapsed reasoning carries its headline before body hydration, including an empty completion frame',()=>{
 const history=new MobileActivityHistory();
 const common={type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'thought'};
 const [row]=history.compact([
  {...common,text:'**Checking ',eventId:'r1'},
  {...common,detail:'preview behavior**\n\nRead the relevant implementation.',eventId:'r2'},
  {...common,text:'',title:'思考摘要',textComplete:true,eventId:'r3'},
 ]);
 assert.equal(row.activitySummary,'Checking preview behavior');
 assert.equal(row.activityCount,0);
 assert.equal(row.text,undefined,'the collapsed history must not send the full thought');
 assert.equal(history.group('t','r1|r3')[0].text,'**Checking ','opening the visible reasoning needs only the group request');
 assert.equal(history.group('t','r1|r3')[0].detailsDeferred,undefined);
});

test('adjacent glued reasoning headings summarize as the first block only',()=>{
 const history=new MobileActivityHistory();
 const [row]=history.compact([
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-a',text:'**Assessing root status**',eventId:'r1'},
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-b',text:'**Preparing the full gateway**',eventId:'r2'},
  {type:'reasoning.summary',threadId:'t',turnId:'turn',itemId:'rs-c',text:'**Checking release changes**',eventId:'r3'},
 ]);
 assert.equal(row.activitySummary,'Assessing root status');
});

test('subagent delivery remains a standalone receipt with its source and resume flag',()=>{
 const history=new MobileActivityHistory();
 const receipt={type:'tool.completed',threadId:'t',itemId:'subagent-notification:child',eventId:'b',status:'ok',
  messageSource:{kind:'thread',name:'复核',threadId:'child',resumed:true},detail:'Result text'};
 const rows=history.compact([
  {type:'tool.started',threadId:'t',itemId:'read',eventId:'a'},receipt,
  {type:'reasoning.summary',threadId:'t',text:'继续下一步。',eventId:'c'},
 ]);
 assert.equal(rows.length,3);
 assert.deepEqual(rows[1],receipt);
 assert.equal(rows[1].activityGroupId,undefined);
 const [large]=history.compact([{...receipt,detail:'x'.repeat(9000)}]);
 assert.deepEqual(large.messageSource,receipt.messageSource);
 assert.equal(large.detailsDeferred,true);
 assert.equal(large.detail.length,8000);
 const live=deferLiveActivityDetails({...receipt,detail:'x'.repeat(9000)});
 assert.deepEqual(live.messageSource,receipt.messageSource);
 assert.equal(live.activityGroupId,undefined);
});

test('compact activityCount aligns with Android nativeActivityItems across missing-turnId receipts, cross-turn reuse, snapshots, and attached file changes',()=>{
 const history=new MobileActivityHistory();
 const result=history.compact([
  // 1) tool-a: turn-1 启动，缺 turnId 的 output/completed/附属 file.changed 均合并为 1 项
  {type:'tool.started',threadId:'t',turnId:'turn-1',itemId:'call-1',eventId:'e1'},
  {type:'tool.output',threadId:'t',itemId:'call-1',eventId:'e2'},
  {type:'tool.completed',threadId:'t',commandId:'call-1',eventId:'e3'},
  {type:'file.changed',threadId:'t',itemId:'call-1',files:['a.ts'],eventId:'e4'},
  // 2) plan.updated 与 diff.updated 各自多次 snapshot 各合并为 1 项（共 2 项）
  {type:'plan.updated',threadId:'t',eventId:'p1'},
  {type:'plan.updated',threadId:'t',eventId:'p2'},
  {type:'diff.updated',threadId:'t',eventId:'d1'},
  {type:'diff.updated',threadId:'t',eventId:'d2'},
  // 3) 跨 turn 复用 call-shared（turn-1 与 turn-2 各算 1 项，共 2 项）
  {type:'tool.started',threadId:'t',turnId:'turn-1',itemId:'call-shared',eventId:'s1'},
  {type:'tool.completed',threadId:'t',turnId:'turn-1',itemId:'call-shared',eventId:'s2'},
  {type:'tool.started',threadId:'t',turnId:'turn-2',itemId:'call-shared',eventId:'s3'},
  {type:'tool.completed',threadId:'t',turnId:'turn-2',itemId:'call-shared',eventId:'s4'},
 ]);
 assert.equal(result[0].activityCount,5);
});
