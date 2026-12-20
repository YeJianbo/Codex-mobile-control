//! AGY desktop conversation event building.

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use super::super::{DecodedStep, ToolResult};
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum EventMode {
    All,
    RecentSearch,
}

pub(crate) fn build_events(
    thread_id: &str,
    session: &str,
    steps: &[DecodedStep],
    final_status: &str,
) -> Vec<Value> {
    let preconsumed = HashSet::new();
    build_events_inner(
        thread_id,
        session,
        steps,
        final_status,
        &[],
        &preconsumed,
        true,
        EventMode::All,
    )
}

pub(crate) fn build_events_selected<'a>(
    thread_id: &str,
    session: &str,
    steps: &'a [DecodedStep],
    final_status: &str,
    extra_results: &'a [ToolResult],
    preconsumed: &HashSet<i64>,
    last_is_global: bool,
) -> Vec<Value> {
    build_events_inner(
        thread_id,
        session,
        steps,
        final_status,
        extra_results,
        preconsumed,
        last_is_global,
        EventMode::All,
    )
}

pub(crate) fn build_recent_search_events(
    thread_id: &str,
    session: &str,
    steps: &[DecodedStep],
    final_status: &str,
) -> Vec<Value> {
    let preconsumed = HashSet::new();
    build_events_inner(
        thread_id,
        session,
        steps,
        final_status,
        &[],
        &preconsumed,
        true,
        EventMode::RecentSearch,
    )
}

pub(super) fn build_events_inner<'a>(
    thread_id: &str,
    session: &str,
    steps: &'a [DecodedStep],
    final_status: &str,
    extra_results: &'a [ToolResult],
    preconsumed: &HashSet<i64>,
    last_is_global: bool,
    mode: EventMode,
) -> Vec<Value> {
    let mut events: Vec<Value> = Vec::new();
    let turn = format!("agy-dt-{session}");
    let mut step132_by_call_id: HashMap<&'a str, &'a ToolResult> = HashMap::new();
    for step in steps {
        if let DecodedStep::ToolResult { result } = step {
            if !result.call_id.is_empty() {
                step132_by_call_id.insert(result.call_id.as_str(), result);
            }
        }
    }
    for result in extra_results {
        if result.call_id.is_empty() {
            continue;
        }
        match step132_by_call_id.get(result.call_id.as_str()) {
            Some(existing) if existing.idx >= result.idx => {}
            _ => {
                step132_by_call_id.insert(result.call_id.as_str(), result);
            }
        }
    }
    let mut consumed132: HashSet<i64> = preconsumed.clone();
    let mut turn_segments: Vec<(usize, usize)> = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        if matches!(step, DecodedStep::User { .. }) || turn_segments.is_empty() {
            turn_segments.push((index, index + 1));
        } else if let Some(last) = turn_segments.last_mut() {
            last.1 = index + 1;
        }
    }

    for (seg_index, &(seg_start, seg_end)) in turn_segments.iter().enumerate() {
        let segment = &steps[seg_start..seg_end];
        let is_last_turn = seg_index == turn_segments.len().saturating_sub(1) && last_is_global;
        let is_turn_running =
            is_last_turn && (final_status == "running" || last_segment_background_active(segment));
        let first_step = &segment[0];
        let first_times = step_times(first_step);
        let turn_id = format!(
            "{turn}:{}",
            if matches!(first_step, DecodedStep::User { .. }) {
                step_idx(first_step)
            } else {
                0
            }
        );
        let start_at = first_times.created_at.clone();
        if mode == EventMode::All {
            let mut started = Map::new();
            push_str(&mut started, "turnId", &turn_id);
            events.push(base_event(
                "turn.started",
                thread_id,
                format!("{turn_id}:start"),
                &start_at,
                started,
            ));
        }
        let mut final_text: Option<usize> = None;
        let mut last_completed_at = if !first_times.completed_at.is_empty() {
            first_times.completed_at.clone()
        } else {
            start_at.clone()
        };
        macro_rules! bump_end {
            ($at:expr) => {{
                let at: &str = $at;
                if !at.is_empty()
                    && (last_completed_at.is_empty() || at > last_completed_at.as_str())
                {
                    last_completed_at = at.to_owned();
                }
            }};
        }

        for step in segment {
            if matches!(step, DecodedStep::ToolResult { .. }) {
                final_text = None;
            }
            let times = step_times(step);
            bump_end!(if !times.completed_at.is_empty() {
                times.completed_at.as_str()
            } else {
                times.created_at.as_str()
            });
            match step {
                DecodedStep::User {
                    idx,
                    times,
                    text,
                    attachments,
                } => {
                    if !text.is_empty() || !attachments.is_empty() {
                        let mut extra = Map::new();
                        push_str(&mut extra, "turnId", &turn_id);
                        push_str(&mut extra, "text", text);
                        if !attachments.is_empty() {
                            extra.insert(
                                "attachments".into(),
                                Value::Array(
                                    attachments
                                        .iter()
                                        .map(|item| {
                                            let mut map = Map::new();
                                            push_str(&mut map, "name", &item.name);
                                            push_str(&mut map, "path", &item.path);
                                            Value::Object(map)
                                        })
                                        .collect(),
                                ),
                            );
                        }
                        events.push(base_event(
                            "user.message",
                            thread_id,
                            format!("{turn}:u{idx}"),
                            &times.created_at,
                            extra,
                        ));
                    }
                }
                DecodedStep::Assistant {
                    idx,
                    times,
                    thinking,
                    response,
                    tools,
                } => {
                    if mode == EventMode::All && !thinking.is_empty() {
                        let mut extra = Map::new();
                        push_str(&mut extra, "itemId", &format!("{turn}:reasoning:{idx}"));
                        push_str(&mut extra, "turnId", &turn_id);
                        push_str(&mut extra, "text", thinking);
                        extra.insert("textComplete".into(), Value::Bool(true));
                        events.push(base_event(
                            "reasoning.summary",
                            thread_id,
                            format!("{turn}:r{idx}"),
                            &times.created_at,
                            extra,
                        ));
                    }
                    if !tools.is_empty() {
                        final_text = None;
                    }
                    if !response.is_empty() {
                        let created_at = if !times.completed_at.is_empty() {
                            times.completed_at.as_str()
                        } else {
                            times.created_at.as_str()
                        };
                        let mut extra = Map::new();
                        push_str(&mut extra, "itemId", &format!("{turn}:{idx}"));
                        push_str(&mut extra, "turnId", &turn_id);
                        push_str(&mut extra, "text", response);
                        extra.insert("textComplete".into(), Value::Bool(true));
                        push_str(&mut extra, "phase", "commentary");
                        events.push(base_event(
                            "message.delta",
                            thread_id,
                            format!("{turn}:a{idx}"),
                            created_at,
                            extra,
                        ));
                        if tools.is_empty() {
                            final_text = Some(events.len() - 1);
                        }
                    }
                    if mode == EventMode::All {
                        for (tool_index, tool) in tools.iter().enumerate() {
                            let matched = if tool.call_id.is_empty() {
                                None
                            } else {
                                step132_by_call_id.get(tool.call_id.as_str()).copied()
                            };
                            if let Some(result) = matched {
                                consumed132.insert(result.idx);
                                if !result.times.completed_at.is_empty() {
                                    bump_end!(result.times.completed_at.as_str());
                                }
                            }
                            emit_tool(
                                &mut events,
                                thread_id,
                                &turn_id,
                                &format!("{turn}:{idx}:t{tool_index}"),
                                &tool.name,
                                &tool.params,
                                times,
                                matched,
                                is_turn_running,
                            );
                        }
                    }
                }
                DecodedStep::ToolResult { result } => {
                    if mode == EventMode::All
                        && !consumed132.contains(&result.idx)
                        && !result.tool_name.is_empty()
                    {
                        consumed132.insert(result.idx);
                        if !result.times.completed_at.is_empty() {
                            bump_end!(result.times.completed_at.as_str());
                        }
                        emit_tool(
                            &mut events,
                            thread_id,
                            &turn_id,
                            &format!("{turn}:{}:t0", result.idx),
                            &result.tool_name,
                            &result.raw_params,
                            &result.times,
                            Some(result),
                            is_turn_running,
                        );
                    }
                }
                DecodedStep::Error {
                    idx,
                    times,
                    message,
                } => {
                    if mode == EventMode::All && !message.is_empty() {
                        let created_at = if !times.completed_at.is_empty() {
                            times.completed_at.as_str()
                        } else {
                            times.created_at.as_str()
                        };
                        let mut extra = Map::new();
                        push_str(&mut extra, "turnId", &turn_id);
                        push_str(&mut extra, "text", message);
                        events.push(base_event(
                            "error",
                            thread_id,
                            format!("{turn}:e{idx}"),
                            created_at,
                            extra,
                        ));
                    }
                }
                DecodedStep::Other { .. } => {}
            }
        }

        if let Some(index) = final_text {
            if let Some(object) = events.get_mut(index).and_then(Value::as_object_mut) {
                object.insert("phase".into(), Value::String("final_answer".to_owned()));
            }
        }
        if mode == EventMode::All && !is_turn_running {
            let end_status = if is_last_turn {
                final_status.to_owned()
            } else {
                "completed".to_owned()
            };
            let created_at = if !last_completed_at.is_empty() {
                last_completed_at.clone()
            } else {
                start_at.clone()
            };
            let mut extra = Map::new();
            push_str(&mut extra, "turnId", &turn_id);
            push_str(&mut extra, "status", &end_status);
            events.push(base_event(
                "turn.completed",
                thread_id,
                format!("{turn_id}:end"),
                &created_at,
                extra,
            ));
        }
    }

    events
}
