//! Read-only candidate screening. The final reservation still runs under
//! BEGIN IMMEDIATE and checks the actual leases and live host capacity.
//!
//! Screened candidates carry only compact dispatch facts (round header,
//! task fields without command/history, batch member and dependency labels).
//! Dependency labels are resolved in bounded batches only for emitted
//! candidates that need a fallback display name.
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[path = "huddle_conversation_view.rs"]
mod text_view;

struct MemberFacts {
    batch_id: String,
    depends_on: Option<String>,
}

struct Facts {
    round: Value,
    task: Value,
    task_id: String,
    round_batch_id: Option<String>,
    member: Option<MemberFacts>,
}

struct ParsedDep {
    key: Option<String>,
    task_id: String,
    round_id: String,
}

fn parse_deps(raw: Option<&str>) -> Vec<ParsedDep> {
    let Some(text) = raw.filter(|text| !text.is_empty()) else {
        return Vec::new();
    };
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let mut deps = Vec::new();
    for entry in entries {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let Some(task_id) = object.get("taskId").and_then(Value::as_str) else {
            continue;
        };
        let Some(round_id) = object.get("roundId").and_then(Value::as_str) else {
            continue;
        };
        deps.push(ParsedDep {
            key: object
                .get("key")
                .and_then(Value::as_str)
                .map(str::to_owned),
            task_id: task_id.to_owned(),
            round_id: round_id.to_owned(),
        });
    }
    deps
}

fn dispatch_command_text(raw: Option<&str>) -> String {
    let Some(raw) = raw.filter(|text| !text.is_empty()) else {
        return String::new();
    };
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => map
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        Ok(_) => String::new(),
        Err(_) => raw.to_owned(),
    }
}

fn command_label(raw: Option<&str>) -> Option<String> {
    let command = dispatch_command_text(raw);
    if command.is_empty() {
        return None;
    }
    let derived = text_view::derive_task_name(&command, 80);
    (!derived.is_empty()).then_some(derived)
}

// Resolve effective task display names (stored name, else first-command
// derivation) only for emitted candidates that need them. Commands stay in
// this reader process; only the clipped label enters the candidate facts.
fn load_labels(db: &Connection, ids: &HashSet<String>) -> Result<HashMap<String, String>, String> {
    let mut labels = HashMap::new();
    if ids.is_empty() {
        return Ok(labels);
    }
    let mut unique: Vec<&str> = ids.iter().map(String::as_str).collect();
    unique.sort_unstable();
    for chunk in unique.chunks(512) {
        let keys = serde_json::to_string(chunk).map_err(|e| e.to_string())?;
        let mut need_command = Vec::new();
        {
            let mut stmt = db
                .prepare("SELECT id,name FROM tasks WHERE id IN (SELECT value FROM json_each(?1))")
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query([keys]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let id: String = row.get(0).map_err(|e| e.to_string())?;
                let name: Option<String> = row.get(1).map_err(|e| e.to_string())?;
                if let Some(cleaned) = text_view::clean_task_display_name(name.as_deref()) {
                    labels.insert(id, cleaned);
                } else {
                    need_command.push(id);
                }
            }
        }
        if need_command.is_empty() {
            continue;
        }
        let command_keys = serde_json::to_string(&need_command).map_err(|e| e.to_string())?;
        let mut stmt = db
            .prepare(
                "SELECT t.id,(SELECT r.dispatchCommand FROM rounds r \
                 WHERE r.taskId=t.id ORDER BY r.rowid ASC LIMIT 1) \
                 FROM tasks t WHERE t.id IN (SELECT value FROM json_each(?1))",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([command_keys]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let id: String = row.get(0).map_err(|e| e.to_string())?;
            let raw: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            if let Some(label) = command_label(raw.as_deref()) {
                labels.insert(id, label);
            }
        }
    }
    Ok(labels)
}

fn read(
    db: &Connection,
    cache_window: bool,
) -> Result<(Vec<Value>, HashMap<String, Facts>, Vec<Value>), String> {
    let mut queued = Vec::new();
    let mut facts_by_round = HashMap::new();
    {
        // A previous gateway may still be running while the reader is updated.
        let timing = if cache_window {
            "r.cacheUntilMs,CAST(unixepoch(r.queuedAt,'subsec')*1000 AS INTEGER)"
        } else {
            "NULL,NULL"
        };
        let mut stmt = db
            .prepare(&format!(
                "SELECT r.id,r.taskId,t.parentId,t.model,r.batchId,b.dependsOn,coalesce(r.dispatchReason,'')<>'',{timing},\
                 r.requestId,r.queueState,r.queueReason,r.queuePosition,r.queuedAt,r.promotionToken,r.notifyParent,\
                 t.childId,t.projectPath,t.accessMode,t.writablePaths,b.batchId,r.leaseNoticeAt \
                 FROM rounds r JOIN tasks t ON t.id=r.taskId \
                 LEFT JOIN batch_members b ON b.roundId=r.id \
                 WHERE r.queueState='queued' ORDER BY r.rowid",
            ))
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let round_id: String = row.get(0).map_err(|e| e.to_string())?;
            let task_id: String = row.get(1).map_err(|e| e.to_string())?;
            let parent_id: String = row.get(2).map_err(|e| e.to_string())?;
            let model: String = row.get(3).map_err(|e| e.to_string())?;
            let batch_id: Option<String> = row.get(4).map_err(|e| e.to_string())?;
            let depends_on: Option<String> = row.get(5).map_err(|e| e.to_string())?;
            let automatic: bool = row.get(6).map_err(|e| e.to_string())?;
            let cache_until_ms: Option<i64> = row.get(7).map_err(|e| e.to_string())?;
            let queued_ms: Option<i64> = row.get(8).map_err(|e| e.to_string())?;
            let request_id: String = row.get(9).map_err(|e| e.to_string())?;
            let queue_state: Option<String> = row.get(10).map_err(|e| e.to_string())?;
            let queue_reason: Option<String> = row.get(11).map_err(|e| e.to_string())?;
            let queue_position: Option<i64> = row.get(12).map_err(|e| e.to_string())?;
            let queued_at: Option<String> = row.get(13).map_err(|e| e.to_string())?;
            let promotion_token: Option<String> = row.get(14).map_err(|e| e.to_string())?;
            let notify_parent: i64 = row
                .get::<_, Option<i64>>(15)
                .map_err(|e| e.to_string())?
                .unwrap_or(0);
            let child_id: Option<String> = row.get(16).map_err(|e| e.to_string())?;
            let project_path: String = row.get(17).map_err(|e| e.to_string())?;
            let access_mode: String = row.get(18).map_err(|e| e.to_string())?;
            let writable_paths: Option<String> = row.get(19).map_err(|e| e.to_string())?;
            let member_batch_id: Option<String> = row.get(20).map_err(|e| e.to_string())?;
            let lease_notice_at: Option<String> = row.get(21).map_err(|e| e.to_string())?;
            queued.push(json!({
                "roundId": &round_id,
                "taskId": &task_id,
                "parentId": &parent_id,
                "model": &model,
                "batchId": &batch_id,
                "dependsOn": &depends_on,
                "automatic": automatic,
                "cacheUntilMs": cache_until_ms,
                "queuedMs": queued_ms,
            }));
            facts_by_round.insert(
                round_id.clone(),
                Facts {
                    round: json!({
                        "id": &round_id,
                        "taskId": &task_id,
                        "requestId": &request_id,
                        "batchId": &batch_id,
                        "queueState": &queue_state,
                        "queueReason": &queue_reason,
                        "queuePosition": queue_position,
                        "queuedAt": &queued_at,
                        "promotionToken": &promotion_token,
                        "notifyParent": notify_parent,
                        "leaseNoticeAt": &lease_notice_at,
                    }),
                    task: json!({
                        "id": &task_id,
                        "parentId": &parent_id,
                        "model": &model,
                        "childId": &child_id,
                        "projectPath": &project_path,
                        "accessMode": &access_mode,
                        "writablePaths": &writable_paths,
                    }),
                    task_id,
                    round_batch_id: batch_id,
                    member: member_batch_id.map(|batch_id| MemberFacts {
                        batch_id,
                        depends_on,
                    }),
                },
            );
        }
    }
    if queued.is_empty() {
        return Ok((queued, HashMap::new(), Vec::new()));
    }
    Ok((queued, facts_by_round, crate::promotion_rows::active(db)?))
}

// A parent can reorder its own ready slots, never take another parent's slot.
// Once a cold request has waited one window it keeps its FIFO position.
fn prioritize_resumes(rows: &mut [Value], now: i64) {
    let mut slots: HashMap<String, Vec<usize>> = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        if row["blocked"] != true
            && row["queuedMs"]
                .as_i64()
                .is_some_and(|at| at > now - 300_000)
        {
            slots
                .entry(row["parentId"].as_str().unwrap().to_owned())
                .or_default()
                .push(index);
        }
    }
    for indices in slots.values() {
        if indices.len() < 2
            || !indices
                .iter()
                .any(|&i| rows[i]["cacheUntilMs"].as_i64().is_some_and(|at| at > now))
        {
            continue;
        }
        let mut items: Vec<_> = indices.iter().map(|&i| rows[i].take()).collect();
        items.sort_by_key(|row| {
            row["cacheUntilMs"]
                .as_i64()
                .filter(|&at| at > now)
                .unwrap_or(i64::MAX)
        });
        for (&index, item) in indices.iter().zip(items) {
            rows[index] = item;
        }
    }
}

pub fn run(
    db: &Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let (mut queued, mut facts_by_round, active) = read(db, input["nowMs"].is_i64())?;
    // Resolve each pinned dependency once, even for a wide fan-out. A later
    // follow-up of the same task cannot satisfy an old round's dependency.
    let mut edges = HashMap::new();
    let mut ids = HashSet::new();
    for (index, row) in queued.iter_mut().enumerate() {
        let Some(raw) = row["dependsOn"]
            .as_str()
            .filter(|s| !s.is_empty() && *s != "[]")
        else {
            continue;
        };
        let Ok(Value::Array(deps)) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        let mut pinned = Vec::new();
        for dep in deps {
            if dep["taskId"].is_string() {
                if let Some(id) = dep["roundId"].as_str() {
                    ids.insert(id.to_owned());
                    pinned.push(id.to_owned());
                }
            }
        }
        if !pinned.is_empty() {
            edges.insert(index, pinned);
        }
    }
    let mut failures = Vec::<String>::new();
    let mut failed_batches = HashSet::new();
    if !ids.is_empty() {
        let keys: Vec<_> = ids.iter().map(String::as_str).collect();
        let states = crate::promotion_deps::read(db, &keys)?;
        let mut index = 0;
        queued.retain(|row| {
            let deps = edges.get(&index);
            index += 1;
            let Some(deps) = deps else {
                return true;
            };
            let mut ready = true;
            for id in deps {
                match states.get(id).map(String::as_str) {
                    Some("completed") => {}
                    Some("failed" | "cancelled" | "interrupted" | "skipped") => {
                        if let Some(batch) = row["batchId"].as_str() {
                            if failed_batches.insert(batch.to_string()) {
                                failures.push(batch.to_string());
                            }
                        }
                        return false;
                    }
                    _ => ready = false,
                }
            }
            ready
        });
    }
    let dependency_wait = queued.is_empty() && failures.is_empty();
    if !queued.is_empty()
        && active.len()
            < input["policy"]["globalMax"]
                .as_u64()
                .ok_or("missing capacity")? as usize
    {
        for row in &mut queued {
            if let Some(fields) = row.as_object_mut() {
                fields.remove("dependsOn");
                fields.remove("batchId");
            }
        }
        let mut snapshot = json!({"policy":input["policy"]});
        snapshot["active"] = Value::Array(active);
        snapshot["candidates"] = Value::Array(queued);
        let filter = crate::scheduler::run(&snapshot)?;
        let candidates = snapshot["candidates"].as_array_mut().unwrap();
        let blocked = filter["blockedIndices"].as_array().unwrap();
        if blocked.len() != candidates.len() {
            for index in blocked {
                candidates[index.as_u64().unwrap() as usize]["blocked"] = Value::Bool(true);
            }
            if let Some(now) = input["nowMs"].as_i64() {
                prioritize_resumes(candidates, now);
            }
            let rows = std::mem::take(candidates);
            let mut label_ids = HashSet::new();
            for row in &rows {
                let Some(round_id) = row["roundId"].as_str() else {
                    continue;
                };
                let Some(facts) = facts_by_round.get(round_id) else {
                    continue;
                };
                if !facts
                    .round_batch_id
                    .as_deref()
                    .is_some_and(|batch| !batch.is_empty())
                {
                    continue;
                }
                label_ids.insert(facts.task_id.clone());
                if let Some(member) = &facts.member {
                    for dep in parse_deps(member.depends_on.as_deref()) {
                        if dep
                            .key
                            .as_deref()
                            .filter(|key| !key.is_empty())
                            .is_none()
                        {
                            label_ids.insert(dep.task_id);
                        }
                    }
                }
            }
            let labels = load_labels(db, &label_ids)?;
            for mut row in rows {
                if let Some(fields) = row.as_object_mut() {
                    fields.remove("queuedMs");
                    fields.remove("cacheUntilMs");
                }
                if let Some(round_id) = row["roundId"].as_str() {
                    if let Some(facts) = facts_by_round.remove(round_id) {
                        let has_batch = facts
                            .round_batch_id
                            .as_deref()
                            .is_some_and(|batch| !batch.is_empty());
                        let effective_name = labels.get(&facts.task_id).cloned();
                        let mut task = facts.task;
                        task["effectiveName"] = effective_name
                            .map(Value::String)
                            .unwrap_or(Value::Null);
                        let member = if has_batch {
                            match facts.member {
                                Some(member) => {
                                    let deps = parse_deps(member.depends_on.as_deref())
                                        .into_iter()
                                        .map(|dep| {
                                            let label = match dep
                                                .key
                                                .as_deref()
                                                .filter(|key| !key.is_empty())
                                            {
                                                Some(key) => key.to_owned(),
                                                None => labels
                                                    .get(&dep.task_id)
                                                    .cloned()
                                                    .unwrap_or_else(|| dep.task_id.clone()),
                                            };
                                            json!({
                                                "key": dep.key,
                                                "taskId": dep.task_id,
                                                "roundId": dep.round_id,
                                                "label": label,
                                            })
                                        })
                                        .collect::<Vec<_>>();
                                    json!({
                                        "batchId": member.batch_id,
                                        "dependsOn": member.depends_on,
                                        "deps": deps,
                                    })
                                }
                                None => Value::Null,
                            }
                        } else {
                            Value::Null
                        };
                        row["facts"] = json!({
                            "round": facts.round,
                            "task": task,
                            "member": member,
                        });
                    }
                }
                emit(row)?;
            }
        }
    }
    Ok(json!({"failedBatches":failures,"dependencyWait":dependency_wait}))
}
