//! Automatic-dispatch metric rows, migrated from `automaticDispatchMetrics`
//! in server/src/services/crossHarnessTasks.ts: one emitted object per
//! (model, dispatchReason) group, ordered by assigned descending. The
//! caller sums the groups and reads ECNU quota separately.
//! A malformed stored `dispatchCommand` falls back to `t.model` (via the
//! `json_valid` guard) instead of failing the whole `json_extract` scan.

use rusqlite::{params_from_iter, types::Value as SqlValue};
use serde_json::{json, Value};

/// Top-level optional id filter. Missing, null and empty values add no
/// condition, mirroring the TS `if (value)` guard; any supplied filters
/// are ANDed together by the caller.
fn optional_filter<'a>(input: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(format!("invalid {key}")),
    }
}

pub fn run(
    db: &rusqlite::Connection,
    input: &serde_json::Value,
    emit: &mut dyn FnMut(serde_json::Value) -> Result<(), String>,
) -> Result<(), String> {
    let parent_id = optional_filter(input, "parentId")?;
    let task_id = optional_filter(input, "taskId")?;
    let batch_id = optional_filter(input, "batchId")?;

    let mut conditions = vec!["r.dispatchReason IS NOT NULL".to_string()];
    let mut params: Vec<SqlValue> = Vec::new();
    for (column, value) in [
        ("t.parentId", parent_id),
        ("r.taskId", task_id),
        ("r.batchId", batch_id),
    ] {
        if let Some(value) = value {
            conditions.push(format!("{column}=?"));
            params.push(SqlValue::Text(value.to_string()));
        }
    }
    let sql = format!(
        "SELECT COALESCE(CAST(CASE WHEN json_valid(r.dispatchCommand) \
         THEN json_extract(r.dispatchCommand,'$.model') END AS TEXT),t.model) AS model,\
         r.dispatchReason AS reason,COUNT(*) AS assigned,\
         SUM(CASE WHEN r.dispatchOutcome='completed' THEN 1 ELSE 0 END) AS completed,\
         SUM(CASE WHEN r.dispatchOutcome='failed' THEN 1 ELSE 0 END) AS failed,\
         COUNT(*) FILTER (WHERE r.queueState='queued') AS queued,\
         COUNT(*) FILTER (WHERE r.queueState='cancelled') AS cancelled,\
         COUNT(*) FILTER (WHERE r.dispatchOutcome='interrupted' AND r.queueState IS NOT 'cancelled') AS interrupted,\
         COUNT(r.dispatchTokens) AS measured,SUM(r.dispatchTokens) AS tokens \
         FROM rounds r JOIN tasks t ON t.id=r.taskId WHERE {} \
         GROUP BY 1,r.dispatchReason ORDER BY assigned DESC",
        conditions.join(" AND ")
    );
    let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(params))
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        emit(json!({
            "model": row.get::<_, Option<String>>(0).map_err(|e| e.to_string())?,
            "reason": row.get::<_, Option<String>>(1).map_err(|e| e.to_string())?,
            "assigned": row.get::<_, i64>(2).map_err(|e| e.to_string())?,
            "completed": row.get::<_, i64>(3).map_err(|e| e.to_string())?,
            "failed": row.get::<_, i64>(4).map_err(|e| e.to_string())?,
            "queued": row.get::<_, i64>(5).map_err(|e| e.to_string())?,
            "cancelled": row.get::<_, i64>(6).map_err(|e| e.to_string())?,
            "interrupted": row.get::<_, i64>(7).map_err(|e| e.to_string())?,
            "measured": row.get::<_, i64>(8).map_err(|e| e.to_string())?,
            "tokens": row.get::<_, Option<i64>>(9).map_err(|e| e.to_string())?,
        }))?;
    }
    Ok(())
}
