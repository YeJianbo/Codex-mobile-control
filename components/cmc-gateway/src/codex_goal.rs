//! Shared read-only access to Codex's `goals_1.sqlite` goal rows.
//!
//! `cmc-read` keeps its versioned snapshot/delta cache in the binary and uses
//! this module for the connection, SQL (including old optional columns) and
//! row projection. The main gateway can call `read_one` for a single-thread
//! read without loading the whole table.

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};

pub(crate) fn open(file: &str) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "goals unavailable".to_string())?;
    db.busy_timeout(std::time::Duration::from_millis(50))
        .map_err(|_| "busy".to_string())?;
    Ok(db)
}

fn map_goal_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut goal = serde_json::Map::new();
    goal.insert("objective".into(), Value::String(row.get::<_, String>(1)?));
    goal.insert("status".into(), Value::String(row.get::<_, String>(2)?));
    goal.insert(
        "tokensUsed".into(),
        json!(row.get::<_, Option<i64>>(4)?.unwrap_or(0)),
    );
    goal.insert(
        "tokenBudget".into(),
        match row.get::<_, Option<i64>>(3)? {
            Some(value) => json!(value),
            None => Value::Null,
        },
    );
    if let Some(value) = row.get::<_, Option<i64>>(5)?.map(|v| v.max(0)) {
        goal.insert("timeUsedSeconds".into(), json!(value));
    }
    if let Some(value) = row.get::<_, Option<String>>(6)?.filter(|v| !v.is_empty()) {
        goal.insert("goalId".into(), Value::String(value));
    }
    if let Some(value) = row.get::<_, Option<i64>>(7)? {
        goal.insert("createdAtMs".into(), json!(value));
    }
    if let Some(value) = row.get::<_, Option<i64>>(8)? {
        goal.insert("updatedAtMs".into(), json!(value));
    }
    Ok(json!([row.get::<_, String>(0)?, Value::Object(goal)]))
}

pub(crate) fn query(db: &Connection, thread_id: Option<&str>) -> Result<Vec<Value>, String> {
    let filter = if thread_id.is_some() {
        " WHERE thread_id = ?1"
    } else {
        ""
    };
    let fields = "thread_id, objective, status, token_budget, tokens_used";
    let mut stmt = db
        .prepare(&format!(
            "SELECT {fields}, time_used_seconds, goal_id, created_at_ms, updated_at_ms FROM thread_goals{filter}"
        ))
        .or_else(|_| {
            let mut schema = db.prepare("PRAGMA table_info(thread_goals)")?;
            let existing = schema
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let optional = [
                "time_used_seconds",
                "goal_id",
                "created_at_ms",
                "updated_at_ms",
            ]
            .map(|column| {
                if existing.iter().any(|v| v == column) {
                    column
                } else {
                    "NULL"
                }
            })
            .join(",");
            db.prepare(&format!(
                "SELECT {fields}, {optional} FROM thread_goals{filter}"
            ))
        })
        .map_err(|_| "unsupported goal schema".to_string())?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(thread_id), map_goal_row)
        .map_err(|_| "goal query failed".to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "goal read failed".to_string())
}

/// Reads the latest stored goal for one thread without opening or scanning
/// the whole table. Completed goals and missing rows project to `goal: null`.
pub fn read_one(file: &str, thread_id: &str) -> Result<Value, String> {
    let db = open(file)?;
    let mut goals = query(&db, Some(thread_id))?;
    let goal = goals
        .pop()
        .and_then(|entry| entry.get(1).cloned())
        .filter(|goal| goal.get("status").and_then(Value::as_str) != Some("complete"))
        .unwrap_or(Value::Null);
    Ok(json!({"threadId": thread_id, "goal": goal}))
}
