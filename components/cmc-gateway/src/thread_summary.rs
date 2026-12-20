//! Stored-only turn summary for the `events?summary=1` fast path (op
//! `thread_summary`).
//!
//! The stored branch counts visible `turn.started` / `turn.completed` turn IDs
//! (falling back to visible, non-queued/non-steer `user.message` rows) after
//! merging complete SQLite history with the in-memory replay ring. Folding
//! delta runs, replacing diffs and compaction reconciliation never add or
//! remove a counted turn or prompt, so streaming only the counted complete
//! rows is equivalent. Recent counted events are passed compactly by the
//! gateway so duplicate IDs covered by the complete snapshot are skipped with
//! the same `filterUncoveredRecentEvents` rule.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

const INTERNAL_CONTEXT: &str = "codex_internal_context";
const COUNTED_TYPES: &str = "('turn.started','turn.completed','user.message')";

#[derive(Deserialize)]
struct RecentEvent {
    #[serde(default)]
    id: Option<String>,
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "turnId", default)]
    turn_id: Option<Value>,
    #[serde(default)]
    text: Option<Value>,
    #[serde(default)]
    detail: Option<Value>,
    #[serde(default)]
    status: Option<Value>,
    #[serde(default)]
    steer: Option<Value>,
    #[serde(rename = "questionReplyId", default)]
    question_reply_id: Option<Value>,
}

fn err(message: impl Into<String>) -> String {
    format!("thread_summary: {}", message.into())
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

fn open_snapshot(file: &str) -> Result<Connection, String> {
    let db =
        Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sql_error)?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(sql_error)?;
    db.execute_batch("PRAGMA cache_size=-16384; BEGIN")
        .map_err(sql_error)?;
    Ok(db)
}

fn is_js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn has_internal_marker(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(text)) if text.contains(INTERNAL_CONTEXT))
}

fn is_visible_value(event: &Value) -> bool {
    if event.get("type").and_then(Value::as_str) == Some("context.compaction") {
        return true;
    }
    !has_internal_marker(event.get("text")) && !has_internal_marker(event.get("detail"))
}

fn is_visible_recent(event: &RecentEvent) -> bool {
    if event.kind == "context.compaction" {
        return true;
    }
    !has_internal_marker(event.text.as_ref()) && !has_internal_marker(event.detail.as_ref())
}

fn turn_key(value: &Value) -> Option<String> {
    if !is_js_truthy(Some(value)) {
        return None;
    }
    Some(match value {
        Value::String(value) => format!("s:{value}"),
        Value::Bool(value) => format!("b:{value}"),
        Value::Number(value) => {
            let number = value.as_f64().unwrap_or(0.0);
            let normalized = if number == 0.0 { 0.0 } else { number };
            format!("n:{normalized}")
        }
        Value::Null => return None,
        _ => format!("j:{value}"),
    })
}

fn recent_id(event: &RecentEvent) -> Option<&str> {
    event.id.as_deref().filter(|id| !id.is_empty())
}

fn recent_turn_key(event: &RecentEvent) -> Option<String> {
    if event.kind == "turn.started" || event.kind == "turn.completed" {
        event.turn_id.as_ref().and_then(turn_key)
    } else {
        None
    }
}

fn recent_fallback_user(event: &RecentEvent) -> bool {
    event.kind == "user.message"
        && !is_js_truthy(event.status.as_ref())
        && !is_js_truthy(event.steer.as_ref())
        && !is_js_truthy(event.question_reply_id.as_ref())
}

fn complete_summary(
    db: &Connection,
    agent: bool,
    thread_id: &str,
) -> Result<(HashSet<String>, u64), String> {
    let sql = if agent {
        format!(
            "SELECT payload FROM agent_history WHERE thread_id=? AND json_extract(payload, '$.type') IN {COUNTED_TYPES}"
        )
    } else {
        format!(
            "SELECT payload FROM codex_live_events WHERE thread_id=? AND type IN {COUNTED_TYPES}"
        )
    };
    let mut statement = db.prepare(&sql).map_err(sql_error)?;
    let mut rows = statement.query(params![thread_id]).map_err(sql_error)?;
    let mut turns = HashSet::new();
    let mut users = 0u64;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let payload: String = row.get(0).map_err(sql_error)?;
        let event: Value = serde_json::from_str(&payload)
            .map_err(|error| err(format!("invalid history payload: {error}")))?;
        if !is_visible_value(&event) {
            continue;
        }
        match event.get("type").and_then(Value::as_str) {
            Some("turn.started" | "turn.completed") => {
                if let Some(key) = event.get("turnId").and_then(turn_key) {
                    turns.insert(key);
                }
            }
            Some("user.message") => {
                if !is_js_truthy(event.get("status"))
                    && !is_js_truthy(event.get("steer"))
                    && !is_js_truthy(event.get("questionReplyId"))
                {
                    users += 1;
                }
            }
            _ => {}
        }
    }
    Ok((turns, users))
}

fn covered_recent_ids(
    db: &Connection,
    agent: bool,
    thread_id: &str,
    ids: &HashSet<&str>,
) -> Result<HashSet<String>, String> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let table = if agent {
        "agent_history"
    } else {
        "codex_live_events"
    };
    let sql = format!("SELECT payload FROM {table} WHERE event_key=? AND thread_id=?");
    let mut statement = db.prepare(&sql).map_err(sql_error)?;
    let mut covered = HashSet::new();
    for id in ids {
        let payload = statement
            .query_row(params![*id, thread_id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(sql_error)?;
        let Some(payload) = payload else {
            continue;
        };
        let event: Value = serde_json::from_str(&payload)
            .map_err(|error| err(format!("invalid history payload: {error}")))?;
        if !is_visible_value(&event) {
            continue;
        }
        if event.get("eventId").and_then(Value::as_str) == Some(*id) {
            covered.insert((*id).to_owned());
        }
    }
    Ok(covered)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = text_field(input, "file")?;
    let thread_id = text_field(input, "threadId")?;
    let agent = input
        .get("agent")
        .and_then(Value::as_bool)
        .ok_or_else(|| err("input.agent must be a boolean"))?;
    let recent = match input.get("recent") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                serde_json::from_value::<RecentEvent>(item.clone())
                    .map_err(|error| err(format!("invalid input.recent: {error}")))
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(err("input.recent must be an array")),
    };

    let db = open_snapshot(file)?;
    let (mut turns, mut users) = complete_summary(&db, agent, thread_id)?;

    let visible_recent: Vec<&RecentEvent> = recent
        .iter()
        .filter(|event| is_visible_recent(event))
        .collect();
    let mut check_ids = HashSet::new();
    for event in &visible_recent {
        if let Some(id) = recent_id(event) {
            if recent_turn_key(event).is_some() || recent_fallback_user(event) {
                check_ids.insert(id);
            }
        }
    }
    let covered = covered_recent_ids(&db, agent, thread_id, &check_ids)?;
    for event in &visible_recent {
        if let Some(id) = recent_id(event) {
            if covered.contains(id) {
                continue;
            }
        }
        if let Some(key) = recent_turn_key(event) {
            turns.insert(key);
        } else if recent_fallback_user(event) {
            users += 1;
        }
    }

    let total_turns = if turns.is_empty() {
        users
    } else {
        turns.len() as u64
    };
    Ok(json!({ "totalTurns": total_turns }))
}
