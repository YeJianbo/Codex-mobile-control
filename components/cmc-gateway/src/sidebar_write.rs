//! Fixed sidebar writes for an existing state database. All mutations for one
//! request share a single IMMEDIATE transaction and commit before replying.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

#[path = "approval_write.rs"]
mod approval_write;

pub fn write(input: Value) -> rusqlite::Result<Value> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(invalid)?;
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match action {
        "marks" | "saveThreads" => {
            let commands = input["commands"].as_array().ok_or_else(invalid)?;
            let mut results = Vec::with_capacity(commands.len());
            let mut save = (action == "saveThreads")
                .then(|| thread_saver(&tx))
                .transpose()?;
            // Independent callers share a commit, not a failure domain. Roll
            // back only the failed row and its related metadata.
            for command in commands {
                tx.execute_batch("SAVEPOINT sidebar_row")?;
                let result = match &mut save {
                    Some(write) => write(command),
                    None => super::thread_marks::apply(&tx, command),
                };
                match result {
                    Ok(value) => results.push(value),
                    Err(_) => {
                        tx.execute_batch("ROLLBACK TO sidebar_row")?;
                        results.push(json!({"status":"failed"}));
                    }
                }
                tx.execute_batch("RELEASE sidebar_row")?;
            }
            drop(save);
            tx.commit()?;
            Ok(json!({"status":"ok","results":results}))
        }
        "saveApprovals" | "transitionApprovals" => {
            let reply = approval_write::apply(&tx, action, &input)?;
            tx.commit()?;
            Ok(reply)
        }
        "mergeAgentModels" => {
            let commands = input
                .get("commands")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            {
                let mut write = tx.prepare(
                    "INSERT INTO agent_sessions(id,payload) VALUES (?1,json_object('model',?2,'effort',?3)) \
                     ON CONFLICT(id) DO UPDATE SET payload=json_set(payload,'$.model',?2,'$.effort',?3)",
                )?;
                for command in commands {
                    let id = command.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
                    let model = command
                        .get("model")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?;
                    let effort = command
                        .get("effort")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?;
                    write.execute(params![id, model, effort])?;
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "restoreAgentHistory" => {
            // Startup history backfill by events.seq: the original payload
            // is re-read from the events table inside this transaction, so
            // the exact original key/payload are archived atomically and
            // idempotently. A seq trimmed concurrently is skipped, never
            // resurrected; a malformed payload fails the whole transaction.
            let requests = input
                .get("requests")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            let mut restored = Vec::new();
            {
                let mut read = tx.prepare("SELECT payload FROM events WHERE seq=?1")?;
                let mut exists = tx.prepare(
                    "SELECT 1 FROM agent_history WHERE event_key=?1 LIMIT 1",
                )?;
                let mut insert = tx.prepare(
                    "INSERT INTO agent_history(event_key,thread_id,payload) VALUES(?1,?2,?3)",
                )?;
                for request in requests {
                    let seq = request.as_i64().ok_or_else(invalid)?;
                    let payload: Option<String> =
                        read.query_row([seq], |r| r.get(0)).optional()?;
                    let Some(payload) = payload else {
                        continue;
                    };
                    let value: Value = serde_json::from_str(&payload).map_err(|_| invalid())?;
                    let thread_id = value
                        .get("threadId")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .ok_or_else(invalid)?;
                    let key = value
                        .get("eventId")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .unwrap_or(payload.as_str());
                    // Existence is confirmed inside the same IMMEDIATE
                    // transaction before inserting, so a key archived by a
                    // concurrent restart never advances AUTOINCREMENT.
                    if !exists.exists([key])? {
                        insert.execute(params![key, thread_id, payload])?;
                        restored.push(json!({"seq": seq, "threadId": thread_id}));
                    }
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok","restored":restored}))
        }
        "mergeAgentMeta" => {
            // Watcher session/model/effort sync as one fixed UPSERT: the
            // patch object carries only the provided non-empty fields, and
            // the conflict guard applies it only when the durable row is a
            // JSON object whose values actually differ. Unchanged and
            // corrupt rows are left untouched; the reply carries only the
            // ids that actually changed.
            let commands = input
                .get("commands")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            let mut changed_ids: Vec<String> = Vec::new();
            let mut upsert = tx.prepare(
                "INSERT INTO agent_sessions(id,payload) VALUES (?1,?2) ON CONFLICT(id) DO UPDATE SET payload=json_patch(agent_sessions.payload,excluded.payload) WHERE CASE WHEN json_valid(agent_sessions.payload) THEN json_type(agent_sessions.payload)='object' AND (json_extract(agent_sessions.payload,'$.session') IS NOT ?3 OR (?4 IS NOT NULL AND json_extract(agent_sessions.payload,'$.model') IS NOT ?4) OR (?5 IS NOT NULL AND json_extract(agent_sessions.payload,'$.effort') IS NOT ?5)) ELSE 0 END",
            )?;
            for command in commands {
                let id = command.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
                let session = command
                    .get("session")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(invalid)?;
                let model = command
                    .get("model")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty());
                let effort = command
                    .get("effort")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty());
                let mut patch = serde_json::Map::new();
                patch.insert("session".to_string(), json!(session));
                if let Some(value) = model {
                    patch.insert("model".to_string(), json!(value));
                }
                if let Some(value) = effort {
                    patch.insert("effort".to_string(), json!(value));
                }
                let changed = upsert.execute(params![
                    id,
                    Value::Object(patch).to_string(),
                    session,
                    model,
                    effort
                ])? > 0;
                if changed {
                    changed_ids.push(id.to_string());
                }
            }
            drop(upsert);
            tx.commit()?;
            Ok(json!({"status":"ok","results":changed_ids}))
        }
        "removeThreads" => {
            let commands = input
                .get("commands")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            let mut results = Vec::with_capacity(commands.len());
            {
                let mut hide = tx.prepare(
                    "INSERT OR IGNORE INTO hidden_threads(id) VALUES (?1)",
                )?;
                let mut delete_parent = tx.prepare(
                    "INSERT OR IGNORE INTO deleted_parents(id) VALUES (?1)",
                )?;
                let mut delete_thread = tx.prepare("DELETE FROM threads WHERE id=?1")?;
                let mut delete_subagent = tx.prepare(
                    "DELETE FROM thread_subagents WHERE thread_id=?1",
                )?;
                let mut delete_approval = tx.prepare(
                    "DELETE FROM approvals WHERE thread_id=?1",
                )?;
                let mut delete_event = tx.prepare("DELETE FROM events WHERE thread_id=?1")?;
                for command in commands {
                    let id = command.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
                    let mode = command.get("mode").and_then(Value::as_str).ok_or_else(invalid)?;
                    let (permanent, unused_only) = match mode {
                        "delete" => (true, false),
                        "forget" => (false, false),
                        "forgetIfUnused" => (false, true),
                        _ => return Err(invalid()),
                    };
                    if unused_only {
                        let protected: i64 = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM hidden_threads WHERE id=?1) \
                             OR EXISTS(SELECT 1 FROM agent_sessions WHERE id=?1) \
                             OR EXISTS(SELECT 1 FROM agent_history WHERE thread_id=?1)",
                            params![id],
                            |row| row.get(0),
                        )?;
                        if protected != 0 {
                            results.push(json!({"status":"ok","removed":false}));
                            continue;
                        }
                    }
                    if permanent {
                        hide.execute(params![id])?;
                        delete_parent.execute(params![id])?;
                    }
                    delete_thread.execute(params![id])?;
                    delete_subagent.execute(params![id])?;
                    delete_approval.execute(params![id])?;
                    delete_event.execute(params![id])?;
                    results.push(json!({"status":"ok","removed":true}));
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok","results":results}))
        }
        "pin" => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let pinned = input
                .get("pinned")
                .and_then(Value::as_bool)
                .ok_or_else(invalid)?;
            let pinned_at = input
                .get("pinnedAt")
                .and_then(Value::as_i64)
                .ok_or_else(invalid)?;
            if pinned {
                tx.execute(
                    "INSERT OR IGNORE INTO thread_pins(thread_id,pinned_at) VALUES (?1,?2)",
                    params![id, pinned_at],
                )?;
            } else {
                tx.execute("DELETE FROM thread_pins WHERE thread_id=?1", params![id])?;
            }
            let pins = {
                let mut stmt =
                    tx.prepare("SELECT thread_id FROM thread_pins ORDER BY pinned_at,thread_id")?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            tx.commit()?;
            Ok(json!({"status":"ok","pins":pins}))
        }
        "bindSide" => {
            let parent_id = input
                .get("parentId")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let child_id = input
                .get("childId")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            tx.execute(
                "INSERT INTO side_chats(child_id,parent_id,active) VALUES (?1,?2,1)",
                params![child_id, parent_id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "closeSide" => {
            let child_id = input
                .get("childId")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            tx.execute(
                "UPDATE side_chats SET active=0 WHERE child_id=?1",
                params![child_id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "reconcileInterrupted" => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let checked_at = input
                .get("checkedAt")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let changed = tx.execute(
                "UPDATE threads SET status='interrupted' WHERE id=?1 AND status IN ('running','starting') AND updated_at<=?2",
                params![id, checked_at],
            )? > 0;
            tx.commit()?;
            Ok(json!({"status":"ok","changed":changed}))
        }
        "removeTurnEvents" => {
            let reply = remove_turn_events(&tx, &input)?;
            tx.commit()?;
            Ok(reply)
        }
        "appendEvents" => {
            let events = input
                .get("events")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            let max_events = input
                .get("maxEvents")
                .and_then(Value::as_i64)
                .filter(|v| *v > 0)
                .ok_or_else(invalid)?;
            {
                let mut insert = tx.prepare(
                    "INSERT INTO events(type,thread_id,payload) VALUES (?1,?2,?3)",
                )?;
                for event in events {
                    let kind = event
                        .get("type")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?;
                    let thread_id = match event.get("threadId") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(value)) => Some(value.as_str()),
                        Some(_) => return Err(invalid()),
                    };
                    let payload = event
                        .get("payload")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?;
                    insert.execute(params![kind, thread_id, payload])?;
                }
            }
            tx.execute(
                "DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?1)",
                params![max_events],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "restore" => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            tx.execute("DELETE FROM hidden_threads WHERE id=?1", params![id])?;
            tx.execute("DELETE FROM archived_threads WHERE id=?1", params![id])?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "setRetentionDays" => {
            let days = input
                .get("days")
                .and_then(Value::as_i64)
                .filter(|v| *v >= 1 && *v <= 3650)
                .ok_or_else(invalid)?;
            tx.execute(
                "INSERT OR REPLACE INTO child_retention(id,days) VALUES(1,?1)",
                params![days],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "archive" => {
            let rows = input
                .get("rows")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            for row in rows {
                let id = row.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
                let payload = match row.get("payload") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(payload)) => Some(payload.as_str()),
                    Some(_) => return Err(invalid()),
                };
                tx.execute(
                    "INSERT OR IGNORE INTO hidden_threads(id) VALUES (?1)",
                    params![id],
                )?;
                if let Some(payload) = payload {
                    tx.execute(
                        "INSERT OR REPLACE INTO archived_threads(id,payload) VALUES (?1,?2)",
                        params![id, payload],
                    )?;
                }
                if !row["relation"].is_null() {
                    save_relation(&mut tx.prepare(RELATION_SQL)?, id, &row["relation"])?;
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "loadAutoContinue" => {
            // First creation of the dedicated table is the migration flag:
            // legacy settings are copied once, in this same transaction,
            // without rewriting agent_sessions payloads. Later stale
            // whole-payload writes therefore cannot lose or resurrect them.
            let existed: i64 = tx.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='thread_auto_continue'",
                [],
                |r| r.get(0),
            )?;
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if existed == 0 {
                tx.execute_batch(
                    "CREATE TABLE IF NOT EXISTS thread_auto_continue (thread_id TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)",
                )?;
                tx.execute(
                    "INSERT INTO thread_auto_continue(thread_id,until_ms) \
                     SELECT s.id, CAST(json_extract(s.payload,'$.autoContinue.until') AS INTEGER) \
                     FROM agent_sessions s \
                     JOIN threads t ON t.id=s.id \
                     WHERE NOT EXISTS (SELECT 1 FROM hidden_threads h WHERE h.id=s.id) \
                       AND NOT EXISTS (SELECT 1 FROM archived_threads a WHERE a.id=s.id) \
                       AND json_valid(s.payload) \
                       AND CASE WHEN json_type(s.payload,'$.autoContinue.until') IN ('integer','real') \
                                THEN CAST(json_extract(s.payload,'$.autoContinue.until') AS INTEGER) END > ?1 \
                     ON CONFLICT(thread_id) DO NOTHING",
                    params![now],
                )?;
            }
            tx.execute(
                "DELETE FROM thread_auto_continue WHERE until_ms<=?1",
                params![now],
            )?;
            let mut results = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT thread_id,until_ms FROM thread_auto_continue ORDER BY thread_id",
                )?;
                let rows = stmt.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })?;
                for row in rows {
                    let (thread_id, until_ms) = row?;
                    results.push(json!({"threadId": thread_id, "until": until_ms}));
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok","results":results}))
        }
        "setAutoContinue" => {
            let thread_id = input
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .ok_or_else(invalid)?;
            match input.get("until") {
                Some(Value::Number(n)) if n.as_i64().is_some_and(|u| u > 0) => {
                    tx.execute(
                        "INSERT INTO thread_auto_continue(thread_id,until_ms) VALUES(?1,?2) ON CONFLICT(thread_id) DO UPDATE SET until_ms=excluded.until_ms",
                        params![thread_id, n.as_i64().unwrap()],
                    )?;
                }
                None | Some(Value::Null) => {
                    tx.execute(
                        "DELETE FROM thread_auto_continue WHERE thread_id=?1",
                        params![thread_id],
                    )?;
                }
                _ => return Err(invalid()),
            }
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "loadGatewayGoals" => {
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS gateway_goals (
                    thread_id TEXT PRIMARY KEY,
                    goal_id TEXT NOT NULL,
                    objective TEXT NOT NULL,
                    status TEXT NOT NULL,
                    max_rounds INTEGER NOT NULL,
                    rounds_used INTEGER NOT NULL,
                    last_request_id TEXT,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL
                )",
            )?;
            let mut results = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT thread_id,goal_id,objective,status,max_rounds,rounds_used,last_request_id,created_at_ms,updated_at_ms,expires_at_ms \
                     FROM gateway_goals ORDER BY updated_at_ms DESC",
                )?;
                let rows = stmt.query_map([], |r| {
                    Ok(json!({
                        "threadId": r.get::<_, String>(0)?,
                        "goalId": r.get::<_, String>(1)?,
                        "objective": r.get::<_, String>(2)?,
                        "status": r.get::<_, String>(3)?,
                        "maxRounds": r.get::<_, i64>(4)?,
                        "roundsUsed": r.get::<_, i64>(5)?,
                        "lastRequestId": r.get::<_, Option<String>>(6)?,
                        "createdAtMs": r.get::<_, i64>(7)?,
                        "updatedAtMs": r.get::<_, i64>(8)?,
                        "expiresAtMs": r.get::<_, i64>(9)?,
                    }))
                })?;
                for row in rows {
                    results.push(row?);
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok","results":results}))
        }
        "setGatewayGoal" => {
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS gateway_goals (
                    thread_id TEXT PRIMARY KEY,
                    goal_id TEXT NOT NULL,
                    objective TEXT NOT NULL,
                    status TEXT NOT NULL,
                    max_rounds INTEGER NOT NULL,
                    rounds_used INTEGER NOT NULL,
                    last_request_id TEXT,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL
                )",
            )?;
            let thread_id = input.get("threadId").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(invalid)?;
            let goal_id = input.get("goalId").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(invalid)?;
            let objective = input.get("objective").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(invalid)?;
            let status = input.get("status").and_then(Value::as_str).filter(|v| matches!(*v, "active" | "paused" | "blocked" | "complete")).ok_or_else(invalid)?;
            let max_rounds = input.get("maxRounds").and_then(Value::as_i64).filter(|v| (1..=200).contains(v)).ok_or_else(invalid)?;
            let rounds_used = input.get("roundsUsed").and_then(Value::as_i64).filter(|v| *v >= 0).ok_or_else(invalid)?;
            let last_request_id = input.get("lastRequestId").and_then(Value::as_str);
            let created_at_ms = input.get("createdAtMs").and_then(Value::as_i64).ok_or_else(invalid)?;
            let updated_at_ms = input.get("updatedAtMs").and_then(Value::as_i64).ok_or_else(invalid)?;
            let expires_at_ms = input.get("expiresAtMs").and_then(Value::as_i64).ok_or_else(invalid)?;
            tx.execute(
                "INSERT INTO gateway_goals(thread_id,goal_id,objective,status,max_rounds,rounds_used,last_request_id,created_at_ms,updated_at_ms,expires_at_ms) \
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) \
                 ON CONFLICT(thread_id) DO UPDATE SET \
                   goal_id=excluded.goal_id,objective=excluded.objective,status=excluded.status,\
                   max_rounds=excluded.max_rounds,rounds_used=excluded.rounds_used,last_request_id=excluded.last_request_id,\
                   created_at_ms=excluded.created_at_ms,updated_at_ms=excluded.updated_at_ms,expires_at_ms=excluded.expires_at_ms",
                params![thread_id, goal_id, objective, status, max_rounds, rounds_used, last_request_id, created_at_ms, updated_at_ms, expires_at_ms],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "bumpGatewayGoalRound" => {
            let thread_id = input.get("threadId").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(invalid)?;
            let goal_id = input.get("goalId").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(invalid)?;
            let request_id = input.get("requestId").and_then(Value::as_str).filter(|v| !v.is_empty()).ok_or_else(invalid)?;
            let now_ms = input.get("nowMs").and_then(Value::as_i64).ok_or_else(invalid)?;
            let changed = tx.execute(
                "UPDATE gateway_goals SET rounds_used=rounds_used+1,last_request_id=?3,updated_at_ms=?4 \
                 WHERE thread_id=?1 AND goal_id=?2 AND status='active' AND rounds_used<max_rounds AND expires_at_ms>?4 \
                   AND (last_request_id IS NULL OR last_request_id<>?3)",
                params![thread_id, goal_id, request_id, now_ms],
            )?;
            let rounds_used: Option<i64> = tx
                .query_row(
                    "SELECT rounds_used FROM gateway_goals WHERE thread_id=?1 AND goal_id=?2",
                    params![thread_id, goal_id],
                    |r| r.get(0),
                )
                .optional()?;
            tx.commit()?;
            Ok(json!({"status":"ok","claimed":changed==1,"roundsUsed":rounds_used}))
        }
        "hideThread" => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .ok_or_else(invalid)?;
            tx.execute(
                "INSERT OR IGNORE INTO hidden_threads(id) VALUES(?1)",
                params![id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        _ => Err(invalid()),
    }
}

fn optional_text(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<String>> {
    match row.get_ref(index)? {
        rusqlite::types::ValueRef::Text(bytes) => {
            Ok(Some(String::from_utf8_lossy(bytes).into_owned()))
        }
        _ => Ok(None),
    }
}

fn remove_turn_events(tx: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let thread_id = input
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let turn_id = input
        .get("turnId")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let mut cutoff: Option<String> = None;
    {
        let mut select = tx.prepare(
            "SELECT json_extract(payload,'$.createdAt') FROM events \
             WHERE thread_id=?1 AND json_extract(payload,'$.threadId')=?1 \
             AND json_extract(payload,'$.turnId')=?2 \
             UNION ALL \
             SELECT json_extract(payload,'$.createdAt') FROM codex_live_events \
             WHERE thread_id=?1 AND json_extract(payload,'$.threadId')=?1 \
             AND json_extract(payload,'$.turnId')=?2",
        )?;
        let mut rows = select.query(params![thread_id, turn_id])?;
        while let Some(row) = rows.next()? {
            if let Some(at) = optional_text(row, 0)? {
                if !at.is_empty()
                    && cutoff
                        .as_ref()
                        .map_or(true, |current| at.as_str() < current.as_str())
                {
                    cutoff = Some(at);
                }
            }
        }
    }
    if cutoff.is_none() {
        let live_fallback = tx
            .query_row(
                "SELECT json_extract(payload,'$.createdAt') FROM codex_live_events \
                 WHERE thread_id=?1 AND json_extract(payload,'$.threadId')=?1 \
                 AND type='user.message' ORDER BY seq DESC LIMIT 1",
                params![thread_id],
                |row| optional_text(row, 0),
            )
            .optional()?;
        let fallback = match live_fallback {
            Some(value) => value,
            None => tx
                .query_row(
                    "SELECT json_extract(payload,'$.createdAt') FROM events \
                     WHERE thread_id=?1 AND json_extract(payload,'$.threadId')=?1 \
                     AND type='user.message' ORDER BY seq DESC LIMIT 1",
                    params![thread_id],
                    |row| optional_text(row, 0),
                )
                .optional()?
                .flatten(),
        };
        cutoff = fallback.filter(|at| !at.is_empty());
    }
    let cutoff = cutoff.as_deref();
    tx.execute(
        "DELETE FROM events WHERE thread_id=?1 AND (\
         json_extract(payload,'$.turnId')=?2 OR \
         (?3 IS NOT NULL AND json_extract(payload,'$.createdAt')>=?3))",
        params![thread_id, turn_id, cutoff],
    )?;
    tx.execute(
        "DELETE FROM codex_live_events WHERE thread_id=?1 AND \
         json_extract(payload,'$.threadId')=?1 AND (\
         json_extract(payload,'$.turnId')=?2 OR \
         (?3 IS NOT NULL AND json_extract(payload,'$.createdAt')>=?3))",
        params![thread_id, turn_id, cutoff],
    )?;
    let (count, updated_seq, bytes): (i64, i64, i64) = tx.query_row(
        "SELECT COUNT(*), COALESCE(MAX(seq),0), COALESCE(SUM(length(CAST(payload AS BLOB))),0) \
         FROM codex_live_events WHERE thread_id=?1",
        params![thread_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if count == 0 {
        tx.execute(
            "DELETE FROM codex_live_windows WHERE thread_id=?1",
            params![thread_id],
        )?;
    } else {
        let active: i64 = tx
            .query_row(
                "SELECT CASE \
                   WHEN type IN ('turn.started','message.delta','reasoning.summary') THEN 1 \
                   WHEN type='thread.started' AND json_extract(payload,'$.thread.status')='running' THEN 1 \
                   ELSE 0 END \
                 FROM codex_live_events WHERE thread_id=?1 AND (\
                   type IN ('turn.started','message.delta','reasoning.summary','turn.completed') \
                   OR (type='thread.started' \
                     AND typeof(json_extract(payload,'$.thread.status'))='text' \
                     AND json_extract(payload,'$.thread.status')<>'')) \
                 ORDER BY seq DESC LIMIT 1",
                params![thread_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        tx.execute(
            "INSERT INTO codex_live_windows(thread_id,active,updated_seq,bytes) VALUES (?1,?2,?3,?4) \
             ON CONFLICT(thread_id) DO UPDATE SET active=excluded.active, \
             updated_seq=excluded.updated_seq,bytes=excluded.bytes",
            params![thread_id, active, updated_seq, bytes],
        )?;
    }
    Ok(json!({"status":"ok","cutoff":cutoff}))
}

fn thread_saver(
    tx: &Connection,
) -> rusqlite::Result<impl FnMut(&Value) -> rusqlite::Result<Value> + '_> {
    let mut upsert=tx.prepare("INSERT INTO threads(id,project_path,title,status,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6) \
         ON CONFLICT(id) DO UPDATE SET project_path=excluded.project_path,title=excluded.title,status=excluded.status,created_at=excluded.created_at,updated_at=excluded.updated_at")?;
    let mut source_write =
        tx.prepare("INSERT OR REPLACE INTO thread_sources(thread_id,source) VALUES (?1,?2)")?;
    let mut subagent_write=tx.prepare("INSERT INTO thread_subagents(thread_id,payload) VALUES (?1,?2) \
             ON CONFLICT(thread_id) DO UPDATE SET payload=excluded.payload WHERE payload<>excluded.payload")?;
    let mut relation_write = tx.prepare(RELATION_SQL)?;
    Ok(move |input: &Value| {
        let thread = input.get("thread").ok_or_else(invalid)?;
        let id = thread
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let title = thread
            .get("title")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let status = thread
            .get("status")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let created_at = thread
            .get("createdAt")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let updated_at = thread
            .get("updatedAt")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let project_path = match thread.get("projectPath") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) => Some(value.as_str()),
            Some(_) => return Err(invalid()),
        };
        let source = match thread.get("source") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) if !value.is_empty() => Some(value.as_str()),
            Some(Value::String(_)) => None,
            Some(_) => return Err(invalid()),
        };
        upsert.execute(params![
            id,
            project_path,
            title,
            status,
            created_at,
            updated_at
        ])?;
        if let Some(source) = source {
            source_write.execute(params![id, source])?;
        }
        if let Some(subagent) = input.get("subagent").filter(|value| !value.is_null()) {
            let payload = serde_json::to_string(subagent).map_err(|_| invalid())?;
            subagent_write.execute(params![id, payload])?;
        }
        save_relation(&mut relation_write, id, &input["relation"])?;
        Ok(json!({"status":"ok"}))
    })
}
const RELATION_SQL: &str =
    "INSERT INTO session_usage_relations(thread_id,parent_id,name,agent) VALUES (?1,?2,?3,?4) \
         ON CONFLICT(thread_id) DO UPDATE SET name=excluded.name,agent=excluded.agent \
         WHERE parent_id=excluded.parent_id AND (name<>excluded.name OR agent<>excluded.agent)";

fn save_relation(
    relation_write: &mut rusqlite::Statement<'_>,
    id: &str,
    relation: &Value,
) -> rusqlite::Result<()> {
    if relation.is_null() {
        return Ok(());
    }
    let parent_id = relation["parentId"].as_str().ok_or_else(invalid)?;
    let name = relation["name"].as_str().ok_or_else(invalid)?;
    let agent = relation["agent"].as_str().ok_or_else(invalid)?;
    relation_write.execute(params![id, parent_id, name, agent])?;
    Ok(())
}
