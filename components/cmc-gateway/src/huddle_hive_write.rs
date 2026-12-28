//! Agent Hive atomic write operations executed inside `BEGIN IMMEDIATE`
//! transactions on `cross-harness.sqlite` via `cmc-write --huddle`.
//!
//! Covers:
//! - Phase 1: `postGroupBroadcast` (zero-token @mention wake routing)
//! - Phase 2: `createRoomTasks` / `claimRoomTask` / `completeRoomTask` (optimistic
//!   locking + SQLite-level file conflict detection + atomic review trigger) and
//!   `startBlindRound` / `submitBlindAnswer` (atomic reveal on full submission)
//! - Phase 3: `setSeatPolicy`, `proposeRoom` / `decideRoomProposal`, and
//!   `upsertApprovalRule` (same SQLite DB as Huddle rooms, avoiding cross-DB tx).

use rusqlite::{
    params, Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior,
};
use serde_json::{json, Value};
use std::collections::HashSet;

const TEXT_LIMIT: usize = 8000;
const MAX_BATCH_TASKS: usize = 64;
const MAX_MENTIONS: usize = 16;

fn bound(value: &str, limit: usize) -> String {
    let cleaned: String = value.chars().filter(|c| *c != '\0').collect();
    let mut units = 0usize;
    let mut out = String::new();
    for ch in cleaned.trim().chars() {
        let width = ch.len_utf16();
        if units + width > limit {
            break;
        }
        units += width;
        out.push(ch);
    }
    out
}

fn reject(status_code: u16, message: &str) -> Value {
    json!({ "error": message, "statusCode": status_code })
}

fn parse_string_array(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn now_iso(tx: &Transaction<'_>) -> rusqlite::Result<String> {
    tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })
}

fn bump_revision(tx: &Transaction<'_>) -> rusqlite::Result<u64> {
    let current: Option<String> = tx
        .query_row(
            "SELECT value FROM huddle_meta WHERE key='revision'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let base = current
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n as u64)
        .unwrap_or(0);
    let next = base + 1;
    tx.execute(
        "INSERT INTO huddle_meta(key,value) VALUES('revision',?1)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [next.to_string()],
    )?;
    Ok(next)
}

fn ensure_column(tx: &Transaction<'_>, table: &str, col: &str, sql_type: &str) -> rusqlite::Result<()> {
    let pragma = format!("PRAGMA table_info({table})");
    let mut stmt = tx.prepare(&pragma)?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .any(|name| name == col);
    if !exists {
        tx.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {sql_type}"), [])?;
    }
    Ok(())
}

/// Idempotently creates Agent Hive tables and migrates incremental columns on
/// `huddle_events` within the caller's `ensure` transaction.
pub fn ensure_schema(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    ensure_column(tx, "huddle_events", "mentionsJson", "TEXT")?;
    ensure_column(tx, "huddle_events", "blindRoundId", "TEXT")?;
    tx.execute_batch(
        "
  CREATE TABLE IF NOT EXISTS huddle_room_tasks(
    taskId TEXT PRIMARY KEY,
    groupId TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    assigneeAgentId TEXT,
    filesJson TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    reviewRound INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS huddle_room_tasks_group ON huddle_room_tasks(groupId, status, taskId);
  CREATE TABLE IF NOT EXISTS huddle_blind_rounds(
    roundId TEXT PRIMARY KEY,
    groupId TEXT NOT NULL,
    promptEventId TEXT NOT NULL,
    participantIdsJson TEXT NOT NULL,
    status TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    revealedAt TEXT);
  CREATE INDEX IF NOT EXISTS huddle_blind_rounds_group ON huddle_blind_rounds(groupId, status);
  CREATE TABLE IF NOT EXISTS huddle_seat_policies(
    groupId TEXT NOT NULL,
    agentId TEXT NOT NULL,
    tier TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY(groupId, agentId));
  CREATE TABLE IF NOT EXISTS huddle_room_proposals(
    proposalId TEXT PRIMARY KEY,
    callerAgentId TEXT NOT NULL,
    title TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'free',
    memberAgentIdsJson TEXT NOT NULL DEFAULT '[]',
    seatPoliciesJson TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    createdGroupId TEXT,
    requestId TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS huddle_room_proposals_req
    ON huddle_room_proposals(requestId) WHERE requestId IS NOT NULL;
  CREATE TABLE IF NOT EXISTS huddle_approval_rules(
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    groupId TEXT,
    turnId TEXT,
    agentId TEXT,
    approvalType TEXT NOT NULL,
    pattern TEXT,
    decision TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    expiresAt TEXT);
  CREATE INDEX IF NOT EXISTS huddle_approval_rules_scope
    ON huddle_approval_rules(scope, groupId, turnId, agentId);
  ",
    )?;
    Ok(())
}

fn load_active_group_members(
    tx: &Transaction<'_>,
    group_id: &str,
) -> rusqlite::Result<Result<Vec<String>, Value>> {
    let row: Option<(String, String)> = tx
        .query_row(
            "SELECT status, memberAgentIds FROM huddle_groups WHERE groupId=?1",
            [group_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((status, members_raw)) = row else {
        return Ok(Err(reject(404, "协作组不存在")));
    };
    if status != "active" {
        return Ok(Err(reject(400, "协作组已解散")));
    }
    Ok(Ok(parse_string_array(&members_raw)))
}

fn normalize_file_path(raw: &str) -> Option<String> {
    let cleaned = raw.replace('\\', "/").trim().to_owned();
    if cleaned.is_empty() || cleaned.contains('\0') {
        return None;
    }
    let lowered = if cfg!(windows) {
        cleaned.to_ascii_lowercase()
    } else {
        cleaned
    };
    let trimmed = lowered.trim_start_matches("./").trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    // Reject parent-traversal segments so callers cannot bypass overlap checks.
    if trimmed.split('/').any(|seg| seg == "..") {
        return None;
    }
    Some(trimmed.to_owned())
}

fn paths_overlap(a: &str, b: &str) -> bool {
    a == b
        || a.starts_with(&format!("{b}/"))
        || b.starts_with(&format!("{a}/"))
}

fn valid_tier(tier: &str) -> bool {
    matches!(tier, "ask" | "plan" | "readonly" | "auto_edit" | "full")
}

/// Single-transaction broadcast write into `huddle_events`. Returns only
/// explicit `@mentions` belonging to the group (excluding the sender) as
/// `wakeTargets[]` so unmentioned members are never woken.
pub fn post_group_broadcast(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let event = &input["event"];
    let group_id = event["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let event_id = event["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let from_agent_id = event["fromAgentId"].as_str().filter(|s| !s.is_empty());
    let text = bound(event["text"].as_str().unwrap_or_default(), TEXT_LIMIT);
    if text.is_empty() {
        return Ok(reject(400, "消息不能为空"));
    }
    let generation = event["generation"].as_i64().unwrap_or(1);
    let client_request_id = event["clientRequestId"].as_str().filter(|s| !s.is_empty());
    let blind_round_id = event["blindRoundId"].as_str().filter(|s| !s.is_empty());
    let requested_mentions: Vec<String> = input["mentions"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(MAX_MENTIONS)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let members = match load_active_group_members(&tx, group_id)? {
        Ok(m) => m,
        Err(err) => return Ok(err),
    };
    let member_set: HashSet<&str> = members.iter().map(String::as_str).collect();
    if let Some(sender) = from_agent_id {
        if !member_set.contains(sender) {
            return Ok(reject(400, "发送者 Agent 不在该协作组中"));
        }
    }

    let mut wake_targets: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for target in requested_mentions {
        if from_agent_id == Some(target.as_str()) {
            continue;
        }
        if member_set.contains(target.as_str()) && seen.insert(target.clone()) {
            wake_targets.push(target);
        }
    }
    let mentions_json = serde_json::to_string(&wake_targets).unwrap_or_else(|_| "[]".into());
    let created_at = event["createdAt"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or(now_iso(&tx)?);

    match tx.execute(
        "INSERT INTO huddle_events(id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt,mentionsJson,blindRoundId)
         VALUES(?1,?2,'peer_message',?3,NULL,?4,?5,?6,NULL,?7,?8,?9)",
        params![
            event_id,
            group_id,
            from_agent_id,
            text,
            generation,
            client_request_id,
            created_at,
            mentions_json,
            blind_round_id,
        ],
    ) {
        Ok(_) => {
            let revision = bump_revision(&tx)?;
            tx.commit()?;
            Ok(json!({
                "duplicate": false,
                "revision": revision,
                "wakeTargets": wake_targets,
                "event": {
                    "id": event_id,
                    "groupId": group_id,
                    "kind": "peer_message",
                    "fromAgentId": from_agent_id,
                    "toAgentId": Value::Null,
                    "text": text,
                    "generation": generation,
                    "mentions": wake_targets,
                    "blindRoundId": blind_round_id,
                    "createdAt": created_at,
                }
            }))
        }
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == ErrorCode::ConstraintViolation && client_request_id.is_some() =>
        {
            let req_id = client_request_id.unwrap();
            let raced: Option<(String, String, Option<String>, String, i64, String, Option<String>, Option<String>)> = tx
                .query_row(
                    "SELECT id,groupId,fromAgentId,text,generation,createdAt,mentionsJson,blindRoundId
                     FROM huddle_events WHERE groupId=?1 AND clientRequestId=?2",
                    params![group_id, req_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                        ))
                    },
                )
                .optional()?;
            if let Some((id, gid, from_id, old_text, gen, stamp, old_mentions, old_blind)) = raced {
                if from_id.as_deref() == from_agent_id && old_text == text {
                    let existing_mentions = old_mentions
                        .as_deref()
                        .map(parse_string_array)
                        .unwrap_or_default();
                    return Ok(json!({
                        "duplicate": true,
                        "wakeTargets": [],
                        "event": {
                            "id": id,
                            "groupId": gid,
                            "kind": "peer_message",
                            "fromAgentId": from_id,
                            "toAgentId": Value::Null,
                            "text": old_text,
                            "generation": gen,
                            "mentions": existing_mentions,
                            "blindRoundId": old_blind,
                            "createdAt": stamp,
                        }
                    }));
                }
            }
            Ok(reject(400, "请求编号已用于其他群播消息"))
        }
        Err(err) => Err(err),
    }
}

pub fn create_room_tasks(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let raw_tasks = input["tasks"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    if raw_tasks.is_empty() || raw_tasks.len() > MAX_BATCH_TASKS {
        return Ok(reject(400, "任务数量需在 1 到 64 之间"));
    }

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    if let Err(err) = load_active_group_members(&tx, group_id)? {
        return Ok(err);
    }
    let stamp = now_iso(&tx)?;
    let mut created = Vec::with_capacity(raw_tasks.len());
    for item in raw_tasks {
        let task_id = item["taskId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(rusqlite::Error::InvalidQuery)?;
        let title = bound(item["title"].as_str().unwrap_or_default(), 200);
        if title.is_empty() {
            return Ok(reject(400, "任务标题不能为空"));
        }
        let files: Vec<String> = item["files"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter_map(normalize_file_path)
                    .take(64)
                    .collect()
            })
            .unwrap_or_default();
        let files_json = serde_json::to_string(&files).unwrap_or_else(|_| "[]".into());
        let changed = tx.execute(
            "INSERT INTO huddle_room_tasks(taskId,groupId,title,status,assigneeAgentId,filesJson,revision,reviewRound,createdAt,updatedAt)
             VALUES(?1,?2,?3,'open',NULL,?4,1,0,?5,?5)
             ON CONFLICT(taskId) DO NOTHING",
            params![task_id, group_id, title, files_json, stamp],
        )?;
        if changed > 0 {
            created.push(json!({
                "taskId": task_id,
                "groupId": group_id,
                "title": title,
                "status": "open",
                "assigneeAgentId": Value::Null,
                "files": files,
                "revision": 1,
                "reviewRound": 0,
                "createdAt": stamp,
                "updatedAt": stamp,
            }));
        }
    }
    let revision = if created.is_empty() {
        tx.query_row(
            "SELECT value FROM huddle_meta WHERE key='revision'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
    } else {
        bump_revision(&tx)?
    };
    tx.commit()?;
    Ok(json!({ "tasks": created, "revision": revision }))
}

pub fn claim_room_task(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let task_id = input["taskId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let assignee = input["assigneeAgentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let expected_revision = input["expectedRevision"].as_i64();
    let requested_files: Option<Vec<String>> = input["files"].as_array().map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .filter_map(normalize_file_path)
            .take(64)
            .collect()
    });

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let members = match load_active_group_members(&tx, group_id)? {
        Ok(m) => m,
        Err(err) => return Ok(err),
    };
    if !members.iter().any(|m| m == assignee) {
        return Ok(reject(403, "认领者不在该协作组中"));
    }

    let row: Option<(String, String, Option<String>, String, i64, i64, String)> = tx
        .query_row(
            "SELECT title,status,assigneeAgentId,filesJson,revision,reviewRound,createdAt
             FROM huddle_room_tasks WHERE taskId=?1 AND groupId=?2",
            params![task_id, group_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?;
    let Some((title, status, current_assignee, files_raw, current_rev, review_round, created_at)) = row else {
        return Ok(reject(404, "看板任务不存在"));
    };
    if let Some(exp) = expected_revision {
        if exp != current_rev {
            return Ok(reject(409, "任务版本已变化，请刷新后重试"));
        }
    }
    if status != "open" && !(status == "claimed" && current_assignee.as_deref() == Some(assignee)) {
        return Ok(reject(409, "任务已被认领或已结项"));
    }
    let files = requested_files.unwrap_or_else(|| {
        parse_string_array(&files_raw)
            .into_iter()
            .filter_map(|p| normalize_file_path(&p))
            .collect()
    });

    // Durable file-overlap check inside SQLite so process restarts cannot lose
    // conflict protection held by in-memory WriteLeaseRegistry.
    if !files.is_empty() {
        let mut stmt = tx.prepare(
            "SELECT taskId, assigneeAgentId, filesJson FROM huddle_room_tasks
             WHERE groupId=?1 AND taskId!=?2 AND status='claimed'",
        )?;
        let others = stmt
            .query_map(params![group_id, task_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (other_id, other_owner, other_files_raw) in others {
            if other_owner.as_deref() == Some(assignee) {
                continue;
            }
            let other_files = parse_string_array(&other_files_raw);
            for mine in &files {
                for theirs in &other_files {
                    if let Some(norm_theirs) = normalize_file_path(theirs) {
                        if paths_overlap(mine, &norm_theirs) {
                            return Ok(json!({
                                "error": format!("文件范围与进行中任务 {other_id} 冲突: {mine}"),
                                "statusCode": 409,
                                "conflictTaskId": other_id,
                                "conflictPath": mine,
                            }));
                        }
                    }
                }
            }
        }
    }

    let stamp = now_iso(&tx)?;
    let files_json = serde_json::to_string(&files).unwrap_or_else(|_| "[]".into());
    let next_rev = current_rev + 1;
    let changed = tx.execute(
        "UPDATE huddle_room_tasks
         SET status='claimed', assigneeAgentId=?1, filesJson=?2, revision=?3, updatedAt=?4
         WHERE taskId=?5 AND groupId=?6 AND revision=?7",
        params![assignee, files_json, next_rev, stamp, task_id, group_id, current_rev],
    )?;
    if changed == 0 {
        return Ok(reject(409, "任务并发认领冲突，请刷新后重试"));
    }
    let bus_rev = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "task": {
            "taskId": task_id,
            "groupId": group_id,
            "title": title,
            "status": "claimed",
            "assigneeAgentId": assignee,
            "files": files,
            "revision": next_rev,
            "reviewRound": review_round,
            "createdAt": created_at,
            "updatedAt": stamp,
        },
        "revision": bus_rev,
    }))
}

pub fn complete_room_task(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let task_id = input["taskId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let actor = input["actorAgentId"].as_str().filter(|s| !s.is_empty());
    let expected_revision = input["expectedRevision"].as_i64();
    let target_status = match input["status"].as_str() {
        Some(s @ ("done" | "closed" | "open")) => s,
        Some(_) => return Ok(reject(400, "无效的任务目标状态")),
        None => "done",
    };

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let members = match load_active_group_members(&tx, group_id)? {
        Ok(m) => m,
        Err(err) => return Ok(err),
    };
    if let Some(caller) = actor {
        if !members.iter().any(|m| m == caller) {
            return Ok(reject(403, "操作者不在该协作组中"));
        }
    }
    let row: Option<(String, String, Option<String>, String, i64, i64, String)> = tx
        .query_row(
            "SELECT title,status,assigneeAgentId,filesJson,revision,reviewRound,createdAt
             FROM huddle_room_tasks WHERE taskId=?1 AND groupId=?2",
            params![task_id, group_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?;
    let Some((title, current_status, current_assignee, files_raw, current_rev, review_round, created_at)) = row else {
        return Ok(reject(404, "看板任务不存在"));
    };
    if let Some(exp) = expected_revision {
        if exp != current_rev {
            return Ok(reject(409, "任务版本已变化，请刷新后重试"));
        }
    }
    if let Some(caller) = actor {
        if current_status == "closed" && target_status != "closed" {
            return Ok(reject(409, "任务已关闭，仅人类管理者可重新打开"));
        }
        if current_status == "reviewing" && target_status == "done" {
            return Ok(reject(409, "任务已在审查中，不能退回已完成"));
        }
        if current_status == "claimed" && current_assignee.as_deref() != Some(caller) {
            return Ok(reject(403, "仅任务认领人或人类管理者可以结项该任务"));
        }
    }
    let files: Vec<String> = input["files"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(normalize_file_path)
                .take(64)
                .collect()
        })
        .unwrap_or_else(|| parse_string_array(&files_raw));
    let files_json = serde_json::to_string(&files).unwrap_or_else(|_| "[]".into());
    let next_assignee = if target_status == "open" {
        None
    } else {
        current_assignee.clone()
    };
    let stamp = now_iso(&tx)?;
    let next_rev = current_rev + 1;
    let changed = tx.execute(
        "UPDATE huddle_room_tasks
         SET status=?1, assigneeAgentId=?2, filesJson=?3, revision=?4, updatedAt=?5
         WHERE taskId=?6 AND groupId=?7 AND revision=?8",
        params![
            target_status,
            next_assignee,
            files_json,
            next_rev,
            stamp,
            task_id,
            group_id,
            current_rev
        ],
    )?;
    if changed == 0 {
        return Ok(reject(409, "任务并发更新冲突，请刷新后重试"));
    }

    // Atomic auto-review gate: when every task in the group is `done` and no
    // task is already `reviewing`, flip the whole group to `reviewing` once.
    let (total, done, reviewing): (i64, i64, i64) = tx.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(CASE WHEN status='done' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN status='reviewing' THEN 1 ELSE 0 END), 0)
         FROM huddle_room_tasks WHERE groupId=?1",
        [group_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut auto_review_required = false;
    let mut final_status = target_status.to_owned();
    let mut final_rev = next_rev;
    let mut final_review_round = review_round;
    if total > 0 && done == total && reviewing == 0 {
        tx.execute(
            "UPDATE huddle_room_tasks
             SET status='reviewing', reviewRound=reviewRound+1, revision=revision+1, updatedAt=?1
             WHERE groupId=?2 AND status='done'",
            params![stamp, group_id],
        )?;
        auto_review_required = true;
        final_status = "reviewing".to_owned();
        final_rev += 1;
        final_review_round += 1;
    }

    let bus_rev = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "task": {
            "taskId": task_id,
            "groupId": group_id,
            "title": title,
            "status": final_status,
            "assigneeAgentId": next_assignee,
            "files": files,
            "revision": final_rev,
            "reviewRound": final_review_round,
            "createdAt": created_at,
            "updatedAt": stamp,
        },
        "releasedFiles": parse_string_array(&files_raw),
        "autoReviewRequired": auto_review_required,
        "revision": bus_rev,
    }))
}

pub fn start_blind_round(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let round_id = input["roundId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let prompt_event_id = input["promptEventId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let prompt_text = bound(input["prompt"].as_str().unwrap_or_default(), TEXT_LIMIT);
    if prompt_text.is_empty() {
        return Ok(reject(400, "盲答题目不能为空"));
    }
    let from_agent_id = input["fromAgentId"].as_str().filter(|s| !s.is_empty());

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let members = match load_active_group_members(&tx, group_id)? {
        Ok(m) => m,
        Err(err) => return Ok(err),
    };
    let member_set: HashSet<&str> = members.iter().map(String::as_str).collect();
    let mut participants: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(arr) = input["participantIds"].as_array() {
        for v in arr {
            if let Some(id) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if member_set.contains(id) && seen.insert(id.to_owned()) {
                    participants.push(id.to_owned());
                }
            }
        }
    } else {
        for m in members {
            if from_agent_id != Some(m.as_str()) && seen.insert(m.clone()) {
                participants.push(m);
            }
        }
    }
    if participants.is_empty() {
        return Ok(reject(400, "盲答至少需要一名组内参与者"));
    }
    let participants_json = serde_json::to_string(&participants).unwrap_or_else(|_| "[]".into());
    let stamp = now_iso(&tx)?;

    tx.execute(
        "INSERT INTO huddle_events(id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt,mentionsJson,blindRoundId)
         VALUES(?1,?2,'peer_message',?3,NULL,?4,1,NULL,NULL,?5,?6,NULL)",
        params![prompt_event_id, group_id, from_agent_id, prompt_text, stamp, participants_json],
    )?;
    tx.execute(
        "INSERT INTO huddle_blind_rounds(roundId,groupId,promptEventId,participantIdsJson,status,createdAt,revealedAt)
         VALUES(?1,?2,?3,?4,'open',?5,NULL)",
        params![round_id, group_id, prompt_event_id, participants_json, stamp],
    )?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "round": {
            "roundId": round_id,
            "groupId": group_id,
            "promptEventId": prompt_event_id,
            "participantIds": participants,
            "status": "open",
            "submittedIds": [],
            "createdAt": stamp,
            "revealedAt": Value::Null,
        },
        "wakeTargets": participants,
        "revision": revision,
    }))
}

pub fn submit_blind_answer(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let round_id = input["roundId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let caller = input["fromAgentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let event_id = input["eventId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let text = bound(input["text"].as_str().unwrap_or_default(), TEXT_LIMIT);
    if text.is_empty() {
        return Ok(reject(400, "回答内容不能为空"));
    }

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    if let Err(err) = load_active_group_members(&tx, group_id)? {
        return Ok(err);
    }
    let row: Option<(String, String, String, String, Option<String>)> = tx
        .query_row(
            "SELECT promptEventId,participantIdsJson,status,createdAt,revealedAt
             FROM huddle_blind_rounds WHERE roundId=?1 AND groupId=?2",
            params![round_id, group_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((prompt_event_id, participants_raw, status, created_at, mut revealed_at)) = row else {
        return Ok(reject(404, "盲答轮次不存在"));
    };
    let participants = parse_string_array(&participants_raw);
    if !participants.iter().any(|p| p == caller) {
        return Ok(reject(403, "当前 Agent 不在该盲答轮次参与者列表中"));
    }
    let already_submitted: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM huddle_events WHERE groupId=?1 AND blindRoundId=?2 AND fromAgentId=?3)",
        params![group_id, round_id, caller],
        |r| r.get(0),
    )?;
    if already_submitted {
        return Ok(reject(409, "本轮盲答已提交，不能重复作答"));
    }
    if status != "open" {
        return Ok(reject(409, "本轮盲答已揭晓，不能再提交"));
    }

    let stamp = now_iso(&tx)?;
    tx.execute(
        "INSERT INTO huddle_events(id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt,mentionsJson,blindRoundId)
         VALUES(?1,?2,'handoff',?3,NULL,?4,1,NULL,NULL,?5,'[]',?6)",
        params![event_id, group_id, caller, text, stamp, round_id],
    )?;

    let submitted: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT fromAgentId FROM huddle_events
             WHERE groupId=?1 AND blindRoundId=?2 AND fromAgentId IS NOT NULL",
        )?;
        let list = stmt
            .query_map(params![group_id, round_id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        list
    };

    let submitted_set: HashSet<&str> = submitted.iter().map(String::as_str).collect();
    let all_done = !participants.is_empty()
        && participants
            .iter()
            .all(|p| submitted_set.contains(p.as_str()));
    let mut final_status = status;
    let mut revealed_now = false;
    if final_status == "open" && all_done {
        tx.execute(
            "UPDATE huddle_blind_rounds SET status='revealed', revealedAt=?1 WHERE roundId=?2 AND status='open'",
            params![stamp, round_id],
        )?;
        final_status = "revealed".to_owned();
        revealed_at = Some(stamp.clone());
        revealed_now = true;
    }

    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "eventId": event_id,
        "round": {
            "roundId": round_id,
            "groupId": group_id,
            "promptEventId": prompt_event_id,
            "participantIds": participants,
            "submittedIds": submitted,
            "status": final_status,
            "createdAt": created_at,
            "revealedAt": revealed_at,
        },
        "revealedNow": revealed_now,
        "revision": revision,
    }))
}

pub fn set_seat_policy(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let agent_id = input["agentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tier = input["tier"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    if !valid_tier(tier) {
        return Ok(reject(400, "席位权限档位无效（仅支持 ask/plan/readonly/auto_edit/full）"));
    }

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let members = match load_active_group_members(&tx, group_id)? {
        Ok(m) => m,
        Err(err) => return Ok(err),
    };
    if !members.iter().any(|m| m == agent_id) {
        return Ok(reject(404, "目标 Agent 不在该协作组中"));
    }
    let stamp = now_iso(&tx)?;
    tx.execute(
        "INSERT INTO huddle_seat_policies(groupId,agentId,tier,updatedAt) VALUES(?1,?2,?3,?4)
         ON CONFLICT(groupId,agentId) DO UPDATE SET tier=excluded.tier, updatedAt=excluded.updatedAt",
        params![group_id, agent_id, tier, stamp],
    )?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "seatPolicy": {
            "groupId": group_id,
            "agentId": agent_id,
            "tier": tier,
            "updatedAt": stamp,
        },
        "revision": revision,
    }))
}

pub fn propose_room(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let proposal_id = input["proposalId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let caller = input["callerAgentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let title = bound(input["title"].as_str().unwrap_or_default(), 120);
    if title.is_empty() {
        return Ok(reject(400, "房间标题不能为空"));
    }
    let mode = match input["mode"].as_str().unwrap_or("free") {
        m @ ("free" | "split_work" | "blind") => m,
        _ => return Ok(reject(400, "房间模式无效（仅支持 free/split_work/blind）")),
    };
    let member_ids: Vec<String> = input["memberAgentIds"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(16)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let seat_policies = input["seatPolicies"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    for (_, val) in &seat_policies {
        if !val.as_str().is_some_and(valid_tier) {
            return Ok(reject(400, "提案包含无效的席位权限档位"));
        }
    }
    let request_id = input["requestId"].as_str().filter(|s| !s.is_empty());

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let stamp = now_iso(&tx)?;
    let members_json = serde_json::to_string(&member_ids).unwrap_or_else(|_| "[]".into());
    let policies_json = serde_json::to_string(&seat_policies).unwrap_or_else(|_| "{}".into());

    match tx.execute(
        "INSERT INTO huddle_room_proposals(proposalId,callerAgentId,title,mode,memberAgentIdsJson,seatPoliciesJson,status,createdGroupId,requestId,createdAt,updatedAt)
         VALUES(?1,?2,?3,?4,?5,?6,'pending',NULL,?7,?8,?8)",
        params![proposal_id, caller, title, mode, members_json, policies_json, request_id, stamp],
    ) {
        Ok(_) => {
            let revision = bump_revision(&tx)?;
            tx.commit()?;
            Ok(json!({
                "proposal": {
                    "proposalId": proposal_id,
                    "callerAgentId": caller,
                    "title": title,
                    "mode": mode,
                    "memberAgentIds": member_ids,
                    "seatPolicies": seat_policies,
                    "status": "pending",
                    "createdGroupId": Value::Null,
                    "createdAt": stamp,
                    "updatedAt": stamp,
                },
                "revision": revision,
            }))
        }
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == ErrorCode::ConstraintViolation && request_id.is_some() =>
        {
            Ok(reject(409, "重复的建房提案请求编号"))
        }
        Err(err) => Err(err),
    }
}

pub fn decide_room_proposal(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let proposal_id = input["proposalId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let decision = match input["decision"].as_str() {
        Some(d @ ("approved" | "rejected")) => d,
        _ => return Ok(reject(400, "审批决定仅支持 approved 或 rejected")),
    };
    let created_group_id = input["createdGroupId"].as_str().filter(|s| !s.is_empty());

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let row: Option<(String, String, String, String, String, String, Option<String>, String)> = tx
        .query_row(
            "SELECT callerAgentId,title,mode,memberAgentIdsJson,seatPoliciesJson,status,createdGroupId,createdAt
             FROM huddle_room_proposals WHERE proposalId=?1",
            [proposal_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )
        .optional()?;
    let Some((caller, title, mode, members_raw, policies_raw, status, old_gid, created_at)) = row else {
        return Ok(reject(404, "建房提案不存在"));
    };
    if status != "pending" {
        return Ok(reject(409, "该建房提案已处理"));
    }
    let stamp = now_iso(&tx)?;
    let changed = tx.execute(
        "UPDATE huddle_room_proposals SET status=?1, createdGroupId=?2, updatedAt=?3
         WHERE proposalId=?4 AND status='pending'",
        params![decision, created_group_id, stamp, proposal_id],
    )?;
    if changed == 0 {
        return Ok(reject(409, "该建房提案已处理"));
    }
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "proposal": {
            "proposalId": proposal_id,
            "callerAgentId": caller,
            "title": title,
            "mode": mode,
            "memberAgentIds": parse_string_array(&members_raw),
            "seatPolicies": serde_json::from_str::<Value>(&policies_raw).unwrap_or_else(|_| json!({})),
            "status": decision,
            "createdGroupId": created_group_id.or(old_gid.as_deref()),
            "createdAt": created_at,
            "updatedAt": stamp,
        },
        "revision": revision,
    }))
}

pub fn upsert_approval_rule(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let id = input["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let scope = match input["scope"].as_str() {
        Some(s @ ("turn" | "group")) => s,
        _ => return Ok(reject(400, "批量审批规则仅支持 turn 或 group 作用域")),
    };
    let decision = match input["decision"].as_str() {
        Some(d @ ("accept" | "decline")) => d,
        _ => return Ok(reject(400, "审批决定无效")),
    };
    let approval_type = input["approvalType"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let group_id = input["groupId"].as_str().filter(|s| !s.is_empty());
    let turn_id = input["turnId"].as_str().filter(|s| !s.is_empty());
    let agent_id = input["agentId"].as_str().filter(|s| !s.is_empty());
    let pattern = input["pattern"].as_str().filter(|s| !s.is_empty());
    let expires_at = input["expiresAt"].as_str().filter(|s| !s.is_empty());
    if scope == "group" && group_id.is_none() {
        return Ok(reject(400, "本房审批规则必须指定 groupId"));
    }
    if scope == "turn" && turn_id.is_none() {
        return Ok(reject(400, "本轮审批规则必须指定 turnId"));
    }
    if pattern.is_none() {
        return Ok(reject(400, "审批规则必须指定匹配模式 pattern"));
    }

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let existing: Option<(String, Option<String>, Option<String>, Option<String>, String, Option<String>)> = tx
        .query_row(
            "SELECT scope,groupId,turnId,agentId,approvalType,pattern FROM huddle_approval_rules WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    if let Some((old_scope, old_group, old_turn, old_agent, old_type, old_pattern)) = existing {
        if old_scope != scope
            || old_group.as_deref() != group_id
            || old_turn.as_deref() != turn_id
            || old_agent.as_deref() != agent_id
            || old_type != approval_type
            || old_pattern.as_deref() != pattern
        {
            return Ok(reject(409, "审批规则编号已用于其他作用域或匹配模式"));
        }
    }
    let stamp = now_iso(&tx)?;
    tx.execute(
        "INSERT INTO huddle_approval_rules(id,scope,groupId,turnId,agentId,approvalType,pattern,decision,createdAt,expiresAt)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT(id) DO UPDATE SET decision=excluded.decision, expiresAt=excluded.expiresAt",
        params![id, scope, group_id, turn_id, agent_id, approval_type, pattern, decision, stamp, expires_at],
    )?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "rule": {
            "id": id,
            "scope": scope,
            "groupId": group_id,
            "turnId": turn_id,
            "agentId": agent_id,
            "approvalType": approval_type,
            "pattern": pattern,
            "decision": decision,
            "createdAt": stamp,
            "expiresAt": expires_at,
        },
        "revision": revision,
    }))
}

pub fn delete_approval_rule(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let id = input["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let changed = tx.execute("DELETE FROM huddle_approval_rules WHERE id=?1", [id])?;
    if changed == 0 {
        return Ok(reject(404, "审批规则不存在"));
    }
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({ "deleted": true, "id": id, "revision": revision }))
}
