//! Bounded full-session event cache for DeepSeek reads.

use serde_json::{Value};
use std::sync::{Arc, Mutex, OnceLock};
use super::*;

pub(super) const FULL_EVENT_CACHE_LIMIT: usize = 8 * 1024 * 1024;
pub(super) const FULL_EVENT_CACHE_BASE: usize = 4 * 1024;
pub(super) const FULL_EVENT_ITEM_BASE: usize = 512;

pub(super) struct FullEventCache {
    pub(super) file: String,
    pub(super) key: String,
    pub(super) events: Arc<Vec<Value>>,
}

static FULL_EVENT_CACHE: OnceLock<Mutex<Vec<FullEventCache>>> = OnceLock::new();

pub(super) fn estimated_value_bytes(value: &Value, total: &mut usize, limit: usize) -> bool {
    let overhead = match value {
        Value::Null | Value::Bool(_) => 8,
        Value::Number(_) => 16,
        Value::String(text) => 24usize.saturating_add(text.len().saturating_mul(2)),
        Value::Array(items) => 16usize.saturating_add(items.len().saturating_mul(16)),
        Value::Object(map) => 16usize.saturating_add(map.len().saturating_mul(24)),
    };
    *total = total.saturating_add(overhead);
    if *total > limit {
        return true;
    }
    match value {
        Value::Array(items) => {
            for item in items {
                if estimated_value_bytes(item, total, limit) {
                    return true;
                }
            }
        }
        Value::Object(map) => {
            for (key, item) in map {
                *total = total.saturating_add(key.len().saturating_mul(2));
                if *total > limit || estimated_value_bytes(item, total, limit) {
                    return true;
                }
            }
        }
        _ => {}
    }
    false
}

pub(super) fn estimated_history_bytes(events: &[Value], limit: usize) -> Option<usize> {
    let mut total = FULL_EVENT_CACHE_BASE;
    if total > limit {
        return None;
    }
    for event in events {
        total = total.saturating_add(FULL_EVENT_ITEM_BASE);
        if total > limit || estimated_value_bytes(event, &mut total, limit) {
            return None;
        }
    }
    Some(total)
}

pub(super) fn full_event_cache_identity(input: &Value) -> Option<(String, String)> {
    match (
        input.get("file").and_then(Value::as_str),
        input.get("revision").and_then(Value::as_str),
        input.get("modified").and_then(Value::as_f64),
    ) {
        (Some(file), Some(revision), Some(modified))
            if input.get("window").is_none()
                && input.get("metadataOnly").and_then(Value::as_bool) != Some(true)
                && input
                    .get("overrides")
                    .map(|value| !js_truthy(value))
                    .unwrap_or(true) =>
        {
            Some((
                format!("{file}\0{revision}\0{modified}\0{}", native_home(input)),
                file.to_string(),
            ))
        }
        _ => None,
    }
}

pub(super) fn lookup_full_event_cache(input: &Value) -> Option<Arc<Vec<Value>>> {
    let (key, _) = full_event_cache_identity(input)?;
    let cache = FULL_EVENT_CACHE.get()?;
    let guard = cache.lock().ok()?;
    guard
        .iter()
        .find(|entry| entry.key == key.as_str())
        .map(|entry| entry.events.clone())
}

pub(super) fn store_full_event_cache_entry(key: String, file: String, events: Arc<Vec<Value>>) {
    let cache = FULL_EVENT_CACHE.get_or_init(|| Mutex::new(Vec::new()));
    if let Ok(mut guard) = cache.lock() {
        guard.retain(|entry| entry.file != file);
        guard.push(FullEventCache {
            file,
            key,
            events,
        });
        if guard.len() > 4 {
            let excess = guard.len() - 4;
            guard.drain(..excess);
        }
    }
}

pub(super) fn clear_full_event_cache_file(file: &str) {
    if let Some(cache) = FULL_EVENT_CACHE.get() {
        if let Ok(mut guard) = cache.lock() {
            guard.retain(|entry| entry.file != file);
        }
    }
}

pub(super) fn full_session_events(input: &Value) -> Result<Arc<Vec<Value>>, String> {
    let cache_identity = full_event_cache_identity(input);
    if let Some((key, _)) = cache_identity.as_ref() {
        if let Some(cache) = FULL_EVENT_CACHE.get() {
            if let Ok(guard) = cache.lock() {
                if let Some(entry) = guard.iter().find(|entry| entry.key == key.as_str()) {
                    return Ok(entry.events.clone());
                }
            }
        }
    }
    let mut session = read_session_core(input)?;
    let events = session
        .get_mut("events")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    let events = Arc::new(events);
    if let Some((key, file)) = cache_identity {
        let retainable = estimated_history_bytes(events.as_slice(), FULL_EVENT_CACHE_LIMIT).is_some();
        if retainable {
            store_full_event_cache_entry(key, file, events.clone());
        } else {
            clear_full_event_cache_file(&file);
        }
    }
    Ok(events)
}
