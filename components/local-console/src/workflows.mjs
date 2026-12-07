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

/**
 * List recent workflow runs, newest first. `cwd` narrows to one project so the
 * phone does not show runs from unrelated directories.
 */
export async function listWorkflowRuns({ cwd, limit = 30 } = {}) {
  const db = await openDatabase();
  try {
    const capped = Math.max(1, Math.min(100, Number(limit) || 30));
    const rows = cwd
      ? db.prepare(
          `select id,name,status,spent_tokens,time_created,time_updated,resumed_from,
                  caps_max_concurrency,parent_session_id,failure_json,result_json
             from dwf_run where cwd=? order by time_created desc limit ?`,
        ).all(cwd, capped)
      : db.prepare(
          `select id,name,status,spent_tokens,time_created,time_updated,resumed_from,
                  caps_max_concurrency,parent_session_id,failure_json,result_json
             from dwf_run order by time_created desc limit ?`,
        ).all(capped);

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
        name: row.name || '未命名工作流',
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

/** One run in full: its subagents, its steps, and its newest events. */
export async function readWorkflowRun(id) {
  const db = await openDatabase();
  try {
    const run = db.prepare('select * from dwf_run where id=?').get(id);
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

    const nodes = db.prepare(
      `select id,site_id,ordinal,kind,status,stats_json,error_json,time_created,time_updated
         from dwf_node where run_id=? order by ordinal`,
    ).all(id).map((row) => {
      const stats = safeJson(row.stats_json, {});
      const error = safeJson(row.error_json, null);
      return {
        id: Number(row.id),
        siteId: row.site_id,
        ordinal: Number(row.ordinal),
        type: row.type,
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
        kind: row.kind,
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
      name: run.name || '未命名工作流',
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
      events,
    };
  } finally {
    db.close();
  }
}
