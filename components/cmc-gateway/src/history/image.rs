use super::*;

const MAX_EMBEDDED_BASE64_BYTES: usize = 28 * 1024 * 1024;
const MAX_EMBEDDED_RAW_BYTES: usize = 20 * 1024 * 1024;
const MAX_IMAGE_CACHE_ENTRIES: usize = 2;
const MAX_IMAGE_CACHE_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const IMAGE_CACHE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(super) struct RawEmbeddedImage {
    mime: &'static str,
    b64: String,
}

struct CachedImageRow {
    file: String,
    size: u64,
    mtime_ns: u128,
    line: u64,
    bytes: usize,
    cached_at: Instant,
    images: Vec<RawEmbeddedImage>,
}

thread_local! {
    static IMAGE_ROW_CACHE: RefCell<Vec<CachedImageRow>> = const { RefCell::new(Vec::new()) };
}

pub(super) fn file_mtime_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub(super) fn extract_embedded_images_from_raw(raw: &[u8]) -> Option<Vec<RawEmbeddedImage>> {
    let text = String::from_utf8_lossy(raw);
    let Ok(row) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Some(Vec::new());
    };
    if row.get("type").and_then(serde_json::Value::as_str) != Some("response_item") {
        return Some(Vec::new());
    }
    let Some(payload) = row.get("payload").and_then(serde_json::Value::as_object) else {
        return Some(Vec::new());
    };
    if payload.get("type").and_then(serde_json::Value::as_str) != Some("message")
        || payload.get("role").and_then(serde_json::Value::as_str) != Some("user")
    {
        return Some(Vec::new());
    }
    let Some(content) = payload.get("content").and_then(serde_json::Value::as_array) else {
        return Some(Vec::new());
    };
    let kinds = payload
        .get("internal_chat_message_metadata_passthrough")
        .and_then(serde_json::Value::as_object)
        .and_then(|m| m.get("content_item_kinds"))
        .and_then(serde_json::Value::as_array);
    if let Some(ks) = kinds {
        if !ks.is_empty() && (ks.len() != content.len() || !ks.iter().all(serde_json::Value::is_string))
        {
            return Some(Vec::new());
        }
    }
    let mut images = Vec::new();
    for (idx, item) in content.iter().enumerate() {
        let Some(part) = item.as_object() else {
            continue;
        };
        if part.get("type").and_then(serde_json::Value::as_str) != Some("input_image") {
            continue;
        }
        if let Some(ks) = kinds {
            if !ks.is_empty()
                && !ks[idx]
                    .as_str()
                    .is_some_and(|k| k.starts_with("user."))
            {
                continue;
            }
        }
        let Some(url) = part.get("image_url").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some((mime, b64)) = image_data_url_mime(url) else {
            continue;
        };
        images.push(RawEmbeddedImage {
            mime,
            b64: b64.to_owned(),
        });
    }
    Some(images)
}

pub(super) fn cache_image_row(file: &str, size: u64, mtime_ns: u128, line: u64, images: Vec<RawEmbeddedImage>) {
    let bytes: usize = images.iter().map(|img| img.b64.len()).sum();
    if bytes > MAX_IMAGE_CACHE_TOTAL_BYTES {
        return;
    }
    IMAGE_ROW_CACHE.with(|cache| {
        let mut list = cache.borrow_mut();
        list.retain(|e| {
            e.cached_at.elapsed() < IMAGE_CACHE_TTL
                && !(e.file == file && e.line == line)
        });
        list.push(CachedImageRow {
            file: file.to_owned(),
            size,
            mtime_ns,
            line,
            bytes,
            cached_at: Instant::now(),
            images,
        });
        let mut total: usize = list.iter().map(|e| e.bytes).sum();
        while list.len() > MAX_IMAGE_CACHE_ENTRIES
            || (list.len() > 1 && total > MAX_IMAGE_CACHE_TOTAL_BYTES)
        {
            total = total.saturating_sub(list.remove(0).bytes);
        }
    });
}

fn lookup_cached_image(
    file: &str,
    size: u64,
    mtime_ns: u128,
    line: u64,
    image_index: usize,
) -> Option<Option<RawEmbeddedImage>> {
    IMAGE_ROW_CACHE.with(|cache| {
        let mut list = cache.borrow_mut();
        list.retain(|e| e.cached_at.elapsed() < IMAGE_CACHE_TTL);
        let pos = list
            .iter()
            .position(|e| e.file == file && e.size == size && e.mtime_ns == mtime_ns && e.line == line)?;
        let mut entry = list.remove(pos);
        entry.cached_at = Instant::now();
        let target = entry.images.get(image_index).cloned();
        list.push(entry);
        Some(target)
    })
}

pub(super) fn strip_embedded_images(line: &str) -> Cow<'_, str> {
    #[derive(serde::Deserialize)]
    struct Row<'a> {
        r#type: &'a str,
        #[serde(borrow)]
        payload: Payload<'a>,
    }
    #[derive(serde::Deserialize)]
    struct Payload<'a> {
        r#type: &'a str,
        role: &'a str,
        #[serde(borrow)]
        content: Vec<Part<'a>>,
    }
    #[derive(serde::Deserialize)]
    struct Part<'a> {
        r#type: &'a str,
        #[serde(borrow)]
        image_url: Option<&'a str>,
    }

    let Ok(row) = serde_json::from_str::<Row>(line) else {
        return Cow::Borrowed(line);
    };
    if row.r#type != "response_item"
        || row.payload.r#type != "message"
        || row.payload.role != "user"
    {
        return Cow::Borrowed(line);
    }
    let mut compact = String::new();
    let mut cursor = 0usize;
    for part in row.payload.content {
        let Some(url) = part.image_url else { continue };
        if part.r#type != "input_image" || !url.starts_with("data:image/") {
            continue;
        }
        let Some((prefix, body)) = url.split_once(',') else {
            continue;
        };
        if !prefix.ends_with(";base64") || body.len() < 256 {
            continue;
        }
        // serde_json only produces borrowed &str spans from inside `line`.
        let base = line.as_ptr() as usize;
        let ptr = body.as_ptr() as usize;
        if ptr < base {
            return Cow::Borrowed(line);
        }
        let start = ptr - base;
        let end = start + body.len();
        if start < cursor || end > line.len() {
            return Cow::Borrowed(line);
        }
        compact.push_str(&line[cursor..start]);
        cursor = end;
    }
    if cursor == 0 {
        return Cow::Borrowed(line);
    }
    compact.push_str(&line[cursor..]);
    Cow::Owned(compact)
}

pub(super) fn image_data_url_mime(url: &str) -> Option<(&'static str, &str)> {
    for (prefix, mime) in [
        ("data:image/png;base64,", "image/png"),
        ("data:image/jpeg;base64,", "image/jpeg"),
        ("data:image/webp;base64,", "image/webp"),
        ("data:image/gif;base64,", "image/gif"),
    ] {
        if let Some(rest) = url.strip_prefix(prefix) {
            return Some((mime, rest));
        }
    }
    None
}

pub(super) fn run_image_inner(
    input: &serde_json::Value,
    file: &str,
    mut emit: Option<&mut dyn FnMut(serde_json::Value) -> Result<(), String>>,
) -> Result<serde_json::Value, String> {
    use base64::Engine;
    let Some(line_no) = input
        .get("line")
        .and_then(serde_json::Value::as_u64)
        .filter(|&v| v >= 1)
    else {
        return err("history: input.line must be a positive integer".to_string());
    };
    let Some(image_index) = input
        .get("imageIndex")
        .and_then(serde_json::Value::as_u64)
        .map(|v| v as usize)
    else {
        return err("history: input.imageIndex must be a non-negative integer".to_string());
    };
    let from_offset = input
        .get("fromOffset")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let from_line = input
        .get("fromLine")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let max_line_bytes = input
        .get("maxLineBytes")
        .and_then(serde_json::Value::as_u64)
        .filter(|&v| v > 0)
        .map(|v| v.min(usize::MAX as u64) as usize)
        .unwrap_or(DEFAULT_MAX_LINE_BYTES);

    let meta = fs::metadata(file).map_err(|e| format!("history: stat {file}: {e}"))?;
    let size = meta.len();
    let mtime_ns = file_mtime_ns(&meta);

    let target_opt = if let Some(cached) = lookup_cached_image(file, size, mtime_ns, line_no, image_index) {
        cached
    } else {
        let mut wanted = HashSet::with_capacity(1);
        wanted.insert(line_no);
        let (lines, scanned_size, scanned_mtime_ns) = match scan_file_lines(file, &wanted, line_no, from_offset, from_line, max_line_bytes)? {
            ScanOutcome::TooLarge => return Ok(serde_json::json!({ "error": "line_too_large" })),
            ScanOutcome::Uncertain => return Ok(serde_json::Value::Null),
            ScanOutcome::Ok { lines, size, mtime_ns, .. } => (lines, size, mtime_ns),
        };
        let Some((_, raw)) = lines.into_iter().next() else {
            return Ok(serde_json::json!({ "found": false }));
        };
        let Some(extracted) = extract_embedded_images_from_raw(&raw) else {
            return Ok(serde_json::Value::Null);
        };
        let target = extracted.get(image_index).cloned();
        if !extracted.is_empty() {
            cache_image_row(file, scanned_size, scanned_mtime_ns, line_no, extracted);
        }
        target
    };

    let Some(target) = target_opt else {
        return Ok(serde_json::json!({ "found": true, "image": null }));
    };
    let mime = target.mime;
    let b64 = target.b64.as_str();
    if b64.is_empty()
        || b64.len() > MAX_EMBEDDED_BASE64_BYTES
        || !b64
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return Ok(serde_json::json!({ "found": true, "image": null }));
    }
    // Historical data URLs may omit padding. Keep the alphabet and decoded
    // size checks, and skip invalid images without failing the whole message.
    let decoder = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let Ok(bytes) = decoder.decode(b64.trim_end_matches('=')) else {
        return Ok(serde_json::json!({ "found": true, "image": null }));
    };
    if bytes.is_empty() || bytes.len() > MAX_EMBEDDED_RAW_BYTES {
        return Ok(serde_json::json!({ "found": true, "image": null }));
    }
    if let Some(sink) = emit.as_deref_mut() {
        // Stream via write_row_chunks so 12-20MB images split cleanly across
        // UTF-8-safe rowPart frames instead of falling back to full-line IPC.
        sink(serde_json::json!({
            "mime": mime,
            "data": b64,
        }))?;
        return Ok(serde_json::json!({
            "found": true,
            "streamed": true,
        }));
    }
    if b64.len() + 256 > RETURN_LIMIT {
        return Ok(serde_json::Value::Null);
    }
    Ok(serde_json::json!({
        "found": true,
        "image": {
            "mime": mime,
            "data": b64,
        },
    }))
}

pub(super) fn run_image(input: &serde_json::Value, file: &str) -> Result<serde_json::Value, String> {
    run_image_inner(input, file, None)
}
