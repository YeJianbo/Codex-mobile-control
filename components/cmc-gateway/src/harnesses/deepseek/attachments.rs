//! DeepSeek user attachment paths, names and history images.

use serde_json::{json, Map, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use super::*;

pub(super) fn join_path_string(home: &str, parts: &[&str]) -> String {
    let mut path = PathBuf::from(home);
    for part in parts {
        path.push(part);
    }
    #[cfg(windows)]
    {
        return path.to_string_lossy().replace('/', "\\");
    }
    #[cfg(not(windows))]
    {
        path.to_string_lossy().into_owned()
    }
}

pub(super) fn path_is_absolute(value: &str) -> bool {
    if Path::new(value).is_absolute() {
        return true;
    }
    #[cfg(windows)]
    {
        if value.starts_with('/') || value.starts_with('\\') {
            return true;
        }
    }
    false
}

pub(super) fn image_ext(media_type: Option<&str>) -> &'static str {
    match media_type {
        Some("image/png") => ".png",
        Some("image/gif") => ".gif",
        Some("image/webp") => ".webp",
        Some("image/jpeg") | Some("image/jpg") => ".jpg",
        _ => ".png",
    }
}

pub(super) fn has_image_extension(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

pub(super) fn encode_uri_component(value: &str) -> String {
    let mut output = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            output.push(*byte as char);
        } else {
            output.push('%');
            output.push_str(&format!("{:02X}", byte));
        }
    }
    output
}

pub(super) fn deepseek_assistant_item_id(
    session_id: &str,
    turn: Option<&Value>,
    step: Option<&Value>,
) -> String {
    format!(
        "deepseek-assistant:{}:{}:{}",
        session_id,
        js_string_opt(turn),
        js_string_opt(step)
    )
}

pub(super) fn message_text(message: Option<&Value>) -> String {
    let content = obj_field(message, "content");
    if let Some(Value::String(text)) = content {
        return text.clone();
    }
    if let Some(Value::Array(blocks)) = content {
        let mut text = String::new();
        for block in blocks {
            let Some(object) = block.as_object() else {
                continue;
            };
            if object.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            if let Some(value) = object.get("text").and_then(Value::as_str) {
                text.push_str(value);
            }
        }
        return text;
    }
    String::new()
}

pub(super) fn skip_js_whitespace(value: &str) -> &str {
    for (index, ch) in value.char_indices() {
        if !is_js_whitespace(ch) {
            return &value[index..];
        }
    }
    ""
}

pub(super) fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let haystack_bytes = haystack.as_bytes();
    let needle_bytes = needle.as_bytes();
    if needle_bytes.is_empty() {
        return Some(0);
    }
    if haystack_bytes.len() < needle_bytes.len() {
        return None;
    }
    for index in 0..=haystack_bytes.len() - needle_bytes.len() {
        if haystack_bytes[index..index + needle_bytes.len()].eq_ignore_ascii_case(needle_bytes) {
            return Some(index);
        }
    }
    None
}

pub(super) fn strip_session_instruction_prefix(text: &str) -> String {
    const OPEN: &str = "<cmc-session-instructions>";
    const CLOSE: &str = "</cmc-session-instructions>";
    let open_bytes = OPEN.as_bytes();
    if text.len() >= open_bytes.len()
        && text.as_bytes()[..open_bytes.len()].eq_ignore_ascii_case(open_bytes)
    {
        let rest = &text[open_bytes.len()..];
        let after_open = skip_js_whitespace(rest);
        if let Some(close) = find_ascii_case_insensitive(after_open, CLOSE) {
            let after_close = &after_open[close + CLOSE.len()..];
            return skip_js_whitespace(after_close).to_string();
        }
    }
    text.to_string()
}

pub(super) fn js_slice(value: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut output = String::new();
    for ch in value.chars() {
        let width = ch.len_utf16();
        if units + width > max_units {
            break;
        }
        output.push(ch);
        units += width;
    }
    output
}

pub(super) struct UserAttachmentCandidate {
    pub(super) name: String,
    pub(super) base_path: String,
    pub(super) media_type: Option<String>,
}

pub(super) struct TargetAttachment {
    pub(super) key: String,
    pub(super) candidate: UserAttachmentCandidate,
}

pub(super) fn user_message_has_media(message: Option<&Value>) -> bool {
    message
        .and_then(Value::as_object)
        .and_then(|object| object.get("content"))
        .and_then(Value::as_array)
        .map(|content| {
            content.iter().any(|block| {
                matches!(
                    block
                        .as_object()
                        .and_then(|object| object.get("type"))
                        .and_then(Value::as_str),
                    Some("image") | Some("file")
                )
            })
        })
        .unwrap_or(false)
}

pub(super) fn deepseek_user_attachment_candidates(
    message: Option<&Value>,
    home: &str,
) -> Option<Vec<UserAttachmentCandidate>> {
    let content = match obj_field(message, "content") {
        Some(Value::Array(content)) => content,
        _ => return None,
    };
    let mut output = Vec::new();
    for block in content {
        let Some(block_object) = block.as_object() else {
            continue;
        };
        let block_type = block_object
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("");
        if block_type != "image" && block_type != "file" {
            continue;
        }
        let attachment = block_object.get("attachment").and_then(Value::as_object);
        let id_value = attachment
            .and_then(|object| object.get("attachmentId"))
            .filter(|value| !value.is_null())
            .or_else(|| {
                block_object
                    .get("attachmentId")
                    .filter(|value| !value.is_null())
            });
        let raw_id = id_value.map(js_string).unwrap_or_default();
        let hex = parse_sha256_id(&raw_id);
        let object_path = hex
            .as_ref()
            .map(|hex| join_path_string(home, &["attachments", "v1", "objects", &hex[..2], hex]));
        let direct_path = block_object
            .get("path")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                attachment
                    .and_then(|object| object.get("path"))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
            });
        let base_path = match object_path.as_ref() {
            Some(path) if Path::new(path).exists() => Some(path.clone()),
            _ => match direct_path {
                Some(path) if path_is_absolute(path) && Path::new(path).exists() => {
                    Some(path.to_string())
                }
                _ => None,
            },
        };
        let Some(base_value) = base_path else {
            continue;
        };
        let media_type = attachment
            .and_then(|object| object.get("mediaType"))
            .and_then(Value::as_str)
            .or_else(|| block_object.get("mediaType").and_then(Value::as_str))
            .map(str::to_string);
        let extension = image_ext(media_type.as_deref());
        let name = attachment
            .and_then(|object| object.get("name"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                block_object
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
            })
            .map(str::to_string)
            .unwrap_or_else(|| format!("图片{extension}"));
        output.push(UserAttachmentCandidate {
            name,
            base_path: base_value,
            media_type,
        });
    }
    if output.is_empty() {
        None
    } else {
        Some(output)
    }
}

pub(super) fn deepseek_user_attachments(
    message: Option<&Value>,
    event_id: &str,
    thread_id: &str,
    home: &str,
) -> Option<Vec<Value>> {
    let candidates = deepseek_user_attachment_candidates(message, home)?;
    let mut output = Vec::with_capacity(candidates.len());
    for (index, candidate) in candidates.into_iter().enumerate() {
        let extension = image_ext(candidate.media_type.as_deref());
        let file_path = if has_image_extension(&candidate.base_path) {
            candidate.base_path
        } else {
            format!("{}{}", candidate.base_path, extension)
        };
        let url = format!(
            "/api/threads/{}/history-image?eventId={}&index={}",
            encode_uri_component(thread_id),
            encode_uri_component(event_id),
            index
        );
        let mut item = Map::new();
        item.insert("name".to_string(), Value::String(candidate.name));
        item.insert("path".to_string(), Value::String(file_path));
        item.insert("url".to_string(), Value::String(url));
        output.push(Value::Object(item));
    }
    Some(output)
}

pub(super) fn scan_history_image_line(
    line: &str,
    event_id: &str,
    index: usize,
    home: &str,
    header_id: &mut Option<String>,
    target: &mut Option<TargetAttachment>,
) -> bool {
    if header_id.is_none() {
        let Some(row) = parse_line(line) else {
            return true;
        };
        let Some(header) = row.as_object() else {
            return false;
        };
        if header.get("type").and_then(Value::as_str) != Some("session")
            || header.get("version").and_then(Value::as_f64) != Some(4.0)
        {
            return false;
        }
        let Some(id) = header.get("id").and_then(Value::as_str) else {
            return false;
        };
        if header
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .is_none()
        {
            return false;
        }
        *header_id = Some(id.to_string());
        return true;
    }
    if !line.contains("user/message") {
        return true;
    }
    let Some(row) = parse_line(line) else {
        return true;
    };
    let row_object = row.as_object();
    let row_type = row_object
        .and_then(|object| object.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if row_type != "user/message" {
        return true;
    }
    let data = row_object.and_then(|object| object.get("data"));
    let message = data;
    if let Some(source) = obj_field(message, "source") {
        if let Some(kind) = obj_field(Some(source), "kind") {
            if js_truthy(kind) && kind.as_str() != Some("user") {
                return true;
            }
        }
    }
    let raw_content = strip_session_instruction_prefix(&message_text(message));
    let has_media = user_message_has_media(message);
    if raw_content.is_empty() && !has_media {
        return true;
    }
    let header_value = header_id.as_deref().unwrap_or("");
    let seq = row_object.and_then(|object| object.get("seq"));
    let base_event_id = format!(
        "deepseek-history:{}:{}:user/message",
        header_value,
        js_string_opt(seq)
    );
    let item_id = match obj_field(message, "id").filter(|value| js_truthy(value)) {
        Some(value) => value.clone(),
        None => Value::String(format!("{header_value}:{}", js_string_opt(seq))),
    };
    let key = format!("user/message:{}", js_string(&item_id));
    if target
        .as_ref()
        .map(|current| current.key == key)
        .unwrap_or(false)
    {
        *target = None;
    }
    if base_event_id == event_id {
        *target = None;
        if let Some(candidate) = deepseek_user_attachment_candidates(message, home)
            .and_then(|items| items.into_iter().nth(index))
        {
            *target = Some(TargetAttachment { key, candidate });
        }
    }
    true
}

pub(super) fn read_history_image(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing file".to_string())?;
    let event_id = input
        .get("eventId")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing eventId".to_string())?;
    let index = input
        .get("index")
        .and_then(Value::as_u64)
        .ok_or_else(|| "missing index".to_string())? as usize;
    let home = native_home(input);
    let compressed = file.ends_with(".zstd");
    let mut header_id: Option<String> = None;
    let mut target: Option<TargetAttachment> = None;
    if compressed {
        let raw = fs::read(file).map_err(|error| error.to_string())?;
        let body = log_body(&raw)?;
        let text = String::from_utf8_lossy(&body);
        for line in text.split('\n') {
            if !scan_history_image_line(
                line,
                event_id,
                index,
                &home,
                &mut header_id,
                &mut target,
            ) {
                break;
            }
        }
    } else {
        let handle = fs::File::open(file).map_err(|error| error.to_string())?;
        let mut reader = BufReader::new(handle);
        let mut buffer = Vec::new();
        loop {
            buffer.clear();
            let read = reader
                .read_until(b'\n', &mut buffer)
                .map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            let text = String::from_utf8_lossy(&buffer);
            let line = text.strip_suffix('\n').unwrap_or(text.as_ref());
            if !scan_history_image_line(
                line,
                event_id,
                index,
                &home,
                &mut header_id,
                &mut target,
            ) {
                break;
            }
        }
    }
    match target {
        Some(target) => {
            let mut output = Map::new();
            output.insert("found".to_string(), Value::Bool(true));
            output.insert(
                "path".to_string(),
                Value::String(target.candidate.base_path),
            );
            output.insert("name".to_string(), Value::String(target.candidate.name));
            if let Some(media_type) = target.candidate.media_type {
                output.insert("mediaType".to_string(), Value::String(media_type));
            }
            Ok(Value::Object(output))
        }
        None => Ok(json!({"found": false})),
    }
}
