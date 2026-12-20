//! Unread parent-notification projection, mirroring
//! `unreadParentNotifications`. Read-only: never consumes a receipt, writes
//! no row, and carries no completion/result/error payload.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

const SQL: &str = "\
SELECT r.id,r.taskId,t.name,r.resultVersion,\
 r.parentNotifiedAt,r.parentNotifiedVersion,\
 r.deliveredAt,r.deliveredVersion,\
 r.deliveryUncertainAt,r.deliveryUncertainVersion,r.completionState,r.rowid \
 FROM tasks t CROSS JOIN rounds r INDEXED BY rounds_unread_parent ON t.id=r.taskId \
 WHERE t.parentId=?1 AND r.notifyParent=1 \
   AND r.completion IS NOT NULL AND r.resultVersion IS NOT NULL \
   AND (r.parentConsumedAt IS NULL OR r.parentConsumedVersion IS NOT r.resultVersion) \
 ORDER BY r.rowid ASC LIMIT ?2";

fn stamped(stamp: &Option<String>, version: &Option<String>, result_version: &str) -> bool {
    matches!(stamp, Some(value) if !value.is_empty()) && version.as_deref() == Some(result_version)
}

// Older databases lack the short state projection. Fetch only the
// selected rows after sorting; large bodies must never enter SQLite's sorter.
pub(crate) fn completion_state(raw: &str, default: Option<&str>) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Legacy {
        state: Option<Value>,
    }
    let parsed: Legacy = serde_json::from_str(raw).ok()?;
    Some(match parsed.state {
        Some(Value::String(text)) if !text.is_empty() => text,
        Some(Value::Number(n)) if n.as_f64() != Some(0.0) => n.to_string(),
        Some(Value::Bool(true)) => "true".into(),
        _ => default?.to_owned(),
    })
}

// Fetch commands only after the bounded unread page has been selected.
// The gateway needs the first task title, never the original prompt.
pub fn read(db: &Connection, parent: &str, limit: i64) -> rusqlite::Result<Vec<Value>> {
    let capped = if limit == 0 { 20 } else { limit.clamp(1, 100) };
    let mut legacy = db.prepare("SELECT completion FROM rounds WHERE rowid=?")?;
    let mut first = db.prepare(
        "SELECT dispatchCommand FROM rounds WHERE taskId=?1 ORDER BY rowid ASC LIMIT 1",
    )?;
    let mut stmt = db.prepare(SQL)?;
    let mut rows = stmt.query(params![parent, capped])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let round_id: String = row.get(0)?;
        let task_id: String = row.get(1)?;
        let task_name: Option<String> = row.get(2)?;
        let version: String = row.get(3)?;
        let parent_notified_at: Option<String> = row.get(4)?;
        let parent_notified_version: Option<String> = row.get(5)?;
        let delivered_at: Option<String> = row.get(6)?;
        let delivered_version: Option<String> = row.get(7)?;
        let delivery_uncertain_at: Option<String> = row.get(8)?;
        let delivery_uncertain_version: Option<String> = row.get(9)?;
        let state = match row.get::<_, Option<String>>(10)? {
            Some(state) => state,
            None => {
                let found = legacy.query_row([row.get::<_, i64>(11)?], |r| {
                    Ok(r.get_ref(0)?
                        .as_str()
                        .ok()
                        .and_then(|raw| completion_state(raw, Some("completed"))))
                })?;
                let Some(state) = found else {
                    continue;
                };
                state
            }
        };
        let task_name = if task_name.as_deref().is_none_or(|s| s.trim().is_empty()) {
            let mut commands = first.query([&task_id])?;
            match commands.next()? {
                Some(command) => crate::huddle_mail::derived_from_command(command.get_ref(0)?.as_str().ok()),
                None => None,
            }
        } else {
            task_name
        };
        let notification_state = if stamped(&delivered_at, &delivered_version, &version) {
            "delivered"
        } else if stamped(
            &delivery_uncertain_at,
            &delivery_uncertain_version,
            &version,
        ) {
            "uncertain"
        } else if stamped(&parent_notified_at, &parent_notified_version, &version) {
            "queued"
        } else {
            "pending"
        };
        out.push(json!({
            "taskId": task_id,
            "roundId": round_id,
            "taskName": task_name,
            "state": state,
            "notificationState": notification_state,
            "version": version,
        }));
    }
    Ok(out)
}
