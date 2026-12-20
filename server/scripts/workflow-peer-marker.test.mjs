// What the agent host prepares from a workflow-step marker, and what it must not.
//
// The host only decides which tools a child is *offered*. Whether a peer call is
// allowed is decided by the gateway's binding, so this file checks the marker's
// two legitimate sources, the two harnesses that can actually use it, and that a
// marker alone authorizes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {workflowPeerMarker} from '../src/services/agentSessions.js';
import {peerOnlyMcpServers} from '../src/services/harnessAcp.js';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.js';

const root = path.resolve(import.meta.dirname, '..');
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-peer-marker-'));

test('the marker is read from the command, then from the host meta it was persisted into', () => {
  const marker = {runId: 'run-1', nodeId: 'n1'};
  assert.deepEqual(workflowPeerMarker(marker, undefined), marker);
  // A later turn of the same step carries no command marker; the host meta does.
  assert.deepEqual(workflowPeerMarker(undefined, marker), marker);
  // Anything else is not a marker, so no tools are prepared.
  assert.equal(workflowPeerMarker(undefined, undefined), undefined);
  assert.equal(workflowPeerMarker({runId: 'run-1'}, undefined), undefined);
  assert.equal(workflowPeerMarker({runId: '', nodeId: 'n1'}, undefined), undefined);
  assert.equal(workflowPeerMarker({runId: 1, nodeId: 'n1'}, undefined), undefined);
  // The command wins over the persisted meta when both exist.
  assert.deepEqual(workflowPeerMarker({runId: 'run-2', nodeId: 'n2'}, marker), {runId: 'run-2', nodeId: 'n2'});
});

test('a workflow step gets the ZCode peer-only script, not the general control tools', () => {
  // The same descriptor the gateway already uses for a sibling-messaging ZCode
  // child: a dedicated peer-only script bound to this child id.
  const servers = peerOnlyMcpServers('zcode-fixture-step');
  assert.equal(servers.length, 1);
  assert.match(JSON.stringify(servers[0]), /cross-harness-peer-mcp\.mjs/);
  assert.match(JSON.stringify(servers[0]), /zcode-fixture-step/);
  // It is a peer-only entry point: the general control server is a different script.
  assert.equal(/opencode-mobile-policy|agent-host|console/.test(JSON.stringify(servers[0])), false);

  const sessions = fs.readFileSync(path.join(root, 'src/services/agentSessions.ts'), 'utf8');
  // Pi, ZCode, and official AGY ACP key off the marker.
  assert.match(sessions, /const workflowPeer=workflowPeerMarker\(command\.workflowPeer,meta\.workflowPeer\)/);
  assert.match(sessions, /peer:piPeer/);
  assert.match(sessions, /const zcodePeerOnlyThreadId=peerOnlyMcpThreadId\?\?workflowPeerOnly/);
  assert.match(sessions, /peerOnlyMcpThreadId:zcodePeerOnlyThreadId/);
  assert.match(sessions, /agyAcpWorkflowPeerOnly=official&&agent==='antigravity'&&Boolean\(workflowPeer\)&&!binding\.geminiScoped&&command\.execution!=='native-schedule'\?id:undefined/);
  assert.match(sessions, /\.\.\.\(agyAcpWorkflowPeerOnly\?\{peerOnlyMcpThreadId:agyAcpWorkflowPeerOnly\}:\{\}\)/);
  // Native scheduling never becomes a conversation.
  assert.match(sessions, /agent==='zcode'&&!binding\.geminiScoped&&command\.execution!=='native-schedule'\?id:undefined/);
  assert.match(sessions, /if\(workflowPeer\)meta\.workflowPeer=workflowPeer/);
  // The host does not bind anything: binding happens in the gateway's own event.
  assert.equal(/bindWorkflowStep/.test(sessions), false, 'the agent host never writes the mailbox');
});

test('a marker on its own authorizes nothing; only the gateway binding does', async () => {
  const tasks = new CrossHarnessTasks(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-peer-marker-db-')), 'cross-harness.sqlite'), {
    submit: async () => { throw Error('not used'); },
    receipt: async () => undefined,
    requestThread: () => undefined,
    events: async () => [],
    running: () => false,
    interrupt: async () => {},
    relate: () => {},
    allowsUnattributedStart: () => true,
  });
  try {
    // A child that was told it is a step but has no gateway binding.
    await assert.rejects(tasks.peerTargets('zcode-unbound'), /不是由网关管理的子任务/);
    await assert.rejects(tasks.peerHistory('zcode-unbound'), /不是由网关管理的子任务/);
    assert.equal(tasks.linked('zcode-unbound'), undefined);

    // The intent alone does not bind: it needs the host's own thread id.
    await tasks.intendWorkflowStep({runId: 'run-1', nodeId: 'n1', requestId: 'req-1', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.equal(tasks.linked('zcode-unbound'), undefined);
    assert.ok(await tasks.bindWorkflowStepReceipt({requestId: 'req-1', threadId: 'zcode-bound'}));
    assert.ok(tasks.linked('zcode-bound'));
    // An unrelated request id binds nothing.
    assert.equal(await tasks.bindWorkflowStepReceipt({requestId: 'req-unknown', threadId: 'zcode-other'}), undefined);
  } finally {
    tasks.close();
  }
});
