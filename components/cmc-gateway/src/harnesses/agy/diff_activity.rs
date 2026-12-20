//! AGY desktop edit diffs and native activity text.

use serde_json::{Map, Value};
use super::*;

pub(super) fn edit_diff_snippet(params: Option<&Map<String, Value>>, file_path: &str) -> String {
    let Some(params) = params else {
        return String::new();
    };
    if file_path.is_empty() {
        return String::new();
    }
    let string_field = |key: &str| -> Option<&str> { params.get(key).and_then(Value::as_str) };
    let target = string_field("Target")
        .or_else(|| string_field("TargetContent"))
        .unwrap_or("");
    let replacement = string_field("Replacement")
        .or_else(|| string_field("ReplacementContent"))
        .unwrap_or("");
    if !target.is_empty() || !replacement.is_empty() {
        return js_utf16_prefix(
            &text_change_diff(file_path, target, replacement, 1, 1),
            8000,
        );
    }
    let content = string_field("Content")
        .or_else(|| string_field("CodeContent"))
        .unwrap_or("");
    if content.is_empty() {
        return String::new();
    }
    js_utf16_prefix(&text_change_diff(file_path, "", content, 1, 1), 8000)
}

pub(super) fn text_change_diff(
    file: &str,
    before: &str,
    after: &str,
    old_start: i64,
    new_start: i64,
) -> String {
    let old_lines = text_lines(before);
    let new_lines = text_lines(after);
    let mut parts: Vec<String> = Vec::new();
    parts.push(format!("--- a/{file}"));
    parts.push(format!("+++ b/{file}"));
    parts.push(format!(
        "@@ -{},{} +{},{} @@",
        if old_lines.is_empty() { 0 } else { old_start },
        old_lines.len(),
        if new_lines.is_empty() { 0 } else { new_start },
        new_lines.len()
    ));
    for line in old_lines {
        parts.push(format!("-{line}"));
    }
    for line in new_lines {
        parts.push(format!("+{line}"));
    }
    parts.join("\n")
}

pub(super) fn text_lines(value: &str) -> Vec<&str> {
    if value.is_empty() {
        return Vec::new();
    }
    let bytes = value.as_bytes();
    let mut parts: Vec<&str> = Vec::new();
    let mut start = 0usize;
    for index in 0..bytes.len() {
        if bytes[index] == b'\n' {
            let mut end = index;
            if end > start && bytes[end - 1] == b'\r' {
                end -= 1;
            }
            parts.push(&value[start..end]);
            start = index + 1;
        }
    }
    parts.push(&value[start..]);
    if parts.last() == Some(&"") {
        parts.pop();
    }
    parts
}

pub(super) fn has_agy_posts_suffix(tail: &str) -> bool {
    let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return false;
    }
    let rest = &tail[digits..];
    let Some(rest) = rest.strip_prefix(" post") else {
        return false;
    };
    let rest = rest.strip_prefix('s').unwrap_or(rest);
    if rest.is_empty() {
        return true;
    }
    let first = rest.as_bytes()[0];
    !(first.is_ascii_alphanumeric() || first == b'_')
}

pub(super) fn has_agy_subagents_row(row: &str) -> bool {
    let mut rest = row;
    while let Some(index) = rest.find('·') {
        let after = &rest[index + '·'.len_utf8()..];
        let trimmed = after.trim_start_matches(is_js_space);
        let bytes = trimmed.as_bytes();
        if !bytes.is_empty() && bytes[0].is_ascii_digit() && bytes[0] != b'0' {
            let digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
            let after_num = &trimmed[digits..];
            let starts_ws = after_num.chars().next().is_some_and(is_js_space);
            if starts_ws
                && after_num
                    .trim_start_matches(is_js_space)
                    .starts_with("subagent(s)")
            {
                return true;
            }
        }
        rest = after;
    }
    false
}

pub(super) fn has_agy_active_swarm_row(text: &str) -> bool {
    let mut offset = 0usize;
    loop {
        let Some(relative_in_rest) = text[offset..].find("Swarm(") else {
            return false;
        };
        let relative = offset + relative_in_rest;
        let word_boundary = relative == 0
            || text[..relative]
                .chars()
                .next_back()
                .map(|c| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(true);
        let after_open = &text[relative + "Swarm(".len()..];
        if word_boundary {
            if let Some(close) = after_open.find(')') {
                let after_close = &after_open[close + 1..];
                let bytes = after_close.as_bytes();
                let mut spaces = 0usize;
                while spaces < bytes.len()
                    && matches!(bytes[spaces], b' ' | b'\t' | b'\r' | b'\n' | 0x0b | 0x0c)
                {
                    spaces += 1;
                }
                if spaces >= 2 {
                    let after_spaces = &after_close[spaces..];
                    if let Some(split) = after_spaces.find(" · ") {
                        if split > 0 {
                            let status = &after_spaces[..split];
                            let tail = &after_spaces[split + " · ".len()..];
                            if !status.is_empty()
                                && !status.starts_with("Done")
                                && has_agy_posts_suffix(tail)
                            {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        offset = relative + "Swarm(".len();
    }
}

pub(super) fn agy_native_activity_from_text(text: &str) -> Option<&'static str> {
    if text.is_empty() {
        return None;
    }
    let rows: Vec<&str> = text.split('\n').collect();
    if rows.iter().any(|row| has_agy_active_swarm_row(row)) {
        return Some("swarm");
    }
    if rows.iter().any(|row| has_agy_subagents_row(row)) {
        return Some("subagents");
    }
    None
}
