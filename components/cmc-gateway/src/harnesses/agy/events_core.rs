//! AGY desktop background-subagent check and base events.

use serde_json::{Map, Value};
use super::super::{contains_bg_task_text, DecodedStep, StepTimes, ToolResult};
use super::*;

pub(crate) fn last_segment_background_active(steps: &[DecodedStep]) -> bool {
    let mut start = 0usize;
    for (index, step) in steps.iter().enumerate() {
        if matches!(step, DecodedStep::User { .. }) {
            start = index;
        }
    }
    for step in &steps[start..] {
        let DecodedStep::ToolResult { result } = step else {
            continue;
        };
        if !is_background_subagent_step(result) {
            continue;
        }
        if !result.finished || result.bg_task || contains_bg_task_text(&result.output) {
            return true;
        }
    }
    false
}

pub(super) fn is_background_subagent_step(parsed: &ToolResult) -> bool {
    let name = parsed.tool_name.as_str();
    if name == "invoke_subagent" || name == "manage_subagents" {
        return true;
    }
    if parsed.bg_task || contains_bg_task_text(&parsed.output) {
        return true;
    }
    let joined = format!("{}\n{}", parsed.summary, parsed.output);
    agy_native_activity_from_text(&joined).is_some()
}

pub(super) fn step_idx(step: &DecodedStep) -> i64 {
    match step {
        DecodedStep::Other { idx, .. }
        | DecodedStep::User { idx, .. }
        | DecodedStep::Assistant { idx, .. } => *idx,
        DecodedStep::ToolResult { result } => result.idx,
        DecodedStep::Error { idx, .. } => *idx,
    }
}

pub(super) fn step_times(step: &DecodedStep) -> &StepTimes {
    match step {
        DecodedStep::Other { times, .. }
        | DecodedStep::User { times, .. }
        | DecodedStep::Assistant { times, .. } => times,
        DecodedStep::ToolResult { result } => &result.times,
        DecodedStep::Error { times, .. } => times,
    }
}

pub(super) fn base_event(
    kind: &str,
    thread_id: &str,
    event_id: String,
    created_at: &str,
    extra: Map<String, Value>,
) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::String(kind.to_owned()));
    object.insert("threadId".into(), Value::String(thread_id.to_owned()));
    object.insert("eventId".into(), Value::String(event_id));
    object.insert("createdAt".into(), Value::String(created_at.to_owned()));
    for (key, value) in extra {
        object.insert(key, value);
    }
    Value::Object(object)
}

pub(super) fn push_str(map: &mut Map<String, Value>, key: &str, value: &str) {
    map.insert(key.into(), Value::String(value.to_owned()));
}

pub(super) fn strings_json(values: &[String]) -> Value {
    Value::Array(values.iter().cloned().map(Value::String).collect())
}

pub(super) fn file_changes_json(changes: &[super::super::FileChange]) -> Value {
    Value::Array(
        changes
            .iter()
            .map(|change| {
                let mut map = Map::new();
                map.insert("path".into(), Value::String(change.path.clone()));
                if let Some(added) = change.added {
                    map.insert("added".into(), Value::Number(added.into()));
                }
                if let Some(removed) = change.removed {
                    map.insert("removed".into(), Value::Number(removed.into()));
                }
                Value::Object(map)
            })
            .collect(),
    )
}
