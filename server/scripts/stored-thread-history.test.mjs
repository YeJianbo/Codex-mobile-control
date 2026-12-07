import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';

test('worker reads preserve messages, defer operation bodies and invalidate pruned prefixes',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'stored-thread-history-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const {closeHistoryWorkers}=await import('../dist/services/historyWorkers.js');
 const store=new StateStore();let db;
 try{
   await store.load();
   const put=event=>store.appendEvent({threadId:'t',...event});
   await put({type:'turn.started',eventId:'start',turnId:'one'});
   await put({type:'message.delta',eventId:'answer',itemId:'reply',text:'complete answer'});
   await put({type:'reasoning.summary',eventId:'reason',text:'full reasoning'});
   await put({type:'tool.completed',eventId:'operation',title:'Run command',detail:'large output '.repeat(2000)});
   await put({type:'diff.updated',eventId:'old-diff',turnId:'one',diff:'old patch'});
   await put({type:'diff.updated',eventId:'new-diff',turnId:'one',diff:'+++ b/test.ts\n@@ -1 +1 @@\n-old\n+new'});
   await put({type:'tool.completed',eventId:'internal',detail:'codex_internal_context'});
   const original=await store.readThreadEvents('t');
   assert.deepEqual(original,store.eventsForThread('t'));
   const preview=await store.readThreadEvents('t',true);
   assert.equal(preview.some(e=>e.eventId==='internal'),false);
   assert.equal(preview.find(e=>e.eventId==='answer').text,'complete answer');
   assert.equal(preview.find(e=>e.eventId==='operation').detailsDeferred,true);
   assert.equal(preview.find(e=>e.eventId==='operation').detail,undefined);
   assert.deepEqual(preview.find(e=>e.eventId==='new-diff').fileChanges,[{path:'test.ts',added:1,removed:1}]);
   assert.equal(store.eventsForIds('t',['old-diff'])[0].diff,'old patch');
   assert.equal(store.eventsForIds('t',['operation'])[0].detail,'large output '.repeat(2000));
   const live=await store.readThreadEvents('t','live');
   assert.equal(live.find(e=>e.eventId==='reason').text,'full reasoning');
   await put({type:'message.delta',eventId:'appended',text:'new text'});
   assert.equal((await store.readThreadEvents('t')).at(-1).eventId,'appended');
   // Evict the main replay ring before cutting the disk prefix.
   for(let i=0;i<1001;i++)await store.appendEvent({threadId:'other',type:'message.delta',eventId:`other-${i}`,text:'x'});
   db=new DatabaseSync(path.join(home,'state.sqlite'));
   db.prepare("DELETE FROM codex_live_events WHERE thread_id='t' AND seq<(SELECT seq FROM codex_live_events WHERE event_key='appended')").run();
   assert.deepEqual((await store.readThreadEvents('t')).map(e=>e.eventId),['appended']);
   await store.appendEvent({threadId:'antigravity-test',type:'message.delta',eventId:'external',text:'external complete answer'});
   assert.equal((await store.readThreadEvents('antigravity-test'))[0].text,'external complete answer');
   await verifyHistoryPages(store);
 }finally{
   db?.close();store.close();await closeHistoryWorkers();await rm(home,{recursive:true,force:true});
 }
});

async function verifyHistoryPages(store){
 const {readStoredThreadEvents}=await import('../dist/services/storedThreadHistory.js');
 const {selectConversationTurns,selectConversationPage}=await import('../dist/services/codexSessions.js');
 assert.deepEqual(await readStoredThreadEvents('antigravity-empty',false,undefined,false,{count:180}),[]);
 const threadId='antigravity-paged';
  for(let turn=0;turn<30;turn++){
   await store.appendEvent({threadId,type:'user.message',eventId:`u-${turn}`,text:`prompt ${turn}`});
   for(let i=0;i<40;i++)await store.appendEvent({threadId,type:'message.delta',eventId:`a-${turn}-${i}`,itemId:`a-${turn}`,text:`${turn}:${i}|`});
   await store.appendEvent({threadId,type:'turn.completed',eventId:`end-${turn}`,status:'completed'});
  }
  const full=await readStoredThreadEvents(threadId);
  for(const turns of [1,4,30,50]){
   const page=await readStoredThreadEvents(threadId,false,undefined,false,{turns});
   assert.deepEqual(selectConversationTurns(page,turns),selectConversationTurns(full,turns));
   assert.equal(page.length>selectConversationTurns(page,turns).length,full.length>selectConversationTurns(full,turns).length);
   // Each reply's 40 fragments fold into one event: user + answer + end.
   if(turns===4)assert.equal(page.length,5*3,'only the requested turns plus one older exchange reach the main thread');
  }
  for(const count of [20,80,200,2000]){
   const page=await readStoredThreadEvents(threadId,false,undefined,false,{count});
   assert.deepEqual(selectConversationPage(page,count),selectConversationPage(full,count));
   assert.equal(page.length>selectConversationPage(page,count).length,full.length>selectConversationPage(full,count).length);
  }
  await store.appendEvent({threadId,type:'message.delta',eventId:'ongoing',text:'unfinished turn'});
  const current=await readStoredThreadEvents(threadId);
  const page=await store.readThreadEvents(threadId,false,undefined,{turns:2});
  assert.deepEqual(selectConversationTurns(page,2),selectConversationTurns(current,2),'the replay ring must not duplicate the selected response');
  assert.equal((await readStoredThreadEvents(threadId)).length,current.length,'an earlier bounded read cannot truncate later full-history reads');
  for(const liveId of ['zcode-live-repeat','antigravity-live-repeat']){
    await store.appendEvent({threadId:liveId,type:'user.message',eventId:`${liveId}:u1`,turnId:'t1',text:'check'});
    await store.appendEvent({threadId:liveId,type:'reasoning.summary',eventId:`${liveId}:r0`,turnId:'t1',itemId:'t1:reasoning:1',createdAt:'2026-12-02T00:34:35.731Z',text:'先查'});
    await store.appendEvent({threadId:liveId,type:'reasoning.summary',eventId:`${liveId}:r1`,turnId:'t1',itemId:'t1:reasoning:1',createdAt:'2026-12-02T00:34:36.017Z',text:'封装层'});
    await store.appendEvent({threadId:liveId,type:'message.delta',eventId:`${liveId}:m0`,turnId:'t1',itemId:'t1:msg:3',createdAt:'2026-12-02T00:34:36.018Z',text:'**关键发现：全项目 0'});
    await store.appendEvent({threadId:liveId,type:'message.delta',eventId:`${liveId}:m1`,turnId:'t1',itemId:'t1:msg:3',createdAt:'2026-12-02T00:34:37.229Z',text:' 处原生 <dialog>**\n\n'});
    const rows=await store.readThreadEvents(liveId,true,undefined,{turns:10});
    assert.deepEqual(rows.filter(e=>e.type==='message.delta').map(e=>e.text),['**关键发现：全项目 0 处原生 <dialog>**\n\n']);
    assert.equal(rows.filter(e=>e.type==='reasoning.summary').length,1);
  }
}
