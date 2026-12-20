//! Read-only responses for the local task receipt GET routes.
//!
//! Node authentication, local-only checks, parameter validation, and the
//! durable initialization barrier run before returning the direct-read permit.
//! Every SQLite read, JSON projection, and serialization runs in the gateway's
//! blocking worker.

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};
use std::time::Duration;

pub enum Request {
    List,
    Get(String),
}

pub enum Reply {
    Ready(Vec<u8>),
    NotFound,
}

pub fn read(file: &str, request: Request) -> Result<Reply, ()> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|_| ())?;
    db.busy_timeout(Duration::from_millis(100)).map_err(|_| ())?;
    match request {
        Request::List => list(&db),
        Request::Get(id) => get(&db, &id),
    }
}

fn failure_kind_present(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

// Decide only from the structured fields. Legacy failed rows whose retry flag
// depends on runtime error classification are handed back to the Node route.
fn can_retry(row: &Map<String, Value>) -> Result<bool, ()> {
    if row.get("state").and_then(Value::as_str) != Some("failed") {
        return Ok(false);
    }
    if matches!(row.get("retryAllowed"), Some(Value::Bool(true))) {
        return Ok(true);
    }
    let failure_kind = row.get("failureKind");
    if failure_kind.and_then(Value::as_str) == Some("writer_occupied") {
        return Ok(true);
    }
    if !failure_kind_present(failure_kind) {
        return Err(());
    }
    Ok(false)
}

fn list(db: &Connection) -> Result<Reply, ()> {
    let mut stmt = db
        .prepare("SELECT payload FROM receipts ORDER BY updated_at DESC LIMIT 200")
        .map_err(|_| ())?;
    let mut rows = stmt.query([]).map_err(|_| ())?;
    let mut requests = Vec::new();
    while let Some(row) = rows.next().map_err(|_| ())? {
        let payload: String = row.get(0).map_err(|_| ())?;
        let value: Value = serde_json::from_str(&payload).map_err(|_| ())?;
        let Value::Object(mut object) = value else {
            return Err(());
        };
        object.remove("fingerprint");
        requests.push(Value::Object(object));
    }
    let body = serde_json::to_vec(&json!({ "requests": requests })).map_err(|_| ())?;
    Ok(Reply::Ready(body))
}

fn get(db: &Connection, request_id: &str) -> Result<Reply, ()> {
    // node:sqlite binds the full string length, so NUL-containing ids are
    // distinct primary-key values rather than truncating at the first NUL.
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM receipts WHERE request_id=?1",
            [request_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| ())?;
    let Some(payload) = payload else {
        return Ok(Reply::NotFound);
    };
    let value: Value = serde_json::from_str(&payload).map_err(|_| ())?;
    let Value::Object(mut object) = value else {
        return Err(());
    };
    let retry_allowed = can_retry(&object)?;
    object.remove("fingerprint");
    object.insert("retryAllowed".into(), Value::Bool(retry_allowed));
    let body = serde_json::to_vec(&json!({ "request": object })).map_err(|_| ())?;
    Ok(Reply::Ready(body))
}
