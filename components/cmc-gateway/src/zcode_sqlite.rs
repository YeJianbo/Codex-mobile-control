//! ZCode native SQLite readers and desktop-catalog sync writer.
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};
use std::io::{BufRead, Write};
use std::path::Path;
use std::time::Duration;

fn value_from_ref(val: rusqlite::types::ValueRef<'_>) -> Value {
    match val {
        rusqlite::types::ValueRef::Null => Value::Null,
        rusqlite::types::ValueRef::Integer(n) => json!(n),
        rusqlite::types::ValueRef::Real(f) => json!(f),
        rusqlite::types::ValueRef::Text(bytes) => {
            json!(String::from_utf8_lossy(bytes).into_owned())
        }
        rusqlite::types::ValueRef::Blob(_) => Value::Null,
    }
}

fn row_to_map(row: &rusqlite::Row<'_>, columns: &[String]) -> rusqlite::Result<Map<String, Value>> {
    let mut map = Map::new();
    for (idx, col) in columns.iter().enumerate() {
        map.insert(col.clone(), value_from_ref(row.get_ref(idx)?));
    }
    Ok(map)
}

fn open_ro(path: &Path, timeout_ms: u64) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = db.busy_timeout(Duration::from_millis(timeout_ms));
    Some(db)
}

fn read_failed_dispatches(input: &Value) -> Result<Value, String> {
    let file = input["runsFile"].as_str().unwrap_or("");
    let session_file = input["sessionFile"].as_str().unwrap_or("");
    let now = input["now"].as_i64().ok_or_else(|| "missing now".to_string())?;
    let Some(db) = open_ro(Path::new(file), 100) else {
        return Ok(json!({ "rows": [] }));
    };
    let sessions = open_ro(Path::new(session_file), 100);
    let mut stmt = db
        .prepare(
            "SELECT a.automation_id,a.prompt,a.workspace_path,a.model_selection,a.mode,r.run_id,r.created_at \
             FROM automation_runs r JOIN automations a ON a.automation_id=r.automation_id \
             WHERE r.dispatch_status='failed_to_dispatch' AND r.session_id IS NULL AND r.outcome IS NULL \
               AND r.model_selection IS NULL \
               AND r.error='Automation 模型选择不可用，请重新选择模型与思考档位' \
               AND r.updated_at>=?1 AND r.updated_at<=?2 AND a.running=0 AND a.enabled=0 \
               AND a.target_task_id IS NULL \
               AND a.location_kind='local' AND (a.host_id IS NULL OR a.host_id='local') \
               AND a.bot_delivery_target IS NULL AND (a.additional_directories IS NULL OR a.additional_directories='[]') \
               AND a.lifecycle_status='failed' AND a.updated_at<=r.updated_at \
               AND NOT EXISTS(SELECT 1 FROM automation_runs newer WHERE newer.automation_id=r.automation_id AND newer.created_at>r.created_at) \
             ORDER BY r.updated_at DESC LIMIT 20",
        )
        .map_err(|_| "failed_dispatches query failed".to_string())?;
    let cols: Vec<String> = stmt.column_names().map(ToOwned::to_owned).collect();
    let rows = stmt
        .query_map(params![now - 20 * 60 * 1000, now], |row| row_to_map(row, &cols))
        .map_err(|_| "failed_dispatches query failed".to_string())?;
    let mut out = Vec::new();
    for item in rows {
        let Ok(map) = item else { continue };
        let created_at = map.get("created_at").and_then(Value::as_i64).unwrap_or(0);
        let workspace = map.get("workspace_path").and_then(Value::as_str).unwrap_or("");
        let prompt = map.get("prompt").and_then(Value::as_str).unwrap_or("");
        if let Some(sdb) = &sessions {
            let exists: bool = sdb
                .prepare(
                    "SELECT 1 FROM input_history h JOIN session s ON s.id=h.session_id \
                     WHERE h.time_created>=?1 AND s.directory=?2 AND instr(h.text,?3)>0 LIMIT 1",
                )
                .and_then(|mut q| q.exists(params![created_at, workspace, prompt]))
                .unwrap_or(false);
            if exists {
                continue;
            }
        }
        out.push(Value::Object(map));
    }
    Ok(json!({ "rows": out }))
}

fn read_session_evidence(input: &Value) -> Result<Value, String> {
    let session_file = input["sessionFile"].as_str().unwrap_or("");
    let Some(items) = input["items"].as_array() else {
        return Ok(json!({ "results": [] }));
    };
    let Some(sdb) = open_ro(Path::new(session_file), 100) else {
        return Ok(json!({ "results": vec![Value::Null; items.len()] }));
    };
    let mut results = Vec::with_capacity(items.len());
    for item in items {
        let run_id = item["runId"].as_str().unwrap_or("");
        let session_id = item["sessionId"].as_str().unwrap_or("");
        if run_id.is_empty() || session_id.is_empty() {
            results.push(Value::Null);
            continue;
        }
        let queue_id = format!("queue_{run_id}");
        let inp = sdb
            .query_row(
                "SELECT status,promoted_message_id FROM session_input WHERE id=?1 AND session_id=?2",
                params![queue_id, session_id],
                |row| {
                    Ok((
                        value_from_ref(row.get_ref(0)?),
                        value_from_ref(row.get_ref(1)?),
                    ))
                },
            )
            .optional()
            .ok()
            .flatten();
        let Some((status, promoted)) = inp else {
            results.push(Value::Null);
            continue;
        };
        let mut turn = Value::Null;
        if let Some(msg_id) = promoted.as_str().filter(|s| !s.is_empty()) {
            let msg_data: Option<String> = sdb
                .query_row(
                    "SELECT data FROM message WHERE id=?1 AND session_id=?2",
                    params![msg_id, session_id],
                    |row| row.get(0),
                )
                .optional()
                .ok()
                .flatten();
            if let Some(turn_id) = msg_data
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v["anchor"]["turnId"].as_str().map(ToOwned::to_owned))
            {
                if let Ok(Some(st)) = sdb
                    .query_row(
                        "SELECT status FROM turn_usage WHERE session_id=?1 AND turn_id=?2",
                        params![session_id, turn_id],
                        |row| Ok(value_from_ref(row.get_ref(0)?)),
                    )
                    .optional()
                {
                    turn = json!({ "status": st });
                }
            }
        }
        results.push(json!({
            "input": { "status": status, "promoted_message_id": promoted },
            "turn": turn,
        }));
    }
    Ok(json!({ "results": results }))
}

fn read_scheduled_run(input: &Value) -> Result<Value, String> {
    let runs_file = input["runsFile"].as_str().unwrap_or("");
    let sessions_file = input["sessionsFile"].as_str().unwrap_or("");
    let automation_id = input["automationId"].as_str().unwrap_or("");
    let requested_session = input["sessionId"].as_str().filter(|s| !s.is_empty());
    let cursor_at = input["cursorAt"].as_i64().unwrap_or(0);
    let cursor_id = input["cursorId"].as_str().unwrap_or("");
    let Some(runs) = open_ro(Path::new(runs_file), 100) else {
        return Err("missing runs db".into());
    };
    let Some(db) = open_ro(Path::new(sessions_file), 100) else {
        return Err("missing sessions db".into());
    };
    let _ = db.execute_batch("BEGIN");
    let mut run_stmt = runs
        .prepare("SELECT * FROM automation_runs WHERE automation_id=?1 ORDER BY created_at DESC,run_id DESC LIMIT 1")
        .map_err(|_| "run query failed".to_string())?;
    let run_cols: Vec<String> = run_stmt.column_names().map(ToOwned::to_owned).collect();
    let run_opt = run_stmt
        .query_row([automation_id], |row| row_to_map(row, &run_cols))
        .optional()
        .map_err(|_| "run query failed".to_string())?;
    let Some(run) = run_opt else {
        let _ = db.execute_batch("ROLLBACK");
        return Ok(json!({ "found": false }));
    };
    let run_session = run.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty());
    if let (Some(req_s), Some(rs)) = (requested_session, run_session) {
        if req_s != rs {
            let _ = db.execute_batch("ROLLBACK");
            return Ok(json!({ "found": true, "sessionMismatch": true }));
        }
    }
    let session_id = run_session.or(requested_session).map(ToOwned::to_owned);
    let Some(sid) = session_id else {
        let _ = db.execute_batch("ROLLBACK");
        return Ok(json!({ "found": true, "run": run, "sessionId": Value::Null }));
    };
    let run_id = run.get("run_id").and_then(Value::as_str).unwrap_or("");
    let queue_id = format!("queue_{run_id}");
    let inp_opt = db
        .query_row(
            "SELECT status,promoted_message_id FROM session_input WHERE id=?1 AND session_id=?2",
            params![queue_id, sid],
            |row| {
                Ok(json!({
                    "status": value_from_ref(row.get_ref(0)?),
                    "promoted_message_id": value_from_ref(row.get_ref(1)?),
                }))
            },
        )
        .optional()
        .map_err(|_| "input query failed".to_string())?;
    let turn_id = inp_opt
        .as_ref()
        .and_then(|v| v["promoted_message_id"].as_str())
        .filter(|s| !s.is_empty())
        .and_then(|msg_id| {
            db.query_row(
                "SELECT data FROM message WHERE id=?1 AND session_id=?2",
                params![msg_id, sid],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["anchor"]["turnId"].as_str().map(ToOwned::to_owned));
    let Some(tid) = turn_id else {
        let _ = db.execute_batch("ROLLBACK");
        return Ok(json!({
            "found": true,
            "run": run,
            "sessionId": sid,
            "input": inp_opt.unwrap_or(Value::Null),
            "turnId": Value::Null,
        }));
    };
    let mut turn_stmt = db
        .prepare("SELECT * FROM turn_usage WHERE session_id=?1 AND turn_id=?2")
        .map_err(|_| "turn query failed".to_string())?;
    let turn_cols: Vec<String> = turn_stmt.column_names().map(ToOwned::to_owned).collect();
    let turn_opt = turn_stmt
        .query_row(params![sid, tid], |row| row_to_map(row, &turn_cols))
        .optional()
        .map_err(|_| "turn query failed".to_string())?;
    let mut parts_stmt = db
        .prepare(
            "SELECT p.id,p.time_updated,p.data FROM part p JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id \
             WHERE p.session_id=?1 AND json_extract(m.data,'$.anchor.turnId')=?2 AND json_extract(m.data,'$.role')='assistant' \
             AND (p.time_updated>?3 OR (p.time_updated=?3 AND p.id>?4)) ORDER BY p.time_updated,p.id LIMIT 128",
        )
        .map_err(|_| "parts query failed".to_string())?;
    let part_rows = parts_stmt
        .query_map(params![sid, tid, cursor_at, cursor_id], |row| {
            Ok(json!({
                "id": value_from_ref(row.get_ref(0)?),
                "time_updated": value_from_ref(row.get_ref(1)?),
                "data": value_from_ref(row.get_ref(2)?),
            }))
        })
        .map_err(|_| "parts query failed".to_string())?;
    let mut parts = Vec::new();
    for item in part_rows.flatten() {
        parts.push(item);
    }
    let failed_error: Option<String> = db
        .query_row(
            "SELECT error_message FROM model_usage WHERE session_id=?1 AND turn_id=?2 AND error_message IS NOT NULL ORDER BY started_at DESC LIMIT 1",
            params![sid, tid],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let latest_data: Option<String> = db
        .query_row(
            "SELECT p.data FROM part p JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id \
             WHERE p.session_id=?1 AND json_extract(m.data,'$.anchor.turnId')=?2 AND json_extract(m.data,'$.role')='assistant' \
             AND json_extract(p.data,'$.type')='text' AND coalesce(json_extract(p.data,'$.synthetic'),0)=0 AND coalesce(json_extract(p.data,'$.ignored'),0)=0 \
             ORDER BY p.time_updated DESC,p.id DESC LIMIT 1",
            params![sid, tid],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let _ = db.execute_batch("ROLLBACK");
    Ok(json!({
        "found": true,
        "run": run,
        "sessionId": sid,
        "input": inp_opt.unwrap_or(Value::Null),
        "turnId": tid,
        "turn": turn_opt.map(Value::Object).unwrap_or(Value::Null),
        "parts": parts,
        "failedError": failed_error,
        "latestData": latest_data,
    }))
}

pub fn read_run(input: &Value) -> Result<Value, String> {
    match input.get("mode").and_then(Value::as_str) {
        Some("failed_dispatches") => read_failed_dispatches(input),
        Some("session_evidence") => read_session_evidence(input),
        Some("scheduled_run") => read_scheduled_run(input),
        _ => Err("invalid zcode_sqlite mode".into()),
    }
}

pub fn sync_desktop(input: &Value) -> Result<bool, String> {
    let native_file = input["nativeFile"].as_str().unwrap_or("");
    let index_file = input["indexFile"].as_str().unwrap_or("");
    let session_id = input["sessionId"].as_str().unwrap_or("");
    let now = input["now"].as_i64().unwrap_or(0);
    let state_title = input["title"].as_str();
    let state_mode = input["mode"].as_str();
    let state_model = input["model"].as_str();
    let state_status = input["status"].as_str().unwrap_or("completed");
    let new_project_id = input["newProjectId"].as_str().unwrap_or("");
    let base_name = input["baseName"].as_str().unwrap_or("");

    let Some(native) = open_ro(Path::new(native_file), 250) else {
        return Ok(false);
    };
    let mut s_stmt = native
        .prepare("SELECT id,directory,workspace_id,title,title_source,time_created,time_updated,time_deleted FROM session WHERE id=?1")
        .map_err(|_| "native session query failed".to_string())?;
    let s_cols: Vec<String> = s_stmt.column_names().map(ToOwned::to_owned).collect();
    let Some(session) = s_stmt
        .query_row([session_id], |row| row_to_map(row, &s_cols))
        .optional()
        .map_err(|_| "native session query failed".to_string())?
    else {
        return Ok(false);
    };
    drop(s_stmt);
    drop(native);
    if !session.get("time_deleted").is_none_or(Value::is_null) {
        return Ok(false);
    }
    let directory = session.get("directory").and_then(Value::as_str).unwrap_or("");
    if let Some(ws) = session.get("workspace_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        if ws != directory {
            return Ok(false);
        }
    }
    let mut db = Connection::open_with_flags(index_file, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|_| "index db unavailable".to_string())?;
    let _ = db.busy_timeout(Duration::from_millis(250));
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "begin immediate failed".to_string())?;
    let has_local: bool = tx
        .prepare("SELECT 1 FROM hosts WHERE host_id='local' AND kind='local'")
        .and_then(|mut q| q.exists([]))
        .unwrap_or(false);
    if !has_local {
        return Ok(false);
    }
    let mut t_stmt = tx
        .prepare("SELECT * FROM tasks WHERE task_id=?1")
        .map_err(|_| "tasks query failed".to_string())?;
    let t_cols: Vec<String> = t_stmt.column_names().map(ToOwned::to_owned).collect();
    let current: Vec<Map<String, Value>> = t_stmt
        .query_map([session_id], |row| row_to_map(row, &t_cols))
        .map_err(|_| "tasks query failed".to_string())?
        .filter_map(Result::ok)
        .collect();
    drop(t_stmt);
    if current.iter().any(|r| r.get("workspace_key").and_then(Value::as_str) != Some(directory)) {
        return Ok(false);
    }
    let old = current.first();
    if old.and_then(|r| r.get("deleted")).and_then(Value::as_i64).unwrap_or(0) != 0 {
        return Ok(false);
    }
    let time_created = session.get("time_created").and_then(Value::as_i64).unwrap_or(now);
    let time_updated = session.get("time_updated").and_then(Value::as_i64).unwrap_or(now);
    let cli_title = session.get("title").and_then(Value::as_str).unwrap_or("");
    let cli_title_source = session.get("title_source").and_then(Value::as_str).unwrap_or("");
    let project_id = if let Some(existing_pid) = old.and_then(|r| r.get("project_id")).and_then(Value::as_str) {
        existing_pid.to_string()
    } else {
        let found: Option<String> = tx
            .query_row(
                "SELECT p.project_id FROM projects p JOIN project_roots r USING(project_id) \
                 WHERE p.host_id='local' AND p.deleted=0 AND r.root_path=?1 ORDER BY p.position LIMIT 1",
                [directory],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "project query failed".to_string())?;
        if let Some(pid) = found {
            pid
        } else {
            let derived_base = directory
                .trim_end_matches(|c| c == '/' || c == '\\')
                .rsplit(|c| c == '/' || c == '\\')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or(directory);
            let base = if !derived_base.is_empty() { derived_base } else { base_name };
            let mut name = base.to_string();
            let mut idx = 2usize;
            loop {
                let exists: bool = tx
                    .prepare("SELECT 1 FROM projects WHERE host_id='local' AND deleted=0 AND name=?1")
                    .and_then(|mut q| q.exists([&name]))
                    .unwrap_or(false);
                if !exists {
                    break;
                }
                name = format!("{base} ({idx})");
                idx += 1;
            }
            tx.execute(
                "INSERT INTO projects(project_id,host_id,name,position,created_at,updated_at) \
                 VALUES(?1,'local',?2,(SELECT coalesce(min(position),1)-1 FROM projects WHERE host_id='local'),?3,?4)",
                params![new_project_id, name, time_created, time_updated],
            )
            .map_err(|_| "insert project failed".to_string())?;
            tx.execute(
                "INSERT INTO project_roots(project_id,root_path,position,is_primary) VALUES(?1,?2,0,1)",
                params![new_project_id, directory],
            )
            .map_err(|_| "insert project_root failed".to_string())?;
            new_project_id.to_string()
        }
    };
    let derived_title = if cli_title_source == "default" {
        state_title
            .and_then(|t| t.trim().lines().next())
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(160).collect::<String>())
            .unwrap_or_else(|| cli_title.to_string())
    } else {
        cli_title.to_string()
    };
    let updated_at = time_updated.max(now);
    let mut meta: Map<String, Value> = old
        .and_then(|r| r.get("meta_json"))
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let title_overridden = old
        .and_then(|r| r.get("title_overridden"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
        != 0;
    let final_title = if title_overridden {
        old.and_then(|r| r.get("title")).and_then(Value::as_str).unwrap_or(&derived_title).to_string()
    } else {
        derived_title
    };
    let final_mode = state_mode
        .or_else(|| old.and_then(|r| r.get("mode")).and_then(Value::as_str))
        .unwrap_or("build")
        .to_string();
    let final_model: Option<String> = state_model
        .map(ToOwned::to_owned)
        .or_else(|| old.and_then(|r| r.get("model")).and_then(Value::as_str).map(ToOwned::to_owned));
    meta.insert("taskId".into(), json!(session_id));
    meta.insert("workspacePath".into(), json!(directory));
    meta.insert("title".into(), json!(final_title));
    meta.insert("createdAt".into(), json!(time_created));
    meta.insert("updatedAt".into(), json!(updated_at));
    meta.insert("mode".into(), json!(final_mode));
    if let Some(m) = &final_model {
        meta.insert("model".into(), json!(m));
    }
    meta.insert("provider".into(), json!("glm"));
    meta.insert("status".into(), json!(state_status));
    let meta_json = Value::Object(meta).to_string();
    if old.is_some() {
        tx.execute(
            "UPDATE tasks SET title=?1,task_status=?2,mode=?3,model=?4,updated_at=?5,meta_json=?6, \
             cli_title=?7,cli_title_source=?8,cli_created_at=?9,cli_updated_at=?10 WHERE workspace_key=?11 AND task_id=?12",
            params![
                final_title, state_status, final_mode, final_model, updated_at, meta_json,
                cli_title, cli_title_source, time_created, time_updated, directory, session_id
            ],
        )
        .map_err(|_| "update task failed".to_string())?;
    } else {
        tx.execute(
            "INSERT INTO tasks(workspace_key,workspace_path,task_id,title,task_status,provider,mode,model, \
             created_at,updated_at,meta_json,host_id,root_path,project_id,cli_title,cli_title_source,cli_created_at,cli_updated_at) \
             VALUES(?1,?2,?3,?4,?5,'glm',?6,?7,?8,?9,?10,'local',?11,?12,?13,?14,?15,?16)",
            params![
                directory, directory, session_id, final_title, state_status, final_mode, final_model,
                time_created, updated_at, meta_json, directory, project_id, cli_title, cli_title_source,
                time_created, time_updated
            ],
        )
        .map_err(|_| "insert task failed".to_string())?;
    }
    tx.commit().map_err(|_| "commit failed".to_string())?;
    Ok(true)
}

pub fn serve_sync(input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let mut line = String::new();
    if input.read_line(&mut line).is_err() {
        return 1;
    }
    let ok = serde_json::from_str::<Value>(&line)
        .ok()
        .and_then(|v| sync_desktop(&v).ok())
        .unwrap_or(false);
    if writeln!(out, "{}", if ok { "true" } else { "false" }).is_err() || out.flush().is_err() {
        return 1;
    }
    0
}
