//! One queued round per transaction. The screen is advisory: ownership,
//! dependencies, capacity and the command are resolved again under the lock.
use rusqlite::{
    params, Connection, Error, OpenFlags, OptionalExtension, Result, TransactionBehavior,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::InvalidQuery)
}

pub(crate) fn prefix(value: &str, budget: usize) -> &str {
    let mut left = budget;
    for (i, c) in value.char_indices() {
        if left < c.len_utf16() {
            return &value[..i];
        }
        left -= c.len_utf16();
    }
    value
}

// Read the result and state from the same snapshot that passed the dependency
// check. Keep large predecessor transcripts off the gateway's main thread.
pub(crate) fn handoff(db: &Connection, deps: &[Value]) -> Result<String> {
    let mut query =
        db.prepare("SELECT completion,localError FROM rounds WHERE id=? AND taskId=?")?;
    let mut section = String::from("前置任务交接摘要（仅供参考，以本任务指令为准）：");
    for dep in deps {
        let task = required(dep, "taskId")?;
        let (completion, error): (Option<String>, Option<String>) = query
            .query_row(params![required(dep, "roundId")?, task], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        let parsed = completion
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_default();
        let state = parsed["state"].as_str().unwrap_or("unknown");
        let body = if completion.is_some() {
            parsed["result"].as_str()
        } else {
            error.as_deref()
        }
        .unwrap_or("");
        let mut text = String::new();
        for part in body.split_whitespace() {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(prefix(part, 480));
            if text.len() >= 480 && text.encode_utf16().count() >= 480 {
                break;
            }
        }
        section.push_str(&format!(
            "\n- {}（taskId: {}）：{}",
            required(dep, "label")?,
            task,
            state
        ));
        if !text.is_empty() {
            section.push('：');
            section.push_str(prefix(&text, 480));
        }
        if section.len() >= 4000 && section.encode_utf16().count() >= 4000 {
            break;
        }
    }
    Ok(prefix(&section, 4000).to_owned())
}

/// Mirrors isEcnuMax in concurrencyScheduler.ts.
fn is_ecnu_max(model: &str) -> bool {
    let bytes = model.as_bytes();
    let suffix = b"ecnu-max";
    let Some(start) = bytes.len().checked_sub(suffix.len()) else {
        return false;
    };
    bytes[start..].eq_ignore_ascii_case(suffix)
        && (start == 0 || matches!(bytes[start - 1], b':' | b'/'))
}

fn running_ecnu(input: &Value) -> std::result::Result<Vec<String>, String> {
    match input.get("runningEcnu") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(entries)) => entries
            .iter()
            .map(|entry| {
                entry
                    .as_str()
                    .map(|value| value.to_string())
                    .ok_or_else(|| "runningEcnu must contain strings".to_string())
            })
            .collect(),
        Some(_) => Err("runningEcnu must be an array".to_string()),
    }
}

fn ecnu_used(active: &[Value], running: &[String]) -> usize {
    let mut live: HashSet<&str> = running.iter().map(String::as_str).collect();
    let mut used = 0;
    for entry in active {
        let Some(model) = entry.get("model").and_then(Value::as_str) else {
            continue;
        };
        if !is_ecnu_max(model) {
            continue;
        }
        used += 1;
        if let Some(child_id) = entry
            .get("childId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            live.remove(child_id);
        }
    }
    used + live.len()
}

/// Mirrors admit/ecnuUsed/modelOccupancy: run the scheduler snapshot filter
/// and apply the ECNU Max live-slot check on top of the actual active rows.
pub(crate) fn evaluate(
    input: &Value,
    candidate: &Value,
    active: &[Value],
    explain: bool,
) -> std::result::Result<(Option<String>, usize), String> {
    let model = candidate["model"].as_str().ok_or("missing model")?;
    let result = crate::scheduler::run(
        &json!({"policy":input["policy"],"active":active,"candidates":[candidate],"explain":explain}),
    )?;
    let blocked = !result["blockedIndices"]
        .as_array()
        .ok_or("missing blockedIndices")?
        .is_empty();
    let mut reason = if !blocked {
        None
    } else if explain {
        Some(
            result["reasons"][0]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("missing reason")?
                .to_owned(),
        )
    } else {
        Some(String::new())
    };
    let occupied = if is_ecnu_max(model) {
        let used = ecnu_used(active, &running_ecnu(input)?);
        if !blocked && used as u64 >= input["ecnuMaxSlots"].as_u64().ok_or("missing ECNU limit")? {
            reason = Some("ECNU Max 跨会话并发已满".to_string());
        }
        used
    } else {
        active
            .iter()
            .filter(|entry| entry["model"] == model)
            .count()
    };
    Ok((reason, occupied))
}

pub fn write(input: Value) -> Result<Value> {
    let candidate = &input["candidate"];
    let round = required(candidate, "roundId")?;
    let task = required(candidate, "taskId")?;
    let token = required(&input, "token")?;
    let request = required(&input, "requestId")?;
    let project = required(&input, "projectPath")?;
    let mut db =
        Connection::open_with_flags(required(&input, "file")?, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(350))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row=tx.query_row(
        "SELECT r.dispatchCommand,coalesce(nullif(r.accessMode,''),nullif(t.accessMode,''),'write'),r.dispatchReason
         FROM rounds r JOIN tasks t ON t.id=r.taskId
         WHERE r.id=?1 AND t.id=?2 AND r.requestId=?3 AND t.parentId=?4 AND t.model=?5
           AND t.projectPath=?6 AND t.writablePaths IS ?7 AND t.accessMode IS ?8
           AND r.batchId IS ?9 AND r.promotionToken IS ?10 AND r.queueState='queued'
           AND r.completion IS NULL AND r.localState IS NULL AND r.localError IS NULL
           AND r.rowid=(SELECT max(rowid) FROM rounds WHERE taskId=?2)
           AND NOT EXISTS(SELECT 1 FROM pending_stops WHERE roundId=?1)
           AND NOT EXISTS(SELECT 1 FROM directory_claims WHERE taskId=?2)
           AND NOT EXISTS(SELECT 1 FROM retired_tasks WHERE taskId=?2)",
        params![round,task,request,required(candidate,"parentId")?,required(candidate,"model")?,project,
        input["writablePaths"].as_str(),input["accessMode"].as_str(),input["batchId"].as_str(),input["previousToken"].as_str()],
        |r| Ok((r.get::<_,Option<String>>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?))
    ).optional()?;
    let Some((raw, mode, reason)) = row else {
        return Ok(json!({"status":"stale"}));
    };
    if let Some(batch) = input["batchId"].as_str() {
        if !crate::admission_deps::ready(&tx, round, batch, input["dependsOn"].as_str())
            .map_err(|_| Error::InvalidQuery)?
        {
            return Ok(json!({"status":"stale"}));
        }
    }
    let active = crate::promotion_rows::active(&tx).map_err(|_| Error::InvalidQuery)?;
    let (block, occupied) =
        evaluate(&input, candidate, &active, false).map_err(|_| Error::InvalidQuery)?;
    if reason.is_some_and(|r| !r.is_empty()) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::InvalidQuery)?
            .as_millis() as i64;
        if let Some(message) = crate::admission_backoff::check(&tx, &input, occupied, now)
            .map_err(|_| Error::InvalidQuery)?
        {
            // All automatically selected rounds in this screen share the
            // same model cooldown. Skip manual requests and changed owners.
            if input["cooldownGroup"].is_array() {
                tx.execute(
                    "UPDATE rounds SET queueReason=?1
                    WHERE id IN (SELECT value FROM json_each(?2)) AND queueState='queued'
                    AND coalesce(dispatchReason,'')<>'' AND queueReason IS NOT ?1
                    AND EXISTS(SELECT 1 FROM tasks WHERE id=rounds.taskId AND model=?3)",
                    params![
                        message,
                        input["cooldownGroup"].to_string(),
                        required(candidate, "model")?
                    ],
                )?;
                tx.commit()?;
                return Ok(json!({"status":"cooldown"}));
            }
            tx.execute(
                "UPDATE rounds SET queueReason=?1 WHERE id=?2 AND queueReason IS NOT ?1",
                params![message, round],
            )?;
            tx.commit()?;
            return Ok(json!({"status":"blocked"}));
        }
    }
    if block.is_some() {
        return Ok(json!({"status":"blocked"}));
    }
    let parsed = raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let Some(mut command) = parsed.filter(|v| {
        v["requestId"] == request
            && v["text"].is_string()
            && v["model"] == candidate["model"]
            && v["projectPath"] == project
    }) else {
        let reason = "派发指令缺失或损坏，已取消排队任务";
        tx.execute("UPDATE rounds SET queueState='cancelled',localState='cancelled',queueReason=?1,localError=?1,queuePosition=NULL WHERE id=?2",params![reason,round])?;
        tx.commit()?;
        return Ok(json!({"status":"cancelled"}));
    };
    let mut replacement = None;
    if let Some(deps) = input["deps"].as_array().filter(|d| !d.is_empty()) {
        let text = command["text"].as_str().unwrap();
        // A successful promotion may be fenced back into the queue. Its
        // persisted command already holds this round's pinned handoff.
        if command["cmcHandoffRound"] != round {
            command["text"] = Value::String(format!("{}\n\n{}", text, handoff(&tx, deps)?));
            command["cmcHandoffRound"] = Value::String(round.to_owned());
            replacement = Some(command.to_string());
        }
    }
    tx.execute(
        "INSERT INTO directory_claims(directory,taskId,mode) VALUES(?,?,?)",
        params![required(&input, "directory")?, task, mode],
    )?;
    if tx.execute("UPDATE rounds SET queueState=NULL,queueReason=NULL,queuePosition=NULL,queuedAt=NULL,
        admittedAt=cast(unixepoch('subsec')*1000 AS INTEGER),promotionToken=?,dispatchCommand=coalesce(?,dispatchCommand) WHERE id=? AND queueState='queued'",params![token,replacement,round])?!=1{
        return Err(Error::InvalidQuery);
    }
    tx.commit()?;
    Ok(json!({"status":"admitted"}))
}
