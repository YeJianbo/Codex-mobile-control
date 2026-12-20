import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowStudio } from '../src/workflow-studio.mjs';

// Block A aggregate for the gateway Huddle snapshot: one bounded ledger read
// over live runs only, without node output/instructions or per-run approval
// fetches (runDetail territory). Terminal runs never surface.

test('huddleRuns projects live runs and nodes without heavy fields', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-runs-'));
  const studio = new WorkflowStudio({ directory, transport: async () => ({}) });
  t.after(() => { studio.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  const stamp = '2026-12-11T10:00:00.000Z';
  const definition = JSON.stringify({
    version: 1, title: 'Alpha', goal: 'goal',
    steps: [
      { id: 'n1', title: 'First', instruction: 'do first', model: 'pi::m1' },
      { id: 'n2', title: 'Second', instruction: 'do second', model: 'claude::m2' },
    ],
  });
  const insertRun = studio.db.prepare(
    `INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  );
  insertRun.run('run-live', 'wf-1', 'running', definition, 'goal', 'F:/proj/a', 'auto', stamp, stamp);
  insertRun.run('run-waiting', 'wf-2', 'running', definition, 'goal', 'F:/proj/b', 'auto', stamp, stamp);
  insertRun.run('run-done', 'wf-3', 'completed', definition, 'goal', 'F:/proj/c', 'auto', stamp, stamp);
  const insertNode = studio.db.prepare(
    `INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,model,status,thread_id,output,started_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );
  insertNode.run('run-live', 'n1', 1, 'First', 'do first', 'pi::m1', 'running', 'sess-1', 'SECRET-OUTPUT', stamp);
  insertNode.run('run-live', 'n2', 2, 'Second', 'do second', 'claude::m2', 'pending', '', '', null);
  insertNode.run('run-waiting', 'n1', 1, 'First', 'do first', 'pi::m1', 'waiting_approval', 'sess-2', '', stamp);

  const { runs } = studio.huddleRuns();
  assert.deepEqual(runs.map((run) => run.runId).sort(), ['run-live', 'run-waiting'], 'terminal runs are excluded');
  const live = runs.find((run) => run.runId === 'run-live');
  assert.equal(live.title, 'Alpha');
  assert.equal(live.status, 'running');
  assert.equal(live.projectPath, 'F:/proj/a');
  assert.deepEqual(live.nodes.map((node) => node.nodeId), ['n1', 'n2']);
  assert.equal(live.nodes[0].threadId, 'sess-1');
  assert.equal('output' in live.nodes[0], false, 'node output stays out of the aggregate');
  assert.equal('instruction' in live.nodes[0], false, 'node instructions stay out of the aggregate');
  assert.equal(live.nodes[1].status, 'pending');
  const waiting = runs.find((run) => run.runId === 'run-waiting');
  assert.equal(waiting.status, 'waiting_approval', 'a waiting node promotes the run status in the projection');
});
