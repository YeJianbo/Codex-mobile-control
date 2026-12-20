//! The sidebar writer owns the transaction and isolates each caller with a savepoint.
use rusqlite::{params, Error, Result, Transaction};
use serde_json::{json, Value};

const MAX_TIMESTAMP: i64 = (1_i64 << 53) - 1;

pub(super) const SQL_COMPLETION: &str =
    "INSERT INTO thread_completions(thread_id,completed_at_ms) VALUES (?1,?2)
     ON CONFLICT(thread_id) DO UPDATE SET completed_at_ms=excluded.completed_at_ms,
     desktop_unread_seen=0 WHERE excluded.completed_at_ms>completed_at_ms";

fn timestamp(value: &Value) -> Result<i64> {
    value
        .as_i64()
        .filter(|ms| (1..=MAX_TIMESTAMP).contains(ms))
        .ok_or(Error::InvalidQuery)
}

fn thread_id(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::InvalidQuery)
}

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> Result<Value> {
    let action = input["action"].as_str().ok_or(Error::InvalidQuery)?;
    if action == "desktopSeen" {
        // An observation of a previous turn must not clear a newer completion.
        let mut mark = tx.prepare(
            "UPDATE thread_completions SET desktop_unread_seen=1
             WHERE thread_id=?1 AND completed_at_ms=?2 AND desktop_unread_seen=0",
        )?;
        for row in input["entries"].as_array().ok_or(Error::InvalidQuery)? {
            mark.execute(params![thread_id(&row[0])?, timestamp(&row[1])?])?;
        }
        return Ok(json!({"status":"ok"}));
    }

    let id = thread_id(&input["id"])?;
    let at = timestamp(&input["completedAt"])?;
    if action == "nativeComplete" {
        let changed = tx.prepare(SQL_COMPLETION)?.execute(params![id, at])?;
        return Ok(json!({"status":"ok","advanced":changed==1}));
    }
    // Acquire all three watermarks after the writer lock. A writer that won
    // the race while this request was queued is already reflected here.
    let (local, manual, receipt): (i64,i64,i64) = tx.prepare(
        "SELECT coalesce((SELECT completed_at_ms FROM thread_completions WHERE thread_id=?1),0),
                coalesce((SELECT completed_at_ms FROM unread_threads WHERE id=?1),0),
                coalesce((SELECT completed_at_ms FROM thread_read_receipts WHERE thread_id=?1),0)"
    )?.query_row([id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?;
    match action {
        "read" => {
            let native = input["nativeAt"]
                .as_i64()
                .filter(|v| (0..=MAX_TIMESTAMP).contains(v))
                .ok_or(Error::InvalidQuery)?;
            let clear = manual > 0 && manual <= at;
            if (at <= receipt && !clear) || at > local.max(manual).max(receipt).max(native) {
                return Ok(json!({"status":"ok","applied":false,"readThrough":receipt}));
            }
            if clear {
                tx.prepare("DELETE FROM unread_threads WHERE id=?1 AND completed_at_ms<=?2")?
                    .execute(params![id, at])?;
            }
            if at > receipt {
                tx.prepare(
                    "INSERT INTO thread_read_receipts(thread_id,completed_at_ms) VALUES (?1,?2)
                     ON CONFLICT(thread_id) DO UPDATE SET completed_at_ms=excluded.completed_at_ms
                     WHERE excluded.completed_at_ms>completed_at_ms",
                )?
                .execute(params![id, at])?;
            }
            Ok(json!({"status":"ok","applied":true,"readThrough":at.max(receipt)}))
        }
        "unread" => {
            let next = manual
                .max(receipt)
                .checked_add(1)
                .ok_or(Error::InvalidQuery)?;
            let completed = at.max(local).max(next);
            if completed > MAX_TIMESTAMP {
                return Err(Error::InvalidQuery);
            }
            tx.prepare(
                "INSERT INTO unread_threads(id,completed_at_ms) VALUES (?1,?2)
                 ON CONFLICT(id) DO UPDATE SET completed_at_ms=excluded.completed_at_ms",
            )?
            .execute(params![id, completed])?;
            Ok(json!({"status":"ok","completedAt":completed}))
        }
        _ => Err(Error::InvalidQuery),
    }
}
