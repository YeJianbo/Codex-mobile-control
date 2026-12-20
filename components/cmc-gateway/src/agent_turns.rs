//! Tail page of one `agent_history` thread (op `agent_turns`).
//!
//! Input `{file,threadId,turns}` or `{file,threadId,full:true}`, with optional
//! `deferOutput` for mobile previews. One reverse scan of
//! `SELECT seq,payload ... ORDER BY seq DESC` stops at the `(turns+1)`-th
//! `user.message` row (inclusive; zero means only the current prompt), the
//! same window the `json_extract` boundary
//! query in `storedThreadHistory.ts` selects, but without a second SQL scan.
//! Output `{afterSeq,rows:[{seq,payload}]}` with rows restored to ascending
//! `seq`; `afterSeq` is the boundary's predecessor so the caller can treat the
//! page as everything after it. An oversized turn page returns only the
//! boundary: JS can stream its rows without another JSON boundary scan.
//!
//! Streaming harnesses persist one row per token fragment; a Pi research
//! session held 25k rows for ten turns. Plain fragments are folded here so the
//! IPC payload carries one row per message instead of one per token. Only an
//! exactly plain delta row is folded (the seven fields below, nothing else), so
//! every snapshot, complete-text row and unusual payload reaches JS unchanged
//! and `coalesceMessageDeltas` in `server/src/services/historyEventFold.ts`
//! finishes the transcript with the same result it would get from raw rows.

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

// Limit the retained IPC page, not the number of prompts we can locate.
const MAX_RETAINED_BYTES: usize = 8 * 1024 * 1024;

const STREAM_DELTAS: [&str; 2] = ["message.delta", "reasoning.summary"];

/// Plain stream fragments and tool output have the same seven fields.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PlainDelta<S, Text = String> {
    #[serde(rename = "type")]
    kind: S,
    #[serde(rename = "threadId")]
    thread_id: S,
    #[serde(rename = "turnId")]
    turn_id: S,
    #[serde(rename = "itemId")]
    item_id: S,
    text: Text,
    #[serde(rename = "eventId")]
    event_id: S,
    #[serde(rename = "createdAt")]
    created_at: S,
    #[serde(
        skip_deserializing,
        rename = "updatedAt",
        skip_serializing_if = "Option::is_none"
    )]
    updated_at: Option<String>,
}

#[derive(Serialize)]
struct Row {
    seq: i64,
    payload: String,
    folded: bool,
}

#[derive(Serialize)]
struct Output {
    #[serde(rename = "afterSeq")]
    after_seq: i64,
    rows: Vec<Row>,
}

// Store fragments in reverse order, then concatenate once per run.
#[derive(Default)]
struct Run {
    head: Option<PlainDelta<String>>,
    chunks: Vec<String>,
}

impl Run {
    fn flush(&mut self, out: &mut [Row]) -> Result<(), String> {
        if let Some(mut head) = self.head.take() {
            if !self.chunks.is_empty() {
                for part in self.chunks.drain(..).rev() {
                    head.text.push_str(&part);
                }
                let row = out.last_mut().unwrap();
                row.folded = true;
                row.payload = serde_json::to_string(&head).map_err(|e| err(e.to_string()))?;
            }
        }
        Ok(())
    }
}

fn err(message: impl Into<String>) -> String {
    format!("agent_turns: {}", message.into())
}

fn sql_error(error: rusqlite::Error) -> String {
    err(error.to_string())
}

fn text_field<'a>(input: &'a Value, field: &str) -> Result<&'a str, String> {
    input
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| err(format!("input.{field} must be a non-empty string")))
}

pub fn run(input: &Value) -> Result<Value, String> {
    read(input).and_then(|page| serde_json::to_value(page).map_err(|error| err(error.to_string())))
}

fn read(input: &Value) -> Result<Output, String> {
    let file = text_field(input, "file")?;
    let thread_id = text_field(input, "threadId")?;
    let defer_output = input.get("deferOutput").and_then(Value::as_bool) == Some(true);
    let turns = if input.get("full").and_then(Value::as_bool) == Some(true) {
        None
    } else {
        Some(
            input
                .get("turns")
                .and_then(Value::as_u64)
                .and_then(|turns| usize::try_from(turns).ok())
                .ok_or_else(|| err("input.turns must be a non-negative integer"))?,
        )
    };
    let db =
        Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sql_error)?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(sql_error)?;
    db.execute_batch("PRAGMA cache_size=-16384")
        .map_err(sql_error)?;
    let mut statement = db
        .prepare("SELECT seq,payload FROM agent_history WHERE thread_id=? ORDER BY seq DESC")
        .map_err(sql_error)?;
    let mut rows = statement.query([thread_id]).map_err(sql_error)?;
    let mut tail = Vec::new();
    let mut run = Run::default();
    let mut retained = 0usize;
    let mut prompts = 0usize;
    let mut boundary: Option<i64> = None;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let seq: i64 = row.get(0).map_err(sql_error)?;
        // Borrow the SQL row and stream identifiers until SQLite advances.
        // Only one set of identifiers per run needs to survive the next step.
        let raw = row
            .get_ref(1)
            .map_err(sql_error)?
            .as_str()
            .map_err(|e| err(e.to_string()))?;
        let prompt = turns.is_some() && is_user_message(raw)?;
        if prompt {
            prompts += 1;
            if turns.is_some_and(|limit| prompts > limit) {
                boundary = Some(seq);
            }
        }
        if retained > MAX_RETAINED_BYTES {
            if boundary.is_some() {
                break;
            }
            continue;
        }
        // Do this before the retained-byte check: repeated command output
        // alone can exceed the IPC limit. Keep one row per event for paging.
        let preview = if defer_output && raw.contains("tool.output") {
            output_preview(raw)
        } else {
            None
        };
        let payload = preview.as_deref().unwrap_or(raw);
        let mut plain = plain_delta(payload);
        let merge = run
            .head
            .as_mut()
            .zip(plain.as_mut())
            .filter(|(a, b)| same_stream(a, b));
        retained += match &merge {
            Some((_, older)) => older.text.len() + std::mem::size_of::<String>(),
            None => payload.len() + std::mem::size_of::<Row>(),
        };
        if retained > MAX_RETAINED_BYTES {
            if turns.is_none() {
                return Err(err("page exceeds 8MB"));
            }
            tail.clear();
            run = Run::default();
            if boundary.is_some() {
                break;
            }
            continue;
        }
        if let Some((newer, older)) = merge {
            if newer.updated_at.is_none() && newer.created_at.as_str() > older.created_at {
                newer.updated_at = Some(newer.created_at.clone());
            } else if newer
                .updated_at
                .as_deref()
                .is_some_and(|end| end <= older.created_at)
            {
                newer.updated_at = None;
            }
            older.created_at.clone_into(&mut newer.created_at);
            older.event_id.clone_into(&mut newer.event_id);
            run.chunks.push(std::mem::replace(
                &mut newer.text,
                std::mem::take(&mut older.text),
            ));
            continue;
        }
        run.flush(&mut tail)?;
        run.head = plain.map(|p| PlainDelta {
            kind: p.kind.to_owned(),
            thread_id: p.thread_id.to_owned(),
            turn_id: p.turn_id.to_owned(),
            item_id: p.item_id.to_owned(),
            text: p.text,
            event_id: p.event_id.to_owned(),
            created_at: p.created_at.to_owned(),
            updated_at: None,
        });
        tail.push(Row {
            seq,
            payload: preview.unwrap_or_else(|| raw.to_owned()),
            folded: false,
        });
        if boundary.is_some() {
            break;
        }
    }
    run.flush(&mut tail)?;
    tail.reverse();
    Ok(Output {
        after_seq: boundary.map_or(0, |seq| seq - 1),
        rows: tail,
    })
}

/// `type` lives in the payload JSON; only prompts need the full parse.
fn is_user_message(payload: &str) -> Result<bool, String> {
    if !payload.contains("user.message") {
        return Ok(false);
    }
    let value: Value = serde_json::from_str(payload)
        .map_err(|error| err(format!("unparsable history payload: {error}")))?;
    Ok(value.get("type").and_then(Value::as_str) == Some("user.message"))
}

fn output_preview(payload: &str) -> Option<String> {
    // Skip decoding and allocating stdout. A Unicode escape can hide part
    // of the private marker, so leave those uncommon rows to the JS filter.
    if payload.contains("\\u") {
        return None;
    }
    let row: PlainDelta<&str, serde::de::IgnoredAny> = serde_json::from_str(payload).ok()?;
    if row.kind != "tool.output" || row.event_id.is_empty() {
        return None;
    }
    // A match could be outside text. Keep ambiguous rows unchanged.
    if payload.contains("codex_internal_context") {
        return None;
    }
    serde_json::to_string(&PlainDelta {
        kind: row.kind,
        thread_id: row.thread_id,
        turn_id: row.turn_id,
        item_id: row.item_id,
        text: "",
        event_id: row.event_id,
        created_at: row.created_at,
        updated_at: None,
    })
    .ok()
}

// Exact-id reads walk forward. Plain rows can borrow their keys directly
// from SQLite instead of building a JSON map for every streamed token.
// Snapshots, extra metadata and nonstandard rows use the general merge.
pub(super) fn append_plain_delta(head: &mut Value, payload: &str) -> Option<bool> {
    let fields = head.as_object_mut()?;
    if fields.contains_key("phase") {
        return None;
    }
    let delta = plain_delta(payload)?;
    for (name, value) in [
        ("type", delta.kind),
        ("threadId", delta.thread_id),
        ("turnId", delta.turn_id),
        ("itemId", delta.item_id),
    ] {
        if fields.get(name)?.as_str()? != value {
            return Some(false);
        }
    }
    if fields.get("eventId")?.as_str()?.is_empty() {
        return None;
    }
    let created = fields.get("createdAt")?.as_str()?;
    if created.is_empty() {
        return None;
    }
    let latest = fields
        .get("updatedAt")
        .and_then(Value::as_str)
        .unwrap_or(created)
        .max(created);
    let update_time = delta.created_at > latest;
    let Value::String(text) = fields.get_mut("text")? else {
        return None;
    };
    text.push_str(&delta.text);
    if update_time {
        let end = fields.entry("updatedAt").or_insert(Value::Null);
        if let Value::String(at) = end {
            delta.created_at.clone_into(at);
        } else {
            *end = Value::String(delta.created_at.to_owned());
        }
    }
    Some(true)
}

fn plain_delta(payload: &str) -> Option<PlainDelta<&str>> {
    if !STREAM_DELTAS.iter().any(|kind| payload.contains(*kind)) {
        return None;
    }
    let plain: PlainDelta<&str> = serde_json::from_str(payload).ok()?;
    if !STREAM_DELTAS.contains(&plain.kind) {
        return None;
    }
    if plain.thread_id.is_empty()
        || plain.turn_id.is_empty()
        || plain.item_id.is_empty()
        || plain.event_id.is_empty()
    {
        return None;
    }
    if is_iso_ms(plain.created_at) {
        Some(plain)
    } else {
        None
    }
}

/// Millisecond UTC timestamps compare lexicographically, so folding needs the
/// exact shape the recorder writes and nothing else.
fn is_iso_ms(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 24
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'.'
        && bytes[23] == b'Z'
        && bytes.iter().enumerate().all(|(index, byte)| {
            matches!(index, 4 | 7 | 10 | 13 | 16 | 19 | 23) || byte.is_ascii_digit()
        })
}

fn same_stream(folded: &PlainDelta<String>, next: &PlainDelta<&str>) -> bool {
    folded.kind == next.kind
        && folded.thread_id == next.thread_id
        && folded.turn_id == next.turn_id
        && folded.item_id == next.item_id
}
