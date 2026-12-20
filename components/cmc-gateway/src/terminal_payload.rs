//! Canonical terminal-completion identity and payload, matching the TS service.

use ring::digest::{digest, Context, SHA256};
use rusqlite::types::Type;
use rusqlite::Error;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
struct Completion<'a> {
    id: &'a str,
    #[serde(rename = "taskId")]
    task_id: &'a str,
    #[serde(rename = "roundId")]
    round_id: &'a str,
    #[serde(rename = "parentId")]
    parent_id: &'a str,
    #[serde(rename = "childId")]
    child_id: Option<&'a str>,
    model: &'a str,
    state: &'a str,
    result: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    version: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    urgency: Option<&'a str>,
    #[serde(rename = "lastModelAt", skip_serializing_if = "Option::is_none")]
    last_model_at: Option<&'a str>,
}

fn invalid(field: &str) -> Error {
    Error::InvalidParameterName(format!("terminal_payload: {field}"))
}

fn json_error(error: serde_json::Error) -> Error {
    Error::FromSqlConversionFailure(0, Type::Text, Box::new(error))
}

fn required<'a>(input: &'a Value, field: &str) -> rusqlite::Result<&'a str> {
    input
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(field))
}

fn optional<'a>(input: &'a Value, field: &str) -> rusqlite::Result<Option<&'a str>> {
    match input.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.as_str())),
        Some(_) => Err(invalid(field)),
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn build(input: &Value) -> rusqlite::Result<(String, String, String)> {
    let task_id = required(input, "taskId")?;
    let round_id = required(input, "roundId")?;
    let parent_id = required(input, "parentId")?;
    let child_id = optional(input, "childId")?;
    let model = required(input, "model")?;
    let state = required(input, "state")?;
    let result = required(input, "result")?;
    let error = optional(input, "error")?;
    let last_model_at = optional(input, "lastModelAt")?;
    let urgency = match input.get("urgency") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if text == "urgent" => Some(text.as_str()),
        Some(_) => return Err(invalid("urgency")),
    };

    let version_seed =
        serde_json::to_string(&[state, result, error.unwrap_or("")]).map_err(json_error)?;
    let version = hex(&digest(&SHA256, version_seed.as_bytes()).as_ref()[..8]);

    let mut hasher = Context::new(&SHA256);
    hasher.update(task_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(round_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(version.as_bytes());
    let id = format!("cross-result-{}", hex(hasher.finish().as_ref()));

    let payload = Completion {
        id: &id,
        task_id,
        round_id,
        parent_id,
        child_id,
        model,
        state,
        result,
        error,
        version: &version,
        urgency,
        last_model_at,
    };
    let json = serde_json::to_string(&payload).map_err(json_error)?;
    Ok((version, id, json))
}
