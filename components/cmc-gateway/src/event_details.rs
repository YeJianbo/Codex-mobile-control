//! Exact event detail replay and message search (ops `event_details` and
//! `event_search`).
//!
//! `event_details` reads one consistent SQLite snapshot. Agent transcripts
//! resolve `agent_history` by `(thread_id, event_key)` and replay the adjacent
//! stream run a folded row starts, mirroring `coalesceMessageDeltas` in
//! `server/src/services/historyEventFold.ts`. Codex live rows return their
//! stored payload unchanged.
//!
//! `event_search` mirrors `StateStore.searchMessageEvents`: newest matching
//! `user.message` / `message.delta` rows first, with LIKE wildcards escaped and
//! invalid JSON payloads skipped.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

const STREAM_DELTAS: [&str; 2] = ["message.delta", "reasoning.summary"];

fn err(message: impl Into<String>) -> String {
    format!("event_details: {}", message.into())
}

fn sql_error(error: rusqlite::Error) -> String {
    err(error.to_string())
}

fn text_field<'a>(input: &'a Value, field: &str) -> Result<&'a str, String> {
    input
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| err(format!("input.{field} must be a non-empty string")))
}

// One read-only snapshot for every query in a request.
fn open_snapshot(file: &str) -> Result<Connection, String> {
    let db =
        Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sql_error)?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(sql_error)?;
    db.execute_batch("PRAGMA cache_size=-16384; BEGIN")
        .map_err(sql_error)?;
    Ok(db)
}

fn is_stream_event(event: &Value) -> bool {
    event
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|kind| STREAM_DELTAS.contains(&kind))
}

fn is_folded_stream_fragment(event: &Value) -> bool {
    is_stream_event(event)
        && event
            .get("itemId")
            .and_then(Value::as_str)
            .is_some_and(|item| !item.is_empty())
}

// The caller only needs the first contiguous run. Fold in place as SQLite
// advances; never retain the token rows or copy the accumulated string.
fn absorb(head: &mut Value, next: Value) -> bool {
    let (Some(target), Value::Object(mut fields)) = (head.as_object_mut(), next) else {
        return false;
    };
    for name in ["type", "itemId", "threadId", "turnId", "phase"] {
        if target.get(name) != fields.get(name) {
            return false;
        }
    }
    let snapshot = fields.get("textComplete") == Some(&Value::Bool(true))
        || fields.get("textSnapshot") == Some(&Value::Bool(true));
    let next_text = fields.remove("text").unwrap_or(Value::Null);
    let text = target.entry("text").or_insert(Value::Null);
    if snapshot || !text.is_string() {
        *text = if next_text.is_null() {
            Value::String(String::new())
        } else {
            next_text
        };
    } else if let Value::String(accumulated) = text {
        if let Some(delta) = next_text.as_str() {
            accumulated.push_str(delta);
        }
    }

    // Preserve the first id/time, carry the latest timestamp, and let newer
    // metadata replace older fields just as historyEventFold.absorb does.
    let latest = [
        target.get("createdAt"),
        target.get("updatedAt"),
        fields.get("createdAt"),
        fields.get("updatedAt"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .filter(|s| !s.is_empty())
    .max()
    .map(str::to_owned);
    for name in ["eventId", "createdAt"] {
        if target
            .get(name)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            fields.remove(name);
        }
    }
    for (key, value) in fields {
        target.insert(key, value);
    }
    if let Some(end) = latest {
        if target.get("createdAt").and_then(Value::as_str) != Some(end.as_str()) {
            target.insert("updatedAt".to_owned(), Value::String(end));
        }
    }
    true
}

fn read_agent_event(
    thread_id: &str,
    id: &str,
    head_statement: &mut rusqlite::Statement<'_>,
    next_statement: &mut rusqlite::Statement<'_>,
) -> Result<Option<Value>, String> {
    let head = head_statement
        .query_row(params![id, thread_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .optional()
        .map_err(sql_error)?;
    let Some((seq, payload)) = head else {
        return Ok(None);
    };
    let mut head: Value = serde_json::from_str(&payload)
        .map_err(|error| err(format!("invalid agent history payload: {error}")))?;
    if !is_folded_stream_fragment(&head) {
        return Ok(Some(head));
    }

    let mut rows = next_statement
        .query(params![thread_id, seq])
        .map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let payload = row
            .get_ref(0)
            .map_err(sql_error)?
            .as_str()
            .map_err(|_| err("invalid payload"))?;
        match super::agent_turns::append_plain_delta(&mut head, payload) {
            Some(true) => continue,
            Some(false) => break,
            None => {}
        }
        let Ok(candidate) = serde_json::from_str::<Value>(payload) else {
            break;
        };
        if !absorb(&mut head, candidate) {
            break;
        }
    }
    Ok(Some(head))
}

fn read_codex_event(
    thread_id: &str,
    id: &str,
    statement: &mut rusqlite::Statement<'_>,
) -> Result<Option<Value>, String> {
    let payload = statement
        .query_row(params![id, thread_id], |row| row.get::<_, String>(0))
        .optional()
        .map_err(sql_error)?;
    let Some(payload) = payload else {
        return Ok(None);
    };
    let event = serde_json::from_str(&payload)
        .map_err(|error| err(format!("invalid codex live payload: {error}")))?;
    Ok(Some(event))
}

pub fn details(input: &Value) -> Result<Value, String> {
    let file = text_field(input, "file")?;
    let thread_id = text_field(input, "threadId")?;
    let agent = input
        .get("agent")
        .and_then(Value::as_bool)
        .ok_or_else(|| err("input.agent must be a boolean"))?;
    let ids = input
        .get("ids")
        .and_then(Value::as_array)
        .ok_or_else(|| err("input.ids must be an array of strings"))?
        .iter()
        .map(|id| {
            id.as_str()
                .ok_or_else(|| err("input.ids must be an array of strings"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    if ids.is_empty() {
        return Ok(Value::Array(Vec::new()));
    }

    let db = open_snapshot(file)?;
    let mut rows = Vec::with_capacity(ids.len());
    let mut seen: HashSet<&str> = HashSet::new();

    if agent {
        let mut head_statement = db
            .prepare("SELECT seq,payload FROM agent_history WHERE event_key=? AND thread_id=?")
            .map_err(sql_error)?;
        let mut next_statement = db
            .prepare("SELECT payload FROM agent_history WHERE thread_id=? AND seq>? ORDER BY seq")
            .map_err(sql_error)?;
        for id in &ids {
            if !seen.insert(*id) {
                continue;
            }
            if let Some(event) =
                read_agent_event(thread_id, *id, &mut head_statement, &mut next_statement)?
            {
                let mut row = json!({"id": *id});
                row["event"] = event;
                rows.push(row);
            }
        }
    } else {
        let mut statement = db
            .prepare("SELECT payload FROM codex_live_events WHERE event_key=? AND thread_id=?")
            .map_err(sql_error)?;
        for id in &ids {
            if !seen.insert(*id) {
                continue;
            }
            if let Some(event) = read_codex_event(thread_id, *id, &mut statement)? {
                let mut row = json!({"id": *id});
                row["event"] = event;
                rows.push(row);
            }
        }
    }

    Ok(Value::Array(rows))
}

pub fn search(input: &Value) -> Result<Value, String> {
    let file = text_field(input, "file")?;
    let query = input
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| err("input.query must be a string"))?;
    let limit = match input.get("limit") {
        None => 200,
        Some(value) => value
            .as_u64()
            .and_then(|limit| i64::try_from(limit).ok())
            .ok_or_else(|| err("input.limit must be a non-negative integer"))?,
    };
    let mut escaped = String::with_capacity(query.len() + 2);
    escaped.push('%');
    for ch in query.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped.push('%');

    let db = open_snapshot(file)?;
    let mut statement = db
        .prepare(
            r"SELECT payload FROM events WHERE thread_id IS NOT NULL AND type IN ('user.message','message.delta') AND json_extract(payload, '$.text') LIKE ? ESCAPE '\' ORDER BY seq DESC LIMIT ?",
        )
        .map_err(sql_error)?;
    let rows = statement
        .query_map(params![escaped, limit], |row| row.get::<_, String>(0))
        .map_err(sql_error)?;
    let mut events = Vec::new();
    for row in rows {
        let payload = row.map_err(sql_error)?;
        if let Ok(event) = serde_json::from_str::<Value>(&payload) {
            events.push(event);
        }
    }
    Ok(Value::Array(events))
}
