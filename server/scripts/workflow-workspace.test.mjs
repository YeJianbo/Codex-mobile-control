import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveWorkflowWorkspace} from '../src/services/codexWorkspace.ts';
import {CrossHarnessTasks} from '../src/services/crossHarnessTasks.ts';

test('workflow workspaces are persistent, isolated, and stay under the projectless root', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-workspace-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const root = path.join(home, 'projectless');
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(home, 'config.toml'), `[desktop]\nprojectlessWorkspaceRoot = ${JSON.stringify(root.replace(/\\/g, '/'))}\n`);
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(home, {recursive: true, force: true});
  });

  const first = await resolveWorkflowWorkspace('wf-one');
  const again = await resolveWorkflowWorkspace('wf-one');
  const second = await resolveWorkflowWorkspace('wf-two');
  assert.equal(first, again, 'the same workflow always resolves to the same directory');
  assert.notEqual(first, second, 'two workflows never share a workspace');
  const workflowsRoot = path.join(root, 'workflows');
  assert.equal(path.relative(workflowsRoot, first).startsWith('..'), false);
  assert.equal(fs.statSync(first).isDirectory(), true);
  assert.equal(fs.statSync(path.join(first, 'outputs')).isDirectory(), true);
  assert.equal(fs.statSync(path.join(first, 'work')).isDirectory(), true);

  // The workflow id is a key, not a path: traversal cannot escape the root.
  const escaped = await resolveWorkflowWorkspace('../../outside');
  assert.equal(path.relative(workflowsRoot, escaped).startsWith('..'), false);

  await assert.rejects(resolveWorkflowWorkspace('   '), /工作流标识无效/);
  await assert.rejects(resolveWorkflowWorkspace('bad\u0000id'), /工作流标识无效/);

  // The workflow step grant is the console's own permission, rooted at the
  // isolated workspace. An auto step must not gain the whole drive or another
  // project just because its cwd is outside the project list.
  const tasks = new CrossHarnessTasks(path.join(home, 'cross-harness.sqlite'), {
    submit: async () => {}, receipt: async () => undefined, requestThread: () => undefined,
    events: async () => [], running: () => false, interrupt: async () => {}, relate: () => {},
    allowsUnattributedStart: () => true,
  });
  try {
    await tasks.intendWorkflowStep({runId: 'run-1', nodeId: 'n1', requestId: 'req-1', projectPath: first, model: 'zcode::ecnu-max', permission: 'auto'});
    assert.ok(await tasks.bindWorkflowStep({runId: 'run-1', nodeId: 'n1', requestId: 'req-1', threadId: 'zcode-1'}));
    const row = tasks.database().prepare('SELECT projectPath,writablePaths,taskPolicy FROM tasks WHERE childId=?').get('zcode-1');
    assert.equal(row.projectPath, first);
    assert.deepEqual(JSON.parse(row.writablePaths), [path.resolve(first)]);
    assert.equal(JSON.parse(row.taskPolicy).approval, 'auto');
    assert.equal(JSON.parse(row.taskPolicy).writablePaths.length, 1);
  } finally {
    tasks.close();
  }
});
