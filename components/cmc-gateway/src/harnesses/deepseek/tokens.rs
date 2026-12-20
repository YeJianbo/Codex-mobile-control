//! DeepSeek goal and session token usage aggregation.

use serde_json::{json, Map, Value};
use std::collections::{HashMap};
use super::*;

pub(super) fn deepseek_goal(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    let outer = value.as_object();
    let goal = match outer.and_then(|object| object.get("goal")) {
        Some(goal) if !goal.is_null() => goal,
        _ => value,
    };
    if !js_truthy(goal) {
        return None;
    }
    let goal_object = goal.as_object()?;
    let objective = goal_object.get("objective").and_then(Value::as_str)?;
    if goal_object.get("phase").and_then(Value::as_str) == Some("complete") {
        return None;
    }
    let mut output = Map::new();
    output.insert(
        "objective".to_string(),
        Value::String(objective.to_string()),
    );
    if let Some(phase) = goal_object.get("phase") {
        output.insert("status".to_string(), phase.clone());
    }
    if let Some(id) = goal_object.get("id") {
        output.insert("goalId".to_string(), id.clone());
    }
    output.insert("tokensUsed".to_string(), json!(0));
    output.insert("tokenBudget".to_string(), Value::Null);
    if let Some(created) = outer.and_then(|object| object.get("createdAt")) {
        output.insert("createdAtMs".to_string(), created.clone());
    }
    if let Some(updated) = outer.and_then(|object| object.get("updatedAt")) {
        output.insert("updatedAtMs".to_string(), updated.clone());
    }
    Some(Value::Object(output))
}

pub(super) fn usage_number(usage: &Value, key: &str) -> Option<f64> {
    nonnegative_number(usage.as_object().and_then(|object| object.get(key)))
}

pub(super) fn all_sum(values: &[Option<f64>]) -> Option<f64> {
    if values.iter().any(Option::is_none) {
        return None;
    }
    Some(values.iter().map(|value| value.unwrap_or(0.0)).sum())
}

pub(super) fn deepseek_session_tokens(rows: &[Value]) -> Option<Tokens> {
    let mut messages: Vec<(String, &Value)> = Vec::new();
    let mut current_model: Option<(String, String)> = None;
    let mut last_window: Option<(String, String)> = None;
    let mut windows: HashMap<String, f64> = HashMap::new();
    let mut last_usage: Option<(usize, f64, Option<(String, String)>)> = None;
    let mut last_boundary: i64 = -1;

    for (index, row) in rows.iter().enumerate() {
        let row_object = row.as_object();
        let row_type = row_object
            .and_then(|object| object.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let data = row_object.and_then(|object| object.get("data"));
        if row_type == "model/selection" {
            let provider = obj_str(data, "provider");
            let model = obj_str(data, "model");
            if let (Some(provider), Some(model)) = (provider, model) {
                current_model = Some((provider.to_string(), model.to_string()));
            }
        } else if row_type == "request/header" {
            let config = obj_field(data, "header")
                .and_then(Value::as_object)
                .and_then(|header| header.get("config"))
                .and_then(Value::as_object);
            if let Some(config) = config {
                let provider = config.get("provider").and_then(Value::as_str);
                let model = config.get("model").and_then(Value::as_str);
                if let (Some(provider), Some(model)) = (provider, model) {
                    current_model = Some((provider.to_string(), model.to_string()));
                }
            }
        } else if row_type == "request/context" {
            let context_window = nonnegative_number(obj_field(data, "contextWindow"));
            let provider = obj_str(data, "provider");
            let model = obj_str(data, "model");
            if let (Some(provider), Some(model), Some(context_window)) =
                (provider, model, context_window)
            {
                if context_window > 0.0 {
                    last_window = Some((provider.to_string(), model.to_string()));
                    windows.insert(format_window_key(provider, model), context_window);
                }
            }
        } else if matches!(
            row_type,
            "compaction/start" | "compaction/end" | "compaction/summary"
        ) {
            last_boundary = index as i64;
        } else if row_type == "assistant/message" {
            let usage = obj_field(data, "usage");
            if let Some(usage) = usage.filter(|value| js_truthy(value)) {
                let message = obj_field(data, "message");
                let message_object = message.and_then(Value::as_object);
                let key = match message_object
                    .and_then(|object| object.get("id"))
                    .filter(|value| !value.is_null())
                {
                    Some(value) => js_string(value),
                    None => format!(
                        "{}:{}",
                        js_string_opt(obj_field(data, "turn")),
                        js_string_opt(obj_field(data, "step"))
                    ),
                };
                if let Some(slot) = messages.iter_mut().find(|(existing, _)| existing == &key) {
                    slot.1 = usage;
                } else {
                    messages.push((key, usage));
                }
                if let Some(total) = usage_number(usage, "totalTokens") {
                    let source = message_object
                        .and_then(|object| object.get("source"))
                        .and_then(Value::as_object);
                    let provider = source
                        .and_then(|object| object.get("provider"))
                        .and_then(Value::as_str);
                    let model = source
                        .and_then(|object| object.get("model"))
                        .and_then(Value::as_str);
                    let pair = match (provider, model) {
                        (Some(provider), Some(model)) => {
                            Some((provider.to_string(), model.to_string()))
                        }
                        _ => None,
                    };
                    last_usage = Some((index, total, pair.clone()));
                    if let Some(pair) = pair {
                        current_model = Some(pair);
                    }
                }
            }
        }
    }

    if messages.is_empty() {
        return None;
    }
    let usages: Vec<&Value> = messages.iter().map(|(_, usage)| *usage).collect();
    let inputs: Vec<Option<f64>> = usages
        .iter()
        .map(|usage| {
            let cold = usage_number(usage, "inputTokens");
            let cached = usage_number(usage, "cacheReadTokens").unwrap_or(0.0);
            cold.map(|cold| cold + cached)
        })
        .collect();
    let cached_present = usages
        .iter()
        .any(|usage| usage_number(usage, "cacheReadTokens").is_some());
    let cached = if cached_present {
        Some(
            usages
                .iter()
                .map(|usage| usage_number(usage, "cacheReadTokens").unwrap_or(0.0))
                .sum(),
        )
    } else {
        None
    };
    let output = all_sum(
        &usages
            .iter()
            .map(|usage| usage_number(usage, "outputTokens"))
            .collect::<Vec<_>>(),
    );
    let reasoning = all_sum(
        &usages
            .iter()
            .map(|usage| usage_number(usage, "reasoningTokens"))
            .collect::<Vec<_>>(),
    );
    let totals: Vec<Option<f64>> = usages
        .iter()
        .enumerate()
        .map(|(index, usage)| {
            if let Some(total) = usage_number(usage, "totalTokens") {
                return Some(total);
            }
            match (
                inputs.get(index).copied().flatten(),
                usage_number(usage, "outputTokens"),
            ) {
                (Some(input), Some(output)) => Some(input + output),
                _ => None,
            }
        })
        .collect();
    let total = all_sum(&totals);
    let context_window = match &current_model {
        Some((provider, model)) => windows.get(&format_window_key(provider, model)).copied(),
        None => match &last_window {
            Some((provider, model)) => windows.get(&format_window_key(provider, model)).copied(),
            None => None,
        },
    };
    let switched = last_usage
        .as_ref()
        .and_then(|(_, _, source)| source.as_ref())
        .map(|(provider, model)| {
            !provider.is_empty()
                && !model.is_empty()
                && current_model
                    .as_ref()
                    .map(|(current_provider, current_model)| {
                        provider != current_provider || model != current_model
                    })
                    .unwrap_or(false)
        })
        .unwrap_or(false);
    let boundary_after = last_usage
        .as_ref()
        .map(|(index, _, _)| last_boundary > *index as i64)
        .unwrap_or(false);
    let context = match &last_usage {
        None => None,
        Some((_, total, _)) => {
            if boundary_after || switched {
                None
            } else {
                Some(*total)
            }
        }
    };
    let context_state = if context.is_some() {
        "reported"
    } else if last_usage.is_some() && (boundary_after || switched) {
        "awaiting_usage"
    } else {
        "unavailable"
    };
    Some(Tokens {
        input: all_sum(&inputs),
        cached,
        output,
        reasoning,
        total,
        context,
        context_window,
        context_state,
    })
}
