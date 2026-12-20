// Split-process fixture: the gateway and the agent host are two Node processes
// and a real loopback socket with the production protocol in between.
//
// The rule this pins down: the gateway binds a workflow step from the host's own
// `thread-created` message and from nothing else. In-process module state is not
// shared, so an approach that bound the step where the session is created (inside
// the host) has no mailbox there at all — the second half of this test runs that
// shape deliberately and shows no binding appears.
//
// Everything is real except the model: a real RemoteAgentSessions, the real
// AgentHostClient/AgentHostServer protocol over TCP, a real CrossHarnessTasks, and
// the real callback chain the gateway uses (note the thread, then bind the step).
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {AgentHostClient, agentHostInfoPath, readAgentHostInfo} from '../src/services/agentHostProtocol.js';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.js';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.js';

const root = path.resolve(import.meta.dirname, '..');
// One unique tree per run. The agent host keeps its info/lock files under
// appHome(), which reads CODEX_MOBILE_CONTROL_HOME at call time, so pointing the
// variable here (and passing the same value to the fixture child) keeps this
// cross-process test away from the machine's real gateway home.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-peer-split-'));
const cmcHome = path.join(testRoot, 'cmc-home');
fs.mkdirSync(cmcHome, {recursive: true});
process.env.CODEX_MOBILE_CONTROL_HOME = cmcHome;
const project = path.join(testRoot, 'project');
fs.mkdirSync(project, {recursive: true});
// A per-run scope keeps a leftover host from an interrupted run out of this one.
const runTag = randomUUID().slice(0, 8);
const scopeFor = (name) => `wfp-split-${name}-${runTag}`;

/** Wait for a fixture child to leave, so no process handle outlives the test. */
function stopHost(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  });
}

/**
 * Removes only the tree this run created. The absolute target must sit directly
 * in the OS temp dir and carry the prefix generated above, so a mistaken path
 * can never reach a production home.
 */
function removeTestRoot() {
  const target = path.resolve(testRoot);
  const tempRoot = path.resolve(os.tmpdir());
  const insideTemp = path.dirname(target) === tempRoot && path.basename(target).startsWith("workflow-peer-split-");
  if (!insideTemp) return;
  fs.rmSync(target, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
}

after(() => removeTestRoot());

/**
 * Removes the info/lock files this run's scope produced. Resolving them from the
 * protocol's own helper keeps the names honest, while the containment check
 * makes sure a misconfigured home can never delete a file outside this run's
 * state.
 */
function removeHostInfo(scope) {
  const infoPath = path.resolve(agentHostInfoPath(scope));
  if (path.dirname(infoPath) !== path.resolve(cmcHome)) return;
  for (const file of [infoPath, infoPath.replace(/\.json$/, '.lock')]) fs.rmSync(file, {force: true});
}

let mailboxSeq = 0;

function mailbox(file = path.join(testRoot, `mailbox-${++mailboxSeq}`, 'cross-harness.sqlite')) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tasks = new CrossHarnessTasks(file, {
    submit: async () => { throw Error('not used'); },
    receipt: async () => undefined,
    requestThread: () => undefined,
    events: async () => [],
    running: () => false,
    interrupt: async () => {},
    relate: () => {},
    allowsUnattributedStart: () => true,
  });
  // The fixture needs the same file to simulate a gateway restart.
  return Object.assign(tasks, {file});
}

/** Start the fixture host in its own process and wait for its reply. */
async function startHost(scope, report) {
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'node_modules/tsx/dist/loader.mjs')).href, 'scripts/workflow-peer-host-fixture.mjs'], {
    cwd: root,
    env: {...process.env, CODEX_MOBILE_CONTROL_HOME: cmcHome, WFP_SCOPE: scope, WFP_REPORT: report},
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`fixture host did not start: ${stderr.slice(-400)}`)), 30_000);
    child.stdout.on('data', (chunk) => { if (String(chunk).includes('host-ready')) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(Error(`fixture host exited ${code}: ${stderr.slice(-400)}`)); });
  });
  const info = readAgentHostInfo(scope);
  assert.ok(info && info.port > 0, 'the host announced its own port');
  return {child, info, stderr: () => stderr};
}

/**
 * A gateway-side RemoteAgentSessions pointed at that host.
 *
 * The protocol's own concurrency path is used to reuse the running host: the
 * `.lock` file makes the client wait for the announced server instead of spawning
 * one, which is exactly how a second gateway process attaches to a live host.
 */
function gateway(tasks, scope, bind) {
  const lock = agentHostInfoPath(scope).replace(/\.json$/, '.lock');
  fs.mkdirSync(path.dirname(lock), {recursive: true});
  fs.writeFileSync(lock, String(process.pid));
  const remote = new RemoteAgentSessions(() => {}, (events, running, created, _scope, onDisconnect) =>
    new AgentHostClient(events, running, created, onDisconnect, scope));
  remote.setScopeEnabled('zcode', true);
  remote.setHarnessEnabledCheck(() => true);
  remote.onThreadCreated = async (requestId, threadId) => {
    if (!bind) return;                             // the pre-fix shape: note only
    await tasks.bindWorkflowStepReceipt({requestId, threadId});
  };
  return remote;
}

test('the gateway binds a workflow step from the host thread-created event, across processes', async () => {
  const scope = scopeFor('main');
  const report = path.join(testRoot, 'reports', 'main.json');
  fs.mkdirSync(path.dirname(report), {recursive: true});
  const tasks = mailbox();
  await tasks.intendWorkflowStep({runId: 'run-split', nodeId: 'n2', requestId: 'req-split-2', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
  const host = await startHost(scope, report);
  const remote = gateway(tasks, scope, true);
  try {
    await remote.handle({
      type: 'thread.start', requestId: 'req-split-2', projectPath: project, model: 'zcode::ecnu-max',
      text: '完成第二步', permission: 'auto', workflowPeer: {runId: 'run-split', nodeId: 'n2'},
    });

    // What the host actually received and which id it created.
    const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(seen.workflowPeer, {runId: 'run-split', nodeId: 'n2'}, 'the marker crossed the boundary unchanged');
    assert.equal(seen.binder, 'none', 'the host process holds no mailbox of its own');

    // The gateway bound exactly that request to exactly that child id.
    const bound = tasks.linked(seen.threadId);
    assert.ok(bound, 'the gateway bound the step from the host event');
    assert.equal(bound.workflowRunId, 'run-split');
    assert.equal(bound.workflowNodeId, 'n2');
    assert.equal(bound.childId, seen.threadId);
    assert.equal(bound.parentId, tasks.workflowRunScope('run-split'));

    // Another run in the same project cannot reach it.
    assert.deepEqual(await tasks.peerTargets(seen.threadId), []);

    // Replaying the same receipt re-binds to the same row instead of creating one.
    await remote.handle({
      type: 'thread.start', requestId: 'req-split-2', projectPath: project, model: 'zcode::ecnu-max',
      text: '完成第二步', permission: 'auto', workflowPeer: {runId: 'run-split', nodeId: 'n2'},
    });
    assert.equal(tasks.linked(seen.threadId)?.id, bound.id);
    assert.equal(tasks.database().prepare('SELECT COUNT(*) AS n FROM tasks WHERE workflowRunId=?').get('run-split').n, 1);

    // The binding is durable, not process state: a gateway restart re-reads it and
    // the step is still addressable without a new host event.
    const restarted = new CrossHarnessTasks(tasks.file, {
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
      const reopened = restarted.linked(seen.threadId);
      assert.equal(reopened?.id, bound.id);
      assert.equal(reopened.workflowRunId, 'run-split');
      assert.equal(reopened.childId, seen.threadId);
    } finally {
      restarted.close();
    }
  } finally {
    remote.close();
    await stopHost(host.child);
    tasks.close();
    removeHostInfo(scope);
  }
});

test('a host-side bind has no mailbox: without the gateway event there is no binding at all', async () => {
  const scope = scopeFor('nobind');
  const report = path.join(testRoot, 'reports', 'nobind.json');
  fs.mkdirSync(path.dirname(report), {recursive: true});
  const tasks = mailbox();
  await tasks.intendWorkflowStep({runId: 'run-blind', nodeId: 'n1', requestId: 'req-blind-1', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
  const host = await startHost(scope, report);
  // The pre-fix arrangement: the marker reaches the host, the host "prepares"
  // tools, and the gateway only notes the receipt. Nothing binds the step.
  const remote = gateway(tasks, scope, false);
  try {
    await remote.handle({
      type: 'thread.start', requestId: 'req-blind-1', projectPath: project, model: 'zcode::ecnu-max',
      text: '完成第一步', permission: 'auto', workflowPeer: {runId: 'run-blind', nodeId: 'n1'},
    });
    const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(seen.workflowPeer, {runId: 'run-blind', nodeId: 'n1'});
    assert.equal(tasks.linked(seen.threadId), undefined, 'no event, no binding');
    // And the host's tool call would be refused outright: an unbound child has no
    // mailbox address, so preparing tools in the host grants nothing.
    await assert.rejects(tasks.peerTargets(seen.threadId), /不是由网关管理的子任务/);
  } finally {
    remote.close();
    await stopHost(host.child);
    tasks.close();
    removeHostInfo(scope);
  }
});

test('a peer call that beats the event waits for the binding, and never invents one', async () => {
  const tasks = mailbox();
  await tasks.intendWorkflowStep({runId: 'run-wait', nodeId: 'n1', requestId: 'req-wait-1', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
  // The host event has not been processed yet.
  assert.equal(await tasks.awaitPeerLinked('zcode-host-late', 50), undefined);
  // It lands a moment later; the same call now resolves to the real row.
  setTimeout(() => tasks.bindWorkflowStepReceipt({requestId: 'req-wait-1', threadId: 'zcode-host-late'}), 20);
  const row = await tasks.awaitPeerLinked('zcode-host-late', 2_000);
  assert.ok(row, 'the bounded wait read the row the event wrote');
  assert.equal(row.workflowRunId, 'run-wait');
  // Nothing about the wait trusts the caller: an unrelated id keeps failing.
  assert.equal(await tasks.awaitPeerLinked('zcode-not-a-step', 30), undefined);
  tasks.close();
});
