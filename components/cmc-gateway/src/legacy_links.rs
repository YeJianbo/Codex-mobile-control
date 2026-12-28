//! Small read-only SQLite lookups replacing the last scattered DatabaseSync sites.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::time::Duration;

fn value_from_ref(val: rusqlite::types::ValueRef<'_>) -> Value {
    match val {
        rusqlite::types::ValueRef::Null => Value::Null,
        rusqlite::types::ValueRef::Integer(n) => json!(n),
        rusqlite::types::ValueRef::Real(f) => json!(f),
        rusqlite::types::ValueRef::Text(bytes) => {
            json!(String::from_utf8_lossy(bytes).into_owned())
        }
        rusqlite::types::ValueRef::Blob(_) => Value::Null,
    }
}

fn open_ro(path: &Path) -> Result<Option<Connection>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| "open failed".to_string())?;
    let _ = db.busy_timeout(Duration::from_millis(100));
    Ok(Some(db))
}

fn cross_harness_link(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().unwrap_or("");
    let child_id = input["childId"].as_str().unwrap_or("");
    let Some(db) = open_ro(Path::new(file))? else {
        return Ok(json!({ "found": false }));
    };
    let mut stmt = db
        .prepare("SELECT * FROM tasks WHERE childId=?1")
        .map_err(|_| "tasks query failed".to_string())?;
    let cols: Vec<String> = stmt.column_names().map(ToOwned::to_owned).collect();
    let Some(task) = stmt
        .query_row([child_id], |row| {
            let mut map = Map::new();
            for (idx, col) in cols.iter().enumerate() {
                map.insert(col.clone(), value_from_ref(row.get_ref(idx)?));
            }
            Ok(map)
        })
        .optional()
        .map_err(|_| "tasks query failed".to_string())?
    else {
        return Ok(json!({ "found": false }));
    };
    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("");
    let round_id: Option<String> = db
        .query_row(
            "SELECT id FROM rounds WHERE taskId=?1 ORDER BY rowid DESC LIMIT 1",
            [task_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    Ok(json!({
        "found": true,
        "task": Value::Object(task),
        "roundId": round_id,
    }))
}

fn legacy_workflow_coordinator(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().unwrap_or("");
    let workflow_id = input["workflowId"].as_str().unwrap_or("");
    let thread_id = input["threadId"].as_str().unwrap_or("");
    let Some(db) = open_ro(Path::new(file))? else {
        return Ok(json!({ "found": false }));
    };
    let row: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT project_path,coordinator_thread_id FROM workflows WHERE id=?1 AND coordinator_thread_id=?2",
            params![workflow_id, thread_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|_| "workflows query failed".to_string())?;
    let Some((project_path, coordinator_thread_id)) = row else {
        return Ok(json!({ "found": false }));
    };
    Ok(json!({
        "found": true,
        "projectPath": project_path,
        "coordinatorThreadId": coordinator_thread_id,
    }))
}

pub fn run(input: &Value) -> Result<Value, String> {
    match input.get("mode").and_then(Value::as_str) {
        Some("cross_harness_link") => cross_harness_link(input),
        Some("legacy_workflow_coordinator") => legacy_workflow_coordinator(input),
        _ => Err("invalid legacy_links mode".into()),
    }
}
