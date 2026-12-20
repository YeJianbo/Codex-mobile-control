//! Compressed Codex rollout archive readers backed by the shared frame loop.

use serde_json::{json, Value};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};

const CONTENT_MAGIC: u32 = 0xfd2f_b528;
const READ_CHUNK: usize = 256 * 1024;
const TAIL_LIMIT: usize = 4 * 1024 * 1024;

pub(crate) enum FrameDecode {
    Complete { standard: bool },
    Invalid,
}

/// Decode standard, concatenated and skippable zstd frames from `handle`.
/// `on_chunk` returns `false` to stop cleanly after the caller has enough data.
pub(crate) fn decode_file(
    handle: File,
    on_chunk: &mut dyn FnMut(&[u8]) -> Result<bool, String>,
) -> Result<FrameDecode, String> {
    let mut input = BufReader::with_capacity(zstd::zstd_safe::DCtx::in_size(), handle);
    let mut standard = false;
    let mut chunk = vec![0u8; READ_CHUNK];
    loop {
        match input.fill_buf() {
            Ok(bytes) if bytes.is_empty() => break,
            Ok(_) => {}
            Err(_) => return Ok(FrameDecode::Invalid),
        }
        let mut magic = [0u8; 4];
        if input.read_exact(&mut magic).is_err() {
            return Ok(FrameDecode::Invalid);
        }
        standard |= u32::from_le_bytes(magic) == CONTENT_MAGIC;
        let source = magic.as_slice().chain(&mut input);
        let mut decoder = match zstd::Decoder::with_buffer(source) {
            Ok(decoder) => decoder.single_frame(),
            Err(_) => return Ok(FrameDecode::Invalid),
        };
        loop {
            let n = match decoder.read(&mut chunk) {
                Ok(n) => n,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Ok(FrameDecode::Invalid),
            };
            if n == 0 {
                break;
            }
            if !on_chunk(&chunk[..n])? {
                return Ok(FrameDecode::Complete { standard });
            }
        }
    }
    Ok(FrameDecode::Complete { standard })
}

pub(crate) struct ArchiveTail {
    pub buffer: Vec<u8>,
    pub start_line: u64,
    pub total_lines: u64,
    pub truncated: bool,
}

/// Retain the last 4 MiB, drop a leading
/// partial line when truncated, and keep any trailing line without a newline.
pub(crate) fn read_tail(file: File) -> Result<ArchiveTail, String> {
    let mut ring = vec![0u8; TAIL_LIMIT];
    let mut write = 0usize;
    let mut bytes = 0u64;
    let mut total_lines = 0u64;
    let outcome = decode_file(file, &mut |chunk| {
        bytes = bytes.saturating_add(chunk.len() as u64);
        total_lines =
            total_lines.saturating_add(memchr::memchr_iter(b'\n', chunk).count() as u64);
        let mut rest = chunk;
        while !rest.is_empty() {
            let take = rest.len().min(TAIL_LIMIT - write);
            ring[write..write + take].copy_from_slice(&rest[..take]);
            write = (write + take) % TAIL_LIMIT;
            rest = &rest[take..];
        }
        Ok(true)
    })?;
    match outcome {
        FrameDecode::Complete { standard: true } => {}
        _ => return Err("rollout_archive: invalid compressed archive".to_string()),
    }
    let retained_bytes = bytes.min(TAIL_LIMIT as u64) as usize;
    let mut buffer = ring;
    buffer.truncate(retained_bytes);
    if retained_bytes == TAIL_LIMIT {
        buffer.rotate_left(write);
    }
    let truncated = bytes > buffer.len() as u64;
    if truncated {
        match memchr::memchr(b'\n', &buffer) {
            Some(at) => drop(buffer.drain(..=at)),
            None => buffer.clear(),
        };
    }
    let retained = memchr::memchr_iter(b'\n', &buffer).count() as u64;
    let start_line = total_lines.saturating_sub(retained);
    Ok(ArchiveTail {
        buffer,
        start_line,
        total_lines,
        truncated,
    })
}

fn archive_event_candidate(line: &[u8]) -> bool {
    if line.iter().all(|byte| byte.is_ascii_whitespace()) {
        return false;
    }
    if crate::history::is_candidate(line) {
        return true;
    }
    let header = &line[..line.len().min(400)];
    let event_msg = crate::history::contains_key_value(header, b"\"type\"", b"event_msg");
    // TS completion matching uses 400 UTF-16 units: a long non-ASCII field can
    // push contextCompaction past byte 400 while still inside that window.
    // Keep only event_msg bookkeeping lines in this case, not other large rows.
    if event_msg && header.iter().any(|byte| !byte.is_ascii()) {
        return true;
    }
    event_msg
        && crate::history::contains_key_value(header, b"\"type\"", b"item_completed")
        && crate::history::contains_key_value(header, b"\"type\"", b"contextCompaction")
}

fn run_events(
    file: &str,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let handle = File::open(file).map_err(|e| format!("rollout_archive: open {file}: {e}"))?;
    let tail = read_tail(handle)?;
    let mut line_no = tail.start_line;
    let mut begin = 0usize;
    for nl in memchr::memchr_iter(b'\n', &tail.buffer) {
        let line = &tail.buffer[begin..nl];
        line_no += 1;
        begin = nl + 1;
        if archive_event_candidate(line) {
            emit(json!({
                "line": line_no,
                "text": String::from_utf8_lossy(line).into_owned(),
            }))?;
        }
    }
    Ok(json!({
        "startLine": tail.start_line,
        "totalLines": tail.total_lines,
        "truncated": tail.truncated,
    }))
}

fn append_selected(part: &[u8], buffer: &mut Vec<u8>, max_line_bytes: usize) -> bool {
    if buffer.len().saturating_add(part.len()) > max_line_bytes {
        return false;
    }
    buffer.extend_from_slice(part);
    true
}

/// Read line 1 with the metadata cap and stop decoding as soon as its newline
/// is seen, so metadata probes never expand the rest of a compressed rollout.
pub(crate) fn read_first_line(
    file: File,
    max_line_bytes: usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut buffer = Vec::new();
    let mut too_large = false;
    let mut found = false;
    let outcome = decode_file(file, &mut |chunk| {
        if let Some(nl) = memchr::memchr(b'\n', chunk) {
            if !append_selected(&chunk[..nl], &mut buffer, max_line_bytes) {
                too_large = true;
                return Ok(false);
            }
            found = true;
            return Ok(false);
        }
        if !append_selected(chunk, &mut buffer, max_line_bytes) {
            too_large = true;
            return Ok(false);
        }
        Ok(true)
    })?;
    if too_large {
        return Err("rollout_archive: line too large".to_string());
    }
    match outcome {
        FrameDecode::Complete { standard: true } => {}
        _ => return Err("rollout_archive: invalid compressed archive".to_string()),
    }
    if found || !buffer.is_empty() {
        Ok(Some(buffer))
    } else {
        Ok(None)
    }
}

pub fn run(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "rollout_archive: input.file must be a non-empty string".to_string())?;
    match input.get("kind").and_then(Value::as_str) {
        Some("archive_events") => run_events(file, emit),
        _ => Err("rollout_archive: input.kind must be archive_events".to_string()),
    }
}
