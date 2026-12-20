//! ZCode native-events snapshot decoding.

use rusqlite::{params, types::{Value as SqlValue}, Connection};
use serde_json::{Map, Value};
use super::*;

fn put_optional_string(object: &mut Map<String, Value>, key: &str, value: &Option<String>) {
    if let Some(text) = value {
        object.insert(key.to_string(), Value::String(text.clone()));
    }
}

fn deferred_user_json(user: &DeferredUserMessage) -> Value {
    let mut object = Map::new();
    object.insert(
        "eventId".to_string(),
        Value::String(user.event_id.clone()),
    );
    put_optional_string(&mut object, "turnEventId", &user.turn_event_id);
    let parts = user
        .parts
        .iter()
        .map(|part| {
            let mut item = Map::new();
            put_optional_string(&mut item, "mime", &part.mime);
            put_optional_string(&mut item, "url", &part.url);
            put_optional_string(&mut item, "sourcePath", &part.source_path);
            put_optional_string(&mut item, "originalUrl", &part.original_url);
            put_optional_string(&mut item, "filename", &part.filename);
            put_optional_string(&mut item, "name", &part.name);
            Value::Object(item)
        })
        .collect();
    object.insert("parts".to_string(), Value::Array(parts));
    Value::Object(object)
}

fn deferred_workflow_json(slot: &DeferredWorkflowSlot) -> Value {
    let event = &slot.event;
    let mut object = Map::new();
    object.insert("slot".to_string(), Value::from(slot.slot));
    object.insert("eventId".to_string(), Value::String(event.event_id.clone()));
    object.insert("runId".to_string(), Value::String(event.run_id.clone()));
    put_optional_string(&mut object, "runLabel", &event.run_label);
    object.insert("type".to_string(), Value::String(event.fallback_type.clone()));
    object.insert("payloadText".to_string(), Value::String(event.payload_text.clone()));
    object.insert("seq".to_string(), event.seq.clone());
    object.insert("timestamp".to_string(), event.timestamp.clone());
    object.insert("turnId".to_string(), event.turn_id.clone());
    Value::Object(object)
}

pub(super) fn decode_snapshot(
    db: &Connection,
    input: &Value,
    session_id: &str,
    fingerprint: &str,
    emit: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<Value, String> {
    let session = {
        let mut stmt = db
            .prepare(
                "SELECT id,time_created,time_updated FROM session
                 WHERE id=? AND time_deleted IS NULL",
            )
            .map_err(|e| e.to_string())?;
        let columns = column_names(&stmt);
        let mut rows = stmt.query([session_id]).map_err(|e| e.to_string())?;
        match rows.next().map_err(|e| e.to_string())? {
            Some(row) => {
                // Typed fields only feed the converted attempt; a cell that
                // cannot decode as SqlValue (e.g. invalid UTF-8 text) simply
                // declines conversion and the raw path below runs as before.
                let (fields, fields_ok) = match (row.get(0), row.get(1), row.get(2)) {
                    (Ok(id), Ok(created), Ok(updated)) => ((id, created, updated), true),
                    _ => ((SqlValue::Null, SqlValue::Null, SqlValue::Null), false),
                };
                Some((row_value(&columns, row)?, fields, fields_ok))
            }
            None => None,
        }
    };
    let Some((session, session_fields, session_fields_ok)) = session else {
        let mut out = Map::new();
        out.insert(
            "fingerprint".to_string(),
            Value::String(fingerprint.to_string()),
        );
        out.insert("session".to_string(), Value::Null);
        return Ok(Value::Object(out));
    };
    if let Some(known) = input.get("knownFingerprint").and_then(Value::as_str) {
        if !fingerprint.is_empty() && fingerprint == known {
            let mut out = Map::new();
            out.insert(
                "fingerprint".to_string(),
                Value::String(fingerprint.to_string()),
            );
            out.insert("unchanged".to_string(), Value::Bool(true));
            return Ok(Value::Object(out));
        }
    }

    // Targeted by-id reads never fall through to the raw full streaming
    // below: a declined targeted read answers with no events at all, and
    // the caller resolves the rest through its cached full read. That keeps
    // a small expansion request from ever widening into a full transcript.
    if input.get("eventIds").is_some() {
        let targeted_events = if session_fields_ok {
            match run_targeted(db, input, session_id, &session_fields) {
                Ok(events) => Some(events),
                Err(_) => None,
            }
        } else {
            None
        };
        let mut out = Map::new();
        out.insert(
            "fingerprint".to_string(),
            Value::String(fingerprint.to_string()),
        );
        out.insert("session".to_string(), session);
        out.insert("targeted".to_string(), Value::Bool(true));
        match targeted_events {
            Some((events, absent)) => {
                let mut chunks = Chunks::new(emit);
                for event in &events {
                    chunks.push_entry(format!("[\"e\",{}]", js_stringify(&event.obj)))?;
                }
                chunks.flush()?;
                if !absent.is_empty() {
                    out.insert(
                        "absent".to_string(),
                        Value::Array(absent.into_iter().map(Value::String).collect()),
                    );
                }
                out.insert("converted".to_string(), Value::Bool(true));
            }
            None => {
                out.insert("declined".to_string(), Value::Bool(true));
            }
        }
        return Ok(Value::Object(out));
    }

    // Converted reads buffer the whole snapshot before the first frame;
    // a declined snapshot (NeedsJs) falls through to the raw streaming
    // below inside this same read transaction, so both forms describe the
    // identical snapshot and the caller never re-reads.
    if session_fields_ok {
        match run_converted(db, input, session_id, &session_fields) {
            Ok((mut events, deferred_users, deferred_workflow)) => {
                let has_deferred = !deferred_users.is_empty() || !deferred_workflow.is_empty();
                // Recent-search projection: keep only text-bearing events
                // (last 200) so tool bodies never enter the pipe. When a
                // small deferred sidecar still has to be spliced in, leave
                // the unfiltered order to the caller and let it filter once
                // after those items resolve, preserving the JS order.
                let recent_search = matches!(input.get("recentSearch"), Some(Value::Bool(true)));
                if recent_search && !has_deferred {
                    events.retain(|event| {
                        matches!(
                            event.obj.get("type").and_then(JVal::as_str),
                            Some("user.message" | "message.delta")
                        )
                    });
                    if events.len() > 200 {
                        events.drain(..events.len() - 200);
                    }
                }
                let mut chunks = Chunks::new(emit);
                for event in &events {
                    chunks.push_entry(format!("[\"e\",{}]", js_stringify(&event.obj)))?;
                }
                // Keep auxiliary data out of the size-limited terminal reply.
                for user in &deferred_users {
                    chunks.push("deferred", &deferred_user_json(user))?;
                }
                for slot in &deferred_workflow {
                    chunks.push("deferredWorkflow", &deferred_workflow_json(slot))?;
                }
                chunks.flush()?;
                let mut out = Map::new();
                out.insert(
                    "fingerprint".to_string(),
                    Value::String(fingerprint.to_string()),
                );
                out.insert("session".to_string(), session);
                out.insert("converted".to_string(), Value::Bool(true));
                return Ok(Value::Object(out));
            }
            Err(ConvErr::NeedsJs) => {}
            Err(ConvErr::Sql(message)) => return Err(message),
        }
    }

    let mut chunks = Chunks::new(emit);
    if table_exists(db, "todo").map_err(|e| e.to_string())? {
        stream_rows(
            db,
            "SELECT content,status,priority,position,time_updated FROM todo
             WHERE session_id=? ORDER BY position",
            &[SqlValue::Text(session_id.to_string())],
            "t",
            &mut chunks,
        )?;
    }

    let runs = if table_exists(db, "dwf_run").map_err(|e| e.to_string())? {
        let mut stmt = db
            .prepare(
                "SELECT id,name,status FROM dwf_run
                 WHERE parent_session_id=? ORDER BY time_created,id",
            )
            .map_err(|e| e.to_string())?;
        let columns = column_names(&stmt);
        let mut rows = stmt.query([session_id]).map_err(|e| e.to_string())?;
        let mut runs: Vec<(SqlValue, Value)> = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let id: SqlValue = row.get(0).map_err(|e| e.to_string())?;
            let value = row_value(&columns, row)?;
            runs.push((id, value));
        }
        runs
    } else {
        Vec::new()
    };
    if table_exists(db, "dwf_event").map_err(|e| e.to_string())? {
        for (index, (run_id, run_row)) in runs.iter().enumerate() {
            chunks.push("wr", run_row)?;
            let mut stmt = db
                .prepare(
                    "SELECT id,sequence,type,payload_json,time_created FROM dwf_event
                     WHERE run_id=? ORDER BY time_created,id",
                )
                .map_err(|e| e.to_string())?;
            let columns = column_names(&stmt);
            let mut rows = stmt.query(params![run_id]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let event = row_value(&columns, row)?;
                chunks.push("we", &Value::Array(vec![Value::from(index as u64), event]))?;
            }
        }
    }

    let boundary = match input.get("window") {
        Some(window) if window.is_object() => window_boundary(db, session_id, window)?,
        _ => None,
    };
    let mut message_values = vec![SqlValue::Text(session_id.to_string())];
    if let Some(value) = boundary.as_ref() {
        message_values.push(value.clone());
    }
    if boundary.is_some() {
        stream_rows(
            db,
            "SELECT * FROM message WHERE session_id=? AND sequence>=?
             ORDER BY sequence,time_created,id",
            &message_values,
            "m",
            &mut chunks,
        )?;
        let part_values = vec![
            SqlValue::Text(session_id.to_string()),
            SqlValue::Text(session_id.to_string()),
            boundary.clone().unwrap_or(SqlValue::Null),
        ];
        stream_rows(
            db,
            "SELECT * FROM part WHERE session_id=? AND message_id IN
               (SELECT id FROM message WHERE session_id=? AND sequence>=?)
             ORDER BY message_id,sequence,time_created,id",
            &part_values,
            "p",
            &mut chunks,
        )?;
    } else {
        stream_rows(
            db,
            "SELECT * FROM message WHERE session_id=?
             ORDER BY sequence,time_created,id",
            &message_values,
            "m",
            &mut chunks,
        )?;
        stream_rows(
            db,
            "SELECT * FROM part WHERE session_id=?
             ORDER BY message_id,sequence,time_created,id",
            &message_values,
            "p",
            &mut chunks,
        )?;
    }
    chunks.flush()?;

    let mut out = Map::new();
    out.insert(
        "fingerprint".to_string(),
        Value::String(fingerprint.to_string()),
    );
    out.insert("session".to_string(), session);
    Ok(Value::Object(out))
}
