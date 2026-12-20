//! Selective DeepSeek read actions by id, recency and output source.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use super::*;

pub(super) fn scan_selective_session(
    input: &SelectiveSessionInput,
    state: &mut SelectiveState,
) -> Result<(), String> {
    let mut header: Option<SelectiveHeaderMeta> = None;
    visit_deepseek_rows(input, |row| {
        if header.is_none() {
            let Some(object) = row.as_object() else {
                return Ok(false);
            };
            if object.get("type").and_then(Value::as_str) != Some("session") {
                return Ok(false);
            }
            if object.get("version").and_then(Value::as_f64) != Some(4.0) {
                return Ok(false);
            }
            let Some(id) = object.get("id").and_then(Value::as_str) else {
                return Ok(false);
            };
            if object
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .is_none()
            {
                return Ok(false);
            }
            iso_from_value(object.get("createdAt"), input.modified)?;
            header = Some(SelectiveHeaderMeta {
                header_id: id.to_string(),
                thread_id: format!("deepseek-{id}"),
                modified: input.modified,
                home: input.home.clone(),
            });
            return Ok(true);
        }
        let meta = header.as_ref().unwrap();
        state.on_row(meta, row)?;
        Ok(true)
    })?;
    Ok(())
}

pub(super) fn run_selective_session(
    input: &SelectiveSessionInput,
    mode: SelectiveMode,
) -> Result<Value, String> {
    let mut state = SelectiveState::new(mode, input.cache_identity.clone());
    scan_selective_session(input, &mut state)?;
    Ok(state.finish())
}

pub(super) fn read_events_by_ids_selective(input: &Value, ids: &[Value]) -> Result<Option<Value>, String> {
    let Some(session_input) = selective_session_input(input)? else {
        return Ok(None);
    };
    let mut parsed_ids = Vec::with_capacity(ids.len());
    let mut requested = HashSet::new();
    for id in ids {
        let parsed = id.as_str().map(str::to_string);
        if let Some(id) = &parsed {
            requested.insert(id.clone());
        }
        parsed_ids.push(parsed);
    }
    let mode = SelectiveMode::ByIds {
        ids: parsed_ids,
        requested,
    };
    Ok(Some(run_selective_session(&session_input, mode)?))
}

pub(super) fn read_recent_events_selective(input: &Value, limit: usize) -> Result<Option<Value>, String> {
    let Some(session_input) = selective_session_input(input)? else {
        return Ok(None);
    };
    Ok(Some(run_selective_session(
        &session_input,
        SelectiveMode::Recent { limit },
    )?))
}

pub(super) fn read_output_source_event_selective(
    input: &Value,
    event_id: &str,
) -> Result<Option<Value>, String> {
    let Some(session_input) = selective_session_input(input)? else {
        return Ok(None);
    };
    Ok(Some(run_selective_session(
        &session_input,
        SelectiveMode::Output {
            target: event_id.to_string(),
        },
    )?))
}

pub(super) fn select_events_by_ids_from_events(events: &[Value], ids: &[Value]) -> Value {
    let wanted: HashSet<&str> = ids.iter().filter_map(Value::as_str).collect();
    let mut found: HashMap<&str, &Value> = HashMap::new();
    for event in events {
        if let Some(id) = event.get("eventId").and_then(Value::as_str) {
            if wanted.contains(id) {
                found.insert(id, event);
            }
        }
    }
    let selected: Vec<Value> = ids
        .iter()
        .map(|id| {
            id.as_str()
                .and_then(|id| found.get(id))
                .map(|event| (*event).clone())
                .unwrap_or(Value::Null)
        })
        .collect();
    json!({"selected": true, "events": selected})
}

pub(super) fn select_recent_events_from_events(events: &[Value], limit: usize) -> Value {
    let mut filtered: Vec<Value> = events
        .iter()
        .filter(|event| {
            matches!(
                event.get("type").and_then(Value::as_str),
                Some("user.message") | Some("message.delta")
            )
        })
        .cloned()
        .collect();
    if filtered.len() > limit {
        let excess = filtered.len() - limit;
        filtered.drain(..excess);
    }
    json!({"selected": true, "events": filtered})
}

pub(super) fn select_output_source_event_from_events(events: &[Value], event_id: &str) -> Value {
    let Some(index) = events
        .iter()
        .position(|event| event.get("eventId").and_then(Value::as_str) == Some(event_id))
    else {
        return json!({"resolved": true, "event": Value::Null});
    };
    let direct = &events[index];
    let mut result = direct.clone();
    if direct.get("type").and_then(Value::as_str) == Some("message.delta") {
        let mut text = direct
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let item_id = direct.get("itemId");
        for event in events.iter().skip(index + 1) {
            if event.get("type").and_then(Value::as_str) != Some("message.delta")
                || event.get("itemId") != item_id
            {
                break;
            }
            let value = event.get("text").and_then(Value::as_str).unwrap_or("");
            let complete = event
                .get("textComplete")
                .map(js_truthy)
                .unwrap_or(false)
                || event
                    .get("textSnapshot")
                    .map(js_truthy)
                    .unwrap_or(false);
            if complete {
                text = value.to_string();
            } else {
                text.push_str(value);
            }
        }
        if let Some(object) = result.as_object_mut() {
            object.insert("text".to_string(), Value::String(text));
        }
    }
    json!({"resolved": true, "event": result})
}

pub(super) fn read_events_by_ids(input: &Value) -> Result<Value, String> {
    let ids = input
        .get("eventIds")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing eventIds".to_string())?;
    if let Some(events) = lookup_full_event_cache(input) {
        return Ok(select_events_by_ids_from_events(events.as_slice(), ids));
    }
    if let Some(result) = read_events_by_ids_selective(input, ids)? {
        return Ok(result);
    }
    let events = full_session_events(input)?;
    Ok(select_events_by_ids_from_events(events.as_slice(), ids))
}

pub(super) fn read_conversation_events(input: &Value) -> Result<Value, String> {
    let turns = input
        .get("turns")
        .and_then(Value::as_f64)
        .ok_or_else(|| "missing turns".to_string())?;
    let session = read_session_core_with(input, true)?;
    let selected = session
        .get("events")
        .and_then(Value::as_array)
        .map(|events| select_conversation_turns(events, turns))
        .unwrap_or_default();
    Ok(json!({"selected": true, "events": selected}))
}

pub(super) fn read_recent_events(input: &Value) -> Result<Value, String> {
    let limit = input.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize;
    if let Some(events) = lookup_full_event_cache(input) {
        return Ok(select_recent_events_from_events(events.as_slice(), limit));
    }
    if let Some(result) = read_recent_events_selective(input, limit)? {
        return Ok(result);
    }
    let events = full_session_events(input)?;
    Ok(select_recent_events_from_events(events.as_slice(), limit))
}

pub(super) fn read_output_source_event(input: &Value) -> Result<Value, String> {
    let event_id = input
        .get("eventId")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing eventId".to_string())?;
    if let Some(events) = lookup_full_event_cache(input) {
        return Ok(select_output_source_event_from_events(events.as_slice(), event_id));
    }
    if let Some(result) = read_output_source_event_selective(input, event_id)? {
        return Ok(result);
    }
    let events = full_session_events(input)?;
    Ok(select_output_source_event_from_events(events.as_slice(), event_id))
}
