//! ZCode native-events database reads and fingerprint.

use rusqlite::{params_from_iter, types::{Value as SqlValue, ValueRef}, Connection, Row};
use serde_json::{Map, Value};
use std::{fs, time::UNIX_EPOCH};
use super::*;

pub(super) fn input_str<'a>(input: &'a Value, key: &str) -> Result<&'a str, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("zcode: input.{key} must be a string"))
}

pub(super) fn run_inner(
    input: &Value,
    emit: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<Value, String> {
    let file = input_str(input, "file")?;
    let session_id = input_str(input, "sessionId")?;
    let status = input.get("status").and_then(Value::as_str).unwrap_or("");
    let db = super::super::open_read_only(file, 100)?;
    // Fingerprint and decode share one read transaction snapshot. A write that
    // lands during the read only costs the next poll a redundant decode; it
    // cannot pair a newer fingerprint with older decoded rows.
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    // Targeted by-id reads (`eventIds` present) never compare fingerprints,
    // so skip the whole-session aggregates entirely: expanding one card on
    // a large store must not pay for every table's count/max. The field
    // stays present (empty) in the targeted reply, whose caller ignores it.
    let fingerprint = if input.get("eventIds").is_some() {
        String::new()
    } else {
        events_fingerprint(&db, file, session_id, status)
    };
    let outcome = decode_snapshot(&db, input, session_id, &fingerprint, emit);
    let _ = db.execute_batch("ROLLBACK");
    outcome
}

pub(super) fn column_names(stmt: &rusqlite::Statement<'_>) -> Vec<String> {
    stmt.column_names().into_iter().map(str::to_owned).collect()
}

pub(super) fn row_value(columns: &[String], row: &Row<'_>) -> Result<Value, String> {
    let mut object = Map::with_capacity(columns.len());
    for (index, name) in columns.iter().enumerate() {
        let value = match row.get_ref(index).map_err(|e| e.to_string())? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) => Value::from(value),
            ValueRef::Real(value) => {
                serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
            }
            ValueRef::Text(value) => Value::String(String::from_utf8_lossy(value).into_owned()),
            ValueRef::Blob(value) => {
                Value::Array(value.iter().map(|byte| Value::from(*byte)).collect())
            }
        };
        object.insert(name.clone(), value);
    }
    Ok(Value::Object(object))
}

pub(super) fn table_exists(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    let mut stmt = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")?;
    let mut rows = stmt.query([table])?;
    Ok(rows.next()?.is_some())
}

pub(super) fn display_cell(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Null => "0".to_string(),
        ValueRef::Integer(value) => value.to_string(),
        ValueRef::Real(value) => {
            if value.fract() == 0.0 && value.is_finite() && value.abs() < 9e15 {
                format!("{value:.0}")
            } else {
                value.to_string()
            }
        }
        ValueRef::Text(value) | ValueRef::Blob(value) => {
            String::from_utf8_lossy(value).into_owned()
        }
    }
}

pub(super) fn aggregate(
    db: &Connection,
    table: &str,
    sql: &str,
    session_id: Option<&str>,
) -> Result<String, String> {
    if !table_exists(db, table).map_err(|e| e.to_string())? {
        return Ok("-".to_string());
    }
    let mut stmt = db.prepare(sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(session_id))
        .map_err(|e| e.to_string())?;
    let row = rows
        .next()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "zcode: aggregate returned no row".to_string())?;
    let count = display_cell(row.get_ref(0).map_err(|e| e.to_string())?);
    let max = display_cell(row.get_ref(1).map_err(|e| e.to_string())?);
    Ok(format!("{count}:{max}"))
}

pub(super) fn events_fingerprint(db: &Connection, file: &str, session_id: &str, status: &str) -> String {
    let build = || -> Result<String, String> {
        let metadata = fs::metadata(file).map_err(|e| e.to_string())?;
        let size = metadata.len();
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| {
                let total = duration.as_nanos();
                format!("{}.{:06}", total / 1_000_000, total % 1_000_000)
            })
            .unwrap_or_else(|| "0".to_string());
        let message = aggregate(
            db,
            "message",
            "SELECT COUNT(*) c,IFNULL(MAX(time_updated),0) m FROM message WHERE session_id=?",
            Some(session_id),
        )?;
        let part = aggregate(
            db,
            "part",
            "SELECT COUNT(*) c,IFNULL(MAX(time_updated),0) m FROM part WHERE session_id=?",
            Some(session_id),
        )?;
        let todo = aggregate(
            db,
            "todo",
            "SELECT COUNT(*) c,IFNULL(MAX(time_updated),0) m FROM todo WHERE session_id=?",
            Some(session_id),
        )?;
        let workflow = aggregate(
            db,
            "dwf_event",
            "SELECT COUNT(*) c,IFNULL(MAX(time_created),0) m FROM dwf_event",
            None,
        )?;
        Ok(format!(
            "{file}:{size}:{modified}|{status}|{message}|{part}|{todo}|{workflow}"
        ))
    };
    build().unwrap_or_default()
}

pub(super) fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value
            .as_f64()
            .map(|value| value != 0.0 && !value.is_nan())
            .unwrap_or(false),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

pub(super) fn nested<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.as_object()?.get(*key)?;
    }
    Some(current)
}

pub(super) fn visible(value: &Value) -> bool {
    if nested(value, &["semantics", "uiVisibility"]).and_then(Value::as_str) == Some("hidden") {
        return false;
    }
    if nested(value, &["visibility"]).and_then(Value::as_str) == Some("model-only") {
        return false;
    }
    if nested(value, &["metadata", "visibility"]).and_then(Value::as_str) == Some("model-only") {
        return false;
    }
    !js_truthy(value.get("synthetic"))
}

pub(super) fn recovery_input(value: &Value) -> bool {
    if value.get("role").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let Some(intent) = nested(value, &["metadata", "inputIntent"]) else {
        return false;
    };
    if intent.get("clientId").and_then(Value::as_str) != Some("legacy-session-send") {
        return false;
    }
    let Some(source) = nested(value, &["anchor", "sourceCommandId"]).and_then(Value::as_str) else {
        return false;
    };
    source.starts_with(RECOVERY_PREFIX)
        && intent.get("text").and_then(Value::as_str) == Some(RECOVERY_PROMPT)
}

pub(super) fn parse_json_cell(value: &SqlValue) -> Option<Value> {
    match value {
        SqlValue::Text(text) => serde_json::from_str(text).ok(),
        SqlValue::Integer(value) => serde_json::from_str(&value.to_string()).ok(),
        SqlValue::Real(value) => serde_json::from_str(&value.to_string()).ok(),
        _ => None,
    }
}
