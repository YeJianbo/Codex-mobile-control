//! Batch header and member rows for a confirmed batch dispatch.
//! The caller owns idempotency and the surrounding transaction.

use rusqlite::{params, types::Type};
use serde_json::Value;

const SQL_BATCH: &str = "INSERT INTO batches(id,parentId,clientRequestId,fingerprint,projectPath,wakeOn,delivery,createdAt) VALUES(?,?,?,?,?,?,?,?)";
const SQL_MEMBER: &str = "INSERT INTO batch_members(batchId,ordinal,taskId,roundId,parentId,label,createdAt,key,dependsOn,afterTaskId) VALUES(?,?,?,?,?,?,?,?,?,?)";

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

fn required<'a>(value: &'a Value, key: &str) -> rusqlite::Result<&'a str> {
    value.get(key).and_then(Value::as_str).ok_or_else(invalid)
}

fn optional<'a>(value: &'a Value, key: &str) -> rusqlite::Result<Option<&'a str>> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.as_str())),
        Some(_) => Err(invalid()),
    }
}

pub fn insert(db: &rusqlite::Connection, input: &serde_json::Value) -> rusqlite::Result<()> {
    let batch_id = required(input, "batchId")?;
    let parent_id = required(input, "parentId")?;
    let project_path = required(input, "projectPath")?;
    let created_at = required(input, "createdAt")?;
    let batch_digest = required(input, "batchDigest")?;
    let wake_on = required(input, "wakeOn")?;
    let delivery = required(input, "delivery")?;
    let rows = input
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;

    db.prepare(SQL_BATCH)?.execute(params![
        batch_id,
        parent_id,
        batch_id,
        batch_digest,
        project_path,
        wake_on,
        delivery,
        created_at
    ])?;

    let mut stmt = db.prepare(SQL_MEMBER)?;
    for (ordinal, row) in rows.iter().enumerate() {
        let deps = row
            .get("deps")
            .and_then(Value::as_array)
            .filter(|deps| deps.iter().all(Value::is_object))
            .ok_or_else(invalid)?;
        let depends_on = serde_json::to_string(deps).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(0, Type::Text, Box::new(error))
        })?;
        stmt.execute(params![
            batch_id,
            ordinal as i64,
            required(row, "taskId")?,
            required(row, "roundId")?,
            parent_id,
            optional(row, "label")?,
            created_at,
            optional(row, "key")?,
            depends_on,
            optional(row, "afterTaskId")?
        ])?;
    }
    Ok(())
}
