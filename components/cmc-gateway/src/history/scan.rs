use super::*;
use super::image::strip_embedded_images;

const IGNORED_TOP: &[&[u8]] = &[
    b"world_state",
    b"turn_context",
    b"token_usage_record",
    b"session_meta",
    b"model",
    b"item_completed",
    b"custom_tool_call",
    b"custom_tool_call_output",
];
const IGNORED_PAYLOAD: &[&[u8]] = &[
    b"item_completed",
    b"thread_settings_applied",
    b"thread_goal_updated",
];


fn skip_ws(bytes: &[u8], at: &mut usize) {
    while *at < bytes.len() && matches!(bytes[*at], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) {
        *at += 1;
    }
}

fn eat(bytes: &[u8], at: &mut usize, literal: &[u8]) -> bool {
    if bytes[*at..].starts_with(literal) {
        *at += literal.len();
        true
    } else {
        false
    }
}

fn find_from(bytes: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || bytes.len() < needle.len() || from > bytes.len() - needle.len() {
        return None;
    }
    memchr::memmem::find(&bytes[from..], needle).map(|pos| pos + from)
}

pub(super) fn contains(bytes: &[u8], needle: &[u8]) -> bool {
    find_from(bytes, needle, 0).is_some()
}

/// Upper bound of a line's size inside the JSON response.
pub(super) fn encoded_len(bytes: &[u8]) -> usize {
    let mut len = bytes.len() + 24;
    for &byte in bytes {
        len += match byte {
            b'"' | b'\\' => 1,
            0x00..=0x1f => 5,
            _ => 0,
        };
    }
    len
}

pub(crate) fn contains_key_value(header: &[u8], quoted_key: &[u8], value: &[u8]) -> bool {
    let mut from = 0;
    while let Some(at) = find_from(header, quoted_key, from) {
        let mut i = at + quoted_key.len();
        skip_ws(header, &mut i);
        if eat(header, &mut i, b":") {
            skip_ws(header, &mut i);
            if eat(header, &mut i, b"\"") {
                if header[i..].starts_with(value) && header.get(i + value.len()) == Some(&b'"') {
                    return true;
                }
            }
        }
        from = at + quoted_key.len();
    }
    false
}

fn header_relevant(header: &[u8]) -> bool {
    LIFECYCLE_QUOTED
        .iter()
        .any(|needle| contains(header, needle))
        || contains_key_value(header, b"\"type\"", b"response_item")
        || contains_key_value(header, b"\"type\"", b"message")
        || contains_key_value(header, b"\"type\"", b"user_message")
        || contains_key_value(header, b"\"role\"", b"user")
}

fn timestamp_group(header: &[u8], mut i: usize) -> Option<usize> {
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b"\"timestamp\"") {
        return None;
    }
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b":") {
        return None;
    }
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b"\"") {
        return None;
    }
    while i < header.len() && header[i] != b'"' && header[i] != b'\\' {
        i += 1;
    }
    if !eat(header, &mut i, b"\"") {
        return None;
    }
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b",") {
        return None;
    }
    Some(i)
}

/// Parses `"type" : "<value>"` at `i`; returns (value end, index past quote).
fn type_value<'a>(header: &'a [u8], mut i: usize) -> Option<(&'a [u8], usize)> {
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b"\"type\"") {
        return None;
    }
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b":") {
        return None;
    }
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b"\"") {
        return None;
    }
    let start = i;
    while i < header.len() && header[i] != b'"' {
        i += 1;
    }
    if i >= header.len() {
        return None;
    }
    let value = &header[start..i];
    i += 1;
    Some((value, i))
}

fn value_followed_by_separator(header: &[u8], mut i: usize) -> bool {
    skip_ws(header, &mut i);
    matches!(header.get(i), Some(b',') | Some(b'}'))
}

/// Byte mirror of `ignoredHistoryLine` (canonical leading keys only).
fn ignored_header(header: &[u8]) -> bool {
    let mut i = 0;
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b"{") {
        return false;
    }
    for with_timestamp in [true, false] {
        let start = if with_timestamp {
            match timestamp_group(header, i) {
                Some(at) => at,
                None => continue,
            }
        } else {
            i
        };
        if let Some((value, after)) = type_value(header, start) {
            if IGNORED_TOP.contains(&value) && value_followed_by_separator(header, after) {
                return true;
            }
            if value == b"event_msg" {
                let mut j = after;
                skip_ws(header, &mut j);
                if eat(header, &mut j, b",") {
                    skip_ws(header, &mut j);
                    if eat(header, &mut j, b"\"payload\"") {
                        skip_ws(header, &mut j);
                        if eat(header, &mut j, b":") {
                            skip_ws(header, &mut j);
                            if eat(header, &mut j, b"{") {
                                if let Some((payload_value, payload_after)) = type_value(header, j)
                                {
                                    if IGNORED_PAYLOAD.contains(&payload_value)
                                        && value_followed_by_separator(header, payload_after)
                                    {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

pub(crate) fn is_candidate(line: &[u8]) -> bool {
    if line.is_empty() {
        return false;
    }
    let header = &line[..line.len().min(400)];
    !ignored_header(header) || header_relevant(header)
}

fn skip_ordinal_group(header: &[u8], i: &mut usize) -> bool {
    let save = *i;
    skip_ws(header, &mut *i);
    if !eat(header, &mut *i, b"\"ordinal\"") {
        *i = save;
        return false;
    }
    skip_ws(header, &mut *i);
    if !eat(header, &mut *i, b":") {
        *i = save;
        return false;
    }
    let start = *i;
    while *i < header.len() && header[*i].is_ascii_digit() {
        *i += 1;
    }
    if *i == start || !eat(header, &mut *i, b",") {
        *i = save;
        return false;
    }
    true
}

/// Byte mirror of the TS `contextCompactionCompletionLine` header test.
fn compaction_completion_header(header: &[u8]) -> bool {
    let mut i = 0;
    skip_ws(header, &mut i);
    if !eat(header, &mut i, b"{") {
        return false;
    }
    if let Some(at) = timestamp_group(header, i) {
        i = at;
    }
    skip_ordinal_group(header, &mut i);
    let Some((value, after)) = type_value(header, i) else {
        return false;
    };
    if value != b"event_msg" {
        return false;
    }
    let mut j = after;
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b",") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b"\"payload\"") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b":") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b"{") {
        return false;
    }
    contains_key_value(header, b"\"type\"", b"item_completed")
        && contains_key_value(header, b"\"type\"", b"contextCompaction")
}

/// Byte mirror of the TS compacted-summary header pattern.
fn compacted_header(header: &[u8]) -> bool {
    let mut i = 0;
    if !eat(header, &mut i, b"{") {
        return false;
    }
    let Some(at) = timestamp_group(header, i) else {
        return false;
    };
    i = at;
    let save = i;
    if !skip_ordinal_group(header, &mut i) {
        i = save;
    }
    let Some((value, after)) = type_value(header, i) else {
        return false;
    };
    if value != b"compacted" {
        return false;
    }
    let mut j = after;
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b",") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b"\"payload\"") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b":") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b"{") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b"\"message\"") {
        return false;
    }
    skip_ws(header, &mut j);
    if !eat(header, &mut j, b":") {
        return false;
    }
    skip_ws(header, &mut j);
    eat(header, &mut j, b"\"")
}

/// The text to stream for one physical line, or `None` when the caller
/// would skip it. Compacted rows carry a whole replacement transcript;
/// when the cut sits in the first 1 MiB piece, stream only the summary,
/// exactly as the TS reader did with its first fragment.
pub(super) fn forward_candidate_text(line: &[u8]) -> Option<String> {
    if line.is_empty() {
        return None;
    }
    let header = &line[..line.len().min(400)];
    if !compaction_completion_header(header) && !is_candidate(line) {
        return None;
    }
    if line.len() > 4096 && compacted_header(header) {
        let first = &line[..line.len().min(1024 * 1024)];
        if let Some(cut) = memchr::memmem::find(first, b",\"replacement_history\":") {
            let mut summary = first[..cut].to_vec();
            summary.extend_from_slice(b"}}");
            return Some(String::from_utf8_lossy(&summary).into_owned());
        }
    }
    // The timeline only references embedded images. The image endpoint
    // retrieves the original bytes by physical line and attachment index.
    if line.len() > 4096 && contains(line, b"data:image/") {
        if let Ok(text) = std::str::from_utf8(line) {
            if let Cow::Owned(compact) = strip_embedded_images(text) {
                return Some(compact);
            }
        }
    }
    if line.len() > 4096
        && (contains(header, b"\"reasoning\"") || contains(header, b"\"exec_command_end\""))
    {
        if let Some(compact) = compact_activity(line) {
            return Some(compact);
        }
    }
    Some(String::from_utf8_lossy(line).into_owned())
}

// Only project fields the event converter already discards. Leave other
// records (especially function outputs carrying collaboration data) intact.
fn compact_activity(line: &[u8]) -> Option<String> {
    use serde_json::Value;
    let mut row = serde_json::from_slice::<Value>(line).ok()?;
    let kind = row.get("type")?.as_str()?;
    let payload = row.get("payload")?;
    match (kind, payload.get("type")?.as_str()?) {
        ("response_item", "reasoning") => {
            row.get_mut("payload")?.as_object_mut()?.remove("encrypted_content")?;
        }
        ("event_msg", "exec_command_end") => {
            let output = payload.get("aggregated_output")?.as_str()?;
            // A scalar contributes one or two UTF-16 code units. Keep
            // enough scalars for the existing JS slice(-12000) to perform
            // the exact final cut, including a split surrogate pair.
            let (start, _) = output.char_indices().rev().nth(11_999)?;
            if start == 0 {
                return None;
            }
            row["payload"]["aggregated_output"] = Value::String(output[start..].to_owned());
        }
        _ => return None,
    }
    serde_json::to_string(&row).ok()
}

pub(super) fn read_range(handle: &mut File, file: &str, start: u64, len: usize) -> Result<Vec<u8>, String> {
    let mut buffer = vec![0u8; len];
    handle
        .seek(SeekFrom::Start(start))
        .and_then(|_| handle.read_exact(&mut buffer))
        .map_err(|e| format!("history: read {file}: {e}"))?;
    Ok(buffer)
}

/// First complete line offset at or after `from`: one past the first `\n`
/// found from `from`, or the file size when there is none.
pub(super) fn first_line_start(handle: &mut File, file: &str, size: u64, from: u64) -> Result<u64, String> {
    if from == 0 {
        return Ok(0);
    }
    let mut position = from;
    while position < size {
        // Most boundaries are within one record; reserve large reads for long lines.
        let step = if position == from { 16 * 1024 } else { BLOCK };
        let len = step.min(size - position) as usize;
        let chunk = read_range(handle, file, position, len)?;
        if let Some(at) = memchr::memchr(b'\n', &chunk) {
            return Ok(position + at as u64 + 1);
        }
        position += len as u64;
    }
    Ok(size)
}
