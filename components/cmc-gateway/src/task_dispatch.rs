//! Durable dispatch state transitions. Host receipts, events and process
//! signals stay outside; each action guards the current round and request
//! inside one IMMEDIATE transaction so a stale, cancelled or completed round
//! can never be rotated, failed or steered twice.
use rusqlite::{params, Connection, Error, OptionalExtension, Result, TransactionBehavior};
use serde_json::{json, Value};

fn text<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(Error::InvalidQuery)
}

fn string<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or(Error::InvalidQuery)
}

fn optional<'a>(input: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.is_empty() => Ok(Some(value.as_str())),
        Some(_) => Err(Error::InvalidQuery),
    }
}

fn flag(input: &Value, key: &str) -> Result<bool> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(Error::InvalidQuery),
    }
}

fn terminal_state(value: Option<&str>) -> bool {
    matches!(
        value,
        Some("completed") | Some("failed") | Some("interrupted") | Some("cancelled")
    )
}

pub fn write(db: &mut Connection, input: &Value) -> Result<Value> {
    match text(input, "action")? {
        "dispatchGuard" => guard(db, input),
        "dispatchRotate" => rotate(db, input),
        "dispatchWorkflowClosed" => workflow_closed(db, input),
        "dispatchWorkflowClaim" => workflow_claim(db, input),
        "dispatchWorkflowInjected" => workflow_injected(db, input),
        "dispatchFailed" => failed(db, input),
        "steerReserve" => steer_reserve(db, input),
        "steerDelivery" => steer_delivery(db, input),
        "bindTask" => bind_task(db, input),
        "inspectFailNoChild" => inspect_fail_no_child(db, input),
        "inspectClearRecovery" => inspect_clear_recovery(db, input),
        "inspectLocalState" => inspect_local_state(db, input),
        _ => Err(Error::InvalidQuery),
    }
}

// Check the current round before every submit attempt. A pending stop (host
// memory or persisted) or a stale/cancelled round ends the attempt without
// touching a terminal or newer round.
fn guard(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let request = text(input, "requestId")?;
    let host_stop = flag(input, "stop")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row = tx
        .query_row(
            "SELECT r.requestId,r.queueState,r.completion,r.localState,
                    r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
               FROM rounds r WHERE r.id=?1 AND r.taskId=?2",
            params![round, task],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, bool>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((stored, queue, completion, local_state, latest)) = row else {
        return Ok(json!({"status":"stale"}));
    };
    if !latest || stored.as_deref() != Some(request) {
        return Ok(json!({"status":"stale"}));
    }
    if queue.as_deref() == Some("cancelled") {
        return Ok(json!({"status":"cancelled"}));
    }
    if queue.is_some() || completion.is_some() {
        return Ok(json!({"status":"stale"}));
    }
    if local_state
        .as_deref()
        .is_some_and(|state| state != "interrupted")
    {
        return Ok(json!({"status":"stale"}));
    }
    let pending = host_stop
        || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pending_stops WHERE roundId=?1)",
            [round],
            |r| r.get::<_, bool>(0),
        )?;
    if !pending {
        if local_state.is_some() {
            return Ok(json!({"status":"stopped"}));
        }
        if let Some(child) = optional(input, "threadId")? {
            return followup_guard(tx, task, round, child);
        }
        return Ok(json!({"status":"proceed"}));
    }
    let changed = tx.execute(
        "UPDATE rounds SET localError='启动前已停止',localState='interrupted'
          WHERE id=?1 AND taskId=?2 AND requestId=?3 AND queueState IS NULL AND completion IS NULL
            AND (localState IS NULL OR localState='interrupted')",
        params![round, task, request],
    )?;
    if changed == 0 {
        return Ok(json!({"status":"stale"}));
    }
    tx.commit()?;
    Ok(json!({"status":"stopped"}))
}

// The caller can wait in backoff between attempts. Read the current bindings,
// run state and grant in the same snapshot as the request/stop checks.
fn followup_guard(
    tx: rusqlite::Transaction<'_>,
    task: &str,
    round: &str,
    child: &str,
) -> Result<Value> {
    let target = tx
        .query_row(
            "SELECT t.hidden, t.childId IS ?2, COALESCE(w.closedAt,'')<>'', m.grantId
           FROM tasks t LEFT JOIN workflow_runs w ON w.runId=t.workflowRunId
           LEFT JOIN peer_messages m ON m.roundId=?3
          WHERE t.id=?1",
            params![task, child, round],
            |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((hidden, bound, closed, grant)) = target else {
        return Ok(json!({"status":"stale"}));
    };
    if hidden || closed || !bound {
        let reason = if hidden || closed {
            "运行已结束，消息未送达"
        } else {
            "目标会话已重绑，消息未送达"
        };
        tx.execute(
            "UPDATE rounds SET localError=?1,localState='failed' WHERE id=?2 AND taskId=?3",
            params![reason, round, task],
        )?;
        tx.execute("DELETE FROM directory_claims WHERE taskId=?1", [task])?;
        tx.commit()?;
        return Ok(json!({"status":"denied","reason":reason}));
    }
    if grant.is_none() {
        return Ok(json!({"status":"followup"}));
    }

    // Only the host can resolve canonical filesystem paths and harness capabilities.
    // Project the policy inputs for the two bound tasks, never role/prompt text.
    let mut stmt = tx.prepare(
        "SELECT t.projectPath,t.model,t.accessMode,t.writablePaths,t.taskPolicy,
                CASE WHEN t.id=g.leftId THEN g.leftProject ELSE g.rightProject END
           FROM peer_messages m JOIN peer_grants g ON g.id=m.grantId
           JOIN tasks t ON t.id IN (m.senderTaskId,m.targetTaskId)
           LEFT JOIN workflow_runs w ON w.runId=t.workflowRunId
          WHERE m.roundId=?1 AND m.targetTaskId=?2 AND m.targetChildId=?3
            AND g.revokedAt IS NULL AND COALESCE(g.directUntil,'')=''
            AND t.hidden=0 AND COALESCE(w.closedAt,'')=''
            AND t.childId=CASE WHEN t.id=m.senderTaskId THEN m.senderChildId ELSE m.targetChildId END
            AND ((t.id=g.leftId AND t.childId=g.leftChild) OR (t.id=g.rightId AND t.childId=g.rightChild))
            AND t.execution<>'native-schedule' AND t.parentId NOT GLOB 'gemini-remote:*'",
    )?;
    let scopes = stmt
        .query_map(params![round, task, child], |r| {
            Ok(json!({
                "projectPath":r.get::<_,String>(0)?, "model":r.get::<_,String>(1)?,
                "accessMode":r.get::<_,String>(2)?, "writablePaths":r.get::<_,Option<String>>(3)?,
                "taskPolicy":r.get::<_,Option<String>>(4)?, "grantProject":r.get::<_,String>(5)?
            }))
        })?
        .collect::<Result<Vec<_>>>()?;
    if scopes.len() != 2 {
        return Ok(json!({"status":"denied","reason":"跨项目通信授权已撤销或子任务范围已改变"}));
    }
    Ok(json!({"status":"followup","scopes":scopes}))
}

// Rotate the request id and stored command together with the task's selected
// model. A round that is no longer current, already stopped/completed or had
// its request changed meanwhile is never overwritten.
fn rotate(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let expected = text(input, "expectedRequestId")?;
    let next = text(input, "nextRequestId")?;
    let command = text(input, "dispatchCommand")?;
    let model = optional(input, "model")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row = tx
        .query_row(
            "SELECT r.requestId,r.queueState,r.completion,r.localError,r.localState,
                    r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
               FROM rounds r WHERE r.id=?1 AND r.taskId=?2",
            params![round, task],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, bool>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((stored, queue, completion, local_error, local_state, latest)) = row else {
        return Ok(json!({"status":"stale"}));
    };
    if !latest
        || stored.as_deref() != Some(expected)
        || queue.is_some()
        || completion.is_some()
        || local_error.is_some()
        || local_state.is_some()
    {
        return Ok(json!({"status":"stale"}));
    }
    let changed = tx.execute(
        "UPDATE rounds SET requestId=?1,dispatchCommand=?2
          WHERE id=?3 AND taskId=?4 AND requestId=?5 AND queueState IS NULL AND completion IS NULL
            AND localError IS NULL AND localState IS NULL",
        params![next, command, round, task, expected],
    )?;
    if changed != 1 {
        return Ok(json!({"status":"stale"}));
    }
    if let Some(model) = model {
        let changed = tx.execute(
            "UPDATE tasks SET model=?1,effort=NULL WHERE id=?2",
            params![model, task],
        )?;
        if changed != 1 {
            return Err(Error::InvalidQuery);
        }
    }
    tx.commit()?;
    Ok(json!({"status":"rotated"}))
}

fn workflow_closed(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let reason = text(input, "reason")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row = tx
        .query_row(
            "SELECT r.queueState,r.completion,r.localState,
                    r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
               FROM rounds r WHERE r.id=?1 AND r.taskId=?2",
            params![round, task],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((queue, completion, local_state, latest)) = row else {
        return Ok(json!({"status":"stale"}));
    };
    if !latest || queue.is_some() || completion.is_some() || terminal_state(local_state.as_deref())
    {
        return Ok(json!({"status":"stale"}));
    }
    let changed = tx.execute(
        "UPDATE rounds SET localError=?1,localState='failed'
          WHERE id=?2 AND taskId=?3 AND queueState IS NULL AND completion IS NULL
            AND (localState IS NULL OR localState NOT IN ('completed','failed','interrupted','cancelled'))",
        params![reason, round, task],
    )?;
    if changed != 1 {
        return Ok(json!({"status":"stale"}));
    }
    tx.execute(
        "DELETE FROM directory_claims WHERE taskId=?1
          AND (SELECT id FROM rounds WHERE taskId=?1 ORDER BY rowid DESC LIMIT 1)=?2",
        params![task, round],
    )?;
    tx.commit()?;
    Ok(json!({"status":"written"}))
}

fn workflow_claim(db: &mut Connection, input: &Value) -> Result<Value> {
    let now = text(input, "now")?;
    let wake = text(input, "wakeTurn")?;
    let child = text(input, "childId")?;
    let claim = text(input, "claim")?;
    let count = input["count"].as_i64().ok_or(Error::InvalidQuery)?;
    if count <= 0 {
        return Err(Error::InvalidQuery);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE peer_messages SET wokenAt=?1,wakeTurn=?2
          WHERE targetChildId=?3 AND hintClaim=?4 AND hintUntil>?1
            AND EXISTS(SELECT 1 FROM tasks t JOIN tasks s ON s.id=peer_messages.senderTaskId
                JOIN rounds r ON r.taskId=t.id
                WHERE t.id=peer_messages.targetTaskId AND t.childId=?3 AND t.hidden=0
                  AND s.childId=peer_messages.senderChildId AND s.hidden=0
                  AND s.parentId=t.parentId AND t.parentId=peer_messages.parentId
                  AND t.workflowRunId=s.workflowRunId
                  AND NOT EXISTS(SELECT 1 FROM workflow_runs w WHERE w.runId=t.workflowRunId AND w.closedAt IS NOT NULL)
                  AND r.requestId=?2 AND r.queueState IS NULL AND r.completion IS NULL AND r.localState IS NULL
                  AND r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
                  AND NOT EXISTS(SELECT 1 FROM pending_stops WHERE roundId=r.id))
            AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))
            AND parentId GLOB 'workflow-run:*' AND deliveryMode='mailbox' AND kind='ask'
            AND state='inboxed' AND wokenAt IS NULL AND readAt IS NULL AND processedAt IS NULL
            AND repliedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?1)",
        params![now, wake, child, claim],
    )?;
    if changed as i64 != count {
        return Ok(json!({"status":"changed","changes":changed}));
    }
    tx.commit()?;
    Ok(json!({"status":"claimed","changes":changed}))
}

fn workflow_injected(db: &mut Connection, input: &Value) -> Result<Value> {
    let now = text(input, "now")?;
    let wake = text(input, "wakeTurn")?;
    let child = text(input, "childId")?;
    let claim = text(input, "claim")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE peer_messages SET injectedAt=COALESCE(injectedAt,?1),hintedAt=COALESCE(hintedAt,?1)
          WHERE targetChildId=?2 AND hintClaim=?3 AND wakeTurn=?4",
        params![now, child, claim, wake],
    )?;
    tx.commit()?;
    Ok(json!({"status":"written","changes":changed}))
}

fn failed(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let request = text(input, "requestId")?;
    let error = string(input, "error")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row = tx
        .query_row(
            "SELECT r.requestId,r.queueState,r.completion,r.localError,r.localState,
                    r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
               FROM rounds r WHERE r.id=?1 AND r.taskId=?2",
            params![round, task],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, bool>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((stored, queue, completion, local_error, local_state, latest)) = row else {
        return Ok(json!({"status":"stale","latest":false}));
    };
    if !latest {
        return Ok(json!({"status":"stale","latest":false}));
    }
    if stored.as_deref() != Some(request)
        || queue.is_some()
        || completion.is_some()
        || local_error.is_some()
        || terminal_state(local_state.as_deref())
    {
        return Ok(json!({"status":"stale","latest":true}));
    }
    let changed = tx.execute(
        "UPDATE rounds SET localError=?1,localState='failed'
          WHERE id=?2 AND taskId=?3 AND requestId=?4 AND queueState IS NULL AND completion IS NULL
            AND localError IS NULL
            AND (localState IS NULL OR localState NOT IN ('completed','failed','interrupted','cancelled'))",
        params![error, round, task, request],
    )?;
    if changed != 1 {
        return Ok(json!({"status":"stale","latest":true}));
    }
    tx.commit()?;
    Ok(json!({"status":"written","latest":true}))
}

fn bind_task(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let child = text(input, "childId")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let stored = tx
        .query_row("SELECT childId FROM tasks WHERE id=?1", [task], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?;
    let Some(stored) = stored else {
        return Ok(json!({"status":"missing"}));
    };
    if let Some(existing) = stored {
        if existing != child {
            return Ok(json!({"status":"conflict","childId":existing}));
        }
        return Ok(json!({"status":"bound","already":true,"childId":existing}));
    }
    let changed = tx.execute(
        "UPDATE tasks SET childId=?1 WHERE id=?2 AND childId IS NULL",
        params![child, task],
    )?;
    if changed != 1 {
        return Ok(json!({"status":"stale"}));
    }
    tx.commit()?;
    Ok(json!({"status":"bound","already":false,"childId":child}))
}

fn inspect_fail_no_child(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let request = text(input, "requestId")?;
    let error = string(input, "localError")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE rounds SET localError=?1,localState='failed'
          WHERE id=?2 AND taskId=?3 AND requestId=?4 AND localError IS NULL AND completion IS NULL",
        params![error, round, task, request],
    )?;
    tx.commit()?;
    Ok(json!({"status": if changed == 1 { "written" } else { "stale" }}))
}

fn inspect_clear_recovery(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let request = text(input, "requestId")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE rounds SET localError=NULL,localState=NULL
          WHERE id=?1 AND taskId=?2 AND requestId=?3 AND localError IS ?4 AND localState IS ?5",
        params![
            round,
            task,
            request,
            input["previousError"].as_str(),
            input["previousState"].as_str()
        ],
    )?;
    tx.commit()?;
    Ok(json!({"status": if changed == 1 { "written" } else { "stale" }}))
}

fn inspect_local_state(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let request = text(input, "requestId")?;
    let error = string(input, "localError")?;
    let local_state = text(input, "localState")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE rounds SET localError=?1,localState=?2
          WHERE id=?3 AND taskId=?4 AND requestId=?5 AND localError IS NULL AND completion IS NULL",
        params![error, local_state, round, task, request],
    )?;
    tx.commit()?;
    Ok(json!({"status": if changed == 1 { "written" } else { "stale" }}))
}

fn steer_reserve(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let id = text(input, "id")?;
    let round = text(input, "roundId")?;
    let digest = text(input, "digest")?;
    let child = text(input, "childId")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = tx
        .query_row(
            "SELECT digest,delivery FROM subagent_guidance WHERE taskId=?1 AND id=?2",
            params![task, id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    if let Some((stored, delivery)) = existing {
        if stored != digest {
            return Ok(json!({"status":"conflict"}));
        }
        return Ok(json!({"status":"duplicate","delivery":delivery}));
    }
    let row = tx
        .query_row(
            "SELECT t.childId,r.queueState,r.completion,r.localState,
                    r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
               FROM tasks t JOIN rounds r ON r.taskId=t.id AND r.id=?2
              WHERE t.id=?1",
            params![task, round],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, bool>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((stored_child, queue, completion, local_state, latest)) = row else {
        return Ok(json!({"status":"stale"}));
    };
    if !latest
        || stored_child.as_deref() != Some(child)
        || queue.is_some()
        || completion.is_some()
        || terminal_state(local_state.as_deref())
    {
        return Ok(json!({"status":"stale"}));
    }
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO subagent_guidance(taskId,id,roundId,digest,delivery)
         VALUES(?1,?2,?3,?4,'uncertain')",
        params![task, id, round, digest],
    )?;
    if inserted != 1 {
        return Ok(json!({"status":"stale"}));
    }
    tx.commit()?;
    Ok(json!({"status":"reserved"}))
}

fn steer_delivery(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let id = text(input, "id")?;
    let round = text(input, "roundId")?;
    let digest = text(input, "digest")?;
    let delivery = text(input, "delivery")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE subagent_guidance SET delivery=?1
          WHERE taskId=?2 AND id=?3 AND roundId=?4 AND digest=?5",
        params![delivery, task, id, round, digest],
    )?;
    tx.commit()?;
    Ok(json!({"status":"updated","changes":changed}))
}
