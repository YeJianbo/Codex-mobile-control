use super::*;
use super::image::{file_mtime_ns, image_data_url_mime};

fn slim_recent_payload(
    payload: &serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> serde_json::Value {
    let mut slim = serde_json::Map::new();
    for key in keys {
        if let Some(value) = payload.get(*key) {
            slim.insert((*key).to_string(), value.clone());
        }
    }
    serde_json::Value::Object(slim)
}

/// Project a parsed candidate row to only the fields the TypeScript event
/// conversion reads for that branch. Returns `None` for non-candidates.
fn slim_recent_search_row(row: &serde_json::Value) -> Option<serde_json::Value> {
    let record = row.as_object()?;
    let payload = record
        .get("payload")
        .and_then(serde_json::Value::as_object)?;
    let payload_type = payload.get("type").and_then(serde_json::Value::as_str);
    let slim_payload = match (
        record.get("type").and_then(serde_json::Value::as_str),
        payload_type,
    ) {
        (Some("event_msg"), Some("user_message")) => {
            slim_recent_payload(payload, &["type", "message"])
        }
        (Some("event_msg"), Some("agent_message")) => slim_recent_payload(
            payload,
            &["type", "message", "phase", "id", "item_id", "turn_id"],
        ),
        (Some("response_item"), Some("message")) => {
            let role = payload.get("role").and_then(serde_json::Value::as_str);
            if role != Some("user") && role != Some("assistant") {
                return None;
            }
            if payload.get("channel").and_then(serde_json::Value::as_str) == Some("analysis")
                || payload.get("phase").and_then(serde_json::Value::as_str) == Some("analysis")
            {
                return None;
            }
            let mut slim = slim_recent_payload(
                payload,
                &["type", "role", "channel", "phase", "id", "turn_id"],
            );
            let slim_obj = slim.as_object_mut()?;
            match payload.get("content") {
                Some(serde_json::Value::Array(parts)) => {
                    let parts = parts
                        .iter()
                        .map(|part| match part.as_object() {
                            Some(fields) => {
                                let mut slim_part = slim_recent_payload(fields, &["type", "text"]);
                                // The attachment reference needs only the MIME and position.
                                if fields.get("type").and_then(serde_json::Value::as_str)
                                    == Some("input_image")
                                {
                                    if let Some((mime, _)) = fields
                                        .get("image_url")
                                        .and_then(serde_json::Value::as_str)
                                        .and_then(image_data_url_mime)
                                    {
                                        slim_part["image_url"] =
                                            format!("data:{mime};base64,").into();
                                    }
                                }
                                slim_part
                            }
                            None => part.clone(),
                        })
                        .collect::<Vec<_>>();
                    slim_obj.insert("content".to_string(), serde_json::Value::Array(parts));
                }
                Some(other) => {
                    slim_obj.insert("content".to_string(), other.clone());
                }
                None => {}
            }
            if let Some(metadata) = payload
                .get("internal_chat_message_metadata_passthrough")
                .and_then(serde_json::Value::as_object)
            {
                let mut slim_metadata = serde_json::Map::new();
                if let Some(kinds) = metadata.get("content_item_kinds") {
                    slim_metadata.insert("content_item_kinds".to_string(), kinds.clone());
                }
                slim_obj.insert(
                    "internal_chat_message_metadata_passthrough".to_string(),
                    serde_json::Value::Object(slim_metadata),
                );
            }
            slim
        }
        (Some("response_item"), Some("function_call_output") | Some("custom_tool_call_output")) => {
            let Some(output) = payload.get("output").and_then(serde_json::Value::as_str) else {
                return None;
            };
            let trimmed = output.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            if !(trimmed.starts_with("<codex_delegation>")
                && trimmed.ends_with("</codex_delegation>"))
            {
                return None;
            }
            slim_recent_payload(payload, &["type", "output", "call_id"])
        }
        _ => return None,
    };
    let mut slim_row = serde_json::Map::new();
    if let Some(value) = record.get("type") {
        slim_row.insert("type".to_string(), value.clone());
    }
    if let Some(value) = record.get("timestamp") {
        slim_row.insert("timestamp".to_string(), value.clone());
    }
    slim_row.insert("payload".to_string(), slim_payload);
    Some(serde_json::Value::Object(slim_row))
}

fn recent_candidates_from_lines<'a>(
    lines: impl Iterator<Item = &'a str>,
) -> Option<Vec<serde_json::Value>> {
    let mut encoded = 2usize;
    let mut candidates = Vec::new();
    for line in lines {
        // The cap is on the original line measured in UTF-16 code units
        // (the previous JS `line.length` check); byte length only gates the
        // count, since UTF-16 units never exceed UTF-8 bytes.
        if line.len() > 256 * 1024 && line.encode_utf16().count() > 256 * 1024 {
            continue;
        }
        // Unparseable lines are skipped, exactly as the previous candidate
        // filter did; the slim row itself is returned without an envelope.
        let Ok(row) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(candidate) = slim_recent_search_row(&row) else {
            continue;
        };
        let cost = serde_json::to_vec(&candidate).ok()?.len() + usize::from(!candidates.is_empty());
        if encoded.saturating_add(cost) > RETURN_LIMIT {
            return None;
        }
        encoded += cost;
        candidates.push(candidate);
    }
    Some(candidates)
}

struct CachedRecentSearch {
    file: String,
    size: u64,
    mtime_ns: u128,
    candidates: Vec<serde_json::Value>,
}

thread_local! {
    static RECENT_SEARCH_CACHE: RefCell<Vec<CachedRecentSearch>> = const { RefCell::new(Vec::new()) };
}

const MAX_RECENT_SEARCH_CACHE: usize = 8;

fn lookup_recent_search_cache(file: &str, size: u64, mtime_ns: u128) -> Option<Vec<serde_json::Value>> {
    RECENT_SEARCH_CACHE.with(|cache| {
        let mut list = cache.borrow_mut();
        let pos = list
            .iter()
            .position(|e| e.file == file && e.size == size && e.mtime_ns == mtime_ns)?;
        let entry = list.remove(pos);
        let out = entry.candidates.clone();
        list.push(entry);
        Some(out)
    })
}

fn store_recent_search_cache(file: &str, size: u64, mtime_ns: u128, candidates: Vec<serde_json::Value>) {
    RECENT_SEARCH_CACHE.with(|cache| {
        let mut list = cache.borrow_mut();
        list.retain(|e| e.file != file);
        list.push(CachedRecentSearch {
            file: file.to_string(),
            size,
            mtime_ns,
            candidates,
        });
        while list.len() > MAX_RECENT_SEARCH_CACHE {
            list.remove(0);
        }
    });
}

fn run_recent_search_zst(file: &str) -> Result<serde_json::Value, String> {
    let handle = File::open(file).map_err(|e| e.to_string())?;
    let meta = handle.metadata().map_err(|e| e.to_string())?;
    let size = meta.len();
    let mtime_ns = file_mtime_ns(&meta);
    if let Some(cached) = lookup_recent_search_cache(file, size, mtime_ns) {
        return Ok(serde_json::Value::Array(cached));
    }

    let tail = crate::rollout_archive::read_tail(handle)?;
    let text = String::from_utf8_lossy(&tail.buffer);
    let Some(candidates) = recent_candidates_from_lines(text.split('\n')) else {
        return Ok(serde_json::Value::Null);
    };
    store_recent_search_cache(file, size, mtime_ns, candidates.clone());
    Ok(serde_json::Value::Array(candidates))
}

pub(super) fn run_recent_search(file: &str) -> Result<serde_json::Value, String> {
    if file.ends_with(".jsonl.zst") {
        return run_recent_search_zst(file);
    }
    let mut handle = File::open(file).map_err(|e| format!("history: open {file}: {e}"))?;
    let size = handle
        .metadata()
        .map_err(|e| format!("history: stat {file}: {e}"))?
        .len();
    let start = size.saturating_sub(2 * 1024 * 1024);
    let length = (size - start) as usize;
    handle
        .seek(SeekFrom::Start(start))
        .map_err(|e| format!("history: seek {file}: {e}"))?;
    let mut buffer = vec![0u8; length];
    let mut read = 0usize;
    while read < length {
        let n = handle
            .read(&mut buffer[read..])
            .map_err(|e| format!("history: read {file}: {e}"))?;
        if n == 0 {
            break;
        }
        read += n;
    }
    buffer.truncate(read);
    // A 2 MiB window can start in the middle of a UTF-8 sequence.
    // Match Buffer.toString before dropping the partial first line.
    let text = String::from_utf8_lossy(&buffer);
    let mut lines = text.split('\n');
    if start > 0 {
        lines.next();
    }
    match recent_candidates_from_lines(lines) {
        Some(candidates) => Ok(serde_json::Value::Array(candidates)),
        None => Ok(serde_json::Value::Null),
    }
}
