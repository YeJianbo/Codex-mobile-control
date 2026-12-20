//! Queue and directory-occupancy rows for rust-side promotion admission.
//! Mirrors crossHarnessTasks activeTaskRefs/queuedTaskRefs without filtering
//! hidden tasks and without reading commands, receipts or message bodies.

use rusqlite::Connection;
use serde_json::{json, Value};

pub fn active(db: &Connection) -> Result<Vec<Value>, String> {
    let mut active = Vec::new();
    let mut stmt = db
        .prepare(
            "SELECT t.id,t.parentId,t.model,t.childId \
             FROM directory_claims c JOIN tasks t ON t.id=c.taskId",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        active.push(json!({
            "taskId": row.get::<_, String>(0).map_err(|e| e.to_string())?,
            "parentId": row.get::<_, String>(1).map_err(|e| e.to_string())?,
            "model": row.get::<_, String>(2).map_err(|e| e.to_string())?,
            "childId": row.get::<_, Option<String>>(3).map_err(|e| e.to_string())?,
        }));
    }
    Ok(active)
}
