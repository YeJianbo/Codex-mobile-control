use super::*;
use super::scan::{contains, encoded_len, first_line_start, forward_candidate_text, is_candidate, read_range};

// Turn probes only need the data-URL prefix for image-only user prompts.
// Borrow the exact unescaped URL spans so quoted examples, provenance, field
// order and the 400-byte classifier header stay intact. Full history and the
// image endpoint always read the original bytes.
fn probe_user_line(line: &str) -> Cow<'_, str> {
    #[derive(serde::Deserialize)]
    struct Message<'a> {
        #[serde(borrow)]
        payload: Payload<'a>,
    }
    #[derive(serde::Deserialize)]
    struct Payload<'a> {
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

    let Ok(row) = serde_json::from_str::<Message>(line) else {
        return Cow::Borrowed(line);
    };
    if row.payload.role != "user" {
        return Cow::Borrowed(line);
    }
    let mut compact = String::new();
    let mut cursor = 0;
    for part in row.payload.content {
        let Some(url) = part.image_url else { continue };
        if part.r#type != "input_image" || !url.starts_with("data:image/") {
            continue;
        }
        let Some((prefix, body)) = url.split_once(',') else {
            continue;
        };
        if !prefix.ends_with(";base64") || body.len() < 4096 {
            continue;
        }
        // serde_json can only produce this borrowed &str from the input.
        let start = body.as_ptr() as usize - line.as_ptr() as usize;
        compact.push_str(&line[cursor..line.ceil_char_boundary(start.max(400))]);
        cursor = start + body.len();
    }
    if cursor == 0 {
        return Cow::Borrowed(line);
    }
    compact.push_str(&line[cursor..]);
    Cow::Owned(compact)
}

enum TurnClass {
    Skip,
    Flag(&'static str),
    Text,
}

// User visibility has one owner: the timeline converter. Only classify structural rows here.
fn classify_turn_line(line: &[u8]) -> TurnClass {
    let header = &line[..line.len().min(400)];
    let selected = LIFECYCLE_QUOTED.iter().any(|needle| contains(header, needle))
        || contains_key_value(header, b"\"role\"", b"user")
        || contains_key_value(header, b"\"type\"", b"user_message")
        || (contains_key_value(header, b"\"type\"", b"response_item")
            && contains_key_value(header, b"\"type\"", b"message"));
    if !selected {
        return TurnClass::Skip;
    }
    let Ok(row) = serde_json::from_slice::<serde_json::Value>(line) else {
        return TurnClass::Text;
    };
    let Some(obj) = row.as_object() else {
        return TurnClass::Text;
    };
    let Some(payload) = obj.get("payload") else {
        return TurnClass::Text;
    };
    let Some(payload_obj) = payload.as_object() else {
        return TurnClass::Text;
    };
    let rtype = obj.get("type").and_then(|v| v.as_str());
    let ptype = payload_obj.get("type").and_then(|v| v.as_str());
    match (rtype, ptype) {
        (Some("event_msg"), Some("task_started" | "task_complete" | "task_completed" | "turn_aborted")) => {
            TurnClass::Flag("L")
        }
        (Some("response_item"), Some("message"))
            if payload_obj.get("role").and_then(|v| v.as_str()) != Some("user") =>
        {
            TurnClass::Flag("A")
        }
        _ => TurnClass::Text,
    }
}

enum ProbeRow {
    Flag(&'static str),
    Text(String),
}

enum LineOutcome {
    Proceed,
    /// Stop the page; the current line was not pushed.
    StopBefore {
        resume: u64,
    },
    /// Stop the page; the current line was pushed.
    StopAfter {
        line_start: u64,
    },
    Uncertain,
}

struct Page {
    candidates: Vec<(u64, ProbeRow)>,
    next_before: u64,
    exhausted: bool,
    uncertain: bool,
}

fn probe(
    handle: &mut File,
    file: &str,
    size: u64,
    floor: u64,
    before: u64,
    max_candidates: usize,
    by_turn: bool,
    streaming: bool,
) -> Result<Page, String> {
    let mut encoded = 2usize;
    let candidates = Vec::new();

    // The trailing empty segment after a final `\n` is not a line.
    let mut effective_end = before;
    let mut trailing_newline = false;
    if before == size && size > 0 {
        let last = read_range(handle, file, size - 1, 1)?;
        if last[0] == b'\n' {
            effective_end = size - 1;
            trailing_newline = true;
        }
    }
    // Lines reaching the frontier are terminated unless the file ends
    // without a newline; resumed pages always end at a line boundary.
    let frontier_terminated = trailing_newline || before < size;
    if effective_end <= floor {
        return Ok(Page {
            candidates,
            next_before: floor,
            exhausted: true,
            uncertain: false,
        });
    }

    let handle_line = |line: &[u8],
                       line_start: u64,
                       line_end: u64,
                       candidates: &mut Vec<(u64, ProbeRow)>,
                       encoded: &mut usize|
     -> LineOutcome {
        let header = &line[..line.len().min(400)];
        if by_turn {
            match classify_turn_line(line) {
                TurnClass::Skip => return LineOutcome::Proceed,
                TurnClass::Flag(flag) => {
                    let cost = 24usize;
                    if *encoded + cost > RETURN_LIMIT && !(streaming && candidates.is_empty()) {
                        return if candidates.is_empty() {
                            LineOutcome::Uncertain
                        } else {
                            LineOutcome::StopBefore { resume: line_end }
                        };
                    }
                    *encoded += cost;
                    candidates.push((line_start, ProbeRow::Flag(flag)));
                    return if candidates.len() >= max_candidates || *encoded >= RETURN_LIMIT {
                        LineOutcome::StopAfter { line_start }
                    } else {
                        LineOutcome::Proceed
                    };
                }
                TurnClass::Text => {}
            }
        }
        let line = if by_turn {
            if LIFECYCLE_QUOTED
                .iter()
                .any(|needle| contains(header, needle))
                || contains_key_value(header, b"\"role\"", b"user")
                || contains_key_value(header, b"\"type\"", b"user_message")
            {
                line
            } else if contains_key_value(header, b"\"type\"", b"response_item")
                && contains_key_value(header, b"\"type\"", b"message")
            {
                // Only hasResponse matters for an assistant message.
                br#"{"type":"response_item","payload":{"type":"message"}}"#
            } else {
                return LineOutcome::Proceed;
            }
        } else {
            line
        };
        if !by_turn && !is_candidate(line) {
            return LineOutcome::Proceed;
        }
        let decoded = String::from_utf8_lossy(line);
        let text = if !by_turn && line.len() > 4096 {
            match forward_candidate_text(line) {
                Some(text) => Cow::Owned(text),
                None => return LineOutcome::Proceed,
            }
        } else if by_turn && line.len() > 4096 && contains(line, b"data:image/") {
            probe_user_line(&decoded)
        } else {
            decoded
        };
        let cost = encoded_len(text.as_bytes());
        // A single large candidate must advance the cursor. The row writer
        // splits it at UTF-8 boundaries. Other pages retain the byte budget.
        if *encoded + cost > RETURN_LIMIT && !(streaming && candidates.is_empty()) {
            return if candidates.is_empty() {
                LineOutcome::Uncertain
            } else {
                LineOutcome::StopBefore { resume: line_end }
            };
        }
        *encoded += cost;
        candidates.push((line_start, ProbeRow::Text(text.into_owned())));
        if candidates.len() >= max_candidates || *encoded >= RETURN_LIMIT {
            LineOutcome::StopAfter { line_start }
        } else {
            LineOutcome::Proceed
        }
    };

    let mut page = Page {
        candidates: Vec::new(),
        next_before: floor,
        exhausted: true,
        uncertain: false,
    };
    let mut pieces: Vec<Vec<u8>> = Vec::new();
    let mut pos = effective_end;
    let mut scratch = vec![0; BLOCK.min(pos - floor) as usize];
    'blocks: while pos > floor {
        let block_start = pos.saturating_sub(BLOCK).max(floor);
        let block = &mut scratch[..(pos - block_start) as usize];
        handle
            .seek(SeekFrom::Start(block_start))
            .and_then(|_| handle.read_exact(block))
            .map_err(|e| format!("history: read {file}: {e}"))?;
        let mut seg_end = block.len();
        loop {
            match memchr::memrchr(b'\n', &block[..seg_end]) {
                Some(newline) => {
                    let line_start = block_start + newline as u64 + 1;
                    let terminated = seg_end < block.len() || frontier_terminated;
                    let outcome = if pieces.is_empty() {
                        let line_end =
                            line_start + (seg_end - newline - 1) as u64 + terminated as u64;
                        handle_line(
                            &block[newline + 1..seg_end],
                            line_start,
                            line_end,
                            &mut page.candidates,
                            &mut encoded,
                        )
                    } else {
                        let mut assembled = Vec::with_capacity(
                            seg_end - newline - 1 + pieces.iter().map(Vec::len).sum::<usize>(),
                        );
                        assembled.extend_from_slice(&block[newline + 1..seg_end]);
                        for piece in pieces.iter().rev() {
                            assembled.extend_from_slice(piece);
                        }
                        let line_end = line_start + assembled.len() as u64 + terminated as u64;
                        handle_line(
                            &assembled,
                            line_start,
                            line_end,
                            &mut page.candidates,
                            &mut encoded,
                        )
                    };
                    pieces.clear();
                    seg_end = newline;
                    match outcome {
                        LineOutcome::Proceed => {}
                        LineOutcome::StopBefore { resume } => {
                            page.next_before = resume;
                            page.exhausted = resume <= floor;
                            break 'blocks;
                        }
                        LineOutcome::StopAfter { line_start } => {
                            page.next_before = line_start;
                            page.exhausted = line_start <= floor;
                            break 'blocks;
                        }
                        LineOutcome::Uncertain => {
                            page.uncertain = true;
                            break 'blocks;
                        }
                    }
                    if seg_end == 0 {
                        break;
                    }
                }
                None => {
                    if block_start == floor {
                        // Head line of the window, starting exactly at floor.
                        let line_start = floor;
                        let terminated = seg_end < block.len() || frontier_terminated;
                        let outcome = if pieces.is_empty() {
                            let line_end = line_start + seg_end as u64 + terminated as u64;
                            handle_line(
                                &block[..seg_end],
                                line_start,
                                line_end,
                                &mut page.candidates,
                                &mut encoded,
                            )
                        } else {
                            let mut assembled = Vec::new();
                            assembled.extend_from_slice(&block[..seg_end]);
                            for piece in pieces.iter().rev() {
                                assembled.extend_from_slice(piece);
                            }
                            let line_end = line_start + assembled.len() as u64 + terminated as u64;
                            handle_line(
                                &assembled,
                                line_start,
                                line_end,
                                &mut page.candidates,
                                &mut encoded,
                            )
                        };
                        match outcome {
                            LineOutcome::Proceed | LineOutcome::StopAfter { .. } => {
                                page.next_before = floor;
                                page.exhausted = true;
                            }
                            LineOutcome::StopBefore { resume } => {
                                page.next_before = resume;
                                page.exhausted = false;
                            }
                            LineOutcome::Uncertain => page.uncertain = true,
                        }
                        break 'blocks;
                    }
                    pieces.push(block[..seg_end].to_vec());
                    break;
                }
            }
        }
        pos = block_start;
        if pos == floor {
            page.next_before = floor;
            page.exhausted = true;
            break;
        }
    }
    Ok(page)
}

pub(super) fn run_probe(
    input: &serde_json::Value,
    file: &str,
    mut emit: Option<&mut dyn FnMut(serde_json::Value) -> Result<(), String>>,
) -> Result<serde_json::Value, String> {
    let mut handle = File::open(file).map_err(|e| format!("history: open {file}: {e}"))?;
    let available = handle
        .metadata()
        .map_err(|e| format!("history: stat {file}: {e}"))?
        .len();
    // Every page belongs to the size observed by the caller. Appends are
    // consumed on its next incremental read, not midway through this scan.
    let size = input["size"].as_u64().unwrap_or(available);
    if size > available {
        return err("history: rollout truncated during probe".to_string());
    }
    let from = input
        .get("from")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let before = input
        .get("before")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(size);
    if from > size || before > size {
        return err("history: probe range outside file".to_string());
    }
    let max_candidates = input
        .get("maxCandidates")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(DEFAULT_MAX_CANDIDATES)
        .clamp(1, 1_000_000) as usize;
    let floor = first_line_start(&mut handle, file, size, from)?;
    let page = probe(
        &mut handle,
        file,
        size,
        floor,
        before,
        max_candidates,
        input["byTurn"] == true,
        emit.is_some(),
    )?;
    if page.uncertain {
        return Ok(serde_json::Value::Null);
    }
    let mut candidates = Vec::new();
    for (offset, row_data) in page.candidates {
        let mut row = serde_json::json!({"o": offset});
        match row_data {
            ProbeRow::Flag(flag) => row["k"] = serde_json::Value::String(flag.to_string()),
            ProbeRow::Text(text) => row["t"] = serde_json::Value::String(text),
        }
        if let Some(sink) = emit.as_deref_mut() {
            sink(row)?;
        } else {
            candidates.push(row);
        }
    }
    Ok(serde_json::json!({
        "size": size,
        "firstLineStart": floor,
        "candidates": candidates,
        "nextBefore": page.next_before,
        "exhausted": page.exhausted,
    }))
}

pub(super) fn run_prefix(
    input: &serde_json::Value,
    file: &str,
    mut emit: Option<&mut dyn FnMut(serde_json::Value) -> Result<(), String>>,
) -> Result<serde_json::Value, String> {
    let mut handle = File::open(file).map_err(|e| format!("history: open {file}: {e}"))?;
    let size = handle
        .metadata()
        .map_err(|e| format!("history: stat {file}: {e}"))?
        .len();
    let Some(end) = input.get("end").and_then(serde_json::Value::as_u64) else {
        return err("history: input.end is required".to_string());
    };
    let from = input["from"].as_u64().unwrap_or(0);
    if from > end || end > size {
        return err("history: prefix end outside file".to_string());
    }
    let find_lifecycle = input
        .get("findLifecycle")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);

    let mut line_count: u64 = 0;
    let mut candidates = Vec::new();
    let mut encoded = 24usize;
    let mut current: Vec<u8> = Vec::new();
    let mut current_len: u64 = 0;
    let mut current_long = false;

    handle
        .seek(SeekFrom::Start(from))
        .map_err(|e| format!("history: seek {file}: {e}"))?;
    let mut checkpoints = Vec::new();
    let mut last_checkpoint = from;
    let mut remaining = end - from;
    let mut buffer = vec![0u8; BLOCK as usize];
    while remaining > 0 {
        // Count physical newlines, including inside a multi-block record.
        // Publish offsets only after this entire prefix has been read.
        let offset = end - remaining;
        if offset - last_checkpoint >= OFFSET_INDEX_STRIDE {
            checkpoints.push((offset, line_count));
            last_checkpoint = offset;
        }
        let len = BLOCK.min(remaining) as usize;
        handle
            .read_exact(&mut buffer[..len])
            .map_err(|e| format!("history: read {file}: {e}"))?;
        remaining -= len as u64;
        let chunk = &buffer[..len];
        if !find_lifecycle {
            line_count += memchr::memchr_iter(b'\n', chunk).count() as u64;
            continue;
        }
        let mut begin = 0usize;
        for p in memchr::memchr_iter(b'\n', chunk) {
            let segment = &chunk[begin..p];
            current_len += segment.len() as u64;
            if !current_long && current_len < 16384 {
                current.extend_from_slice(segment);
            } else {
                current_long = true;
                current.clear();
            }
            line_count += 1;
            if !current_long
                && LIFECYCLE_QUOTED
                    .iter()
                    .any(|needle| contains(&current, needle))
            {
                let text = String::from_utf8_lossy(&current);
                let row = serde_json::json!({"line": line_count, "text": text});
                if let Some(sink) = emit.as_deref_mut() {
                    sink(row)?;
                } else {
                    encoded += encoded_len(text.as_bytes());
                    if encoded > RETURN_LIMIT {
                        return Ok(serde_json::Value::Null);
                    }
                    candidates.push(row);
                }
            }
            current.clear();
            current_len = 0;
            current_long = false;
            begin = p + 1;
        }
        let segment = &chunk[begin..];
        current_len += segment.len() as u64;
        if !current_long && current_len < 16384 {
            current.extend_from_slice(segment);
        } else {
            current_long = true;
            current.clear();
        }
    }

    Ok(serde_json::json!({
        "line": line_count,
        "checkpoints": checkpoints,
        "candidates": candidates,
    }))
}

pub(super) fn run_forward(
    input: &serde_json::Value,
    file: &str,
    mut emit: Option<&mut dyn FnMut(serde_json::Value) -> Result<(), String>>,
) -> Result<serde_json::Value, String> {
    let mut handle = File::open(file).map_err(|e| format!("history: open {file}: {e}"))?;
    let available = handle
        .metadata()
        .map_err(|e| format!("history: stat {file}: {e}"))?
        .len();
    // The caller fixed the snapshot size; appends beyond it are consumed
    // by its next incremental read, and a shrink below it is a failure.
    let size = input["size"].as_u64().unwrap_or(available);
    if size > available {
        return err("history: rollout truncated during forward read".to_string());
    }
    let Some(end) = input.get("end").and_then(serde_json::Value::as_u64) else {
        return err("history: input.end is required".to_string());
    };
    let start = input["start"].as_u64().unwrap_or(0);
    if start > end || end > size {
        return err("history: forward range outside snapshot".to_string());
    }
    let mut line_count = input["baseLine"].as_u64().unwrap_or(0);
    handle
        .seek(SeekFrom::Start(start))
        .map_err(|e| format!("history: seek {file}: {e}"))?;
    let mut candidates = Vec::new();
    // One physical line at a time: bytes accumulate across blocks (never
    // decoded mid-character) and clear at each newline, so completed
    // multi-byte and multi-block lines arrive intact.
    let mut current: Vec<u8> = Vec::new();
    let mut line_start = start;
    let mut remaining = end - start;
    let mut buffer = vec![0u8; BLOCK as usize];
    while remaining > 0 {
        let len = BLOCK.min(remaining) as usize;
        handle
            .read_exact(&mut buffer[..len])
            .map_err(|e| format!("history: read {file}: {e}"))?;
        remaining -= len as u64;
        let chunk = &buffer[..len];
        let mut begin = 0usize;
        for nl in memchr::memchr_iter(b'\n', chunk) {
            current.extend_from_slice(&chunk[begin..nl]);
            line_count += 1;
            if let Some(text) = forward_candidate_text(&current) {
                let row = serde_json::json!({"line": line_count, "text": text});
                if let Some(sink) = emit.as_deref_mut() {
                    sink(row)?;
                } else {
                    candidates.push(row);
                }
            }
            current.clear();
            begin = nl + 1;
            line_start = end - remaining - (chunk.len() - begin) as u64;
        }
        current.extend_from_slice(&chunk[begin..]);
    }
    let tail_start = if current.is_empty() { end } else { line_start };
    if !current.is_empty() {
        if let Some(text) = forward_candidate_text(&current) {
            let row = serde_json::json!({"line": line_count + 1, "text": text, "incomplete": true});
            if let Some(sink) = emit.as_deref_mut() {
                sink(row)?;
            } else {
                candidates.push(row);
            }
        }
    }
    Ok(serde_json::json!({
        "line": line_count,
        "tailStart": tail_start,
        "candidates": candidates,
        "size": size,
    }))
}
