// Web timeline contract for the Pi state events the gateway now publishes.
//
// These pin that the Web conversation layer keeps `queue.updated` and
// `thinking.level` as first-class blocks instead of dropping them into the
// generic/unknown path, and that a guided user message keeps its steer flag —
// that flag is what the bubble badge reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import {applyExtUiEvent,conversationBlocks,consumeExtEditorText,replaceExtUiState} from '../public/console-core.js';

const threadId='pi-web-test';

test('native queue and thinking level survive the conversation block builder',()=>{
  const blocks=conversationBlocks([
    {type:'turn.started',threadId,turnId:'t1'},
    {type:'queue.updated',threadId,turnId:'t1',steering:[{text:'改方向'}],followUp:[{text:'再说一句'}]},
    {type:'thinking.level',threadId,turnId:'t1',level:'high'},
  ],threadId);
  const queue=blocks.find(block=>block.type==='queue.updated');
  assert.deepEqual(queue.steering,[{text:'改方向'}]);
  assert.deepEqual(queue.followUp,[{text:'再说一句'}]);
  const thinking=blocks.find(block=>block.type==='thinking.level');
  assert.equal(thinking.level,'high');
});

test('a guided message keeps steer:true for the delivery badge',()=>{
  const blocks=conversationBlocks([{type:'user.message',threadId,text:'改为检查错误处理',steer:true}],threadId);
  assert.equal(blocks.length,1);
  assert.equal(blocks[0].steer,true);
  assert.equal(blocks[0].text,'改为检查错误处理');
});

test('a queued delivery keeps its status so the badge can say 已排队',()=>{
  const blocks=conversationBlocks([{type:'user.message',threadId,text:'稍后执行',status:'queued'}],threadId);
  assert.equal(blocks[0].status,'queued');
});

test('extension status/widget/editor events never become timeline blocks',()=>{
  const blocks=conversationBlocks([
    {type:'user.message',threadId,text:'先跑检查'},
    {type:'ext.status',threadId,key:'进度',text:'正在检查…'},
    {type:'ext.widget',threadId,key:'git',lines:['main +3 −1'],placement:'aboveComposer'},
    {type:'ext.editor',threadId,text:'预填'},
  ],threadId);
  assert.equal(blocks.length,1);
  assert.equal(blocks[0].type,'user.message');
});

test('ext.status sets and clears per key with latest-wins',()=>{
  let state=new Map();
  state=applyExtUiEvent(state,threadId,{type:'ext.status',key:'进度',text:'第一步'});
  state=applyExtUiEvent(state,threadId,{type:'ext.status',key:'进度',text:'第二步'});
  state=applyExtUiEvent(state,threadId,{type:'ext.status',key:'另一个',text:'并行'});
  assert.deepEqual(state.get(threadId).statuses,{进度:'第二步',另一个:'并行'});
  state=applyExtUiEvent(state,threadId,{type:'ext.status',key:'进度'});
  assert.deepEqual(state.get(threadId).statuses,{另一个:'并行'});
  // Clearing the last key leaves an empty state rather than a stale entry.
  state=applyExtUiEvent(state,threadId,{type:'ext.status',key:'另一个'});
  assert.deepEqual(state.get(threadId).statuses,{});
});

test('ext.widget keeps placement and clears on missing lines',()=>{
  let state=applyExtUiEvent(new Map(),threadId,{type:'ext.widget',key:'git',lines:['main','+3 −1']});
  assert.deepEqual(state.get(threadId).widgets.git,{lines:['main','+3 −1'],placement:'aboveComposer'});
  state=applyExtUiEvent(state,threadId,{type:'ext.widget',key:'git',lines:['x'],placement:'belowComposer'});
  assert.equal(state.get(threadId).widgets.git.placement,'belowComposer');
  state=applyExtUiEvent(state,threadId,{type:'ext.widget',key:'git'});
  assert.deepEqual(state.get(threadId).widgets,{});
});

test('ext.editor is consumed once and replayed writes are ignored',()=>{
  let state=applyExtUiEvent(new Map(),threadId,{type:'ext.editor',text:'预填内容',replayed:true});
  assert.equal(consumeExtEditorText(state,threadId),undefined);
  state=applyExtUiEvent(state,threadId,{type:'ext.editor',text:'预填内容'});
  const consumed=consumeExtEditorText(state,threadId);
  assert.equal(consumed.text,'预填内容');
  // Consuming twice must not re-apply a stale composer write.
  assert.equal(consumeExtEditorText(consumed.next,threadId),undefined);
});

test('settings snapshot replaces the whole extUi state authoritatively',()=>{
  let state=applyExtUiEvent(new Map(),threadId,{type:'ext.status',key:'进度',text:'旧值'});
  state=replaceExtUiState(state,threadId,{statuses:{},widgets:{}});
  assert.deepEqual(state.get(threadId),{statuses:{},widgets:{}});
  state=replaceExtUiState(state,threadId,{statuses:{新:'值'},widgets:{w:{lines:['a'],placement:'belowComposer'}}});
  assert.deepEqual(state.get(threadId).statuses,{新:'值'});
  assert.deepEqual(state.get(threadId).widgets.w.placement,'belowComposer');
});
