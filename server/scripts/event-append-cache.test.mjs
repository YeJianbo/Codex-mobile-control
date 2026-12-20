import test from 'node:test';
import assert from 'node:assert/strict';
import {ThreadEventCache} from '../public/thread-cache.js';
import {mergeEvents,retainCompleteConversationEvents,conversationBlocks,groupToolActivity} from '../public/console-core.js';

const delta=(id,threadId='active')=>({type:'message.delta',threadId,eventId:id,text:id});

test('ZCode native parts replace a uniquely matching streamed reply despite different item IDs',()=>{
  const a={...delta('a','zcode-test'),turnId:'turn',itemId:'turn:msg:0',text:'第一段'};
  const b={...a,eventId:'b',text:'第二段'};
  const saved={...a,eventId:'zcode-history:session:part',itemId:'part',text:'第一段第二段',textComplete:true};
  assert.deepEqual(mergeEvents([saved],[a,b]),[saved]);
  assert.deepEqual(mergeEvents([a,b],[saved]),[saved]);
  const other={...saved,eventId:'zcode-history:session:other',itemId:'other'};
  assert.deepEqual(mergeEvents([saved,other],[a,b]),[saved,other,a,b]);
  assert.deepEqual(mergeEvents([saved],[{...a,turnId:'another'},b]),[saved,{...a,turnId:'another'},b]);
  assert.deepEqual(mergeEvents([saved],[a,b,{...a,eventId:'repeat-a',itemId:'repeat'},{...b,eventId:'repeat-b',itemId:'repeat'}]).length,5);
  assert.deepEqual(mergeEvents([a],[saved]),[saved]);
  const done={type:'turn.completed',threadId:'zcode-test',turnId:'turn',eventId:'zcode-history:session:end',status:'completed'};
  assert.deepEqual(mergeEvents([a,{...b,itemId:'turn:retry:1'}],[saved,done]),[saved,done]);
});

test('streaming appends keep their lookup warm without reading old event IDs again',()=>{
  let reads=0;
  const history=Array.from({length:5000},(_,i)=>({type:'message.delta',threadId:'active',get eventId(){reads++;return 'old-'+i;},text:'old'}));
  const cache=new ThreadEventCache(()=>'active');cache.set('active',history);
  cache.append('active',delta('first'));const built=reads;
  for(let i=0;i<300;i++)cache.append('active',delta('new-'+i));
  assert.equal(reads,built);
  const current=cache.get('active');
  assert.equal(cache.append('active',delta('old-4999')),current);
  assert.equal(reads,built);assert.equal(current.length,5301);
  assert.equal(history.length,5000);
});

test('background appends weigh only the new event and retain exact cache accounting',()=>{
  let reads=0;
  const old={...delta('old','other'),get text(){reads++;return 'large'.repeat(1000);},files:['a.js'],fileChanges:[{path:'a.js',added:2}]};
  const cache=new ThreadEventCache(()=>'active');cache.set('other',[old]);const measured=reads;
  for(let i=0;i<40;i++)cache.append('other',{...delta('new-'+i,'other'),images:[{id:'image',name:'image.png'}]});
  assert.equal(reads,measured);
  assert.equal(cache.weights.get('other'),cache.weight(cache.get('other')));
});

test('receipts deduplicate by request while preserving other submissions and ignored ID aliases',()=>{
  const user={type:'user.message',threadId:'t',eventId:'saved',requestId:'one',text:'same'};
  const receipt={...user,eventId:'receipt'},second={...user,eventId:'second',requestId:'two'};
  const otherThread={...user,threadId:'other',eventId:'other'};
  const cache=new ThreadEventCache(()=>'t');cache.set('t',[user,receipt]);
  let expected=mergeEvents([user,receipt],[]);
  for(const event of [receipt,second,otherThread,delta('receipt','t'),second]){
    expected=mergeEvents(expected,[event]);
    assert.deepEqual(cache.append('t',event),expected);
  }
});

test('history replacement, deletion and clear discard identities from the old snapshot',()=>{
  const cache=new ThreadEventCache(()=>'active');
  cache.append('active',delta('old'));const branch=cache.get('active');
  cache.append('active',delta('later'));
  cache.set('active',branch);
  assert.deepEqual(cache.append('active',delta('later')).map(row=>row.eventId),['old','later']);
  cache.set('active',[delta('replacement')]);
  assert.deepEqual(cache.append('active',delta('old')).map(row=>row.eventId),['replacement','old']);
  cache.delete('active');assert.equal(cache.eventIndexes.size,0);
  assert.deepEqual(cache.append('active',delta('old')),[delta('old')]);
  cache.clear();assert.equal(cache.eventIndexes.size,0);assert.equal(cache.weights.size,0);
});

test('whole-turn trimming removes old identities and leaves long current turns intact',()=>{
  const user=id=>({type:'user.message',threadId:'active',eventId:id});
  const cache=new ThreadEventCache(()=>'active');
  cache.set('active',[user('old'),delta('a'),user('current'),delta('b')]);
  const previous=cache.get('active');
  assert.deepEqual(cache.append('active',delta('b'),2),previous.slice(2));
  assert.deepEqual(cache.append('active',delta('old'),3).map(row=>row.eventId),['current','b','old']);
  const long=[user('long'),...Array.from({length:30},(_,i)=>delta('long-'+i))];
  assert.equal(retainCompleteConversationEvents(long,3),long);
  cache.set('active',long);cache.append('active',delta('next'),3);
  const current=cache.get('active');assert.equal(current.length,32);
  assert.equal(cache.append('active',delta('next'),3),current);
});

test('growth and conversation selection keep inactive budgets and index eviction intact',()=>{
  let active='active';const cache=new ThreadEventCache(()=>active,1,2000);
  cache.append('active',delta('a'));cache.append('first',delta('b','first'));
  cache.append('second',delta('c','second'));assert(!cache.has('first'));assert(!cache.eventIndexes.has('first'));
  cache.append('second',{...delta('big','second'),text:'x'.repeat(2000)});
  assert(!cache.has('second'));assert(!cache.eventIndexes.has('second'));
  cache.append('active',{...delta('big'),text:'x'.repeat(2000)});assert(cache.has('active'));
  active='next';cache.append('next',delta('next','next'));
  assert(!cache.has('active'));assert(!cache.eventIndexes.has('active'));
});

test('coalesced stream absorbs duplicate live fragments without dropping newer deltas',()=>{
  const base={type:'message.delta',threadId:'pi-1',turnId:'turn-1',itemId:'reply:4'};
  const f0={...base,eventId:'d0',text:'Z'};
  const f1={...base,eventId:'d1',text:'Code E'};
  const f2={...base,eventId:'d2',text:'CNU'};
  const f3={...base,eventId:'d3',text:'!'};
  const coalesced={...f0,text:'ZCode ECNU'};
  assert.deepEqual(mergeEvents([coalesced],[f0,f1,f2,f3]),[coalesced,f3]);
  const rBase={type:'reasoning.summary',threadId:'pi-1',turnId:'turn-1',itemId:'think:1'};
  const r0={...rBase,eventId:'r0',text:'先'};
  const r1={...rBase,eventId:'r1',text:'快照',textSnapshot:true};
  const r2={...rBase,eventId:'r2',text:'尾'};
  const r3={...rBase,eventId:'r3',text:'!'};
  const rCoalesced={...r0,text:'快照尾',textSnapshot:true};
  assert.deepEqual(mergeEvents([rCoalesced],[r0,r1,r2,r3]),[rCoalesced,r3]);
});

test('coalesced stream handles interleaved transient events and missing head fragments without duplicating text',()=>{
  const base={type:'message.delta',threadId:'pi-1',turnId:'turn-1',itemId:'reply:4'};
  const f0={...base,eventId:'d0',text:'第一段',createdAt:'2026-01-01T00:00:01.000Z'};
  const ext={type:'ext.status',threadId:'pi-1',turnId:'turn-1',key:'pi',text:'running',eventId:'ext-1'};
  const f1={...base,eventId:'d1',text:'第二段',createdAt:'2026-01-01T00:00:01.200Z'};
  const f2={...base,eventId:'d2',text:'第三段',createdAt:'2026-01-01T00:00:01.400Z'};
  const newer={...base,eventId:'d3',text:'!',createdAt:'2026-01-01T00:00:01.800Z'};
  const coalesced={...f0,text:'第一段第二段第三段',updatedAt:'2026-01-01T00:00:01.400Z'};
  // Interleaved transient control event must not break absorption of f1/f2.
  assert.deepEqual(mergeEvents([coalesced],[f0,ext,f1,f2,newer]),[coalesced,ext,newer]);
  // Missing head f0 on reconnect/mid-stream must still absorb trailing f1/f2 without dropping newer '!'.
  assert.deepEqual(mergeEvents([coalesced],[f1,f2,newer]),[coalesced,newer]);
});

test('multi-reply ZCode turns and duplicated AGY commentary do not repeat in blocks',()=>{
  const s1={type:'message.delta',threadId:'zcode-t',turnId:'t1',itemId:'t1:msg:0',eventId:'l1',text:'前半'};
  const s2={type:'message.delta',threadId:'zcode-t',turnId:'t1',itemId:'t1:msg:1',eventId:'l2',text:'后半'};
  const h1={type:'message.delta',threadId:'zcode-t',turnId:'t1',itemId:'p1',eventId:'zcode-history:s:p1',text:'前半补全',textComplete:true};
  const h2={type:'message.delta',threadId:'zcode-t',turnId:'t1',itemId:'p2',eventId:'zcode-history:s:p2',text:'后半补全',textComplete:true};
  assert.deepEqual(mergeEvents([s1,s2],[h1,h2]),[h1,h2]);

  const agyEvents=[
    {type:'user.message',threadId:'agy-t',turnId:'turn-1',eventId:'u1',text:'问'},
    {type:'message.delta',threadId:'agy-t',turnId:'turn-1',itemId:'turn-1:1',eventId:'c1',phase:'commentary',text:'第一句进度。\n'},
    {type:'tool.started',threadId:'agy-t',turnId:'turn-1',itemId:'tool-1',eventId:'t1',title:'run'},
    {type:'message.delta',threadId:'agy-t',turnId:'turn-1',itemId:'turn-1:2',eventId:'c2',phase:'commentary',text:'完整最终答复。'},
    {type:'message.delta',threadId:'agy-t',turnId:'turn-1',itemId:'turn-1:final',eventId:'f1',phase:'final_answer',textComplete:true,text:'第一句进度。\n完整最终答复。'},
    {type:'turn.completed',threadId:'agy-t',turnId:'turn-1',eventId:'end-1',status:'completed'},
  ];
  const blocks=groupToolActivity(conversationBlocks(agyEvents,'agy-t'));
  const process=blocks.find(b=>b.type==='process.completed');
  assert(process,'expected collapsed process group');
  const processTexts=(process.children||[]).filter(c=>c.type==='message.delta').map(c=>c.text);
  assert.deepEqual(processTexts,[]);
  const finals=blocks.filter(b=>b.type==='message.delta'&&b.phase==='final_answer').map(b=>b.text);
  assert.deepEqual(finals,['第一句进度。\n完整最终答复。']);

  const lateBase={type:'message.delta',threadId:'zcode-t',turnId:'t-late',itemId:'t-late:msg:3'};
  const lateCoalesced={...lateBase,eventId:'d0',text:'Radix Dialog 继续查：',createdAt:'2026-12-02T00:35:01.209Z',updatedAt:'2026-12-02T00:35:03.896Z'};
  const lateF1={...lateBase,eventId:'d1',text:'ix Dialog ',createdAt:'2026-12-02T00:35:01.592Z'};
  const lateF2={...lateBase,eventId:'d2',text:'继续查：',createdAt:'2026-12-02T00:35:03.896Z'};
  const lateNewer={...lateBase,eventId:'d3',text:'新段落',createdAt:'2026-12-02T00:35:05.000Z'};
  assert.deepEqual(mergeEvents([lateCoalesced],[lateCoalesced,lateF1,lateF2,lateNewer]),[lateCoalesced,lateNewer]);
});
