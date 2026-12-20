//! ZCode native-events window boundary and row streaming.

use rusqlite::{params, params_from_iter, types::{Value as SqlValue}, Connection};
use serde_json::{Value};
use super::*;

pub(super) fn window_boundary(
    db: &Connection,
    session_id: &str,
    window: &Value,
) -> Result<Option<SqlValue>, String> {
    let mut before: Option<SqlValue> = None;
    if let Some(count_value) = window.get("count") {
        let count = if count_value.is_null() {
            0.0
        } else {
            count_value.as_f64().unwrap_or(f64::NAN)
        };
        let offset = if count.is_nan() || count <= 0.0 {
            0
        } else if count >= i64::MAX as f64 {
            i64::MAX
        } else {
            count.trunc() as i64
        };
        let mut stmt = db
            .prepare(
                "SELECT sequence FROM message WHERE session_id=?
                 ORDER BY sequence DESC LIMIT 1 OFFSET ?",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![session_id, offset])
            .map_err(|e| e.to_string())?;
        match rows.next().map_err(|e| e.to_string())? {
            Some(row) => before = Some(row.get(0).map_err(|e| e.to_string())?),
            None => return Ok(None),
        }
    }
    let sql = if before.is_some() {
        "SELECT sequence,data FROM message WHERE session_id=? AND sequence<=?
           AND json_extract(data,'$.role')='user'
         ORDER BY sequence DESC LIMIT 2048"
    } else {
        "SELECT sequence,data FROM message WHERE session_id=?
           AND json_extract(data,'$.role')='user'
         ORDER BY sequence DESC LIMIT 2048"
    };
    let mut values = vec![SqlValue::Text(session_id.to_string())];
    if let Some(value) = before.as_ref() {
        values.push(value.clone());
    }
    let mut stmt = db.prepare(sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params_from_iter(values.iter()))
        .map_err(|e| e.to_string())?;
    let turns = window.get("turns");
    let mut skipped = 0.0f64;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let sequence: SqlValue = row.get(0).map_err(|e| e.to_string())?;
        let data: SqlValue = row.get(1).map_err(|e| e.to_string())?;
        let Some(message) = parse_json_cell(&data) else {
            continue;
        };
        if !visible(&message) || recovery_input(&message) {
            continue;
        }
        let done = if let Some(value) = turns {
            let limit = if value.is_null() {
                0.0
            } else {
                value
                    .as_f64()
                    .map(|limit| limit.max(0.0))
                    .unwrap_or(f64::NAN)
            };
            let done = skipped >= limit;
            skipped += 1.0;
            done
        } else {
            true
        };
        if done {
            return Ok(Some(sequence));
        }
    }
    Ok(None)
}

pub(super) struct Chunks<'a> {
    pub(super) emit: &'a mut dyn FnMut(&str) -> Result<(), String>,
    pub(super) entries: Vec<String>,
    pub(super) size: usize,
}

impl<'a> Chunks<'a> {
    pub(super) fn new(emit: &'a mut dyn FnMut(&str) -> Result<(), String>) -> Self {
        Self {
            emit,
            entries: Vec::new(),
            size: 0,
        }
    }

    pub(super) fn push(&mut self, kind: &str, payload: &Value) -> Result<(), String> {
        let entry = serde_json::to_string(&(kind, payload)).map_err(|e| e.to_string())?;
        self.push_entry(entry)
    }

    pub(super) fn push_entry(&mut self, entry: String) -> Result<(), String> {
        let extra = entry.len() + usize::from(!self.entries.is_empty());
        if !self.entries.is_empty() && self.size + extra > CHUNK_LIMIT {
            self.flush()?;
        }
        let extra = entry.len() + usize::from(!self.entries.is_empty());
        self.size += extra;
        self.entries.push(entry);
        if self.size >= CHUNK_LIMIT {
            self.flush()?;
        }
        Ok(())
    }

    pub(super) fn flush(&mut self) -> Result<(), String> {
        if self.entries.is_empty() {
            return Ok(());
        }
        let mut chunk = String::with_capacity(self.size + 2);
        chunk.push('[');
        for (index, entry) in self.entries.iter().enumerate() {
            if index > 0 {
                chunk.push(',');
            }
            chunk.push_str(entry);
        }
        chunk.push(']');
        self.entries.clear();
        self.size = 0;
        (self.emit)(&chunk)
    }
}

pub(super) fn stream_rows(
    db: &Connection,
    sql: &str,
    values: &[SqlValue],
    kind: &str,
    chunks: &mut Chunks<'_>,
) -> Result<(), String> {
    let mut stmt = db.prepare(sql).map_err(|e| e.to_string())?;
    let columns = column_names(&stmt);
    let mut rows = stmt
        .query(params_from_iter(values.iter()))
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let value = row_value(&columns, row)?;
        chunks.push(kind, &value)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Converted reads: a faithful port of zcodeEvents (zcodeNativeSessions.ts)
// plus planEntriesText, zcodeToolText and the workflow progress mapping.
// JSON values keep document order (serde_json's Map is BTree-sorted) and
// JS number formatting, so re-serializing tool inputs, tool output text and
// whole events matches JSON.stringify byte for byte on the paths taken.
// Anything the port cannot prove equivalent raises NeedsJs; decode_snapshot
// then streams the raw rows of the same transaction through the JS path.
