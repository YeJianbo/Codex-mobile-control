//! Read the gateway-owned, active-first batch projection on a private pipe.
//! Keep command prompts and full terminal results out of the IPC payload.
use super::huddle_conversations::derived_name_from_row;
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{Map, Value};
use std::{collections::HashMap, time::Duration};

fn completion(text: &str) -> Value {
    let parsed: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let mut summary = Map::new();
    for key in ["state", "result", "error"] {
        if let Some(value) = parsed[key].as_str() {
            // The TS presenter applies the final 600 UTF-16 code unit limit.
            let value = if key == "state" {
                value.to_owned()
            } else {
                value.chars().take(600).collect()
            };
            summary.insert(key.into(), Value::String(value));
        }
    }
    Value::Object(summary)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing database")?;
    let limit = input["limit"]
        .as_i64()
        .ok_or("missing limit")?
        .clamp(1, 100);
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "open failed")?;
    db.busy_timeout(Duration::from_millis(50))
        .map_err(|_| "busy")?;
    let tx = db.unchecked_transaction().map_err(|_| "snapshot failed")?;
    let mut stmt = tx.prepare(
        "SELECT * FROM huddle_batch_rows_v1 WHERE priority<=? ORDER BY batchCreatedAt DESC,batchId DESC,ordinal"
    ).map_err(|_| "no batch view")?;
    let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut cursor = stmt.query([limit]).map_err(|_| "query failed")?;
    let mut rows = Vec::new();
    let mut unnamed = HashMap::new();
    let mut queued = HashMap::new();
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        let mut record = Map::new();
        for (i, key) in columns.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|_| "bad column")? {
                ValueRef::Null => continue,
                ValueRef::Integer(n) => Value::from(n),
                ValueRef::Text(bytes) => {
                    let text = std::str::from_utf8(bytes).map_err(|_| "bad text")?;
                    if key == "completion" && !text.is_empty() {
                        completion(text)
                    } else {
                        Value::String(text.to_owned())
                    }
                }
                _ => return Err("unsupported column".into()),
            };
            record.insert(key.clone(), value);
        }
        if let Some(id) = record.get("roundId").and_then(Value::as_str) {
            if record.get("queueState").and_then(Value::as_str) == Some("queued") {
                queued.insert(id.to_owned(), rows.len());
            }
            if record.get("hidden").and_then(Value::as_i64) != Some(1)
                && record
                    .get("workflowRunId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty()
                && ["label", "taskName"].iter().all(|key| {
                    derived_name_from_row(record.get(*key).and_then(Value::as_str), None).is_none()
                })
            {
                unnamed.insert(id.to_owned(), rows.len());
            }
        }
        rows.push(Value::Object(record));
    }
    drop(cursor);
    drop(stmt);
    // Derive only missing titles. Commands never cross the reader pipe.
    if !unnamed.is_empty() {
        let ids = serde_json::to_string(&unnamed.keys().collect::<Vec<_>>())
            .map_err(|_| "invalid batch ids")?;
        let mut names = tx.prepare("SELECT id,dispatchCommand FROM rounds WHERE id IN (SELECT value FROM json_each(?1))")
            .map_err(|_| "batch titles unavailable")?;
        let mut cursor = names.query([ids]).map_err(|_| "batch titles failed")?;
        while let Some(row) = cursor.next().map_err(|_| "batch title failed")? {
            let id: String = row.get(0).map_err(|_| "invalid round")?;
            let raw: Option<String> = row.get(1).map_err(|_| "invalid command")?;
            if let (Some(&idx), Some(name)) = (
                unnamed.get(&id),
                derived_name_from_row(None, raw.as_deref()),
            ) {
                rows[idx]["derivedLabel"] = Value::String(name);
            }
        }
    }
    if !queued.is_empty() {
        let mut positions = tx
            .prepare("SELECT id FROM rounds WHERE queueState='queued' ORDER BY rowid")
            .map_err(|_| "batch queue unavailable")?;
        let mut cursor = positions.query([]).map_err(|_| "batch queue failed")?;
        let mut position = 0_u64;
        while let Some(row) = cursor.next().map_err(|_| "batch queue row failed")? {
            position += 1;
            let id: String = row.get(0).map_err(|_| "invalid queued round")?;
            if let Some(idx) = queued.remove(&id) {
                rows[idx]["queuePosition"] = Value::from(position);
                if queued.is_empty() {
                    break;
                }
            }
        }
    }
    tx.commit().map_err(|_| "snapshot close failed")?;
    Ok(if input["view"] == "groups" {
        group_projection(&rows)
    } else {
        Value::Array(rows)
    })
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}

fn status(row: &Value) -> &str {
    let queue = text(row, "queueState");
    if matches!(queue, "queued" | "cancelled") {
        return queue;
    }
    if row["completion"].is_object() {
        return row["completion"]["state"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown");
    }
    let state = text(row, "localState");
    if !state.is_empty() {
        return state;
    }
    if text(row, "roundId").is_empty() {
        "pending"
    } else {
        "running"
    }
}

fn short_summary(value: &str) -> String {
    // The client caps summaries at 600 UTF-16 units, without a split surrogate.
    let mut remaining = 600;
    value
        .chars()
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect()
}

fn group_projection(rows: &[Value]) -> Value {
    let mut tasks = HashMap::new();
    let mut rounds = HashMap::new();
    for row in rows {
        let state = status(row);
        if !text(row, "taskId").is_empty() {
            tasks.insert(text(row, "taskId"), state);
            if !text(row, "roundId").is_empty() {
                rounds.insert(text(row, "roundId"), state);
            }
        }
    }
    let mut groups: Vec<Value> = Vec::new();
    // SQL orders each batch contiguously, then by member ordinal.
    for row in rows {
        let batch = text(row, "batchId");
        let task = text(row, "taskId");
        if batch.is_empty()
            || task.is_empty()
            || row["hidden"] == 1
            || !text(row, "workflowRunId").is_empty()
        {
            continue;
        }
        let parent = text(row, "parentId");
        let project = text(row, "projectPath");
        let created = text(row, "batchCreatedAt");
        let state = status(row);
        let name = derived_name_from_row(row["taskName"].as_str(), None);
        let label = derived_name_from_row(row["label"].as_str(), None)
            .or_else(|| name.clone())
            .or_else(|| row["derivedLabel"].as_str().map(str::to_owned));
        let mut member = serde_json::json!({
            "taskId":task, "participantId":task, "ordinal":row["ordinal"], "label":label,
            "name":name.as_ref().or(label.as_ref()), "currentTask":label, "parentId":parent,
            "workspace":project,"status":state,"startedAt":row["roundCreatedAt"],
            "updatedAt":row["roundCreatedAt"].as_str().unwrap_or(created)
        });
        for key in ["roundId", "model", "effort"] {
            if !text(row, key).is_empty() {
                member[key] = row[key].clone();
            }
        }
        let child = text(row, "childId");
        if !child.is_empty() && child != "unknown" {
            for key in ["childId", "agentId", "sessionId"] {
                member[key] = Value::from(child);
            }
        }
        if row["completion"].is_null()
            && text(row, "localState").is_empty()
            && state == "running"
            && !text(row, "requestId").is_empty()
        {
            member["liveRequestId"] = row["requestId"].clone();
        }
        let mut deps = Vec::new();
        let mut waiting = false;
        let reason = text(row, "queueReason");
        if let Ok(Value::Array(prior)) = serde_json::from_str::<Value>(text(row, "memberDependsOn"))
        {
            for dep in prior {
                let (Some(id), Some(round)) = (dep["taskId"].as_str(), dep["roundId"].as_str())
                else {
                    continue;
                };
                deps.push(Value::from(id));
                waiting |= match rounds.get(round).or_else(|| tasks.get(id)) {
                    Some(s) => *s != "completed",
                    None => [
                        "等待前置任务完成",
                        "Waiting for predecessor",
                        "Predecessor(s)",
                    ]
                    .iter()
                    .any(|p| reason.starts_with(p)),
                };
            }
        }
        if !deps.is_empty() {
            member["dependsOn"] = Value::Array(deps);
            member["dependencyMode"] = Value::from("all_success");
        }
        match text(row, "queueState") {
            "queued" => {
                member["waitingReason"] = Value::from(if waiting {
                    "waiting_dependency"
                } else if reason.starts_with("写租约冲突") {
                    "waiting_lease"
                } else {
                    "queued"
                });
                member["waitingSince"] = row["queuedAt"].clone();
                if row["queuePosition"].is_number() {
                    member["queuePosition"] = row["queuePosition"].clone();
                }
            }
            "cancelled" => {
                member["error"] = Value::String(short_summary(
                    row["localError"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("已取消排队任务"),
                ));
            }
            _ if row["completion"].is_object() => {
                for (field, key) in [("result", "resultSummary"), ("error", "error")] {
                    let val = text(&row["completion"], field);
                    if !val.is_empty() {
                        member[key] = Value::String(short_summary(val));
                    }
                }
            }
            _ if !text(row, "localState").is_empty() && !text(row, "localError").is_empty() => {
                member["error"] = Value::String(short_summary(text(row, "localError")));
            }
            _ => {}
        }
        if groups.last().is_none_or(|g| text(g, "batchId") != batch) {
            groups.push(serde_json::json!({"batchId":batch,"parentId":parent,"projectPath":project,
                "status":"completed","createdAt":created,"updatedAt":created,"wakeOn":text(row,"wakeOn"),
                "delivery":text(row,"delivery"),"members":[]}));
        }
        let group = groups.last_mut().unwrap();
        for stamp in [text(row, "receiptCreatedAt"), text(row, "roundCreatedAt")] {
            if stamp > text(group, "updatedAt") {
                group["updatedAt"] = Value::from(stamp);
            }
        }
        if group["status"] != "running" {
            match state.to_ascii_lowercase().as_str() {
                "failed" | "interrupted" | "cancelled" | "canceled" => {
                    group["status"] = Value::from("failed")
                }
                "completed" | "skipped" => {}
                _ => group["status"] = Value::from("running"),
            }
        }
        group["members"].as_array_mut().unwrap().push(member);
    }
    for group in &mut groups {
        if group["status"] != "running" {
            group["finishedAt"] = group["updatedAt"].clone();
        }
    }
    Value::Array(groups)
}
