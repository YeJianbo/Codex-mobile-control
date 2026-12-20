//! Queue snapshot fields for a page of queued/cancelled rounds.
//! Mirrors crossHarnessTasks.ts inspect (queued/cancelled branch) and
//! batchMemberDeps. Reads only rounds queue metadata and batch_members:
//! no prompt body and no dispatchCommand.

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const MAX_ROUNDS: usize = 128;

struct RoundRow {
    id: String,
    queued: bool,
    queue_reason: Option<String>,
    queued_at: Option<String>,
    created_at: String,
    batch_id: Option<String>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

// Mirror batchMemberDeps followed by dep.key??dep.taskId: invalid JSON or a
// non-array yields []; an entry needs string taskId and roundId, and a string
// key wins even when empty, otherwise taskId is projected.
fn project_depends_on(raw: Option<&str>) -> Vec<Value> {
    let Some(text) = raw.filter(|text| !text.is_empty()) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(entries) = parsed.as_array() else {
        return Vec::new();
    };
    let mut deps = Vec::new();
    for entry in entries {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let Some(task_id) = object.get("taskId").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(object.get("roundId"), Some(Value::String(_))) {
            continue;
        }
        let key = object.get("key").and_then(Value::as_str);
        deps.push(Value::String(key.unwrap_or(task_id).to_string()));
    }
    deps
}

pub fn read(db: &Connection, round_ids: &[&str]) -> Result<HashMap<String, Value>, String> {
    if round_ids.len() > MAX_ROUNDS {
        return Err("invalid round ids".into());
    }
    if round_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let keys = serde_json::to_string(round_ids).map_err(|e| e.to_string())?;

    let mut requested: Vec<RoundRow> = Vec::new();
    {
        let mut stmt = db
            .prepare(
                "SELECT id,queueState,queueReason,queuedAt,createdAt,batchId FROM rounds \
                 WHERE id IN (SELECT value FROM json_each(?1)) \
                 AND queueState IN ('queued','cancelled')",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![keys]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let state: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            requested.push(RoundRow {
                id: row.get(0).map_err(|e| e.to_string())?,
                queued: state.as_deref() == Some("queued"),
                queue_reason: row.get(2).map_err(|e| e.to_string())?,
                queued_at: row.get(3).map_err(|e| e.to_string())?,
                created_at: row.get(4).map_err(|e| e.to_string())?,
                batch_id: row.get(5).map_err(|e| e.to_string())?,
            });
        }
    }

    // One global scan per page: positions count every queued round by rowid
    // across all parents, including hidden tasks. Cancelled rounds have none.
    let queued_ids: HashSet<&str> = requested
        .iter()
        .filter(|row| row.queued)
        .map(|row| row.id.as_str())
        .collect();
    let mut positions: HashMap<String, i64> = HashMap::new();
    if !queued_ids.is_empty() {
        let mut remaining = queued_ids.len();
        let mut stmt = db
            .prepare("SELECT id FROM rounds WHERE queueState='queued' ORDER BY rowid")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut position: i64 = 0;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            position += 1;
            let id: String = row.get(0).map_err(|e| e.to_string())?;
            if queued_ids.contains(id.as_str()) {
                positions.insert(id, position);
                remaining -= 1;
                if remaining == 0 {
                    break;
                }
            }
        }
    }

    let mut members: HashMap<String, (Option<String>, Vec<Value>, Option<String>)> = HashMap::new();
    if !requested.is_empty() {
        let found_ids: Vec<&str> = requested.iter().map(|row| row.id.as_str()).collect();
        let found_keys = serde_json::to_string(&found_ids).map_err(|e| e.to_string())?;
        let mut stmt = db
            .prepare(
                "SELECT roundId,key,dependsOn,afterTaskId FROM batch_members \
                 WHERE roundId IN (SELECT value FROM json_each(?1))",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![found_keys]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let round_id: String = row.get(0).map_err(|e| e.to_string())?;
            let key: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            let depends_on: Option<String> = row.get(2).map_err(|e| e.to_string())?;
            let after_task_id: Option<String> = row.get(3).map_err(|e| e.to_string())?;
            members.insert(
                round_id,
                (
                    non_empty(key),
                    project_depends_on(depends_on.as_deref()),
                    non_empty(after_task_id),
                ),
            );
        }
    }

    let mut result = HashMap::with_capacity(requested.len());
    for row in requested {
        let id = row.id;
        let (key, depends_on, after_task_id) =
            members.remove(&id).unwrap_or((None, Vec::new(), None));
        let queue_position = if row.queued {
            positions
                .get(&id)
                .map(|position| Value::from(*position))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let queue_reason = non_empty(row.queue_reason)
            .map(Value::String)
            .unwrap_or(Value::Null);
        let queued_at = non_empty(row.queued_at).unwrap_or(row.created_at);
        let batch_id = non_empty(row.batch_id)
            .map(Value::String)
            .unwrap_or(Value::Null);
        result.insert(
            id,
            json!({
                "queuePosition": queue_position,
                "queueReason": queue_reason,
                "queuedAt": queued_at,
                "batchId": batch_id,
                "key": key.map(Value::String).unwrap_or(Value::Null),
                "dependsOn": depends_on,
                "afterTaskId": after_task_id.map(Value::String).unwrap_or(Value::Null),
            }),
        );
    }
    Ok(result)
}
