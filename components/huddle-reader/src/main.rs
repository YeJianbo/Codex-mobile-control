//! huddle-reader: read-only AGY transcript tail CLI.
//!
//! Source attribution: the seek/read_until line reader (`for_each_jsonl_line`)
//! and the `agy_tail` USER_INPUT/PLANNER_RESPONSE logic are directly reused
//! (minimal extraction) from DevriesL/huddle, file `src/transcript.rs`,
//! commit 7bf57c853a1828b3b6000c91ab1c522cdb414bb0:
//!   https://raw.githubusercontent.com/DevriesL/huddle/7bf57c853a1828b3b6000c91ab1c522cdb414bb0/src/transcript.rs
//! No daemon, herdr, or other-harness code from that project is included.
//!
//! Adaptations for this CLI (semantics mirror
//! `agyTranscriptBoundary` in server/src/services/agyTurnResult.ts):
//! - Starts reading at a byte offset via `SeekFrom::Start` instead of
//!   scanning from the beginning; offset 0 scans the whole file.
//! - Reports `userCount`/`lastAnswer` for the scanned slice, while
//!   `lastUserOffset`/`fileSize` are absolute byte offsets in the file.
//! - Mirrors `agyTailFromTranscriptText`: a non-blank PLANNER_RESPONSE
//!   becomes `lastAnswer` (USER_INPUT clears any pending answer). For a
//!   non-zero offset the caller-supplied boundary is trusted, so a
//!   PLANNER_RESPONSE right after a USER_INPUT whose end offset was
//!   passed still counts. For offset 0 the whole file is scanned and a
//!   PLANNER_RESPONSE only counts after a USER_INPUT in the file, so a
//!   SYSTEM_MESSAGE-only delegate file never yields an answer.
//! - Open/seek/read failures and an offset beyond end-of-file (truncated
//!   or rotated file) are errors on stderr with a non-zero exit, instead
//!   of being silently swallowed.
//! - `content` extraction follows the TypeScript
//!   `agyTranscriptTextContent`: string as-is, array joins each item's
//!   string `text`, null/missing is empty, anything else is its compact
//!   JSON form. (Upstream `agy_tail` only accepts a string `content`.)

use serde_json::{json, Value};
use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::Path;
use std::process::ExitCode;

/// Reused from upstream huddle `transcript.rs::for_each_jsonl_line`:
/// seeks to `offset`, then invokes `f` with each non-empty trimmed line
/// and its absolute end byte offset (after the `\n` when present).
/// Unlike upstream, I/O errors are returned to the caller.
fn for_each_jsonl_line(
    path: &Path,
    offset: u64,
    mut f: impl FnMut(&str, u64) -> bool,
) -> Result<u64, String> {
    let mut file = File::open(path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset)).map_err(|e| {
            format!("seek to offset {offset} in {}: {e}", path.display())
        })?;
    }
    let mut pos = offset;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader
            .read_until(b'\n', &mut buf)
            .map_err(|e| format!("read {} at byte {pos}: {e}", path.display()))?;
        if n == 0 {
            return Ok(pos);
        }
        pos += n as u64;
        let line = String::from_utf8_lossy(&buf);
        let trimmed = line.trim();
        if !trimmed.is_empty() && !f(trimmed, pos) {
            return Ok(pos);
        }
    }
}

/// Equivalent of TypeScript `agyTranscriptTextContent`.
fn agy_text_content(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => {
            let mut out = String::new();
            for item in items {
                if let Some(text) =
                    item.as_object().and_then(|o| o.get("text")).and_then(Value::as_str)
                {
                    out.push_str(text);
                }
            }
            out
        }
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    }
}

struct Boundary {
    last_answer: String,
    user_count: u64,
    last_user_offset: i64,
    file_size: u64,
}

fn agy_boundary(path: &Path, offset: u64) -> Result<Boundary, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("stat {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    let meta_size = meta.len();
    if offset > meta_size {
        return Err(format!(
            "offset {offset} exceeds fileSize {meta_size} for {}: \
             file truncated or rotated",
            path.display()
        ));
    }

    let mut last_answer = String::new();
    let mut user_count: u64 = 0;
    let mut last_user_offset: i64 = -1;
    let end_pos = for_each_jsonl_line(path, offset, |line, end| {
        let Ok(Value::Object(root)) = serde_json::from_str::<Value>(line) else {
            return true;
        };
        let row_type = root.get("type").and_then(Value::as_str).unwrap_or_default();
        match row_type {
            // Upstream agy_tail: USER_INPUT clears the pending answer.
            "USER_INPUT" => {
                last_answer.clear();
                user_count += 1;
                last_user_offset = end as i64;
            }
            // Upstream agy_tail: a non-blank PLANNER_RESPONSE replaces the
            // answer. Thinking-only rows carry their text outside `content`
            // and blank content never becomes the answer. offset > 0 trusts
            // the caller's boundary (agyTailFromTranscriptText); offset 0
            // requires a USER_INPUT in the scanned file before claiming.
            "PLANNER_RESPONSE" => {
                if offset > 0 || user_count > 0 {
                    let content = agy_text_content(root.get("content"));
                    if !content.trim().is_empty() {
                        last_answer = content;
                    }
                }
            }
            _ => {}
        }
        true
    })?;

    Ok(Boundary {
        last_answer,
        user_count,
        last_user_offset,
        // For a static file this equals the on-disk size; max() only
        // covers appends that land while the tail is being read.
        file_size: meta_size.max(end_pos),
    })
}

fn run() -> Result<String, (String, ExitCode)> {
    let mut args = env::args_os();
    let _program = args.next();
    let path_arg = args.next();
    let offset_arg = args.next();
    if path_arg.is_none() || offset_arg.is_none() || args.next().is_some() {
        return Err((
            "usage: huddle-reader <transcript-path> <offset>".to_string(),
            ExitCode::from(2),
        ));
    }
    let path_arg = path_arg.unwrap();
    let path = Path::new(&path_arg);
    let offset_arg = offset_arg.unwrap();
    let offset_text = offset_arg.to_string_lossy().into_owned();
    let offset: u64 = offset_text.parse().map_err(|_| {
        (
            format!("invalid offset {offset_text:?}: expected a non-negative integer"),
            ExitCode::from(2),
        )
    })?;
    let boundary = agy_boundary(path, offset).map_err(|e| (e, ExitCode::from(1)))?;
    let out = json!({
        "lastAnswer": boundary.last_answer,
        "userCount": boundary.user_count,
        "lastUserOffset": boundary.last_user_offset,
        "fileSize": boundary.file_size,
    });
    serde_json::to_string(&out).map_err(|e| (format!("encode output JSON: {e}"), ExitCode::from(1)))
}

fn main() -> ExitCode {
    match run() {
        Ok(line) => {
            println!("{line}");
            ExitCode::SUCCESS
        }
        Err((message, code)) => {
            eprintln!("error: {message}");
            code
        }
    }
}
