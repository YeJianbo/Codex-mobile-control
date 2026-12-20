//! Compare one snapshot before taking the writer lock. Apply changes in input
//! order, keeping the first parent even if another writer won the race.
use rusqlite::{params_from_iter, Connection, OpenFlags, TransactionBehavior};
use serde_json::{json, Value};
use std::time::Duration;

pub fn write(input: Value) -> rusqlite::Result<Value> {
    match write_inner(input) {
        Err(err) if super::is_busy(&err) => Ok(json!({"status":"busy"})),
        result => result,
    }
}

fn write_inner(mut input: Value) -> rusqlite::Result<Value> {
    let rows: Vec<[String; 4]> = serde_json::from_value(input["rows"].take())
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let file = input["file"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    let mut changed = Vec::new();
    {
        let snapshot = db.transaction()?;
        let mut unchanged = snapshot.prepare(
            "SELECT 1 FROM session_usage_relations WHERE thread_id=?
             AND (parent_id<>? OR (name=? AND agent=?))",
        )?;
        for row in rows {
            let [id, parent, _, _] = &row;
            if id.is_empty() || parent.is_empty() || id == parent {
                continue;
            }
            if !unchanged.exists(params_from_iter(&row))? {
                changed.push(row);
            }
        }
    }
    if changed.is_empty() {
        return Ok(json!({"status": "ok", "changed": 0}));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut applied = 0usize;
    {
        let mut insert = tx.prepare(
            "INSERT INTO session_usage_relations(thread_id,parent_id,name,agent) VALUES(?,?,?,?)
             ON CONFLICT(thread_id) DO UPDATE SET name=excluded.name,agent=excluded.agent
             WHERE parent_id=excluded.parent_id AND (name<>excluded.name OR agent<>excluded.agent)",
        )?;
        for row in changed {
            applied += insert.execute(params_from_iter(&row))?;
        }
    }
    tx.commit()?;
    Ok(json!({"status": "ok", "changed": applied}))
}
