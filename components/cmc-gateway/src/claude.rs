//! Claude Code transcript projection backing `records('claude')` in
//! `external-usage.mjs`.
//!
//! Protocol (op `claude`):
//! - input: `{"files": ["<absolute .jsonl path>", ...]}`.
//! - output: one array per input file, in input order, holding the
//!   minimized records the JS scan consumes. `api-request` rows keep only
//!   `type`/`id`/`timestamp`; `assistant` rows keep only
//!   `type`/`uuid`/`timestamp`/`sessionId`/`requestRef`/`effort` and a
//!   `message` with `id`/`model`, the four metering numbers of `usage`,
//!   and content blocks reduced to `type` plus `text` as `'text'` when
//!   the original text is non-blank, else `''`. An assistant row with
//!   neither `usage` nor `requestRef` is dropped. Prompt bodies, tool
//!   calls/results and every other field never leave this process.
//!
//! Lines are read streaming with a hard byte cap so an overlong line
//! cannot exhaust memory; lines over 1Mi UTF-16 code units (mirroring
//! the JS `line.length` check) and malformed lines are skipped, record
//! order is preserved. Streamed rows carry the file index and are only
//! accepted after the entire batch has been read successfully.

use serde_json::{Map, Value};
use std::{
    fs::File,
    io::{BufRead, BufReader},
};

/// Stay below the 16MB per-response IPC cap, with room for the reply wrapper.
const RETURN_LIMIT: usize = 16 * 1024 * 1024 - 128 * 1024;
const MAX_UTF16_UNITS: usize = 1024 * 1024;
/// A line whose UTF-16 length fits the cap needs at most 3 bytes per
/// code unit (plus one `\r`), so anything past this is certainly overlong
/// and is discarded without buffering it whole.
const LINE_CAP: usize = 3 * MAX_UTF16_UNITS + 2;
const USAGE_FIELDS: [&str; 4] = [
    "input_tokens",
    "output_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
];

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    memchr::memmem::find(haystack, needle).is_some()
}

/// Only the expected scalars pass; objects, arrays and null are dropped.
fn scalar(value: Option<&Value>) -> Option<Value> {
    match value {
        Some(v @ (Value::String(_) | Value::Number(_) | Value::Bool(_))) => Some(v.clone()),
        _ => None,
    }
}

fn put(map: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = scalar(value) {
        map.insert(key.to_string(), value);
    }
}

/// JS truthiness restricted to scalars (`requestRef` gating).
fn truthy_scalar(value: Option<&Value>) -> bool {
    match value {
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::Bool(b)) => *b,
        _ => false,
    }
}

/// The JS `typeof text === 'string' && text.trim()` test, including
/// U+FEFF which JS trims but Rust whitespace does not cover.
fn text_nonblank(text: &str) -> bool {
    !text.is_empty() && !text.chars().all(|c| c.is_whitespace() || c == '\u{feff}')
}

fn project_content(message: Option<&Value>) -> Value {
    let items = match message.and_then(|m| m.get("content")) {
        Some(Value::Array(items)) => items,
        _ => return Value::Array(Vec::new()),
    };
    Value::Array(
        items
            .iter()
            .map(|block| {
                let mut projected = Map::new();
                put(&mut projected, "type", block.get("type"));
                let text = block
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(text_nonblank);
                projected.insert(
                    "text".to_string(),
                    Value::String(if text { "text" } else { "" }.to_string()),
                );
                Value::Object(projected)
            })
            .collect(),
    )
}

fn project_assistant(row: &Value, compact: bool) -> Option<Value> {
    let message = row.get("message");
    let usage = message.and_then(|m| m.get("usage"));
    let has_usage = matches!(usage, Some(Value::Object(_)));
    if !has_usage && !truthy_scalar(row.get("requestRef")) {
        return None;
    }

    let mut projected = Map::new();
    projected.insert("type".to_string(), Value::String("assistant".to_string()));
    put(&mut projected, "timestamp", row.get("timestamp"));
    put(&mut projected, "requestRef", row.get("requestRef"));
    if compact {
        let visible = row["message"]["content"].as_array().is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block["type"] == "text" && block["text"].as_str().is_some_and(text_nonblank)
            })
        });
        projected.insert("visible".into(), Value::Bool(visible));
        if !has_usage {
            return Some(Value::Object(projected));
        }
    }
    let mut projected_message = Map::new();
    put(
        &mut projected_message,
        "id",
        message.and_then(|m| m.get("id")),
    );
    put(
        &mut projected_message,
        "model",
        message.and_then(|m| m.get("model")),
    );
    if let Some(Value::Object(usage)) = usage {
        // Kept even when empty: JS treats any usage object as a metered row.
        let mut projected_usage = Map::new();
        for field in USAGE_FIELDS {
            if let Some(v @ Value::Number(_)) = usage.get(field) {
                projected_usage.insert(field.to_string(), v.clone());
            }
        }
        projected_message.insert("usage".to_string(), Value::Object(projected_usage));
    }
    if !compact {
        projected_message.insert("content".to_string(), project_content(message));
    }
    put(&mut projected, "uuid", row.get("uuid"));
    put(&mut projected, "sessionId", row.get("sessionId"));
    put(&mut projected, "effort", row.get("effort"));
    projected.insert("message".to_string(), Value::Object(projected_message));
    Some(Value::Object(projected))
}

fn project(row: &Value, compact: bool) -> Option<Value> {
    match row.get("type")?.as_str()? {
        "api-request" => {
            let mut projected = Map::new();
            projected.insert("type".to_string(), Value::String("api-request".to_string()));
            put(&mut projected, "id", row.get("id"));
            put(&mut projected, "timestamp", row.get("timestamp"));
            Some(Value::Object(projected))
        }
        "assistant" => project_assistant(row, compact),
        _ => None,
    }
}

fn append_capped(buffer: &mut Vec<u8>, overlong: &mut bool, segment: &[u8]) {
    if *overlong {
        return;
    }
    if buffer.len() + segment.len() > LINE_CAP {
        buffer.extend_from_slice(&segment[..LINE_CAP - buffer.len()]);
        *overlong = true;
    } else {
        buffer.extend_from_slice(segment);
    }
}

/// Next line without its `\n`; `overlong` marks a line past the byte cap,
/// whose remainder is consumed and discarded instead of buffered.
fn next_line(reader: &mut impl BufRead) -> Result<Option<(Vec<u8>, bool)>, String> {
    let mut buffer = Vec::with_capacity(4096);
    let mut overlong = false;
    let mut saw_any = false;
    loop {
        let chunk = reader
            .fill_buf()
            .map_err(|_| "claude: read failed".to_string())?;
        if chunk.is_empty() {
            break;
        }
        saw_any = true;
        match memchr::memchr(b'\n', chunk) {
            Some(end) => {
                append_capped(&mut buffer, &mut overlong, &chunk[..end]);
                reader.consume(end + 1);
                return Ok(Some((buffer, overlong)));
            }
            None => {
                let len = chunk.len();
                append_capped(&mut buffer, &mut overlong, chunk);
                reader.consume(len);
            }
        }
    }
    Ok(saw_any.then_some((buffer, overlong)))
}

fn read_records(
    file: &str,
    compact: bool,
    mut emit: impl FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let handle = File::open(file).map_err(|_| "claude: open failed".to_string())?;
    let mut reader = BufReader::with_capacity(64 * 1024, handle);
    while let Some((line, overlong)) = next_line(&mut reader)? {
        if overlong {
            continue;
        }
        let line: &[u8] = if line.last() == Some(&b'\r') {
            &line[..line.len() - 1]
        } else {
            &line
        };
        if line.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        let Ok(text) = std::str::from_utf8(line) else {
            continue;
        };
        if line.len() > MAX_UTF16_UNITS && text.encode_utf16().count() > MAX_UTF16_UNITS {
            continue;
        }
        if !contains(line, b"assistant")
            && !contains(line, b"api-request")
            && !contains(line, b"\\u")
        {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        let Some(record) = project(&row, compact) else {
            continue;
        };
        emit(record)?;
    }
    Ok(())
}

fn files(input: &Value) -> Result<Vec<&str>, String> {
    input["files"]
        .as_array()
        .ok_or_else(|| "claude: input.files must be an array".to_string())?
        .iter()
        .map(|entry| {
            entry
                .as_str()
                .filter(|file| !file.is_empty())
                .ok_or_else(|| "claude: missing file".to_string())
        })
        .collect()
}

pub fn stream(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let files = files(input)?;
    let mut counts = vec![0usize; files.len()];
    for (index, file) in files.into_iter().enumerate() {
        read_records(file, true, |record| {
            emit(Value::Array(vec![Value::from(index), record]))?;
            counts[index] += 1;
            Ok(())
        })?;
    }
    Ok(serde_json::json!({"counts": counts}))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let mut budget = 128usize;
    let mut results = Vec::new();
    for file in files(input)? {
        let mut records = Vec::new();
        read_records(file, false, |record| {
            budget += serde_json::to_vec(&record)
                .map_err(|_| "claude: encode failed".to_string())?
                .len()
                + 1;
            if budget > RETURN_LIMIT {
                return Err("claude: projection exceeds IPC limit".to_string());
            }
            records.push(record);
            Ok(())
        })?;
        results.push(Value::Array(records));
    }
    Ok(Value::Array(results))
}
