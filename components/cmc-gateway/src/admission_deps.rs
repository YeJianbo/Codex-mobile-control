//! Final dependency admission for one queued batch member.
//! The caller owns the write transaction and has already validated the
//! full graph; this re-reads the pinned member row inside that transaction
//! and checks every resolved predecessor round is completed. A missing
//! member, a batch/dependsOn mismatch, or a damaged dependsOn payload is
//! not ready; NULL, empty string and [] mean no dependencies.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

pub fn ready(
    db: &Connection,
    round_id: &str,
    batch_id: &str,
    expected: Option<&str>,
) -> Result<bool, String> {
    let member = db
        .query_row(
            "SELECT batchId,dependsOn FROM batch_members WHERE roundId=?1",
            params![round_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((stored_batch_id, stored_depends_on)) = member else {
        return Ok(false);
    };
    if stored_batch_id != batch_id || stored_depends_on.as_deref() != expected {
        return Ok(false);
    }
    let Some(raw) = stored_depends_on.as_deref().filter(|text| !text.is_empty()) else {
        return Ok(true);
    };
    let Ok(Value::Array(deps)) = serde_json::from_str::<Value>(raw) else {
        return Ok(false);
    };
    if deps.is_empty() {
        return Ok(true);
    }
    let mut ids = Vec::with_capacity(deps.len());
    for dep in &deps {
        let Some(object) = dep.as_object() else {
            return Ok(false);
        };
        let task_id = object
            .get("taskId")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty());
        let dep_round_id = object
            .get("roundId")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty());
        let (Some(_task_id), Some(dep_round_id)) = (task_id, dep_round_id) else {
            return Ok(false);
        };
        ids.push(dep_round_id);
    }
    let statuses = crate::promotion_deps::read(db, &ids)?;
    Ok(ids
        .iter()
        .all(|id| statuses.get(*id).map(|status| status.as_str()) == Some("completed")))
}
