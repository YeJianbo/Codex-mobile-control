//! Concurrency pool snapshot migrated from crossHarnessTasks
//! activeTaskRefs/queuedTaskRefs and concurrencyScheduler buildConcurrencyStatus.
//! Runs inside the caller's open transaction; policy and sampledAt are added by
//! the caller and queue rows stream one object per emitted chunk.

use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::task_tally::Tally;

pub fn run(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let mut active_tally = Tally::new(&input["sharedGroups"]);
    let mut active_count: usize = 0;
    {
        let mut stmt = db
            .prepare(
                "SELECT t.parentId,t.model FROM directory_claims c JOIN tasks t ON t.id=c.taskId",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let parent_id: String = row.get(0).map_err(|e| e.to_string())?;
            let model: String = row.get(1).map_err(|e| e.to_string())?;
            let _ = active_tally.add(&parent_id, &model);
            active_count += 1;
        }
    }
    let active = active_tally.finish();

    let mut queued_tally = Tally::new(&input["sharedGroups"]);
    let mut queued_count: usize = 0;
    {
        let mut stmt = db
            .prepare(
                "SELECT r.id,r.taskId,t.parentId,t.model,r.queueReason,r.queuedAt \
                 FROM rounds r JOIN tasks t ON t.id=r.taskId \
                 WHERE r.queueState='queued' ORDER BY r.rowid",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let round_id: String = row.get(0).map_err(|e| e.to_string())?;
            let task_id: String = row.get(1).map_err(|e| e.to_string())?;
            let parent_id: String = row.get(2).map_err(|e| e.to_string())?;
            let model: String = row.get(3).map_err(|e| e.to_string())?;
            let queue_reason: Option<String> = row.get(4).map_err(|e| e.to_string())?;
            let queued_at: Option<String> = row.get(5).map_err(|e| e.to_string())?;
            let harness = queued_tally.add(&parent_id, &model);
            queued_count += 1;
            let mut record = Map::new();
            if !task_id.is_empty() {
                record.insert("taskId".to_string(), Value::String(task_id));
            }
            if !round_id.is_empty() {
                record.insert("roundId".to_string(), Value::String(round_id));
            }
            record.insert("parentId".to_string(), Value::String(parent_id));
            record.insert("model".to_string(), Value::String(model));
            record.insert("harness".to_string(), Value::String(harness));
            record.insert(
                "queueReason".to_string(),
                queue_reason.map(Value::String).unwrap_or(Value::Null),
            );
            record.insert("queuePosition".to_string(), json!(queued_count));
            record.insert(
                "queuedAt".to_string(),
                queued_at.map(Value::String).unwrap_or(Value::Null),
            );
            emit(Value::Object(record))?;
        }
    }
    let queued = queued_tally.finish();

    Ok(json!({
        "activeCount": active_count,
        "queuedCount": queued_count,
        "active": active,
        "queued": queued,
    }))
}
