//! OpenCode v2 usage projection, backing `projectOpenCodeV2` in
//! `opencode-usage.mjs`.
//!
//! Protocol (op `opencode`, input is the params object itself):
//! - input: `{"file": "<opencode.db path>"}`.
//! - output: `{sessions, messages, parts, current, content}` with the original SQL
//!   field names. `current` rows carry only metering/timing fields
//!   (`tokens` stays a JSON *text* so the caller's `JSON.parse` applies
//!   unchanged); `content` rows carry only
//!   `message_id, session_id, ordinal, type, call_id, tool, start, end,
//!   old_start, old_end`. Prompt bodies, tool input and tool output
//!   never leave this process.
//!
//! Everything runs read-only inside one transaction: `session_part`
//! (when present) is projected first so inline `session_message`
//! content and extracted parts share one related-content set, then
//! `session_message` for sessions with real messages or parts is
//! scanned once `ORDER BY session_id, seq`,
//! parsing each row and extracting its inline `$.content` elements.
//! The returned `content` array still lists inline rows before
//! `session_part` rows, exactly like the original `UNION ALL`.
//!
//! `type=model-switched` rows are the bulk of a real database, so an
//! eligible such row is kept only as the first per
//! `(session_id, floor(created/60000))`. Eligibility requires all of:
//! no projected content for the message (inline or `session_part`),
//! certainly non-inherited (effective created time, using the JS
//! `time()` rule, is known and not before `session_v2.time_created`),
//! and either no valid `completed` time or a completed time in the
//! same minute as created. Those conditions mean the dropped rows
//! could only ever have contributed the one activity minute already
//! represented by the kept row, so activity counts are unchanged.
//! Any doubt keeps the row. All other types are kept verbatim.
//!
//! Streaming clients receive [group, row] frames from the same snapshot,
//! followed by a row count only after COMMIT. Legacy-only databases
//! use the same projection without the v2 scan. Rows whose
//! `data` is not valid JSON (`json_valid(data)` in the scan itself)
//! are skipped, mirroring the original `WHERE json_valid(data)`.

use rusqlite::{types::Value as SqlValue, Connection, OpenFlags};
use serde_json::{Map, Number, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

/// Stay below the 16MB per-response IPC cap, with room for the reply wrapper.
const RETURN_LIMIT: usize = 16 * 1024 * 1024 - 128 * 1024;
const CONTENT_TYPES: [&str; 3] = ["tool", "text", "reasoning"];

fn err(message: &str) -> String {
    format!("opencode: {message}")
}

/// Canonical map key for a SQLite-originated JSON scalar. Text, integer
/// and real ids that denote the same JS value share a key; blobs and
/// composites never reach here (their conversion is `Err` earlier).
fn canon(value: &Value) -> String {
    match value {
        Value::Null => "z:".to_string(),
        Value::Bool(b) => format!("b:{b}"),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                format!("i:{i}")
            } else if let Some(u) = n.as_u64() {
                format!("u:{u}")
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    format!("i:{}", f as i64)
                } else {
                    format!("f:{}", f.to_bits())
                }
            } else {
                "x:".to_string()
            }
        }
        Value::String(s) => format!("s:{s}"),
        Value::Array(_) => "a:".to_string(),
        Value::Object(_) => "o:".to_string(),
    }
}

/// SQLite column value to the JSON value the JS SQL reader would see.
/// Non-finite reals and blobs have no faithful JSON form: `Err`.
fn sqlite_to_json(value: &SqlValue) -> Result<Value, String> {
    Ok(match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => Value::Number((*i).into()),
        SqlValue::Real(f) => Value::Number(
            Number::from_f64(*f).ok_or_else(|| err("non-finite real value"))?,
        ),
        SqlValue::Text(s) => Value::String(s.clone()),
        SqlValue::Blob(_) => return Err(err("unsupported blob value")),
    })
}

/// Finite numeric value of a SQLite column, regardless of sign.
fn sqlite_num(value: &SqlValue) -> Option<f64> {
    match value {
        SqlValue::Integer(i) => Some(*i as f64),
        SqlValue::Real(f) if f.is_finite() => Some(*f),
        _ => None,
    }
}

/// The JS `time()` rule applied to a value already in SQL-extract form:
/// a finite number greater than zero, else `None`.
fn js_time(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite() && *f > 0.0),
        _ => None,
    }
}

/// The JS `time()` rule applied to a raw SQLite column value.
fn js_time_sql(value: &SqlValue) -> Option<f64> {
    sqlite_num(value).filter(|f| *f > 0.0)
}

fn get_path<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for part in path {
        current = current.get(*part)?;
    }
    Some(current)
}

/// Mirror SQLite `json_extract` result typing: scalars pass through
/// (JSON `true`/`false` surface as `1`/`0`), objects and arrays surface
/// as their JSON text. This is what makes `tokens` a JSON string the
/// caller's `JSON.parse` consumes, while a missing/`null` `tokens`
/// stays SQL `NULL`.
fn sql_extract(value: Option<&Value>) -> Value {
    match value {
        None | Some(Value::Null) => Value::Null,
        Some(Value::Bool(b)) => Value::Number(if *b { 1.into() } else { 0.into() }),
        Some(v @ Value::Number(_)) => v.clone(),
        Some(Value::String(s)) => Value::String(s.clone()),
        Some(v @ (Value::Array(_) | Value::Object(_))) => {
            Value::String(serde_json::to_string(v).unwrap_or_default())
        }
    }
}

fn minute_key(moment: f64) -> u64 {
    (moment / 60_000.0).floor().to_bits()
}

/// Parse a `data` column the way the SQL reader sees it. `Ok(None)`
/// means the row is skipped (`json_valid(data)` is 0 or NULL, exactly
/// the original `WHERE json_valid(data)` rows). SQLite-valid JSON that
/// serde cannot represent (e.g. a number overflowing f64) is `Err`:
/// discard the whole snapshot rather than publishing partial results.
fn parse_data(data: &SqlValue, valid: &SqlValue) -> Result<Option<Value>, String> {
    match valid {
        SqlValue::Integer(1) => {}
        SqlValue::Integer(0) | SqlValue::Null => return Ok(None),
        _ => return Err(err("unexpected json_valid result")),
    }
    Ok(Some(match data {
        SqlValue::Text(s) => {
            serde_json::from_str(s).map_err(|_| err("unsupported JSON data"))?
        }
        SqlValue::Blob(bytes) => {
            let text = std::str::from_utf8(bytes).map_err(|_| err("unsupported JSON data"))?;
            serde_json::from_str(text).map_err(|_| err("unsupported JSON data"))?
        }
        SqlValue::Integer(i) => Value::Number((*i).into()),
        SqlValue::Real(f) => Value::Number(
            Number::from_f64(*f).ok_or_else(|| err("unsupported JSON data"))?,
        ),
        SqlValue::Null => return Err(err("unsupported JSON data")),
    }))
}

/// Project one content element (already JSON-parsed) when its type is
/// one the JS reader consumes. Returns whether a row was emitted.
fn push_content_row(
    out: &mut Vec<Value>,
    message_id: &Value,
    session_id: &Value,
    ordinal: Value,
    element: &Value,
) -> Result<bool, String> {
    let Some(kind) = element.get("type").and_then(Value::as_str) else {
        return Ok(false);
    };
    if !CONTENT_TYPES.contains(&kind) {
        return Ok(false);
    }
    let mut row = Map::new();
    row.insert("message_id".to_string(), message_id.clone());
    row.insert("session_id".to_string(), session_id.clone());
    row.insert("ordinal".to_string(), ordinal);
    row.insert("type".to_string(), Value::String(kind.to_string()));
    row.insert("call_id".to_string(), sql_extract(element.get("id")));
    row.insert("tool".to_string(), sql_extract(element.get("name")));
    row.insert(
        "start".to_string(),
        sql_extract(get_path(element, &["time", "created"])),
    );
    row.insert(
        "end".to_string(),
        sql_extract(get_path(element, &["time", "completed"])),
    );
    row.insert(
        "old_start".to_string(),
        sql_extract(get_path(element, &["state", "time", "start"])),
    );
    row.insert(
        "old_end".to_string(),
        sql_extract(get_path(element, &["state", "time", "end"])),
    );
    let row = Value::Object(row);
    out.push(row);
    Ok(true)
}

/// Inline content comes from `json_each(data, '$.content')`: array
/// elements keep their index as ordinal, object members their key, and
/// a scalar content yields a single row with NULL ordinal. A scalar
/// *string* element reaches the outer SQL as unquoted JSON text, so a
/// string that itself parses to an object is projected as that object,
/// mirroring the SQL; any other scalar extracts no type and is dropped.
fn push_inline_row(
    out: &mut Vec<Value>,
    message_id: &Value,
    session_id: &Value,
    ordinal: Value,
    element: &Value,
) -> Result<bool, String> {
    if let Value::String(s) = element {
        if let Ok(parsed) = serde_json::from_str::<Value>(s) {
            if parsed.is_object() {
                return push_content_row(out, message_id, session_id, ordinal, &parsed);
            }
        }
    }
    push_content_row(out, message_id, session_id, ordinal, element)
}

// The legacy and v2 tables can both change while a read is in flight. Project
// both from the same transaction so an active writer never forces a second scan.
fn project(
    db: &Connection,
    sql: &str,
    mut emit: impl FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let mut stmt = db.prepare(sql).map_err(|e| e.to_string())?;
    let names: Vec<_> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let mut item = Map::new();
        for (index, name) in names.iter().enumerate() {
            let v: SqlValue = row.get(index).map_err(|e| e.to_string())?;
            item.insert(name.clone(), sqlite_to_json(&v)?);
        }
        emit(Value::Object(item))?;
    }
    Ok(())
}

type Sink<'a> = dyn FnMut(&'static str, Value) -> Result<(), String> + 'a;

fn run_inner(db: &Connection, emit: &mut Sink<'_>) -> Result<(), String> {
    let tables: HashSet<String> = {
        let mut stmt = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut names = HashSet::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            names.insert(
                row.get::<_, String>(0)
                    .map_err(|e| e.to_string())?,
            );
        }
        names
    };
    let v2 = tables.contains("session_v2") && tables.contains("session_message");
    let legacy = ["session", "message", "part"].iter().all(|k| tables.contains(*k));
    if !v2 && !legacy {
        return Err(err("unsupported OpenCode schema"));
    }
    if legacy {
        project(db, "SELECT id,time_created FROM session", |row| emit("sessions", row))?;
        project(db, r#"SELECT id,session_id,time_created,
      json_extract(data,'$.role') role,json_extract(data,'$.parentID') parent_id,
      json_extract(data,'$.time.created') created,json_extract(data,'$.time.completed') completed,
      json_extract(data,'$.modelID') model,json_extract(data,'$.providerID') provider,
      json_extract(data,'$.tokens') tokens,json_extract(data,'$.cost') cost,
      json_extract(data,'$.finish') finish,json_type(data,'$.error') error
      FROM message WHERE json_valid(data) ORDER BY time_created,id"#, |row| emit("messages", row))?;
        project(db, r#"SELECT id,message_id,session_id,time_created,time_updated,
      json_extract(data,'$.type') type,json_extract(data,'$.tokens') tokens,
      json_extract(data,'$.cost') cost,json_extract(data,'$.tool') tool,
      json_extract(data,'$.time.start') start,json_extract(data,'$.time.end') end,
      json_extract(data,'$.state.time.start') tool_start,json_extract(data,'$.state.time.end') tool_end
      FROM part WHERE json_valid(data) AND json_extract(data,'$.type') IN ('step-start','step-finish','tool','text','reasoning')
      ORDER BY time_created,id"#, |row| emit("parts", row))?;
    }
    if !v2 {
        return Ok(());
    }
    let mut sessions = HashMap::new();
    project(db, "SELECT id,time_created FROM session_v2", |row| {
        sessions.insert(canon(&row["id"]), row["time_created"].as_f64());
        emit("sessions", row)
    })?;

    // Extracted parts first (still inside the same transaction): their
    // message ids decide model-switched eligibility during the single
    // session_message scan below. Output order is unchanged because
    // these rows are appended after the inline rows at the end.
    let mut part_content: Vec<Value> = Vec::new();
    let mut part_message_ids: HashSet<String> = HashSet::new();
    if tables.contains("session_part") {
        let mut stmt = db
            .prepare(
                "SELECT message_id,session_id,ordinal,data,json_valid(data) FROM session_part",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let message_sql: SqlValue = row.get(0).map_err(|e| e.to_string())?;
            let session_sql: SqlValue = row.get(1).map_err(|e| e.to_string())?;
            let ordinal_sql: SqlValue = row.get(2).map_err(|e| e.to_string())?;
            let data_sql: SqlValue = row.get(3).map_err(|e| e.to_string())?;
            let valid_sql: SqlValue = row.get(4).map_err(|e| e.to_string())?;
            let Some(element) = parse_data(&data_sql, &valid_sql)? else {
                continue;
            };
            let message_id = sqlite_to_json(&message_sql)?;
            let session_id = sqlite_to_json(&session_sql)?;
            let ordinal = sqlite_to_json(&ordinal_sql)?;
            if push_content_row(
                &mut part_content,
                &message_id,
                &session_id,
                ordinal,
                &element,
            )? {
                part_message_ids.insert(canon(&message_id));
            }
        }
    }

    let mut inline_content: Vec<Value> = Vec::new();
    let mut inline_groups = Vec::new();
    let mut compressed_groups: HashSet<(String, u64)> = HashSet::new();

    {
        // Old ACP catalog probes persisted entire sessions of model changes.
        // Use the covering (session_id,type,seq) index before fetching JSON.
        // Keep switches inside real sessions, including extracted tool parts.
        let with_parts = if tables.contains("session_part") {
            " UNION SELECT session_id FROM session_part"
        } else {
            ""
        };
        let mut stmt = db
            .prepare(&format!(
                "SELECT id,session_id,type,seq,time_created,data,json_valid(data),rowid \
                 FROM session_message WHERE session_id IN (\
                   SELECT DISTINCT session_id FROM session_message WHERE type IS NOT 'model-switched'\
                   {with_parts}) ORDER BY session_id,seq"
            ))
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let id_sql: SqlValue = row.get(0).map_err(|e| e.to_string())?;
            let session_sql: SqlValue = row.get(1).map_err(|e| e.to_string())?;
            let type_sql: SqlValue = row.get(2).map_err(|e| e.to_string())?;
            let seq_sql: SqlValue = row.get(3).map_err(|e| e.to_string())?;
            let time_created_sql: SqlValue = row.get(4).map_err(|e| e.to_string())?;
            let data_sql: SqlValue = row.get(5).map_err(|e| e.to_string())?;
            let valid_sql: SqlValue = row.get(6).map_err(|e| e.to_string())?;
            let Some(parsed) = parse_data(&data_sql, &valid_sql)? else {
                continue;
            };

            let id = sqlite_to_json(&id_sql)?;
            let session_id = sqlite_to_json(&session_sql)?;
            let kind = sqlite_to_json(&type_sql)?;
            let created = sql_extract(get_path(&parsed, &["time", "created"]));
            let completed = sql_extract(get_path(&parsed, &["time", "completed"]));
            let effective_created = js_time(&created).or_else(|| js_time_sql(&time_created_sql));
            let completed_time = js_time(&completed);

            // Inline `$.content` elements of this very row: emitted rows
            // count as related content for the compression check below.
            let start = inline_content.len();
            let mut has_inline = false;
            match parsed.get("content") {
                None => {}
                Some(Value::Array(items)) => {
                    for (index, element) in items.iter().enumerate() {
                        has_inline |= push_inline_row(
                            &mut inline_content,
                            &id,
                            &session_id,
                            Value::Number((index as i64).into()),
                            element,
                        )?;
                    }
                }
                Some(Value::Object(members)) => {
                    for (key, element) in members {
                        has_inline |= push_inline_row(
                            &mut inline_content,
                            &id,
                            &session_id,
                            Value::String(key.clone()),
                            element,
                        )?;
                    }
                }
                Some(element) => {
                    has_inline |= push_inline_row(
                        &mut inline_content,
                        &id,
                        &session_id,
                        Value::Null,
                        element,
                    )?;
                }
            }

            if has_inline {
                let rowid: i64 = row.get(7).map_err(|e| e.to_string())?;
                inline_groups.push((rowid, inline_content.split_off(start)));
            }

            // model-switched compression: only a certainly
            // non-inherited, content-free row whose completed time (if
            // any) shares the created minute may be dropped behind the
            // first kept row of its (session, minute) group.
            if kind.as_str() == Some("model-switched") && !has_inline {
                let id_key = canon(&id);
                if !part_message_ids.contains(&id_key) {
                    if let (Some(created_at), Some(Some(session_at))) = (
                        effective_created,
                        sessions.get(&canon(&session_id)),
                    ) {
                        let completed_ok = completed_time
                            .is_none_or(|done| minute_key(done) == minute_key(created_at));
                        if created_at >= *session_at && completed_ok {
                            let group = (canon(&session_id), minute_key(created_at));
                            if !compressed_groups.insert(group) { continue; }
                        }
                    }
                }
            }
            let mut row = Map::new();
            row.insert("id".to_string(), id.clone());
            row.insert("session_id".to_string(), session_id.clone());
            row.insert("type".to_string(), kind.clone());
            row.insert("seq".to_string(), sqlite_to_json(&seq_sql)?);
            row.insert("time_created".to_string(), sqlite_to_json(&time_created_sql)?);
            row.insert("created".to_string(), created);
            row.insert("completed".to_string(), completed);
            row.insert(
                "streamed".to_string(),
                sql_extract(get_path(&parsed, &["time", "streamed"])),
            );
            row.insert(
                "model".to_string(),
                sql_extract(get_path(&parsed, &["model", "id"])),
            );
            row.insert(
                "provider".to_string(),
                sql_extract(get_path(&parsed, &["model", "providerID"])),
            );
            row.insert(
                "effort".to_string(),
                sql_extract(get_path(&parsed, &["model", "variant"])),
            );
            row.insert("tokens".to_string(), sql_extract(parsed.get("tokens")));
            row.insert("cost".to_string(), sql_extract(parsed.get("cost")));
            row.insert("finish".to_string(), sql_extract(parsed.get("finish")));
            row.insert(
                "error_code".to_string(),
                sql_extract(get_path(&parsed, &["error", "type"])),
            );
            row.insert(
                "status".to_string(),
                sql_extract(get_path(&parsed, &["error", "status"])),
            );
            let row = Value::Object(row);

            emit("current", row)?;

        }
    }

    // json_each walks the table in rowid order, independently of the message sequence.
    inline_groups.sort_unstable_by_key(|(id, _)| *id);
    for row in inline_groups.into_iter().flat_map(|(_, rows)| rows).chain(part_content) {
        emit("content", row)?;
    }
    Ok(())
}

fn scan(input: &Value, emit: &mut Sink<'_>) -> Result<(), String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| err("input.file must be a non-empty string"))?;
    let db = Connection::open_with_flags(Path::new(file), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(1000))
        .map_err(|e| e.to_string())?;
    // Read-only mapping avoids a Windows file read per scattered SQLite page.
    db.execute_batch("PRAGMA query_only=ON; PRAGMA mmap_size=536870912")
        .map_err(|e| e.to_string())?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    match run_inner(&db, emit) {
        Ok(()) => {
            db.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            Ok(())
        }
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

pub fn stream(input: &Value, emit: &mut dyn FnMut(Value) -> Result<(), String>) -> Result<Value, String> {
    let mut rows = 0usize;
    scan(input, &mut |group, row| {
        emit(Value::Array(vec![Value::from(group), row]))?;
        rows += 1;
        Ok(())
    })?;
    Ok(serde_json::json!({"rows": rows}))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let mut page = serde_json::json!({
        "sessions": [], "messages": [], "parts": [], "current": [], "content": []
    });
    let mut size = 128;
    scan(input, &mut |group, row| {
        size += serde_json::to_vec(&row).map_err(|e| e.to_string())?.len() + 1;
        if size > RETURN_LIMIT {
            return Err(err("projection exceeds IPC limit"));
        }
        page[group].as_array_mut().unwrap().push(row);
        Ok(())
    })?;
    Ok(page)
}
