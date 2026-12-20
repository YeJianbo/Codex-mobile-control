// huddle-stream.js（主进程受控流核心）无头验证：SSE 分帧解析（含跨块
// 残余、心跳注释、多行 data）、单例生命周期（重复 start 不重开、stop 后
// 迟到回调静默、end 只报一次）。不连真实网关。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {parseSseBuffer, createHuddleStreamSession} = require('./huddle-stream.js');

test('parseSseBuffer：完整帧、心跳注释、跨块残余与多行 data', () => {
  const first = parseSseBuffer('data: {"revision":1}\n\n: heartbeat\ndata: {"revision":2}\n\ndata: {"rev');
  assert.deepEqual(first.messages, ['{"revision":1}', '{"revision":2}']);
  assert.equal(first.rest, 'data: {"rev');
  const second = parseSseBuffer(first.rest + 'ision":3}\n\n');
  assert.deepEqual(second.messages, ['{"revision":3}']);
  assert.equal(second.rest, '');
  const multi = parseSseBuffer('data: line1\ndata: line2\n\n');
  assert.deepEqual(multi.messages, ['line1\nline2']);
  const crlf = parseSseBuffer('data: {"a":1}\r\n\r\n');
  assert.deepEqual(crlf.messages, ['{"a":1}']);
  assert.deepEqual(parseSseBuffer(''), {messages: [], rest: ''});
  assert.deepEqual(parseSseBuffer(': heartbeat\n\n'), {messages: [], rest: ''});
});

test('createHuddleStreamSession：单例启动、转发快照、stop 销毁且迟到回调静默', () => {
  let opens = 0;
  let destroys = 0;
  let upstream;
  const snapshots = [];
  const ends = [];
  const session = createHuddleStreamSession({
    open: (cb) => {
      opens += 1;
      upstream = cb;
      return () => { destroys += 1; };
    },
    onSnapshot: (raw) => snapshots.push(raw),
    onEnd: (err) => ends.push(err ? String(err.message || err) : null),
  });
  session.start();
  session.start();
  assert.equal(opens, 1, '重复 start 不重开上游');
  assert.equal(session.active, true);
  upstream.onChunk('data: {"revision":1}\n\ndata: {"rev');
  upstream.onChunk('ision":2}\n\n');
  assert.deepEqual(snapshots, ['{"revision":1}', '{"revision":2}']);
  session.stop();
  assert.equal(destroys, 1);
  assert.equal(session.active, false);
  // stop 后的迟到 chunk/end 必须静默（面板已关，不再投递）。
  upstream.onChunk('data: {"revision":3}\n\n');
  upstream.onEnd(new Error('late'));
  assert.deepEqual(snapshots, ['{"revision":1}', '{"revision":2}']);
  assert.deepEqual(ends, []);
  session.start();
  assert.equal(opens, 1, 'stop 后不再启动（生命周期终结）');
});

test('createHuddleStreamSession：上游结束只报一次 end', () => {
  let upstream;
  const ends = [];
  const session = createHuddleStreamSession({
    open: (cb) => { upstream = cb; return () => {}; },
    onSnapshot: () => {},
    onEnd: (err) => ends.push(err ? String(err.message || err) : null),
  });
  session.start();
  upstream.onEnd(new Error('ECONNRESET'));
  upstream.onEnd(new Error('ECONNRESET'));
  assert.deepEqual(ends, ['ECONNRESET']);
  assert.equal(session.active, false);
});
