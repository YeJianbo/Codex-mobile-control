use crate::archived_record::{desktop_archived_record, js_truthy, DirectArchivedFailure};
use crate::direct_reply::{direct_error, direct_response_bytes};
use crate::desktop_index;
use crate::Body;
use bytes::Bytes;
use hyper::{Response, StatusCode};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{Map, Value};
use std::io;
use std::time::Duration;

fn read_state_archives(
    file: &str,
) -> Result<(Connection, Vec<Value>), DirectArchivedFailure> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| DirectArchivedFailure::State)?;
    db.busy_timeout(Duration::from_millis(1500))
        .map_err(|_| DirectArchivedFailure::State)?;
    let mut payloads = Vec::new();
    {
        let mut stmt = db
            .prepare("SELECT payload FROM archived_threads")
            .map_err(|_| DirectArchivedFailure::State)?;
        let mut rows = stmt
            .query([])
            .map_err(|_| DirectArchivedFailure::State)?;
        while let Some(row) = rows.next().map_err(|_| DirectArchivedFailure::State)? {
            let text = match row
                .get_ref(0)
                .map_err(|_| DirectArchivedFailure::State)?
            {
                ValueRef::Text(bytes) => {
                    std::str::from_utf8(bytes).map_err(|_| DirectArchivedFailure::State)?
                }
                _ => return Err(DirectArchivedFailure::State),
            };
            let payload =
                serde_json::from_str::<Value>(text).map_err(|_| DirectArchivedFailure::State)?;
            payloads.push(payload);
        }
    }
    Ok((db, payloads))
}

fn thread_agent(id: &str) -> &'static str {
    let prefix = id.split_once('-').map_or(id, |(prefix, _)| prefix);
    match prefix {
        "claude" => "claude",
        "antigravity" => "antigravity",
        "grok" => "grok",
        "deepseek" => "deepseek",
        "hermes" => "hermes",
        "opencode" => "opencode",
        "zcode" => "zcode",
        "pi" => "pi",
        "commandcode" => "commandcode",
        "acp" => "acp",
        _ => "codex",
    }
}

fn agy_session_harness(meta: Option<&Value>) -> &'static str {
    let (session, transport) = match meta {
        Some(Value::Object(object)) => (
            object.get("session").is_some_and(js_truthy),
            object.get("transport").and_then(Value::as_str),
        ),
        _ => (false, None),
    };
    if session || transport == Some("cli") || transport == Some("acp") {
        "antigravity"
    } else {
        "agy-desktop"
    }
}

fn archived_harness(id: &str, meta_stmt: &mut Option<rusqlite::Statement<'_>>) -> String {
    let agent = thread_agent(id);
    if agent != "antigravity" {
        return agent.to_owned();
    }
    let meta = meta_stmt
        .as_mut()
        .and_then(|stmt| {
            stmt.query_row([id], |row| row.get::<_, String>(0))
                .ok()
        })
        .and_then(|payload| serde_json::from_str::<Value>(&payload).ok());
    agy_session_harness(meta.as_ref()).to_owned()
}

fn archived_thread_key(thread: &Value) -> String {
    let Some(object) = thread.as_object() else {
        return "v:".into();
    };
    match object.get("id") {
        None => "u".into(),
        Some(Value::Null) => "n".into(),
        Some(Value::String(id)) => format!("s:{id}"),
        Some(Value::Bool(id)) => format!("b:{id}"),
        Some(Value::Number(id)) => format!("d:{id}"),
        Some(Value::Array(_) | Value::Object(_)) => {
            format!("o:{}", object.get("id").cloned().unwrap_or(Value::Null))
        }
    }
}

fn direct_archived_bytes(
    desktop_file: &str,
    state_file: &str,
    agent: Option<&str>,
) -> Result<Bytes, DirectArchivedFailure> {
    let (state_db, stored) = read_state_archives(state_file)?;
    let desktop_rows = match desktop_index::archived(&serde_json::json!({"file": desktop_file})) {
        Ok(Value::Array(rows)) => rows,
        Ok(_) => return Err(DirectArchivedFailure::Desktop),
        Err(_) => match std::fs::metadata(desktop_file) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            _ => return Err(DirectArchivedFailure::Desktop),
        },
    };
    let mut desktop = Vec::with_capacity(desktop_rows.len());
    for row in &desktop_rows {
        desktop.push(desktop_archived_record(row)?);
    }
    use std::collections::HashMap;
    let mut threads: Vec<Value> = Vec::new();
    let mut indices: HashMap<String, usize> = HashMap::new();
    for thread in stored.into_iter().chain(desktop.into_iter()) {
        let key = archived_thread_key(&thread);
        if let Some(index) = indices.get(&key).copied() {
            threads[index] = thread;
        } else {
            indices.insert(key, threads.len());
            threads.push(thread);
        }
    }
    let mut meta_stmt = state_db
        .prepare("SELECT payload FROM agent_sessions WHERE id=?1")
        .ok();
    let mut result: Vec<(String, Value)> = Vec::new();
    for mut thread in threads {
        let id = thread
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let harness = archived_harness(&id, &mut meta_stmt);
        if let Some(filter) = agent {
            if !filter.is_empty() && harness != filter {
                continue;
            }
        }
        let updated = thread
            .get("updatedAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if let Some(object) = thread.as_object_mut() {
            object.insert("harness".into(), Value::String(harness));
        } else {
            let mut object = Map::new();
            object.insert("harness".into(), Value::String(harness));
            thread = Value::Object(object);
        }
        result.push((updated, thread));
    }
    result.sort_by(|left, right| right.0.cmp(&left.0));
    let threads: Vec<Value> = result.into_iter().map(|(_, thread)| thread).collect();
    serde_json::to_vec(&serde_json::json!({"threads": threads}))
        .map(Bytes::from)
        .map_err(|_| DirectArchivedFailure::Encode)
}


pub(crate) async fn direct_archived_response(
    desktop_file: String,
    state_file: String,
    agent: Option<String>,
    head: bool,
) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || {
        direct_archived_bytes(&desktop_file, &state_file, agent.as_deref())
    })
    .await;
    match result {
        Ok(Ok(bytes)) => direct_response_bytes(StatusCode::OK, bytes, head),
        Ok(Err(DirectArchivedFailure::State)) => direct_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "暂时无法读取已归档会话",
            head,
        ),
        Ok(Err(DirectArchivedFailure::Desktop)) => direct_error(
            StatusCode::BAD_REQUEST,
            "归档会话读取失败，请稍后重试",
            head,
        ),
        Ok(Err(DirectArchivedFailure::InvalidDate)) => {
            direct_error(StatusCode::BAD_REQUEST, "Invalid time value", head)
        }
        Ok(Err(DirectArchivedFailure::Encode)) | Err(_) => direct_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_server_error",
            head,
        ),
    }
}

