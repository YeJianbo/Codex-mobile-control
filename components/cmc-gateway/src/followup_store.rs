//! Followup queue rows in an existing state database.

use rusqlite::types::Type;
use rusqlite::{
    params, Connection, Error, OpenFlags, OptionalExtension, Result, Transaction,
    TransactionBehavior,
};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

const SELECT_PAYLOAD: &str = "SELECT payload FROM followups WHERE id=?1";
const UPDATE_PAYLOAD: &str =
    "UPDATE followups SET payload=?1 WHERE id=?2 AND json_extract(payload,'$.threadId')=?3 AND json_extract(payload,'$._queueRev') IS ?4 AND json_extract(payload,'$.status') IS NOT 'sent'";
const DELETE_PAYLOAD: &str =
    "DELETE FROM followups WHERE id=?1 AND json_extract(payload,'$.threadId')=?2 AND json_extract(payload,'$._queueRev') IS ?3 AND json_extract(payload,'$.status') IS NOT 'sent'";

fn invalid() -> Error {
    Error::InvalidQuery
}

fn json_error(error: serde_json::Error) -> Error {
    Error::FromSqlConversionFailure(0, Type::Text, Box::new(error))
}

fn nonempty<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(invalid)
}

fn encode(row: &Value) -> Result<String> {
    serde_json::to_string(row).map_err(json_error)
}

fn decode(payload: &str) -> Result<Value> {
    serde_json::from_str(payload)
        .map(super::followup_owner::project)
        .map_err(json_error)
}

fn matching_id<'a>(id: &'a str, row: &'a Value) -> Result<&'a str> {
    if id.is_empty() || row.get("id").and_then(Value::as_str) != Some(id) {
        return Err(invalid());
    }
    nonempty(row, "threadId")
}

fn query_payload(db: &Connection, id: &str) -> Result<Option<String>> {
    db.query_row(SELECT_PAYLOAD, [id], |row| row.get(0))
        .optional()
}

fn read(db: &Connection, id: &str) -> Result<Value> {
    let row = match query_payload(db, id)? {
        Some(payload) => decode(&payload)?,
        None => Value::Null,
    };
    Ok(json!({"status":"ok","row":row}))
}

fn insert(tx: &Transaction<'_>, id: &str, row: &Value) -> Result<Value> {
    matching_id(id, row)?;
    let payload = encode(row)?;
    let changed = tx.execute(
        "INSERT INTO followups(id,payload) VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",
        params![id, payload],
    )?;
    if changed == 0 {
        let existing = query_payload(tx, id)?.ok_or(Error::QueryReturnedNoRows)?;
        return Ok(json!({"status":"ok","row":decode(&existing)?}));
    }
    Ok(json!({"status":"ok"}))
}

fn expected(value: &Value) -> Result<Option<&str>> {
    match value {
        Value::Null => Ok(None),
        Value::String(token) if !token.is_empty() => Ok(Some(token)),
        _ => Err(invalid()),
    }
}

fn apply(tx: &Transaction<'_>, input: &Value) -> Result<Value> {
    let action = nonempty(input, "action")?;
    if action == "read" {
        return read(tx, nonempty(input, "id")?);
    }
    if action == "confirmOutcome" {
        // Sent rows are immutable. Only clear the receipt marker for the
        // exact revision whose delivery was recorded in the task database.
        tx.execute("UPDATE followups SET payload=json_remove(payload,'$._outcomePending')
          WHERE id=?1 AND json_extract(payload,'$.threadId')=?2 AND json_extract(payload,'$._queueRev')=?3
          AND json_extract(payload,'$.status')='sent' AND json_extract(payload,'$._outcomePending')='sent'",
          params![nonempty(input,"id")?,nonempty(input,"threadId")?,nonempty(input,"revision")?])?;
        return Ok(json!({"status":"ok"}));
    }
    if action == "remove" {
        let changed = tx.execute(
            DELETE_PAYLOAD,
            params![
                nonempty(input, "id")?,
                nonempty(input, "threadId")?,
                expected(&input["expected"])?
            ],
        )?;
        if changed != 1 {
            return Err(Error::QueryReturnedNoRows);
        }
        return Ok(json!({"status":"ok"}));
    }
    let rows = input["rows"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(invalid)?;
    if action == "insert" && rows.len() == 1 {
        nonempty(&rows[0], "_queueRev")?;
        return insert(tx, nonempty(input, "id")?, &rows[0]);
    }
    let versions = input["expected"]
        .as_array()
        .filter(|v| v.len() == rows.len())
        .ok_or_else(invalid)?;
    if action == "claim" {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| invalid())?
            .as_millis() as i64;
        let steer = input["steer"] == true;
        if !super::followup_claim::check(tx, rows, steer, now)? {
            return Err(Error::QueryReturnedNoRows);
        }
    } else if action != "update" || rows.iter().any(|row| row["status"] == "sending") {
        return Err(invalid());
    }
    let mut stmt = tx.prepare(UPDATE_PAYLOAD)?;
    for (row, version) in rows.iter().zip(versions) {
        let id = nonempty(row, "id")?;
        let thread_id = nonempty(row, "threadId")?;
        nonempty(row, "_queueRev")?;
        if stmt.execute(params![encode(row)?, id, thread_id, expected(version)?])? != 1 {
            return Err(Error::QueryReturnedNoRows);
        }
    }
    Ok(json!({"status":"ok"}))
}

pub fn write(mut input: Value) -> Result<Value> {
    let mut token = None;
    for command in input["commands"].as_array_mut().ok_or_else(invalid)? {
        if command["action"] == "claim" {
            if token.is_none() {
                token = Some(super::followup_owner::owner(&command["pid"]).ok_or_else(invalid)?);
            }
            for row in command["rows"].as_array_mut().ok_or_else(invalid)? {
                row.as_object_mut()
                    .ok_or_else(invalid)?
                    .insert("_queueOwner".into(), token.as_ref().unwrap().clone());
            }
        }
    }
    let file = nonempty(&input, "file")?;
    if !Path::new(file).is_absolute() {
        return Err(invalid());
    }
    let commands = input["commands"].as_array().ok_or_else(invalid)?;
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    let behavior = if commands.iter().all(|c| c["action"] == "read") {
        TransactionBehavior::Deferred
    } else {
        TransactionBehavior::Immediate
    };
    let tx = db.transaction_with_behavior(behavior)?;
    let mut results = Vec::with_capacity(commands.len());
    // Each request, including a multi-row reorder or receipt group, must be
    // all-or-nothing. A commit failure invalidates every pending response.
    for command in commands {
        tx.execute_batch("SAVEPOINT followup")?;
        match apply(&tx, command) {
            Ok(result) => results.push(result),
            Err(error) => {
                tx.execute_batch("ROLLBACK TO followup")?;
                let status = if matches!(error, Error::QueryReturnedNoRows) {
                    "conflict"
                } else {
                    "failed"
                };
                results.push(json!({"status":status}));
            }
        }
        tx.execute_batch("RELEASE followup")?;
    }
    tx.commit()?;
    Ok(json!({"status":"ok","results":results}))
}
