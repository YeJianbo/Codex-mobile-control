import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createGeminiSubagentMcpTools,
  geminiWorkspaceManagement,
  addGeminiWorkspace,
  remoteWorkspaceView,
} from '../src/services/geminiSubagentMcp.js';
import {CrossHarnessTasks, geminiVirtualPeerId} from '../src/services/crossHarnessTasks.js';
import {geminiWorkspacePolicy} from '../src/services/subagentPolicy.js';

// The local management page and the remote MCP caller are two different
// audiences for the same allowlist. The page may show a directory so an
// operator can recognise a project; the remote caller must only receive the
// opaque id it is allowed to use plus the permission it holds.
const config = {
  port: 25821,
  publicUrl: 'https://gemini.example.com/mcp',
  workspaces: [{id: 'gateway', label: '控制台', path: 'F:/Code/Codex-mobile-control', access: 'write'}],
  models: ['zcode::ecnu-max'],
  oauth: {
    issuer: 'https://auth.example.com',
    introspectionUrl: 'http://127.0.0.1:9100/introspect',
    introspectionClientId: 'client',
    introspectionClientSecret: 'secret-secret-secret',
    clientId: 'gemini',
    subject: 'subject-1',
  },
};

function fixtureDirectory(raw = config) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-'));
  const file = path.join(directory, 'gemini-mcp.json');
  fs.writeFileSync(file, JSON.stringify(raw));
  return {directory, file};
}

const tasks = {
  create: async () => { throw Error('not used'); },
  belongsTo: () => false,
  inspect: async () => { throw Error('not used'); },
  followup: async () => { throw Error('not used'); },
  stop: async () => { throw Error('not used'); },
};

test('the remote workspace view exposes only id, label and access', () => {
  const view = remoteWorkspaceView({
    id: 'project-a1b2c3d4e5f60718',
    label: '演示项目',
    path: 'F:/Code/private-project',
    access: 'read',
  });
  assert.deepEqual(Object.keys(view).sort(), ['access', 'id', 'label']);
  assert.equal(JSON.stringify(view).includes('private-project'), false);
});

test('the local management response keeps directories for the page', async () => {
  const {directory, file} = fixtureDirectory();
  try {
    const projects = [{id: 'a1b2c3d4e5f60718', name: '另一个项目', path: 'F:/other'}];
    const result = await geminiWorkspaceManagement(file, projects);
    assert.equal(result.configured, true);
    assert.equal(result.publicUrl, config.publicUrl);
    assert.equal(result.workspaces[0].path, 'F:/Code/Codex-mobile-control');
    assert.deepEqual(result.availableProjects, projects);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('an unconfigured gateway answers with an empty, explicit state', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-'));
  try {
    const result = await geminiWorkspaceManagement(path.join(directory, 'missing.json'), []);
    assert.deepEqual(result, {configured: false, workspaces: [], availableProjects: []});
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('list_workspaces over MCP never returns a filesystem path', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-project-'));
  try {
    const {createServer} = await createGeminiSubagentMcpTools({
      ...config,
      workspaces: [{id: 'gateway', label: '控制台', path: root, access: 'write'}],
    }, {tasks, models: async () => [], validateProject: async (value) => value});
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({name: 'fixture', version: '1.0.0'});
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({name: 'list_workspaces', arguments: {}});
      const text = result.content?.[0]?.text || '';
      assert.match(text, /"id":"gateway"/);
      assert.match(text, /"access":"write"/);
      // The directory the operator configured is never part of the answer.
      assert.equal(text.includes(root.replace(/\\/g, '\\\\')), false);
      assert.equal(text.includes(root), false);
      const payload = JSON.parse(text);
      assert.deepEqual(payload.workspaces, [{id: 'gateway', label: '控制台', access: 'write'}]);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('the MCP discovery metadata carries no secret or directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-project-'));
  try {
    const {createGeminiSubagentMcp} = await import('../src/services/geminiSubagentMcp.js');
    const {app} = await createGeminiSubagentMcp({
      ...config,
      workspaces: [{id: 'gateway', label: '控制台', path: root, access: 'write'}],
    }, {tasks, models: async () => [], validateProject: async (value) => value});
    try {
      const response = await app.inject({method: 'GET', url: '/.well-known/oauth-protected-resource'});
      const body = response.json();
      assert.equal(body.resource, config.publicUrl);
      assert.deepEqual(Object.keys(body).sort(), ['authorization_servers', 'bearer_methods_supported', 'resource', 'resource_name', 'scopes_supported']);
      assert.equal(response.body.includes('secret-secret'), false);
      assert.equal(response.body.includes(root), false);
      // A request without a bearer token is refused before any tool runs.
      const tools = await app.inject({
        method: 'POST', url: '/mcp',
        payload: {jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'list_workspaces', arguments: {}}},
      });
      assert.equal(tools.statusCode, 401);
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('adding an existing project records it once and rejects a duplicate', async () => {
  const {directory, file} = fixtureDirectory();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-project-'));
  try {
    const projects = [{id: 'a1b2c3d4e5f60718', name: '演示', path: root}];
    const added = await addGeminiWorkspace(file, projects, {projectId: 'a1b2c3d4e5f60718', access: 'read'});
    assert.equal(added.configured, true);
    assert.equal(added.workspaces.length, 2);
    assert.equal(added.workspaces[1].id, 'project-a1b2c3d4e5f60718');
    assert.equal(added.workspaces[1].access, 'read');
    assert.deepEqual(added.availableProjects, []);
    await assert.rejects(
      addGeminiWorkspace(file, projects, {projectId: 'a1b2c3d4e5f60718', access: 'read'}),
      /已在远程 MCP 白名单中/,
    );
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('adding an unregistered project id is refused before any write', async () => {
  const {directory, file} = fixtureDirectory();
  try {
    await assert.rejects(
      addGeminiWorkspace(file, [], {projectId: 'ffffffffffffffff', access: 'write'}),
      /请先在网关登记这个项目/,
    );
    assert.equal(fs.existsSync(file + '.workspaces.json'), false);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('adding a project that is not a directory is refused', async () => {
  const {directory, file} = fixtureDirectory();
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-file-'));
  const notDirectory = path.join(parent, 'file.txt');
  fs.writeFileSync(notDirectory, 'x');
  try {
    await assert.rejects(
      addGeminiWorkspace(file, [{id: 'a1b2c3d4e5f60718', name: '文件', path: notDirectory}], {
        projectId: 'a1b2c3d4e5f60718', access: 'read',
      }),
      /项目目录当前无法访问/,
    );
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
    fs.rmSync(parent, {recursive: true, force: true});
  }
});

test('an invalid magic id or access value is rejected by the schema', async () => {
  const {directory, file} = fixtureDirectory();
  try {
    await assert.rejects(addGeminiWorkspace(file, [], {projectId: 'short', access: 'read'}));
    await assert.rejects(addGeminiWorkspace(file, [], {projectId: 'a1b2c3d4e5f60718', access: 'admin'}));
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

// A remote peer has no task row and no sender field of its own: every peer tool
// answers for the parent/project the adapter derived from the OAuth identity and
// the allowlisted workspace, and passes that one workspace as the mailbox scope.
// The fake port records exactly what the adapter hands the mailbox.
function fakePeer() {
  const calls = {targets: [], history: [], claim: [], send: []};
  const peer = {
    targets: async (parentId, projectPath, roots) => {
      calls.targets.push({parentId, projectPath, roots});
      return [
        // The address local agents drop messages at inside the remote inbox.
        {taskId: 'gemini-peer', label: 'Gemini 远端', virtual: true, childId: null, model: null},
        {taskId: '11111111-1111-4111-8111-111111111111', label: '本地任务', virtual: false, childId: 'child-1', model: 'zcode::ecnu-max'},
      ];
    },
    history: async (parentId, projectPath, options, roots) => {
      calls.history.push({parentId, projectPath, options, roots});
      return [{
        messageId: 'incoming-1', parentId, projectPath, direction: 'outbound', state: 'queued',
        taskId: 'gemini-peer', targetTaskId: 'gemini-peer', text: '已完成', depth: 0,
      }];
    },
    claim: async (parentId, projectPath, options, roots) => {
      calls.claim.push({parentId, projectPath, options, roots});
      return [{
        messageId: 'incoming-1', parentId, projectPath, direction: 'outbound', state: 'claimed',
        taskId: 'gemini-peer', targetTaskId: 'gemini-peer', text: '已完成', depth: 0,
      }];
    },
    send: async (parentId, projectPath, input, roots) => {
      calls.send.push({parentId, projectPath, input, roots});
      return {messageId: 'outgoing-1', state: 'queued'};
    },
  };
  return {peer, calls};
}

// Task rows are addressed by whatever parent the adapter derived, so the map is
// filled after the first peer tool call reports that parent.
function parentedTasks(rows) {
  return {
    create: async () => { throw Error('not used'); },
    belongsTo: (taskId, parentId) => rows.get(taskId)?.parentId === parentId,
    inspect: async (taskId) => {
      const row = rows.get(taskId);
      if (!row) throw Error('子任务不存在');
      return {id: taskId, parentId: row.parentId, projectPath: row.projectPath, model: 'zcode::ecnu-max', state: 'completed', result: ''};
    },
    followup: async () => { throw Error('not used'); },
    stop: async () => { throw Error('not used'); },
  };
}

async function peerClient(config, ports) {
  const {createServer} = await createGeminiSubagentMcpTools(config, ports);
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({name: 'fixture', version: '1.0.0'});
  await client.connect(clientTransport);
  return {client, close: async () => { await client.close(); await server.close(); }};
}

test('remote Huddle searches idle workspace sessions before limiting results or resolving a recipient', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-huddle-visible-'));
  const idle = [
    ...Array.from({length: 55}, (_, index) => ({sessionId: 'codex-' + index, name: 'Codex ' + index, harness: 'codex'})),
    {sessionId: 'antigravity-hive', name: 'Agent Hive', harness: 'antigravity'},
    {sessionId: 'pi-hive', name: 'Agent Hive', harness: 'pi'},
  ];
  const sent = [];
  const scoped = {...config, workspaces: [{...config.workspaces[0], path: root}]};
  try {
    const fixture = await peerClient(scoped, {
      tasks, models: async () => [], validateProject: async value => value,
      huddle: {
        snapshot: async () => ({soloAgents: [], groups: []}),
        idleAgents: async (project, matches, limit) => {
          assert.equal(project, fs.realpathSync.native(root));
          return idle.filter(matches).slice(0, limit);
        },
        huddleExternalSend: async (_parent, _project, input) => {
          sent.push(input.targetTaskId);
          return {state: 'inboxed'};
        },
        huddleExternalMessages: async () => ({messages: []}),
      },
    });
    try {
      const discover = (query, limit) => fixture.client.callTool({name: 'discover_agents',
        arguments: {workspaceId: 'gateway', query, limit}});
      const result = await discover('hive', 2);
      assert.equal(result.isError, undefined);
      const entries = JSON.parse(result.content[0].text);
      assert.deepEqual(entries.agents.map(({agentId,harness,status}) => ({agentId,harness,status})), [
        {agentId: 'antigravity-hive', harness: 'antigravity', status: 'idle'},
        {agentId: 'pi-hive', harness: 'pi', status: 'idle'},
      ]);
      const send = target => fixture.client.callTool({name: 'huddle_send',
        arguments: {workspaceId: 'gateway', ...target, kind: 'ask', message_id: 'hive-review', text: 'Review'}});
      const exact = await send({agentId: 'antigravity-hive'});
      assert.equal(exact.isError, undefined);
      assert.deepEqual(sent, ['antigravity-hive']);
      assert.equal((await send({name: 'Agent Hive'})).isError, true);
      assert.deepEqual(sent, ['antigravity-hive']);
    } finally {
      await fixture.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

const ownTaskId = '22222222-2222-4222-8222-222222222222';
const foreignParentTaskId = '33333333-3333-4333-8333-333333333333';
const otherProjectTaskId = '44444444-4444-4444-8444-444444444444';

function toolNames(tools) {
  return tools.tools.map(tool => tool.name).sort();
}

test('peer tools exist only when the mailbox port is injected', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-peer-'));
  try {
    const scoped = {...config, workspaces: [{id: 'gateway', label: '控制台', path: root, access: 'write'}]};
    const legacy = await peerClient(scoped, {tasks, models: async () => [], validateProject: async value => value});
    try {
      const names = toolNames(await legacy.client.listTools());
      assert.deepEqual(names, [
        'followup_subagent', 'get_subagent_status', 'list_subagent_models', 'list_workspace_directory',
        'list_workspaces', 'read_workspace_file', 'start_subagent', 'stop_subagent',
      ]);
      // An old gateway has no mailbox to answer for, so the call does not exist.
      const missing = await legacy.client.callTool({name: 'list_peer_targets', arguments: {workspaceId: 'gateway'}});
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /not found/i);
    } finally {
      await legacy.close();
    }
    const {peer} = fakePeer();
    const wired = await peerClient(scoped, {tasks, models: async () => [], validateProject: async value => value, peer});
    try {
      assert.deepEqual(toolNames(await wired.client.listTools()), [
        'claim_peer_messages', 'followup_subagent', 'get_subagent_status', 'list_peer_targets', 'list_subagent_models',
        'list_workspace_directory', 'list_workspaces', 'read_peer_messages', 'read_workspace_file', 'send_peer_message',
        'start_subagent', 'stop_subagent',
      ]);
    } finally {
      await wired.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a peer message only reaches a task of the same parent and workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-peer-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-peer-other-'));
  const {peer, calls} = fakePeer();
  const rows = new Map();
  const client = await peerClient({
    ...config,
    workspaces: [
      {id: 'gateway', label: '控制台', path: root, access: 'write'},
      {id: 'other', label: '另一个项目', path: elsewhere, access: 'read'},
    ],
  }, {tasks: parentedTasks(rows), models: async () => [], validateProject: async value => value, peer});
  try {
    const listed = await client.client.callTool({name: 'list_peer_targets', arguments: {workspaceId: 'gateway'}});
    const payload = JSON.parse(listed.content[0].text);
    assert.equal(payload.workspaceId, 'gateway');
    // Only a real task of this parent and project remains: the virtual inbox
    // address the local agents write to is not a target a remote peer may use.
    assert.deepEqual(payload.targets, [{taskId: '11111111-1111-4111-8111-111111111111', label: '本地任务', model: 'zcode::ecnu-max'}]);
    // The parent is derived from the OAuth identity and the workspace, and it is
    // the only thing the port ever receives as the sender.
    const parentId = calls.targets[0].parentId;
    assert.match(parentId, /^gemini-remote:[a-f0-9]{64}$/);
    assert.equal(calls.targets[0].projectPath, fs.realpathSync(root));
    assert.deepEqual(calls.targets[0].roots, [fs.realpathSync(root)]);
    assert.equal(listed.content[0].text.includes(fs.realpathSync(root)), false);

    rows.set(ownTaskId, {parentId, projectPath: root});
    rows.set(foreignParentTaskId, {parentId: 'gemini-remote:' + 'a'.repeat(64), projectPath: root});
    rows.set(otherProjectTaskId, {parentId, projectPath: elsewhere});

    const sent = await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-1', text: '请核对这个模块',
    }});
    const sentPayload = JSON.parse(sent.content[0].text);
    assert.equal(sentPayload.targetTaskId, ownTaskId);
    assert.deepEqual(sentPayload.message, {messageId: 'outgoing-1', state: 'queued'});
    assert.equal(calls.send.length, 1);
    assert.equal(calls.send[0].parentId, parentId);
    assert.equal(calls.send[0].projectPath, fs.realpathSync(root));
    assert.equal(calls.send[0].input.targetTaskId, ownTaskId);
    assert.equal(calls.send[0].input.text, '请核对这个模块');
    assert.equal(calls.send[0].input.replyTo, undefined);
    // The request id is what makes a lost response cheap to retry.
    assert.equal(calls.send[0].input.clientRequestId, 'gemini-' + createHash('sha256')
      .update(JSON.stringify([parentId, 'ask-1'])).digest('hex'));
    await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-1', text: '请核对这个模块',
    }});
    assert.equal(calls.send[1].input.clientRequestId, calls.send[0].input.clientRequestId);
    await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-2', text: '补充一句', replyTo: 'incoming-1',
    }});
    assert.notEqual(calls.send[2].input.clientRequestId, calls.send[0].input.clientRequestId);
    assert.equal(calls.send[2].input.replyTo, 'incoming-1');

    const foreign = await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: foreignParentTaskId, requestId: 'ask-3', text: 'hi',
    }});
    assert.equal(foreign.isError, true);
    assert.match(foreign.content[0].text, /Task not found in this workspace\./);

    // The remote peer's own inbox address is not a task it may send to.
    const self = await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: 'gemini-peer', requestId: 'ask-3b', text: 'hi',
    }});
    assert.equal(self.isError, true);
    assert.match(self.content[0].text, /cannot message itself/);

    // Same parent but a task of another allowlisted project is still refused.
    const crossed = await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: otherProjectTaskId, requestId: 'ask-4', text: 'hi',
    }});
    assert.equal(crossed.isError, true);
    assert.match(crossed.content[0].text, /Task not found in this workspace\./);
    assert.equal(calls.send.length, 3);

    // A second workspace answers for its own parent, never the first one.
    await client.client.callTool({name: 'list_peer_targets', arguments: {workspaceId: 'other'}});
    assert.notEqual(calls.targets[1].parentId, parentId);
    assert.equal(calls.targets[1].projectPath, fs.realpathSync(elsewhere));
    assert.deepEqual(calls.targets[1].roots, [fs.realpathSync(elsewhere)]);
    assert.equal(toolNames(await client.client.listTools()).includes('get_subagent_status'), true);
    // Every mailbox call carried exactly the workspace it was asked about.
    for (const call of [...calls.targets, ...calls.history, ...calls.claim, ...calls.send]) {
      assert.deepEqual(call.roots, [call.projectPath]);
    }
  } finally {
    await client.close();
    fs.rmSync(root, {recursive: true, force: true});
    fs.rmSync(elsewhere, {recursive: true, force: true});
  }
});

test('peer history polls with a bounded limit and rejects a modelled sender', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-peer-'));
  const {peer, calls} = fakePeer();
  const client = await peerClient({...config, workspaces: [{id: 'gateway', label: '控制台', path: root, access: 'read'}]}, {
    tasks: parentedTasks(new Map()), models: async () => [], validateProject: async value => value, peer,
  });
  try {
    const defaulted = await client.client.callTool({name: 'read_peer_messages', arguments: {workspaceId: 'gateway'}});
    const payload = JSON.parse(defaulted.content[0].text);
    assert.equal(payload.limit, 20);
    // The local directory never reaches the remote caller, even though the
    // mailbox view carries it.
    assert.deepEqual(payload.messages, [{
      messageId: 'incoming-1', direction: 'outbound', state: 'queued',
      taskId: 'gemini-peer', targetTaskId: 'gemini-peer', text: '已完成', depth: 0,
    }]);
    assert.equal(defaulted.content[0].text.includes(fs.realpathSync(root)), false);
    assert.deepEqual(calls.history[0].options, {limit: 20});
    await client.client.callTool({name: 'read_peer_messages', arguments: {workspaceId: 'gateway', limit: 5}});
    assert.deepEqual(calls.history[1].options, {limit: 5});
    for (const limit of [0, 101, 2.5, '5']) {
      const result = await client.client.callTool({name: 'read_peer_messages', arguments: {workspaceId: 'gateway', limit}});
      assert.equal(result.isError, true);
    }
    assert.equal(calls.history.length, 2);

    // Claiming is its own call: it takes the waiting messages once and leaves
    // them readable in the history above.
    const claimed = await client.client.callTool({name: 'claim_peer_messages', arguments: {workspaceId: 'gateway'}});
    const claimedPayload = JSON.parse(claimed.content[0].text);
    assert.equal(claimedPayload.limit, 10);
    assert.equal(claimedPayload.messages[0].state, 'claimed');
    assert.equal(claimedPayload.messages[0].messageId, 'incoming-1');
    assert.equal(claimed.content[0].text.includes(fs.realpathSync(root)), false);
    assert.deepEqual(calls.claim[0].options, {limit: 10});
    await client.client.callTool({name: 'claim_peer_messages', arguments: {workspaceId: 'gateway', limit: 20}});
    assert.deepEqual(calls.claim[1].options, {limit: 20});
    for (const limit of [0, 21]) {
      const result = await client.client.callTool({name: 'claim_peer_messages', arguments: {workspaceId: 'gateway', limit}});
      assert.equal(result.isError, true);
    }
    assert.equal(calls.claim.length, 2);

    // The MCP annotations say what each call really does: reading is read-only,
    // claiming writes mailbox state without destroying anything, and both are
    // idempotent; sending queues durable work rather than pushing to the peer.
    const annotations = Object.fromEntries((await client.client.listTools()).tools.map(tool => [tool.name, tool.annotations]));
    assert.deepEqual(
      [annotations.read_peer_messages?.readOnlyHint, annotations.read_peer_messages?.idempotentHint],
      [true, true],
    );
    assert.deepEqual(
      [annotations.claim_peer_messages?.readOnlyHint, annotations.claim_peer_messages?.destructiveHint, annotations.claim_peer_messages?.idempotentHint],
      [false, false, true],
    );
    assert.deepEqual(
      [annotations.send_peer_message?.readOnlyHint, annotations.send_peer_message?.destructiveHint, annotations.send_peer_message?.idempotentHint],
      [false, false, true],
    );

    // The peer identity is never taken from the model: an extra sender, parent
    // or project argument is refused by the strict schema.
    for (const extra of [{sender: ownTaskId}, {parentId: 'x'}, {projectPath: root}, {senderTaskId: ownTaskId}]) {
      const result = await client.client.callTool({name: 'send_peer_message', arguments: {
        workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-9', text: 'hi', ...extra,
      }});
      assert.equal(result.isError, true);
    }
    for (const args of [
      {workspaceId: 'gateway', targetTaskId: ownTaskId, text: 'hi'},
      {workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-9', text: '   '},
      {workspaceId: 'gateway', targetTaskId: 'not-a-uuid', requestId: 'ask-9', text: 'hi'},
      {workspaceId: 'missing', targetTaskId: ownTaskId, requestId: 'ask-9', text: 'hi'},
      {workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-9', text: 'x'.repeat(20_001)},
      {workspaceId: 'gateway', targetTaskId: ownTaskId, requestId: 'ask-9', text: 'hi', replyTo: 7},
    ]) {
      const result = await client.client.callTool({name: 'send_peer_message', arguments: args});
      assert.equal(result.isError, true);
    }
    assert.equal(calls.send.length, 0);
  } finally {
    await client.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

// The durable inbox lives behind the gateway's task service. This fixture binds
// the real mailbox behind the same thin port index.ts registers, so the adapter
// contract is checked against the actual implementation rather than a copy.
function mailboxFixture(root) {
  const receipts = new Map(), histories = new Map(), submitted = [];
  let sends = 0;
  const port = {
    submit: async command => {
      submitted.push(command);
      sends++;
      const child = command.threadId || `child-${sends}`;
      receipts.set(command.requestId, {state: 'accepted', threadId: child});
      histories.set(child, [{
        type: 'turn.started', threadId: child, turnId: `turn-${sends}`, requestId: command.requestId,
        createdAt: new Date(Date.now() + 10).toISOString(),
      }]);
    },
    receipt: async id => receipts.get(id),
    requestThread: id => [...histories].find(([, events]) => events.some(event => event.requestId === id))?.[0],
    events: async id => histories.get(id) || [],
    running: () => false,
    interrupt: async () => {},
    relate: () => {},
    allowsUnattributedStart: () => true,
    policy: async (parentId, projectPath) => ({...geminiWorkspacePolicy(projectPath)}),
  };
  const tasks = new CrossHarnessTasks(path.join(root, 'tasks.sqlite'), port);
  return {tasks, submitted, sends: () => sends};
}

const peerCatalog = [{
  model: 'zcode::ecnu-max',
  displayName: 'ECNU Max',
  supportedReasoningEfforts: [{reasoningEffort: 'high'}],
  defaultReasoningEffort: 'high',
  available: true,
  dispatch: {available: true, scope: 'tool-gate'},
}];

test('the peer tools drive the durable inbox: claim once, read back, invent no delivery', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mailbox-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mailbox-project-'));
  const realProject = fs.realpathSync(project);
  const {tasks, sends} = mailboxFixture(home);
  const seen = [];
  const relay = call => async (...args) => {
    seen.push({call, parentId: args[0], projectPath: args[1], roots: args.at(-1)});
    return tasks[call](...args);
  };
  const peer = {
    targets: relay('geminiPeerTargets'),
    history: relay('geminiPeerHistory'),
    claim: relay('geminiPeerClaim'),
    send: relay('geminiPeerSend'),
  };
  const client = await peerClient({
    ...config, workspaces: [{id: 'gateway', label: '控制台', path: project, access: 'write'}],
  }, {tasks, models: async () => peerCatalog, validateProject: async value => value, peer});
  try {
    const started = JSON.parse((await client.client.callTool({name: 'start_subagent', arguments: {
      workspaceId: 'gateway', requestId: 'task-1', text: '核对字段', model: 'zcode::ecnu-max',
    }})).content[0].text);
    assert.match(started.taskId, /^[0-9a-f-]{36}$/);
    assert.notEqual(started.state, 'completed');
    // The first round is submitted outside the accepted receipt; wait for it so
    // the later check measures work the peer surface itself caused.
    for (let i = 0; i < 200 && sends() === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sends(), 1);
    const localTurns = sends();

    // Discovery filters the virtual inbox address; only the real local task stays.
    const listed = JSON.parse((await client.client.callTool({name: 'list_peer_targets', arguments: {workspaceId: 'gateway'}})).content[0].text);
    assert.deepEqual(listed.targets.map(row => row.taskId), [started.taskId]);
    assert.equal(JSON.stringify(listed).includes('gemini-peer'), false);
    const parentId = seen[0].parentId;

    // The local task drops a message into the remote inbox through its own
    // verified child session; nothing about that drop reaches this connection
    // unsolicited. The remote side has no such address of its own.
    const childId = (await tasks.inspect(started.taskId)).childId;
    const selfAddressed = await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: geminiVirtualPeerId, requestId: 'self-1', text: 'hi',
    }});
    assert.equal(selfAddressed.isError, true);
    assert.match(selfAddressed.content[0].text, /cannot message itself/);
    const drop = await tasks.peerSend(childId, {
      targetTaskId: geminiVirtualPeerId, text: '请补充字段说明', clientRequestId: 'drop-1',
    });
    const dropId = drop.message.messageId;
    const queued = JSON.parse((await client.client.callTool({name: 'read_peer_messages', arguments: {workspaceId: 'gateway'}})).content[0].text);
    assert.equal(queued.messages.find(row => row.messageId === dropId).state, 'queued');
    assert.equal(queued.messages.find(row => row.messageId === dropId).direction, 'outbound');

    // Claiming confirms receipt exactly once, and the entry stays readable.
    const claimed = JSON.parse((await client.client.callTool({name: 'claim_peer_messages', arguments: {workspaceId: 'gateway'}})).content[0].text);
    assert.deepEqual(claimed.messages.map(row => row.messageId), [dropId]);
    assert.equal(claimed.messages[0].state, 'claimed');
    const replay = JSON.parse((await client.client.callTool({name: 'claim_peer_messages', arguments: {workspaceId: 'gateway'}})).content[0].text);
    assert.deepEqual(replay.messages, [], 'a claimed message is not handed out twice');
    const reread = JSON.parse((await client.client.callTool({name: 'read_peer_messages', arguments: {workspaceId: 'gateway'}})).content[0].text);
    assert.equal(reread.messages.find(row => row.messageId === dropId).state, 'claimed', 'the claim stays visible in history');

    // Answering is a real inbound mailbox entry under the same parent, queued
    // durably: the adapter reports what the mailbox recorded, not a delivery.
    const answered = JSON.parse((await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: started.taskId, requestId: 'reply-1',
      text: '字段已核对', replyTo: dropId,
    }})).content[0].text);
    assert.equal(answered.message.duplicate, false);
    const answeredView = answered.message.message;
    assert.equal(answeredView.direction, 'inbound');
    assert.equal(answeredView.depth, 1);
    assert.equal(answeredView.replyTo, dropId);
    assert.equal(answeredView.state, 'queued');
    const replayed = JSON.parse((await client.client.callTool({name: 'send_peer_message', arguments: {
      workspaceId: 'gateway', targetTaskId: started.taskId, requestId: 'reply-1',
      text: '字段已核对', replyTo: dropId,
    }})).content[0].text);
    assert.equal(replayed.message.message.messageId, answeredView.messageId);
    assert.equal(replayed.message.duplicate, true, 'the same requestId reuses the queued entry');

    // Every mailbox call was scoped to the one realpath-verified workspace, and
    // no answer leaked the local directory.
    assert.equal(seen.length >= 6, true);
    for (const call of seen) {
      assert.equal(call.parentId, parentId);
      assert.deepEqual(call.roots, [realProject]);
      assert.equal(call.projectPath, realProject);
    }
    for (const payload of [queued, claimed, reread, answered]) {
      assert.equal(JSON.stringify(payload).includes(realProject.replace(/\\/g, '\\\\')), false);
      assert.equal(JSON.stringify(payload).includes('projectPath'), false);
    }
    // The peer surface queued messages; it never started an extra local turn.
    assert.equal(sends(), localTurns);
  } finally {
    await client.close();
    await tasks.close();
    fs.rmSync(home, {recursive: true, force: true});
    fs.rmSync(project, {recursive: true, force: true});
  }
});

test('the gateway listener registers the peer port on the Gemini mailbox', () => {
  const source = fs.readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('listenGeminiSubagentMcp(geminiMcpConfig, {');
  assert.equal(start > 0, true, 'the Gemini listener still starts from the gateway onReady hook');
  const block = source.slice(start, source.indexOf('});', start));
  assert.match(block, /peer: \{/);
  // Each method forwards the derived parent, the project and the single
  // authorized scope; none of them takes a second project from a tool.
  assert.match(block, /geminiPeerTargets\(parentId, projectPath, projectRoots\)/);
  assert.match(block, /geminiPeerHistory\(parentId, projectPath, options, projectRoots\)/);
  assert.match(block, /geminiPeerClaim\(parentId, projectPath, options, projectRoots\)/);
  assert.match(block, /geminiPeerSend\(parentId, projectPath, input, projectRoots\)/);
});
