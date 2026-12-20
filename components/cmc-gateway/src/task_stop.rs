//! Atomic stop-state transitions for the task tree and its queue.
//! Every action is one IMMEDIATE transaction with its ownership and
//! current-round checks, so a queued round cannot be cancelled twice or
//! after promotion and pending_stops cannot drift from parentStopAt.
use rusqlite::{params, Connection, Error, OptionalExtension, Result, TransactionBehavior};
use serde_json::{json, Value};

fn text<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(Error::InvalidQuery)
}

fn optional<'a>(input: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.is_empty() => Ok(Some(value.as_str())),
        Some(_) => Err(Error::InvalidQuery),
    }
}

fn bool_field(input: &Value, key: &str) -> Result<bool> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(Error::InvalidQuery),
    }
}

pub fn write(db: &mut Connection, input: &Value) -> Result<Value> {
    match text(input, "action")? {
        "stopCancelQueued" => cancel_queued(db, input),
        "stopCancelBatchQueued" => cancel_batch_queued(db, input),
        "stopDefer" => defer(db, input),
        "stopClearPending" => clear_pending(db, input),
        "stopMarkParent" => mark_parent(db, input),
        "stopWithdrawParent" => withdraw_parent(db, input),
        "stopMarkInterrupted" => mark_interrupted(db, input),
        _ => Err(Error::InvalidQuery),
    }
}

fn cancel_queued(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let expected = optional(input, "expectedRound")?;
    let by_parent = bool_field(input, "byParent")?;
    let now = optional(input, "now")?;
    if by_parent && now.is_none() {
        return Err(Error::InvalidQuery);
    }
    let stopped_at = if by_parent { now } else { None };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let latest = tx
        .query_row(
            "SELECT id,queueState,batchId FROM rounds WHERE taskId=?1 ORDER BY rowid DESC LIMIT 1",
            [task],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((round, queue_state, batch)) = latest else {
        return Ok(json!({"status":"changed"}));
    };
    if expected.is_some_and(|expected| expected != round.as_str()) {
        return Ok(json!({"status":"changed"}));
    }
    if queue_state.as_deref() != Some("queued") {
        return Ok(json!({"status":"not_queued","roundId":round,"queueState":queue_state,"batchId":batch}));
    }
    let changed = tx.execute(
        "UPDATE rounds SET queueState='cancelled',localError='已取消排队任务',localState='cancelled',
          parentStopAt=?1,progressSeen=CASE WHEN ?1 IS NOT NULL THEN 'cancelled' ELSE progressSeen END
          WHERE id=?2 AND taskId=?3 AND queueState='queued'",
        params![stopped_at, round, task],
    )?;
    if changed == 0 {
        return Ok(json!({"status":"changed"}));
    }
    tx.commit()?;
    Ok(json!({"status":"cancelled","roundId":round,"taskId":task,"batchId":batch}))
}

fn cancel_batch_queued(db: &mut Connection, input: &Value) -> Result<Value> {
    let batch = text(input, "batchId")?;
    let task = text(input, "taskId")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row = tx
        .query_row(
            "SELECT m.roundId,r.queueState,t.id,t.projectPath
               FROM batch_members m JOIN rounds r ON r.id=m.roundId JOIN tasks t ON t.id=m.taskId
              WHERE m.batchId=?1 AND m.taskId=?2",
            params![batch, task],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((round, queue_state, resolved_task, project)) = row else {
        return Ok(json!({"status":"missing"}));
    };
    let Some(project_path) = project.filter(|value| !value.is_empty()) else {
        return Ok(json!({"status":"missing"}));
    };
    if round.is_empty() || resolved_task.is_empty() {
        return Ok(json!({"status":"missing"}));
    }
    if queue_state.as_deref() != Some("queued") {
        return Ok(json!({"status":"not_queued"}));
    }
    let changed = tx.execute(
        "UPDATE rounds SET queueState='cancelled',localError='已取消排队任务',localState='cancelled'
          WHERE id=?1 AND batchId=?2 AND queueState='queued'",
        params![round, batch],
    )?;
    if changed == 0 {
        return Ok(json!({"status":"changed"}));
    }
    tx.commit()?;
    Ok(json!({"status":"cancelled","roundId":round,"taskId":resolved_task,"projectPath":project_path}))
}

fn defer(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let by_parent = bool_field(input, "byParent")?;
    let now = optional(input, "now")?;
    if by_parent && now.is_none() {
        return Err(Error::InvalidQuery);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let exists = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM rounds WHERE id=?1 AND taskId=?2)",
        params![round, task],
        |row| row.get::<_, bool>(0),
    )?;
    if !exists {
        return Ok(json!({"status":"changed"}));
    }
    if by_parent {
        tx.execute(
            "UPDATE rounds SET parentStopAt=?1 WHERE id=?2 AND taskId=?3",
            params![now, round, task],
        )?;
    }
    tx.execute(
        "INSERT OR IGNORE INTO pending_stops(roundId,taskId) VALUES(?1,?2)",
        params![round, task],
    )?;
    tx.commit()?;
    Ok(json!({"status":"deferred"}))
}

fn clear_pending(db: &mut Connection, input: &Value) -> Result<Value> {
    let round = text(input, "roundId")?;
    let task = text(input, "taskId")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let removed = tx.execute(
        "DELETE FROM pending_stops WHERE roundId=?1 AND taskId=?2",
        params![round, task],
    )?;
    let lingering = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pending_stops WHERE roundId=?1)",
        [round],
        |row| row.get::<_, bool>(0),
    )?;
    if lingering {
        return Ok(json!({"status":"changed","removed":removed}));
    }
    tx.commit()?;
    Ok(json!({"status":"cleared","removed":removed}))
}

fn mark_parent(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let now = text(input, "now")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE rounds SET parentStopAt=?1 WHERE id=?2 AND taskId=?3",
        params![now, round, task],
    )?;
    tx.commit()?;
    Ok(json!({"status":"written","changes":changed}))
}

fn withdraw_parent(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let now = text(input, "now")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE rounds SET parentStopAt=NULL WHERE id=?1 AND taskId=?2 AND parentStopAt=?3",
        params![round, task, now],
    )?;
    tx.commit()?;
    Ok(json!({"status":"written","changes":changed}))
}

fn mark_interrupted(db: &mut Connection, input: &Value) -> Result<Value> {
    let task = text(input, "taskId")?;
    let round = text(input, "roundId")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE rounds SET localError='已停止',localState='interrupted'
          WHERE id=?1 AND taskId=?2 AND completion IS NULL AND localError IS NULL",
        params![round, task],
    )?;
    tx.commit()?;
    Ok(json!({"status":"written","changes":changed}))
}
