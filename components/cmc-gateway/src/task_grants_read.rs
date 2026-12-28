//! Read-only point and grant lookups for `crossHarnessTasks.ts`.
//! Uses dynamic column projection for `peer_grants` so migrated columns
//! (such as `directUntil`) are always preserved verbatim.

use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::time::Duration;

fn cell_to_json(cell: ValueRef<'_>) -> Value {
    match cell {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(v) => Value::from(v),
        ValueRef::Real(v) => serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
    }
}

fn row_to_object(row: &Row<'_>, col_names: &[String]) -> rusqlite::Result<Value> {
    let mut obj = Map::with_capacity(col_names.len());
    for (idx, name) in col_names.iter().enumerate() {
        obj.insert(name.clone(), cell_to_json(row.get_ref(idx)?));
    }
    Ok(Value::Object(obj))
}

fn open_ro(file: &str) -> Result<Option<Connection>, String> {
    if !Path::new(file).exists() {
        return Ok(None);
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(1500))
        .map_err(|e| e.to_string())?;
    Ok(Some(db))
}

fn query_grant_rows(db: &Connection, sql: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<Value>, String> {
    let mut stmt = db.prepare(sql).map_err(|e| e.to_string())?;
    let col_names: Vec<String> = stmt.column_names().map(str::to_owned).collect();
    let rows = stmt
        .query_map(args, |row| row_to_object(row, &col_names))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing tasks db file".to_string())?;
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing task_grants_read action".to_string())?;
    let Some(db) = open_ro(file)? else {
        return Ok(match action {
            "workflowRunClosed" => json!({"closed": false}),
            "workflowRunGeneration" => json!({"generation": Value::Null}),
            "verifyWorkflowCoordinator" => json!({"isChild": false, "owned": Value::Null, "otherOwner": Value::Null}),
            "listPeerGrants" | "grantsFor" | "batchMembers" | "visibleTasks" | "validMailClaimRows" | "externalMailPreviewRows" => json!({"rows": []}),
            "activeGrant" | "batchMemberByRound" | "batchBinding" | "workflowNodeTask" | "geminiPeerRow" | "subagentGuidance" | "directContactRow" => json!({"row": Value::Null}),
            "startupState" => json!({"settingsPayload": Value::Null, "piBackoff": [], "ecnu": Value::Null}),
            _ => return Err("invalid task_grants_read action".to_string()),
        });
    };
    match action {
        "workflowRunClosed" => {
            let run_id = input.get("runId").and_then(Value::as_str).ok_or_else(|| "missing runId".to_string())?;
            let closed_at: Option<Option<String>> = db
                .query_row("SELECT closedAt FROM workflow_runs WHERE runId=?1", params![run_id], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            let closed = closed_at.flatten().is_some_and(|s| !s.is_empty());
            Ok(json!({"closed": closed}))
        }
        "workflowRunGeneration" => {
            let run_id = input.get("runId").and_then(Value::as_str).ok_or_else(|| "missing runId".to_string())?;
            let generation: Option<i64> = match db.query_row(
                "SELECT generation FROM workflow_runs WHERE runId=?1",
                params![run_id],
                |r| r.get(0),
            ) {
                Ok(v) => Some(v),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(err) => return Err(err.to_string()),
            };
            Ok(json!({"generation": generation}))
        }
        "verifyWorkflowCoordinator" => {
            let workflow_id = input.get("workflowId").and_then(Value::as_str).ok_or_else(|| "missing workflowId".to_string())?;
            let thread_id = input.get("threadId").and_then(Value::as_str).ok_or_else(|| "missing threadId".to_string())?;
            let is_child: bool = db
                .query_row("SELECT 1 FROM tasks WHERE childId=?1 LIMIT 1", params![thread_id], |r| r.get::<_, i64>(0))
                .optional()
                .map_err(|e| e.to_string())?
                .is_some();
            if is_child {
                return Ok(json!({"isChild": true, "owned": Value::Null, "otherOwner": Value::Null}));
            }
            let owned = db
                .query_row(
                    "SELECT workflowId,threadId,projectPath FROM workflow_coordinators WHERE workflowId=?1",
                    params![workflow_id],
                    |r| {
                        Ok(json!({
                            "workflowId": r.get::<_, String>(0)?,
                            "threadId": r.get::<_, String>(1)?,
                            "projectPath": r.get::<_, String>(2)?,
                        }))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let other_owner: Option<String> = if owned.is_none() {
                db.query_row(
                    "SELECT workflowId FROM workflow_coordinators WHERE threadId=?1",
                    params![thread_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?
            } else {
                None
            };
            Ok(json!({"isChild": false, "owned": owned, "otherOwner": other_owner}))
        }
        "listPeerGrants" => {
            let rows = query_grant_rows(&db, "SELECT * FROM peer_grants ORDER BY createdAt DESC LIMIT 100", &[])?;
            Ok(json!({"rows": rows}))
        }
        "activeGrant" => {
            let id = input.get("id").and_then(Value::as_str).ok_or_else(|| "missing grant id".to_string())?;
            let mut rows = query_grant_rows(&db, "SELECT * FROM peer_grants WHERE id=?1 AND revokedAt IS NULL", &[&id])?;
            Ok(json!({"row": rows.pop()}))
        }
        "grantsFor" => {
            let task_id = input.get("taskId").and_then(Value::as_str).ok_or_else(|| "missing taskId".to_string())?;
            let rows = query_grant_rows(
                &db,
                "SELECT * FROM peer_grants WHERE revokedAt IS NULL AND (leftId=?1 OR rightId=?1) ORDER BY createdAt DESC",
                &[&task_id],
            )?;
            Ok(json!({"rows": rows}))
        }
        "batchMembers" => {
            let batch_id = input.get("batchId").and_then(Value::as_str).ok_or_else(|| "missing batchId".to_string())?;
            let rows = query_grant_rows(
                &db,
                "SELECT * FROM batch_members WHERE batchId=?1 ORDER BY ordinal",
                &[&batch_id],
            )?;
            Ok(json!({"rows": rows}))
        }
        "batchMemberByRound" => {
            let round_id = input.get("roundId").and_then(Value::as_str).ok_or_else(|| "missing roundId".to_string())?;
            let mut rows = query_grant_rows(
                &db,
                "SELECT * FROM batch_members WHERE roundId=?1",
                &[&round_id],
            )?;
            Ok(json!({"row": rows.pop()}))
        }
        "batchBinding" => {
            let batch_id = input.get("batchId").and_then(Value::as_str).ok_or_else(|| "missing batchId".to_string())?;
            let parent_id = input.get("parentId").and_then(Value::as_str).ok_or_else(|| "missing parentId".to_string())?;
            let key = input.get("key").and_then(Value::as_str).ok_or_else(|| "missing key".to_string())?;
            let task_id = input.get("taskId").and_then(Value::as_str);
            let row = db
                .query_row(
                    "SELECT m.taskId,m.roundId FROM batch_members m \
                     JOIN batches b ON b.id=m.batchId AND b.parentId=m.parentId \
                     WHERE m.batchId=?1 AND m.parentId=?2 AND (m.key=?3 OR m.taskId=?4) \
                     ORDER BY CASE WHEN m.key=?3 THEN 0 ELSE 1 END,m.ordinal LIMIT 1",
                    params![batch_id, parent_id, key, task_id],
                    |r| Ok(json!({"taskId": r.get::<_, String>(0)?, "roundId": r.get::<_, String>(1)?})),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(json!({"row": row}))
        }
        "workflowNodeTask" => {
            let run_id = input.get("runId").and_then(Value::as_str).ok_or_else(|| "missing runId".to_string())?;
            let node_id = input.get("nodeId").and_then(Value::as_str).ok_or_else(|| "missing nodeId".to_string())?;
            let mut rows = query_grant_rows(
                &db,
                "SELECT * FROM tasks WHERE workflowRunId=?1 AND workflowNodeId=?2 ORDER BY rowid DESC LIMIT 1",
                &[&run_id, &node_id],
            )?;
            Ok(json!({"row": rows.pop()}))
        }
        "geminiPeerRow" => {
            let round_id = input.get("roundId").and_then(Value::as_str).ok_or_else(|| "missing roundId".to_string())?;
            let mut rows = query_grant_rows(
                &db,
                "SELECT * FROM gemini_peer_messages WHERE direction='inbound' AND roundId=?1",
                &[&round_id],
            )?;
            Ok(json!({"row": rows.pop()}))
        }
        "subagentGuidance" => {
            let task_id = input.get("taskId").and_then(Value::as_str).ok_or_else(|| "missing taskId".to_string())?;
            let id = input.get("id").and_then(Value::as_str).ok_or_else(|| "missing guidance id".to_string())?;
            let row = db
                .query_row(
                    "SELECT digest,delivery FROM subagent_guidance WHERE taskId=?1 AND id=?2",
                    params![task_id, id],
                    |r| Ok(json!({"digest": r.get::<_, String>(0)?, "delivery": r.get::<_, String>(1)?})),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(json!({"row": row}))
        }
        "startupState" => {
            let settings_payload: Option<String> = db
                .query_row("SELECT payload FROM huddle_settings WHERE id=1", [], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            let pi_backoff = query_grant_rows(&db, "SELECT * FROM pi_dispatch_backoff", &[])?;
            let ecnu = db
                .query_row(
                    "SELECT failedAt,recoveredAt FROM ecnu_dispatch_state WHERE id=1",
                    [],
                    |r| Ok(json!({"failedAt": r.get::<_, i64>(0)?, "recoveredAt": r.get::<_, i64>(1)?})),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(json!({"settingsPayload": settings_payload, "piBackoff": pi_backoff, "ecnu": ecnu}))
        }
        "directContactRow" => {
            let left_id = input.get("leftId").and_then(Value::as_str).ok_or_else(|| "missing leftId".to_string())?;
            let right_id = input.get("rightId").and_then(Value::as_str).ok_or_else(|| "missing rightId".to_string())?;
            let mut rows = query_grant_rows(
                &db,
                "SELECT * FROM peer_grants WHERE leftId=?1 AND rightId=?2 ORDER BY rowid DESC LIMIT 1",
                &[&left_id, &right_id],
            )?;
            Ok(json!({"row": rows.pop()}))
        }
        "visibleTasks" => {
            let rows = match input.get("owned").and_then(Value::as_array) {
                Some(list) => {
                    let json_list = serde_json::to_string(list).map_err(|e| e.to_string())?;
                    query_grant_rows(
                        &db,
                        "SELECT id,childId FROM tasks WHERE hidden=0 AND childId IN (SELECT value FROM json_each(?1))",
                        &[&json_list],
                    )?
                }
                None => query_grant_rows(
                    &db,
                    "SELECT id,childId FROM tasks WHERE hidden=0 AND childId IS NOT NULL",
                    &[],
                )?,
            };
            Ok(json!({"rows": rows}))
        }
        "validMailClaimRows" => {
            let child_id = input.get("childId").and_then(Value::as_str).ok_or_else(|| "missing childId".to_string())?;
            let claim = input.get("claim").and_then(Value::as_str).ok_or_else(|| "missing claim".to_string())?;
            let now = input.get("now").and_then(Value::as_str).ok_or_else(|| "missing now".to_string())?;
            let rows = query_grant_rows(
                &db,
                "SELECT senderTaskId,senderChildId,targetTaskId,targetChildId,parentId,projectPath,grantId \
                 FROM peer_messages WHERE targetChildId=?1 AND hintClaim=?2 \
                 AND hintUntil>?3 AND state='inboxed' \
                 AND (wokenAt IS NULL OR (kind='ask' AND ackPolicy IS NOT NULL AND remindedAt IS NULL)) \
                 AND readAt IS NULL AND (expiresAt IS NULL OR expiresAt>?3)",
                &[&child_id, &claim, &now],
            )?;
            Ok(json!({"rows": rows}))
        }
        "externalMailPreviewRows" => {
            let rows = query_grant_rows(
                &db,
                "SELECT id,senderTaskId,senderChildId,targetChildId,projectPath,substr(text,1,340) AS text,state \
                 FROM peer_messages WHERE senderTaskId GLOB 'gemini-remote:*' OR targetTaskId GLOB 'gemini-remote:*' \
                 ORDER BY createdAt DESC,rowid DESC LIMIT 60",
                &[],
            )?;
            Ok(json!({"rows": rows}))
        }
        _ => Err("invalid task_grants_read action".to_string()),
    }
}
