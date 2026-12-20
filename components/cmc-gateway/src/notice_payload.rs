//! Rebuild the parent notice for one already-selected single or 'each'
//! callback round. Mirrors the TS pendingNotificationSql gate so a
//! superseded, consumed, delivered, uncertain or already-notified round
//! is never replayed.

use crate::notice_scan::PENDING_NOTIFICATION_SQL;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub fn read(
    db: &Connection,
    round: &str,
    task: &str,
    parent: &str,
    version: &str,
) -> rusqlite::Result<Value> {
    let row = db
        .query_row(
            &format!(
                "SELECT r.completion,t.childId,t.model,t.name
               FROM rounds r JOIN tasks t ON t.id=r.taskId
              WHERE r.id=?1 AND r.taskId=?2 AND t.parentId=?3 AND r.resultVersion=?4
                AND t.hidden=0 AND {PENDING_NOTIFICATION_SQL}
                AND r.rowid=(SELECT max(newer.rowid) FROM rounds newer WHERE newer.taskId=r.taskId)
                AND r.completion IS NOT NULL"
            ),
            params![round, task, parent, version],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((Some(raw), child_id, model, name)) = row else {
        return Ok(Value::Null);
    };
    let completion: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => return Ok(Value::Null),
    };
    let field = |key: &str, expected: &str| match completion.get(key) {
        None | Some(Value::Null) => true,
        Some(Value::String(actual)) => actual == expected,
        Some(_) => false,
    };
    if !field("version", version)
        || !field("roundId", round)
        || !field("taskId", task)
        || !field("parentId", parent)
    {
        return Ok(Value::Null);
    }
    let Some(state) = completion.get("state").and_then(Value::as_str) else {
        return Ok(Value::Null);
    };
    let result = match completion.get("result") {
        None | Some(Value::Null) => "",
        Some(Value::String(text)) => text.as_str(),
        Some(_) => return Ok(Value::Null),
    };
    let error = match completion.get("error") {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(text)) => Value::String(text.clone()),
        Some(_) => return Ok(Value::Null),
    };
    Ok(json!({
        "id": round,
        "taskId": task,
        "parentId": parent,
        "childId": child_id,
        "model": model,
        "name": name,
        "state": state,
        "result": result,
        "error": error,
    }))
}
