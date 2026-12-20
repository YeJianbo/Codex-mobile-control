// The native watcher must publish turn.completed from the assistant row's
// completion timestamp, not only from the running→terminal status flip: the
// DB heuristic reads a long turn's quiet stretch as idle, and the missed flip
// silently swallowed unread markers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {zcodeNativeSessions,watchZcodeSessions} from '../dist/services/zcodeNativeSessions.js';

const iso=at=>new Date(at).toISOString();
const session=(status,completedAt,revision)=>({sessionId:'s1',completedAt,revision:String(revision),model:'',
  thread:{id:'zcode-s1',projectPath:'/p',title:'t',status,createdAt:iso(0),updatedAt:iso(completedAt||revision)}});
const fakeStore=completion=>({threads:[],readAgentMeta:()=>({}),writeAgentMeta:()=>{},mergeAgentSessionMetaBatch:async()=>[],upsertThread:async()=>({}),isThreadHidden:()=>false,
  threadReadStates:async ids=>({completions:new Map(ids.map(id=>[id,{completedAt:completion,unreadSeen:false}])),manual:new Map(),readThrough:new Map()}),
  recordNativeCompletion:async(_id,at)=>{const advanced=at>completion;if(advanced)completion=at;return advanced;}});

test('a turn that ends after a quiet-stretch misread still marks unread',async t=>{
  const original=zcodeNativeSessions.list.bind(zcodeNativeSessions);
  t.after(()=>{zcodeNativeSessions.list=original;});
  const events=[];
  let current=[session('completed',1000,1)];
  zcodeNativeSessions.list=async()=>current;
  const close=await watchZcodeSessions(fakeStore(0),{publish:event=>events.push(event)},()=>false);
  t.after(()=>close());
  // First sighting of an already-completed session only sets the baseline.
  await new Promise(resolve=>setTimeout(resolve,1400));
  assert.equal(events.filter(event=>event.type==='turn.completed').length,0);
  // The turn really ends later: the completion marker advances, the flip
  // never happened because the heuristic read the quiet stretch as idle.
  current=[session('completed',5000,2)];
  await new Promise(resolve=>setTimeout(resolve,1400));
  const completions=events.filter(event=>event.type==='turn.completed');
  assert.deepEqual(completions.map(event=>event.createdAt),[iso(5000)]);
  assert.equal(completions[0].status,'completed');
});

test('a completion recorded while the watcher was down is published on restart',async t=>{
  const original=zcodeNativeSessions.list.bind(zcodeNativeSessions);
  t.after(()=>{zcodeNativeSessions.list=original;});
  const events=[];
  zcodeNativeSessions.list=async()=>[session('completed',9000,1)];
  const store=fakeStore(4000),hub={publish:event=>events.push(event)};
  const saved=session('completed',4000,0).thread;
  store.threads.push(saved);
  store.upsertThread=async next=>Object.assign(saved,next);
  const close=await watchZcodeSessions(store,hub,()=>false);
  t.after(()=>close());
  await new Promise(resolve=>setTimeout(resolve,1400));
  assert.deepEqual(events.filter(event=>event.type==='turn.completed').map(event=>event.createdAt),[iso(9000)]);
  await new Promise(resolve=>setTimeout(resolve,1200));
  // No duplicates on later scans or when a fresh watcher sees the same end marker.
  await close();
  // A pre-upgrade mirror already saw this turn, but only persisted the
  // earlier mobile completion. Restart must not mark the old turn unread.
  const legacy=fakeStore(4000);
  legacy.threads.push({...saved});
  const closeLegacy=await watchZcodeSessions(legacy,hub,()=>false);
  await closeLegacy();
  assert.equal((await legacy.threadReadStates(['zcode-s1'])).completions.get('zcode-s1')?.completedAt,4000);
  const closeAgain=await watchZcodeSessions(store,hub,()=>false);
  t.after(()=>closeAgain());
  assert.equal(events.filter(event=>event.type==='turn.completed').length,1);
});
