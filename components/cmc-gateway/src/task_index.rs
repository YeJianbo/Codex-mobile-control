//! Task list reads migrated from crossHarnessTasks listPage/overview/remoteMcpTasks.
//! Limits already include the caller's extra probe row; SQLite errors propagate.

use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, types::ValueRef, Connection,
    OptionalExtension,
};
use serde_json::{json, Map, Number, Value};

pub fn run(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    match input.get("scope").and_then(Value::as_str) {
        Some("parent") => parent(db, input, emit),
        Some("overview") => overview(db, input, emit),
        Some("remote") => remote(db, input, emit),
        Some("links") => links(db, emit),
        Some("dispatch") if input.get("promotionToken").is_some() => promoted_dispatch(db, input, emit),
        Some("inspect" | "dispatch") => crate::task_listing::inspect(db, input, emit),
        Some("submission") => submission(db, input, emit),
        Some("active") => {
            for row in crate::promotion_rows::active(db)? {
                emit(row)?;
            }
            Ok(())
        }
        Some("descendants") => descendants(db, input, emit),
        Some("pending_stops") => pending_stops(db, emit),
        Some("stop") => stop_snapshot(db, input, emit),
        Some("batch_bindings") => batch_bindings(db, input, emit),
        Some("dag_polls") => dag_polls(db, input, emit),
        Some("batch_dispatch") => match input.get("conflict") {
            Some(conflict) => batch_lease_notice(db, input, conflict, emit),
            None => batch_dispatch(db, input, emit),
        },
        Some("batch_preview") => batch_preview(db, input, emit),
        Some("acceptance") => acceptance(db, input, emit),
        Some("visible") => {
            let ids = input["ids"].as_array().ok_or("missing task ids")?;
            let mut stmt = db.prepare("SELECT id,parentId FROM tasks WHERE hidden=0 AND id IN (SELECT value FROM json_each(?1))").map_err(|e| e.to_string())?;
            let mut rows = stmt
                .query([serde_json::to_string(ids).map_err(|e| e.to_string())?])
                .map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let id: String = row.get(0).map_err(|e| e.to_string())?;
                let parent: String = row.get(1).map_err(|e| e.to_string())?;
                emit(json!([id, parent]))?;
            }
            Ok(())
        }
        _ => Err("scope 无效".to_string()),
    }
}

// Acceptance hints compare only the two preceding rounds. Extract just each
// persisted completion result so a large receipt body never crosses the reader.
fn acceptance(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let task_id = input["taskId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("missing task id")?;
    let round_id = input["roundId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("missing round id")?;
    let mut stmt = db
        .prepare(
            "SELECT CASE WHEN json_valid(completion)
                         THEN CASE WHEN json_type(completion,'$.result')='text'
                                   THEN json_extract(completion,'$.result') END END AS result
               FROM rounds
              WHERE taskId=?1
                AND rowid<(SELECT rowid FROM rounds WHERE taskId=?1 AND id=?2)
              ORDER BY rowid DESC LIMIT 2",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![task_id, round_id])
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let result: Option<String> = row.get(0).map_err(|e| e.to_string())?;
        emit(json!({"result": result}))?;
    }
    Ok(())
}

// Idempotent retries and reply loss only need ownership and launch state.
// Return a slot even for a missing round, preserving submission order.
fn submission(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    if let Some(client) = input["clientRequestId"].as_str() {
        let parent = input["parentId"].as_str().ok_or("missing parentId")?;
        let batch = db.query_row(
            "SELECT id,fingerprint,delivery FROM batches WHERE parentId=? AND clientRequestId=?",
            params![parent, client],
            |r| Ok(json!({
                "id":r.get::<_,String>(0)?,
                "fingerprint":r.get::<_,String>(1)?,
                "delivery":r.get::<_,String>(2)?
            })),
        ).optional().map_err(|e| e.to_string())?;
        return emit(batch.unwrap_or(Value::Null));
    }
    let ids = input["roundIds"].as_array().ok_or("missing roundIds")?;
    let recover = input["recover"] == true;
    let mut stmt = db.prepare(
        "SELECT taskId,requestId,fingerprint,queueState,queueReason,
                CASE WHEN ?2 THEN (coalesce(queueState,'')<>'' OR coalesce(promotionToken,'')<>''
                    OR coalesce(localState,'')<>'' OR coalesce(completion,'')<>'') ELSE 0 END
           FROM rounds WHERE id=?1",
    ).map_err(|e| e.to_string())?;
    for id in ids {
        let id = id.as_str().ok_or("invalid roundId")?;
        let row = stmt.query_row(params![id, recover], |r| Ok(json!({
            "taskId":r.get::<_,String>(0)?,
            "requestId":r.get::<_,String>(1)?,
            "fingerprint":r.get::<_,String>(2)?,
            "queueState":r.get::<_,Option<String>>(3)?,
            "queueReason":r.get::<_,Option<String>>(4)?,
            "held":r.get::<_,bool>(5)?
        }))).optional().map_err(|e| e.to_string())?;
        emit(row.unwrap_or(Value::Null))?;
    }
    Ok(())
}

// After admission, read the command and the dispatch identity from one
// snapshot. A stop or a new promotion can invalidate the token in flight.
// Never copy a rejected round's prompt or completion into the response.
fn promoted_dispatch(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let field = |name: &str| {
        input[name].as_str().filter(|v| !v.is_empty()).ok_or("missing promotion identity")
    };
    let (task, round, request, token) = (
        field("taskId")?, field("roundId")?, field("requestId")?, field("promotionToken")?,
    );
    let owned = db.query_row(
        "SELECT dispatchCommand,dispatchAuth,admittedAt FROM rounds r
          WHERE id=?1 AND taskId=?2 AND requestId=?3 AND promotionToken=?4
            AND queueState IS NULL AND completion IS NULL AND localState IS NULL AND localError IS NULL
            AND rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=?2)",
        params![round, task, request, token],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, Option<i64>>(2)?)),
    ).optional().map_err(|e| e.to_string())?;
    let Some((raw, auth, admitted_at)) = owned else {
        let cancelled = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM rounds WHERE id=?1 AND taskId=?2 AND requestId=?3 AND queueState='cancelled')",
            params![round, task, request],
            |row| row.get::<_, bool>(0),
        ).map_err(|e| e.to_string())?;
        return emit(json!({"promotion": if cancelled { "cancelled" } else { "stale" }}));
    };
    let mut command: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if command["requestId"] != request || !command["text"].is_string() {
        return Err("invalid promoted command".into());
    }
    crate::task_listing::inspect(db, input, &mut |mut row| {
        if row["latest"]["id"] != round || row["latest"]["requestId"] != request {
            return emit(json!({"promotion":"stale"}));
        }
        row["promotion"] = json!("owned");
        row["command"] = command.take();
        row["dispatchAuth"] = json!(auth);
        row["admittedAt"] = json!(admitted_at);
        emit(row)
    })
}

// The caller opens one read transaction for all nodes. Preserve input order,
// including misses, and prefer the frozen key over the legacy task id.
fn batch_bindings(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let items = input["items"].as_array().ok_or("missing batch bindings")?;
    let mut stmt = db
        .prepare(
            "SELECT m.taskId,m.roundId FROM batch_members m
             JOIN batches b ON b.id=m.batchId AND b.parentId=m.parentId
             WHERE m.batchId=?1 AND m.parentId=?2 AND (m.key=?3 OR m.taskId=?4)
             ORDER BY CASE WHEN m.key=?3 THEN 0 ELSE 1 END,m.ordinal LIMIT 1",
        )
        .map_err(|e| e.to_string())?;
    for item in items {
        let batch = item["batchId"].as_str().ok_or("missing batchId")?;
        let parent = item["parentId"].as_str().ok_or("missing parentId")?;
        let key = item["key"].as_str().ok_or("missing key")?;
        let binding = stmt
            .query_row(params![batch, parent, key, item["taskId"].as_str()], |row| {
                let task: String = row.get(0)?;
                let round: String = row.get(1)?;
                Ok(json!({"taskId":task,"roundId":round}))
            })
            .optional()
            .map_err(|e| e.to_string())?;
        emit(binding.unwrap_or(Value::Null))?;
    }
    Ok(())
}

// One extra Unicode scalar lets the host distinguish an exact fit from
// truncation; these match pollText in workflowDagStudio.ts.
const DAG_POLL_RESULT_LIMIT: usize = 4001;
const DAG_POLL_ERROR_LIMIT: usize = 1001;
const DAG_POLL_QUEUE_LIMIT: usize = 201;

fn truncate_scalars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

// DAG polling reads only a compact projection of a frozen round when its
// persisted state is unambiguous without live evidence: the latest round,
// either queued/cancelled, or a persisted terminal completion with no
// recovery/native/dispatch ambiguity. Everything else emits null so the host
// falls back to authoritative inspect (running, approvals, recovery, errors).
fn dag_polls(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let items = input["items"].as_array().ok_or("missing dag polls")?;
    if items.len() > 256 {
        return Err("invalid dag polls".to_string());
    }
    let mut stmt = db
        .prepare(
            "SELECT r.taskId,r.requestId,r.queueState,r.queueReason,r.localError,r.localState,\n                    r.completion,r.resultVersion,t.parentId,t.writablePaths,t.execution,t.childId,\n                    EXISTS(SELECT 1 FROM rounds later WHERE later.taskId=r.taskId AND later.rowid > r.rowid)\n               FROM rounds r JOIN tasks t ON t.id=r.taskId\n              WHERE r.id=?1 AND r.taskId=?2",
        )
        .map_err(|e| e.to_string())?;
    for item in items {
        let task_id = item["taskId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("invalid taskId")?;
        let round_id = item["roundId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("invalid roundId")?;
        let parent_id = item["parentId"].as_str().filter(|id| !id.is_empty());
        let row = stmt
            .query_row(params![round_id, task_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, String>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, Option<String>>(10)?,
                    row.get::<_, Option<String>>(11)?,
                    row.get::<_, i64>(12)?,
                ))
            })
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((
            task,
            request,
            queue_state,
            queue_reason,
            local_error,
            local_state,
            completion,
            result_version,
            parent,
            writable,
            execution,
            child,
            has_later,
        )) = row
        else {
            emit(Value::Null)?;
            continue;
        };
        if parent_id.is_some_and(|expected| expected != parent.as_str()) || has_later != 0 {
            emit(Value::Null)?;
            continue;
        }
        let non_empty = |value: &Option<String>| {
            value.as_deref().is_some_and(|text| !text.is_empty())
        };
        match queue_state.as_deref() {
            Some("queued") => {
                let reason = queue_reason
                    .filter(|text| !text.is_empty())
                    .map(|text| truncate_scalars(&text, DAG_POLL_QUEUE_LIMIT));
                emit(json!({
                    "taskId": task,
                    "roundId": round_id,
                    "requestId": request,
                    "state": "queued",
                    "writablePaths": writable,
                    "queueReason": reason,
                }))?;
            }
            Some("cancelled") => {
                let error = local_error
                    .filter(|text| !text.is_empty())
                    .map(|text| truncate_scalars(&text, DAG_POLL_ERROR_LIMIT));
                emit(json!({
                    "taskId": task,
                    "roundId": round_id,
                    "requestId": request,
                    "state": "cancelled",
                    "writablePaths": writable,
                    "localError": error,
                }))?;
            }
            _ => {
                if non_empty(&local_error)
                    || non_empty(&local_state)
                    || execution.as_deref() == Some("native-schedule")
                    || !non_empty(&completion)
                    || !non_empty(&result_version)
                {
                    emit(Value::Null)?;
                    continue;
                }
                let Some(persisted) = completion
                    .as_deref()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                else {
                    emit(Value::Null)?;
                    continue;
                };
                let state = persisted
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !matches!(state, "completed" | "failed" | "interrupted") {
                    emit(Value::Null)?;
                    continue;
                }
                let version_ok = match persisted.get("version") {
                    None | Some(Value::Null) => true,
                    Some(Value::String(text)) => {
                        text.is_empty() || Some(text.as_str()) == result_version.as_deref()
                    }
                    _ => false,
                };
                if !version_ok {
                    emit(Value::Null)?;
                    continue;
                }
                let persisted_child = match persisted.get("childId") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(text)) if text.is_empty() => None,
                    Some(Value::String(text)) => Some(text.as_str()),
                    _ => {
                        emit(Value::Null)?;
                        continue;
                    }
                };
                if let (Some(expected), Some(current)) = (
                    persisted_child,
                    child.as_deref().filter(|text| !text.is_empty()),
                ) {
                    if expected != current {
                        emit(Value::Null)?;
                        continue;
                    }
                }
                let result = persisted
                    .get("result")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let result = truncate_scalars(result, DAG_POLL_RESULT_LIMIT);
                let error = match persisted.get("error") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(text)) if text.is_empty() => None,
                    Some(Value::String(text)) => {
                        Some(truncate_scalars(text, DAG_POLL_ERROR_LIMIT))
                    }
                    _ => {
                        emit(Value::Null)?;
                        continue;
                    }
                };
                emit(json!({
                    "taskId": task,
                    "roundId": round_id,
                    "requestId": request,
                    "state": state,
                    "writablePaths": writable,
                    "result": result,
                    "error": error,
                }))?;
            }
        }
    }
    Ok(())
}

// Full task rows for the childId relation index, in rowid order so the
// host rebuilds links/descendants in the same scan order as the former
// synchronous `SELECT * FROM tasks WHERE childId IS NOT NULL` local query.
// Only childId-linked rows leave SQLite; hidden/terminal tasks stay included
// because callers filter them as before.
fn links(
    db: &Connection,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let mut stmt = db
        .prepare("SELECT * FROM tasks WHERE childId IS NOT NULL ORDER BY rowid")
        .map_err(|e| e.to_string())?;
    let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let mut record = Map::new();
        for (index, key) in columns.iter().enumerate() {
            let value = match row.get_ref(index).map_err(|e| e.to_string())? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => Value::from(n),
                ValueRef::Real(f) => Number::from_f64(f)
                    .map(Value::Number)
                    .ok_or_else(|| "unsupported task number".to_string())?,
                ValueRef::Text(bytes) => Value::String(
                    std::str::from_utf8(bytes)
                        .map_err(|e| e.to_string())?
                        .to_owned(),
                ),
                ValueRef::Blob(_) => return Err("unsupported task column".into()),
            };
            record.insert(key.clone(), value);
        }
        emit(Value::Object(record))?;
    }
    Ok(())
}

// Exact recursive stop-tree query formerly executed in Node. Keeping the
// UNION recursion here preserves deduplication, hidden filtering and the
// latest-round rowid ordering without loading the relation index into the
// host just to compute a stop snapshot.
fn descendants(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let parent_id = input
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("parentId 无效")?;
    let exclude_task_id = input
        .get("excludeTaskId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("excludeTaskId 无效")?;
    let mut stmt = db
        .prepare(
            "WITH RECURSIVE tree(id,childId) AS (
               SELECT id,childId FROM tasks WHERE parentId=? AND hidden=0
               UNION SELECT t.id,t.childId FROM tasks t JOIN tree p ON t.parentId=p.childId WHERE t.hidden=0
             ) SELECT t.id,r.id AS roundId FROM tree t JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
               WHERE t.id<>? AND r.completion IS NULL AND r.localError IS NULL AND r.queueState IS NOT 'cancelled'
               ORDER BY r.rowid DESC",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query([parent_id, exclude_task_id])
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: String = row.get(0).map_err(|e| e.to_string())?;
        let round_id: String = row.get(1).map_err(|e| e.to_string())?;
        emit(json!({"id": id, "roundId": round_id}))?;
    }
    Ok(())
}

fn pending_stops(
    db: &Connection,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let mut stmt = db
        .prepare("SELECT roundId,taskId FROM pending_stops ORDER BY rowid")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let round_id: String = row.get(0).map_err(|e| e.to_string())?;
        let task_id: String = row.get(1).map_err(|e| e.to_string())?;
        emit(json!({"roundId": round_id, "taskId": task_id}))?;
    }
    Ok(())
}

// Minimal stop snapshot in the reader's transaction: only the task fields
// stop() dereferences and the latest round's head. Completion/localError
// cross as presence flags so a stop never drags the full payload.
fn stop_snapshot(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let task_id = input
        .get("taskId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("taskId 无效")?;
    let task = db
        .query_row(
            "SELECT id,parentId,childId,projectPath FROM tasks WHERE id=?1",
            params![task_id],
            |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "parentId": row.get::<_, String>(1)?,
                    "childId": row.get::<_, Option<String>>(2)?,
                    "projectPath": row.get::<_, String>(3)?,
                }))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(task) = task else {
        return emit(json!({"missing": true}));
    };
    let latest = db
        .query_row(
            "SELECT id,requestId,queueState,batchId,
                    (completion IS NOT NULL AND completion<>'') AS hasCompletion,
                    (localError IS NOT NULL AND localError<>'') AS hasLocalError
               FROM rounds WHERE taskId=?1 ORDER BY rowid DESC LIMIT 1",
            params![task_id],
            |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "requestId": row.get::<_, String>(1)?,
                    "queueState": row.get::<_, Option<String>>(2)?,
                    "batchId": row.get::<_, Option<String>>(3)?,
                    "hasCompletion": row.get::<_, bool>(4)?,
                    "hasLocalError": row.get::<_, bool>(5)?,
                }))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    emit(json!({"task": task, "latest": latest}))
}

// One snapshot for a committed batch's dispatch heads. A queued, cancelled or
// already-promoted member never reads dispatchCommand; only an admitted member
// that needs dependency-handoff injection reads the stored command.
fn batch_dispatch(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let batch_id = input
        .get("batchId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("batchId 无效")?;
    let parent_id = input
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("parentId 无效")?;
    let mut stmt = db
        .prepare(
            "SELECT m.taskId,m.roundId,r.requestId,r.queueState,
                    (r.promotionToken IS NOT NULL AND r.promotionToken<>'') AS hasPromotionToken,
                    COALESCE(r.notifyParent,0) AS notifyParent,r.batchId,
                    CASE WHEN r.queueState IS NULL AND (r.promotionToken IS NULL OR r.promotionToken='')
                           AND m.dependsOn IS NOT NULL AND m.dependsOn NOT IN ('','[]')
                         THEN r.dispatchCommand ELSE NULL END AS dispatchCommand
               FROM batches b
               JOIN batch_members m ON m.batchId=b.id AND m.parentId=b.parentId
               JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId
              WHERE b.id=?1 AND b.parentId=?2
              ORDER BY m.ordinal",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![batch_id, parent_id])
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        emit(json!({
            "taskId": row.get::<_, String>(0).map_err(|e| e.to_string())?,
            "roundId": row.get::<_, String>(1).map_err(|e| e.to_string())?,
            "requestId": row.get::<_, String>(2).map_err(|e| e.to_string())?,
            "queueState": row.get::<_, Option<String>>(3).map_err(|e| e.to_string())?,
            "hasPromotionToken": row.get::<_, bool>(4).map_err(|e| e.to_string())?,
            "notifyParent": row.get::<_, i64>(5).map_err(|e| e.to_string())?,
            "batchId": row.get::<_, Option<String>>(6).map_err(|e| e.to_string())?,
            "dispatchCommand": row.get::<_, Option<String>>(7).map_err(|e| e.to_string())?,
        }))?;
    }
    Ok(())
}

// A lease-conflict notice rechecks one member immediately before sending:
// batch/parent/member/round ownership, that the round is still the latest
// queued round, and whether the conflicting holder still has a directory
// claim. Only fields consumed by the notice are read; the rest of the batch,
// including dispatchCommand, stays unread.
fn batch_lease_notice(
    db: &Connection,
    input: &Value,
    conflict: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let batch_id = input
        .get("batchId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("batchId 无效")?;
    let parent_id = input
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("parentId 无效")?;
    let round_id = conflict
        .get("roundId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("roundId 无效")?;
    let task_id = conflict
        .get("taskId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("taskId 无效")?;
    let holder_id = conflict
        .get("holderTaskId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("holderTaskId 无效")?;
    let row = db
        .query_row(
            "SELECT COALESCE(r.notifyParent,0),r.batchId,
                    EXISTS(SELECT 1 FROM directory_claims WHERE taskId=?5),
                    t.id,t.parentId,t.childId,t.model,t.name
               FROM batches b
               JOIN batch_members m ON m.batchId=b.id AND m.parentId=b.parentId
               JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId
               JOIN tasks t ON t.id=m.taskId AND t.parentId=b.parentId AND t.hidden=0
              WHERE b.id=?1 AND b.parentId=?2 AND m.roundId=?3 AND m.taskId=?4 AND r.batchId=b.id
                AND r.queueState='queued'
                AND r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=m.taskId)
              LIMIT 1",
            params![batch_id, parent_id, round_id, task_id, holder_id],
            |row| {
                let task = json!({
                    "id": row.get::<_, String>(3)?,
                    "parentId": row.get::<_, String>(4)?,
                    "childId": row.get::<_, Option<String>>(5)?,
                    "model": row.get::<_, String>(6)?,
                    "name": row.get::<_, Option<String>>(7)?,
                });
                Ok(json!({
                    "queued": true,
                    "notifyParent": row.get::<_, i64>(0)?,
                    "batchId": row.get::<_, Option<String>>(1)?,
                    "holderHeld": row.get::<_, bool>(2)?,
                    "task": task,
                }))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    emit(match row {
        Some(row) => row,
        None => json!({"queued": false}),
    })
}

// One preview snapshot for batch-start dependency labels and lease
// readiness: pinned round statuses (the same projection promotion uses)
// plus, per dependency task, its stored name and first-round command so
// the host derives display names without per-member sync reads.
fn batch_preview(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let parse_ids = |key: &str| -> Result<Vec<String>, String> {
        let values = input
            .get(key)
            .and_then(Value::as_array)
            .ok_or_else(|| format!("{key} 无效"))?;
        if values.len() > 1024 {
            return Err(format!("{key} 无效"));
        }
        values
            .iter()
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| format!("{key} 无效"))
            })
            .collect()
    };
    let round_ids = parse_ids("roundIds")?;
    if !round_ids.is_empty() {
        let refs: Vec<&str> = round_ids.iter().map(String::as_str).collect();
        for (round_id, status) in crate::promotion_deps::read(db, &refs)? {
            emit(json!({"roundId": round_id, "status": status}))?;
        }
    }
    let task_ids = parse_ids("taskIds")?;
    if !task_ids.is_empty() {
        let keys = serde_json::to_string(&task_ids).map_err(|e| e.to_string())?;
        let mut stmt = db
            .prepare(
                "SELECT t.id,t.name,
                        f.id IS NOT NULL AS hasFirst, f.dispatchCommand
                   FROM tasks t LEFT JOIN rounds f ON f.rowid=(
                       SELECT r.rowid FROM rounds r WHERE r.taskId=t.id ORDER BY r.rowid ASC LIMIT 1)
                  WHERE t.id IN (SELECT value FROM json_each(?1))",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([keys]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let name = row.get_ref(1).map_err(|e| e.to_string())?.as_str().ok();
            let command = row.get_ref(3).map_err(|e| e.to_string())?.as_str().ok();
            emit(json!({
                "taskId": row.get::<_, String>(0).map_err(|e| e.to_string())?,
                "name": crate::huddle_conversations::derived_name_from_row(name, command),
                "hasFirst": row.get::<_, bool>(2).map_err(|e| e.to_string())?,
            }))?;
        }
    }
    Ok(())
}

fn parse_limit(input: &Value, default: Option<i64>) -> Result<Option<i64>, String> {
    match input.get("limit") {
        None | Some(Value::Null) => Ok(default),
        Some(value) => {
            let limit = value.as_i64().ok_or("limit 无效")?;
            if limit < 1 {
                return Err("limit 无效".to_string());
            }
            Ok(Some(limit))
        }
    }
}

fn parent(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let parent_id = input
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("parentId 无效")?;
    let cursor = match input.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(cursor)) => Some(cursor.clone()),
        Some(_) => return Err("cursor 无效".to_string()),
    };
    let limit = parse_limit(input, None)?;
    // Anchor by task id so hiding a boundary task or new dispatches never
    // shift an open history page.
    let mut sql = String::from("SELECT id FROM tasks WHERE parentId=? AND hidden=0");
    let mut params = vec![SqlValue::Text(parent_id.to_string())];
    if let Some(cursor) = cursor {
        sql.push_str(" AND rowid<(SELECT rowid FROM tasks WHERE id=? AND parentId=?)");
        params.push(SqlValue::Text(cursor));
        params.push(SqlValue::Text(parent_id.to_string()));
    }
    sql.push_str(" ORDER BY rowid DESC");
    if let Some(limit) = limit {
        sql.push_str(" LIMIT ?");
        params.push(SqlValue::Integer(limit));
    }
    let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(params))
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: String = row.get(0).map_err(|e| e.to_string())?;
        emit(json!({"id": id}))?;
    }
    Ok(())
}

fn overview(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let limit = parse_limit(input, Some(50))?.ok_or("limit 无效")?;
    let mut stmt = db
        .prepare("SELECT id FROM tasks WHERE hidden=0 ORDER BY rowid DESC LIMIT ?")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(vec![SqlValue::Integer(limit)]))
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: String = row.get(0).map_err(|e| e.to_string())?;
        emit(json!({"id": id}))?;
    }
    Ok(())
}

fn remote(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let prefix = match input.get("prefix") {
        None | Some(Value::Null) => "gemini-remote:",
        Some(Value::String(prefix)) if prefix == "gemini-remote:" => prefix.as_str(),
        Some(_) => return Err("prefix 无效".to_string()),
    };
    let limit = parse_limit(input, None)?.ok_or("limit 无效")?;
    let cursor = match input.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => {
            let created_at = map
                .get("createdAt")
                .and_then(Value::as_str)
                .filter(|c| !c.is_empty() && c.len() <= 64)
                .ok_or("cursor 无效")?;
            let id = map
                .get("id")
                .and_then(Value::as_str)
                .filter(|i| !i.is_empty() && i.len() <= 160)
                .ok_or("cursor 无效")?;
            Some((created_at.to_string(), id.to_string()))
        }
        Some(_) => return Err("cursor 无效".to_string()),
    };
    let upper = format!("{prefix}g");
    let glob = format!("{prefix}{}", "[0-9a-f]".repeat(64));
    // The parent range is served by tasks_parent; the exact 64 lowercase hex
    // suffix distinguishes remote Gemini grants from look-alike parent ids.
    let mut sql = String::from(
        "SELECT t.id,t.parentId,t.model,t.effort,t.childId,t.name,t.createdAt,\
         (SELECT MAX(r.createdAt) FROM rounds r WHERE r.taskId=t.id) AS roundCreatedAt \
         FROM tasks t WHERE t.hidden=0 AND t.parentId>=? AND t.parentId<? \
         AND length(t.parentId)=? AND t.parentId GLOB ?",
    );
    let mut params = vec![
        SqlValue::Text(prefix.to_string()),
        SqlValue::Text(upper),
        SqlValue::Integer(prefix.len() as i64 + 64),
        SqlValue::Text(glob),
    ];
    if let Some((created_at, id)) = cursor {
        sql.push_str(" AND (t.createdAt<? OR (t.createdAt=? AND t.id<?))");
        params.push(SqlValue::Text(created_at.clone()));
        params.push(SqlValue::Text(created_at));
        params.push(SqlValue::Text(id));
    }
    sql.push_str(" ORDER BY t.createdAt DESC,t.id DESC LIMIT ?");
    params.push(SqlValue::Integer(limit));
    let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(params))
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: String = row.get(0).map_err(|e| e.to_string())?;
        let parent_id: String = row.get(1).map_err(|e| e.to_string())?;
        let model: String = row.get(2).map_err(|e| e.to_string())?;
        let effort: Option<String> = row.get(3).map_err(|e| e.to_string())?;
        let child_id: Option<String> = row.get(4).map_err(|e| e.to_string())?;
        let name: Option<String> = row.get(5).map_err(|e| e.to_string())?;
        let created_at: String = row.get(6).map_err(|e| e.to_string())?;
        let round_created_at: Option<String> = row.get(7).map_err(|e| e.to_string())?;
        emit(json!({
            "id": id,
            "parentId": parent_id,
            "model": model,
            "effort": effort,
            "childId": child_id,
            "name": name,
            "createdAt": created_at,
            "roundCreatedAt": round_created_at,
        }))?;
    }
    Ok(())
}
