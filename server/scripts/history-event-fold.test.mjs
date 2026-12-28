import test from 'node:test';
import assert from 'node:assert/strict';
import {coalesceMessageDeltas,filterUncoveredRecentEvents} from '../src/services/historyEventFold.ts';
import {gatewayPolicy} from '../src/services/gatewayPolicy.ts';

test('missing-head coverage matches JS for suffixes, interior matches and snapshots',()=>{
  const merged='one two three';
  for(const text of ['',merged,'three','two','absent'])for(const timed of [false,true])for(const snapshot of [false,true]){
    const expected=text&&(merged===text||merged.endsWith(text)||(timed&&merged.includes(text)))
      ?1:!snapshot&&!merged.includes(text)?2:0;
    assert.equal(gatewayPolicy.history_tail_action(+!!text,+merged.endsWith(text),+merged.includes(text),+timed,+snapshot),expected);
  }
});

test('reasoning and message fragments fold only inside their own streamed run',()=>{
  const base={threadId:'pi-1',turnId:'turn-1',itemId:'item-1'};
  const events=[
    {type:'reasoning.summary',...base,eventId:'r1',createdAt:'2026-01-01T00:00:01.000Z',text:'先读'},
    {type:'reasoning.summary',...base,eventId:'r2',createdAt:'2026-01-01T00:00:01.100Z',text:'文件'},
    {type:'reasoning.summary',...base,eventId:'r3',createdAt:'2026-01-01T00:00:01.200Z',text:'快照',textSnapshot:true},
    {type:'reasoning.summary',...base,eventId:'r4',createdAt:'2026-01-01T00:00:01.300Z',text:'后'},
    {type:'message.delta',...base,itemId:'item-1',eventId:'m1',createdAt:'2026-01-01T00:00:02.000Z',text:'回答'},
    {type:'message.delta',...base,itemId:'item-1',eventId:'m2',createdAt:'2026-01-01T00:00:02.100Z',text:'完成'},
    {type:'tool.started',...base,itemId:'tool-1',eventId:'t1',title:'Bash'},
    {type:'message.delta',...base,itemId:'item-1',eventId:'m3',createdAt:'2026-01-01T00:00:03.000Z',text:'续'},
  ];
  const folded=coalesceMessageDeltas(events);
  assert.deepEqual(folded.map(event=>[event.type,event.eventId,event.text]),[
    ['reasoning.summary','r1','快照后'],
    ['message.delta','m1','回答完成'],
    ['tool.started','t1',undefined],
    ['message.delta','m3','续'],
  ]);
  assert.equal(folded[0].createdAt,'2026-01-01T00:00:01.000Z');
  assert.equal(folded[0].updatedAt,'2026-01-01T00:00:01.300Z');
  assert.equal(folded[1].updatedAt,'2026-01-01T00:00:02.100Z');
  assert.equal(folded[3].updatedAt,undefined);
});

test('filterUncoveredRecentEvents drops raw recent deltas already folded into complete history',()=>{
  const base={type:'message.delta',threadId:'zcode-1',turnId:'t1',itemId:'t1:msg:3'};
  const e0={...base,eventId:'e0',createdAt:'2026-12-02T00:34:36.018Z',text:'**关键发现：全项目 0'};
  const e1={...base,eventId:'e1',createdAt:'2026-12-02T00:34:37.229Z',text:' 处原生 <dialog>**'};
  const newer={...base,eventId:'e2',createdAt:'2026-12-02T00:34:38.000Z',text:'后续新增'};
  const coalesced=coalesceMessageDeltas([e0,e1])[0];
  assert.deepEqual(filterUncoveredRecentEvents([e0,e1,newer],[coalesced]),[newer]);
  assert.deepEqual(filterUncoveredRecentEvents([e1,newer],[coalesced]),[newer]);
  assert.deepEqual(filterUncoveredRecentEvents([coalesced,e1,newer],[coalesced]),[newer]);

  const rBase={type:'reasoning.summary',threadId:'agy-1',turnId:'t2',itemId:'t2:reasoning:1'};
  const r0={...rBase,eventId:'r0',createdAt:'2026-12-02T00:35:01.000Z',detailsDeferred:true};
  const r1={...rBase,eventId:'r1',createdAt:'2026-12-02T00:35:01.200Z',detailsDeferred:true};
  const r2={...rBase,eventId:'r2',createdAt:'2026-12-02T00:35:01.500Z',detailsDeferred:true};
  const deferredCoalesced={...r0,updatedAt:'2026-12-02T00:35:01.200Z',detailsDeferred:true};
  assert.deepEqual(filterUncoveredRecentEvents([r0,r1,r2],[deferredCoalesced]),[r2]);
});
