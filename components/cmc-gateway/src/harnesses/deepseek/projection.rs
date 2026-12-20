//! DeepSeek session projection into gateway events.

use serde_json::{Map, Value};
use std::collections::{HashMap};
use super::*;

pub(super) fn base_event(
    thread_id: &str,
    created_at: &str,
    event_id: &str,
    event_type: &str,
) -> Map<String, Value> {
    let mut event = Map::new();
    event.insert("threadId".to_string(), Value::String(thread_id.to_string()));
    event.insert(
        "createdAt".to_string(),
        Value::String(created_at.to_string()),
    );
    event.insert("eventId".to_string(), Value::String(event_id.to_string()));
    event.insert("type".to_string(), Value::String(event_type.to_string()));
    event
}

pub(super) fn project_session(
    rows: &[Value],
    file: &str,
    revision: &str,
    modified: f64,
    metadata_only: bool,
    overrides: Option<&Overrides>,
    home: &str,
) -> Result<Value, String> {
    let Some(header) = rows.first().and_then(Value::as_object) else {
        return Ok(Value::Null);
    };
    if header.get("type").and_then(Value::as_str) != Some("session") {
        return Ok(Value::Null);
    }
    if header.get("version").and_then(|value| value.as_f64()) != Some(4.0) {
        return Ok(Value::Null);
    }
    let Some(header_id) = header.get("id").and_then(Value::as_str) else {
        return Ok(Value::Null);
    };
    let Some(cwd) = header
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    else {
        return Ok(Value::Null);
    };
    let parent_session = header
        .get("parentSession")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let subagent = parent_session.is_some()
        || header
            .get("delegationDepth")
            .map(|value| js_to_number(Some(value)) > 0.0)
            .unwrap_or(false)
        || header.get("origin").and_then(Value::as_str) == Some("subagent");
    let thread_id = format!("deepseek-{header_id}");
    let created_at = iso_from_value(header.get("createdAt"), modified)?;

    let mut title = overrides
        .map(|value| value.title.clone())
        .unwrap_or_default();
    let mut first_text = overrides
        .map(|value| value.first_text.clone())
        .unwrap_or_default();
    let mut turn_id = String::new();
    let mut model = overrides.and_then(|value| value.model.clone());
    let mut effort = overrides.and_then(|value| value.effort.clone());
    let mut status = overrides
        .map(|value| value.status.clone())
        .unwrap_or_else(|| "idle".to_string());
    let mut goal = overrides.and_then(|value| value.goal.clone());
    let mut descriptor = overrides.and_then(|value| value.descriptor.clone());
    let mut events: Vec<Value> = Vec::new();
    let mut messages: HashMap<String, usize> = HashMap::new();

    for row in rows.iter().skip(1) {
        let row_object = row.as_object();
        let row_type = row_object
            .and_then(|object| object.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let data = row_object.and_then(|object| object.get("data"));
        let created_at = iso_from_value(obj_field(Some(row), "time"), modified)?;
        let base_event_id = format!(
            "deepseek-history:{}:{}:{}",
            header_id,
            js_string_opt(obj_field(Some(row), "seq")),
            row_type
        );

        if row_type == "goal/change" {
            let clear = obj_field(data, "operation").and_then(Value::as_str) == Some("clear");
            goal = if clear { None } else { deepseek_goal(data) };
        }
        if row_type == "session/title" {
            if let Some(value) = obj_str(data, "title") {
                title = value.to_string();
            }
        }
        if row_type == "subagent/descriptor" {
            if let Some(value) = native_descriptor(data) {
                descriptor = Some(value);
            }
        }
        if row_type == "request/header" {
            let config = obj_field(data, "header")
                .and_then(Value::as_object)
                .and_then(|header| header.get("config"))
                .and_then(Value::as_object);
            if let Some(config) = config {
                let provider = config.get("provider").and_then(Value::as_str);
                let model_value = config.get("model").and_then(Value::as_str);
                if let (Some(provider), Some(model_value)) = (provider, model_value) {
                    model = Some(format_model_pair(provider, model_value));
                }
                if let Some(value) = config.get("reasoningEffort").and_then(Value::as_str) {
                    effort = Some(value.to_string());
                }
            }
        }
        if metadata_only && row_type == "assistant/message" {
            let source = obj_field(data, "message")
                .and_then(Value::as_object)
                .and_then(|message| message.get("source"))
                .and_then(Value::as_object);
            let provider = source
                .and_then(|source| source.get("provider"))
                .and_then(Value::as_str);
            let model_value = source
                .and_then(|source| source.get("model"))
                .and_then(Value::as_str);
            if let (Some(provider), Some(model_value)) = (provider, model_value) {
                model = Some(format_model_pair(provider, model_value));
            }
            continue;
        }
        if metadata_only && !matches!(row_type, "turn/start" | "turn/end" | "user/message") {
            continue;
        }

        if row_type == "turn/start" {
            turn_id = format!(
                "deepseek-turn:{}:{}",
                header_id,
                js_string_opt(obj_field(data, "turn"))
            );
            status = "running".to_string();
            events.push(selected_turn_start_event(
                &thread_id,
                &created_at,
                &base_event_id,
                &turn_id,
            ));
        } else if row_type == "turn/end" {
            let (end_status, event) =
                selected_turn_end_event(&thread_id, &created_at, &base_event_id, data, &turn_id);
            status = end_status.to_string();
            events.push(event);
        } else if matches!(
            row_type,
            "compaction/start" | "compaction/end" | "compaction/summary"
        ) {
            events.push(selected_compaction_event(
                row_type,
                header_id,
                &thread_id,
                &created_at,
                &base_event_id,
                data,
            ));
        } else if row_type == "user/message" || row_type == "assistant/message" {
            let message = if row_type == "user/message" {
                data
            } else {
                obj_field(data, "message")
            };
            if row_type == "user/message" && !selected_user_source_allowed(message) {
                continue;
            }
            let Some(full_text) = selected_message_text(row_type, message) else {
                continue;
            };
            let text = if metadata_only {
                js_slice(&full_text, 100)
            } else {
                full_text
            };
            let item_id = selected_message_item_id(row_type, header_id, row, data, message);
            let event = selected_message_event(
                row_type,
                header_id,
                &thread_id,
                home,
                &created_at,
                &base_event_id,
                data,
                message,
                &item_id,
                &text,
                &turn_id,
            );
            let key = format!("{}:{}", row_type, js_string(&item_id));
            if let Some(previous) = messages.get(&key).copied() {
                events[previous] = event;
            } else {
                messages.insert(key, events.len());
                events.push(event);
            }
            if row_type == "user/message" && first_text.is_empty() {
                first_text = text;
            }
            if row_type == "assistant/message" {
                let source = obj_field(data, "message")
                    .and_then(Value::as_object)
                    .and_then(|message| message.get("source"))
                    .and_then(Value::as_object);
                let provider = source
                    .and_then(|source| source.get("provider"))
                    .and_then(Value::as_str);
                let model_value = source
                    .and_then(|source| source.get("model"))
                    .and_then(Value::as_str);
                if let (Some(provider), Some(model_value)) = (provider, model_value) {
                    model = Some(format_model_pair(provider, model_value));
                }
            }
        } else if row_type == "tool/call" {
            events.push(selected_tool_call_event(
                &thread_id,
                &created_at,
                &base_event_id,
                data,
                &turn_id,
            ));
        } else if row_type == "tool/result" {
            let message = obj_field(data, "message");
            events.push(selected_tool_output_event(
                &thread_id,
                &created_at,
                &base_event_id,
                message,
                &turn_id,
            ));
            events.push(selected_tool_completed_event(
                &thread_id,
                &created_at,
                &base_event_id,
                message,
                &turn_id,
            ));
        }
    }

    let mut updated = overrides.and_then(|value| value.updated).unwrap_or(0.0);
    for row in rows {
        let value = js_to_number(obj_field(Some(row), "time"));
        let value = if value.is_finite() && value != 0.0 {
            value
        } else {
            0.0
        };
        if value > updated {
            updated = value;
        }
    }
    let header_created = js_to_number(obj_field(rows.first(), "createdAt"));
    let header_created = if header_created.is_finite() && header_created != 0.0 {
        header_created
    } else {
        0.0
    };
    if header_created > updated {
        updated = header_created;
    }
    let updated_at = iso_ms(updated)?;

    let retained = if metadata_only {
        let mut retained = Vec::new();
        if let Some(event) = events
            .iter()
            .find(|event| event.get("type").and_then(Value::as_str) == Some("user.message"))
        {
            retained.push(event.clone());
        }
        if let Some(event) = events.iter().rev().find(|event| {
            matches!(
                event.get("type").and_then(Value::as_str),
                Some("turn.started") | Some("turn.completed")
            )
        }) {
            retained.push(event.clone());
        }
        retained
    } else {
        events
    };

    let descriptor_model = descriptor.as_ref().and_then(|descriptor| {
        let model = descriptor
            .model
            .as_deref()
            .filter(|value| !value.is_empty())?;
        let provider = descriptor
            .provider
            .as_deref()
            .filter(|value| !value.is_empty())?;
        Some(format_model_pair(provider, model))
    });
    let final_model = match &model {
        Some(value) if !value.is_empty() => Some(value.clone()),
        _ => descriptor_model,
    };
    let final_effort = match &effort {
        Some(value) if !value.is_empty() => Some(value.clone()),
        _ => descriptor
            .as_ref()
            .and_then(|descriptor| descriptor.effort.clone()),
    };
    let final_title = descriptor
        .as_ref()
        .and_then(|descriptor| descriptor.label.as_deref())
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            if title.is_empty() {
                None
            } else {
                Some(title.clone())
            }
        })
        .or_else(|| {
            let sliced = js_slice(&first_text, 100);
            if sliced.is_empty() {
                None
            } else {
                Some(sliced)
            }
        })
        .unwrap_or_else(|| "新会话".to_string());
    let subagent_thread = if subagent {
        let mut subagent = Map::new();
        if let Some(parent_session) = parent_session {
            subagent.insert(
                "parentThreadId".to_string(),
                Value::String(format!("deepseek-{parent_session}")),
            );
        }
        subagent.insert(
            "role".to_string(),
            Value::String("deepseek-subagent".to_string()),
        );
        if let Some(label) = descriptor
            .as_ref()
            .and_then(|descriptor| descriptor.label.as_deref())
            .filter(|value| !value.is_empty())
        {
            subagent.insert("task".to_string(), Value::String(label.to_string()));
            subagent.insert("nickname".to_string(), Value::String(label.to_string()));
        }
        Some(Value::Object(subagent))
    } else {
        None
    };
    let mut thread = Map::new();
    thread.insert("id".to_string(), Value::String(thread_id));
    thread.insert("projectPath".to_string(), Value::String(cwd.to_string()));
    thread.insert("title".to_string(), Value::String(final_title));
    thread.insert("status".to_string(), Value::String(status));
    if let Some(goal) = goal {
        thread.insert("goal".to_string(), goal);
    }
    thread.insert("createdAt".to_string(), Value::String(created_at));
    thread.insert("updatedAt".to_string(), Value::String(updated_at));
    if let Some(subagent) = subagent_thread {
        thread.insert("subagent".to_string(), subagent);
    }

    let mut session = Map::new();
    session.insert(
        "sessionId".to_string(),
        Value::String(header_id.to_string()),
    );
    session.insert("file".to_string(), Value::String(file.to_string()));
    session.insert("revision".to_string(), Value::String(revision.to_string()));
    if let Some(model) = final_model {
        session.insert("model".to_string(), Value::String(model));
    }
    if let Some(effort) = final_effort {
        session.insert("effort".to_string(), Value::String(effort));
    }
    session.insert("events".to_string(), Value::Array(retained));
    session.insert("thread".to_string(), Value::Object(thread));
    session.insert(
        "tokens".to_string(),
        deepseek_session_tokens_value(rows, overrides),
    );
    Ok(Value::Object(session))
}

pub(super) fn project_rows(input: &Value) -> Result<Value, String> {
    let loaded_rows = match input.get("rowsFile").and_then(Value::as_str) {
        Some(path) => {
            let raw = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
            Some(
                serde_json::from_str::<Vec<Value>>(&raw)
                    .map_err(|error| error.to_string())?,
            )
        }
        None => None,
    };
    let rows: &[Value] = match &loaded_rows {
        Some(rows) => rows.as_slice(),
        None => input
            .get("rows")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .ok_or_else(|| "missing rows".to_string())?,
    };
    let (file, revision, modified, metadata_only) = session_file_params(input)?;
    let overrides = parse_overrides(input)?;
    let home = native_home(input);
    project_session(
        rows,
        file,
        revision,
        modified,
        metadata_only,
        overrides.as_ref(),
        &home,
    )
}

pub(super) fn session_from_rows(
    rows: &[Value],
    file: &str,
    revision: &str,
    modified: f64,
    metadata_only: bool,
    overrides: Option<&Overrides>,
    home: &str,
) -> Result<Value, String> {
    let session = project_session(
        rows,
        file,
        revision,
        modified,
        metadata_only,
        overrides,
        home,
    )?;
    let has_user = session
        .get("events")
        .and_then(Value::as_array)
        .map(|events| {
            events
                .iter()
                .any(|event| event.get("type").and_then(Value::as_str) == Some("user.message"))
        })
        .unwrap_or(false);
    if has_user {
        Ok(session)
    } else {
        Ok(Value::Null)
    }
}

pub(super) fn tail_zstd(
    raw: &[u8],
    turns: f64,
    file: &str,
    revision: &str,
    modified: f64,
    metadata_only: bool,
    overrides: &Overrides,
    home: &str,
) -> Result<Option<Value>, String> {
    let Some(text) = log_tail_text(raw, turns)? else {
        return Ok(None);
    };
    if text.is_empty() {
        return Ok(None);
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let start = deepseek_turn_start(&lines, turns);
    if start <= 1 {
        return Ok(None);
    }
    let Some(header) = parse_line(lines[0]).filter(js_truthy) else {
        return Ok(None);
    };
    let mut rows = Vec::new();
    rows.push(header);
    rows.extend(parse_lines_range(&lines, start));
    let session = session_from_rows(
        &rows,
        file,
        revision,
        modified,
        metadata_only,
        Some(overrides),
        home,
    )?;
    if session.is_null() {
        Ok(None)
    } else {
        Ok(Some(session))
    }
}

pub(super) fn session_file_params(input: &Value) -> Result<(&str, &str, f64, bool), String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing file".to_string())?;
    let revision = input
        .get("revision")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing revision".to_string())?;
    let modified = input
        .get("modified")
        .and_then(Value::as_f64)
        .ok_or_else(|| "missing modified".to_string())?;
    let metadata_only = input
        .get("metadataOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok((file, revision, modified, metadata_only))
}

pub(super) fn parse_window(input: &Value) -> Result<(bool, f64), String> {
    let Some(window) = input.get("window").and_then(Value::as_object) else {
        return Ok((false, 0.0));
    };
    let Some(turns) = window.get("turns") else {
        return Ok((false, 0.0));
    };
    if turns.is_null() {
        return Ok((true, 0.0));
    }
    turns
        .as_f64()
        .map(|value| (true, value))
        .ok_or_else(|| "invalid window".to_string())
}

pub(super) fn native_home(input: &Value) -> String {
    if let Some(home) = input.get("home").and_then(Value::as_str) {
        if !home.is_empty() {
            return home.to_string();
        }
    }
    if let Ok(home) = std::env::var("DSH_HOME") {
        if !home.is_empty() {
            return home;
        }
    }
    let base = if cfg!(windows) {
        std::env::var("USERPROFILE")
            .ok()
            .or_else(|| std::env::var("HOME").ok())
    } else {
        std::env::var("HOME").ok()
    };
    match base {
        Some(base) => join_path_string(&base, &[".dsh"]),
        None => ".dsh".to_string(),
    }
}

pub(super) fn select_conversation_turns(events: &[Value], turns: f64) -> Vec<Value> {
    let mut remaining = turns;
    for index in (0..events.len()).rev() {
        if events[index].get("type").and_then(Value::as_str) == Some("user.message") {
            remaining -= 1.0;
            if remaining == 0.0 {
                return events[index..].to_vec();
            }
        }
    }
    events.to_vec()
}
