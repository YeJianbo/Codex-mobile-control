// session-tail.mjs（分屏被动 tap 中心）无头验证：扇出、eventId 去重
// （网关重连 replay）、无订阅零滞留、单个订阅者退订不影响同会话其他
// 订阅者（同会话单聊旁路场景）、最后一个退订释放 ring、异常订阅者隔离。
// 不连真实网关、不启动适配器。
import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionTailHub, lightTailEvent} from './session-tail.mjs';

const ev = (id, extra = {}) => ({eventId: id, threadId: 'sess-1', type: 'message.completed', text: '行-' + id, ...extra});

test('lightTailEvent：过滤流式碎片与空文本，保留文件事件', () => {
  assert.equal(lightTailEvent({type: 'message.delta', text: 'x'}), null);
  assert.equal(lightTailEvent({type: 'tool.output', text: 'x'}), null);
  assert.equal(lightTailEvent({type: 'turn.started'}).type, 'turn.started');
  assert.equal(lightTailEvent({type: 'message.delta', phase: 'commentary', text: '核对额度'}).text, '核对额度');
  assert.equal(lightTailEvent({type: 'message.delta', phase: 'final_answer', text: '结果'}), null);
  assert.equal(lightTailEvent({type: 'tool.completed', itemId: 'x', status: 'failed'}).itemId, 'x');
  assert.equal(lightTailEvent(null), null);
  assert.equal(lightTailEvent('nope'), null);
  const file = lightTailEvent({eventId: 'e1', threadId: 's1', type: 'file.changed', files: ['a.ts']});
  assert.equal(file.id, 'e1');
  assert.deepEqual(file.files, ['a.ts']);
  const tool = lightTailEvent({eventId: 'e2', threadId: 's1', type: 'tool.started', toolName: 'apply', detail: 'a.ts'});
  assert.equal(tool.toolName, 'apply');
});

test('publish 无订阅者时零滞留；订阅后扇出且 ring 有界', () => {
  const hub = new SessionTailHub();
  assert.equal(hub.publish('sess-1', ev('e0')), false);
  assert.equal(hub.snapshot('sess-1').length, 0);
  const got = [];
  const unsub = hub.subscribe('sess-1', (light) => got.push(light.id));
  assert.equal(hub.subscriberCount('sess-1'), 1);
  for (let i = 1; i <= 60; i += 1) assert.equal(hub.publish('sess-1', ev('e' + i)), true);
  assert.equal(got.length, 60);
  assert.equal(hub.snapshot('sess-1').length, 40, 'ring 上限 40');
  assert.equal(hub.snapshot('sess-1')[0].id, 'e21');
  unsub();
});

test('同 eventId 只投递一次（重连 replay 去重），无 id 事件不去重', () => {
  const hub = new SessionTailHub();
  const got = [];
  hub.subscribe('sess-1', (light) => got.push(light.text));
  hub.publish('sess-1', ev('dup'));
  hub.publish('sess-1', ev('dup'));
  hub.publish('sess-1', {threadId: 'sess-1', type: 'message.completed', text: '无编号'});
  hub.publish('sess-1', {threadId: 'sess-1', type: 'message.completed', text: '无编号'});
  assert.deepEqual(got, ['行-dup', '无编号', '无编号']);
});

test('一个订阅者退订不影响同会话其他订阅者；最后一个退订释放 ring', () => {
  const hub = new SessionTailHub();
  const a = [];
  const b = [];
  const unsubA = hub.subscribe('sess-1', (light) => a.push(light.id));
  const unsubB = hub.subscribe('sess-1', (light) => b.push(light.id));
  hub.publish('sess-1', ev('e1'));
  unsubA();
  assert.equal(hub.subscriberCount('sess-1'), 1);
  hub.publish('sess-1', ev('e2'));
  assert.deepEqual(a, ['e1'], '已退订者不再收到');
  assert.deepEqual(b, ['e1', 'e2'], '同会话其他订阅者（单聊旁路）继续收到');
  assert.equal(hub.snapshot('sess-1').length, 2, '仍有订阅者时 ring 保留');
  unsubB();
  assert.equal(hub.subscriberCount('sess-1'), 0);
  assert.equal(hub.sessionCount(), 0);
  assert.equal(hub.snapshot('sess-1').length, 0, '最后一个退订释放 ring');
  assert.equal(hub.publish('sess-1', ev('e3')), false);
});

test('异常订阅者不中断其他订阅者与 publish', () => {
  const hub = new SessionTailHub();
  const got = [];
  hub.subscribe('sess-1', () => { throw new Error('boom'); });
  hub.subscribe('sess-1', (light) => got.push(light.id));
  assert.equal(hub.publish('sess-1', ev('e1')), true);
  assert.deepEqual(got, ['e1']);
});

test('多会话隔离：A 的事件不投给 B 的订阅者', () => {
  const hub = new SessionTailHub();
  const a = [];
  const b = [];
  hub.subscribe('sess-a', (light) => a.push(light.id));
  hub.subscribe('sess-b', (light) => b.push(light.id));
  hub.publish('sess-a', ev('ea'));
  hub.publish('sess-b', ev('eb'));
  assert.deepEqual(a, ['ea']);
  assert.deepEqual(b, ['eb']);
  assert.equal(hub.sessionCount(), 2);
});

test('非法订阅参数返回空退订且不爆炸', () => {
  const hub = new SessionTailHub();
  assert.equal(typeof hub.subscribe('', () => {}), 'function');
  assert.equal(typeof hub.subscribe('sess-1', null), 'function');
  assert.equal(hub.sessionCount(), 0);
  assert.equal(hub.snapshot('不存在').length, 0);
});
