//! ZCode native reads (op `zcode`).
//!
//! Without `action` this is the `model_usage` fast projection:
//! Input: `{file, stamp, cursor, recentWindowMs, sinceMs, nowMs}`.
//! Rows stream through `emit` as ~512KiB chunks, each chunk a legal
//! two-dimensional JSON array (`[[...],[...]]`) built by SQLite
//! `json_array(rowid, ...)` in `FIELDS` order (keep in sync with
//! `ZCODE_FIELDS` in zcode-usage.mjs; missing columns are `NULL`).
//! After the last chunk, returns `{rows:[], coverage, cursor, full}`.
//!
//! Native actions share the same read-only channel:
//! - `action:"queue_inputs"`, `{file, sessionId, requestIds}` returns
//!   `[[id, status], ...]` for mobile queued inputs.
//! - `action:"failure_reason"`, `{file, sessionId}` returns the newest error
//!   text, or `""` when unavailable.
//! - `action:"native_events"` streams transcript rows through `emit`; see
//!   `zcode_native_events.rs`.
//! - `action:"metadata"` serves the sidebar metadata index/snapshot;
//!   see `zcode_metadata.rs`.

#[path = "zcode_metadata.rs"]
mod zcode_metadata;
#[path = "zcode_native_events.rs"]
mod zcode_native_events;

use rusqlite::{
    types::{Value as SqlValue, ValueRef},
    Connection, OpenFlags,
};
use serde_json::{Map, Number, Value};
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const CHUNK_LIMIT: usize = 512 * 1024;
const ROW_LIMIT: usize = 8 * 1024 * 1024;
const RECENT_WINDOW_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
const FIELDS: [&str; 24] = [
    "id",
    "logical_request_id",
    "attempt_index",
    "provider_id",
    "variant",
    "turn_id",
    "status",
    "completed_at",
    "duration_ms",
    "time_to_first_token_ms",
    "first_token_at",
    "finish_reason",
    "error_code",
    "error_type",
    "cancelled_by_user",
    "query_source",
    "input_tokens",
    "output_tokens",
    "reasoning_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
    "session_id",
    "started_at",
    "model_id",
];

fn err(message: &str) -> String {
    format!("zcode: {message}")
}

fn num(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|f| f.is_finite())
}

fn json_num(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        Value::Number((value as i64).into())
    } else {
        Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

fn sql_num(value: &SqlValue) -> Option<f64> {
    match value {
        SqlValue::Integer(i) => Some(*i as f64),
        SqlValue::Real(f) if f.is_finite() => Some(*f),
        _ => None,
    }
}

struct Cursor {
    stamp: Option<String>,
    last_rowid: f64,
    count: f64,
    scanned_at: Option<f64>,
}

fn parse_cursor(input: &Value) -> Option<Cursor> {
    let cursor = input.get("cursor")?;
    if cursor.is_null() {
        return None;
    }
    let obj = cursor.as_object()?;
    Some(Cursor {
        stamp: obj.get("stamp").and_then(Value::as_str).map(str::to_string),
        last_rowid: num(obj.get("lastRowid")).unwrap_or(0.0),
        count: num(obj.get("count")).unwrap_or(0.0),
        scanned_at: match obj.get("scannedAt") {
            None => None,
            Some(v) if v.is_null() => Some(0.0),
            Some(v) => num(Some(v)),
        },
    })
}

fn run_inner(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<Value, String> {
    let columns: std::collections::HashSet<String> = {
        let mut stmt = db
            .prepare("PRAGMA table_info(model_usage)")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut names = std::collections::HashSet::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            names.insert(row.get::<_, String>(1).map_err(|e| e.to_string())?);
        }
        names
    };
    if !columns.contains("started_at") || !columns.contains("model_id") {
        return Err(err("model_usage table lacks required fields"));
    }
    let mut expressions = String::from("rowid");
    for field in FIELDS {
        expressions.push(',');
        expressions.push_str(if columns.contains(field) {
            field
        } else {
            "NULL"
        });
    }

    let since_ms = match input.get("sinceMs") {
        None | Some(Value::Null) => None,
        Some(v) => Some(num(Some(v)).ok_or_else(|| err("input.sinceMs must be a number"))?),
    };
    let recent_window_ms = match input.get("recentWindowMs") {
        None | Some(Value::Null) => RECENT_WINDOW_MS,
        Some(v) => num(Some(v)).ok_or_else(|| err("input.recentWindowMs must be a number"))?,
    };
    let now_ms = match input.get("nowMs") {
        None | Some(Value::Null) => SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0),
        Some(v) => num(Some(v)).ok_or_else(|| err("input.nowMs must be a number"))?,
    };
    let stamp = input
        .get("stamp")
        .and_then(Value::as_str)
        .map(str::to_string);
    let cursor = parse_cursor(input);

    let (head_count, head_max) = {
        let mut stmt = db
            .prepare(
                "SELECT (SELECT COUNT(*) FROM model_usage), (SELECT MAX(rowid) FROM model_usage)",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let row = rows
            .next()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| err("missing head row"))?;
        let c: SqlValue = row.get(0).map_err(|e| e.to_string())?;
        let m: SqlValue = row.get(1).map_err(|e| e.to_string())?;
        (sql_num(&c).unwrap_or(0.0), sql_num(&m).unwrap_or(0.0))
    };

    let incremental = match (&cursor, &stamp) {
        (Some(c), Some(s)) => {
            c.stamp.as_deref() == Some(s.as_str())
                && c.last_rowid > 0.0
                && c.scanned_at
                    .is_some_and(|at| now_ms - at <= recent_window_ms)
                && ((head_count > c.count && head_max > c.last_rowid)
                    || (head_count == c.count && head_max == c.last_rowid))
        }
        _ => false,
    };

    let completed = if columns.contains("completed_at") {
        "completed_at"
    } else {
        "NULL"
    };
    let where_clause = match (incremental, since_ms) {
        (true, Some(_)) => {
            format!("(rowid>? OR started_at>=? OR {completed}>=?) AND started_at>=?")
        }
        (true, None) => format!("rowid>? OR started_at>=? OR {completed}>=?"),
        (false, Some(_)) => "started_at>=?".to_owned(),
        (false, None) => "1".to_owned(),
    };
    // Unary + keeps rowid order without making SQLite scan the whole table to satisfy ORDER BY.
    let order = if incremental && since_ms.is_some() {
        " ORDER BY +rowid"
    } else {
        ""
    };
    let sql =
        format!("SELECT json_array({expressions}) FROM model_usage WHERE {where_clause}{order}");
    let window_start = now_ms - recent_window_ms;
    let cursor_last_rowid = cursor.as_ref().map_or(0.0, |c| c.last_rowid) as i64;

    let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = match (incremental, since_ms) {
        (true, Some(since)) => stmt.query(rusqlite::params![
            cursor_last_rowid,
            window_start,
            window_start,
            since
        ]),
        (true, None) => stmt.query(rusqlite::params![
            cursor_last_rowid,
            window_start,
            window_start
        ]),
        (false, Some(since)) => stmt.query(rusqlite::params![since]),
        (false, None) => stmt.query([]),
    }
    .map_err(|e| e.to_string())?;

    let mut chunk = String::with_capacity(CHUNK_LIMIT + 2);
    chunk.push('[');
    let mut in_chunk = 0usize;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let text: String = row.get(0).map_err(|e| e.to_string())?;
        if text.len() > ROW_LIMIT {
            return Err(err("model_usage row exceeds 8MiB"));
        }
        if in_chunk > 0 && chunk.len() + text.len() + 2 > CHUNK_LIMIT {
            chunk.push(']');
            emit(&chunk)?;
            chunk.clear();
            chunk.push('[');
            in_chunk = 0;
        }
        if in_chunk > 0 {
            chunk.push(',');
        }
        chunk.push_str(&text);
        in_chunk += 1;
    }
    drop(rows);
    chunk.push(']');
    emit(&chunk)?;

    let next_cursor = stamp.map(|stamp| {
        let last = head_max.max(cursor.as_ref().map_or(0.0, |c| c.last_rowid));
        let mut map = Map::new();
        map.insert("stamp".to_string(), Value::String(stamp));
        map.insert("lastRowid".to_string(), json_num(last));
        map.insert("count".to_string(), json_num(head_count));
        map.insert("scannedAt".to_string(), json_num(now_ms));
        Value::Object(map)
    });

    let mut out = Map::new();
    out.insert("rows".to_string(), Value::Array(Vec::new()));
    let mut coverage = Map::new();
    coverage.insert("kind".to_string(), Value::String("tokens".to_string()));
    coverage.insert("available".to_string(), Value::Bool(true));
    coverage.insert("reasoningIncludedInOutput".to_string(), Value::Bool(true));
    out.insert("coverage".to_string(), Value::Object(coverage));
    out.insert("cursor".to_string(), next_cursor.unwrap_or(Value::Null));
    out.insert("full".to_string(), Value::Bool(!incremental));
    Ok(Value::Object(out))
}

fn open_read_only(file: &str, busy_ms: u64) -> Result<Connection, String> {
    let db = Connection::open_with_flags(Path::new(file), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(busy_ms))
        .map_err(|e| e.to_string())?;
    Ok(db)
}

fn sql_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => Value::from(value),
        ValueRef::Real(value) => Number::from_f64(value).map_or(Value::Null, Value::Number),
        ValueRef::Text(value) | ValueRef::Blob(value) => {
            Value::String(String::from_utf8_lossy(value).into_owned())
        }
    }
}

fn read_queue_inputs(
    file: &str,
    session_id: &str,
    request_ids_json: &str,
) -> Result<Vec<Value>, String> {
    let db = open_read_only(file, 0)?;
    let mut stmt = db
        .prepare(
            "SELECT id,status FROM session_input
             WHERE session_id=? AND delivery='queue'
               AND id IN (SELECT 'queue_' || value FROM json_each(?))
               AND json_extract(payload,'$.intent.inputOrigin')='mobile'
               AND json_extract(payload,'$.intent.clientId')='codex-mobile-control'
               AND json_extract(payload,'$.intent.sourceCommandId')=substr(id,7)",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(rusqlite::params![session_id, request_ids_json])
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id = sql_json(row.get_ref(0).map_err(|e| e.to_string())?);
        let status = sql_json(row.get_ref(1).map_err(|e| e.to_string())?);
        out.push(Value::Array(vec![id, status]));
    }
    Ok(out)
}

fn queue_inputs(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| err("input.file must be a non-empty string"))?;
    let session_id = input
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| err("input.sessionId must be a string"))?;
    let request_ids = input
        .get("requestIds")
        .and_then(Value::as_array)
        .ok_or_else(|| err("input.requestIds must be an array"))?;
    let request_ids_json = serde_json::to_string(request_ids).map_err(|e| e.to_string())?;
    match read_queue_inputs(file, session_id, &request_ids_json) {
        Ok(rows) => Ok(Value::Array(rows)),
        // Older or offline native stores may not have this ledger.
        Err(_) => Ok(Value::Array(Vec::new())),
    }
}

fn js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn error_message_field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|value| js_truthy(value))
}

fn message_error_text(message: &Value) -> String {
    let Some(error) = message.get("error") else {
        return String::new();
    };
    if !js_truthy(error) {
        return String::new();
    }
    let text = if let Some(text) = error.as_str() {
        Some(text)
    } else if error.is_object() {
        let candidate = error_message_field(error, "message")
            .or_else(|| {
                error
                    .get("data")
                    .and_then(|data| error_message_field(data, "message"))
            })
            .or_else(|| {
                error
                    .get("data")
                    .and_then(|data| data.get("error"))
                    .and_then(|error| error_message_field(error, "message"))
            });
        candidate.and_then(Value::as_str)
    } else {
        None
    };
    text.map(|text| text.trim_matches(js_whitespace).to_string())
        .unwrap_or_default()
}

fn read_failure_reason(file: &str, session_id: &str) -> Result<String, String> {
    let db = open_read_only(file, 100)?;
    let mut stmt = db
        .prepare(
            "SELECT data FROM message WHERE session_id=? AND json_valid(data)
               AND json_extract(data,'$.error') IS NOT NULL
             ORDER BY time_updated DESC, sequence DESC LIMIT 5",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([session_id]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let data: String = row.get(0).map_err(|e| e.to_string())?;
        let message: Value = serde_json::from_str(&data).map_err(|e| e.to_string())?;
        let text = message_error_text(&message);
        if !text.is_empty() {
            return Ok(text);
        }
    }
    Ok(String::new())
}

fn failure_reason(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| err("input.file must be a non-empty string"))?;
    let session_id = input
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| err("input.sessionId must be a string"))?;
    match read_failure_reason(file, session_id) {
        Ok(text) => Ok(Value::String(text)),
        Err(_) => Ok(Value::String(String::new())),
    }
}

pub fn run(
    input: &Value,
    emit: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<Value, String> {
    if let Some(action) = input.get("action").and_then(Value::as_str) {
        return match action {
            "queue_inputs" => queue_inputs(input),
            "failure_reason" => failure_reason(input),
            "native_events" => zcode_native_events::run(input, &mut *emit),
            "metadata" => zcode_metadata::run(input),
            _ => Err(err("unknown action")),
        };
    }
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| err("input.file must be a non-empty string"))?;
    let db = Connection::open_with_flags(Path::new(file), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA query_only=ON")
        .map_err(|e| e.to_string())?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    match run_inner(&db, input, emit) {
        Ok(value) => {
            db.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            Ok(value)
        }
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}
