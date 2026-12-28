//! Codex automations metadata reader (timings + thread targets).
//! Keeps all SQLite access in Rust while leaving TOML/title/subagent rules in TS.
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

fn open_ro(path: &Path) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = db.busy_timeout(Duration::from_millis(100));
    Some(db)
}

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

fn read_columns(db: &Connection, table: &str) -> HashSet<String> {
    let mut cols = HashSet::new();
    let sql = format!("PRAGMA table_info({table})");
    if let Ok(mut stmt) = db.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) {
            for col in rows.flatten() {
                cols.insert(col);
            }
        }
    }
    cols
}

fn timings(home: &Path) -> Value {
    for name in ["codex-dev.db", "codex.db"] {
        let Some(db) = open_ro(&home.join("sqlite").join(name)) else {
            continue;
        };
        let Ok(mut stmt) = db.prepare(
            "SELECT id,status,rrule,next_run_at,last_run_at FROM automations",
        ) else {
            continue;
        };
        let mut out = Map::new();
        let Ok(rows) = stmt.query_map([], |row| {
            let id = row.get::<_, String>(0)?;
            let obj = json!({
                "id": id,
                "status": value_from_ref(row.get_ref(1)?),
                "rrule": value_from_ref(row.get_ref(2)?),
                "next_run_at": value_from_ref(row.get_ref(3)?),
                "last_run_at": value_from_ref(row.get_ref(4)?),
            });
            Ok((id, obj))
        }) else {
            continue;
        };
        for item in rows.flatten() {
            out.insert(item.0, item.1);
        }
        return json!({ "rows": Value::Object(out) });
    }
    json!({ "rows": {} })
}

fn targets(home: &Path, input: &Value) -> Value {
    let ids: Vec<String> = input
        .get("ids")
        .and_then(Value::as_array)
        .map(|arr| {
            let mut seen = HashSet::new();
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty() && seen.insert((*s).to_string()))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        return json!({ "rows": {} });
    }
    let Some(db) = open_ro(&home.join("state_5.sqlite")) else {
        return json!({ "rows": {} });
    };
    let columns = read_columns(&db, "threads");
    let fields: Vec<&str> = ["name", "title", "cwd"]
        .into_iter()
        .filter(|name| columns.contains(*name))
        .collect();
    if fields.is_empty() {
        return json!({ "rows": {} });
    }
    let sql = format!("SELECT {} FROM threads WHERE id=?1", fields.join(","));
    let Ok(mut stmt) = db.prepare(&sql) else {
        return json!({ "rows": {} });
    };
    let mut out = Map::new();
    for id in ids {
        if let Ok(obj) = stmt.query_row([&id], |row| {
            let mut map = Map::new();
            for (idx, field) in fields.iter().enumerate() {
                map.insert((*field).to_string(), value_from_ref(row.get_ref(idx)?));
            }
            Ok(Value::Object(map))
        }) {
            out.insert(id, obj);
        }
    }
    json!({ "rows": Value::Object(out) })
}

fn list_targets(home: &Path) -> Result<Value, String> {
    let path = home.join("state_5.sqlite");
    if !path.is_file() {
        return Ok(json!({ "rows": [] }));
    }
    let db = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| "state database unavailable".to_string())?;
    let _ = db.busy_timeout(Duration::from_millis(100));
    let columns = read_columns(&db, "threads");
    let fields: Vec<&str> = [
        "id",
        "name",
        "title",
        "cwd",
        "source",
        "agent_nickname",
        "agent_role",
        "agent_path",
    ]
    .into_iter()
    .filter(|name| columns.contains(*name))
    .collect();
    if fields.is_empty() {
        return Ok(json!({ "rows": [] }));
    }
    let order = if columns.contains("updated_at_ms") {
        "updated_at_ms DESC"
    } else {
        "rowid DESC"
    };
    let sql = format!(
        "SELECT {} FROM threads WHERE archived=0 ORDER BY {order}",
        fields.join(",")
    );
    let mut stmt = db
        .prepare(&sql)
        .map_err(|_| "threads query failed".to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let mut map = Map::new();
            for (idx, field) in fields.iter().enumerate() {
                map.insert((*field).to_string(), value_from_ref(row.get_ref(idx)?));
            }
            Ok(Value::Object(map))
        })
        .map_err(|_| "threads query failed".to_string())?;
    let mut out = Vec::new();
    for item in rows {
        if let Ok(obj) = item {
            out.push(obj);
        }
    }
    Ok(json!({ "rows": out }))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let home = input
        .get("home")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing home".to_string())?;
    let home = Path::new(home);
    match input.get("mode").and_then(Value::as_str) {
        Some("timings") => Ok(timings(home)),
        Some("targets") => Ok(targets(home, input)),
        Some("list_targets") => list_targets(home),
        _ => Err("invalid codex_automations mode".into()),
    }
}
