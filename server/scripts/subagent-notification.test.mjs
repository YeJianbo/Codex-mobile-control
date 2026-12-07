import test from 'node:test';
import assert from 'node:assert/strict';
import {subagentNotificationEvent,enrichMessageSources,resumedSubagentNotification} from '../dist/services/messageSource.js';
import {EventHub} from '../dist/services/eventHub.js';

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
