// 全局活动的数据契约：首屏只报运行中的条目，token 按 actor 去重，
// 选中后才读消息。fixture 用临时 SQLite 建与 ZCode 相同的 dwf_* 表。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {projectKey, readActivity, readActivityDetail, readPeerGrant} from '../src/activity.mjs';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-'));
  const file = path.join(dir, 'db.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE dwf_run(id text primary key,parent_session_id text,cwd text,name text,script_text text,script_hash text,
      args_json text,tool_call_id text,resumed_from text,caps_max_concurrency integer not null,spent_tokens integer not null default 0,
      status text not null,result_json text,failure_json text,time_created integer not null,time_updated integer not null);
    CREATE TABLE dwf_actor(id integer primary key autoincrement,run_id text not null,site_id text not null,ordinal integer not null,
      name text,persona_json text,resolved_model text,session_id text,time_created integer not null,time_updated integer not null);
    CREATE TABLE dwf_node(id integer primary key autoincrement,run_id text not null,site_id text not null,ordinal integer not null,
      kind text not null,actor_site_id text,actor_ordinal integer,actor_seq integer,input_hash text not null,input_json text,
      status text not null,result_json text,error_json text,stats_json text,message_boundary integer,artifact_id text,
      time_created integer not null,time_updated integer not null);
    CREATE TABLE dwf_event(id integer primary key autoincrement,run_id text not null,sequence integer not null,type text not null,
      payload_json text not null,time_created integer not null);
    CREATE TABLE session(id text primary key,title text);
  `);
  db.prepare('INSERT INTO session(id,title) VALUES(?,?)').run('sess-1', '父会话');
  db.prepare(`INSERT INTO dwf_run(id,parent_session_id,cwd,name,caps_max_concurrency,spent_tokens,status,time_created,time_updated)
    VALUES(?,?,?,?,?,?,?,?,?)`).run('run-live', 'sess-1', 'F:\demo\alpha', '夜间审查', 4, 9999999, 'running', 1000, 5000);
  db.prepare(`INSERT INTO dwf_run(id,parent_session_id,cwd,name,caps_max_concurrency,spent_tokens,status,time_created,time_updated)
    VALUES(?,?,?,?,?,?,?,?,?)`).run('run-done', 'sess-1', 'F:\demo\alpha', '已结束', 4, 10, 'completed', 1000, 4000);
  for (const [site, ordinal, name, model] of [['actor#1', 1, '审查员', 'account/bigmodel/GLM-5.3'], ['actor#2', 1, '实施员', 'pi/ecnu-max']]) {
    db.prepare('INSERT INTO dwf_actor(run_id,site_id,ordinal,name,resolved_model,time_created,time_updated) VALUES(?,?,?,?,?,?,?)')
      .run('run-live', site, ordinal, name, model, 1000, 5000);
  }
  // 同一个 actor 两次重试：只按最大的一次计。
  const nodes = [
    ['ask#1', 1, 'actor#1', 1, 'completed', 300],
    ['ask#1', 2, 'actor#1', 1, 'running', 1000],
    ['ask#2', 1, 'actor#2', 1, 'running', 500],
  ];
  for (const [site, ordinal, actorSite, actorOrdinal, status, tokens] of nodes) {
    db.prepare(`INSERT INTO dwf_node(run_id,site_id,ordinal,kind,actor_site_id,actor_ordinal,input_hash,status,stats_json,time_created,time_updated)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('run-live', site, ordinal, 'ask', actorSite, actorOrdinal, 'h', status, JSON.stringify({tokens}), 1000, 5000);
  }
  db.prepare('INSERT INTO dwf_event(run_id,sequence,type,payload_json,time_created) VALUES(?,?,?,?,?)')
    .run('run-live', 1, 'log', JSON.stringify({type: 'log', message: '第 1 批完成'}), 4000);
  db.close();
  return {dir, file};
}

function withDb(file, run) {
  const previous = process.env.ZCODE_CLI_DB;
  process.env.ZCODE_CLI_DB = file;
  return Promise.resolve(run()).finally(() => {
    if (previous === undefined) delete process.env.ZCODE_CLI_DB;
    else process.env.ZCODE_CLI_DB = previous;
  });
}

const grants = {grants: [
  {id: '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f', leftId: 't1', rightId: 't2', leftProject: '/a/one', rightProject: '/b/two', maxMessages: 6, createdAt: '2026-12-10T09:00:00Z', revokedAt: null},
  {id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', leftId: 't3', rightId: 't4', leftProject: '/a/one', rightProject: '/b/two', maxMessages: 6, createdAt: '2026-12-10T08:00:00Z', revokedAt: '2026-12-10T08:30:00Z'},
]};

function transport(routes) {
  return async (route) => {
    if (routes[route]) return routes[route];
    if (route.startsWith('/api/threads?filter=running')) {
      return {threads: [{id: 'th-1', projectPath: 'F:/demo/beta', title: '普通会话', status: 'running', updatedAt: '2026-12-10T09:10:00Z', harness: 'codex'}]};
    }
    if (route === '/api/cross-harness/peer-grants') return grants;
    throw Error('unexpected ' + route);
  };
}

test('首屏只列运行中的条目，token 按 actor 去重，已结束的运行不出现', async () => {
  const {dir, file} = fixture();
  try {
    const result = await withDb(file, () => readActivity({transport: transport({})}));
    assert.equal(result.counts.running, 2);
    assert.equal(result.counts.zcode, 1);
    const zcode = result.projects.flatMap((group) => group.entries).find((entry) => entry.source === 'zcode');
    assert.equal(zcode.id, 'run-live');
    // 1000（actor#1 取大）+ 500（actor#2），而不是 300+1000+500。
    assert.equal(zcode.tokens, 1500);
    assert.equal(zcode.actor, '实施员');
    assert.equal(zcode.model, 'pi/ecnu-max');
    assert.deepEqual(zcode.steps, {done: 1, total: 3, running: 2, failed: 0});
    assert.equal(result.projects.some((group) => group.entries.some((entry) => entry.id === 'run-done')), false);
    // 已撤销的授权不进活动。
    assert.deepEqual(result.peerGrants.map((grant) => grant.id), ['9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f']);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('选中一条运行后才读它的节点与过程记录', async () => {
  const {dir, file} = fixture();
  try {
    const detail = await withDb(file, () => readActivityDetail({transport: transport({}), source: 'zcode', id: 'run-live'}));
    assert.equal(detail.title, '夜间审查');
    assert.equal(detail.nodes.length, 3);
    assert.deepEqual(detail.nodes.filter((node) => node.status === 'running').map((node) => node.title), ['审查员', '实施员']);
    assert.deepEqual(detail.events.map((event) => event.text), ['第 1 批完成']);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('普通会话按需读取协作消息并保留真实会话入口', async () => {
  const routes = {
    '/api/cross-harness/peer/activity?sessionId=th-1': {messages: [{
      messageId: 'm1', senderTaskId: 'th-2', targetTaskId: 'th-1', senderLabel: '评审', text: '请核对接口',
    }]},
  };
  const detail = await readActivityDetail({transport: transport(routes), source: 'thread', id: 'th-1',gatewayOrigin:'https://127.0.0.1:38457'});
  assert.equal(detail.openPath, 'https://127.0.0.1:38457/console#thread=th-1');
  assert.deepEqual(detail.nodes, []);
  assert.equal(detail.peerMessages[0]?.fromName, '评审');
  assert.equal(detail.peerMessages[0]?.text, '请核对接口');
});

test('Windows extended paths match the ordinary project key', () => {
  assert.equal(projectKey('\\\\?\\F:\\Code\\demo'),projectKey('F:/Code/demo'));
  assert.equal(projectKey('\\\\?\\UNC\\server\\repo'),projectKey('\\\\server\\repo'));
});

test('跨项目消息读的是授权自己的记录', async () => {
  const sent = [];
  const t = async (route) => {
    sent.push(route);
    return {messages: [
      {messageId: 'm1', direction: 'outgoing', senderTaskId: 't1', targetTaskId: 't2', text: '请核对接口', createdAt: '2026-12-10T09:01:00Z', state: 'completed'},
      {messageId: 'm2', direction: 'incoming', senderTaskId: 't2', targetTaskId: 't1', text: '核对完了', createdAt: '2026-12-10T09:02:00Z', state: 'completed'},
    ]};
  };
  const result = await readPeerGrant(t, '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f');
  assert.equal(sent[0], '/api/cross-harness/peer-grants/9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f/messages?limit=24');
  assert.deepEqual(result.messages.map((message) => message.id), ['m1', 'm2']);
});

test('无效授权 ID 不发请求', async () => {
  let called = false;
  await assert.rejects(readPeerGrant(async () => { called = true; }, '../etc'), /通信授权 ID 无效/);
  assert.equal(called, false);
});
