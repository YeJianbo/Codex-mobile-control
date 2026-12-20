//! ZCode message and plan text extraction.

use super::*;

pub(super) fn plan_entries_text(entries: Option<&JVal>) -> String {
    let Some(JVal::Arr(items)) = entries else {
        return String::new();
    };
    let mut lines = Vec::new();
    for entry in items {
        let title = entry
            .get("content")
            .filter(|value| !matches!(value, JVal::Null))
            .or_else(|| entry.get("step").filter(|value| !matches!(value, JVal::Null)))
            .or_else(|| entry.get("title"));
        let Some(JVal::Str(title)) = title else {
            continue;
        };
        let trimmed = js_trim(title);
        if trimmed.is_empty() {
            continue;
        }
        let mark = match entry.get("status") {
            Some(JVal::Str(status)) if status == "completed" || status == "done" => "✓",
            Some(JVal::Str(status)) if status == "in_progress" || status == "inProgress" => "进行中",
            Some(JVal::Str(status)) if status == "failed" => "失败",
            Some(JVal::Str(status)) if status == "skipped" => "跳过",
            _ => "待开始",
        };
        lines.push(format!("{} {}", mark, replace_newline_runs(trimmed)));
    }
    lines.join("\n")
}

pub(super) fn zcode_tool_text(value: &JVal) -> String {
    match value {
        JVal::Null => String::new(),
        JVal::Str(text) => text.clone(),
        JVal::Arr(items) => items
            .iter()
            .map(zcode_tool_text)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => {
            if let Some(JVal::Str(text)) = value.get("text") {
                return text.clone();
            }
            for key in ["content", "output", "error"] {
                if let Some(inner) = value.get(key) {
                    if !matches!(inner, JVal::Null) {
                        return zcode_tool_text(inner);
                    }
                }
            }
            if let Some(JVal::Str(text)) = value.get("message") {
                return text.clone();
            }
            js_stringify(value)
        }
    }
}

pub(super) fn encode_uri_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*'
            | b'\'' | b'(' | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub(super) fn model_key_from(provider: Option<&JVal>, model: Option<&JVal>) -> Option<String> {
    if !truthy_opt(provider) || !truthy_opt(model) {
        return None;
    }
    Some(format!(
        "zcode::{}/{}",
        encode_uri_component(&js_to_string_opt(provider)),
        encode_uri_component(&js_to_string_opt(model))
    ))
}

pub(super) fn msg_visible(message: &JVal) -> bool {
    if str_eq(message.get_path(&["semantics", "uiVisibility"]), "hidden") {
        return false;
    }
    if str_eq(message.get("visibility"), "model-only") {
        return false;
    }
    if str_eq(message.get_path(&["metadata", "visibility"]), "model-only") {
        return false;
    }
    !truthy_opt(message.get("synthetic"))
}

pub(super) fn message_error_text(message: &JVal) -> String {
    let Some(error) = message.get("error") else {
        return String::new();
    };
    if !error.truthy() {
        return String::new();
    }
    if let Some(text) = error.as_str() {
        return js_trim(text).to_string();
    }
    let candidate = error
        .get("message")
        .filter(|value| value.truthy())
        .or_else(|| {
            error
                .get("data")
                .and_then(|data| data.get("message"))
                .filter(|value| value.truthy())
        })
        .or_else(|| {
            error
                .get("data")
                .and_then(|data| data.get("error"))
                .and_then(|inner| inner.get("message"))
                .filter(|value| value.truthy())
        });
    match candidate {
        Some(JVal::Str(text)) => js_trim(text).to_string(),
        _ => String::new(),
    }
}

pub(super) fn discarded_attempt(message: &JVal) -> bool {
    matches!(message.get("finish"), Some(JVal::Str(finish)) if finish.ends_with("_discarded"))
}

pub(super) fn terminal_message(message: &JVal) -> bool {
    let completed = message.get("time").and_then(|time| time.get("completed"));
    if !truthy_opt(completed) {
        return false;
    }
    let finish = message.get("finish");
    let finish_terminal = truthy_opt(finish) && !str_eq(finish, "tool-calls");
    (truthy_opt(message.get("error")) || finish_terminal) && !discarded_attempt(message)
}

pub(super) fn recovery_jval(message: &JVal) -> bool {
    if !str_eq(message.get("role"), "user") {
        return false;
    }
    let Some(intent) = message.get_path(&["metadata", "inputIntent"]) else {
        return false;
    };
    if !str_eq(intent.get("clientId"), "legacy-session-send") {
        return false;
    }
    match message.get_path(&["anchor", "sourceCommandId"]) {
        Some(JVal::Str(source)) => {
            source.starts_with(RECOVERY_PREFIX)
                && str_eq(intent.get("text"), RECOVERY_PROMPT)
        }
        _ => false,
    }
}
