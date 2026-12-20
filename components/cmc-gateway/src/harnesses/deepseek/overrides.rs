//! DeepSeek session overrides from native log rows.

use serde_json::{Value};
use super::*;

pub(super) fn parse_overrides(input: &Value) -> Result<Option<Overrides>, String> {
    let Some(raw) = input.get("overrides") else {
        return Ok(None);
    };
    if !js_truthy(raw) {
        return Ok(None);
    }
    let Some(object) = raw.as_object() else {
        return Err("invalid overrides".to_string());
    };
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let first_text = object
        .get("firstText")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let model = object
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    let effort = object
        .get("effort")
        .and_then(Value::as_str)
        .map(str::to_string);
    let goal = object.get("goal").cloned();
    let status = match object.get("status") {
        Some(Value::String(value)) => value.clone(),
        _ => "idle".to_string(),
    };
    let tokens = object.get("tokens").map(|value| {
        if value.is_null() {
            Value::Null
        } else {
            value.clone()
        }
    });
    let updated = match object.get("updated") {
        None => None,
        Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_f64()
                .ok_or_else(|| "invalid overrides".to_string())?,
        ),
    };
    let descriptor = match object.get("descriptor") {
        Some(value) if js_truthy(value) => {
            let object = value.as_object();
            Some(Descriptor {
                label: object
                    .and_then(|object| object.get("label"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                provider: object
                    .and_then(|object| object.get("provider"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                model: object
                    .and_then(|object| object.get("model"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                effort: object
                    .and_then(|object| object.get("effort"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            })
        }
        _ => None,
    };
    Ok(Some(Overrides {
        title,
        first_text,
        model,
        effort,
        goal,
        status,
        tokens,
        updated,
        descriptor,
    }))
}

pub(super) fn find_time_marker(line: &str) -> Option<f64> {
    let bytes = line.as_bytes();
    let marker = b"\"time\":";
    if bytes.len() < marker.len() {
        return None;
    }
    for index in 0..=bytes.len() - marker.len() {
        if &bytes[index..index + marker.len()] != marker {
            continue;
        }
        let mut end = index + marker.len();
        let start = end;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        if end == start {
            continue;
        }
        let digits = &line[start..end];
        return Some(digits.parse::<f64>().unwrap_or(f64::INFINITY));
    }
    None
}

// Native subagent/descriptor rows: effort alone does not make a descriptor
// valid, and the input-overrides descriptor in parse_overrides is exempt.
pub(super) fn native_descriptor(data: Option<&Value>) -> Option<Descriptor> {
    let value = Descriptor {
        label: obj_str(data, "label").map(str::to_string),
        provider: obj_str(data, "agentProvider").map(str::to_string),
        model: obj_str(data, "agentModel").map(str::to_string),
        effort: obj_str(data, "agentReasoningEffort").map(str::to_string),
    };
    let valid = [&value.label, &value.provider, &value.model]
        .into_iter()
        .any(|field| field.as_ref().is_some_and(|s| !s.is_empty()));
    valid.then_some(value)
}

pub(super) fn deepseek_overrides(lines: &[&str], modified: f64) -> Result<Overrides, String> {
    let mut title: Option<String> = None;
    let mut descriptor: Option<Descriptor> = None;
    let mut descriptor_found = false;
    let mut goal: Option<Value> = None;
    let mut goal_found = false;
    let mut header_model: Option<String> = None;
    let mut header_effort: Option<String> = None;
    let mut header_found = false;
    let mut assistant_model: Option<String> = None;
    let mut updated = modified;
    let mut updated_found = false;

    if lines.len() > 1 {
        for index in (1..lines.len()).rev() {
            let line = lines[index];
            if !updated_found {
                if let Some(value) = find_time_marker(line) {
                    updated = value;
                    updated_found = true;
                }
            }
            if title.is_none() && line.contains("\"type\":\"session/title\"") {
                if let Some(row) = parse_line(line) {
                    if js_truthy(&row) {
                        if let Some(title_value) = row_data(&row)
                            .and_then(|data| data.get("title"))
                            .and_then(Value::as_str)
                        {
                            title = Some(title_value.to_string());
                        }
                    }
                }
            }
            if !descriptor_found && line.contains("\"type\":\"subagent/descriptor\"") {
                if let Some(row) = parse_line(line) {
                    if js_truthy(&row) {
                        descriptor_found = true;
                        if let Some(value) = native_descriptor(obj_field(Some(&row), "data")) {
                            descriptor = Some(value);
                        }
                    }
                }
            }
            if !header_found && line.contains("\"type\":\"request/header\"") {
                if let Some(row) = parse_line(line) {
                    if js_truthy(&row) {
                        header_found = true;
                        let config = row_data(&row)
                            .and_then(|data| data.get("header"))
                            .and_then(Value::as_object)
                            .and_then(|header| header.get("config"))
                            .and_then(Value::as_object);
                        if let Some(config) = config {
                            let provider = config.get("provider").and_then(Value::as_str);
                            let model = config.get("model").and_then(Value::as_str);
                            if let (Some(provider), Some(model)) = (provider, model) {
                                header_model = Some(format_model_pair(provider, model));
                            }
                            if let Some(value) =
                                config.get("reasoningEffort").and_then(Value::as_str)
                            {
                                header_effort = Some(value.to_string());
                            }
                        }
                    }
                }
            }
            if assistant_model.is_none() && line.contains("\"type\":\"assistant/message\"") {
                if let Some(row) = parse_line(line) {
                    if js_truthy(&row) {
                        let source = row_data(&row)
                            .and_then(|data| data.get("message"))
                            .and_then(Value::as_object)
                            .and_then(|message| message.get("source"))
                            .and_then(Value::as_object);
                        let provider = source
                            .and_then(|source| source.get("provider"))
                            .and_then(Value::as_str);
                        let model = source
                            .and_then(|source| source.get("model"))
                            .and_then(Value::as_str);
                        if let (Some(provider), Some(model)) = (provider, model) {
                            assistant_model = Some(format_model_pair(provider, model));
                        }
                    }
                }
            }
            if !goal_found && line.contains("\"type\":\"goal/change\"") {
                if let Some(row) = parse_line(line) {
                    if js_truthy(&row) {
                        goal_found = true;
                        let data = row_data(&row);
                        let clear = data
                            .and_then(|data| data.get("operation"))
                            .and_then(Value::as_str)
                            == Some("clear");
                        goal = if clear {
                            None
                        } else {
                            deepseek_goal(obj_field(Some(&row), "data"))
                        };
                    }
                }
            }
        }
    }

    let model = assistant_model.or(header_model);
    let mut token_rows: Vec<Value> = Vec::new();
    let mut first_user: Option<Value> = None;
    let mut first_user_seen = false;
    for (index, line) in lines.iter().enumerate() {
        if index >= 1 && !first_user_seen && line.contains("\"type\":\"user/message\"") {
            first_user_seen = true;
            if let Some(row) = parse_line(line) {
                if js_truthy(&row) {
                    first_user = Some(row);
                }
            }
        }
        if line.is_empty() {
            continue;
        }
        if line.contains("\"usage\"")
            || line.contains("\"type\":\"model/selection\"")
            || line.contains("\"type\":\"request/header\"")
            || line.contains("\"type\":\"request/context\"")
            || line.contains("\"type\":\"compaction/")
        {
            if let Some(row) = parse_line(line) {
                if js_truthy(&row) {
                    token_rows.push(row);
                }
            }
        }
    }
    let first_text = first_user.as_ref().map(|row| {
        js_slice(
            &strip_session_instruction_prefix(&message_text(obj_field(Some(row), "data"))),
            100,
        )
    });
    let tokens = deepseek_session_tokens(&token_rows)
        .map(Tokens::into_value)
        .unwrap_or(Value::Null);
    Ok(Overrides {
        title: title.unwrap_or_default(),
        first_text: first_text.unwrap_or_default(),
        model,
        effort: header_effort,
        goal,
        status: "idle".to_string(),
        tokens: Some(tokens),
        updated: Some(updated),
        descriptor,
    })
}

pub(super) fn deepseek_session_tokens_value(rows: &[Value], overrides: Option<&Overrides>) -> Value {
    if let Some(tokens) = overrides.and_then(|overrides| overrides.tokens.as_ref()) {
        return tokens.clone();
    }
    deepseek_session_tokens(rows)
        .map(Tokens::into_value)
        .unwrap_or(Value::Null)
}
