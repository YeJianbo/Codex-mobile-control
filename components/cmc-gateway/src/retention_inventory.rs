//! Read-only candidate inventory for expired native Codex subagents.
//!
//! Protocol:
//! - input: `{"state":"<state_5.sqlite>","index":"<activity.sqlite>",
//!   "cutoff":<ms>}`.
//! - output: an array of `{id,parent,file,archived,size,mtime}` in the same
//!   order as `state_5.threads` sorted by `updated_at`. Entries whose rollout
//!   or index cannot be verified are conservatively skipped.
//!
//! This mirrors `retentionInventory` in `subagentRetention.ts`: only the
//! `source LIKE '%subagent%'` threads are considered, parent ids come from
//! the parsed subagent spawn metadata, a thread that is itself a parent is
//! excluded, pinned/recent threads are excluded, the rollout name must end
//! with `-<id>.jsonl`, the chosen plain or `.zst` file must be a regular file
//! older than the cutoff, and `activity.sqlite.files` must prove a complete,
//! non-skipped index that reached the same size and mtime.

use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::time::UNIX_EPOCH;

struct ThreadRow {
    id: String,
    parent: Option<String>,
    rollout_path: String,
    archived: bool,
    updated_at: f64,
    is_pinned: bool,
}

fn js_truthy(value: ValueRef<'_>) -> bool {
    match value {
        ValueRef::Null => false,
        ValueRef::Integer(value) => value != 0,
        ValueRef::Real(value) => value != 0.0 && !value.is_nan(),
        ValueRef::Text(bytes) => !bytes.is_empty(),
        ValueRef::Blob(_) => true,
    }
}

fn js_number_text(text: &str) -> f64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let lower = trimmed.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0b", 2), ("0o", 8)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return u128::from_str_radix(digits, radix)
                .map(|value| value as f64)
                .unwrap_or(f64::NAN);
        }
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn js_number(value: ValueRef<'_>) -> f64 {
    match value {
        ValueRef::Null => 0.0,
        ValueRef::Integer(value) => value as f64,
        ValueRef::Real(value) => value,
        ValueRef::Text(bytes) => js_number_text(&String::from_utf8_lossy(bytes)),
        ValueRef::Blob(bytes) => {
            if bytes.is_empty() {
                0.0
            } else {
                f64::NAN
            }
        }
    }
}

fn format_js_number(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_owned()
    } else if value == f64::INFINITY {
        "Infinity".to_owned()
    } else if value == f64::NEG_INFINITY {
        "-Infinity".to_owned()
    } else if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{value:.0}")
    } else {
        value.to_string()
    }
}

fn js_string(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Null => "null".to_owned(),
        ValueRef::Integer(value) => value.to_string(),
        ValueRef::Real(value) => format_js_number(value),
        ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        ValueRef::Blob(bytes) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

fn nullish<'a>(map: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for key in keys {
        if let Some(value) = map.get(*key) {
            if !value.is_null() {
                return Some(value);
            }
        }
    }
    None
}

fn clean_parent(value: &str) -> String {
    let filtered: String = value
        .chars()
        .filter(|character| (*character as u32) >= 0x20)
        .collect();
    let mut out = String::new();
    let mut units = 0usize;
    for character in filtered.trim().chars() {
        let length = character.len_utf16();
        if units + length > 256 {
            break;
        }
        out.push(character);
        units += length;
    }
    out
}

fn parent_thread_id(source: ValueRef<'_>) -> Option<String> {
    let parsed = match source {
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            match serde_json::from_str::<Value>(&text) {
                Ok(value) => value,
                Err(_) => Value::String(text.into_owned()),
            }
        }
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => Value::from(value),
        ValueRef::Real(value) => serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Blob(_) => Value::Null,
    };
    let agent = match &parsed {
        Value::Object(map) => nullish(map, &["subagent", "subAgent"]),
        _ => None,
    }?;
    let spawn = match agent {
        Value::Object(map) => nullish(map, &["thread_spawn", "threadSpawn"]),
        _ => return None,
    }?;
    let parent = match spawn {
        Value::Object(map) => nullish(map, &["parent_thread_id", "parentThreadId"]),
        _ => return None,
    }?;
    let Value::String(parent) = parent else {
        return None;
    };
    let cleaned = clean_parent(parent);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn mtime_ms(meta: &std::fs::Metadata) -> Option<f64> {
    let elapsed = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(elapsed.as_secs() as f64 * 1000.0 + elapsed.subsec_nanos() as f64 / 1e6)
}

fn read_threads(db: &Connection) -> Option<Vec<ThreadRow>> {
    let mut statement = db
        .prepare(
            "SELECT id,source,rollout_path,archived,updated_at,is_pinned \
             FROM threads WHERE source LIKE '%subagent%' ORDER BY updated_at",
        )
        .ok()?;
    let mut rows = statement.query([]).ok()?;
    let mut threads = Vec::new();
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => break,
            Err(_) => return None,
        };
        let id = js_string(row.get_ref(0).ok()?);
        let parent = parent_thread_id(row.get_ref(1).ok()?);
        let rollout_path = js_string(row.get_ref(2).ok()?);
        let archived = js_truthy(row.get_ref(3).ok()?);
        let updated_at = js_number(row.get_ref(4).ok()?);
        let is_pinned = js_truthy(row.get_ref(5).ok()?);
        threads.push(ThreadRow {
            id,
            parent,
            rollout_path,
            archived,
            updated_at,
            is_pinned,
        });
    }
    Some(threads)
}

fn empty() -> Value {
    Value::Array(Vec::new())
}

const PRUNE_PAGE: i64 = 32;

fn prune_candidates(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| "invalid prune candidates".to_string())?;
    let cursor = input
        .get("cursor")
        .and_then(Value::as_i64)
        .ok_or_else(|| "invalid prune candidates".to_string())?;
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "prune candidates unavailable".to_string())?;
    db.busy_timeout(std::time::Duration::from_millis(1500))
        .map_err(|_| "prune candidates unavailable".to_string())?;
    let tx = db
        .transaction()
        .map_err(|_| "prune candidates snapshot failed".to_string())?;
    let mut rows: Vec<Value> = Vec::with_capacity(PRUNE_PAGE as usize);
    {
        let mut stmt = tx
            .prepare(
                "SELECT rowid,thread_id FROM retired_subagents WHERE pruned=0 AND rowid>?1 ORDER BY rowid LIMIT ?2",
            )
            .map_err(|_| "prune candidates query failed".to_string())?;
        let mut query = stmt
            .query(params![cursor, PRUNE_PAGE])
            .map_err(|_| "prune candidates query failed".to_string())?;
        while let Some(row) = query
            .next()
            .map_err(|_| "prune candidates read failed".to_string())?
        {
            let rowid: i64 = row
                .get(0)
                .map_err(|_| "prune candidates read failed".to_string())?;
            let thread_id: String = row
                .get(1)
                .map_err(|_| "prune candidates read failed".to_string())?;
            rows.push(json!({"rowid":rowid,"thread_id":thread_id}));
        }
    }
    let remaining = PRUNE_PAGE - rows.len() as i64;
    if remaining > 0 {
        let mut stmt = tx
            .prepare(
                "SELECT rowid,thread_id FROM retired_subagents WHERE pruned=0 AND rowid<=?1 ORDER BY rowid LIMIT ?2",
            )
            .map_err(|_| "prune candidates query failed".to_string())?;
        let mut query = stmt
            .query(params![cursor, remaining])
            .map_err(|_| "prune candidates query failed".to_string())?;
        while let Some(row) = query
            .next()
            .map_err(|_| "prune candidates read failed".to_string())?
        {
            let rowid: i64 = row
                .get(0)
                .map_err(|_| "prune candidates read failed".to_string())?;
            let thread_id: String = row
                .get(1)
                .map_err(|_| "prune candidates read failed".to_string())?;
            rows.push(json!({"rowid":rowid,"thread_id":thread_id}));
        }
    }
    tx.commit()
        .map_err(|_| "prune candidates snapshot failed".to_string())?;
    Ok(Value::Array(rows))
}

pub fn read(input: &Value) -> Result<Value, String> {
    if let Some(action) = input.get("action") {
        return match action.as_str() {
            Some("pruneCandidates") => prune_candidates(input),
            Some("parentDeleted") => {
                let file = input
                    .get("file")
                    .and_then(Value::as_str)
                    .filter(|path| !path.is_empty())
                    .ok_or_else(|| "invalid parentDeleted".to_string())?;
                let id = input
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| "invalid parentDeleted".to_string())?;
                let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|_| "parentDeleted unavailable".to_string())?;
                db.busy_timeout(std::time::Duration::from_millis(1500))
                    .map_err(|_| "parentDeleted unavailable".to_string())?;
                let found: Option<i64> = db
                    .query_row(
                        "SELECT 1 FROM deleted_parents WHERE id=?1 LIMIT 1",
                        params![id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|_| "parentDeleted query failed".to_string())?;
                Ok(json!({"deleted": found.is_some()}))
            }
            Some("retentionDays") => {
                let file = input
                    .get("file")
                    .and_then(Value::as_str)
                    .filter(|path| !path.is_empty())
                    .ok_or_else(|| "invalid retentionDays".to_string())?;
                let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|_| "retentionDays unavailable".to_string())?;
                db.busy_timeout(std::time::Duration::from_millis(1500))
                    .map_err(|_| "retentionDays unavailable".to_string())?;
                let days: Option<f64> = db
                    .query_row(
                        "SELECT days FROM child_retention WHERE id=1",
                        [],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|_| "retentionDays query failed".to_string())?;
                Ok(json!({"days": days.unwrap_or(7.0)}))
            }
            _ => Err("invalid retention inventory action".to_string()),
        };
    }
    let state = input
        .get("state")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| "invalid retention inventory".to_string())?;
    let index = input
        .get("index")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| "invalid retention inventory".to_string())?;
    let cutoff = input
        .get("cutoff")
        .and_then(Value::as_f64)
        .ok_or_else(|| "invalid retention inventory".to_string())?;
    if !Path::new(state).exists() || !Path::new(index).exists() {
        return Ok(empty());
    }
    let native = match Connection::open_with_flags(state, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(connection) => connection,
        Err(_) => return Ok(empty()),
    };
    let usage = match Connection::open_with_flags(index, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(connection) => connection,
        Err(_) => return Ok(empty()),
    };
    let mut indexed = match usage.prepare(
        "SELECT 1 FROM files WHERE path=? AND session=? AND size=? AND mtime=? \
         AND offset=size AND skipped=0 AND json_extract(state,'$.complete')=1",
    ) {
        Ok(statement) => statement,
        Err(_) => return Ok(empty()),
    };
    let threads = match read_threads(&native) {
        Some(threads) => threads,
        None => return Ok(empty()),
    };
    let parents: HashSet<String> = threads
        .iter()
        .filter_map(|thread| thread.parent.clone())
        .collect();
    let mut result = Vec::new();
    for thread in threads {
        let Some(parent) = thread.parent else {
            continue;
        };
        if thread.id == parent
            || parents.contains(&thread.id)
            || thread.is_pinned
            || thread.updated_at * 1000.0 >= cutoff
        {
            continue;
        }
        let plain = match thread.rollout_path.strip_suffix(".jsonl.zst") {
            Some(prefix) => format!("{prefix}.jsonl"),
            None => thread.rollout_path.clone(),
        };
        if !plain.ends_with(&format!("-{}.jsonl", thread.id)) {
            continue;
        }
        let (file, meta) = match std::fs::metadata(&plain) {
            Ok(meta) => (plain.clone(), meta),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let zst = format!("{plain}.zst");
                match std::fs::metadata(&zst) {
                    Ok(meta) => (zst, meta),
                    Err(_) => continue,
                }
            }
            Err(_) => continue,
        };
        if !meta.is_file() {
            continue;
        }
        let Some(mtime) = mtime_ms(&meta) else {
            continue;
        };
        if mtime >= cutoff {
            continue;
        }
        let ok = indexed
            .query_row(
                rusqlite::params![
                    plain.as_str(),
                    thread.id.as_str(),
                    meta.len() as i64,
                    mtime
                ],
                |_| Ok(()),
            )
            .optional();
        if !matches!(ok, Ok(Some(()))) {
            continue;
        }
        result.push(json!({
            "id": thread.id,
            "parent": parent,
            "file": file,
            "archived": thread.archived,
            "size": meta.len(),
            "mtime": mtime,
        }));
    }
    Ok(Value::Array(result))
}
