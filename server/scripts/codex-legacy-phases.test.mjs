import test from 'node:test';
import assert from 'node:assert/strict';
import {inferLegacyMessagePhases} from '../src/services/codexSessions.ts';

const turn=(id,texts,phases=[])=>[
  {type:'turn.started',threadId:'t',turnId:id},
  ...texts.map((text,index)=>({type:'message.delta',threadId:'t',text,itemId:`${id}-${index}`,...(phases[index]?{phase:phases[index]}:{})})),
  {type:'turn.completed',threadId:'t',turnId:id,status:'completed'},
];
const phases=events=>events.filter(event=>event.type==='message.delta').map(event=>event.phase);

test('legacy turns fold every assistant update except the last answer',()=>{
  const events=turn('one',['progress 1','progress 2','progress 3','answer']);
  const result=inferLegacyMessagePhases(events);
  assert.deepEqual(phases(result),['commentary','commentary','commentary',undefined]);
  assert.deepEqual(phases(events),[undefined,undefined,undefined,undefined],'the cached history stays unmodified');
});

test('recorded phases are preserved and an explicit final answer folds all legacy messages',()=>{
  const events=turn('one',['progress 1','progress 2'],['commentary']);
  events.splice(-1,0,{type:'message.delta',threadId:'t',text:'answer',itemId:'answer',phase:'final_answer'});
  assert.deepEqual(phases(inferLegacyMessagePhases(events)),['commentary','commentary','final_answer']);
});

test('a single legacy assistant message remains the answer',()=>{
  assert.deepEqual(phases(inferLegacyMessagePhases(turn('one',['answer']))),[undefined]);
});

test('each turn is inferred independently, including an unfinished last turn',()=>{
  const events=[...turn('one',['progress','answer']),...turn('two',['progress a','progress b']).slice(0,-1)];
  assert.deepEqual(phases(inferLegacyMessagePhases(events)),['commentary',undefined,'commentary',undefined]);
});
