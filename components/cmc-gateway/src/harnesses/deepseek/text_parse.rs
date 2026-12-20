//! DeepSeek log line parsing and hash identifiers.

use serde_json::{Value};

pub(super) fn parse_line(line: &str) -> Option<Value> {
    if line.is_empty() {
        return None;
    }
    serde_json::from_str::<Value>(line).ok()
}

pub(super) fn parse_lines_range(lines: &[&str], start: usize) -> Vec<Value> {
    let mut rows = Vec::new();
    if start >= lines.len() {
        return rows;
    }
    for line in &lines[start..] {
        if let Some(row) = parse_line(line) {
            rows.push(row);
        }
    }
    rows
}

pub(super) fn parse_all_lines(lines: &[&str]) -> Vec<Value> {
    let mut rows = Vec::with_capacity(lines.len());
    for line in lines {
        if let Some(row) = parse_line(line) {
            rows.push(row);
        }
    }
    rows
}

pub(super) fn parse_sha256_id(value: &str) -> Option<String> {
    if value.len() != 71 {
        return None;
    }
    if !value.as_bytes()[..7].eq_ignore_ascii_case(b"sha256:") {
        return None;
    }
    let hex = &value[7..];
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(hex.to_ascii_lowercase())
}
