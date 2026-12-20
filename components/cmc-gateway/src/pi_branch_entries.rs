//! Pi branch entries: stream a native Pi session JSONL file line by line and
//! emit only the user/assistant message entries a client may branch from.
//!
//! Input is either a direct `{file}` (existing contract) or the locate
//! fields `{sessionId,sessionsRoot,cwdDir}`, which `pi_session_read`
//! resolves in this same call. Lines go through a buffered reader into a
//! reused buffer, so a large file is never held whole.

use serde_json::{Map, Value};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;

const MAX_TEXT_UTF16_UNITS: usize = 2000;
const STREAM_CAPACITY: usize = 64 * 1024;

// Join non-empty part texts with '\n' without copying the whole joined
// text. The last complete character that reaches 2000 UTF-16 code units
// is kept whole, so the result may be 2001 units; the TS caller slices
// to 2000, restoring the former JS `slice(0, 2000)` boundary exactly
// (including a lone surrogate where an astral character straddles it).
fn message_text(message: &Value) -> String {
    let Some(content) = message.get("content").and_then(Value::as_array) else {
        return String::new();
    };
    let mut text = String::new();
    let mut units = 0usize;
    let mut started = false;
    'parts: for part in content {
        let Some(part_text) = part.get("text").and_then(Value::as_str) else {
            continue;
        };
        if part_text.is_empty() {
            continue;
        }
        if started {
            if units >= MAX_TEXT_UTF16_UNITS {
                break;
            }
            text.push('\n');
            units += 1;
        }
        started = true;
        for ch in part_text.chars() {
            if units >= MAX_TEXT_UTF16_UNITS {
                break 'parts;
            }
            text.push(ch);
            units += ch.len_utf16();
            if units >= MAX_TEXT_UTF16_UNITS {
                break 'parts;
            }
        }
    }
    text
}

fn branch_row(entry: &Value) -> Option<Value> {
    if entry.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    let message = entry.get("message")?;
    let role = message.get("role").and_then(Value::as_str)?;
    if role != "user" && role != "assistant" {
        return None;
    }
    let text = message_text(message);
    let mut row = Map::new();
    // Pass the id through untouched; the TS caller applies
    // `String(entry.id)` exactly as the former reader did. A missing id
    // stays missing here so it stringifies to "undefined" there.
    if let Some(id) = entry.get("id") {
        row.insert("id".to_string(), id.clone());
    }
    row.insert("type".to_string(), Value::String("message".to_string()));
    row.insert("role".to_string(), Value::String(role.to_string()));
    if !text.is_empty() {
        row.insert("text".to_string(), Value::String(text));
    }
    if let Some(timestamp) = entry.get("timestamp").and_then(Value::as_str) {
        row.insert(
            "timestamp".to_string(),
            Value::String(timestamp.to_string()),
        );
    }
    row.insert(
        "parentId".to_string(),
        entry.get("parentId").cloned().unwrap_or(Value::Null),
    );
    Some(Value::Object(row))
}

pub fn run(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    // A direct `file` wins; otherwise locate from sessionId in this call.
    // A locate miss emits no rows, exactly like an empty branch list.
    let file: PathBuf = if input.get("file").is_some() {
        PathBuf::from(
            input
                .get("file")
                .and_then(Value::as_str)
                .filter(|file| !file.is_empty())
                .ok_or_else(|| {
                    "pi_branch_entries: input.file must be a non-empty string".to_string()
                })?,
        )
    } else if input.get("sessionId").is_some() {
        match crate::pi_session_read::locate_from_input(input)
            .map_err(|_| "pi_branch_entries: session lookup failed".to_string())?
        {
            Some(path) => path,
            None => return Ok(Value::Array(Vec::new())),
        }
    } else {
        return Err("pi_branch_entries: input.file must be a non-empty string".to_string());
    };
    // Private pipe: never forward IO errors that may contain local paths.
    let handle = File::open(&file).map_err(|_| "pi_branch_entries: open failed".to_string())?;
    let mut reader = BufReader::with_capacity(STREAM_CAPACITY, handle);
    let mut line: Vec<u8> = Vec::new();
    loop {
        line.clear();
        if reader
            .read_until(b'\n', &mut line)
            .map_err(|_| "pi_branch_entries: read failed".to_string())?
            == 0
        {
            break;
        }
        // Lossy decoding mirrors Node's utf8 read for stray invalid bytes;
        // valid UTF-8 (the Pi writer's output) borrows without copying.
        let text = String::from_utf8_lossy(&line);
        if text.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(row) = branch_row(&entry) {
            emit(row)?;
        }
    }
    Ok(Value::Array(Vec::new()))
}
