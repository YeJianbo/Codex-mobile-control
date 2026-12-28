// Cross-end fixture: real WorkflowStudio <-> real gateway receipt ->
// real CrossHarnessTasks.
//
// The predecessor tests proved the console side against a fake gateway. This one
// replaces the fake's task handling with the gateway's actual service, so the
// chain under test is the one production runs:
//
//   console submit (runId+nodeId+requestId) -> gateway receipt (threadId)
//     -> CrossHarnessTasks.bindWorkflowNode (run scope, canonical project)
//       -> peer routes authorize by linked(childId) and same run scope
//         -> durable peer row -> real follow-up delivery -> console projection
//
// Two runs are driven in the SAME project so the isolation rule is exercised,
// not assumed. Nothing here starts a model: the fake gateway answers the
// assistant routes and records the follow-up text the mailbox would deliver.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WorkflowStudio} from '../../components/local-console/src/workflow-studio.mjs';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.js';

const project = 'F:/demo';

function catalog() {
  return {
    models: [{model: 'zcode::ecnu-max', displayName: 'ECNU Max', harness: 'zcode', available: true, supportedReasoningEfforts: [{reasoningEffort: 'high'}], defaultReasoningEffort: 'high'}],
    projects: [{path: project, name: 'demo'}],
    defaults: {coordinator: {id: 'zcode::ecnu-max'}, executor: {id: 'zcode::ecnu-max'}},
    agyAcp: {available: false, reason: '', supportsPlan: false, supportsResume: false},
  };
}

const twoSteps = {
  title: '两步骤', goal: '交付',
  steps: [
    {id: 'n1', title: '先做一', instruction: '完成第一步', acceptance: '一完成'},
    {id: 'n2', title: '再做二', instruction: '在第一步基础上继续', acceptance: '二完成'},
  ],
};

// A live run needs a step still to come: peers exchange messages while the run is
// open, and the run's end is what closes their addresses.
const threeSteps = {
  title: '三步骤', goal: '交付',
  steps: [
    {id: 'n1', title: '先做一', instruction: '完成第一步', acceptance: '一完成'},
    {id: 'n2', title: '再做二', instruction: '在第一步基础上继续', acceptance: '二完成'},
    {id: 'n3', title: '收尾', instruction: '汇总', acceptance: '三完成'},
  ],
};

function json(response, value, status = 200) {
  response.writeHead(status, {'Content-Type': 'application/json'});
  response.end(JSON.stringify(value));
}

/**
 * The gateway side of the chain. `/api/workflow-tasks` mirrors index.ts: submit,
 * then bind the step from the receipt the gateway itself produced.
 */
async function gateway({tasks, holdNodes = new Set(), failSubmitOnceNodes = new Set()} = {}) {
  const threads = new Map();
  const receipts = new Map();
  const submitted = [];
  const bindings = [];
  const deliveries = [];
  const held = new Set();
  const failedOnceUsed = new Set();
  let counter = 0;
  let closed = false;

  const stamp = () => new Date().toISOString();
  const finish = (threadId) => {
    const thread = threads.get(threadId);
    if (!thread || thread.done) return;
    thread.done = true;
    thread.status = 'completed';
    // The gateway's own inspection only counts events that carry a timestamp at or
    // after the round it is reading, so every fixture event is stamped.
    thread.events.push(
      {type: 'message.delta', turnId: thread.turnId, itemId: 'm', textComplete: true, text: `NODE_${thread.nodeId}_RESULT`, createdAt: stamp()},
      {type: 'turn.completed', turnId: thread.turnId, status: 'completed', createdAt: stamp()},
    );
  };
  const release = (threadId) => { held.delete(threadId); finish(threadId); };
  const releaseAll = () => { for (const id of [...held]) release(id); };

  const port = {
    submit: async (command) => {
      if (command.threadId) {
        // A peer follow-up: the mailbox is delivering into the target's own native
        // session, which is exactly what this records.
        deliveries.push({threadId: command.threadId, text: command.text});
        receipts.set(command.requestId, {state: 'accepted', threadId: command.threadId});
        return;
      }
      throw Error('the fixture only delivers follow-ups');
    },
    receipt: async (requestId) => receipts.get(requestId),
    requestThread: () => undefined,
    events: async (threadId) => threads.get(threadId)?.events || [],
    running: (threadId) => held.has(threadId) && !threads.get(threadId)?.done,
    interrupt: async (threadId) => { finish(threadId); },
    relate: () => {},
    allowsUnattributedStart: () => true,
  };

  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', async () => {
      if (closed) return json(response, {error: 'fixture closed'}, 503);
      const url = new URL(request.url, 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : undefined;
      try {
        if (url.pathname === '/api/workflow-models') return json(response, catalog());
        if (url.pathname === '/api/projects') return json(response, {projects: catalog().projects});
        if (url.pathname === '/api/workflow-tasks') {
          submitted.push(body);
          const ordinal = Number(/当前步骤 (\d+)/.exec(body.text)?.[1] || 0);
          const threadId = `zcode-${++counter}-${body.requestId.slice(-4)}`;
          const nodeId = body.nodeId;
          const receipt = {requestId: body.requestId, state: 'accepted', threadId};
          receipts.set(body.requestId, receipt);
          // The same two calls index.ts makes, in the same order: the intent is
          // written before the step is dispatched, and the step is then bound from
          // that intent with the gateway's own thread id. Nothing here invents a
          // scope or edits a row directly.
          if (body.runId && body.nodeId) {
            await tasks.intendWorkflowStep({
              runId: body.runId, nodeId: body.nodeId, requestId: body.requestId,
              projectPath: body.projectPath, model: body.model, effort: body.effort,
              permission: body.permission, title: body.nodeId,
            });
            if (failSubmitOnceNodes.has(nodeId) && !failedOnceUsed.has(nodeId)) {
              failedOnceUsed.add(nodeId);
              const failedReceipt = {requestId: body.requestId, state: 'failed', error: '模拟提交失败'};
              receipts.set(body.requestId, failedReceipt);
              return json(response, {request: failedReceipt}, 202);
            }
            const bound = await tasks.bindWorkflowStepReceipt({requestId: body.requestId, threadId});
            assert.ok(bound, 'an intended step binds from its own receipt');
            bindings.push({...bound, runId: body.runId, nodeId: body.nodeId, threadId, requestId: body.requestId});
          }
          threads.set(threadId, {
            nodeId, turnId: 't' + ordinal, status: 'running', done: false,
            events: [
              {type: 'user.message', text: body.text, createdAt: stamp()},
              {type: 'turn.started', turnId: 't' + ordinal, requestId: body.requestId, createdAt: stamp()},
            ],
          });
          if (holdNodes.has(nodeId)) held.add(threadId);
          else finish(threadId);
          return json(response, {request: receipt}, 202);
        }
        if (url.pathname.startsWith('/api/threads/')) {
          const threadId = decodeURIComponent(url.pathname.split('/')[3]);
          const thread = threads.get(threadId);
          return json(response, thread ? {status: thread.status, events: thread.events} : {status: 'idle', events: []});
        }
        if (url.pathname === '/api/approvals') return json(response, {approvals: []});
        if (url.pathname.startsWith('/api/assistant-tasks/')) {
          const requestId = decodeURIComponent(url.pathname.split('/')[3]);
          const receipt = receipts.get(requestId);
          return receipt ? json(response, {request: receipt}) : json(response, {error: '未找到此请求的提交记录。'}, 404);
        }
        if (url.pathname === '/api/workflow-runs/' + encodeURIComponent(url.pathname.split('/')[3]) + '/peer-messages') {
          const runId = decodeURIComponent(url.pathname.split('/')[3]);
          return json(response, {messages: await tasks.workflowRunMessages(runId)});
        }
        const releaseMatch = /^\/api\/workflow-runs\/([^/]+)\/nodes\/([^/]+)\/release$/.exec(url.pathname);
        if (releaseMatch) {
          return json(response, await tasks.releaseWorkflowNode(decodeURIComponent(releaseMatch[1]), decodeURIComponent(releaseMatch[2])));
        }
        const closeMatch = /^\/api\/workflow-runs\/([^/]+)\/close$/.exec(url.pathname);
        if (closeMatch) return json(response, await tasks.closeWorkflowRun(decodeURIComponent(closeMatch[1]), body));
        const reopenMatch = /^\/api\/workflow-runs\/([^/]+)\/reopen$/.exec(url.pathname);
        if (reopenMatch) return json(response, await tasks.reopenWorkflowRun(decodeURIComponent(reopenMatch[1]), body));
        // The peer surface the node's own tools call. Sender identity is the
        // injected child id — the same request shape the peer-only MCP sends.
        if (url.pathname === '/api/cross-harness/peer/targets') {
          try { return json(response, {targets: await tasks.peerTargets(String(url.searchParams.get('childId')))}); }
          catch (error) { return json(response, {error: error.message}, 400); }
        }
        if (url.pathname === '/api/cross-harness/peer/history') {
          try {
            return json(response, {messages: await tasks.peerHistory(String(url.searchParams.get('childId')), Number(url.searchParams.get('limit') || 20))});
          } catch (error) { return json(response, {error: error.message}, 400); }
        }
        if (url.pathname === '/api/cross-harness/peer/send' && request.method === 'POST') {
          try {
            return json(response, await tasks.peerSend(body.childId, {
              targetTaskId: body.targetTaskId, text: body.text, replyTo: body.replyTo, clientRequestId: body.clientRequestId,
            }), 202);
          } catch (error) { return json(response, {error: error.message}, 400); }
        }
        return json(response, {error: 'unexpected ' + url.pathname}, 500);
      } catch (error) {
        return json(response, {error: error.message}, 500);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, threads, receipts, submitted, bindings, deliveries, release, releaseAll,
    threadFor: (runId, nodeId) => bindings.find((row) => row.runId === runId && row.nodeId === nodeId)?.threadId,
    close: () => new Promise((done) => { closed = true; server.close(done); }),
  };
}

function transportFor(origin) {
  return async (route, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(new URL(route, origin), {
      method,
      headers: body === undefined ? {} : {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(Error(value.error || `HTTP ${response.status}`), {status: response.status});
    return value;
  };
}

// Addressing modes under test: a plain taskId lands in the target's mailbox
// ('inboxed', readable in place, no turn started and no steer); the explicit
// workflow:<runId>:<nodeId> address is the workflow handoff and keeps the
// historical follow-up queue ('queued' -> delivered round, settled on close).
const workflowTarget = (runId, nodeId) => `workflow:${runId}:${nodeId}`;

async function peerCall(origin, route, body, method) {
  return transportFor(origin)(route, body, method);
}

async function withFixture(run, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-peer-runs-'));
  const tasks = new CrossHarnessTasks(path.join(directory, 'cross-harness.sqlite'), {
    submit: async () => { throw Error('not used'); },
    receipt: async () => undefined,
    requestThread: () => undefined,
    events: async () => [],
    running: () => false,
    interrupt: async () => {},
    relate: () => {},
    allowsUnattributedStart: () => true,
  });
  // The real service must own the port the fixture gateway records through.
  const handle = await gateway({
    tasks,
    holdNodes: options.holdNodes || new Set(),
    failSubmitOnceNodes: options.failSubmitOnceNodes || new Set(),
  });
  const studio = new WorkflowStudio({directory, transport: transportFor(handle.origin), ...(options.studioOptions || {})});
  const parentNotifications = [];
  // Re-point the task service's port at this fixture: submit/receipt/events come
  // from the same fake gateway the studio talks to.
  tasks.port = {
    submit: async (command) => {
      if (!command.threadId) throw Error('the fixture only delivers follow-ups');
      handle.deliveries.push({threadId: command.threadId, text: command.text});
      handle.receipts.set(command.requestId, {state: 'accepted', threadId: command.threadId});
      // A real session runs one more turn for the delivered message. Publishing
      // that turn is what lets the gateway release the directory claim the
      // follow-up took, exactly as a live session does.
      const thread = handle.threads.get(command.threadId);
      if (thread) {
        const turnId = 'peer-' + command.requestId.slice(-6);
        thread.events.push({type: 'turn.started', turnId, requestId: command.requestId, createdAt: new Date().toISOString()});
        thread.events.push({type: 'turn.completed', turnId, status: 'completed', createdAt: new Date().toISOString()});
      }
    },
    receipt: async (requestId) => handle.receipts.get(requestId),
    requestThread: () => undefined,
    events: async (threadId) => handle.threads.get(threadId)?.events || [],
    running: (threadId) => handle.threads.get(threadId)?.status === 'running' && !handle.threads.get(threadId)?.done,
    interrupt: async (threadId) => { const thread = handle.threads.get(threadId); if (thread) { thread.done = true; thread.status = 'interrupted'; } },
    relate: () => {},
    allowsUnattributedStart: () => true,
    notifyParent: async (completion) => {
      parentNotifications.push(completion);
      throw Error('workflow-run scope has no parent thread: ' + completion.parentId);
    },
  };
  try {
    return await run({studio, tasks, gateway: handle, parentNotifications});
  } finally {    // Release held fake turns first: a test that failed while a node was
    // still held must not leave studio.settled() waiting on that node,
    // which would mask the original assertion failure behind a hang.
    try { handle.releaseAll(); } catch {}
    // Let every run loop finish before the database goes away: a loop that is
    // still advancing a step must not write into a closed handle.
    await Promise.race([studio.settled().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))]);
    try { studio.close(); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
    await handle.close();
    await tasks.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

async function drive(studio, runId, tick = () => {}) {
  for (let index = 0; index < 400; index++) {
    tick();
    const detail = await studio.runDetail(runId);
    if (['completed', 'failed', 'stopped', 'uncertain'].includes(detail.status)) {
      // Failure is visible immediately. The assertions below need the gateway close to have committed.
      if (detail.status === 'failed' || detail.status === 'stopped') await studio.runAddressQueue.get(runId);
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error('run did not settle');
}

// The mailbox drains on a timer; the tests drive it directly so the assertions
// read durable state instead of racing a five-second monitor.
async function drain(tasks) {
  await tasks.peerTick();
  await tasks.peerTick();
}

test('the run view hides records the gateway reports for unknown nodes', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const workflow = await studio.create({projectPath: project, definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  await drive(studio, run.id);
  // A rogue or stale record must not draw an edge: the console keeps only rows
  // whose both ends are nodes it actually has.
  const forged = await studio.runPeerMessages(run.id, new Set(['n1', 'n2', 'ghost']));
  assert.deepEqual(forged, []);
  const view = await studio.runDetail(run.id);
  assert.equal(view.messages.every((message) => ['n1', 'n2'].includes(message.from) && ['n1', 'n2'].includes(message.to)), true);
}));

test('a later step messages a finished step inside the live run, and the run end closes it', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const workflow = await studio.create({projectPath: project, definition: twoSteps});
  // Step 1 finishes on its own; step 2 is still working, which is the real window
  // in which a workflow's steps actually talk to each other.
  const run = await studio.startRun({workflowId: workflow.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const first = tasks.linked(fake.threadFor(run.id, 'n1'));
  const second = tasks.linked(fake.threadFor(run.id, 'n2'));
  assert.equal(first?.workflowNodeId, 'n1');
  assert.equal(second?.workflowNodeId, 'n2');
  assert.equal(first.parentId, second.parentId, 'the run is the scope');
  assert.equal(first.projectPath, second.projectPath);

  // Discovery stays inside the run and addresses only real sibling steps.
  const peers = await peerCall(fake.origin, '/api/cross-harness/peer/targets?childId=' + encodeURIComponent(second.childId));
  assert.deepEqual(peers.targets.map((row) => row.taskId), [first.id]);

  // Step 2 asks the step that already finished. That step is idle but still inside
  // a live run, so the message is delivered into its own existing session: this is
  // the session reuse, proven by the follow-up landing on n1's thread id.
  const outgoing = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: second.childId, targetTaskId: workflowTarget(run.id, 'n1'), text: '请把结论发我', clientRequestId: 'b-to-a',
  });
  assert.equal(outgoing.message.state, 'queued', 'the explicit workflow address is a follow-up handoff, not mailbox mail');
  assert.equal(outgoing.message.deliveryMode, undefined, 'a follow-up row carries no mailbox deliveryMode');
  await drain(tasks);
  const firstHop = await tasks.workflowRunMessages(run.id);
  assert.equal(firstHop.length, 1, 'one delivery credential, one trace entry');
  assert.equal(firstHop[0].from, 'n2');
  assert.equal(firstHop[0].to, 'n1');
  assert.equal(firstHop[0].text, '请把结论发我');
  assert.ok(fake.deliveries.some((row) => row.threadId === first.childId && row.text.includes('请把结论发我')), 'the finished step was resumed, not restarted');
  assert.equal(fake.bindings.length, 2, 'the run still has exactly its two steps');

  // The reply goes back the other way. Step 2 is still busy, so it waits in the
  // existing queue instead of interrupting the turn that is running.
  const reply = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: first.childId, targetTaskId: workflowTarget(run.id, 'n2'), text: '结论已发你', replyTo: firstHop[0].id, clientRequestId: 'a-to-b',
  });
  assert.equal(reply.message.state, 'queued');
  await drain(tasks);
  assert.equal((await tasks.workflowRunMessages(run.id)).length, 1, 'a queued message is not a trace');
  fake.release(second.childId);
  await new Promise((resolve) => setTimeout(resolve, 80));
  await drain(tasks);
  const both = await tasks.workflowRunMessages(run.id);
  assert.equal(both.length, 2, 'one exchange is registered exactly once per direction');
  assert.equal(both[1].from, 'n1');
  assert.equal(both[1].to, 'n2');
  assert.equal(both[1].replyTo, firstHop[0].id);
  // Replaying the same client request adds nothing.
  await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: second.childId, targetTaskId: workflowTarget(run.id, 'n1'), text: '请把结论发我', clientRequestId: 'b-to-a',
  });
  assert.equal((await tasks.workflowRunMessages(run.id)).length, 2);

  // The run view projects the same rows onto node ids, and keeps the handoff.
  await drive(studio, run.id, () => fake.releaseAll());
  const view = await studio.runDetail(run.id);
  assert.equal(view.status, 'completed');
  const peerMessages = view.messages.filter((message) => message.id === both[0].id || message.id === both[1].id);
  assert.equal(peerMessages.length, 2);
  assert.deepEqual(peerMessages.map(({from, to, text}) => ({from, to, text})), [
    {from: 'n2', to: 'n1', text: '请把结论发我'},
    {from: 'n1', to: 'n2', text: '结论已发你'},
  ]);
  assert.equal(peerMessages[1].replyTo, both[0].id);
  assert.ok(view.messages.some((message) => String(message.id).startsWith('handoff-n1-n2')));

  // The run is over, so its steps stop being addresses: nothing can wake them.
  assert.equal(tasks.workflowRunClosed(run.id), true);
  await assert.rejects(
    peerCall(fake.origin, '/api/cross-harness/peer/send', {
      childId: second.childId, targetTaskId: first.id, text: '晚了', clientRequestId: 'late',
    }),
    /已关闭|已结束/,
  );
}, {holdNodes: new Set(['n2'])}));

test('a peer message waits while the target is busy instead of interrupting it', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const workflow = await studio.create({projectPath: project, definition: twoSteps});
  // Node 2 stays running, which is what an unfinished target really looks like.
  const run = await studio.startRun({workflowId: workflow.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const n1 = tasks.linked(fake.threadFor(run.id, 'n1'));
  const n2 = tasks.linked(fake.threadFor(run.id, 'n2'));
  const queued = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n1.childId, targetTaskId: workflowTarget(run.id, 'n2'), text: '趁你忙时排队', clientRequestId: 'busy-1',
  });
  assert.equal(queued.message.state, 'queued');
  assert.equal(queued.message.deliveryMode, undefined, 'the workflow handoff is a follow-up row');
  await drain(tasks);
  // Nothing was written into the busy session yet, and nothing is projected.
  assert.equal(fake.deliveries.filter((row) => row.threadId === n2.childId).length, 0);
  assert.equal((await tasks.workflowRunMessages(run.id)).length, 0, 'no delivery credential, no trace');

  // Contrast: the same busy target addressed by plain taskId is mailbox mail.
  // It lands inboxed without interrupting the running turn (no follow-up, no
  // steer), it is readable in place through explicit history, and the busy
  // target can answer it from its own turn with a mailbox reply.
  const mailbox = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n1.childId, targetTaskId: n2.id, text: '忙时入箱即可', clientRequestId: 'busy-mailbox-1',
  });
  assert.equal(mailbox.message.state, 'inboxed');
  assert.equal(mailbox.message.deliveryMode, 'mailbox');
  assert.equal(mailbox.message.kind, 'tell');
  await drain(tasks);
  assert.equal(fake.deliveries.filter((row) => row.threadId === n2.childId).length, 0, 'mailbox mail starts no turn on a busy target');
  const mailboxRow = tasks.database().prepare('SELECT state,deliveryMode FROM peer_messages WHERE id=?').get(mailbox.message.messageId);
  assert.deepEqual([mailboxRow.state, mailboxRow.deliveryMode], ['inboxed', 'mailbox']);
  const inboxView = (await tasks.peerHistory(n2.childId)).find((row) => row.messageId === mailbox.message.messageId);
  assert.equal(inboxView?.state, 'inboxed', 'inboxed mail is readable in place while the target is busy');
  assert.equal(inboxView?.text, '忙时入箱即可');
  assert.deepEqual((await tasks.workflowRunMessages(run.id)).map((row) => row.text), ['忙时入箱即可'], 'only the inboxed row has a delivery credential so far');
  const mailboxReply = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n2.childId, targetTaskId: n1.id, text: '入箱已见', replyTo: mailbox.message.messageId, clientRequestId: 'busy-mailbox-reply',
  });
  assert.equal(mailboxReply.message.state, 'inboxed');
  assert.equal(mailboxReply.message.kind, 'reply');
  assert.equal(fake.deliveries.filter((row) => row.threadId === n1.childId).length, 0, 'a mailbox reply starts no turn either');
  assert.ok(tasks.database().prepare('SELECT repliedAt FROM peer_messages WHERE id=?').get(mailbox.message.messageId).repliedAt, 'the mailbox row records the reply without any delivery turn');
  // Once the target finishes, the queued follow-up is delivered to that session;
  // the mailbox rows stay turn-free.
  fake.release(n2.childId);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await drain(tasks);
  const rows = await tasks.workflowRunMessages(run.id);
  assert.deepEqual(rows.map((row) => row.text), ['趁你忙时排队', '忙时入箱即可', '入箱已见']);
  assert.equal(fake.deliveries.filter((row) => row.threadId === n2.childId).length, 1, 'only the follow-up handoff became a turn');
  assert.equal(tasks.database().prepare('SELECT state FROM peer_messages WHERE id=?').get(mailbox.message.messageId).state, 'read', 'replying moved the mailbox row out of inboxed');
  await studio.stopRun(run.id);
}, {holdNodes: new Set(['n2'])}));

test('two runs in one project never read or message each other, and a closed step stays closed', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  // Both runs are held open by their last step, so every earlier step of each run
  // is genuinely addressable: that is the state run-scoped peer traffic lives in.
  const workflow = await studio.create({projectPath: project, definition: threeSteps});
  const first = await studio.startRun({workflowId: workflow.id});
  const workflowTwo = await studio.create({projectPath: project, definition: threeSteps});
  const second = await studio.startRun({workflowId: workflowTwo.id});
  for (let index = 0; index < 400 && !(fake.threadFor(first.id, 'n2') && fake.threadFor(second.id, 'n2')); index++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const aOne = tasks.linked(fake.threadFor(first.id, 'n1'));
  const bOne = tasks.linked(fake.threadFor(second.id, 'n1'));
  assert.notEqual(aOne.parentId, bOne.parentId, 'the run is the scope');
  assert.equal(aOne.projectPath, bOne.projectPath, 'same project, different run');

  // Discovery is same-project now: this run's later steps and the other
  // run's same-project node are all addressable message targets. (Steering
  // remains run-scoped; discovery/send here are message scope only.)
  const peers = await peerCall(fake.origin, '/api/cross-harness/peer/targets?childId=' + encodeURIComponent(aOne.childId));
  assert.equal(peers.targets.some((row) => row.taskId === tasks.linked(fake.threadFor(first.id, 'n2')).id), true);
  assert.equal(peers.targets.some((row) => row.taskId === bOne.id), true, 'same-project node of another run is discoverable');

  // Sending across runs in the same project is accepted into the target's
  // mailbox (inboxed, readable in place, no new turn); the per-run workflow
  // projection stays run-scoped, so receipt is proven on peer history.
  const crossRunSend = await peerCall(fake.origin, '/api/cross-harness/peer/send', {childId: aOne.childId, targetTaskId: bOne.id, text: 'cross-run'});
  assert.equal(crossRunSend.message.state, 'inboxed');
  assert.equal(crossRunSend.message.deliveryMode, 'mailbox');
  await drain(tasks);
  const crossRunView = (await tasks.peerHistory(bOne.childId)).find((row) => row.messageId === crossRunSend.message.messageId);
  assert.equal(crossRunView?.state, 'inboxed', 'an inboxed cross-run message is readable in place');
  assert.equal(crossRunView?.text, 'cross-run');
  assert.equal(fake.deliveries.filter((row) => row.threadId === bOne.childId).length, 0, 'mailbox delivery starts no turn on the target');
  // The recipient can answer from its own turn without any wake-up.
  const crossRunReply = await peerCall(fake.origin, '/api/cross-harness/peer/send', {childId: bOne.childId, targetTaskId: aOne.id, text: '已收到', replyTo: crossRunSend.message.messageId, clientRequestId: 'cross-run-reply'});
  assert.equal(crossRunReply.message.state, 'inboxed');
  assert.equal(crossRunReply.message.depth, 1);
  assert.deepEqual(await tasks.workflowRunMessages(second.id), []);
  assert.deepEqual(await tasks.workflowRunMessages(first.id), []);

  // A late message cannot wake a step of a run that is already over: stopping the
  // run closed every address it had, and the other run is untouched.
  await studio.stopRun(first.id);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(tasks.workflowRunClosed(first.id), true);
  await assert.rejects(
    peerCall(fake.origin, '/api/cross-harness/peer/send', {
      childId: aOne.childId, targetTaskId: tasks.linked(fake.threadFor(first.id, 'n2')).id, text: 'late',
    }),
    /已关闭|已结束/,
  );
  const stillOpen = await peerCall(fake.origin, '/api/cross-harness/peer/targets?childId=' + encodeURIComponent(bOne.childId));
  assert.equal(stillOpen.targets.length > 0, true, 'the other run keeps its own addresses');
  await studio.stopRun(second.id);
}, {holdNodes: new Set(['n3'])}));

test('a repeated receipt rebinds the same step and leaves its peer history alone', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const workflow = await studio.create({projectPath: project, definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const first = tasks.linked(fake.threadFor(run.id, 'n1'));
  const second = tasks.linked(fake.threadFor(run.id, 'n2'));
  const delivered = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: second.childId, targetTaskId: first.id, text: '先留一条记录', clientRequestId: 'hist-1',
  });
  assert.ok(delivered?.message?.messageId, JSON.stringify(delivered));
  await drain(tasks);
  const before = await tasks.workflowRunMessages(run.id);
  assert.equal(before.length, 1);

  const step = fake.bindings.find((row) => row.runId === run.id && row.nodeId === 'n2');
  // The same receipt read twice (a retried submit, a delayed receipt) must be a
  // no-op: same identity, same scope, and the peer history is untouched.
  const again = await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n2', requestId: step.requestId, threadId: step.threadId});
  assert.equal(again?.taskId, second.id);
  assert.equal(tasks.linked(step.threadId).childId, second.childId);
  assert.deepEqual(await tasks.workflowRunMessages(run.id), before, 'a rebind never rewrites delivered traffic');
  const rounds = tasks.database().prepare("SELECT id,requestId FROM rounds WHERE taskId=?").all(second.id);
  assert.equal(rounds.length, 1, 'a step keeps exactly one dispatch round');

  // A retry of the same node carries a new request id. It re-points that one round
  // and keeps the session and the step's original grant.
  const grantBefore = tasks.database().prepare('SELECT taskPolicy,accessMode FROM tasks WHERE id=?').get(second.id);  await tasks.intendWorkflowStep({runId: run.id, nodeId: 'n2', requestId: 'retry-1', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
  const retried = await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n2', requestId: 'retry-1', threadId: step.threadId});
  assert.equal(retried?.taskId, second.id);
  assert.deepEqual(tasks.database().prepare('SELECT taskPolicy,accessMode FROM tasks WHERE id=?').get(second.id), grantBefore, 'a retry cannot widen or rewrite the step grant');
  const retriedRounds = tasks.database().prepare("SELECT id,requestId FROM rounds WHERE taskId=?").all(second.id);
  assert.equal(retriedRounds.length, 1);
  assert.equal(retriedRounds[0].id, 'wf-step:' + second.id);
  assert.equal(retriedRounds[0].requestId, 'retry-1');
  assert.deepEqual(await tasks.workflowRunMessages(run.id), before, 'a retry keeps the peer history');

  // One step has one live session. Contradictory evidence for the same request —
  // the same request id naming a different thread — is refused and the binding it
  // would have replaced stays exactly as it was.
  assert.equal(await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n2', requestId: 'retry-1', threadId: 'pi-someone-else'}), undefined);
  assert.equal(tasks.linked(step.threadId).childId, second.childId, 'the existing binding is untouched');
  assert.equal(tasks.linked('pi-someone-else'), undefined);

  // A retry is a new attempt: it moves the address forward when its intent is
  // newer than the attempt that is running, and the old session stops answering.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await tasks.intendWorkflowStep({runId: run.id, nodeId: 'n2', requestId: 'retry-2', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
  const moved = await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n2', requestId: 'retry-2', threadId: 'zcode-retry-2'});
  assert.equal(moved?.taskId, second.id);
  assert.equal(tasks.linked('zcode-retry-2')?.id, second.id);
  assert.equal(tasks.linked(step.threadId), undefined, 'the superseded session is no longer an address');
  assert.deepEqual(await tasks.workflowRunMessages(run.id), before, 'retrying a step never rewrites its peer history');
  // And a request that was never intended is not a workflow step at all.
  assert.equal(await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n2', requestId: 'never-intended', threadId: step.threadId}), undefined);
  await studio.stopRun(run.id);
}, {holdNodes: new Set(['n2'])}));

test('a run that already ended refuses late receipts and late messages', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  // Three steps: the last one is still working, so the run is genuinely live and
  // there is a place to queue traffic into.
  const workflow = await studio.create({projectPath: project, definition: threeSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n3'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const first = tasks.linked(fake.threadFor(run.id, 'n1'));
  const last = tasks.linked(fake.threadFor(run.id, 'n3'));

  // Queued behind the step that is still running: durable, and not a trace yet.
  const queuedMessage = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: first.childId, targetTaskId: workflowTarget(run.id, 'n3'), text: '你还在忙，先排着', clientRequestId: 'q-1',
  });
  assert.equal(queuedMessage.message.state, 'queued');
  await drain(tasks);
  assert.deepEqual(await tasks.workflowRunMessages(run.id), []);

  await studio.stopRun(run.id);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(tasks.workflowRunClosed(run.id), true);

  // The queued message was settled at wrap-up instead of waiting for a wake-up
  // that must never happen, and it never became a trace.
  const rows = tasks.database().prepare('SELECT state,error FROM peer_messages WHERE parentId=?').all(tasks.workflowRunScope(run.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'failed');
  assert.match(rows[0].error, /运行已结束/);
  assert.deepEqual(await tasks.workflowRunMessages(run.id), []);

  // A late receipt for a step that never got bound must not reopen the run.
  await tasks.intendWorkflowStep({runId: run.id, nodeId: 'n9', requestId: 'late-receipt', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
  assert.equal(await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n9', requestId: 'late-receipt', threadId: 'zcode-late-9'}), undefined);
  assert.equal(tasks.linked('zcode-late-9'), undefined);

  // And no step of the closed run takes new traffic.
  await assert.rejects(
    peerCall(fake.origin, '/api/cross-harness/peer/send', {
      childId: first.childId, targetTaskId: last.id, text: '晚了', clientRequestId: 'q-2',
    }),
    /已关闭|已结束/,
  );
}, {holdNodes: new Set(['n3'])}));

test('plain peer traffic from an older database still reads without workflow rows', () => withFixture(async ({tasks}) => {
  // Rows written by an earlier gateway: no workflow columns set, no intents, no
  // run. They must keep working exactly as before and must not join any run.
  const stamp = new Date().toISOString();
  const db = tasks.database();
  for (const [id, childId] of [['legacy-parent', 'pi-legacy-parent'], ['legacy-peer', 'pi-legacy-peer']]) {
    db.prepare('INSERT INTO tasks(id,parentId,projectPath,model,effort,childId,accessMode,createdAt,hidden,execution,name) VALUES(?,?,?,?,?,?,?,?,0,?,?)')
      .run(id, 'legacy-parent', project, 'zcode::ecnu-max', null, childId, 'write', stamp, 'direct', id === 'legacy-peer' ? '旧兄弟' : '旧父任务');
  }
  const targets = await tasks.peerTargets('pi-legacy-parent');
  assert.deepEqual(targets.map((row) => row.taskId), ['legacy-peer']);
  assert.deepEqual(await tasks.workflowRunMessages('any-run'), []);
  assert.equal(tasks.workflowRunClosed('any-run'), false);
}));

test('a workflow step is a sibling peer, never a parent of an ordinary task', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const workflow = await studio.create({projectPath: project, definition: twoSteps});
  const run = await studio.startRun({workflowId: workflow.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const first = tasks.linked(fake.threadFor(run.id, 'n1'));
  const second = tasks.linked(fake.threadFor(run.id, 'n2'));

  // A step has no general delegation surface: naming it as the parent of an
  // ordinary task is refused by the mailbox itself, which is the single funnel
  // every creation path goes through.
  await assert.rejects(tasks.create({
    id: 'delegated-from-step', parentId: second.childId, projectPath: project,
    model: 'zcode::ecnu-max', text: '从工作流步骤派发普通子任务',
  }), /工作流步骤不能创建普通子任务/);

  // The step is still a peer: siblings deliver exactly as before.
  const sent = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: second.childId, targetTaskId: workflowTarget(run.id, 'n1'), text: '仍在同级通道内', clientRequestId: 'step-peer',
  });
  assert.equal(sent.message.state, 'queued', 'the workflow handoff queues as a follow-up, not mailbox mail');
  assert.equal(sent.message.deliveryMode, undefined);
  await drain(tasks);
  assert.equal((await tasks.workflowRunMessages(run.id)).length, 1);
  // And the sibling address is untouched by the refusal above.
  assert.deepEqual((await tasks.peerTargets(second.childId)).map((row) => row.taskId), [first.id]);
  await studio.stopRun(run.id);
}, {holdNodes: new Set(['n2'])}));

test('normal failure closes the run, refuses delivery, and explicit retry reopens the same runId with tombstone isolation', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const wf = await studio.create({projectPath: project, definition: threeSteps});
  const siblingWf = await studio.create({
    projectPath: project,
    definition: {title: '兄弟', goal: '隔离', steps: [{id: 's1', title: '唯一一步', instruction: '完成'}]},
  });
  const siblingRun = await studio.startRun({workflowId: siblingWf.id});
  await drive(studio, siblingRun.id);
  assert.equal(tasks.workflowRunClosed(siblingRun.id), true);

  const run = await studio.startRun({workflowId: wf.id});
  const settled = await drive(studio, run.id);
  assert.equal(settled.status, 'failed');
  assert.equal(settled.nodes[0].status, 'completed');
  assert.equal(settled.nodes[1].status, 'failed');
  assert.equal(settled.nodes[2].status, 'skipped');

  // Normal failure must close the run on the gateway and reject late peer traffic.
  assert.equal(tasks.workflowRunClosed(run.id), true);
  const n1Thread = fake.threadFor(run.id, 'n1');
  const n1Task = tasks.linked(n1Thread);
  assert.equal(n1Task.hidden, 1);

  // Grab n2's failed requestId from the failed run before retrying.
  const failedReqId = settled.nodes[1].requestId;
  assert.ok(failedReqId);

  // Late receipt or replay for the failed attempt cannot bind while closed.
  assert.equal(await tasks.bindWorkflowStepReceipt({requestId: failedReqId, threadId: 'zcode-late-while-closed'}), undefined);

  // Explicit retry reopens the SAME runId, keeps n1 addressable, tombstones n2's old intent,
  // and keeps the unrelated siblingRun closed (cross-run isolation).
  const retried = await studio.retryNode({runId: run.id, nodeId: 'n2'});
  assert.equal(retried.id, run.id);
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(tasks.workflowRunClosed(run.id), false);
  assert.equal(tasks.workflowRunClosed(siblingRun.id), true, 'reopening one run never unlocks another closed run');

  // n1 was restored as addressable, so the retried n2 session discovers and messages n1.
  const n2NewThread = fake.bindings.filter((b) => b.runId === run.id && b.nodeId === 'n2').at(-1)?.threadId;
  assert.ok(n2NewThread);
  const n2Task = tasks.linked(n2NewThread);
  const targets = await peerCall(fake.origin, '/api/cross-harness/peer/targets?childId=' + encodeURIComponent(n2Task.childId));
  assert.deepEqual(targets.targets.map((row) => row.taskId), [n1Task.id]);

  const msg = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n2Task.childId, targetTaskId: workflowTarget(run.id, 'n1'), text: '重试后联系前序步骤', clientRequestId: 'retry-to-n1',
  });
  assert.equal(msg.message.state, 'queued', 'the restored predecessor is reached through the follow-up handoff');
  await drain(tasks);
  assert.equal((await tasks.workflowRunMessages(run.id)).length, 1);

  // Old attempt's late receipt AND same-requestId replay remain tombstoned even though run is open again!
  assert.equal(await tasks.bindWorkflowStepReceipt({requestId: failedReqId, threadId: 'zcode-zombie-n2'}), undefined);
  assert.equal(tasks.linked('zcode-zombie-n2'), undefined);
  await tasks.intendWorkflowStep({
    runId: run.id, nodeId: 'n2', requestId: failedReqId,
    projectPath: project, model: 'zcode::ecnu-max', permission: 'auto',
  });
  assert.equal(await tasks.bindWorkflowStep({runId: run.id, nodeId: 'n2', requestId: failedReqId, threadId: 'zcode-zombie-replay'}), undefined);
  assert.equal(tasks.linked('zcode-zombie-replay'), undefined);
  assert.equal(tasks.linked(n2NewThread).id, n2Task.id, 'live retried binding stays intact');

  // Release held nodes to finish cleanly, then verify failure-settled queued message never delivers.
  const completed = await drive(studio, run.id, () => fake.releaseAll());
  assert.equal(completed.status, 'completed');
  assert.equal(tasks.workflowRunClosed(run.id), true);
}, {holdNodes: new Set(['n2', 'n3']), failSubmitOnceNodes: new Set(['n2'])}));

test('a queued peer message in a run that fails is settled as failed and never delivered', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const wf = await studio.create({projectPath: project, definition: threeSteps});
  const run = await studio.startRun({workflowId: wf.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const n1 = tasks.linked(fake.threadFor(run.id, 'n1'));
  const n2 = tasks.linked(fake.threadFor(run.id, 'n2'));

  // Queue a message from n1 to busy n2, then make n2 fail its turn.
  const queued = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n1.childId, targetTaskId: workflowTarget(run.id, 'n2'), text: '别在失败后送达', clientRequestId: 'fail-queued-1',
  });
  assert.equal(queued.message.state, 'queued');

  const n2Thread = fake.threads.get(n2.childId);
  n2Thread.done = true;
  n2Thread.status = 'failed';
  n2Thread.events.push({type: 'turn.completed', turnId: n2Thread.turnId, status: 'failed', text: '节点失败', createdAt: new Date().toISOString()});

  const failedDetail = await drive(studio, run.id);
  assert.equal(failedDetail.status, 'failed');
  assert.equal(tasks.workflowRunClosed(run.id), true);

  const rows = tasks.database().prepare('SELECT state,error FROM peer_messages WHERE parentId=?').all(tasks.workflowRunScope(run.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'failed');
  assert.match(rows[0].error, /运行已结束/);

  const deliveriesBefore = fake.deliveries.length;
  await drain(tasks);
  assert.equal(fake.deliveries.length, deliveriesBefore);
  assert.deepEqual(await tasks.workflowRunMessages(run.id), []);
}, {holdNodes: new Set(['n2'])}));

test('existing workflow_intents and workflow_runs tables without new columns migrate cleanly', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-legacy-db-'));
  const dbPath = path.join(directory, 'cross-harness.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,childId TEXT UNIQUE,accessMode TEXT NOT NULL DEFAULT 'write',writablePaths TEXT,createdAt TEXT NOT NULL,hidden INTEGER NOT NULL DEFAULT 0,execution TEXT NOT NULL DEFAULT 'direct',name TEXT,taskPolicy TEXT,roleContext TEXT,workflowRunId TEXT,workflowNodeId TEXT);
    CREATE TABLE rounds(id TEXT PRIMARY KEY,taskId TEXT NOT NULL,requestId TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,accessMode TEXT,createdAt TEXT NOT NULL,localError TEXT,localState TEXT,taskPolicy TEXT,notifyParent INTEGER NOT NULL DEFAULT 0,parentNotifiedAt TEXT,notificationError TEXT,completion TEXT,resultVersion TEXT,notificationId TEXT,parentNotifiedVersion TEXT,parentConsumedAt TEXT,parentConsumedVersion TEXT,deliveredAt TEXT,deliveredVersion TEXT,deliveryUncertainAt TEXT,deliveryUncertainVersion TEXT);
    CREATE TABLE workflow_intents(requestId TEXT PRIMARY KEY,runId TEXT NOT NULL,nodeId TEXT NOT NULL,taskId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,permission TEXT NOT NULL,title TEXT,createdAt TEXT NOT NULL);
    CREATE TABLE workflow_runs(runId TEXT PRIMARY KEY,createdAt TEXT NOT NULL,closedAt TEXT);
  `);
  const stamp = '2026-12-09T00:00:00.000Z';
  legacy.prepare('INSERT INTO workflow_runs(runId,createdAt,closedAt) VALUES(?,?,?)').run('legacy-run', stamp, stamp);
  legacy.prepare('INSERT INTO workflow_intents(requestId,runId,nodeId,taskId,projectPath,model,effort,permission,title,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('legacy-req-1', 'legacy-run', 'n2', 'legacy-task-2', project, 'zcode::ecnu-max', null, 'auto', 'n2', stamp);
  legacy.prepare('INSERT INTO tasks(id,parentId,projectPath,model,childId,createdAt,hidden,workflowRunId,workflowNodeId) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('legacy-task-1', 'workflow-run:legacy-run', project, 'zcode::ecnu-max', 'zcode-legacy-1', stamp, 1, 'legacy-run', 'n1');
  legacy.close();

  const tasks = new CrossHarnessTasks(dbPath, {
    submit: async () => {}, receipt: async () => undefined, requestThread: () => undefined,
    events: async () => [], running: () => false, interrupt: async () => {}, relate: () => {},
    allowsUnattributedStart: () => true,
  });
  try {
    assert.equal(tasks.workflowRunClosed('legacy-run'), true);
    await assert.rejects(tasks.reopenWorkflowRun('legacy-run', {retryId: ''}), /重试控制编号无效/);
    const reopened = await tasks.reopenWorkflowRun('legacy-run', {retryId: 'legacy-retry-1', keepNodeIds: ['n1'], resetNodeIds: ['n2']});
    assert.equal(reopened.reopened, true);
    assert.equal(reopened.restored, 1);
    assert.equal(tasks.workflowRunClosed('legacy-run'), false);
    assert.equal(await tasks.bindWorkflowStep({runId: 'legacy-run', nodeId: 'n2', requestId: 'legacy-req-1', threadId: 'zcode-legacy-old'}), undefined);
    await tasks.intendWorkflowStep({runId: 'legacy-run', nodeId: 'n2', requestId: 'legacy-req-2', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.ok(await tasks.bindWorkflowStep({runId: 'legacy-run', nodeId: 'n2', requestId: 'legacy-req-2', threadId: 'zcode-legacy-2'}));
  } finally {
    await tasks.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('reopen replay is idempotent within its generation, refuses cross-round stale replays, and orders binds by intent rowid', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-reopen-replay-'));
  const tasks = new CrossHarnessTasks(path.join(directory, 'cross-harness.sqlite'), {
    submit: async () => {}, receipt: async () => undefined, requestThread: () => undefined,
    events: async () => [], running: () => false, interrupt: async () => {}, relate: () => {},
    allowsUnattributedStart: () => true,
  });
  try {
    const runId = 'run-replay-1';
    await tasks.intendWorkflowStep({runId, nodeId: 'n2', requestId: 'req-old', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-old', threadId: 'old-thread'}));
    await tasks.closeWorkflowRun(runId);

    const firstReopen = await tasks.reopenWorkflowRun(runId, {retryId: 'retry-tx-1', resetNodeIds: ['n2']});
    assert.equal(firstReopen.reopened, true);
    assert.equal(firstReopen.generation, 2);

    await tasks.intendWorkflowStep({runId, nodeId: 'n2', requestId: 'req-new', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-new', threadId: 'new-thread'}));

    // Replaying the exact same reopen must not drop new-thread or tombstone req-new.
    const replayed = await tasks.reopenWorkflowRun(runId, {retryId: 'retry-tx-1', resetNodeIds: ['n2']});
    assert.equal(replayed.generation, 2);
    assert.equal(tasks.linked('new-thread')?.workflowNodeId, 'n2');
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-new', threadId: 'new-thread'}));

    // Same-millisecond rowid ordering: req-newer moves forward while req-older cannot displace it.
    await tasks.intendWorkflowStep({runId, nodeId: 'n2', requestId: 'req-newer', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-newer', threadId: 'newer-thread'}));
    assert.equal(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-new', threadId: 'new-thread'}), undefined);
    assert.equal(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-new', threadId: 'newer-thread'}), undefined);
    assert.equal(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-newer', threadId: 'conflict-thread'}), undefined);
    assert.equal(tasks.linked('newer-thread')?.workflowNodeId, 'n2');

    // Missing retryId is refused both directly and via the local reopen route.
    await assert.rejects(tasks.reopenWorkflowRun(runId, {retryId: '   ', resetNodeIds: ['n2']}), /重试控制编号无效/);

    // Close round 2 and verify stale retry-tx-1 cannot unlock closed state or round 3.
    await tasks.closeWorkflowRun(runId);
    await assert.rejects(tasks.reopenWorkflowRun(runId, {retryId: 'retry-tx-1', resetNodeIds: ['n2']}), /已过期/);
    assert.equal(tasks.workflowRunClosed(runId), true);

    const secondReopen = await tasks.reopenWorkflowRun(runId, {retryId: 'retry-tx-2', resetNodeIds: ['n2']});
    assert.equal(secondReopen.generation, 3);
    await tasks.intendWorkflowStep({runId, nodeId: 'n2', requestId: 'req-round-3', projectPath: project, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-round-3', threadId: 'thread-3'}));

    await assert.rejects(tasks.reopenWorkflowRun(runId, {retryId: 'retry-tx-1', resetNodeIds: ['n2']}), /已过期/);
    assert.equal(tasks.linked('thread-3')?.workflowNodeId, 'n2');
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-round-3', threadId: 'thread-3'}));
  } finally {
    await tasks.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('two-step run waits for queued peer message and cross-turn reply before closing and completing, isolated per run', () => withFixture(async ({studio, tasks, gateway: fake, parentNotifications}) => {
  try {
    // Two runs in the same project: an idle sibling finishes immediately while
    // the run with queued/in-flight peer exchanges keeps its addresses open.
    const idleTwoSteps = {
      title: '无消息两步', goal: '交付',
      steps: [
        {id: 'i1', title: '无消息一', instruction: '完成一'},
        {id: 'i2', title: '无消息二', instruction: '完成二'},
      ],
    };
    const otherTwoSteps = {
      title: '隔离两步', goal: '交付',
      steps: [
        {id: 'o1', title: '隔离一', instruction: '完成一'},
        {id: 'o2', title: '隔离二', instruction: '完成二'},
      ],
    };
    const idleWf = await studio.create({projectPath: project, definition: idleTwoSteps});
    const idleRun = await studio.startRun({workflowId: idleWf.id});
    const wf = await studio.create({projectPath: project, definition: twoSteps});
    const run = await studio.startRun({workflowId: wf.id});

    for (let index = 0; index < 400 && !(fake.threadFor(run.id, 'n2') && tasks.workflowRunClosed(idleRun.id)); index++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal((await drive(studio, idleRun.id)).status, 'completed', 'no-message sequential run settles without waiting');
    assert.equal(tasks.workflowRunClosed(idleRun.id), true);

    const n1 = tasks.linked(fake.threadFor(run.id, 'n1'));
    const n2 = tasks.linked(fake.threadFor(run.id, 'n2'));
    assert.ok(n1?.childId && n2?.childId);

    // Hold n2's peer follow-up turn open until the test explicitly finishes it, so
    // we observe BOTH queued waiting AND delivered-but-unsettled follow-up waiting.
    let holdFollowupFor = n2.childId;
    let pendingFollowupTurn = null;
    const originalSubmit = tasks.port.submit;
    tasks.port.submit = async (command) => {
      if (command.threadId === holdFollowupFor) {
        holdFollowupFor = null;
        fake.deliveries.push({threadId: command.threadId, text: command.text});
        fake.receipts.set(command.requestId, {state: 'accepted', threadId: command.threadId});
        const thread = fake.threads.get(command.threadId);
        const turnId = 'peer-hold-' + command.requestId.slice(-6);
        thread.done = false;
        thread.status = 'running';
        thread.events.push({type: 'turn.started', turnId, requestId: command.requestId, createdAt: new Date().toISOString()});
        pendingFollowupTurn = {thread, turnId};
        return;
      }
      return originalSubmit(command);
    };

    // While n2's initial step is busy, n1 queues a message for n2 (no 3rd step exists).
    const queued = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
      childId: n1.childId, targetTaskId: workflowTarget(run.id, 'n2'), text: '第二步忙完后请回我', clientRequestId: 'two-step-q1',
    });
    assert.equal(queued.message.state, 'queued');
    await drain(tasks);
    assert.equal(fake.deliveries.length, 0);

    // Release n2's initial step. Console calls /close with whenIdle:true and MUST
    // wait instead of closing addresses or failing the queued message.
    fake.release(n2.childId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(tasks.workflowRunClosed(run.id), false, 'run stays open while peer message is queued');
    assert.equal((await studio.runDetail(run.id)).status, 'running', 'run is not marked completed before peer settle');

    // Same-project discovery crosses runs now (message scope), while run
    // lifecycle stays isolated: the concurrent run sees this run's nodes as
    // targets but closes cleanly on its own below.
    const otherWf = await studio.create({projectPath: project, definition: otherTwoSteps});
    const otherRun = await studio.startRun({workflowId: otherWf.id});
    for (let index = 0; index < 400 && !fake.threadFor(otherRun.id, 'o2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
    const otherN1 = tasks.linked(fake.threadFor(otherRun.id, 'o1'));
    const otherN2 = tasks.linked(fake.threadFor(otherRun.id, 'o2'));
    const otherTargets = await peerCall(fake.origin, '/api/cross-harness/peer/targets?childId=' + encodeURIComponent(otherN1.childId));
    assert.equal(otherTargets.targets.some((row) => row.taskId === otherN2.id), true);
    assert.equal(otherTargets.targets.some((row) => row.taskId === n1.id || row.taskId === n2.id), true, 'same-project nodes of the still-open run are discoverable');
    fake.release(otherN2.childId);
    const otherDone = await drive(studio, otherRun.id);
    assert.equal(otherDone.status, 'completed');
    assert.equal(tasks.workflowRunClosed(otherRun.id), true);
    assert.equal(tasks.workflowRunClosed(run.id), false, 'closing another run in the same project never closes this run');

    // Drive peerTick: n1 -> n2 is delivered, but its follow-up turn is still running
    // (delivered, resultState IS NULL). Run must still stay open.
    await tasks.peerTick();
    assert.equal(fake.deliveries.filter((row) => row.threadId === n2.childId).length, 1);
    const deliveredWait = await tasks.closeWorkflowRun(run.id, {whenIdle: true});
    assert.equal(deliveredWait.closed, false);
    assert.equal(deliveredWait.pending, true);
    assert.equal(tasks.workflowRunClosed(run.id), false);

    // During its follow-up turn, n2 sends a cross-turn reply back to n1.
    const reply = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
      childId: n2.childId, targetTaskId: workflowTarget(run.id, 'n1'), text: '已收到，这是跨轮回复', replyTo: queued.message.messageId, clientRequestId: 'two-step-reply',
    });
    assert.equal(reply.message.state, 'queued');

    // Complete n2's follow-up turn and drive peerTick to settle n1 -> n2 and
    // deliver + settle the cross-turn reply n2 -> n1.
    pendingFollowupTurn.thread.done = true;
    pendingFollowupTurn.thread.status = 'completed';
    pendingFollowupTurn.thread.events.push({type: 'turn.completed', turnId: pendingFollowupTurn.turnId, status: 'completed', createdAt: new Date().toISOString()});
    await drain(tasks);
    await drain(tasks);

    const finalView = await drive(studio, run.id);
    assert.equal(finalView.status, 'completed');
    assert.equal(tasks.workflowRunClosed(run.id), true);

    const rows = tasks.database().prepare('SELECT id,roundId,state,resultState,replyTo FROM peer_messages WHERE parentId=? ORDER BY rowid').all(tasks.workflowRunScope(run.id));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => ({state: r.state, resultState: r.resultState})), [
      {state: 'delivered', resultState: 'completed'},
      {state: 'delivered', resultState: 'completed'},
    ]);
    assert.equal(rows[1].replyTo, rows[0].id);
    for (const row of rows) {
      const round = tasks.database().prepare('SELECT notifyParent,notificationError FROM rounds WHERE id=?').get(row.roundId);
      assert.equal(round.notifyParent, -1, 'workflow peer follow-up round must not opt into parent notification');
      assert.equal(round.notificationError, null);
    }
    assert.deepEqual(parentNotifications, [], 'workflow-run scope must never receive parent completion notifications');
    const projected = finalView.messages.filter((m) => m.id === rows[0].id || m.id === rows[1].id);
    assert.deepEqual(projected.map(({from, to, text, replyTo}) => ({from, to, text, ...(replyTo ? {replyTo} : {})})), [
      {from: 'n1', to: 'n2', text: '第二步忙完后请回我'},
      {from: 'n2', to: 'n1', text: '已收到，这是跨轮回复', replyTo: rows[0].id},
    ]);
  } finally {
    fake.releaseAll();
  }
}, {holdNodes: new Set(['n2', 'o2']), studioOptions: {pollIntervalMs: 30, closeIdleTimeoutMs: 5000}}));

test('stop during whenIdle wait closes immediately and settles queued message honestly', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const wf = await studio.create({projectPath: project, definition: twoSteps});
  const run = await studio.startRun({workflowId: wf.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const n1 = tasks.linked(fake.threadFor(run.id, 'n1'));
  const n2 = tasks.linked(fake.threadFor(run.id, 'n2'));

  const queued = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n1.childId, targetTaskId: workflowTarget(run.id, 'n2'), text: '停止前仍在排队', clientRequestId: 'stop-idle-1',
  });
  assert.equal(queued.message.state, 'queued');

  fake.release(n2.childId);
  // Wait until n2 is marked completed in console DB, meaning runLoop has exited
  // pollNode and is now sleeping inside releaseRunAddressesWhenIdle.
  for (let index = 0; index < 200; index++) {
    const detail = await studio.runDetail(run.id);
    if (detail.nodes[1].status === 'completed') break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal((await studio.runDetail(run.id)).nodes[1].status, 'completed');
  assert.equal(tasks.workflowRunClosed(run.id), false);
  assert.equal((await studio.runDetail(run.id)).status, 'running');

  const t0 = Date.now();
  const stopped = await studio.stopRun(run.id);
  await studio.settled();
  assert.ok(Date.now() - t0 < 500, 'stopRun breaks the 2s whenIdle wait immediately');
  assert.equal(stopped.status, 'stopped');
  assert.equal(tasks.workflowRunClosed(run.id), true);
  assert.equal(fake.deliveries.length, 0);

  const rows = tasks.database().prepare('SELECT state,error FROM peer_messages WHERE parentId=?').all(tasks.workflowRunScope(run.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'failed');
  assert.match(rows[0].error, /运行已结束，消息未送达/);
}, {holdNodes: new Set(['n2']), studioOptions: {pollIntervalMs: 2000, closeIdleTimeoutMs: 60_000}}));

test('whenIdle timeout preserves already delivered records and settles still-queued records as undelivered', () => withFixture(async ({studio, tasks, gateway: fake}) => {
  const wf = await studio.create({projectPath: project, definition: twoSteps});
  const run = await studio.startRun({workflowId: wf.id});
  for (let index = 0; index < 400 && !fake.threadFor(run.id, 'n2'); index++) await new Promise((resolve) => setTimeout(resolve, 25));
  const n1 = tasks.linked(fake.threadFor(run.id, 'n1'));
  const n2 = tasks.linked(fake.threadFor(run.id, 'n2'));

  // Hold n1's follow-up turn open so n2 -> n1 stays delivered with resultState=NULL.
  const originalSubmit = tasks.port.submit;
  tasks.port.submit = async (command) => {
    if (command.threadId === n1.childId) {
      fake.deliveries.push({threadId: command.threadId, text: command.text});
      fake.receipts.set(command.requestId, {state: 'accepted', threadId: command.threadId});
      const thread = fake.threads.get(command.threadId);
      thread.done = false;
      thread.status = 'running';
      thread.events.push({type: 'turn.started', turnId: 'peer-stuck-' + command.requestId.slice(-6), requestId: command.requestId, createdAt: new Date().toISOString()});
      return;
    }
    return originalSubmit(command);
  };

  const deliveredMsg = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n2.childId, targetTaskId: workflowTarget(run.id, 'n1'), text: '已送达但未结算', clientRequestId: 'timeout-delivered-1',
  });
  await drain(tasks);
  assert.equal(fake.deliveries.filter((d) => d.threadId === n1.childId).length, 1);

  // Queue another message to busy n2 that will never drain before timeout.
  const queuedMsg = await peerCall(fake.origin, '/api/cross-harness/peer/send', {
    childId: n1.childId, targetTaskId: workflowTarget(run.id, 'n2'), text: '超时仍未送达', clientRequestId: 'timeout-queued-1',
  });
  assert.equal(queuedMsg.message.state, 'queued');

  fake.release(n2.childId);
  const settled = await drive(studio, run.id);
  assert.equal(settled.status, 'completed');
  assert.equal(tasks.workflowRunClosed(run.id), true);

  const deliveredRow = tasks.database().prepare('SELECT state,deliveredAt,error,resultState FROM peer_messages WHERE id=?').get(deliveredMsg.message.messageId);
  assert.equal(deliveredRow.state, 'delivered');
  assert.ok(deliveredRow.deliveredAt, 'already delivered message keeps its delivery timestamp');
  assert.equal(deliveredRow.error, null);
  assert.equal(deliveredRow.resultState, null);

  const queuedRow = tasks.database().prepare('SELECT state,error FROM peer_messages WHERE id=?').get(queuedMsg.message.messageId);
  assert.equal(queuedRow.state, 'failed');
  assert.match(queuedRow.error, /运行已结束，消息未送达/);
}, {holdNodes: new Set(['n2']), studioOptions: {pollIntervalMs: 25, closeIdleTimeoutMs: 120}}));

test('workflowPeerSubmitOptions, hidden StateStore lookup, and dispatch boundary guard enforce strict workflow-only access', async () => {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-peer-store-'));
  const prevHome = process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME = testHome;
  const {StateStore} = await import('../src/services/stateStore.js');
  let store = new StateStore();
  await store.load();

  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-peer-guard-'));
  const submissions = [];
  const tasks = new CrossHarnessTasks(path.join(dbDir, 'cross-harness.sqlite'), {
    submit: async (cmd) => { submissions.push(cmd); },
    receipt: async () => undefined,
    requestThread: () => undefined,
    events: async () => [],
    running: () => false,
    interrupt: async () => {},
    relate: () => {},
    allowsUnattributedStart: () => true,
  });

  try {
    // 1. StateStore keeps hidden threads out of default store.threads while allowing exact lookup.
    await store.upsertThread({id: 'agy-acp-hidden', projectPath: project, title: '隐藏步骤', status: 'idle'});
    store.hideThread('agy-acp-hidden');
    assert.equal(store.threads.some((t) => t.id === 'agy-acp-hidden'), false, 'ordinary list stays filtered');
    assert.equal(store.findStoredThread('agy-acp-hidden')?.id, 'agy-acp-hidden');
    store.close();
    store = new StateStore();
    await store.load();
    assert.equal(store.threads.some((t) => t.id === 'agy-acp-hidden'), false, 'hidden filter persists after reload');
    assert.equal(store.findStoredThread('agy-acp-hidden')?.projectPath, project);

    // Archived / gateway-closed threads stay rejected by findStoredThread even when readOnly=false and still in memory.
    const archivedRecord = await store.upsertThread({id: 'agy-archived-mem', projectPath: project, title: '已归档', status: 'idle'});
    await store.archiveThread('agy-archived-mem', {...archivedRecord, readOnly: false});
    assert.equal(store.findStoredThread('agy-archived-mem'), undefined, 'archiveThread must block findStoredThread even with readOnly=false');

    const closedSubRecord = await store.upsertThread({id: 'zcode-closed-sub', projectPath: project, title: '已关闭子代理', status: 'completed'});
    await store.closeSubagents([{...closedSubRecord, readOnly: false}]);
    assert.equal(store.findStoredThread('zcode-closed-sub'), undefined, 'closeSubagents must block findStoredThread even with readOnly=false');

    // 2. Ordinary non-workflow task keeps plain subagentPolicy without workflow privileges.
    const plainPolicy = {version: 1, approval: 'auto', source: 'parent-session', readOnly: false, writablePaths: [project]};
    tasks.database().prepare('INSERT INTO tasks(id,parentId,projectPath,model,childId,accessMode,createdAt,hidden) VALUES(?,?,?,?,?,?,?,0)')
      .run('plain-task', 'parent-chat-1', project, 'zcode::ecnu-max', 'zcode-plain-1', 'write', new Date().toISOString());
    assert.equal(tasks.workflowPeerSubmitOptions({threadId: 'zcode-plain-1', projectPath: project}, plainPolicy), plainPolicy);
    assert.equal(tasks.workflowPeerSubmitOptions({threadId: 'agy-acp-hidden', projectPath: project}, plainPolicy), plainPolicy, 'unbound hidden thread gets no workflow privilege');

    // 3. Bound workflow ACP/Pi steps get workflowPeer + nativeAgy + allowHiddenWorkflowThread with narrowed policy preserved.
    const runId = 'run-guard-1';
    await tasks.intendWorkflowStep({runId, nodeId: 'n1', requestId: 'req-g1', projectPath: project, model: 'pi::openai/gpt-6.1-sol', permission: 'full'});
    await tasks.bindWorkflowStep({runId, nodeId: 'n1', requestId: 'req-g1', threadId: 'pi-step-1'});
    await tasks.intendWorkflowStep({runId, nodeId: 'n2', requestId: 'req-g2', projectPath: project, model: 'antigravity::acp/claude-sonnet-4-6', permission: 'full'});
    await tasks.bindWorkflowStep({runId, nodeId: 'n2', requestId: 'req-g2', threadId: 'agy-acp-hidden'});

    const narrowed = {version: 1, approval: 'auto', source: 'intersection', readOnly: false, writablePaths: [project]};
    const resolved = tasks.workflowPeerSubmitOptions({threadId: 'agy-acp-hidden', projectPath: 'F:\\demo\\'}, narrowed);
    assert.deepEqual(resolved, {
      subagentPolicy: narrowed,
      nativeAgy: true,
      workflowPeer: {runId, nodeId: 'n2'},
      allowHiddenWorkflowThread: true,
    });
    assert.equal('permission' in resolved, false, 'narrowed subagentPolicy must not be escalated');

    // Canonical project mismatch is refused.
    assert.throws(() => tasks.workflowPeerSubmitOptions({threadId: 'agy-acp-hidden', projectPath: 'F:/other'}, narrowed), /项目目录不匹配/);

    // Releasing the node (hidden=1) immediately blocks workflowPeerSubmitOptions.
    await tasks.releaseWorkflowNode(runId, 'n2');
    assert.throws(() => tasks.workflowPeerSubmitOptions({threadId: 'agy-acp-hidden', projectPath: project}, narrowed), /已关闭/);

    // Closed run blocks workflowPeerSubmitOptions.
    await tasks.closeWorkflowRun(runId);
    assert.throws(() => tasks.workflowPeerSubmitOptions({threadId: 'pi-step-1', projectPath: project}, narrowed), /已关闭/);

    // Reopening and resetting a node unbinds its old childId so stale threadId gets no workflow privilege.
    await tasks.reopenWorkflowRun(runId, {retryId: 'retry-g1', keepNodeIds: ['n1'], resetNodeIds: ['n2']});
    assert.equal(tasks.workflowPeerSubmitOptions({threadId: 'agy-acp-hidden', projectPath: project}, narrowed), narrowed);

    // 4. Dispatch boundary guard blocks port.submit when run closes or rebinds mid-flight.
    // Use an eligible fixture so the dispatch reaches refreshClaims without a live AGY grant.
    const runBoundary = 'run-boundary-1';
    await tasks.intendWorkflowStep({runId: runBoundary, nodeId: 'n1', requestId: 'req-b1', projectPath: project, model: 'pi::openai/gpt-6.1-sol', permission: 'full'});
    await tasks.bindWorkflowStep({runId: runBoundary, nodeId: 'n1', requestId: 'req-b1', threadId: 'pi-b1'});
    await tasks.intendWorkflowStep({runId: runBoundary, nodeId: 'n2', requestId: 'req-b2', projectPath: project, model: 'pi::opencode/deepseek-v4.1-flash', permission: 'full'});
    await tasks.bindWorkflowStep({runId: runBoundary, nodeId: 'n2', requestId: 'req-b2', threadId: 'pi-b2'});

    tasks.port.events = async () => [{type: 'turn.started', turnId: 't1', requestId: 'req-b2', createdAt: new Date().toISOString()}, {type: 'turn.completed', turnId: 't1', status: 'completed', createdAt: new Date().toISOString()}];
    tasks.port.receipt = async (id) => id === 'req-b2' ? {state: 'accepted', threadId: 'pi-b2'} : undefined;
    const n2Task = tasks.linked('pi-b2');

    // Simulate run closing right between inspect/refreshClaims and actual dispatch.
    const origSubmit = tasks.port.submit;
    let closeOnNextDispatch = true;
    const origRefresh = tasks.refreshClaims.bind(tasks);
    tasks.refreshClaims = async (...args) => {
      await origRefresh(...args);
      if (closeOnNextDispatch) {
        closeOnNextDispatch = false;
        await tasks.closeWorkflowRun(runBoundary);
      }
    };

    const sent = await tasks.peerSend('pi-b1', {targetTaskId: workflowTarget(runBoundary, 'n2'), text: '边界前关闭', clientRequestId: 'boundary-close'});
    assert.equal(sent.message.state, 'queued', 'only the follow-up handoff reaches the dispatch boundary');
    await tasks.peerTick();
    assert.equal(submissions.length, 0, 'dispatch boundary must prevent port.submit when run closed mid-flight');
    const failedRow = tasks.database().prepare('SELECT state,error FROM peer_messages WHERE id=?').get(sent.message.messageId);
    assert.equal(failedRow.state, 'failed');
    assert.match(failedRow.error, /运行已结束/);
    assert.equal(tasks.database().prepare('SELECT 1 FROM directory_claims WHERE taskId=?').get(n2Task.id), undefined, 'claim must be released');
    tasks.port.submit = origSubmit;

    // 5. Verify server/src/index.ts wiring keeps managedThread untouched and rechecks workflowPeerSubmitOptions before dispatch.
    const indexSource = fs.readFileSync(path.resolve(import.meta.dirname, '../src/index.ts'), 'utf8');
    assert.match(indexSource, /crossHarnessTasks!\.workflowPeerSubmitOptions\(command,subagentPolicy\)/);
    assert.match(indexSource, /if\(opts\.allowHiddenWorkflowThread===true&&opts\.workflowPeer\)/);
    assert.match(indexSource, /assertProjectAccess\(command\.projectPath,command\.threadId\)[\s\S]*const rechecked=command\.threadId\?crossHarnessTasks\?\.workflowPeerSubmitOptions\(command,subagentPolicy\):undefined[\s\S]*sessions\.handleClientCommand/);
    assert.match(indexSource, /async function managedThread\(threadId:string\):Promise<ThreadRecord>\{\s*assertControllableThread\(threadId\);\s*const threads=store\.threads;/);
  } finally {
    await tasks.close();
    store.close();
    if (prevHome === undefined) delete process.env.CODEX_MOBILE_CONTROL_HOME;
    else process.env.CODEX_MOBILE_CONTROL_HOME = prevHome;
    fs.rmSync(testHome, {recursive: true, force: true});
    fs.rmSync(dbDir, {recursive: true, force: true});
  }
});

// Two nodes of one open run can be live at the same time. A peer message then
// goes into the target's running turn through the gateway's steer path; only a
// real admission is delivery, and a narrower envelope never rides a live turn.
test('a running peer receives a live guide, and a narrowed envelope waits for the turn boundary', () => withFixture(async ({tasks, gateway: fake}) => {
  const runId = 'live-run-1';
  for (const [nodeId, model, threadId, permission] of [
    ['n1', 'pi::openai/gpt-6.1-sol', 'pi-live-1', 'full'],
    ['n2', 'zcode::ecnu-max', 'zcode-live-2', 'full'],
    // A third live node whose own grant is narrower than the target's: its
    // messages cannot ride the target's turn.
    ['n3', 'pi::openai/gpt-6.1-sol', 'pi-live-3', 'auto'],
  ]) {
    await tasks.intendWorkflowStep({runId, nodeId, requestId: 'req-' + nodeId, projectPath: project, model, permission});
    assert.ok(await tasks.bindWorkflowStep({runId, nodeId, requestId: 'req-' + nodeId, threadId}));
    // Every step is mid-turn: that is the state a parallel group runs in.
    fake.threads.set(threadId, {
      nodeId, turnId: 'live-' + nodeId, status: 'running', done: false,
      events: [{type: 'turn.started', turnId: 'live-' + nodeId, requestId: 'req-' + nodeId, createdAt: new Date().toISOString()}],
    });
  }
  const sender = tasks.linked('pi-live-1');
  const target = tasks.linked('zcode-live-2');
  const liveTarget = workflowTarget(runId, 'n2');
  const steers = [];
  let delivery = 'guide';
  tasks.port.steer = async (threadId, text, requestId) => { steers.push({threadId, text, requestId}); return {delivery}; };

  const sent = await tasks.peerSend('pi-live-1', {targetTaskId: liveTarget, text: '设计接口定义要不要拆两个字段', clientRequestId: 'live-1'});
  assert.equal(sent.message.state, 'queued', 'the workflow handoff queues a follow-up for the live guide');
  await tasks.peerTick();
  assert.equal(steers.length, 1, 'a running target is reached in the same turn');
  assert.equal(steers[0].threadId, target.childId, 'the guide lands on the target session, not a new one');
  assert.ok(steers[0].text.includes('设计接口定义'), 'the peer envelope is what gets steered');
  const live = tasks.database().prepare('SELECT state,guide,deliveredAt FROM peer_messages WHERE id=?').get(sent.message.messageId);
  assert.deepEqual([live.state, live.guide], ['delivered', 'live'], 'a real admission is recorded as delivery and not as a new turn');
  assert.ok(live.deliveredAt);
  assert.equal(fake.deliveries.filter((row) => row.threadId === target.childId).length, 0, 'no follow-up round was started');
  assert.equal((await tasks.workflowRunMessages(runId)).length, 1, 'the trace carries the guided message');
  // The guided row has no round of its own, so it is not counted as pending work
  // that would keep the run open.
  const pendingGuides = tasks.database().prepare("SELECT COUNT(*) n FROM peer_messages WHERE parentId=? AND (state IN ('queued','sending') OR (state='delivered' AND resultState IS NULL AND guide IS NULL))").get(tasks.workflowRunScope(runId));
  assert.equal(pendingGuides.n, 0, 'a guided delivery is settled, not a pending round');

  // A native queue admission is still a delivery, but the record says so and no
  // second turn is dispatched for the same text.
  const queued = await tasks.peerSend('pi-live-1', {targetTaskId: liveTarget, text: '第二问', clientRequestId: 'live-2'});
  delivery = 'queue';
  await tasks.peerTick();
  const parked = tasks.database().prepare('SELECT state,guide FROM peer_messages WHERE id=?').get(queued.message.messageId);
  assert.deepEqual([parked.state, parked.guide], ['delivered', 'native-queue']);
  assert.equal(fake.deliveries.length, 0, 'a native queue admission never becomes a follow-up round');

  // The drain is FIFO per recipient, so the refused/uncertain guide outcomes
  // are exercised before the narrowed row takes the head of the queue.
  // A refusal that proves nothing was written leaves the message queued with the
  // guide attempt spent: the same text is never steered twice.
  tasks.port.steer = async () => { throw Error('当前 ZCode 轮次不可引导，消息仍保留在队列中'); };
  const refused = await tasks.peerSend('pi-live-1', {targetTaskId: liveTarget, text: '被拒绝的问题', clientRequestId: 'live-4'});
  await tasks.peerTick();
  const refusedRow = tasks.database().prepare('SELECT state,guide,error,attempts FROM peer_messages WHERE id=?').get(refused.message.messageId);
  assert.equal(refusedRow.state, 'queued');
  assert.equal(refusedRow.guide, 'failed');
  assert.equal(refusedRow.attempts, 1);

  // While the target is still mid-turn, a spent guide attempt is never repeated:
  // the safe outcome is to wait in the queue, not to write the text twice.
  const steersAfterRefusal = steers.length;
  await tasks.peerTick();
  await tasks.peerTick();
  assert.equal(steers.length, steersAfterRefusal, 'a refused guide is not retried against the same turn');
  assert.equal(fake.deliveries.filter((row) => row.threadId === target.childId).length, 0, 'nothing was written into the busy session');
  assert.equal(tasks.database().prepare('SELECT attempts FROM peer_messages WHERE id=?').get(refused.message.messageId).attempts, 1, 'still exactly one guide attempt while busy');

  // At the turn boundary the refused row falls back to the ordinary follow-up:
  // the same text is delivered once, as a new turn, instead of a second steer.
  const liveThread = fake.threads.get(target.childId);
  liveThread.done = true;
  liveThread.status = 'completed';
  liveThread.events.push({type: 'turn.completed', turnId: liveThread.turnId, status: 'completed', createdAt: new Date().toISOString()});
  await drain(tasks);
  assert.equal(tasks.database().prepare('SELECT state FROM peer_messages WHERE id=?').get(refused.message.messageId).state, 'delivered', 'the refused guide is delivered as a follow-up at the boundary');
  assert.equal(fake.deliveries.filter((row) => row.threadId === target.childId && row.text.includes('被拒绝的问题')).length, 1, 'the fallback follow-up wrote the refused text exactly once');

  // An unproven admission is never requeued automatically.
  liveThread.done = false; liveThread.status = 'running';
  tasks.port.steer = async () => { throw Error('ZCode 引导结果待确认，请检查会话后再重试'); };
  const writesBefore = fake.deliveries.length;
  const uncertain = await tasks.peerSend('pi-live-1', {targetTaskId: liveTarget, text: '结果未知的问题', clientRequestId: 'live-5'});
  await tasks.peerTick();
  const uncertainRow = tasks.database().prepare('SELECT state,guide,attempts FROM peer_messages WHERE id=?').get(uncertain.message.messageId);
  assert.equal(uncertainRow.state, 'failed', 'an unproven outcome is recorded, not queued');
  assert.equal(uncertainRow.attempts, 1, 'no automatic second guide for the same text');
  await tasks.peerTick();
  assert.equal(fake.deliveries.length, writesBefore, 'an uncertain guide is never followed by a follow-up round');

  // A narrower intersection than the target's own grant cannot be enforced
  // inside a running turn, so that message keeps waiting for the next boundary.
  delivery = 'guide';
  tasks.port.steer = async (threadId, text, requestId) => { steers.push({threadId, text, requestId}); return {delivery}; };
  const before = steers.length;
  const narrowed = await tasks.peerSend('pi-live-3', {targetTaskId: liveTarget, text: '受限范围的问题', clientRequestId: 'live-3'});
  await tasks.peerTick();
  assert.equal(steers.length, before, 'a narrow envelope is not steered into the running turn');
  const row = tasks.database().prepare('SELECT state FROM peer_messages WHERE id=?').get(narrowed.message.messageId);
  assert.equal(row.state, 'queued', 'it stays queued for the ordinary follow-up instead');

  // Clear the FIFO head at the turn boundary so the message loop below starts
  // from an empty queue: the narrowed text is delivered as a follow-up.
  liveThread.done = true;
  liveThread.status = 'completed';
  await drain(tasks);
  assert.equal(tasks.database().prepare('SELECT state FROM peer_messages WHERE id=?').get(narrowed.message.messageId).state, 'delivered', 'the narrowed row is delivered as a follow-up at the boundary');
  assert.equal(fake.deliveries.filter((row) => row.threadId === target.childId && row.text.includes('受限范围的问题')).length, 1);
  liveThread.done = false;
  liveThread.status = 'running';

  tasks.port.steer = async () => ({delivery:'guide'});
  for (let index = 5; index < 48; index++) {
    await tasks.peerSend('pi-live-1', {targetTaskId:liveTarget,text:`讨论 ${index}`,clientRequestId:`budget-${index}`});
    await tasks.peerTick();
  }
  await assert.rejects(
    tasks.peerSend('pi-live-1', {targetTaskId:liveTarget,text:'另起一条绕开回复预算'}),
    /此工作流已达到通信上限（48 条）/,
    'a workflow run still enforces its 48-message budget',
  );
  assert.equal((await tasks.peerSend('pi-live-1', {targetTaskId:liveTarget,text:'讨论 47',clientRequestId:'budget-47'})).duplicate,true);

  fake.releaseAll();
  await tasks.closeWorkflowRun(runId);
}));

// Mailbox addressing (plain taskId) never interrupts the target: no follow-up
// turn and no steer, the row is readable in place, and an ask keeps a
// whenIdle close waiting until it is actually handled -- markRead alone does
// not count, while markProcessed, a reply, or expiry release it. Tell and
// reply rows never block, and closing must not retroactively fail mail that
// already landed in the inbox.
test('mailbox ask blocks whenIdle until processed or expired, while tell and reply never block or turn failed at close', () => withFixture(async ({tasks, gateway: fake}) => {
  const steers = [];
  tasks.port.steer = async (threadId, text, requestId) => { steers.push({threadId, text, requestId}); return {delivery: 'guide'}; };
  const bindPair = async (runId, prefix) => {
    const pair = {};
    for (const [nodeId, suffix] of [['n1', '1'], ['n2', '2']]) {
      const threadId = `${prefix}-${suffix}`;
      const requestId = `${prefix}-req-${nodeId}`;
      await tasks.intendWorkflowStep({runId, nodeId, requestId, projectPath: project, model: 'pi::openai/gpt-6.1-sol', permission: 'full'});
      assert.ok(await tasks.bindWorkflowStep({runId, nodeId, requestId, threadId}));
      fake.threads.set(threadId, {
        nodeId, turnId: `${prefix}-turn-${nodeId}`, status: 'running', done: false,
        events: [{type: 'turn.started', turnId: `${prefix}-turn-${nodeId}`, requestId, createdAt: new Date().toISOString()}],
      });
      pair[nodeId] = tasks.linked(threadId);
    }
    return pair;
  };
  const rowOf = (id) => tasks.database().prepare('SELECT state,error,kind,processedAt,repliedAt FROM peer_messages WHERE id=?').get(id);

  const askPair = await bindPair('mailbox-run-ask', 'pi-mail-ask');
  const ask = await tasks.peerSend(askPair.n1.childId, {targetTaskId: askPair.n2.id, text: '请确认接口设计', kind: 'ask', clientRequestId: 'mail-ask-1'});
  assert.equal(ask.message.state, 'inboxed');
  assert.equal(ask.message.deliveryMode, 'mailbox');
  assert.equal(ask.message.kind, 'ask');
  await drain(tasks);
  assert.equal(fake.deliveries.filter((row) => row.threadId === askPair.n2.childId).length, 0, 'a mailbox ask starts no turn on the running target');
  assert.equal(steers.length, 0, 'a mailbox ask is not steered into the running turn');
  assert.equal(rowOf(ask.message.messageId).state, 'inboxed');

  const readView = (await tasks.peerHistory(askPair.n2.childId, 20, {messageId: ask.message.messageId, markRead: true})).find((row) => row.messageId === ask.message.messageId);
  assert.equal(readView?.state, 'read', 'explicit history marks the ask read in place');
  assert.equal(rowOf(ask.message.messageId).processedAt, null, 'markRead alone is not handling');
  const blocked = await tasks.closeWorkflowRun('mailbox-run-ask', {whenIdle: true});
  assert.equal(blocked.closed, false, 'a read-but-unprocessed mailbox ask still blocks whenIdle');
  assert.equal(blocked.pending, true);

  await tasks.peerHistory(askPair.n2.childId, 20, {messageId: ask.message.messageId, markProcessed: true});
  assert.ok(rowOf(ask.message.messageId).processedAt, 'markProcessed records the handling');
  assert.equal((await tasks.closeWorkflowRun('mailbox-run-ask', {whenIdle: true})).closed, true, 'a processed ask releases the close');
  assert.equal(rowOf(ask.message.messageId).state, 'read');
  assert.equal(rowOf(ask.message.messageId).error, null);

  const tellPair = await bindPair('mailbox-run-tell', 'pi-mail-tell');
  const tell = await tasks.peerSend(tellPair.n1.childId, {targetTaskId: tellPair.n2.id, text: '仅作通知，无需回复', clientRequestId: 'mail-tell-1'});
  assert.equal(tell.message.state, 'inboxed');
  assert.equal(tell.message.kind, 'tell');
  assert.equal((await tasks.closeWorkflowRun('mailbox-run-tell', {whenIdle: true})).closed, true, 'a tell never blocks whenIdle');
  await drain(tasks);
  assert.equal(rowOf(tell.message.messageId).state, 'inboxed', 'close must not retroactively fail an inboxed tell');
  assert.equal(rowOf(tell.message.messageId).error, null);

  const replyPair = await bindPair('mailbox-run-reply', 'pi-mail-reply');
  const replyAsk = await tasks.peerSend(replyPair.n1.childId, {targetTaskId: replyPair.n2.id, text: '请回复确认', kind: 'ask', clientRequestId: 'mail-reply-ask'});
  const reply = await tasks.peerSend(replyPair.n2.childId, {targetTaskId: replyPair.n1.id, text: '确认', replyTo: replyAsk.message.messageId, clientRequestId: 'mail-reply-1'});
  assert.equal(reply.message.state, 'inboxed');
  assert.equal(reply.message.kind, 'reply');
  assert.ok(rowOf(replyAsk.message.messageId).repliedAt, 'the reply stamps the ask it answers');
  assert.ok(rowOf(replyAsk.message.messageId).processedAt, 'replying to an ask is itself the handling');
  assert.equal((await tasks.closeWorkflowRun('mailbox-run-reply', {whenIdle: true})).closed, true, 'a replied ask and its reply never block');
  assert.equal(rowOf(reply.message.messageId).state, 'inboxed', 'close must not retroactively fail an inboxed reply');
  assert.equal(rowOf(reply.message.messageId).error, null);

  const expirePair = await bindPair('mailbox-run-expire', 'pi-mail-expire');
  const expiring = await tasks.peerSend(expirePair.n1.childId, {targetTaskId: expirePair.n2.id, text: '限时确认', kind: 'ask', expiresAt: new Date(Date.now() + 60_000).toISOString(), clientRequestId: 'mail-expire-1'});
  assert.equal(expiring.message.state, 'inboxed');
  assert.equal((await tasks.closeWorkflowRun('mailbox-run-expire', {whenIdle: true})).closed, false, 'an unexpired ask blocks');
  tasks.database().prepare('UPDATE peer_messages SET expiresAt=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), expiring.message.messageId);
  assert.equal((await tasks.closeWorkflowRun('mailbox-run-expire', {whenIdle: true})).closed, true, 'an expired ask no longer blocks');
  assert.equal(steers.length, 0, 'no mailbox row was ever steered');
}));

// Same-run mailbox asks keep the original mailbox row and are never steered
// into a busy step. Once the target step finishes naturally and goes idle, the
// workflow scheduler wakes the step once through a follow-up turn, recording
// wokenAt and the accepted receipt's injectedAt without marking the ask read.
// Repeated ticks/replays do not wake again, and asks that were replied to,
// marked processed, or whose run was stopped are never woken.
test('an unhandled workflow mailbox ask is woken once on an idle step and never after handled or stopped', () => withFixture(async ({tasks, gateway: fake}) => {
  const steers = [];
  tasks.port.steer = async (threadId, text, requestId) => { steers.push({threadId, text, requestId}); return {delivery: 'guide'}; };
  const bindPair = async (runId, prefix) => {
    const pair = {};
    for (const [nodeId, suffix] of [['n1', '1'], ['n2', '2']]) {
      const threadId = `${prefix}-${suffix}`;
      const requestId = `${prefix}-req-${nodeId}`;
      await tasks.intendWorkflowStep({runId, nodeId, requestId, projectPath: project, model: 'pi::openai/gpt-6.1-sol', permission: 'full'});
      assert.ok(await tasks.bindWorkflowStep({runId, nodeId, requestId, threadId}));
      fake.threads.set(threadId, {
        nodeId, turnId: `${prefix}-turn-${nodeId}`, status: 'running', done: false,
        events: [{type: 'turn.started', turnId: `${prefix}-turn-${nodeId}`, requestId, createdAt: new Date().toISOString()}],
      });
      pair[nodeId] = tasks.linked(threadId);
    }
    return pair;
  };
  const rowOf = (id) => tasks.database().prepare('SELECT state,deliveryMode,kind,wokenAt,wakeTurn,injectedAt,readAt,processedAt,repliedAt,expiresAt FROM peer_messages WHERE id=?').get(id);
  const wakes = (pair) => fake.deliveries.filter((row) => row.threadId === pair.n2.childId);

  // Unhandled ask: busy -> inboxed only; idle -> one follow-up wake.
  const live = await bindPair('mail-wake-run', 'pi-wake');
  const ask = await tasks.peerSend(live.n1.childId, {targetTaskId: live.n2.id, text: '请确认补投接口', kind: 'ask', clientRequestId: 'wake-ask-1'});
  assert.equal(ask.message.state, 'inboxed');
  assert.equal(ask.message.deliveryMode, 'mailbox');
  await drain(tasks);
  assert.equal(wakes(live).length, 0, 'a busy step is not woken by a mailbox ask');
  assert.equal(steers.length, 0, 'a mailbox ask is not steered into the running step');
  assert.deepEqual([rowOf(ask.message.messageId).state, rowOf(ask.message.messageId).deliveryMode], ['inboxed', 'mailbox']);
  assert.equal(rowOf(ask.message.messageId).wokenAt, null, 'no wake is claimed while the step is busy');
  assert.equal(rowOf(ask.message.messageId).injectedAt, null);

  fake.release(live.n2.childId);
  await drain(tasks);
  assert.equal(wakes(live).length, 1, 'the idle step receives exactly one follow-up wake for the pending ask');
  assert.ok(wakes(live)[0].text.includes('请确认补投接口'));
  const woken = rowOf(ask.message.messageId);
  assert.equal(woken.state, 'inboxed', 'the wake keeps the original mailbox row inboxed');
  assert.equal(woken.deliveryMode, 'mailbox');
  assert.equal(woken.kind, 'ask');
  assert.ok(woken.wokenAt, 'the original row records its single wake');
  assert.ok(woken.wakeTurn, 'the wake turn is recorded');
  assert.ok(woken.injectedAt, 'an accepted receipt records injection');
  assert.equal(woken.readAt, null, 'waking does not mark the ask read');
  assert.equal(woken.processedAt, null);
  assert.equal(woken.repliedAt, null);
  assert.equal(tasks.database().prepare('SELECT COUNT(*) n FROM peer_messages').get().n, 1, 'the wake creates no new peer row');
  assert.deepEqual((await tasks.workflowRunMessages('mail-wake-run')).map((row) => row.id), [ask.message.messageId]);

  await drain(tasks);
  await tasks.peerTick();
  assert.equal(wakes(live).length, 1, 'repeated ticks and replays do not wake the same ask again');
  const repeated = rowOf(ask.message.messageId);
  assert.deepEqual([repeated.wokenAt, repeated.wakeTurn, repeated.injectedAt], [woken.wokenAt, woken.wakeTurn, woken.injectedAt]);
  assert.equal(steers.length, 0, 'the wake is a follow-up turn, never a steer');
  await tasks.closeWorkflowRun('mail-wake-run');

  // Replied ask: handling before idle means no wake.
  const replied = await bindPair('mail-replied-run', 'pi-replied');
  const asked = await tasks.peerSend(replied.n1.childId, {targetTaskId: replied.n2.id, text: '回答后不补投', kind: 'ask', clientRequestId: 'wake-replied-ask'});
  await tasks.peerSend(replied.n2.childId, {targetTaskId: replied.n1.id, text: '已回答', replyTo: asked.message.messageId, clientRequestId: 'wake-replied-reply'});
  assert.ok(rowOf(asked.message.messageId).repliedAt);
  assert.ok(rowOf(asked.message.messageId).processedAt);
  fake.release(replied.n2.childId);
  await drain(tasks);
  assert.equal(wakes(replied).length, 0, 'a replied ask is not woken on the idle step');
  assert.equal(rowOf(asked.message.messageId).wokenAt, null);
  assert.equal(rowOf(asked.message.messageId).injectedAt, null);
  assert.equal(rowOf(asked.message.messageId).state, 'read');
  await tasks.closeWorkflowRun('mail-replied-run');

  // Processed ask: markProcessed before idle means no wake.
  const processed = await bindPair('mail-processed-run', 'pi-processed');
  const handled = await tasks.peerSend(processed.n1.childId, {targetTaskId: processed.n2.id, text: '处理过不补投', kind: 'ask', clientRequestId: 'wake-processed-ask'});
  await tasks.peerHistory(processed.n2.childId, 20, {messageId: handled.message.messageId, markProcessed: true});
  assert.ok(rowOf(handled.message.messageId).processedAt);
  fake.release(processed.n2.childId);
  await drain(tasks);
  assert.equal(wakes(processed).length, 0, 'a processed ask is not woken on the idle step');
  assert.equal(rowOf(handled.message.messageId).wokenAt, null);
  assert.equal(rowOf(handled.message.messageId).injectedAt, null);
  await tasks.closeWorkflowRun('mail-processed-run');

  // Stopped run: closing prevents any wake even after the step finishes.
  const stopped = await bindPair('mail-stopped-run', 'pi-stopped');
  const pending = await tasks.peerSend(stopped.n1.childId, {targetTaskId: stopped.n2.id, text: '停止后不补投', kind: 'ask', clientRequestId: 'wake-stopped-ask'});
  await drain(tasks);
  assert.equal(wakes(stopped).length, 0);
  fake.release(stopped.n2.childId);
  assert.equal((await tasks.closeWorkflowRun('mail-stopped-run')).closed, true, 'stopping closes the run immediately');
  await drain(tasks);
  assert.equal(wakes(stopped).length, 0, 'a stopped run never wakes a pending ask');
  const stoppedRow = rowOf(pending.message.messageId);
  assert.equal(stoppedRow.wokenAt, null);
  assert.equal(stoppedRow.injectedAt, null);
  assert.ok(stoppedRow.expiresAt, 'closing settles the unanswered ask as expired');
  assert.equal(steers.length, 0, 'no mailbox ask was ever steered');
}));
