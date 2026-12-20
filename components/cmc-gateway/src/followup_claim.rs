//! Send eligibility for cross-process followup claims.

use rusqlite::{params, Connection, OptionalExtension, Result};
use serde_json::Value;
use std::collections::HashSet;

/// Checks whether `rows` may be moved to `sending` inside the caller's
/// IMMEDIATE transaction. `Ok(false)` means the claim is invalid or lost a
/// race; only actual SQLite failures return `Err`.
pub fn check(db: &Connection, rows: &[Value], steer: bool, now_ms: i64) -> Result<bool> {
    if rows.is_empty() || (steer && rows.len() != 1) {
        return Ok(false);
    }
    let mut seen = HashSet::with_capacity(rows.len());
    let mut ids = Vec::with_capacity(rows.len());
    let mut thread_id: Option<&str> = None;
    for row in rows {
        let Some(id) = nonempty(row, "id") else {
            return Ok(false);
        };
        let Some(row_thread) = nonempty(row, "threadId") else {
            return Ok(false);
        };
        if nonempty(row, "status") != Some("sending") {
            return Ok(false);
        }
        if !seen.insert(id) {
            return Ok(false);
        }
        if let Some(current) = thread_id {
            if current != row_thread {
                return Ok(false);
            }
        }
        thread_id = Some(row_thread);
        ids.push(id);
    }
    let Some(thread_id) = thread_id else {
        return Ok(false);
    };
    // The partial sending index probes only the thread being claimed.
    let in_flight = db
        .query_row(
            "SELECT 1 FROM followups WHERE json_extract(payload,'$.status')='sending' AND json_extract(payload,'$.threadId')=?1 LIMIT 1",
            [thread_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if in_flight {
        return Ok(false);
    }
    let steer_flag = if steer { 1 } else { 0 };
    let mut stmt = db.prepare(
        "SELECT 1 FROM followups WHERE id=?1 \
         AND json_extract(payload,'$.threadId')=?2 \
         AND (json_extract(payload,'$.status')='queued' OR (?3 AND json_extract(payload,'$.status')='failed')) \
         AND (?3 OR coalesce(json_extract(payload,'$.retryAtMs'),0)<=?4) \
         AND (?3 OR json_extract(payload,'$.dueAt') IS NULL \
              OR typeof(json_extract(payload,'$.dueAt')) != 'text' \
              OR julianday(json_extract(payload,'$.dueAt')) IS NULL \
              OR round((julianday(json_extract(payload,'$.dueAt')) - 2440587.5) * 86400000.0) <= ?4) \
         LIMIT 1",
    )?;
    for id in ids {
        let eligible = stmt
            .query_row(params![id, thread_id, steer_flag, now_ms], |_| Ok(()))
            .optional()?
            .is_some();
        if !eligible {
            return Ok(false);
        }
    }
    Ok(true)
}

fn nonempty<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}
