//! ZCode converted and targeted read modes.

use rusqlite::{params_from_iter, types::{Value as SqlValue}, Connection};
use serde_json::{Value};
use std::collections::{HashSet};
use super::*;

pub(super) fn fetch_todos(db: &Connection, session_id: &str) -> ConvResult<Vec<(SqlValue, SqlValue, SqlValue)>> {
    let mut todo_rows: Vec<(SqlValue, SqlValue, SqlValue)> = Vec::new();
    if table_exists(db, "todo")? {
        let mut stmt = db.prepare(
            "SELECT content,status,priority,position,time_updated FROM todo WHERE session_id=? ORDER BY position",
        )?;
        let mut rows = stmt.query(rusqlite::params![session_id])?;
        while let Some(row) = rows.next()? {
            // A cell that cannot decode as SqlValue (invalid UTF-8 text)
            // declines conversion; the raw path lossy-decodes as before.
            todo_rows.push((
                row.get(0).map_err(|_| ConvErr::NeedsJs)?,
                row.get(1).map_err(|_| ConvErr::NeedsJs)?,
                row.get(4).map_err(|_| ConvErr::NeedsJs)?,
            ));
        }
    }
    Ok(todo_rows)
}

// Stream one message range through the converter, grouped by message. The
// join stays session-scoped on both sides so a part from another session
// sharing a message id can never enter this transcript.
pub(super) fn process_join(
    db: &Connection,
    conv: &mut Converter,
    session_id: &str,
    lo: Option<&SqlValue>,
    hi: Option<&SqlValue>,
) -> ConvResult<()> {
    let mut sql = String::from(
        "SELECT m.id,m.data,m.time_created,m.time_updated,p.id,p.data,p.time_created,p.time_updated,p.id IS NOT NULL FROM message m LEFT JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id WHERE m.session_id=?",
    );
    if lo.is_some() {
        sql.push_str(" AND m.sequence>=?");
    }
    if hi.is_some() {
        sql.push_str(" AND m.sequence<?");
    }
    sql.push_str(" ORDER BY m.sequence,m.time_created,m.id,p.sequence,p.time_created,p.id");
    let mut values = vec![SqlValue::Text(session_id.to_string())];
    if let Some(lo) = lo {
        values.push(lo.clone());
    }
    if let Some(hi) = hi {
        values.push(hi.clone());
    }
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(values.iter()))?;
    let mut current: Option<MsgRow> = None;
    let mut parts: Vec<PartRow> = Vec::new();
    while let Some(row) = rows.next()? {
        let mid_sql: SqlValue = row.get(0).map_err(|_| ConvErr::NeedsJs)?;
        let starts_new = match &current {
            None => true,
            Some(message) => message.id_sql != mid_sql,
        };
        if starts_new {
            if let Some(message) = current.take() {
                conv.process_message(&message, &parts)?;
                parts.clear();
            }
            current = Some(MsgRow {
                id_sql: mid_sql,
                data: row.get(1).map_err(|_| ConvErr::NeedsJs)?,
                time_created: row.get(2).map_err(|_| ConvErr::NeedsJs)?,
                time_updated: row.get(3).map_err(|_| ConvErr::NeedsJs)?,
            });
        }
        let has_part: bool = row.get(8).map_err(|_| ConvErr::NeedsJs)?;
        if has_part {
            parts.push(PartRow {
                id_sql: row.get(4).map_err(|_| ConvErr::NeedsJs)?,
                data: row.get(5).map_err(|_| ConvErr::NeedsJs)?,
                time_created: row.get(6).map_err(|_| ConvErr::NeedsJs)?,
                time_updated: row.get(7).map_err(|_| ConvErr::NeedsJs)?,
            });
        }
    }
    if let Some(message) = current {
        conv.process_message(&message, &parts)?;
    }
    Ok(())
}

pub(super) fn sql_sequence_f64(value: &SqlValue) -> ConvResult<f64> {
    match value {
        SqlValue::Integer(number) => Ok(*number as f64),
        SqlValue::Real(number) if number.is_finite() => Ok(*number),
        _ => needs_js(),
    }
}

pub(super) fn f64_to_sql_param(value: f64) -> SqlValue {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_992.0 {
        SqlValue::Integer(value as i64)
    } else {
        SqlValue::Real(value)
    }
}

// The sequence of the visible, non-recovery user row that starts (before=true,
// searching backwards) or ends (before=false, searching forwards) the turn
// owning `sequence`; mirrors the capped 512-row scans in the JS reader.
pub(super) fn turn_boundary_sequence(
    db: &Connection,
    session_id: &str,
    sequence: f64,
    before: bool,
) -> ConvResult<Option<SqlValue>> {
    let sql = if before {
        "SELECT sequence,data FROM message WHERE session_id=? AND sequence<=? AND json_extract(data,'$.role')='user' ORDER BY sequence DESC LIMIT 512"
    } else {
        "SELECT sequence,data FROM message WHERE session_id=? AND sequence>? AND json_extract(data,'$.role')='user' ORDER BY sequence ASC LIMIT 512"
    };
    let seq_param = f64_to_sql_param(sequence);
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query(rusqlite::params![session_id, seq_param])?;
    while let Some(row) = rows.next()? {
        let seq: SqlValue = row.get(0).map_err(|_| ConvErr::NeedsJs)?;
        let data: SqlValue = row.get(1).map_err(|_| ConvErr::NeedsJs)?;
        let Some(message) = parse_json_cell(&data) else {
            continue;
        };
        if visible(&message) && !recovery_input(&message) {
            return Ok(Some(seq));
        }
    }
    Ok(None)
}

pub(super) fn run_converted(
    db: &Connection,
    input: &Value,
    session_id: &str,
    session_fields: &(SqlValue, SqlValue, SqlValue),
) -> ConvResult<(Vec<Ev>, Vec<DeferredUserMessage>, Vec<DeferredWorkflowSlot>)> {
    let thread_id = match input.get("threadId").and_then(Value::as_str) {
        Some(thread_id) => thread_id.to_string(),
        None => return needs_js(),
    };
    let session_status = input.get("status").and_then(Value::as_str).unwrap_or("").to_string();
    let mut conv = make_converter(thread_id, session_status, session_id, session_fields, true)?;

    let todo_rows = fetch_todos(db, session_id)?;

    let boundary = match input.get("window") {
        Some(window) if window.is_object() => {
            window_boundary(db, session_id, window).map_err(ConvErr::Sql)?
        }
        _ => None,
    };
    process_join(db, &mut conv, session_id, boundary.as_ref(), None)?;
    conv.finish(db, &todo_rows)?;
    let deferred_workflow = take_deferred_workflows(
        &mut conv.result,
        std::mem::take(&mut conv.deferred_workflow),
    );
    Ok((conv.result, conv.deferred_users, deferred_workflow))
}

pub(super) fn targeted_part_id(key: &str) -> &str {
    for suffix in ["goal:end", "model-run", "start", "output", "end", "plan", "goal", "model", "compact"] {
        let pattern = format!(":{suffix}");
        if let Some(stripped) = key.strip_suffix(pattern.as_str()) {
            return stripped;
        }
    }
    key
}

pub(super) fn collect_requested(conv: &Converter, wanted: &HashSet<String>, out: &mut Vec<Ev>) {
    for event in &conv.result {
        if let Some(JVal::Str(id)) = event.obj.get("eventId") {
            if wanted.contains(id) {
                out.push(Ev { obj: event.obj.clone(), sort_ms: event.sort_ms });
            }
        }
    }
}

// A bare event key (no known event suffix) can only name a message id
// (`user.message`) or a part id (`message.delta`/`reasoning.summary`). When
// neither row exists and the targeted conversion did not emit it, the full
// conversion cannot contain it either, so callers can skip a full replay.
// Suffixed keys can derive from turn anchors/tool parts the targeted query did
// not enumerate, and workflow ids are not converted by the targeted path.
pub(super) fn proven_absent_ids(
    db: &Connection,
    session_id: &str,
    prefix: &str,
    todo_key: &str,
    wanted_ids: &[String],
    matched: &[Ev],
) -> ConvResult<Vec<String>> {
    let mut matched_ids: HashSet<String> = HashSet::new();
    for event in matched {
        if let Some(JVal::Str(id)) = event.obj.get("eventId") {
            matched_ids.insert(id.to_string());
        }
    }
    let mut absent = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for id in wanted_ids {
        if !seen.insert(id.as_str()) || matched_ids.contains(id.as_str()) {
            continue;
        }
        let Some(key) = id.strip_prefix(prefix) else {
            continue;
        };
        if key == todo_key || key.starts_with("dwf:") || targeted_part_id(key) != key {
            continue;
        }
        let has_part = db
            .prepare("SELECT 1 FROM part WHERE session_id=? AND id=? LIMIT 1")?
            .exists(rusqlite::params![session_id, key])?;
        if has_part {
            continue;
        }
        let has_message = db
            .prepare("SELECT 1 FROM message WHERE session_id=? AND id=? LIMIT 1")?
            .exists(rusqlite::params![session_id, key])?;
        if has_message {
            continue;
        }
        absent.push(id.clone());
    }
    Ok(absent)
}

// Targeted by-id reads (`eventIds` present): resolve each requested part to
// its owning turn inside this snapshot, convert only those turn ranges with
// fresh converters (the JS targeted decode did the same per range, without
// workflow extras), and return just the requested events. Anything that
// cannot be proven equivalent declines the whole targeted read; the caller
// then falls back to its cached full read, exactly as the JS targeted path
// did. Workflow (`dwf:`) ids stay unresolved here by design.
pub(super) fn run_targeted(
    db: &Connection,
    input: &Value,
    session_id: &str,
    session_fields: &(SqlValue, SqlValue, SqlValue),
) -> ConvResult<(Vec<Ev>, Vec<String>)> {
    let thread_id = match input.get("threadId").and_then(Value::as_str) {
        Some(thread_id) => thread_id.to_string(),
        None => return needs_js(),
    };
    let session_status = input.get("status").and_then(Value::as_str).unwrap_or("").to_string();
    let session_id_jval = sql_id_jval(&session_fields.0)?;
    let session_id_text = js_to_string(&session_id_jval);
    let Some(ids_value) = input.get("eventIds").and_then(Value::as_array) else {
        return needs_js();
    };
    let mut wanted: HashSet<String> = HashSet::new();
    let mut wanted_ids: Vec<String> = Vec::new();
    for value in ids_value {
        match value.as_str() {
            Some(id) => {
                wanted.insert(id.to_string());
                wanted_ids.push(id.to_string());
            }
            None => return needs_js(),
        }
    }
    let prefix = format!("zcode-history:{session_id_text}:");
    let todo_key = format!("{session_id_text}:todo");
    let mut wants_todo = false;
    let mut part_ids: Vec<String> = Vec::new();
    let mut part_seen: HashSet<String> = HashSet::new();
    for id in &wanted_ids {
        let Some(key) = id.strip_prefix(prefix.as_str()) else {
            continue;
        };
        if key == todo_key {
            wants_todo = true;
            continue;
        }
        if key.starts_with("dwf:") {
            continue;
        }
        let part_id = targeted_part_id(key);
        if !part_id.is_empty() && part_seen.insert(part_id.to_string()) {
            part_ids.push(part_id.to_string());
        }
    }

    let todo_rows = fetch_todos(db, session_id)?;

    let mut message_ids: Vec<String> = Vec::new();
    let mut message_seen: HashSet<String> = HashSet::new();
    for chunk in part_ids.chunks(400) {
        let placeholders = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!("SELECT message_id FROM part WHERE session_id=? AND id IN ({placeholders})");
        let mut values = vec![SqlValue::Text(session_id.to_string())];
        for part_id in chunk {
            values.push(SqlValue::Text(part_id.clone()));
        }
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values.iter()))?;
        while let Some(row) = rows.next()? {
            let mid: SqlValue = row.get(0).map_err(|_| ConvErr::NeedsJs)?;
            if matches!(mid, SqlValue::Null) {
                continue;
            }
            let text = sql_to_js_string(&mid)?;
            if message_seen.insert(text.clone()) {
                message_ids.push(text);
            }
        }
    }

    // (startSql, startF64, endSql, endF64); endF64 = INFINITY when unbounded.
    let mut ranges: Vec<(SqlValue, f64, Option<SqlValue>, f64)> = Vec::new();
    for mid in &message_ids {
        let seq_sql: Option<SqlValue> = {
            let mut stmt = db.prepare("SELECT sequence FROM message WHERE session_id=? AND id=?")?;
            let mut rows = stmt.query(rusqlite::params![session_id, mid.as_str()])?;
            match rows.next()? {
                Some(row) => Some(row.get(0).map_err(|_| ConvErr::NeedsJs)?),
                None => None,
            }
        };
        let Some(seq_sql) = seq_sql else {
            continue;
        };
        let seq = sql_sequence_f64(&seq_sql)?;
        let Some(start_sql) = turn_boundary_sequence(db, session_id, seq, true)? else {
            continue;
        };
        let start_f64 = sql_sequence_f64(&start_sql)?;
        let end_sql = turn_boundary_sequence(db, session_id, seq, false)?;
        let end_f64 = match &end_sql {
            Some(end) => sql_sequence_f64(end)?,
            None => f64::INFINITY,
        };
        ranges.push((start_sql, start_f64, end_sql, end_f64));
    }
    ranges.sort_by(|left, right| left.1.partial_cmp(&right.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut merged: Vec<(SqlValue, f64, Option<SqlValue>, f64)> = Vec::new();
    for range in ranges {
        let overlaps = matches!(merged.last(), Some(last) if range.1 <= last.3);
        if overlaps {
            let last = merged.last_mut().expect("checked");
            if range.3 > last.3 {
                last.2 = range.2.clone();
                last.3 = range.3;
            }
        } else {
            merged.push(range);
        }
    }

    let mut matched: Vec<Ev> = Vec::new();
    let absent = if merged.is_empty() {
        if wants_todo {
            let mut conv = make_converter(thread_id.clone(), session_status.clone(), session_id, session_fields, false)?;
            conv.finish(db, &todo_rows)?;
            if !conv.deferred_users.is_empty() || !conv.deferred_workflow.is_empty() {
                return needs_js();
            }
            collect_requested(&conv, &wanted, &mut matched);
        }
        proven_absent_ids(db, session_id, &prefix, &todo_key, &wanted_ids, &matched)?
    } else {
        for (start_sql, _, end_sql, _) in &merged {
            let mut conv = make_converter(thread_id.clone(), session_status.clone(), session_id, session_fields, false)?;
            process_join(db, &mut conv, session_id, Some(start_sql), end_sql.as_ref())?;
            conv.finish(db, &todo_rows)?;
            if !conv.deferred_users.is_empty() || !conv.deferred_workflow.is_empty() {
                return needs_js();
            }
            collect_requested(&conv, &wanted, &mut matched);
        }
        proven_absent_ids(db, session_id, &prefix, &todo_key, &wanted_ids, &matched)?
    };
    Ok((matched, absent))
}
