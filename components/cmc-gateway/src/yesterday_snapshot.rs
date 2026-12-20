//! Yesterday-token snapshot cache for an existing state directory.
//! Mirrors the former TypeScript DatabaseSync cache: the table is created on
//! first use, reads never take the writer lock, a recheck claim is one atomic
//! conditional UPDATE (exactly one cross-process winner), and each store
//! keeps only the newest 24 snapshots for its day. Any error replies failed
//! and the caller falls back to a live read / skips the cache write.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

pub fn write(input: Value) -> rusqlite::Result<Value> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(invalid)?;
    let op = input
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let key = input
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .ok_or_else(invalid)?;
    let day = input
        .get("day")
        .and_then(Value::as_i64)
        .ok_or_else(invalid)?;
    if let Some(parent) = Path::new(file).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|_| invalid())?;
        }
    }
    let mut db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    db.busy_timeout(Duration::from_millis(250))?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS snapshot (
           key TEXT PRIMARY KEY, day INTEGER NOT NULL, checkedAt INTEGER NOT NULL,
           nextCheckAt INTEGER NOT NULL, body TEXT NOT NULL
         );",
    )?;
    match op {
        "get" => {
            let saved = db
                .query_row(
                    "SELECT body,nextCheckAt FROM snapshot WHERE key=? AND day=?",
                    params![key, day],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )
                .optional()?;
            Ok(match saved {
                Some((body, next_check_at)) => json!({
                    "status": "ok",
                    "body": body,
                    "nextCheckAt": next_check_at,
                }),
                None => json!({"status": "ok", "body": null, "nextCheckAt": null}),
            })
        }
        "claim" => {
            let next_check_at = input
                .get("nextCheckAt")
                .and_then(Value::as_i64)
                .ok_or_else(invalid)?;
            let now = input
                .get("now")
                .and_then(Value::as_i64)
                .ok_or_else(invalid)?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let claimed = tx.execute(
                "UPDATE snapshot SET nextCheckAt=? WHERE key=? AND day=? AND nextCheckAt<=?",
                params![next_check_at, key, day, now],
            )? > 0;
            tx.commit()?;
            Ok(json!({"status": "ok", "claimed": claimed}))
        }
        "put" => {
            let checked_at = input
                .get("checkedAt")
                .and_then(Value::as_i64)
                .ok_or_else(invalid)?;
            let next_check_at = input
                .get("nextCheckAt")
                .and_then(Value::as_i64)
                .ok_or_else(invalid)?;
            let body = input
                .get("body")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT OR REPLACE INTO snapshot VALUES (?,?,?,?,?)",
                params![key, day, checked_at, next_check_at, body],
            )?;
            tx.execute(
                "DELETE FROM snapshot WHERE day<>? OR key IN \
                 (SELECT key FROM snapshot WHERE day=? ORDER BY checkedAt DESC,key LIMIT -1 OFFSET 24)",
                params![day, day],
            )?;
            tx.commit()?;
            Ok(json!({"status": "ok"}))
        }
        _ => Err(invalid()),
    }
}
