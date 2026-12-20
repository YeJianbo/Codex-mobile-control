//! AGY desktop tool event emission.

use serde_json::{Map, Value};
use super::super::{contains_bg_task_text, path_basename, StepTimes, ToolResult};
use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) fn emit_tool(
    events: &mut Vec<Value>,
    thread_id: &str,
    turn_id: &str,
    item_id: &str,
    tool_name: &str,
    raw_params: &str,
    fallback_time: &StepTimes,
    matched: Option<&ToolResult>,
    allow_pending: bool,
) {
    let times = matched.map(|result| &result.times).unwrap_or(fallback_time);
    let start_at = if !times.created_at.is_empty() {
        times.created_at.clone()
    } else {
        fallback_time.created_at.clone()
    };
    let end_at = if !times.completed_at.is_empty() {
        times.completed_at.clone()
    } else {
        start_at.clone()
    };
    let duration_ms = times.duration_ms;
    let params_value = safe_json_object(raw_params);
    let params = params_value.as_ref().and_then(Value::as_object);

    if tool_name == "update_steps" {
        let checklist_text = match matched {
            Some(result) if !result.checklist.is_empty() => {
                normalize_checklist_text(&result.checklist)
            }
            _ => steps_checklist_from_params(params),
        };
        if !checklist_text.is_empty() {
            let step_count_label = matched
                .map(|result| result.focus_or_count.as_str())
                .filter(|value| !value.is_empty())
                .map(|value| format!(" · {}", replace_step_count(value)))
                .unwrap_or_default();
            let created_at = if end_at.is_empty() {
                start_at.as_str()
            } else {
                end_at.as_str()
            };
            let mut extra = Map::new();
            push_str(&mut extra, "itemId", item_id);
            push_str(&mut extra, "turnId", turn_id);
            push_str(&mut extra, "title", &format!("任务清单{step_count_label}"));
            push_str(&mut extra, "text", &checklist_text);
            push_str(
                &mut extra,
                "status",
                if matched.map(|result| result.cancelled).unwrap_or(false) {
                    "cancelled"
                } else {
                    "ok"
                },
            );
            events.push(base_event(
                "plan.updated",
                thread_id,
                format!("{item_id}:plan"),
                created_at,
                extra,
            ));
            return;
        }
    }

    let mcp = if tool_name == "call_mcp_tool" {
        Some(unpack_call_mcp_tool(params))
    } else {
        None
    };

    let mut edited: Vec<String> = edited_file_paths(tool_name, params);
    if let Some(call) = &mcp {
        if let Some(name) = call.tool_name.as_deref() {
            if !name.is_empty() {
                push_unique_strings(&mut edited, edited_file_paths(name, call.args.as_object()));
            }
        }
    }
    let files: Vec<String> = match matched {
        Some(result) if !result.files.is_empty() => result.files.clone(),
        _ => edited.clone(),
    };
    let file_changes: Option<&Vec<super::super::FileChange>> = matched.and_then(|result| {
        if result.file_changes.is_empty() {
            None
        } else {
            Some(&result.file_changes)
        }
    });
    let command = matched
        .map(|result| result.command.as_str())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| string_param(params, "CommandLine", "command"));
    let cwd = matched
        .map(|result| result.cwd.as_str())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| string_param(params, "Cwd", "cwd"));
    let is_subagent = tool_name.ends_with("_subagent")
        || tool_name == "define_subagent"
        || tool_name == "manage_subagents"
        || matched
            .map(|result| !result.subagent_role.is_empty())
            .unwrap_or(false)
        || mcp
            .as_ref()
            .and_then(|call| call.tool_name.as_deref())
            .map(mcp_subagent_tool)
            .unwrap_or(false);
    let mut target_hint = String::new();
    if let Some(result) = matched {
        if !result.read_target.is_empty() {
            target_hint = result.read_target.clone();
        } else if !result.subagent_role.is_empty() {
            target_hint = result.subagent_role.clone();
        }
    }
    if target_hint.is_empty() && tool_name == "update_focus" {
        if let Some(result) = matched {
            if !result.focus_or_count.is_empty() {
                target_hint = result.focus_or_count.clone();
            }
        }
        if target_hint.is_empty() {
            if let Some(focus) = params
                .and_then(|map| map.get("focus"))
                .and_then(Value::as_str)
            {
                target_hint = focus.to_owned();
            }
        }
    }
    if target_hint.is_empty() && !files.is_empty() {
        target_hint = files
            .iter()
            .map(|file| path_basename(file))
            .collect::<Vec<_>>()
            .join(", ");
    }
    let title = match mcp.as_ref().filter(|call| {
        call.tool_name
            .as_deref()
            .is_some_and(|name| !name.is_empty())
    }) {
        Some(call) => mcp_tool_title(call),
        None => agy_format_tool_title(
            tool_name,
            matched.map(|result| result.verb.as_str()).unwrap_or(""),
            matched.map(|result| result.summary.as_str()).unwrap_or(""),
            &target_hint,
            params,
        ),
    };
    let clean_params_detail: Option<String> = if tool_name == "update_focus" {
        let mut value = matched
            .map(|result| result.focus_or_count.as_str())
            .filter(|item| !item.is_empty())
            .map(str::to_owned);
        if value.is_none() {
            if let Some(focus) = params
                .and_then(|map| map.get("focus"))
                .and_then(Value::as_str)
            {
                if !focus.is_empty() {
                    value = Some(focus.to_owned());
                }
            }
        }
        value
    } else if tool_name == "call_mcp_tool" && !raw_params.is_empty() {
        Some(js_utf16_prefix(raw_params, 2000))
    } else if !command.is_empty() {
        Some(command_detail(&command, &cwd))
    } else if !raw_params.is_empty() {
        Some(js_utf16_prefix(raw_params, 2000))
    } else {
        None
    };
    let is_edit_tool = !edited.is_empty()
        || matched
            .map(|result| !result.file_changes.is_empty())
            .unwrap_or(false);
    let background_running = allow_pending
        && matched
            .map(|result| result.ok && (result.bg_task || contains_bg_task_text(&result.output)))
            .unwrap_or(false);
    let still_running = allow_pending
        && match matched {
            Some(result) => !result.finished || background_running,
            None => true,
        };

    let mut started = Map::new();
    push_str(&mut started, "itemId", item_id);
    push_str(&mut started, "turnId", turn_id);
    push_str(&mut started, "title", &title);
    push_str(&mut started, "toolName", tool_name);
    if still_running {
        push_str(&mut started, "status", "running");
    }
    if !command.is_empty() {
        push_str(&mut started, "command", &command);
    }
    if !cwd.is_empty() {
        push_str(&mut started, "cwd", &cwd);
    }
    if !files.is_empty() {
        started.insert("files".into(), strings_json(&files));
    }
    if let Some(changes) = file_changes {
        started.insert("fileChanges".into(), file_changes_json(changes));
    }
    if is_subagent {
        started.insert("subagent".into(), Value::Bool(true));
    }
    if let Some(detail) = clean_params_detail.as_deref() {
        if !detail.is_empty() {
            push_str(&mut started, "detail", detail);
        }
    }
    events.push(base_event(
        "tool.started",
        thread_id,
        format!("{item_id}:start"),
        &start_at,
        started,
    ));

    if let Some(result) = matched {
        if !result.output.is_empty()
            && !(tool_name == "update_focus" && trim_js(&result.output) == "OK")
        {
            let mut extra = Map::new();
            push_str(&mut extra, "itemId", item_id);
            push_str(&mut extra, "turnId", turn_id);
            push_str(&mut extra, "toolName", tool_name);
            push_str(&mut extra, "text", &js_utf16_prefix(&result.output, 16000));
            extra.insert("textComplete".into(), Value::Bool(true));
            events.push(base_event(
                "tool.output",
                thread_id,
                format!("{item_id}:out"),
                &end_at,
                extra,
            ));
        }
    }

    if !still_running {
        let status = match matched {
            None => "ok",
            Some(result) => {
                if result.ok {
                    "ok"
                } else if result.cancelled {
                    "cancelled"
                } else {
                    "error"
                }
            }
        };
        let mut details = Map::new();
        if let Some(result) = matched {
            if let Some(code) = result.exit_code {
                details.insert("exitCode".into(), Value::Number(code.into()));
            }
        }
        if let Some(duration) = duration_ms {
            details.insert("durationMs".into(), Value::Number(duration.into()));
        }
        if !cwd.is_empty() {
            push_str(&mut details, "cwd", &cwd);
        }
        if let Some(first) = files.first() {
            if !first.is_empty() {
                push_str(&mut details, "filePath", first);
            }
        }
        let diff = if is_edit_tool && !files.is_empty() {
            let diff_params = match mcp.as_ref().and_then(|call| {
                call.tool_name
                    .as_deref()
                    .filter(|name| !name.is_empty())
                    .and(call.args.as_object())
            }) {
                Some(args) => Some(args),
                None => params,
            };
            edit_diff_snippet(diff_params, &files[0])
        } else {
            String::new()
        };
        let mut extra = Map::new();
        push_str(&mut extra, "itemId", item_id);
        push_str(&mut extra, "turnId", turn_id);
        push_str(&mut extra, "toolName", tool_name);
        push_str(&mut extra, "title", &title);
        push_str(&mut extra, "status", status);
        if let Some(result) = matched {
            if let Some(code) = result.exit_code {
                extra.insert("exitCode".into(), Value::Number(code.into()));
            }
        }
        if let Some(duration) = duration_ms {
            extra.insert("durationMs".into(), Value::Number(duration.into()));
        }
        if !files.is_empty() {
            extra.insert("files".into(), strings_json(&files));
        }
        if let Some(changes) = file_changes {
            extra.insert("fileChanges".into(), file_changes_json(changes));
        }
        if !diff.is_empty() {
            push_str(&mut extra, "diff", &diff);
        }
        if is_subagent {
            extra.insert("subagent".into(), Value::Bool(true));
        }
        if !details.is_empty() {
            extra.insert("details".into(), Value::Object(details));
        }
        events.push(base_event(
            "tool.completed",
            thread_id,
            format!("{item_id}:end"),
            &end_at,
            extra,
        ));
    }
}
