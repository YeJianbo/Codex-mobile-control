//! Streaming startup snapshot and archived-thread reader for state.sqlite.
//!
//! Rows are emitted as `[tag, data]` batches over the private reader pipe.
//! All queries share one read-only transaction so the snapshot is consistent.

use rusqlite::{types::ValueRef, Connection, OpenFlags, Transaction};
use serde_json::{json, Map, Number, Value};
use std::time::Duration;

const BUSY_TIMEOUT_MS: u64 = 1500;

const THREADS_SQL: &str = "SELECT t.*, ts.source, ta.payload AS subagent_payload \
    FROM threads t \
    LEFT JOIN thread_sources ts ON ts.thread_id=t.id \
    LEFT JOIN thread_subagents ta ON ta.thread_id=t.id \
    ORDER BY t.updated_at";

struct Snapshot<'a> {
    emit: &'a mut dyn FnMut(Value) -> Result<(), String>,
    sent: u64,
}

impl Snapshot<'_> {
    fn push(&mut self, tag: &str, data: Value) -> Result<(), String> {
        (self.emit)(Value::Array(vec![Value::String(tag.to_owned()), data]))?;
        self.sent += 1;
        Ok(())
    }
}

fn open_state(file: &str) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "state database open failed".to_string())?;
    db.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))
        .map_err(|_| "state database timeout failed".to_string())?;
    Ok(db)
}

fn value_at(row: &rusqlite::Row<'_>, index: usize) -> Result<Value, String> {
    match row
        .get_ref(index)
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        ValueRef::Null => Ok(Value::Null),
        ValueRef::Integer(value) => Ok(Value::from(value)),
        ValueRef::Real(value) => Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| "invalid state value".to_string()),
        ValueRef::Text(bytes) => Ok(Value::String(
            std::str::from_utf8(bytes)
                .map_err(|_| "invalid state text".to_string())?
                .to_owned(),
        )),
        ValueRef::Blob(_) => Err("invalid state value".to_string()),
    }
}

fn row_object(row: &rusqlite::Row<'_>, columns: &[String]) -> Result<Value, String> {
    let mut object = Map::with_capacity(columns.len());
    for (index, column) in columns.iter().enumerate() {
        object.insert(column.clone(), value_at(row, index)?);
    }
    Ok(Value::Object(object))
}

fn dump_table(
    tx: &Transaction<'_>,
    sql: &str,
    tag: &str,
    out: &mut Snapshot<'_>,
) -> Result<(), String> {
    let mut stmt = tx
        .prepare(sql)
        .map_err(|_| "state snapshot query failed".to_string())?;
    let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut rows = stmt
        .query([])
        .map_err(|_| "state snapshot query failed".to_string())?;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        out.push(tag, row_object(row, &columns)?)?;
    }
    Ok(())
}

fn event_id(payload: &Value) -> Option<&str> {
    payload
        .get("eventId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

// History keys for events without an id are the exact SQLite payload text;
// never re-serialize, because field order and number formatting can differ.
fn event_key<'a>(payload: &'a Value, payload_text: &'a str) -> &'a str {
    event_id(payload).unwrap_or(payload_text)
}

fn dump_events(
    tx: &Transaction<'_>,
    out: &mut Snapshot<'_>,
    history_gaps: bool,
    history_gap_seqs: bool,
) -> Result<(), String> {
    let mut stmt = tx
        .prepare("SELECT seq,payload FROM events ORDER BY seq")
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut gap_query = if history_gaps || history_gap_seqs {
        Some(
            tx.prepare("SELECT 1 FROM agent_history WHERE event_key=?1 LIMIT 1")
                .map_err(|_| "state snapshot query failed".to_string())?,
        )
    } else {
        None
    };
    let mut rows = stmt
        .query([])
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut index: u64 = 0;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        let seq: i64 = row
            .get(0)
            .map_err(|_| "invalid event payload".to_string())?;
        let text = match value_at(row, 1)? {
            Value::String(text) => text,
            _ => return Err("invalid event payload".to_string()),
        };
        let payload: Value =
            serde_json::from_str(&text).map_err(|_| "invalid event payload".to_string())?;
        if !payload.is_object() {
            return Err("invalid event payload".to_string());
        }
        let missing = if let Some(query) = gap_query.as_mut() {
            let key = event_key(&payload, &text);
            !query
                .exists([key])
                .map_err(|_| "state snapshot query failed".to_string())?
        } else {
            false
        };
        // New consumers (historyGapSeqs) get [index, seq] gaps for every
        // missing row and restore re-reads the exact original payload by
        // seq. Legacy consumers (historyGaps only) keep the old shape:
        // missing rows without an id are sent as historyRaw instead of
        // the parsed event, the rest as [index] gaps.
        if history_gap_seqs {
            out.push("events", payload)?;
            if missing {
                out.push("historyGap", json!([index, seq]))?;
            }
        } else if missing && event_id(&payload).is_none() {
            out.push("historyRaw", json!([index, text]))?;
        } else {
            out.push("events", payload)?;
            if missing {
                out.push("historyGap", Value::from(index))?;
            }
        }
        index += 1;
    }
    Ok(())
}

fn dump_recent_events(
    tx: &Transaction<'_>,
    limit: i64,
    out: &mut Snapshot<'_>,
) -> Result<(), String> {
    let mut stmt = tx
        .prepare(
            "SELECT payload FROM (SELECT seq,payload FROM events ORDER BY seq DESC LIMIT ?1) ORDER BY seq",
        )
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut rows = stmt
        .query([limit])
        .map_err(|_| "state snapshot query failed".to_string())?;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        let Value::String(text) = value_at(row, 0)? else {
            continue;
        };
        let Ok(payload) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        out.push("events", payload)?;
    }
    Ok(())
}

fn dump_certificates(tx: &Transaction<'_>, out: &mut Snapshot<'_>) -> Result<(), String> {
    let mut stmt = tx
        .prepare("SELECT device_id,certificate FROM device_certificates")
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut rows = stmt
        .query([])
        .map_err(|_| "state snapshot query failed".to_string())?;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        out.push(
            "certificates",
            Value::Array(vec![value_at(row, 0)?, value_at(row, 1)?]),
        )?;
    }
    Ok(())
}

fn dump_side_chats(tx: &Transaction<'_>, out: &mut Snapshot<'_>) -> Result<(), String> {
    let mut stmt = tx
        .prepare("SELECT child_id,parent_id,active FROM side_chats")
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut rows = stmt
        .query([])
        .map_err(|_| "state snapshot query failed".to_string())?;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        out.push(
            "side",
            Value::Array(vec![
                value_at(row, 0)?,
                value_at(row, 1)?,
                value_at(row, 2)?,
            ]),
        )?;
    }
    Ok(())
}

fn dump_ids(
    tx: &Transaction<'_>,
    out: &mut Snapshot<'_>,
    query: &str,
    tag: &str,
) -> Result<(), String> {
    let mut stmt = tx
        .prepare(query)
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut rows = stmt
        .query([])
        .map_err(|_| "state snapshot query failed".to_string())?;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        out.push(tag, value_at(row, 0)?)?;
    }
    Ok(())
}

fn dump_archived(tx: &Transaction<'_>, out: &mut Snapshot<'_>) -> Result<(), String> {
    let mut stmt = tx
        .prepare("SELECT payload FROM archived_threads WHERE json_type(payload) <> 'object' OR json_type(payload, '$.subagent.parentThreadId') = 'text'")
        .map_err(|_| "state snapshot query failed".to_string())?;
    let mut rows = stmt
        .query([])
        .map_err(|_| "state snapshot query failed".to_string())?;
    while let Some(row) = rows
        .next()
        .map_err(|_| "state snapshot read failed".to_string())?
    {
        let text = match value_at(row, 0)? {
            Value::String(text) => text,
            _ => return Err("invalid archived payload".to_string()),
        };
        let payload: Value =
            serde_json::from_str(&text).map_err(|_| "invalid archived payload".to_string())?;
        let Some(object) = payload.as_object() else {
            return Err("invalid archived payload".to_string());
        };
        let Some(parent) = object
            .get("subagent")
            .and_then(Value::as_object)
            .and_then(|subagent| subagent.get("parentThreadId"))
            .and_then(Value::as_str)
            .filter(|parent| !parent.is_empty())
        else {
            continue;
        };
        out.push(
            "archived",
            json!({
                "id": object.get("id").cloned().unwrap_or(Value::Null),
                "title": object.get("title").cloned().unwrap_or(Value::Null),
                "subagent": {"parentThreadId": parent},
            }),
        )?;
    }
    Ok(())
}

fn read_snapshot(
    tx: &Transaction<'_>,
    out: &mut Snapshot<'_>,
    history_gaps: bool,
    history_gap_seqs: bool,
) -> Result<(), String> {
    dump_table(
        tx,
        "SELECT * FROM devices ORDER BY first_seen_at",
        "devices",
        out,
    )?;
    dump_table(
        tx,
        "SELECT * FROM approvals ORDER BY created_at",
        "approvals",
        out,
    )?;
    dump_table(tx, THREADS_SQL, "threads", out)?;
    dump_events(tx, out, history_gaps, history_gap_seqs)?;
    dump_certificates(tx, out)?;
    dump_side_chats(tx, out)?;
    dump_ids(tx, out, "SELECT id FROM hidden_threads", "hidden")?;
    dump_ids(
        tx,
        out,
        "SELECT thread_id FROM thread_pins ORDER BY pinned_at,thread_id",
        "pin",
    )?;
    dump_archived(tx, out)?;
    Ok(())
}

pub fn run(
    input: &serde_json::Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<serde_json::Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "missing state database".to_string())?;
    if input.get("recentEvents").and_then(Value::as_bool) == Some(true) {
        let limit = input
            .get("limit")
            .and_then(Value::as_u64)
            .filter(|limit| *limit <= i64::MAX as u64)
            .ok_or_else(|| "invalid event limit".to_string())? as i64;
        let mut db = open_state(file)?;
        let tx = db
            .transaction()
            .map_err(|_| "state snapshot transaction failed".to_string())?;
        let mut out = Snapshot { emit, sent: 0 };
        dump_recent_events(&tx, limit, &mut out)?;
        tx.commit()
            .map_err(|_| "state snapshot commit failed".to_string())?;
        return Ok(json!({"rows": out.sent,"recentEvents":true}));
    }
    let history_gaps = input.get("historyGaps").and_then(Value::as_bool) == Some(true);
    let history_gap_seqs = input.get("historyGapSeqs").and_then(Value::as_bool) == Some(true);
    let mut db = open_state(file)?;
    let tx = db
        .transaction()
        .map_err(|_| "state snapshot transaction failed".to_string())?;
    let mut out = Snapshot { emit, sent: 0 };
    read_snapshot(&tx, &mut out, history_gaps, history_gap_seqs)?;
    let paired: bool = tx
        .query_row("SELECT EXISTS(SELECT 1 FROM pairings)", [], |row| {
            row.get(0)
        })
        .map_err(|_| "state snapshot query failed")?;
    tx.commit()
        .map_err(|_| "state snapshot commit failed".to_string())?;
    let mut result = if history_gaps {
        json!({"rows": out.sent,"hasPairings":paired,"historyGaps":true})
    } else {
        json!({"rows": out.sent,"hasPairings":paired})
    };
    if history_gap_seqs {
        result["historyGapSeqs"] = json!(true);
    }
    Ok(result)
}

pub fn active_followups(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let db = open_state(input["file"].as_str().ok_or("missing state database")?)?;
    let mut stmt=db.prepare("SELECT payload FROM followups WHERE json_extract(payload,'$.status') IS NULL OR json_extract(payload,'$.status') IN ('queued','sending','failed','editing')
        OR (?1 AND json_extract(payload,'$.status')='sent' AND json_extract(payload,'$._outcomePending')='sent') ORDER BY rowid").map_err(|e|e.to_string())?;
    let mut rows = stmt.query([input["includePendingOutcomes"]==true]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let payload = row
            .get_ref(0)
            .map_err(|e| e.to_string())?
            .as_str()
            .map_err(|e| e.to_string())?;
        emit(super::followup_owner::project(
            serde_json::from_str(payload).map_err(|e| e.to_string())?,
        ))?;
    }
    Ok(json!([]))
}

pub fn archives(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "missing state database".to_string())?;
    let thread_id = match input.get("threadId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => return Err("invalid archive thread id".to_string()),
    };
    let mut db = open_state(file)?;
    let tx = db
        .transaction()
        .map_err(|_| "archive transaction failed".to_string())?;
    let mut stmt = if thread_id.is_some() {
        tx.prepare("SELECT payload FROM archived_threads WHERE id=?1")
    } else {
        tx.prepare("SELECT payload FROM archived_threads")
    }
    .map_err(|_| "archive query failed".to_string())?;
    let mut rows = match thread_id {
        Some(id) => stmt.query([id]),
        None => stmt.query([]),
    }
    .map_err(|_| "archive query failed".to_string())?;
    let mut payloads = Vec::new();
    while let Some(row) = rows.next().map_err(|_| "archive read failed".to_string())? {
        let text = match value_at(row, 0)? {
            Value::String(text) => text,
            _ => return Err("invalid archived payload".to_string()),
        };
        let payload: Value =
            serde_json::from_str(&text).map_err(|_| "invalid archived payload".to_string())?;
        payloads.push(payload);
    }
    drop(rows);
    drop(stmt);
    tx.commit()
        .map_err(|_| "archive commit failed".to_string())?;
    Ok(Value::Array(payloads))
}

pub fn usage_meta(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "missing state database".to_string())?;
    let id = input
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "invalid agent session id".to_string())?;
    let db = open_state(file)?;
    let mut stmt = db
        .prepare(
            "SELECT json_type(payload), \
             json_extract(payload, '$.session', '$.model', '$.actualModel', '$.transport', '$.tokens', '$.tokensAccounting') \
             FROM agent_sessions WHERE id=?1",
        )
        .map_err(|_| "usage meta query failed".to_string())?;
    let (kind, extracted) = match stmt.query_row([id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) {
        Ok(pair) => pair,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(Value::Null),
        Err(_) => return Err("usage meta read failed".to_string()),
    };
    if kind != "object" {
        return Err("invalid agent session payload".to_string());
    }
    let Value::Array(items) =
        serde_json::from_str::<Value>(&extracted).map_err(|_| "invalid agent session payload".to_string())?
    else {
        return Err("invalid agent session payload".to_string());
    };
    const KEYS: [&str; 6] = [
        "session",
        "model",
        "actualModel",
        "transport",
        "tokens",
        "tokensAccounting",
    ];
    if items.len() != KEYS.len() {
        return Err("invalid agent session payload".to_string());
    }
    let mut projected = Map::new();
    for (key, value) in KEYS.into_iter().zip(items) {
        if !value.is_null() {
            projected.insert(key.to_owned(), value);
        }
    }
    Ok(Value::Object(projected))
}
