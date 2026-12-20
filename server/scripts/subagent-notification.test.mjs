import test from 'node:test';
import assert from 'node:assert/strict';
import {subagentNotificationEvent,enrichMessageSources,resumedSubagentNotification} from '../src/services/messageSource.ts';
import {EventHub} from '../src/services/eventHub.ts';

const wrap=value=>`<subagent_notification>\n${JSON.stringify(value)}\n</subagent_notification>`;

test('only idle-parent delivery marks a callback as a resumed reply boundary, including history reload',async()=>{
 const input=wrap({agent_id:'child',agent_name:'界面修复',status:{completed:'done'}});
 assert.equal(subagentNotificationEvent(input,'parent').messageSource.resumed,undefined);
 const resumed=resumedSubagentNotification(input);
 assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.resumed,true);
 assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.name,'界面修复');
 assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.threadId,'child');
 assert.equal(resumedSubagentNotification(resumed),resumed);
 const events=await enrichMessageSources([{type:'user.message',threadId:'parent',turnId:'new-turn',text:resumed}]);
 assert.equal(events[0].messageSource.resumed,true);assert.equal(events[0].turnId,'new-turn');
 assert.equal(events[0].type,'tool.completed');assert.equal(events[0].detail,'done');
 assert.equal(resumedSubagentNotification(input+'\n用户的问题'),input+'\n用户的问题');
});

test('live callback guidance becomes an activity before persistence and publication',async()=>{
 const saved=[],seen=[],hub=new EventHub({events:[],appendEvent:async event=>saved.push(event)});
 const unsubscribe=hub.subscribe(event=>seen.push(event));
 try{
  const input=wrap({agent_id:'worker',status:{completed:'native result'}});
  hub.publish({type:'user.message',threadId:'parent',eventId:'callback',text:input,steer:true});
  hub.publish({type:'user.message',threadId:'parent',eventId:'quote',text:input+'\n请解释这个结果'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(saved[0].type,'tool.completed');assert.equal(saved[0].detail,'native result');assert.equal(saved[0].text,undefined);
  assert.equal(seen[0].eventId,'callback');assert.equal(seen[1].type,'user.message');assert.match(seen[1].text,/请解释/);
 }finally{unsubscribe();}
});
test('new agent_path notifications render as folded tool results with decoded Markdown',()=>{
 const body='1. 修改 [file.ts](/work/file.ts:12)\n2. 验证通过';
 const result=subagentNotificationEvent(wrap({agent_path:'child',status:{completed:body}}),'parent');
 assert.equal(result.type,'tool.completed');assert.equal(result.title,'子代理已完成');assert.equal(result.status,'ok');
 assert.equal(result.detail,body);assert.equal(result.messageSource.threadId,'child');
});
test('legacy agent IDs work; failure status is retained without turning quoted user text into a notification',()=>{
 const input=wrap({agent_id:'child',status:{errored:'fixture error'}});
 assert.equal(subagentNotificationEvent(input,'parent').status,'error');
 assert.equal(subagentNotificationEvent('请解释：\n'+input,'parent'),undefined);
 assert.equal(subagentNotificationEvent('<subagent_notification>not json</subagent_notification>','parent'),undefined);
});
test('batched subagent notifications keep both results without exposing protocol envelopes',()=>{
 const result=subagentNotificationEvent(wrap({agent_path:'a',status:{completed:'first\nresult'}})+'\n'+wrap({agent_path:'b',status:{errored:'second result'}}),'parent');
 assert.equal(result.type,'tool.completed');assert.equal(result.status,'error');
 assert(result.detail.includes('first\nresult'));assert(result.detail.includes('second result'));
 assert(!result.detail.includes('subagent_notification'));
});
test('already persisted raw notification bubbles are normalized while retaining history identity',async()=>{
 const events=await enrichMessageSources([{type:'user.message',threadId:'parent',eventId:'saved',createdAt:'2026-10-20T00:00:00Z',text:wrap({agent_path:'child',status:{completed:'done\nnext'}})}],new Map([['child','Sol 子代理']]));
 assert.equal(events[0].type,'tool.completed');assert.equal(events[0].eventId,'saved');
 assert.equal(events[0].detail,'done\nnext');assert.equal(events[0].messageSource.name,'Sol 子代理');
 assert.equal(events[0].text,undefined);
});

// New short delivery format: labeled lines only, never the result body.
const shortCallback=({title='子代理已完成：界面修复',error,child='child-1',resumed=false}={})=>[
 title,
 '模型：deepseek::ecnu',
 '子任务：task-1',
 '轮次：round-1',
 ...(child?[`子任务会话：${child}`]:[]),
 ...(error?[`错误：${error}`]:[]),
 ...(resumed?['已自动接续父任务']:[]),
 '完整结果不在本消息中。请用状态/读取工具按任务 ID task-1 查看完整结果后接续父任务，不要重复派发已完成的工作。',
].join('\n');

test('short callbacks parse to the same structured receipt as the legacy envelope',()=>{
 const result=subagentNotificationEvent(shortCallback(),'parent');
 assert.equal(result.type,'tool.completed');assert.equal(result.title,'子代理已完成');assert.equal(result.status,'ok');
 assert.equal(result.itemId,'subagent-notification:child-1');
 assert.equal(result.messageSource.threadId,'child-1');assert.equal(result.messageSource.name,'界面修复');
 assert.equal(result.messageSource.resumed,undefined);
 assert.match(result.detail,/轮次：round-1/);assert.match(result.detail,/按任务 ID task-1 查看/);
 // Dedupe parity: the legacy envelope for the same child keys identically.
 assert.equal(subagentNotificationEvent(wrap({agent_id:'child-1',status:{completed:'done'}}),'parent').itemId,result.itemId);
 // The notification state machine resolves legacy rounds by the 轮次： line.
 assert.equal(/(?:^|\n)轮次：([^\s\n]+)/.exec(shortCallback())?.[1],'round-1');
});

test('short callbacks keep failure/stopped status and default naming without a child session',()=>{
 const failed=subagentNotificationEvent(shortCallback({title:'子代理执行失败',error:'boom',child:''}),'parent');
 assert.equal(failed.status,'error');assert.equal(failed.title,'子代理执行失败');
 assert.equal(failed.itemId,'subagent-notification:task-1');assert.equal(failed.messageSource.name,'子代理');
 assert.match(failed.detail,/错误：boom/);
 const stopped=subagentNotificationEvent(shortCallback({title:'子代理已停止'}),'parent');
 assert.equal(stopped.status,'cancelled');
});

test('short callbacks mark only idle-parent delivery as resumed, idempotently',async()=>{
 const input=shortCallback();
 assert.equal(subagentNotificationEvent(input,'parent').messageSource.resumed,undefined);
 const resumed=resumedSubagentNotification(input);
 assert.equal(subagentNotificationEvent(resumed,'parent').messageSource.resumed,true);
 assert.equal(resumedSubagentNotification(resumed),resumed);
 const events=await enrichMessageSources([{type:'user.message',threadId:'parent',eventId:'short-saved',turnId:'new-turn',text:resumed}]);
 assert.equal(events[0].type,'tool.completed');assert.equal(events[0].eventId,'short-saved');
 assert.equal(events[0].messageSource.resumed,true);assert.equal(events[0].text,undefined);
});

test('quoted or incomplete short text is not a notification',()=>{
 assert.equal(subagentNotificationEvent(shortCallback()+'\n请解释这条结果','parent'),undefined);
 assert.equal(subagentNotificationEvent('请看：\n'+shortCallback(),'parent'),undefined);
 const noInstruction=shortCallback().split('\n').slice(0,-1).join('\n');
 assert.equal(subagentNotificationEvent(noInstruction,'parent'),undefined);
 const wrongTask=shortCallback().replace('按任务 ID task-1 查看','按任务 ID task-2 查看');
 assert.equal(subagentNotificationEvent(wrongTask,'parent'),undefined);
 assert.equal(resumedSubagentNotification(shortCallback()+'\n用户的问题'),shortCallback()+'\n用户的问题');
});
