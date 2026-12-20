//! Persist UsageTrends quota samples. Initialization, legacy table migration,
//! five-minute bucketing, 90-day rotation and writes share one IMMEDIATE
//! transaction so a read after the reply observes the committed samples.

use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

const BUCKET_MS: i64 = 300_000;
const RETENTION_MS: i64 = 90 * 86_400_000;

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

pub fn write(input: Value) -> rusqlite::Result<Value> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(invalid)?;
    let account_key = match input.get("accountKey") {
        None | Some(Value::Null) => "",
        Some(Value::String(value)) => value.as_str(),
        Some(_) => return Err(invalid()),
    };
    let windows: &[Value] = match input.get("windows") {
        None => &[],
        Some(Value::Array(rows)) => rows,
        Some(_) => return Err(invalid()),
    };
    let now = match input.get("now") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .or_else(|| {
                    value
                        .as_f64()
                        .filter(|number| number.is_finite())
                        .map(|number| number.floor() as i64)
                })
                .ok_or_else(invalid)?,
        ),
    };
    if let Some(parent) = Path::new(file).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|_| invalid())?;
        }
    }
    let mut db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    db.busy_timeout(Duration::from_millis(1500))?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let columns: Vec<String> = {
        let mut stmt = tx.prepare("PRAGMA table_info(quota_samples)")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if !columns.is_empty() && !columns.iter().any(|column| column == "account_key") {
        tx.execute_batch(
            "ALTER TABLE quota_samples RENAME TO quota_samples_legacy;
             CREATE TABLE quota_samples (
               account_key TEXT NOT NULL DEFAULT '',
               bucket INTEGER NOT NULL,
               name TEXT NOT NULL,
               duration_mins INTEGER NOT NULL,
               remaining_percent REAL NOT NULL,
               PRIMARY KEY(account_key,bucket,name,duration_mins)
             );
             INSERT INTO quota_samples(account_key,bucket,name,duration_mins,remaining_percent)
               SELECT '',bucket,name,duration_mins,remaining_percent FROM quota_samples_legacy;
             DROP TABLE quota_samples_legacy;",
        )?;
    } else {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS quota_samples (
               account_key TEXT NOT NULL DEFAULT '',
               bucket INTEGER NOT NULL,
               name TEXT NOT NULL,
               duration_mins INTEGER NOT NULL,
               remaining_percent REAL NOT NULL,
               PRIMARY KEY(account_key,bucket,name,duration_mins)
             );",
        )?;
    }
    tx.execute_batch("CREATE INDEX IF NOT EXISTS quota_samples_bucket ON quota_samples(bucket);")?;
    if let Some(now) = now {
        let bucket = now.div_euclid(BUCKET_MS) * BUCKET_MS;
        {
            let mut insert = tx.prepare(
                "INSERT OR REPLACE INTO quota_samples \
                 (account_key,bucket,name,duration_mins,remaining_percent) VALUES (?1,?2,?3,?4,?5)",
            )?;
            for window in windows {
                let Some(remaining) = window
                    .get("remainingPercent")
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite())
                else {
                    continue;
                };
                let Some(name) = window.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let duration_mins = match window.get("durationMins") {
                    None | Some(Value::Null) => 0,
                    Some(value) => value
                        .as_i64()
                        .or_else(|| {
                            value
                                .as_f64()
                                .filter(|number| number.is_finite())
                                .map(|number| number.trunc() as i64)
                        })
                        .ok_or_else(invalid)?,
                };
                insert.execute(params![account_key, bucket, name, duration_mins, remaining])?;
            }
        }
        tx.execute(
            "DELETE FROM quota_samples WHERE bucket < ?1",
            params![now.saturating_sub(RETENTION_MS)],
        )?;
    }
    tx.commit()?;
    Ok(json!({"status":"ok"}))
}
