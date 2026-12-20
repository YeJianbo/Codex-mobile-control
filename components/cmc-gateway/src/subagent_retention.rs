//! Shared with the Huddle writer. The gateway owns live-session checks;
//! persistent eligibility is checked again under an immediate transaction.
use rusqlite::{
    params, Connection, Error, OptionalExtension, Result, Transaction, TransactionBehavior,
};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::InvalidQuery)
}

const CANDIDATES: &str = r#"SELECT t.id,t.childId,t.parentId,r.id FROM tasks t
 JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
 WHERE t.childId IS NOT NULL AND t.workflowRunId IS NULL AND t.execution IS NOT 'native-schedule'
 AND r.createdAt<?1 AND r.completion IS NOT NULL
 AND json_extract(r.completion,'$.state') IN ('completed','failed','cancelled','interrupted')
 AND NOT EXISTS(SELECT 1 FROM retired_tasks WHERE taskId=t.id)
 AND NOT EXISTS(SELECT 1 FROM directory_claims WHERE taskId=t.id)
 AND NOT EXISTS(SELECT 1 FROM pending_stops WHERE taskId=t.id)
 AND NOT EXISTS(SELECT 1 FROM rounds x LEFT JOIN batches b ON b.id=x.batchId WHERE x.taskId=t.id AND
 (x.completion IS NULL OR x.wakePendingAt IS NOT NULL OR
 (x.parentConsumedAt IS NULL AND x.deliveredAt IS NULL AND b.receiptAckedAt IS NULL) OR
 COALESCE(x.deliveredAt,b.receiptAckedAt,x.parentConsumedAt)>=?1))
 AND NOT EXISTS(SELECT 1 FROM batch_members m JOIN rounds d ON d.id=m.roundId
 WHERE (m.afterTaskId=t.id OR m.batchId=r.batchId) AND d.completion IS NULL)
 AND NOT EXISTS(SELECT 1 FROM tasks c WHERE c.parentId=t.childId AND NOT EXISTS
 (SELECT 1 FROM retired_tasks WHERE taskId=c.id))
 AND NOT EXISTS(SELECT 1 FROM peer_messages p WHERE (p.targetTaskId=t.id OR p.senderTaskId=t.id)
 AND p.state IN ('queued','sending','delivering','inboxed') AND p.readAt IS NULL
 AND (p.expiresAt IS NULL OR p.expiresAt>strftime('%Y-%m-%dT%H:%M:%fZ','now')))"#;

// ZCode refreshes sidebar timestamps even if the last turn is old.
const ELIGIBLE: &str = r#"SELECT 1 FROM {schema}.session_usage_relations r
 JOIN {schema}.session_usage_tokens u USING(thread_id) LEFT JOIN {schema}.threads t ON t.id=r.thread_id
 WHERE r.thread_id=?1 AND r.parent_id=?2 AND u.total IS NOT NULL
 AND (t.id IS NULL OR (t.status IN ('idle','completed','interrupted','error') AND
 (t.updated_at<?3 OR (t.id LIKE 'zcode-%' AND t.created_at<?3 AND EXISTS(
 SELECT 1 FROM {schema}.thread_completions c WHERE c.thread_id=t.id AND c.completed_at_ms>0 AND c.completed_at_ms<?4)
 AND (SELECT json_extract(h.payload,'$.createdAt') FROM {schema}.agent_history h
 WHERE h.thread_id=t.id ORDER BY h.seq DESC LIMIT 1)<?3))))
 AND NOT EXISTS(SELECT 1 FROM {schema}.retired_subagents WHERE thread_id=r.thread_id)
 AND NOT EXISTS(SELECT 1 FROM {schema}.thread_pins WHERE thread_id=r.thread_id)
 AND NOT EXISTS(SELECT 1 FROM {schema}.approvals WHERE thread_id=r.thread_id AND status='pending')
 AND NOT EXISTS(SELECT 1 FROM {schema}.session_usage_relations c WHERE c.parent_id=r.thread_id
 AND NOT EXISTS(SELECT 1 FROM {schema}.retired_subagents d WHERE d.thread_id=c.thread_id))"#;

fn eligible(db: &Connection, v: &Value, schema: &str) -> Result<bool> {
    db.prepare(&ELIGIBLE.replace("{schema}", schema))?
        .exists(params![
            field(v, "childId")?,
            field(v, "parentId")?,
            field(v, "cutoff")?,
            v["cutoffMs"].as_i64().ok_or(Error::InvalidQuery)?
        ])
}
fn retire(db: &Connection, v: &Value, schema: &str) -> Result<bool> {
    Ok(db.execute(&format!("INSERT OR IGNORE INTO {schema}.retired_subagents(thread_id,retired_at)
     SELECT thread_id,strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM {schema}.session_usage_relations JOIN {schema}.session_usage_tokens USING(thread_id)
     WHERE thread_id=? AND parent_id=? AND total IS NOT NULL"),params![field(v,"childId")?,field(v,"parentId")?])?==1)
}
fn delegated(db: &Connection, v: &Value) -> Result<bool> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let task = field(v, "taskId")?;
    let same = tx
        .prepare(&format!(
            "{CANDIDATES} AND t.id=?2 AND r.id=?3 AND t.childId=?4 AND t.parentId=?5"
        ))?
        .exists(params![
            field(v, "cutoff")?,
            task,
            field(v, "roundId")?,
            field(v, "childId")?,
            field(v, "parentId")?
        ])?;
    let days = tx.query_row(
        "SELECT COALESCE((SELECT days FROM ledger.child_retention WHERE id=1),7)",
        [],
        |r| r.get::<_, i64>(0),
    )?;
    if !same
        || Some(days) != v["days"].as_i64()
        || !eligible(&tx, v, "ledger")?
        || !retire(&tx, v, "ledger")?
    {
        return Ok(false);
    }
    tx.execute("INSERT INTO retired_tasks(taskId,retiredAt) VALUES(?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",[task])?;
    tx.execute("UPDATE tasks SET hidden=1 WHERE id=?", [task])?;
    tx.commit()?;
    Ok(true)
}

const PRUNABLE: &str = "EXISTS(SELECT 1 FROM retired_subagents WHERE thread_id=?1 AND pruned=0)
    AND NOT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND status NOT IN ('idle','completed','interrupted','error'))
    AND NOT EXISTS(SELECT 1 FROM approvals WHERE thread_id=?1 AND status='pending')
    AND NOT EXISTS(SELECT 1 FROM thread_pins WHERE thread_id=?1)";

fn prune(db: &Connection, id: &str) -> Result<Value> {
    let child=db.query_row(&format!("SELECT u.total,json_extract(a.payload,'$.session'),json_type(a.payload,'$.subagentPolicy')
        FROM retired_subagents d JOIN session_usage_tokens u USING(thread_id) LEFT JOIN agent_sessions a ON a.id=d.thread_id
        WHERE d.thread_id=?1 AND u.total IS NOT NULL AND {PRUNABLE}"),[id],|r|
        Ok((r.get::<_,f64>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?))).optional()?;
    let Some((total, session, policy)) = child else {
        return Ok(json!({"done":false}));
    };
    let version = || db.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0));
    let mut previous = version()?;
    let mut last = Instant::now();
    let end = last + Duration::from_millis(1500);
    let (mut chunks, mut limit) = (0, 4);
    for table in ["agent_history", "codex_live_events", "events"] {
        let mut delete=db.prepare(&format!("DELETE FROM {table} WHERE seq IN (SELECT seq FROM {table} WHERE thread_id=?1 AND {PRUNABLE} LIMIT 256)"))?;
        while delete.execute([id])? > 0 {
            if Instant::now() >= end {
                return Ok(json!({"done":false}));
            }
            chunks += 1;
            if chunks >= limit || last.elapsed() >= Duration::from_millis(4) {
                std::thread::sleep(Duration::from_millis(if limit == 1 { 20 } else { 5 }));
                last = Instant::now();
                chunks = 0;
                if last >= end {
                    return Ok(json!({"done":false}));
                }
                let current = version()?;
                limit = if current == previous {
                    (limit + 1).min(4)
                } else {
                    1
                };
                previous = current;
            }
        }
    }
    if !db
        .prepare(&format!("SELECT 1 WHERE {PRUNABLE}"))?
        .exists([id])?
    {
        return Ok(json!({"done":false}));
    }
    if let Some(s) = session.filter(|s| {
        policy.as_deref() == Some("object") && id.strip_prefix("pi-") == Some(s.as_str())
    }) {
        if !db.prepare("SELECT 1 FROM agent_sessions WHERE id<>? AND json_extract(payload,'$.session')=? LIMIT 1")?.exists(params![id,s])?{
            let days=db.query_row("SELECT COALESCE((SELECT days FROM child_retention WHERE id=1),7)",[],|r|r.get::<_,i64>(0))?;
            return Ok(json!({"done":true,"session":s,"days":days,"total":total}))
        }
    }
    Ok(json!({"done":true}))
}
fn finish(db: &Connection, id: &str) -> Result<bool> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !tx
        .prepare(&format!("SELECT 1 WHERE {PRUNABLE}"))?
        .exists([id])?
    {
        return Ok(false);
    }
    for table in ["agent_history", "codex_live_events", "events"] {
        if tx
            .prepare(&format!("SELECT 1 FROM {table} WHERE thread_id=? LIMIT 1"))?
            .exists([id])?
        {
            return Ok(false);
        }
    }
    tx.execute("UPDATE agent_sessions SET payload=json_object('session',json_extract(payload,'$.session')) WHERE id=?",[id])?;
    for table in ["archived_threads", "unread_threads", "threads"] {
        tx.execute(&format!("DELETE FROM {table} WHERE id=?"), [id])?;
    }
    for table in [
        "approvals",
        "thread_sources",
        "thread_subagents",
        "thread_read_receipts",
        "thread_completions",
        "codex_live_windows",
    ] {
        tx.execute(&format!("DELETE FROM {table} WHERE thread_id=?"), [id])?;
    }
    tx.execute(
        "UPDATE retired_subagents SET pruned=1 WHERE thread_id=?",
        [id],
    )?;
    tx.commit()?;
    Ok(true)
}
pub(super) fn run(db: &Connection, v: &Value) -> Result<Value> {
    match field(v, "action")? {
        "inventory" => {
            let mut stmt = db.prepare(&format!("{CANDIDATES} ORDER BY r.createdAt"))?;
            let rows=stmt.query_map([field(v,"cutoff")?],|r|Ok(json!({"id":r.get::<_,String>(0)?,"childId":r.get::<_,String>(1)?,"parentId":r.get::<_,String>(2)?,"roundId":r.get::<_,String>(3)?})))?.collect::<Result<Vec<_>>>()?;
            Ok(json!({"rows":rows}))
        }
        "delegate" => {
            let state = field(v, "stateFile")?;
            if !std::path::Path::new(state).is_file() {
                return Err(Error::InvalidPath(state.into()));
            }
            db.execute("ATTACH DATABASE ? AS ledger", [state])?;
            let result = delegated(db, v);
            db.execute_batch("DETACH DATABASE ledger")?;
            Ok(json!({"ok":result?}))
        }
        "native" => Ok(json!({"ok":retire(db,v,"main")?})),
        "eligible" => Ok(json!({"ok":eligible(db,v,"main")?})),
        "prune" => prune(db, field(v, "childId")?),
        "finish" => Ok(json!({"ok":finish(db,field(v,"childId")?)?})),
        _ => Err(Error::InvalidQuery),
    }
}
