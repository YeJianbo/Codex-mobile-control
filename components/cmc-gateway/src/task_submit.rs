//! The first queue position and the active slot are mutually exclusive.
//! Decide and persist every member in one transaction. A retry must never
//! acquire ownership of an existing round; a mixed batch may reuse tasks
//! with the same identity checks as a single followup.
use rusqlite::{
    params, Connection, Error, OpenFlags, OptionalExtension, Result, TransactionBehavior,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::InvalidQuery)
}
fn expired(input: &Value) -> bool {
    input["deadlineMs"].as_u64().is_some_and(|deadline| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .is_ok_and(|now| now.as_millis() >= deadline as u128)
    })
}
fn status(code: &str) -> Value {
    json!({"status":code})
}

// A mixed batch marks each reused member with its own previousRound; a
// single followup keeps the top-level field for older callers.
fn previous_round<'a>(input: &'a Value, row: &'a Value, batch: bool) -> Result<Option<&'a str>> {
    match row.get("previousRound") {
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        None | Some(Value::Null) => {
            if batch {
                Ok(None)
            } else {
                match input.get("previousRound") {
                    None | Some(Value::Null) => Ok(None),
                    Some(Value::String(value)) => Ok(Some(value.as_str())),
                    Some(_) => Err(Error::InvalidQuery),
                }
            }
        }
        Some(_) => Err(Error::InvalidQuery),
    }
}

fn followup_status(
    tx: &rusqlite::Transaction<'_>,
    row: &Value,
    parent: &str,
    project_path: &str,
    previous: Option<&str>,
) -> Result<Option<&'static str>> {
    let Some(previous) = previous else {
        return Ok(None);
    };
    if previous.is_empty() {
        return Err(Error::InvalidQuery);
    }
    let task = text(row, "taskId")?;
    let child = text(&row["command"], "threadId")?;
    // A persisted completion can be corrected without advancing the round.
    // Never use an obsolete terminal verdict to admit the next batch.
    let version = row["previousVersion"].as_str();
    let current = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks t JOIN rounds r ON r.id=?5 AND r.taskId=t.id
            WHERE t.id=?1 AND t.parentId=?2 AND t.projectPath=?3 AND t.childId=?4
            AND r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=?1)
            AND (?6 IS NULL OR (t.hidden=0 AND t.workflowRunId IS NULL AND r.resultVersion=?6
                AND r.completion IS NOT NULL AND r.queueState IS NULL
                AND COALESCE(r.localError,'')='' AND COALESCE(r.localState,'')=''
                AND NOT EXISTS(SELECT 1 FROM directory_claims WHERE taskId=t.id)
                AND NOT EXISTS(SELECT 1 FROM pending_stops WHERE roundId=r.id))))",
        params![task, parent, project_path, child, previous, version],
        |r| r.get::<_, bool>(0),
    )?;
    if !current {
        return Ok(Some("changed"));
    }
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM retired_tasks WHERE taskId=?)",
        [task],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(Some("retired"));
    }
    Ok(None)
}

pub fn open(file: &str) -> Result<Connection> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(800))?;
    Ok(db)
}

pub fn write(db: &mut Connection, mut input: Value) -> Result<Value> {
    let batch = input["batchId"].as_str().is_some();
    let rows = input["rows"]
        .as_array()
        .filter(|r| !r.is_empty() && (batch || r.len() == 1))
        .ok_or(Error::InvalidQuery)?;
    let parent = text(&input, "parentId")?.to_owned();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if expired(&input) {
        return Ok(status("timeout"));
    }
    if batch {
        let id = text(&input, "batchId")?;
        if let Some((owner, digest)) = tx
            .query_row(
                "SELECT parentId,fingerprint FROM batches WHERE id=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            return Ok(status(
                if owner == parent && input["batchDigest"] == digest {
                    "duplicate"
                } else {
                    "conflict"
                },
            ));
        }
    } else {
        let row = &rows[0];
        let task = text(row, "taskId")?;
        let reuse = previous_round(&input, row, false)?;
        let followup = input["followup"] == true || reuse.is_some();
        if let Some((owner, digest)) = tx
            .query_row(
                "SELECT taskId,fingerprint FROM rounds WHERE id=?",
                [text(row, "roundId")?],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            return Ok(status(
                if (!followup || owner == task) && row["digest"] == digest {
                    "duplicate"
                } else {
                    "conflict"
                },
            ));
        }
        if followup {
            if reuse.is_none() {
                return Err(Error::InvalidQuery);
            }
            if let Some(code) =
                followup_status(&tx, row, &parent, text(&input, "projectPath")?, reuse)?
            {
                return Ok(status(code));
            }
        }
    }
    if batch {
        // Every member must address a distinct task so the batch never owns
        // two rounds of one task, and reused members re-run the same identity
        // checks as a single followup before anything is written.
        let project_path = text(&input, "projectPath")?;
        let mut seen = HashSet::new();
        for row in rows.iter() {
            if !seen.insert(text(row, "taskId")?) {
                return Ok(status("busy"));
            }
            let reuse = previous_round(&input, row, true)?;
            if let Some(code) = followup_status(&tx, row, &parent, project_path, reuse)? {
                return Ok(status(code));
            }
        }
        crate::submit_batch::insert(&tx, &input)?;
    }
    let mut active = crate::promotion_rows::active(&tx).map_err(|_| Error::InvalidQuery)?;
    let mut queued = Vec::new();
    let mut conflicts = Vec::new();
    let mut handoffs = serde_json::Map::new();
    let mut count = None;
    let limit = input["policy"]["maxQueue"]
        .as_i64()
        .ok_or(Error::InvalidQuery)?;
    let dependencies: Vec<_> = rows
        .iter()
        .filter_map(|row| row["handoff"].as_array())
        .flatten()
        .filter_map(|dep| dep["roundId"].as_str())
        .collect();
    let states =
        crate::promotion_deps::read(&tx, &dependencies).map_err(|_| Error::InvalidQuery)?;
    let mut data = input["rows"].take();
    let pending = data.as_array_mut().ok_or(Error::InvalidQuery)?;
    // Rank only admission attempts. Persist in submission order so a cache
    // deadline that expires in the queue cannot permanently change FIFO.
    let mut order: Vec<_> = (0..pending.len()).collect();
    let mut queues = vec![None; pending.len()];
    if let Some(now) = input["nowMs"].as_i64().filter(|_| batch) {
        order.sort_by_key(|&i| {
            let row = &pending[i];
            row["cacheUntilMs"]
                .as_i64()
                .filter(|&until| row["previousRound"].is_string() && until > now)
                .unwrap_or(i64::MAX)
        });
    }
    for index in order {
        let row = &mut pending[index];
        let task = text(row, "taskId")?.to_owned();
        let round = text(row, "roundId")?.to_owned();
        let candidate = json!({"taskId":task,"parentId":parent,"model":text(&row["command"],"model")?,"childId":row["command"]["threadId"]});
        if active.iter().any(|v| v["taskId"] == task) {
            return Ok(status("busy"));
        }
        let mut reason = row["depReason"].as_str().map(str::to_owned);
        if reason.is_none() {
            if let Some(deps) = row["handoff"].as_array().filter(|deps| !deps.is_empty()) {
                let mut waiting = Vec::new();
                for dep in deps {
                    if states.get(text(dep, "roundId")?).map(String::as_str) != Some("completed") {
                        waiting.push(text(dep, "label")?);
                    }
                }
                if !waiting.is_empty() {
                    let message = format!("等待前置任务完成：{}", waiting.join("、"));
                    reason = Some(crate::task_admission::prefix(&message, 200).to_owned());
                }
            }
        }
        if reason.is_none() {
            reason = crate::task_admission::evaluate(&input, &candidate, &active, true)
                .map_err(|_| Error::InvalidQuery)?
                .0;
        }
        if reason.is_none() {
            if let Some(message) = row["leaseReason"].as_str() {
                reason = Some(message.to_owned());
                conflicts.push(round.clone());
            }
        }
        if input["workflowMail"] == true {
            let valid=reason.is_none() && tx.query_row(
                "SELECT count(*) FROM peer_messages WHERE targetChildId=? AND hintClaim=?
                 AND hintUntil>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND state='inboxed' AND wokenAt IS NULL AND readAt IS NULL
                 AND (expiresAt IS NULL OR expiresAt>strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                params![text(&row["command"],"threadId")?,text(&input,"mailClaim")?],|r|r.get::<_,i64>(0))?==input["mailCount"].as_i64().ok_or(Error::InvalidQuery)?;
            if !valid {
                return Ok(status("workflow"));
            }
        }
        if let Some(message) = reason {
            let n = match count {
                Some(n) => n,
                None => tx.query_row(
                    "SELECT count(*) FROM rounds WHERE queueState='queued'",
                    [],
                    |r| r.get::<_, i64>(0),
                )?,
            };
            if n >= limit {
                return Ok(status("full"));
            }
            count = Some(n + 1);
            queued.push(round);
            queues[index] = Some((message, n + 1));
        } else {
            if let Some(deps) = row["handoff"].as_array().filter(|d| !d.is_empty()) {
                let original = text(&row["command"], "text")?;
                // Fresh commands are built by the host. Only the transaction
                // can attach the actual pinned dependency results.
                let section = crate::task_admission::handoff(&tx, deps)?;
                row["command"]["text"] = Value::String(format!("{original}\n\n{section}"));
                handoffs.insert(round, Value::String(section));
            }
            active.push(candidate);
        }
    }
    let mut withdrawals = Vec::new();
    for (row, queue) in pending.iter().zip(queues.iter()) {
        if input["withdraw"] == true && previous_round(&input, row, batch)?.is_some() {
            withdrawals.extend(crate::task_terminal::withdraw(&tx, text(row, "taskId")?)?);
        }
        crate::submit_rows::insert(
            &tx,
            &input,
            row,
            queue.as_ref().map(|(reason, pos)| (reason.as_str(), *pos)),
        )?;
    }
    if expired(&input) {
        return Ok(status("timeout"));
    }
    tx.commit()?;
    let mut result = json!({"status":"committed","queued":queued,"conflicts":conflicts,"withdrawals":withdrawals});
    if batch {
        result["handoffs"] = Value::Object(handoffs);
    }
    Ok(result)
}
