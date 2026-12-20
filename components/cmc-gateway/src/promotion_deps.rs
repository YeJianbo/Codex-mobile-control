//! Pinned predecessor round statuses for promotion admission.
//! Mirrors crossHarnessTasks.ts roundDagStatus in one batched read. Only the
//! round id, queue/local state and completion state leave SQLite; receipt,
//! result and command bodies never enter Rust.

use rusqlite::{params, Connection};
use std::collections::HashMap;

fn terminal(state: &str) -> bool {
    matches!(
        state,
        "completed" | "failed" | "interrupted" | "cancelled" | "skipped"
    )
}

pub fn read(db: &Connection, ids: &[&str]) -> Result<HashMap<String, String>, String> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let keys = serde_json::to_string(ids).map_err(|error| error.to_string())?;
    // json_valid gates the nested extraction so malformed completion text
    // yields NULL and falls through to localState in the Rust priority chain.
    let sql = "SELECT id,queueState,localState,\
        CASE WHEN json_valid(completion) THEN \
          CASE WHEN json_type(completion,'$.state')='text' \
            THEN CAST(json_extract(completion,'$.state') AS TEXT) END \
        END \
        FROM rounds WHERE id IN (SELECT value FROM json_each(?1))";
    let mut stmt = db.prepare(sql).map_err(|error| error.to_string())?;
    let mut rows = stmt
        .query(params![keys])
        .map_err(|error| error.to_string())?;
    let mut statuses = HashMap::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let id: String = row.get(0).map_err(|error| error.to_string())?;
        let queue_state: Option<String> = row.get(1).map_err(|error| error.to_string())?;
        let local_state: Option<String> = row.get(2).map_err(|error| error.to_string())?;
        let completion_state: Option<String> = row.get(3).map_err(|error| error.to_string())?;
        let status = if queue_state.as_deref() == Some("cancelled")
            || local_state.as_deref() == Some("cancelled")
        {
            "cancelled"
        } else if queue_state.as_deref() == Some("queued") {
            "pending"
        } else if let Some(state) = completion_state.as_deref().filter(|s| terminal(s)) {
            state
        } else if let Some(state) = local_state.as_deref().filter(|s| terminal(s)) {
            state
        } else {
            "running"
        };
        statuses.insert(id, status.to_string());
    }
    Ok(statuses)
}
