use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

const FAMILY_CTE: &str = "WITH RECURSIVE family(id) AS(
   SELECT thread_id FROM session_usage_relations WHERE parent_id=?
   UNION SELECT r.thread_id FROM session_usage_relations r JOIN family f ON r.parent_id=f.id)";

fn normalized(value: Option<f64>) -> Option<f64> {
    value.filter(|number| number.is_finite() && *number >= 0.0)
}

// Active descendants remain individual rows for the UI and codexRows cache.
// Retired descendants are folded here so thousands of deleted children only
// cross IPC as one summary plus their compact membership IDs.
pub fn family_state(db: &Connection, thread_id: &str) -> rusqlite::Result<Value> {
    let active_sql = format!(
        "{FAMILY_CTE}
         SELECT r.thread_id AS threadId,r.parent_id AS parentThreadId,r.name,r.agent,
                t.input,t.cached,t.output,t.reasoning,t.total,t.updated_at AS updatedAt,d.retired_at AS retiredAt
         FROM family f JOIN session_usage_relations r ON r.thread_id=f.id
         LEFT JOIN session_usage_tokens t ON t.thread_id=f.id
         LEFT JOIN retired_subagents d ON d.thread_id=f.id
         WHERE f.id<>? AND (d.retired_at IS NULL OR d.retired_at='')
         ORDER BY r.thread_id"
    );
    let rows: Vec<Value> = {
        let mut stmt = db.prepare(&active_sql)?;
        let rows = stmt.query_map(params![thread_id, thread_id], |row| {
            Ok(json!({
                "threadId": row.get::<_, String>(0)?,
                "parentThreadId": row.get::<_, Option<String>>(1)?,
                "name": row.get::<_, Option<String>>(2)?,
                "agent": row.get::<_, Option<String>>(3)?,
                "input": row.get::<_, Option<f64>>(4)?,
                "cached": row.get::<_, Option<f64>>(5)?,
                "output": row.get::<_, Option<f64>>(6)?,
                "reasoning": row.get::<_, Option<f64>>(7)?,
                "total": row.get::<_, Option<f64>>(8)?,
                "updatedAt": row.get::<_, Option<String>>(9)?,
                "retiredAt": row.get::<_, Option<String>>(10)?,
            }))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let retired_sql = format!(
        "{FAMILY_CTE}
         SELECT r.thread_id,t.input,t.cached,t.output,t.reasoning,t.total,t.updated_at
         FROM family f JOIN session_usage_relations r ON r.thread_id=f.id
         LEFT JOIN session_usage_tokens t ON t.thread_id=f.id
         JOIN retired_subagents d ON d.thread_id=f.id
         WHERE f.id<>? AND d.retired_at IS NOT NULL AND d.retired_at<>''
         ORDER BY r.thread_id"
    );
    let mut ids: Vec<String> = Vec::new();
    let mut sums = [0.0_f64; 5];
    let mut known = [0_i64; 5];
    let mut updated_at: Option<String> = None;
    {
        let mut stmt = db.prepare(&retired_sql)?;
        let mut rows = stmt.query(params![thread_id, thread_id])?;
        while let Some(row) = rows.next()? {
            ids.push(row.get::<_, String>(0)?);
            let input = normalized(row.get::<_, Option<f64>>(1)?);
            let cached = normalized(row.get::<_, Option<f64>>(2)?);
            let output = normalized(row.get::<_, Option<f64>>(3)?);
            let reasoning = normalized(row.get::<_, Option<f64>>(4)?);
            let mut total = normalized(row.get::<_, Option<f64>>(5)?);
            if total.is_none() {
                if let (Some(input_value), Some(output_value)) = (input, output) {
                    total = Some(input_value + output_value);
                }
            }
            let values = [input, cached, output, reasoning, total];
            for (index, value) in values.iter().enumerate() {
                if let Some(number) = value {
                    sums[index] += *number;
                    known[index] += 1;
                }
            }
            if let Some(value) = row.get::<_, Option<String>>(6)? {
                if !value.is_empty()
                    && updated_at
                        .as_deref()
                        .map_or(true, |current| value.as_str() > current)
                {
                    updated_at = Some(value);
                }
            }
        }
    }
    let count = ids.len() as i64;
    Ok(json!({
        "rows": rows,
        "retired": {
            "ids": ids,
            "count": count,
            "updatedAt": updated_at,
            "sums": {
                "input": sums[0],
                "cached": sums[1],
                "output": sums[2],
                "reasoning": sums[3],
                "total": sums[4],
            },
            "known": {
                "input": known[0],
                "cached": known[1],
                "output": known[2],
                "reasoning": known[3],
                "total": known[4],
            },
        }
    }))
}

pub fn saved_row(db: &Connection, thread_id: &str) -> rusqlite::Result<Option<Value>> {
    db.query_row(
        "SELECT thread_id,input,cached,output,reasoning,total,updated_at
         FROM session_usage_tokens WHERE thread_id=?",
        params![thread_id],
        |row| {
            Ok(json!({
                "threadId": row.get::<_, String>(0)?,
                "input": row.get::<_, Option<f64>>(1)?,
                "cached": row.get::<_, Option<f64>>(2)?,
                "output": row.get::<_, Option<f64>>(3)?,
                "reasoning": row.get::<_, Option<f64>>(4)?,
                "total": row.get::<_, Option<f64>>(5)?,
                "updatedAt": row.get::<_, String>(6)?,
            }))
        },
    )
    .optional()
}

pub fn change_revision(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT COALESCE(MAX(seq),0) FROM session_usage_changes",
        [],
        |row| row.get(0),
    )
}

fn member_rows(db: &Connection, ids: &[String]) -> rusqlite::Result<Value> {
    let ids_json = serde_json::to_string(ids).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut stmt = db.prepare(
        "SELECT k.value AS threadId,t.input,t.cached,t.output,t.reasoning,t.total,t.updated_at
         FROM json_each(?) k LEFT JOIN session_usage_tokens t ON t.thread_id=k.value
         ORDER BY k.key",
    )?;
    let mut rows = stmt.query(params![ids_json])?;
    let mut result = Vec::with_capacity(ids.len());
    while let Some(row) = rows.next()? {
        result.push(json!({
            "threadId": row.get::<_, String>(0)?,
            "input": row.get::<_, Option<f64>>(1)?,
            "cached": row.get::<_, Option<f64>>(2)?,
            "output": row.get::<_, Option<f64>>(3)?,
            "reasoning": row.get::<_, Option<f64>>(4)?,
            "total": row.get::<_, Option<f64>>(5)?,
            "updatedAt": row.get::<_, Option<String>>(6)?,
        }));
    }
    Ok(Value::Array(result))
}

// Read-only mirror of SessionTokenLedger's family select: every descendant
// row (including retired ones) for one root thread, in the same order the
// TypeScript aggregation consumes them. The caller only invokes this after
// its own writes have committed, so an independent connection never sees
// uncommitted same-connection state; any failure falls back to the sync read.
pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let thread_id = input["threadId"].as_str().ok_or("missing threadId")?;
    let state = match input.get("includeState") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        _ => return Err("invalid family state flag".into()),
    };
    let include_family = match input.get("includeFamily") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        _ => return Err("invalid family rows flag".into()),
    };
    let mut member_ids: Vec<String> = Vec::new();
    if let Some(value) = input.get("memberIds") {
        match value {
            Value::Null => {}
            Value::Array(items) => {
                let mut seen = HashSet::new();
                for item in items {
                    let id = item.as_str().ok_or("invalid member ids")?;
                    if !id.is_empty() && seen.insert(id.to_owned()) {
                        member_ids.push(id.to_owned());
                    }
                }
            }
            _ => return Err("invalid member ids".into()),
        }
    }
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "family unavailable")?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(|_| "family unavailable")?;
    if !state {
        if !member_ids.is_empty() {
            return Err("memberIds requires state".into());
        }
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|_| "family unavailable")?;
        let family = family_state(&tx, thread_id).map_err(|_| "family query failed")?;
        drop(tx);
        return Ok(family);
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(|_| "family unavailable")?;
    let revision = change_revision(&tx).map_err(|_| "family read failed")?;
    let family = if include_family {
        Some(family_state(&tx, thread_id).map_err(|_| "family query failed")?)
    } else {
        None
    };
    let saved = saved_row(&tx, thread_id).map_err(|_| "family query failed")?;
    let members = if member_ids.is_empty() {
        None
    } else {
        Some(member_rows(&tx, &member_ids).map_err(|_| "family query failed")?)
    };
    drop(tx);
    Ok(json!({
        "family": family,
        "saved": saved,
        "revision": revision,
        "members": members,
    }))
}
