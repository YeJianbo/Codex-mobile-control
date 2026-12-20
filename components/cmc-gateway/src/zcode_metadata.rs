//! ZCode sidebar metadata index and snapshot reads (`action:"metadata"`).
//!
//! Modes:
//! - `index`: returns the cached native rows.
//! - `snapshot`: returns `{revision}` when `knownRevision` matches the live
//!   snapshot, otherwise `{revision, sessions}`.
//! - `delta`: like `snapshot`, but incremental changes return
//!   `{revision, base, upsert, removed, order}` so the metadata worker does not
//!   copy every session on each change.
//! - `find`: reads one visible native session by `sessionId`, thread ID or
//!   alias candidates without loading or copying the full index.
//!
//! The native row cache mirrors the existing v2 disk cache format. SQLite is
//! opened read-only per scan and closed immediately afterwards; file/WAL stat
//! stamps replace the old per-connection `PRAGMA data_version` gate so no
//! native handle survives a request.

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[path = "zcode_metadata/cache.rs"]
mod cache;
#[path = "zcode_metadata/projection.rs"]
mod projection;
#[path = "zcode_metadata/source.rs"]
mod source;
#[path = "zcode_metadata/value.rs"]
mod value;

use cache::{
    compare_rows_desc, db_stamp, init_cache, min_expiry, new_uuid, state, IndexUpdate,
    MetadataState,
};
use projection::session_from_row;
use source::{
    lookup_goal_fields, lookup_model_change, lookup_native_tokens, lookup_visible_row,
    lookup_visible_rows, scan_index,
};

pub fn run(input: &Value) -> Result<Value, String> {
    let mut guard = state().lock().unwrap_or_else(|error| error.into_inner());
    match run_inner(input, &mut guard) {
        Ok(value) => Ok(value),
        Err(message) => {
            let mut out = Map::new();
            out.insert("error".to_string(), Value::String(message));
            Ok(Value::Object(out))
        }
    }
}

fn run_inner(input: &Value, state: &mut MetadataState) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "zcode: input.file must be a non-empty string".to_string())?;
    let mode = input
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("snapshot");
    if !matches!(mode, "snapshot" | "delta" | "index" | "find") {
        return Err("zcode: unknown metadata mode".to_string());
    }
    if mode == "find" {
        return find_session(file, input);
    }
    if state.file != file {
        state.reset(file);
    }
    if mode == "index" {
        let update = match ensure_index(state, input, file) {
            Ok(update) => update,
            Err(error) => {
                state.sessions_valid = false;
                return Err(error);
            }
        };
        if update.changed {
            state.sessions_valid = false;
        }
        return Ok(Value::Array(state.rows.clone()));
    }
    let now = metadata_now(input)?;
    let known = input
        .get("knownRevision")
        .and_then(Value::as_str)
        .map(str::to_string);
    let update = match ensure_index(state, input, file) {
        Ok(update) => update,
        Err(error) => {
            state.sessions_valid = false;
            return Err(error);
        }
    };
    let base_valid = state.sessions_valid;
    let base_revision = state.revision.clone();
    let expires_due = now >= state.expires_at;
    let needs = !state.sessions_valid || update.changed || expires_due;
    if !needs {
        return Ok(ready_response(state, known.as_deref()));
    }
    state.sessions_valid = false;
    if update.changed && base_valid && !expires_due {
        incremental_update(state, &update, now, mode, known.as_deref(), &base_revision)
    } else {
        full_update(
            state,
            now,
            mode,
            known.as_deref(),
            &base_revision,
            base_valid,
        )
    }
}

fn metadata_now(input: &Value) -> Result<f64, String> {
    match input.get("nowMs") {
        None | Some(Value::Null) => Ok(SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as f64)
            .unwrap_or(0.0)),
        Some(value) => value
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| "zcode: input.nowMs must be a number".to_string()),
    }
}

fn find_session(file: &str, input: &Value) -> Result<Value, String> {
    let thread_id = input
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| "zcode: input.threadId must be a string".to_string())?;
    let now = metadata_now(input)?;
    let session_id = input
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let alias_ids: Vec<&str> = input
        .get("aliasSessionIds")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .filter(|value| !value.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let exact_candidates: Option<Vec<&str>> =
        match input.get("candidates") {
            Some(value) => {
                let values = value.as_array().ok_or_else(|| {
                    "zcode: input.candidates must be an array of strings".to_string()
                })?;
                let mut ids = Vec::with_capacity(values.len());
                for value in values {
                    ids.push(value.as_str().ok_or_else(|| {
                        "zcode: input.candidates must contain strings".to_string()
                    })?);
                }
                Some(ids)
            }
            None => None,
        };
    let mut out = Map::new();
    if !Path::new(file).exists() {
        out.insert("session".to_string(), Value::Null);
        return Ok(Value::Object(out));
    }
    let db = super::open_read_only(file, 100)?;
    let goal_fields = lookup_goal_fields(&db)?;
    let row = if let Some(candidate_ids) = exact_candidates {
        if candidate_ids.is_empty() {
            None
        } else {
            let mut rows = lookup_visible_rows(&db, &candidate_ids, &goal_fields)?;
            rows.sort_by(compare_rows_desc);
            rows.into_iter().next()
        }
    } else {
        let target = thread_id.strip_prefix("zcode-").unwrap_or(thread_id);
        let mut row = None;
        if let Some(id) = session_id {
            row = lookup_visible_row(&db, id, &goal_fields)?;
        }
        if row.is_none() {
            row = lookup_visible_row(&db, target, &goal_fields)?;
        }
        if row.is_none() && !alias_ids.is_empty() {
            let mut rows = lookup_visible_rows(&db, &alias_ids, &goal_fields)?;
            rows.sort_by(compare_rows_desc);
            row = rows.into_iter().next();
        }
        row
    };
    let Some(mut row) = row else {
        out.insert("session".to_string(), Value::Null);
        return Ok(Value::Object(out));
    };
    if let Some(id) = row.get("id").and_then(Value::as_str).map(str::to_string) {
        if let Some(model_change) = lookup_model_change(&db, &id)? {
            if let Some(object) = row.as_object_mut() {
                object.insert("model_change".to_string(), Value::String(model_change));
            }
        }
        if let Some(tokens) = lookup_native_tokens(&db, &id)? {
            if let Some(object) = row.as_object_mut() {
                object.insert("native_tokens".to_string(), tokens);
            }
        }
    }
    let (session, _) = session_from_row(&row, now)?;
    out.insert("session".to_string(), session);
    Ok(Value::Object(out))
}

fn ready_response(state: &MetadataState, known: Option<&str>) -> Value {
    if known == Some(state.revision.as_str()) {
        let mut out = Map::new();
        out.insert(
            "revision".to_string(),
            Value::String(state.revision.clone()),
        );
        Value::Object(out)
    } else {
        full_response(state)
    }
}

fn full_response(state: &MetadataState) -> Value {
    let mut sessions = Vec::with_capacity(state.order.len());
    for id in &state.order {
        if let Some(session) = state.sessions_by_id.get(id) {
            sessions.push(session.clone());
        }
    }
    let mut out = Map::new();
    out.insert(
        "revision".to_string(),
        Value::String(state.revision.clone()),
    );
    out.insert("sessions".to_string(), Value::Array(sessions));
    Value::Object(out)
}

fn patch_response(
    revision: &str,
    base: &str,
    upserts: Vec<Value>,
    removed: Vec<String>,
    order: &[String],
) -> Value {
    let mut out = Map::new();
    out.insert("revision".to_string(), Value::String(revision.to_string()));
    out.insert("base".to_string(), Value::String(base.to_string()));
    out.insert("upsert".to_string(), Value::Array(upserts));
    out.insert(
        "removed".to_string(),
        Value::Array(removed.into_iter().map(Value::String).collect()),
    );
    out.insert(
        "order".to_string(),
        Value::Array(order.iter().cloned().map(Value::String).collect()),
    );
    Value::Object(out)
}

fn incremental_update(
    state: &mut MetadataState,
    update: &IndexUpdate,
    now: f64,
    mode: &str,
    known: Option<&str>,
    base_revision: &str,
) -> Result<Value, String> {
    let mut changed_set: HashSet<String> = update.changed_ids.iter().cloned().collect();
    let mut upserts = Vec::new();
    for row in &state.rows {
        let Some(id) = row.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !changed_set.remove(id) {
            continue;
        }
        let (session, expiry) = session_from_row(row, now)?;
        state.sessions_by_id.insert(id.to_string(), session.clone());
        state.expiry_by_id.insert(id.to_string(), expiry);
        upserts.push(session);
    }
    for id in &update.removed_ids {
        state.sessions_by_id.remove(id);
        state.expiry_by_id.remove(id);
    }
    state.order = state
        .rows
        .iter()
        .filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    state.expires_at = min_expiry(&state.expiry_by_id);
    let new_revision = new_uuid();
    state.revision = new_revision.clone();
    state.sessions_valid = true;
    if mode == "delta" && known == Some(base_revision) {
        Ok(patch_response(
            &new_revision,
            base_revision,
            upserts,
            update.removed_ids.clone(),
            &state.order,
        ))
    } else {
        Ok(full_response(state))
    }
}

fn full_update(
    state: &mut MetadataState,
    now: f64,
    mode: &str,
    known: Option<&str>,
    base_revision: &str,
    base_valid: bool,
) -> Result<Value, String> {
    let mut new_sessions: HashMap<String, Value> = HashMap::new();
    let mut new_expiry: HashMap<String, f64> = HashMap::new();
    let mut new_order = Vec::new();
    let mut sessions = Vec::new();
    for row in &state.rows {
        let Some(id) = row.get("id").and_then(Value::as_str) else {
            continue;
        };
        let (session, expiry) = session_from_row(row, now)?;
        new_order.push(id.to_string());
        new_sessions.insert(id.to_string(), session.clone());
        new_expiry.insert(id.to_string(), expiry);
        sessions.push(session);
    }
    let new_expires = min_expiry(&new_expiry);
    let new_revision = new_uuid();
    let patch = mode == "delta" && base_valid && known == Some(base_revision);
    let response = if patch {
        let mut upserts = Vec::new();
        for (index, id) in new_order.iter().enumerate() {
            let session = &sessions[index];
            if state.sessions_by_id.get(id) != Some(session) {
                upserts.push(session.clone());
            }
        }
        let removed: Vec<String> = state
            .order
            .iter()
            .filter(|id| !new_sessions.contains_key(*id))
            .cloned()
            .collect();
        patch_response(&new_revision, base_revision, upserts, removed, &new_order)
    } else {
        let mut out = Map::new();
        out.insert("revision".to_string(), Value::String(new_revision.clone()));
        out.insert("sessions".to_string(), Value::Array(sessions));
        Value::Object(out)
    };
    state.sessions_by_id = new_sessions;
    state.expiry_by_id = new_expiry;
    state.order = new_order;
    state.expires_at = new_expires;
    state.revision = new_revision;
    state.sessions_valid = true;
    Ok(response)
}

fn ensure_index(
    state: &mut MetadataState,
    input: &Value,
    file: &str,
) -> Result<IndexUpdate, String> {
    let current_stamp = match db_stamp(file) {
        Some(stamp) => stamp,
        None => return Ok(IndexUpdate::none()),
    };
    if state.stamp.as_ref() == Some(&current_stamp) {
        return Ok(IndexUpdate::none());
    }
    let db = super::open_read_only(file, 100)?;
    init_cache(state, input, file)?;
    let result = (|| -> Result<IndexUpdate, String> {
        db.execute_batch("BEGIN")
            .map_err(|error| error.to_string())?;
        let outcome = scan_index(state, &db, current_stamp);
        let _ = db.execute_batch("ROLLBACK");
        outcome
    })();
    result
}
