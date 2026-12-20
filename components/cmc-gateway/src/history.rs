//! Cold-start scan for large Codex rollouts, backing
//! `readHistoryFileExclusive` in `codexSessions.ts`.
//!
//! Protocol (op `history`, input is the params object itself):
//! - `{kind:"probe", file, from, before?, maxCandidates?}` returns
//!   `{size, firstLineStart, candidates:[{offset,text}], nextBefore,
//!   exhausted}`: raw candidate lines newest-first from the byte window
//!   `[from, before)`, paged by `nextBefore`. The first line of the window
//!   (before its first `\n`) is discarded, mirroring the TypeScript probe.
//! - `{kind:"prefix", file, end, findLifecycle}` returns
//!   `{line, candidates:[{line,text}]}`: the number of `\n` in `[0, end)`
//!   and, when requested, lifecycle candidate lines shorter than 16384
//!   bytes in forward order.
//! - `{kind:"recent_search", file}` returns slim candidate rows directly
//!   from the final 2 MiB of an ordinary rollout, or from the validated
//!   4 MiB ring tail of a `.jsonl.zst` rollout (all concatenated frames),
//!   in file order. Lines serde cannot parse are skipped, as before. The
//!   256 KiB line cap is measured on the original line in UTF-16 code
//!   units, matching the previous JS `line.length` check. An uncertain
//!   response is a read failure.
//! - Streaming probes return candidates in row frames before the final header.
//!   Prefix rows are emitted as they are found. Failed reads return no page.
//! - `{kind:"forward", file, start, end, size, baseLine}` streams candidate
//!   lines (plus physical line numbers) from the byte range `[start, end)`
//!   of the caller's fixed snapshot; `start` is a line start (the caller
//!   re-reads an incomplete tail from its original line start by bytes).
//!   The final unterminated segment, if a candidate, is emitted last with
//!   `incomplete:true`. Final header: `{line, tailStart, candidates:[]}`
//!   where `line` counts completed lines and `tailStart` is where the
//!   incomplete segment begins (`end` when there is none).
//!
//! Event classification stays in TypeScript exactly as before: Rust only
//! picks candidate lines (not matches of `ignoredHistoryLine`, or header
//! relevant) and counts bytes/newlines. Lines spanning blocks are kept as
//! fragments so a huge line is assembled once, never re-concatenated.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[path = "history/scan.rs"]
mod scan;
#[path = "history/probe.rs"]
mod probe;
#[path = "history/image.rs"]
mod image;
#[path = "history/recent.rs"]
mod recent;

use self::{image::*, probe::*, recent::*};
use scan::{contains, encoded_len};
pub(crate) use scan::{contains_key_value, is_candidate};

const BLOCK: u64 = 1024 * 1024;
const DEFAULT_MAX_CANDIDATES: u64 = 8192;
/// Stay below the 16MB per-response IPC cap with room for JSON escaping.
const RETURN_LIMIT: usize = 16 * 1024 * 1024 - 64 * 1024;
const LIFECYCLE_QUOTED: &[&[u8]] = &[
    b"\"task_started\"",
    b"\"task_complete\"",
    b"\"task_completed\"",
    b"\"turn_aborted\"",
];

fn err<T>(message: String) -> Result<T, String> {
    Err(message)
}

const DEFAULT_MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const OFFSET_INDEX_STRIDE: u64 = 8 * 1024 * 1024;
const STREAM_READ_BYTES: usize = 256 * 1024;

enum ScanOutcome {
    Ok {
        lines: Vec<(u64, Vec<u8>)>,
        checkpoints: Vec<(u64, u64)>,
        size: u64,
        mtime_ns: u128,
    },
    TooLarge,
    Uncertain,
}

fn scan_target_lines(
    reader: &mut impl Read,
    wanted: &HashSet<u64>,
    last_line: u64,
    start_offset: u64,
    start_line: u64,
    max_line_bytes: usize,
    record_checkpoints: bool,
    file_size: u64,
    mtime_ns: u128,
) -> ScanOutcome {
    let mut current = start_line;
    let mut position = start_offset;
    let mut last_checkpoint = start_offset;
    let mut checkpoints = Vec::new();
    let mut found: Vec<(u64, Vec<u8>)> = Vec::with_capacity(wanted.len());
    let mut current_buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; STREAM_READ_BYTES];

    loop {
        let n = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return ScanOutcome::Uncertain,
        };
        let slice = &chunk[..n];
        let mut begin = 0usize;
        let mut done = false;
        for nl in memchr::memchr_iter(b'\n', slice) {
            let line_no = current + 1;
            if wanted.contains(&line_no) {
                let seg = &slice[begin..nl];
                if current_buf.len().saturating_add(seg.len()) > max_line_bytes {
                    return ScanOutcome::TooLarge;
                }
                current_buf.extend_from_slice(seg);
                found.push((line_no, std::mem::take(&mut current_buf)));
            }
            current = line_no;
            begin = nl + 1;
            if current >= last_line {
                done = true;
                break;
            }
        }
        if done {
            break;
        }
        if wanted.contains(&(current + 1)) {
            let seg = &slice[begin..];
            if current_buf.len().saturating_add(seg.len()) > max_line_bytes {
                return ScanOutcome::TooLarge;
            }
            current_buf.extend_from_slice(seg);
        }
        position += n as u64;
        if record_checkpoints
            && position.saturating_sub(last_checkpoint) >= OFFSET_INDEX_STRIDE
            && position <= file_size
        {
            checkpoints.push((position, current));
            last_checkpoint = position;
        }
    }
    if wanted.contains(&(current + 1)) && !current_buf.is_empty() {
        found.push((current + 1, current_buf));
    }
    ScanOutcome::Ok {
        lines: found,
        checkpoints,
        size: file_size,
        mtime_ns,
    }
}

enum ArchiveScan {
    Ok,
    TooLarge,
    Invalid,
}

/// Stream a `.jsonl.zst` rollout through the shared frame-validating
/// decoder, invoking `on_line` for each wanted line as it completes.
/// Decoding drains every frame to EOF before Ok, so a truncated or
/// corrupt tail frame rejects the whole scan instead of accepting the
/// lines already seen; the final unterminated line is delivered last.
fn scan_archive_lines(
    handle: File,
    wanted: &HashSet<u64>,
    last_line: u64,
    max_line_bytes: usize,
    on_line: &mut dyn FnMut(u64, &[u8]) -> Result<(), String>,
) -> Result<ArchiveScan, String> {
    use crate::rollout_archive::{decode_file, FrameDecode};
    let mut current = 0u64;
    let mut buffer: Vec<u8> = Vec::new();
    let mut too_large = false;
    let mut stopped = false;
    let outcome = decode_file(handle, &mut |chunk| {
        if stopped {
            return Ok(true);
        }
        let mut begin = 0usize;
        for nl in memchr::memchr_iter(b'\n', chunk) {
            let line_no = current + 1;
            if wanted.contains(&line_no) {
                if !append_archive_segment(&chunk[begin..nl], &mut buffer, max_line_bytes) {
                    too_large = true;
                    return Ok(false);
                }
                on_line(line_no, &buffer)?;
                buffer.clear();
            }
            current = line_no;
            begin = nl + 1;
            if current >= last_line {
                stopped = true;
                return Ok(true);
            }
        }
        if begin < chunk.len() {
            let line_no = current + 1;
            if wanted.contains(&line_no)
                && !append_archive_segment(&chunk[begin..], &mut buffer, max_line_bytes)
            {
                too_large = true;
                return Ok(false);
            }
        }
        Ok(true)
    })?;
    if too_large {
        return Ok(ArchiveScan::TooLarge);
    }
    match outcome {
        FrameDecode::Complete { standard: true } => {}
        _ => return Ok(ArchiveScan::Invalid),
    }
    if !stopped && wanted.contains(&(current + 1)) && !buffer.is_empty() {
        on_line(current + 1, &buffer)?;
    }
    Ok(ArchiveScan::Ok)
}

fn scan_file_lines(
    file: &str,
    wanted: &HashSet<u64>,
    last_line: u64,
    from_offset: u64,
    from_line: u64,
    max_line_bytes: usize,
) -> Result<ScanOutcome, String> {
    let mut handle = File::open(file).map_err(|e| format!("history: open {file}: {e}"))?;
    let meta = handle
        .metadata()
        .map_err(|e| format!("history: stat {file}: {e}"))?;
    let size = meta.len();
    let mtime_ns = file_mtime_ns(&meta);
    if size == 0 {
        return Ok(ScanOutcome::Ok {
            lines: Vec::new(),
            checkpoints: Vec::new(),
            size,
            mtime_ns,
        });
    }
    if file.ends_with(".jsonl.zst") {
        let mut found = Vec::with_capacity(wanted.len());
        let outcome = scan_archive_lines(handle, wanted, last_line, max_line_bytes, &mut |line_no, raw| {
            found.push((line_no, raw.to_vec()));
            Ok(())
        })?;
        return Ok(match outcome {
            ArchiveScan::TooLarge => ScanOutcome::TooLarge,
            ArchiveScan::Invalid => ScanOutcome::Uncertain,
            ArchiveScan::Ok => ScanOutcome::Ok {
                lines: found,
                checkpoints: Vec::new(),
                size,
                mtime_ns,
            },
        });
    }
    if from_offset > size {
        return err("history: fromOffset outside file".to_string());
    }
    handle
        .seek(SeekFrom::Start(from_offset))
        .map_err(|e| format!("history: seek {file}: {e}"))?;
    Ok(scan_target_lines(
        &mut handle,
        wanted,
        last_line,
        from_offset,
        from_line,
        max_line_bytes,
        true,
        size,
        mtime_ns,
    ))
}

fn run_lines(
    input: &serde_json::Value,
    file: &str,
    mut emit: Option<&mut dyn FnMut(serde_json::Value) -> Result<(), String>>,
) -> Result<serde_json::Value, String> {
    let raw_lines = input
        .get("lines")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "history: input.lines must be an array".to_string())?;
    let mut wanted: HashSet<u64> = HashSet::with_capacity(raw_lines.len());
    let mut last_line = 0u64;
    for item in raw_lines {
        let Some(n) = item.as_u64().filter(|&v| v >= 1) else {
            continue;
        };
        wanted.insert(n);
        if n > last_line {
            last_line = n;
        }
    }
    if wanted.is_empty() {
        return Ok(serde_json::json!({ "lines": [], "checkpoints": [] }));
    }
    let from_offset = input
        .get("fromOffset")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let from_line = input
        .get("fromLine")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let strip_images = input
        .get("stripImages")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let cache_images = input
        .get("cacheImages")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let max_line_bytes = input
        .get("maxLineBytes")
        .and_then(serde_json::Value::as_u64)
        .filter(|&v| v > 0)
        .map(|v| v.min(usize::MAX as u64) as usize)
        .unwrap_or(DEFAULT_MAX_LINE_BYTES);
    if file.ends_with(".jsonl.zst") {
        return run_archive_lines(
            file,
            &wanted,
            last_line,
            max_line_bytes,
            strip_images,
            cache_images,
            emit,
        );
    }

    let (lines, checkpoints, scanned_size, scanned_mtime_ns) = match scan_file_lines(
        file,
        &wanted,
        last_line,
        from_offset,
        from_line,
        max_line_bytes,
    )? {
        ScanOutcome::TooLarge => return Ok(serde_json::json!({ "error": "line_too_large" })),
        ScanOutcome::Uncertain => return Ok(serde_json::Value::Null),
        ScanOutcome::Ok {
            lines,
            checkpoints,
            size,
            mtime_ns,
        } => (lines, checkpoints, size, mtime_ns),
    };

    if cache_images && lines.len() == 1 {
        let (line_no, raw) = &lines[0];
        if contains(raw, b"data:image/") {
            if let Some(images) = extract_embedded_images_from_raw(raw) {
                if !images.is_empty() {
                    cache_image_row(file, scanned_size, scanned_mtime_ns, *line_no, images);
                }
            }
        }
    }

    let mut encoded = 64usize;
    let mut out_lines = Vec::new();
    for (line_no, raw) in lines {
        let text = String::from_utf8_lossy(&raw);
        let projected = if strip_images && raw.len() > 256 && contains(&raw, b"data:image/") {
            strip_embedded_images(&text)
        } else {
            Cow::Borrowed(text.as_ref())
        };
        if emit.is_none() {
            encoded = encoded.saturating_add(encoded_len(projected.as_bytes()));
            if encoded > RETURN_LIMIT {
                return Ok(serde_json::Value::Null);
            }
        }
        let row = serde_json::json!({ "line": line_no, "text": projected });
        if let Some(sink) = emit.as_deref_mut() {
            sink(row)?;
        } else {
            out_lines.push(row);
        }
    }

    Ok(serde_json::json!({
        "lines": out_lines,
        "checkpoints": checkpoints.into_iter().map(|(offset, line)| {
            serde_json::json!({ "offset": offset, "line": line })
        }).collect::<Vec<_>>(),
    }))
}

fn append_archive_segment(part: &[u8], buffer: &mut Vec<u8>, max_line_bytes: usize) -> bool {
    if buffer.len().saturating_add(part.len()) > max_line_bytes {
        return false;
    }
    buffer.extend_from_slice(part);
    true
}

fn run_archive_lines(
    file: &str,
    wanted: &HashSet<u64>,
    last_line: u64,
    max_line_bytes: usize,
    strip_images: bool,
    cache_images: bool,
    mut emit: Option<&mut dyn FnMut(serde_json::Value) -> Result<(), String>>,
) -> Result<serde_json::Value, String> {
    let max_line_bytes = max_line_bytes.min(DEFAULT_MAX_LINE_BYTES);
    let handle = File::open(file).map_err(|e| format!("history: open {file}: {e}"))?;
    let meta = handle
        .metadata()
        .map_err(|e| format!("history: stat {file}: {e}"))?;
    let scanned_size = meta.len();
    let scanned_mtime_ns = file_mtime_ns(&meta);
    let mut encoded = 64usize;
    let mut out_lines = Vec::new();
    let mut over_limit = false;
    let mut found_count = 0usize;
    let mut single_raw: Option<(u64, Vec<u8>)> = None;
    let outcome = scan_archive_lines(handle, wanted, last_line, max_line_bytes, &mut |line_no, raw| {
        if over_limit {
            return Ok(());
        }
        found_count += 1;
        if found_count == 1 && cache_images {
            single_raw = Some((line_no, raw.to_vec()));
        }
        let text = String::from_utf8_lossy(raw);
        let projected = if strip_images && raw.len() > 256 && contains(raw, b"data:image/") {
            strip_embedded_images(&text)
        } else {
            Cow::Borrowed(text.as_ref())
        };
        if emit.is_none() {
            encoded = encoded.saturating_add(encoded_len(projected.as_bytes()));
            if encoded > RETURN_LIMIT {
                over_limit = true;
                return Ok(());
            }
        }
        let row = serde_json::json!({ "line": line_no, "text": projected });
        if let Some(sink) = emit.as_deref_mut() {
            sink(row)?;
        } else {
            out_lines.push(row);
        }
        Ok(())
    })?;
    match outcome {
        ArchiveScan::TooLarge => return Ok(serde_json::json!({ "error": "line_too_large" })),
        ArchiveScan::Invalid => return Ok(serde_json::Value::Null),
        ArchiveScan::Ok => {}
    }
    if over_limit {
        return Ok(serde_json::Value::Null);
    }
    if cache_images && found_count == 1 {
        if let Some((line_no, raw)) = single_raw {
            if contains(&raw, b"data:image/") {
                if let Some(images) = extract_embedded_images_from_raw(&raw) {
                    if !images.is_empty() {
                        cache_image_row(file, scanned_size, scanned_mtime_ns, line_no, images);
                    }
                }
            }
        }
    }
    Ok(serde_json::json!({ "lines": out_lines, "checkpoints": [] }))
}

pub fn run_stream(
    input: &serde_json::Value,
    emit: &mut dyn FnMut(serde_json::Value) -> Result<(), String>,
) -> Result<serde_json::Value, String> {
    let file = input
        .get("file")
        .and_then(serde_json::Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "history: input.file must be a non-empty string".to_string())?;
    match input.get("kind").and_then(serde_json::Value::as_str) {
        Some("image") => run_image_inner(input, file, Some(emit)),
        Some("lines") => run_lines(input, file, Some(emit)),
        Some("probe") => run_probe(input, file, Some(emit)),
        Some("prefix") => run_prefix(input, file, Some(emit)),
        Some("forward") => run_forward(input, file, Some(emit)),
        _ => err("history: unsupported streaming operation".to_string()),
    }
}

pub fn run(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let file = input
        .get("file")
        .and_then(serde_json::Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "history: input.file must be a non-empty string".to_string())?;
    match input.get("kind").and_then(serde_json::Value::as_str) {
        Some("probe") => run_probe(input, file, None),
        Some("prefix") => run_prefix(input, file, None),
        Some("forward") => run_forward(input, file, None),
        Some("lines") => run_lines(input, file, None),
        Some("image") => run_image(input, file),
        Some("recent_search") => run_recent_search(file),
        _ => err(
            "history: input.kind must be probe, prefix, lines, image or recent_search".to_string(),
        ),
    }
}
