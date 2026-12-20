//! Batch barrier receipt persistence, matching TS batchResultVersion,
//! batchReceiptId and createBatchReceipt. The caller holds the write
//! transaction and has already validated member order, version and state.

use ring::digest::{digest, SHA256};
use rusqlite::types::Type;
use rusqlite::{params, Connection, Error, OptionalExtension};
use serde_json::{Map, Value};

fn invalid(field: &str) -> Error {
    Error::InvalidParameterName(format!("barrier_receipt: {field}"))
}

fn json_error(error: serde_json::Error) -> Error {
    Error::FromSqlConversionFailure(0, Type::Text, Box::new(error))
}

fn text<'a>(member: &'a Value, field: &str) -> rusqlite::Result<&'a str> {
    member
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(field))
}

fn nullable(member: &Value, field: &str) -> rusqlite::Result<Value> {
    match member.get(field) {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(text)) => Ok(Value::String(text.clone())),
        Some(_) => Err(invalid(field)),
    }
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn persist(
    db: &Connection,
    batch: &str,
    parent: &str,
    now: &str,
    members: &Value,
) -> rusqlite::Result<bool> {
    let items = members.as_array().ok_or_else(|| invalid("members"))?;

    let mut version_rows = Vec::with_capacity(items.len());
    let mut all_completed = true;
    let mut any_failed = false;
    let mut any_interrupted = false;
    for member in items {
        let task_id = text(member, "taskId")?;
        let round_id = text(member, "roundId")?;
        let state = text(member, "state")?;
        let result_version = nullable(member, "resultVersion")?;
        if state != "completed" {
            all_completed = false;
        }
        if state == "failed" {
            any_failed = true;
        }
        if state == "interrupted" {
            any_interrupted = true;
        }
        version_rows.push(Value::Array(vec![
            Value::String(task_id.to_string()),
            Value::String(round_id.to_string()),
            Value::String(state.to_string()),
            result_version,
        ]));
    }

    let version_seed = serde_json::to_string(&Value::Array(version_rows)).map_err(json_error)?;
    let version = hex(&digest(&SHA256, version_seed.as_bytes()).as_ref()[..8]);

    let mut id_hasher = ring::digest::Context::new(&SHA256);
    id_hasher.update(batch.as_bytes());
    id_hasher.update(b"\0");
    id_hasher.update(version.as_bytes());
    let id = format!("cross-batch-{}", hex(id_hasher.finish().as_ref()));

    let state = if all_completed {
        "completed"
    } else if any_failed {
        "failed"
    } else if any_interrupted {
        "interrupted"
    } else {
        "completed"
    };

    let meta = db
        .query_row(
            "SELECT wakeOn,delivery FROM batches WHERE id=?1 AND parentId=?2",
            params![batch, parent],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((wake_on, delivery)) = meta else {
        return Ok(false);
    };

    let mut payload = Map::new();
    payload.insert("id".to_string(), Value::String(id.clone()));
    payload.insert("version".to_string(), Value::String(version.clone()));
    payload.insert("batchId".to_string(), Value::String(batch.to_string()));
    payload.insert("parentId".to_string(), Value::String(parent.to_string()));
    payload.insert("wakeOn".to_string(), Value::String(wake_on));
    payload.insert("delivery".to_string(), Value::String(delivery));
    payload.insert("state".to_string(), Value::String(state.to_string()));
    payload.insert("createdAt".to_string(), Value::String(now.to_string()));
    payload.insert("members".to_string(), Value::Array(items.clone()));
    let body = serde_json::to_string(&Value::Object(payload)).map_err(json_error)?;

    let updated = db.execute(
        "UPDATE batches SET receiptId=?1,receiptVersion=?2,receiptPayload=?3,\
         receiptCreatedAt=?4 WHERE id=?5 AND parentId=?6 \
         AND receiptId IS NULL AND receiptOutcome IS NULL",
        params![id, version, body, now, batch, parent],
    )?;
    Ok(updated > 0)
}
