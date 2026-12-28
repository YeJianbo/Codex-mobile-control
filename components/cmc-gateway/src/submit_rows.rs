//! Directory claim, task and round rows for a first dispatch, a followup or a
//! batch member. The caller owns admission, idempotency and the transaction.
//! A row carrying previousRound reuses its existing task; a mixed batch marks
//! each reused member individually.

use rusqlite::{params, types::Type};
use serde_json::Value;

const SQL_CLAIM: &str = "INSERT INTO directory_claims(directory,taskId,mode) VALUES(?,?,?)";
// `hidden=0` is the schema default for both create and batch rows.
const SQL_TASK: &str = "INSERT INTO tasks(id,parentId,projectPath,model,effort,accessMode,writablePaths,taskPolicy,roleContext,createdAt,hidden,execution,name) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?)";
const SQL_ROUND: &str = "INSERT INTO rounds(id,taskId,requestId,fingerprint,accessMode,taskPolicy,createdAt,notifyParent,batchId,queueState,queueReason,queuePosition,queuedAt,dispatchAuth,dispatchCommand,dispatchReason,dispatchTokenBase,cacheUntilMs,roundInputBase,roundCachedBase) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
const SQL_LOCAL_PI: &str = "UPDATE tasks SET model=?,effort=?,piAuto=? WHERE id=?";
const SQL_TASK_SCOPE: &str =
    "UPDATE tasks SET accessMode=?,writablePaths=?,taskPolicy=? WHERE id=?";

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

fn required<'a>(value: &'a Value, key: &str) -> rusqlite::Result<&'a str> {
    value.get(key).and_then(Value::as_str).ok_or_else(invalid)
}

fn optional<'a>(value: &'a Value, key: &str) -> rusqlite::Result<Option<&'a str>> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.as_str())),
        Some(_) => Err(invalid()),
    }
}

fn flag(value: &Value, key: &str) -> rusqlite::Result<bool> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(invalid()),
    }
}

fn object<'a>(value: &'a Value, key: &str) -> rusqlite::Result<&'a Value> {
    value
        .get(key)
        .filter(|entry| entry.is_object())
        .ok_or_else(invalid)
}

fn text(value: &Value) -> rusqlite::Result<String> {
    serde_json::to_string(value)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(0, Type::Text, Box::new(error)))
}

pub fn insert(
    db: &rusqlite::Connection,
    input: &Value,
    row: &Value,
    queue: Option<(&str, i64)>,
) -> rusqlite::Result<()> {
    let task_id = required(row, "taskId")?;
    let round_id = required(row, "roundId")?;
    let digest = required(row, "digest")?;
    let access_mode = required(row, "accessMode")?;
    let command = object(row, "command")?;
    let auth = object(row, "auth")?;
    let policy = object(command, "subagentPolicy")?;
    let request_id = required(command, "requestId")?;
    let model = required(command, "model")?;
    let effort = optional(command, "effort")?;
    let execution = optional(command, "execution")?.unwrap_or("direct");
    let label = optional(row, "label")?;
    let role_context = optional(row, "roleContext")?;
    let directory = required(input, "directory")?;
    let parent_id = required(input, "parentId")?;
    let project_path = required(input, "projectPath")?;
    let created_at = required(input, "createdAt")?;
    let notify_parent = input
        .get("notifyParent")
        .and_then(Value::as_i64)
        .ok_or_else(invalid)?;
    let batch_id = optional(input, "batchId")?;
    // A mixed batch marks reused members per row; single callers keep their
    // top-level followup/localPi fields.
    let followup = match row.get("previousRound") {
        Some(Value::String(_)) => true,
        None | Some(Value::Null) => {
            batch_id.is_none()
                && (flag(input, "followup")?
                    || input
                        .get("previousRound")
                        .is_some_and(|value| !value.is_null()))
        }
        Some(_) => return Err(invalid()),
    };
    let local_pi = match row.get("localPi") {
        Some(Value::Bool(value)) => *value,
        None | Some(Value::Null) => batch_id.is_none() && flag(input, "localPi")?,
        Some(_) => return Err(invalid()),
    };
    let workflow_mail = flag(input, "workflowMail")?;
    // `null` stays SQL NULL; any other shape is stored as its JSON text.
    let writable_paths = match policy.get("writablePaths") {
        None | Some(Value::Null) => None,
        Some(paths) => Some(text(paths)?),
    };
    let policy_text = text(policy)?;

    // Only admitted dispatches take a directory claim; a queued round keeps
    // its directory free for the promotion that admits it later.
    if queue.is_none() {
        db.prepare(SQL_CLAIM)?
            .execute(params![directory, task_id, access_mode])?;
    }

    if followup {
        // A followup reuses the existing task row and only refreshes the
        // fields the caller is allowed to move on this round.
        if local_pi {
            db.prepare(SQL_LOCAL_PI)?.execute(params![
                model,
                effort,
                i64::from(flag(row, "autoTask")?),
                task_id
            ])?;
        }
        if !workflow_mail {
            db.prepare(SQL_TASK_SCOPE)?.execute(params![
                access_mode,
                writable_paths,
                policy_text,
                task_id
            ])?;
        }
    } else {
        db.prepare(SQL_TASK)?.execute(params![
            task_id,
            parent_id,
            project_path,
            model,
            effort,
            access_mode,
            writable_paths,
            policy_text,
            role_context,
            created_at,
            execution,
            label
        ])?;
        if let Some(workstream) = optional(row, "workstream")? {
            db.execute(
                "UPDATE tasks SET workstream=? WHERE id=?",
                params![workstream, task_id],
            )?;
        }
    }

    let (queue_state, queue_reason, queue_position, queue_queued_at) = match queue {
        Some((reason, position)) => (
            Some("queued"),
            Some(reason),
            Some(position),
            Some(created_at),
        ),
        None => (None, None, None, None),
    };
    // Create and batch leave the schema default of 0; a followup records the
    // caller's baseline explicitly, including a missing one.
    let token_base = if followup {
        match row.get("tokenBase") {
            None | Some(Value::Null) => None,
            Some(base) => Some(base.as_i64().ok_or_else(invalid)?),
        }
    } else {
        Some(0)
    };
    // Only a reused round can carry a live model-cache deadline.
    let cache_until = if followup {
        match row.get("cacheUntilMs") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_i64().ok_or_else(invalid)?),
        }
    } else {
        None
    };
    db.prepare(SQL_ROUND)?.execute(params![
        round_id,
        task_id,
        request_id,
        digest,
        access_mode,
        policy_text,
        created_at,
        notify_parent,
        batch_id,
        queue_state,
        queue_reason,
        queue_position,
        queue_queued_at,
        text(auth)?,
        text(command)?,
        optional(row, "dispatchReason")?,
        token_base,
        cache_until,
        if followup { row["usageBase"]["input"].as_i64() } else { Some(0) },
        if followup { row["usageBase"]["cached"].as_i64() } else { Some(0) }
    ])?;
    Ok(())
}
