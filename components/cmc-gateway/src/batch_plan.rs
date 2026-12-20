//! Resolve all batch identities and dependency edges in one read snapshot.
//! The admission transaction compares the pinned rounds again before writing.
use ring::digest::{digest, SHA256};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

fn id(kind: &str, batch: &str, n: usize) -> String {
    let bytes = digest(&SHA256, format!("{kind}\0{batch}\0{n}").as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in &bytes.as_ref()[..16] {
        write!(&mut hex, "{byte:02x}").unwrap();
    }
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..]
    )
}

pub fn read(db: &mut Connection, input: &Value) -> rusqlite::Result<Value> {
    let batch = input["batchId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let parent = input["parentId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let project = input["projectPath"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let rows = input["members"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = db.transaction()?;
    let mut keys = HashMap::new();
    let mut tasks = HashMap::new();
    let mut members = Vec::new();
    // The latest round joins the same snapshot as the task row. Only compact
    // terminal facts (state/request/cache time) are projected; the stored
    // completion body stays in this process.
    let mut existing=tx.prepare("SELECT t.id,t.model,t.effort,t.execution,t.name,t.childId,t.accessMode,t.writablePaths,t.taskPolicy,t.roleContext,t.createdAt,t.piAuto,
      r.id,
      r.requestId,r.queueState,r.localError,r.localState,
      CASE WHEN json_valid(r.completion) THEN CAST(json_extract(r.completion,'$.state') AS TEXT) END,
      CASE WHEN json_valid(r.completion) THEN CAST(json_extract(r.completion,'$.version') AS TEXT) END,
      CASE WHEN json_valid(r.completion) THEN CAST(json_extract(r.completion,'$.childId') AS TEXT) END,
      CASE WHEN json_valid(r.completion) THEN CAST(json_extract(r.completion,'$.lastModelAt') AS TEXT) END,
      r.resultVersion,
      EXISTS(SELECT 1 FROM directory_claims WHERE taskId=t.id),
      EXISTS(SELECT 1 FROM pending_stops WHERE roundId=r.id),
      t.piAuto IS NULL AND EXISTS(SELECT 1 FROM rounds ar WHERE ar.taskId=t.id AND ar.dispatchReason IS NOT NULL)
      FROM tasks t LEFT JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
      WHERE t.id=? AND t.parentId=? AND t.projectPath=? AND t.hidden=0 AND t.workflowRunId IS NULL")?;
    for (i, r) in rows.iter().enumerate() {
        let mut task = id("cross-harness-batch", batch, i);
        let mut member = json!({"roundId":id("cross-harness-batch-round",batch,i)});
        if let Some(old) = r["taskId"].as_str() {
            let found = existing
                .query_row(params![old, parent, project], |row| {
                    let opt = |j: usize| row.get::<_, Option<String>>(j);
                    let execution = opt(3)?;
                    let child_id = opt(5)?;
                    let previous_round = opt(12)?;
                    let mut previous = json!({"id":old,"parentId":parent,"projectPath":project,"hidden":0,
                   "model":opt(1)?,"effort":opt(2)?,"execution":execution.clone(),"name":opt(4)?,
                   "childId":child_id.clone(),"accessMode":opt(6)?,"writablePaths":opt(7)?,
                   "taskPolicy":opt(8)?,"roleContext":opt(9)?,"createdAt":opt(10)?,
                   "piAuto":row.get::<_,Option<i64>>(11)?,"previousRound":previous_round.clone()});
                    // Mirror persistedListing's eligibility: a versioned terminal
                    // receipt with no local recovery flags, no claim/stop hold and
                    // a completion identity that still matches this task/child.
                    let terminal_state = opt(17)?;
                    let result_version = opt(21)?;
                    let request_id = opt(13)?;
                    let eligible = terminal_state
                        .as_deref()
                        .is_some_and(|state| matches!(state, "completed" | "failed" | "interrupted"))
                        && previous_round.is_some()
                        && child_id.as_deref().is_some_and(|child| !child.is_empty())
                        && request_id.as_deref().is_some_and(|request| !request.is_empty())
                        && execution.as_deref().unwrap_or("direct") != "native-schedule"
                        && opt(14)?.is_none()
                        && opt(15)?.map_or(true, |value| value.is_empty())
                        && opt(16)?.map_or(true, |value| value.is_empty())
                        && result_version.as_deref().is_some_and(|version| !version.is_empty())
                        && opt(18)?.map_or(true, |version| version.is_empty() || Some(version.as_str()) == result_version.as_deref())
                        && opt(19)?.map_or(true, |child| child.is_empty() || Some(child.as_str()) == child_id.as_deref())
                        && !row.get::<_, bool>(22)?
                        && !row.get::<_, bool>(23)?;
                    if eligible {
                        previous["persistedTerminal"] = json!({"state":terminal_state,"version":result_version,"childId":child_id,"roundId":previous_round,"requestId":request_id,"lastModelAt":opt(20)?,"hasDispatchReason":row.get::<_,bool>(24)?});
                    }
                    Ok(previous)
                })
                .optional()?;
            let Some(previous) = found else {
                return Ok(json!({"error":"批次续派须使用本父会话、同项目的可用子任务"}));
            };
            if !previous["previousRound"].is_string() || !previous["childId"].is_string() {
                return Ok(json!({"error":"子任务会话未建立，无法续派"}));
            }
            member["previous"] = previous;
            task = old.to_owned();
        }
        if tasks.insert(task.clone(), i).is_some() {
            return Ok(json!({"error":"同一任务不能在一批中续派两次"}));
        }
        if let Some(k) = r["key"].as_str() {
            if keys.insert(k, i).is_some() {
                return Ok(json!({"error":format!("批次成员 key 重复：{k}")}));
            }
        }
        member["taskId"] = Value::String(task);
        members.push(member);
    }
    if keys
        .iter()
        .any(|(key, i)| tasks.get(*key).is_some_and(|n| n != i))
    {
        return Ok(json!({"error":"批次成员 key 与其他成员 taskId 冲突"}));
    }
    let mut external=tx.prepare("SELECT r.id FROM tasks t JOIN rounds r ON r.taskId=t.id WHERE t.id=? AND t.parentId=? ORDER BY r.rowid DESC LIMIT 1")?;
    let mut edges = vec![Vec::new(); rows.len()];
    for (i, r) in rows.iter().enumerate() {
        let mut deps = Vec::new();
        let mut seen = HashSet::new();
        let named = r["dependsOn"]
            .as_array()
            .ok_or(rusqlite::Error::InvalidQuery)?;
        for (key, after) in named
            .iter()
            .filter_map(Value::as_str)
            .map(|k| (k, false))
            .chain(r["afterTaskId"].as_str().map(|k| (k, true)))
        {
            let pos = if after {
                tasks.get(key)
            } else {
                keys.get(key).or_else(|| tasks.get(key))
            };
            if let Some(&j) = pos {
                if j == i {
                    return Ok(json!({"error":"批次依赖无效：禁止自依赖 (self dependency)"}));
                }
                if seen.insert(j) {
                    edges[i].push(j);
                    deps.push(json!({"key":rows[j]["key"],"taskId":members[j]["taskId"],"roundId":members[j]["roundId"]}));
                }
            } else if after {
                let Some(round) = external
                    .query_row(params![key, parent], |row| row.get::<_, String>(0))
                    .optional()?
                else {
                    return Ok(json!({"error":format!("批次成员 #{} 依赖未知任务：{key}",i+1)}));
                };
                deps.push(json!({"key":null,"taskId":key,"roundId":round}));
            } else {
                return Ok(json!({"error":format!("批次成员 #{} 依赖未知成员：{key}",i+1)}));
            }
        }
        members[i]["deps"] = Value::Array(deps);
    }
    let mut done = HashSet::new();
    while done.len() < rows.len() {
        let before = done.len();
        for (i, parents) in edges.iter().enumerate() {
            if parents.iter().all(|j| done.contains(j)) {
                done.insert(i);
            }
        }
        if done.len() == before {
            return Ok(json!({"error":"批次依赖无效：存在循环依赖 (cycle)"}));
        }
    }
    Ok(json!({"members":members}))
}
