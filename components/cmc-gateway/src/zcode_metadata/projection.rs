use serde_json::{Map, Value};

use super::value::{
    js_date_iso, js_date_iso_number, js_nullish_or_empty, js_number_option, js_number_or_zero,
    js_number_or_zero_truthy, js_number_to_string, js_template_or_zero, js_template_string,
    js_to_string, js_truthy, js_truthy_opt, model_key, native_workflow_run_id,
};

const RUNNING_WINDOW_MS: f64 = 120000.0;

fn terminal_message(message: &Value) -> bool {
    let completed = message.get("time").and_then(|time| time.get("completed"));
    if !js_truthy_opt(completed) {
        return false;
    }
    let error = message.get("error");
    let finish = message.get("finish");
    let condition = js_truthy_opt(error)
        || (js_truthy_opt(finish) && finish.and_then(Value::as_str) != Some("tool-calls"));
    if !condition {
        return false;
    }
    let discarded = match finish {
        Some(Value::String(value)) => value.ends_with("_discarded"),
        _ => false,
    };
    !discarded
}

fn parse_json_field(row: &Value, key: &str) -> Result<Value, String> {
    match row.get(key) {
        Some(value) if js_truthy(value) => {
            let text = js_to_string(value);
            serde_json::from_str::<Value>(&text).map_err(|error| error.to_string())
        }
        _ => Ok(Value::Object(Map::new())),
    }
}

fn expiry_contribution(row: &Value, updated: f64, status: &str, now: f64) -> f64 {
    if status != "running" {
        return f64::INFINITY;
    }
    let active_seen = js_number_or_zero_truthy(row.get("active_run_last_seen_at"));
    let mut expires = f64::INFINITY;
    for at in [updated, active_seen] {
        let candidate = at + RUNNING_WINDOW_MS;
        if candidate > now && candidate < expires {
            expires = candidate;
        }
    }
    expires
}

pub(super) fn session_from_row(row: &Value, now: f64) -> Result<(Value, f64), String> {
    let last = parse_json_field(row, "last_message")?;
    let user = parse_json_field(row, "user_message")?;
    let model_change = match row.get("model_change") {
        Some(value) if js_truthy(value) => {
            let text = js_to_string(value);
            Some(serde_json::from_str::<Value>(&text).map_err(|error| error.to_string())?)
        }
        _ => None,
    };
    let time_updated = js_number_option(row.get("time_updated"));
    let part_updated = js_number_or_zero_truthy(row.get("part_updated"));
    let message_updated = js_number_or_zero_truthy(row.get("message_updated"));
    let updated = if time_updated.is_nan() || part_updated.is_nan() || message_updated.is_nan() {
        f64::NAN
    } else {
        time_updated.max(part_updated).max(message_updated)
    };
    let role = last.get("role").and_then(Value::as_str);
    let last_assistant = role == Some("assistant");
    let completed_value = last.get("time").and_then(|time| time.get("completed"));
    let completed_truthy = js_truthy_opt(completed_value);
    let streaming = last_assistant && !completed_truthy && now - updated < RUNNING_WINDOW_MS;
    let finish = last.get("finish");
    let awaiting_tool = last_assistant
        && finish.and_then(Value::as_str) == Some("tool-calls")
        && now - updated < RUNNING_WINDOW_MS;
    let settle_at = js_number_or_zero(row.get("settle_at"));
    let created_value = last.get("time").and_then(|time| time.get("created"));
    let created_number = if js_truthy_opt(created_value) {
        js_number_option(created_value)
    } else {
        0.0
    };
    let resumed = settle_at > 0.0 && created_number > settle_at;
    let open_row = last_assistant && !completed_truthy && !js_truthy_opt(finish);
    let outcome = row.get("last_outcome").and_then(Value::as_str);
    let settled = (outcome == Some("interrupted") || outcome == Some("error"))
        && !resumed
        && (settle_at > 0.0 || !open_row);
    let empty_finish = finish.and_then(Value::as_str) != Some("tool-calls");
    let turn_over = last_assistant && completed_truthy && !resumed && empty_finish;
    let target_status = row.get("target_status").and_then(Value::as_str);
    let active_seen = js_number_or_zero_truthy(row.get("active_run_last_seen_at"));
    let active = !settled
        && !turn_over
        && (streaming
            || awaiting_tool
            || (target_status == Some("active") && now - active_seen < RUNNING_WINDOW_MS));
    let status = if active {
        "running"
    } else if outcome == Some("error") {
        "error"
    } else if outcome == Some("interrupted") {
        "interrupted"
    } else if outcome == Some("completed") || terminal_message(&last) {
        "completed"
    } else {
        "idle"
    };
    let selection = model_change
        .as_ref()
        .and_then(|change| change.get("selection"));
    let fallback = model_change
        .as_ref()
        .and_then(|change| change.get("fallback"));
    let changed_at = js_number_or_zero(model_change.as_ref().and_then(|change| change.get("at")));
    let input_at = js_number_or_zero(user.get("at"));
    let switched = if changed_at > input_at {
        model_key(selection).or_else(|| model_key(fallback))
    } else {
        None
    };
    let switched_effort = (if changed_at > input_at {
        selection
    } else {
        None
    })
    .and_then(|selection| selection.get("options"))
    .and_then(|options| options.get("reasoningLevel"))
    .cloned();
    let user_effort = user
        .get("modelSelection")
        .and_then(|selection| selection.get("options"))
        .and_then(|options| options.get("reasoningLevel"))
        .cloned();
    let effort = match switched_effort {
        Some(value) if js_truthy(&value) => Some(value),
        _ => user_effort,
    };
    let last_model_key = if role == Some("user") {
        model_key(last.get("modelSelection"))
    } else {
        model_key(Some(&last))
    };
    let model = switched
        .or(last_model_key)
        .or_else(|| model_key(user.get("modelSelection")));
    let completed_at = if status == "completed" {
        completed_value
            .filter(|value| js_truthy(value))
            .cloned()
            .unwrap_or(Value::from(0))
    } else {
        Value::from(0)
    };
    let mut session = Map::new();
    session.insert(
        "sessionId".to_string(),
        row.get("id").cloned().unwrap_or(Value::Null),
    );
    let revision = format!(
        "{}:{}:{}:{}:{}:{}:{}",
        js_number_to_string(updated),
        js_template_string(row.get("last_outcome")),
        status,
        js_template_string(row.get("title")),
        js_nullish_or_empty(row.get("goal_time_updated")),
        js_nullish_or_empty(row.get("target_status")),
        js_template_or_zero(model_change.as_ref().and_then(|change| change.get("at")))
    );
    session.insert("revision".to_string(), Value::String(revision));
    if let Some(tokens) = row.get("native_tokens") {
        session.insert("tokens".to_string(), tokens.clone());
    }
    if let Some(model) = model {
        session.insert("model".to_string(), Value::String(model));
    }
    if let Some(effort) = effort {
        session.insert("effort".to_string(), effort);
    }
    session.insert("completedAt".to_string(), completed_at);
    let mut thread = Map::new();
    thread.insert(
        "id".to_string(),
        Value::String(format!("zcode-{}", js_template_string(row.get("id")))),
    );
    if let Some(project_path) = row.get("directory") {
        thread.insert("projectPath".to_string(), project_path.clone());
    }
    thread.insert(
        "title".to_string(),
        match row.get("title") {
            Some(value) if js_truthy(value) => value.clone(),
            _ => Value::String("新会话".to_string()),
        },
    );
    thread.insert("status".to_string(), Value::String(status.to_string()));
    thread.insert(
        "createdAt".to_string(),
        Value::String(js_date_iso(row.get("time_created"))?),
    );
    thread.insert(
        "updatedAt".to_string(),
        Value::String(js_date_iso_number(updated)?),
    );
    if let Some(objective) = row.get("goal_objective").and_then(Value::as_str) {
        if row.get("target_status").and_then(Value::as_str) != Some("complete") {
            let mut goal = Map::new();
            goal.insert(
                "objective".to_string(),
                Value::String(objective.to_string()),
            );
            if let Some(value) = row.get("target_status") {
                goal.insert("status".to_string(), value.clone());
            }
            if let Some(value) = row.get("goal_target_id") {
                goal.insert("goalId".to_string(), value.clone());
            }
            goal.insert(
                "tokensUsed".to_string(),
                row.get("goal_tokens_used")
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or(Value::from(0)),
            );
            goal.insert(
                "tokenBudget".to_string(),
                row.get("goal_token_budget")
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            goal.insert(
                "timeUsedSeconds".to_string(),
                row.get("goal_time_used_seconds")
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or(Value::from(0)),
            );
            if let Some(value) = row.get("goal_time_created") {
                goal.insert("createdAtMs".to_string(), value.clone());
            }
            if let Some(value) = row.get("goal_time_updated") {
                goal.insert("updatedAtMs".to_string(), value.clone());
            }
            thread.insert("goal".to_string(), Value::Object(goal));
        }
    }
    let task_type = row.get("task_type").and_then(Value::as_str);
    if matches!(task_type, Some("subagent_child") | Some("workflow_child")) {
        let mut subagent = Map::new();
        subagent.insert(
            "parentThreadId".to_string(),
            Value::String(format!(
                "zcode-{}",
                js_template_string(row.get("parent_id"))
            )),
        );
        if let Some(agent) = user.get("agent").filter(|value| js_truthy(value)) {
            subagent.insert("role".to_string(), agent.clone());
        } else {
            let fallback_role = if task_type == Some("workflow_child") {
                "zcode-workflow"
            } else {
                "subagent"
            };
            subagent.insert("role".to_string(), Value::String(fallback_role.to_string()));
        }
        if task_type == Some("workflow_child") {
            if let Some(run_id) = row
                .get("id")
                .and_then(Value::as_str)
                .and_then(native_workflow_run_id)
            {
                subagent.insert("runId".to_string(), Value::String(run_id));
            }
        }
        thread.insert("subagent".to_string(), Value::Object(subagent));
    }
    session.insert("thread".to_string(), Value::Object(thread));
    let contribution = expiry_contribution(row, updated, status, now);
    Ok((Value::Object(session), contribution))
}
