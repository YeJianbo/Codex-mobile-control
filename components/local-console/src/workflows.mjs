// Read dynamic-workflow runs out of the ZCode local database.
//
// ZCode records every workflow it launches in `~/.zcode/cli/db/db.sqlite`
// (tables dwf_run / dwf_node / dwf_actor / dwf_event). The console owns no
// copy of that data, so this module reads the database directly and exposes
// only what a phone actually displays: what ran, how far it got, what each
// subagent cost, and the final report.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const zcodeDbPath = () =>
  process.env.ZCODE_CLI_DB || path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');

let DatabaseSync = null;
async function openDatabase() {
  if (!DatabaseSync) {
    try {
      ({ DatabaseSync } = await import('node:sqlite'));
    } catch {
      throw Error('当前 Node 版本不支持读取工作流数据库（需要 node:sqlite）');
    }
  }
  const file = zcodeDbPath();
  if (!fs.existsSync(file)) throw Error('未找到工作流数据库');
  return new DatabaseSync(file, { readOnly: true });
}

/** Short, safe label for a run's lifecycle state. */
function statusOf(value) {
  const raw = String(value || '').toLowerCase();
  if (['completed', 'errored', 'stopped', 'running', 'pending'].includes(raw)) return raw;
  return raw || 'unknown';
}

function safeJson(text, fallback) {
  if (typeof text !== 'string' || !text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function workflowName(row) {
  return row.name?.trim() || row.session_title?.trim() || `工作流 ${row.id.slice(-8)}`;
}

/**
 * List recent workflow runs, newest first. `cwd` narrows to one project so the
 * phone does not show runs from unrelated directories.
 */
export async function listWorkflowRuns({ cwd, limit = 30 } = {}) {
  const db = await openDatabase();
  try {
    const capped = Math.max(1, Math.min(100, Number(limit) || 30));
    const query = db.prepare(
      `select r.id,r.name,r.status,r.spent_tokens,r.time_created,r.time_updated,r.resumed_from,
              r.caps_max_concurrency,r.parent_session_id,r.failure_json,r.result_json,s.title as session_title
         from dwf_run r left join session s on s.id=r.parent_session_id
         ${cwd ? 'where r.cwd=?' : ''} order by r.time_created desc limit ?`,
    );
    const rows = cwd ? query.all(cwd, capped) : query.all(capped);

    const counts = new Map();
    if (rows.length) {
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => '?').join(',');
      for (const row of db.prepare(
        `select run_id,status,count(*) as n from dwf_node
          where run_id in (${placeholders}) group by run_id,status`,
      ).all(...ids)) {
        if (!counts.has(row.run_id)) counts.set(row.run_id, { done: 0, running: 0, failed: 0, total: 0 });
        const bucket = counts.get(row.run_id);
        bucket.total += row.n;
        if (row.status === 'completed' || row.status === 'settled' || row.status === 'done') bucket.done += row.n;
        else if (row.status === 'running') bucket.running += row.n;
        else if (row.status === 'failed' || row.status === 'errored') bucket.failed += row.n;
      }
    }

    return rows.map((row) => {
      const failure = safeJson(row.failure_json, null);
      const result = safeJson(row.result_json, null);
      return {
        id: row.id,
        name: workflowName(row),
        status: statusOf(row.status),
        spentTokens: Number(row.spent_tokens || 0),
        createdAt: row.time_created ? Number(row.time_created) : null,
        updatedAt: row.time_updated ? Number(row.time_updated) : null,
        resumedFrom: row.resumed_from || null,
        maxConcurrency: row.caps_max_concurrency ?? null,
        sessionId: row.parent_session_id || null,
        steps: counts.get(row.id) || { done: 0, running: 0, failed: 0, total: 0 },
        conclusion: typeof result?.conclusion === 'string' ? result.conclusion.slice(0, 400) : null,
        error: typeof failure?.message === 'string' ? failure.message.slice(0, 400) : null,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * Only the runs the engine still advances, with the one node each is on now.
 *
 * The activity page shows every live run at once, so this stays one query for
 * the runs and one for their nodes instead of a readWorkflowRun per row. Token
 * totals are summed per actor: a retried actor reuses one context, and adding
 * its attempts would report the same work several times.
 */
export async function listActiveWorkflows({limit = 20} = {}) {
  const db = await openDatabase();
  try {
    const capped = Math.max(1, Math.min(50, Number(limit) || 20));
    const runs = db.prepare(
      `select r.id,r.name,r.status,r.cwd,r.spent_tokens,r.time_created,r.time_updated,r.parent_session_id,s.title as session_title
         from dwf_run r left join session s on s.id=r.parent_session_id
        where r.status in ('running','pending') order by r.time_updated desc limit ?`,
    ).all(capped);
    if (!runs.length) return [];

    const placeholders = runs.map(() => '?').join(',');
    const ids = runs.map((row) => row.id);
    const actors = new Map();
    for (const row of db.prepare(
      `select run_id,site_id,ordinal,name,resolved_model from dwf_actor
        where run_id in (${placeholders}) order by ordinal`,
    ).all(...ids)) {
      actors.set(JSON.stringify([row.run_id, row.site_id, row.ordinal]), {
        name: row.name || '子代理', model: row.resolved_model || '',
      });
    }

    const byRun = new Map(ids.map((id) => [id, []]));
    for (const row of db.prepare(
      `select run_id,site_id,ordinal,kind,actor_site_id,actor_ordinal,status,stats_json,time_created,time_updated
         from dwf_node where run_id in (${placeholders}) order by run_id,time_created,id`,
    ).all(...ids)) {
      byRun.get(row.run_id)?.push(row);
    }

    return runs.map((run) => {
      const nodes = byRun.get(run.id) || [];
      const live = nodes.filter((node) => node.status === 'running');
      const current = live.at(-1) || null;
      const actor = current
        ? actors.get(JSON.stringify([run.id, current.actor_site_id, current.actor_ordinal])) || null
        : null;
      const perActor = new Map();
      for (const node of nodes) {
        const tokens = Number(safeJson(node.stats_json, {})?.tokens || 0);
        if (!tokens) continue;
        const key = JSON.stringify([node.actor_site_id ?? node.site_id, node.actor_ordinal ?? node.ordinal]);
        perActor.set(key, Math.max(perActor.get(key) || 0, tokens));
      }
      const tokens = perActor.size ? [...perActor.values()].reduce((sum, value) => sum + value, 0) : 0;
      const done = nodes.filter((node) => ['completed', 'settled', 'done'].includes(node.status)).length;
      const failed = nodes.filter((node) => ['failed', 'errored'].includes(node.status)).length;
      return {
        id: run.id,
        name: workflowName(run),
        status: statusOf(run.status),
        cwd: run.cwd || '',
        startedAt: Number(run.time_created || 0),
        updatedAt: Number(run.time_updated || 0),
        // 0 means the engine reported no tokens yet; callers show it as absent.
        tokens: tokens || Number(run.spent_tokens || 0) || null,
        current: current ? {
          siteId: current.site_id,
          ordinal: Number(current.ordinal),
          kind: current.kind,
          status: current.status,
          actor: actor?.name || '',
          model: actor?.model || '',
        } : null,
        steps: {done, total: nodes.length, running: live.length, failed},
        sessionId: run.parent_session_id || '',
      };
    });
  } finally {
    db.close();
  }
}

/** One run in full: its subagents, its steps, and its newest events. */
export async function readWorkflowRun(id) {
  const db = await openDatabase();
  try {
    const run = db.prepare(`select r.*,s.title as session_title from dwf_run r
      left join session s on s.id=r.parent_session_id where r.id=?`).get(id);
    if (!run) return null;

    const actors = db.prepare(
      `select site_id,ordinal,name,resolved_model,session_id,time_created
         from dwf_actor where run_id=? order by ordinal`,
    ).all(id).map((row) => ({
      siteId: row.site_id,
      ordinal: row.ordinal,
      name: row.name || '子代理',
      model: row.resolved_model || null,
      sessionId: row.session_id || null,
      createdAt: row.time_created ? Number(row.time_created) : null,
    }));

    const instanceKey = (siteId, ordinal) => JSON.stringify([siteId, ordinal]);
    const actorNames = new Map(actors.map(actor => [instanceKey(actor.siteId, actor.ordinal), actor.name]));
    const phases = new Set();
    const nodePhases = new Map();
    for (const row of db.prepare(`select type,payload_json from dwf_event where run_id=?
      and type in ('run-launched','phase-entered','node-queued') order by sequence`).all(id)) {
      const payload = safeJson(row.payload_json, null);
      if (!payload) continue;
      if (row.type === 'run-launched' && Array.isArray(payload.phaseNames)) {
        for (const name of payload.phaseNames) if (typeof name === 'string' && name.trim()) phases.add(name);
      } else if (row.type === 'phase-entered' && typeof payload.name === 'string' && payload.name.trim()) {
        phases.add(payload.name);
      } else if (typeof payload.phaseName === 'string' && payload.phaseName.trim() && payload.instance?.siteId) {
        nodePhases.set(instanceKey(payload.instance.siteId, payload.instance.ordinal), payload.phaseName);
        phases.add(payload.phaseName);
      }
    }
    const nodes = db.prepare(
      `select id,site_id,ordinal,kind,actor_site_id,actor_ordinal,status,stats_json,error_json,time_created,time_updated
         from dwf_node where run_id=? order by time_created,id`,
    ).all(id).map((row) => {
      const stats = safeJson(row.stats_json, {});
      const error = safeJson(row.error_json, null);
      return {
        id: Number(row.id),
        siteId: row.site_id,
        ordinal: Number(row.ordinal),
        kind: row.kind,
        phase: nodePhases.get(instanceKey(row.site_id, row.ordinal)) || null,
        actor: actorNames.get(instanceKey(row.actor_site_id, row.actor_ordinal)) || null,
        status: row.status,
        tokens: Number(stats?.spentTokens || stats?.tokens || 0),
        error: typeof error?.message === 'string' ? error.message.slice(0, 200) : null,
        startedAt: row.time_created ? Number(row.time_created) : null,
        endedAt: row.time_updated ? Number(row.time_updated) : null,
      };
    });

    // Events carry the human-readable narration; only the tail is useful on a phone.
    let events = [];
    try {
      events = db.prepare(
        `select id,sequence,type,payload_json,time_created from dwf_event
           where run_id=? order by sequence desc limit 60`,
      ).all(id).reverse().map((row) => ({
        id: Number(row.id),
        kind: row.type,
        payload: safeJson(row.payload_json, null),
        at: row.time_created ? Number(row.time_created) : null,
      }));
    } catch {
      events = [];
    }

    const failure = safeJson(run.failure_json, null);
    const result = safeJson(run.result_json, null);
    const total = nodes.length;
    const done = nodes.filter((n) => n.status === 'completed' || n.status === 'settled' || n.status === 'done').length;

    return {
      id: run.id,
      name: workflowName(run),
      status: statusOf(run.status),
      spentTokens: Number(run.spent_tokens || 0),
      createdAt: run.time_created ? Number(run.time_created) : null,
      updatedAt: run.time_updated ? Number(run.time_updated) : null,
      resumedFrom: run.resumed_from || null,
      maxConcurrency: run.caps_max_concurrency ?? null,
      sessionId: run.parent_session_id || null,
      progress: { done, total },
      conclusion: typeof result?.conclusion === 'string' ? result.conclusion : null,
      findings: Array.isArray(result?.findings) ? result.findings : [],
      verified: Array.isArray(result?.verified) ? result.verified : [],
      notCovered: Array.isArray(result?.notCovered) ? result.notCovered : [],
      error: typeof failure?.message === 'string' ? failure.message : null,
      actors,
      nodes,
      phases: [...phases],
      events,
    };
  } finally {
    db.close();
  }
}
