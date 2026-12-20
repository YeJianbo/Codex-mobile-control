//! Reverse probe for the latest Codex turn's question events.
//!
//! Protocol (see `codexQuestionsRust.ts`):
//! - input: `{"file": "<rollout .jsonl path>"}` or, for the lightweight
//!   main-thread poll, `{"threadId": "...", "home": "<CODEX_HOME>"}`.
//!   The thread form reuses thread_index's cached sessions inventory
//!   and probes the newest rollout only when it is unambiguously plain.
//!   The thread reply is capped at 64 KiB before IPC.
//! - output: candidate raw JSON lines, newest first, cut at the first genuine
//!   `event_msg`/`task_started` record (included) or at the file head.
//!   `null` means "uncertain / out of probe range" and the caller falls
//!   back to the existing Rust history reads. IO and input errors are `Err`.
//!   Compressed `.jsonl.zst` reads stream complete lines across standard,
//!   concatenated and skippable frames with bounded line and candidate state;
//!   at least one standard frame is required, while bad tails, truncated
//!   frames or uncertain input return `null` for the caller's compressed
//!   fallback.
//!
//! `recentQuestionTurn` in `codexSessions.ts` converts these lines: only
//! lines containing one of the needles can become question events there,
//! and parsing/event conversion stay in TypeScript. The probe window is
//! the last 16MB of the file, scanned backwards in place, so a huge line
//! is never re-concatenated per block.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const PROBE_LIMIT: u64 = 16 * 1024 * 1024;
/// Stay below the 16MB per-response IPC cap with room for JSON escaping.
/// This is the original `file` form's limit and semantics.
const RETURN_LIMIT: usize = 16 * 1024 * 1024 - 64 * 1024;
/// Keep main-thread polls small. Larger turns go to the full reader.
const THREAD_RETURN_LIMIT: usize = 64 * 1024;

const NEEDLES: &[&[u8]] = &[
    b"request_user_input_async",
    b"send_user_message_question_reply",
    b"task_started",
    b"task_complete",
    b"turn_aborted",
];
const TASK_STARTED: &[u8] = b"task_started";
const MAX_LINE_BYTES: usize = PROBE_LIMIT as usize;
const NEEDLE_WINDOW: usize = 32;

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    memchr::memmem::find(haystack, needle).is_some()
}

/// Upper bound of a line's size inside the JSON response array.
fn encoded_len(line: &[u8]) -> usize {
    // `"..."` plus the comma separator.
    let mut len = line.len() + 3;
    for &byte in line {
        len += match byte {
            b'"' | b'\\' => 1,
            0x00..=0x1f => 5,
            _ => 0,
        };
    }
    len
}

// Tool output and compaction snapshots can quote old questions verbatim.
// Project only the envelope; serde skips the large nested bodies without
// materializing them. Keep the original line for the TS event converter.
#[derive(serde::Deserialize)]
struct Envelope {
    r#type: String,
    payload: Option<Payload>,
}

#[derive(serde::Deserialize)]
struct Payload {
    r#type: Option<String>,
    role: Option<String>,
    name: Option<String>,
}

fn question_candidate(row: &Envelope) -> bool {
    let Some(payload) = &row.payload else {
        return false;
    };
    match (row.r#type.as_str(), payload.r#type.as_deref()) {
        (
            "event_msg",
            Some(
                "task_started" | "task_complete" | "task_completed" | "turn_aborted"
                | "user_message",
            ),
        ) => true,
        ("response_item", Some("message")) => payload.role.as_deref() == Some("user"),
        ("response_item", Some("function_call" | "custom_tool_call")) => {
            payload
                .name
                .as_deref()
                .and_then(|s| s.rsplit(['.', ':', '/']).next())
                == Some("request_user_input_async")
        }
        _ => false,
    }
}

pub fn run(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let file = input
        .get("file")
        .and_then(serde_json::Value::as_str)
        .filter(|file| !file.is_empty());
    if let Some(file) = file {
        if file.ends_with(".jsonl.zst") {
            return run_compressed(file);
        }
        return run_plain(file, RETURN_LIMIT);
    }
    let thread_id = input.get("threadId").and_then(serde_json::Value::as_str);
    let home = input.get("home").and_then(serde_json::Value::as_str);
    if let (Some(thread_id), Some(home)) = (thread_id, home) {
        return match locate_thread_rollout(home, thread_id) {
            Some(file) => run_plain(&file, THREAD_RETURN_LIMIT),
            None => Ok(serde_json::Value::Null),
        };
    }
    Err("approval: input.file or input.threadId+input.home must be given".to_string())
}

fn run_plain(file: &str, limit: usize) -> Result<serde_json::Value, String> {
    let mut handle = File::open(file).map_err(|e| format!("approval: open {file}: {e}"))?;
    let size = handle
        .metadata()
        .map_err(|e| format!("approval: stat {file}: {e}"))?
        .len();
    if size == 0 {
        return Ok(serde_json::Value::Array(Vec::new()));
    }

    // Most turns fit into the first read. Only extend the window when
    // necessary; a partial leading line is never parsed as a complete record.
    let mut buffer = Vec::new();
    let mut window = 256 * 1024;
    loop {
        let start = size.saturating_sub(window);
        let n = (size - start) as usize;
        let missing = n - buffer.len();
        let previous = buffer.len();
        buffer.resize(n, 0);
        buffer.copy_within(..previous, missing);
        handle
            .seek(SeekFrom::Start(start))
            .and_then(|_| handle.read_exact(&mut buffer[..missing]))
            .map_err(|e| e.to_string())?;
        let result = scan(&buffer, start, limit)?;
        if !result.is_null() || start == 0 || window == PROBE_LIMIT {
            return Ok(result);
        }
        window = (window * 4).min(PROBE_LIMIT);
    }
}

struct CompressedProbe {
    candidates: Vec<String>,
    encoded: usize,
    uncertain: bool,
}

impl CompressedProbe {
    fn new() -> Self {
        Self {
            candidates: Vec::new(),
            encoded: 2,
            uncertain: false,
        }
    }

    fn reset_turn(&mut self) {
        self.candidates.clear();
        self.encoded = 2;
        self.uncertain = false;
    }

    fn mark_uncertain(&mut self) {
        self.candidates.clear();
        self.encoded = 2;
        self.uncertain = true;
    }

    fn push_line(&mut self, line: &[u8]) {
        let line = if line.last() == Some(&b'\r') {
            &line[..line.len() - 1]
        } else {
            line
        };
        let Some(text) = std::str::from_utf8(line).ok() else {
            self.mark_uncertain();
            return;
        };
        let (keep, turn_start) = match serde_json::from_str::<Envelope>(text) {
            Ok(row) => {
                let start = row.r#type == "event_msg"
                    && row.payload.as_ref().and_then(|p| p.r#type.as_deref())
                        == Some("task_started");
                (question_candidate(&row), start)
            }
            Err(_) if contains(line, TASK_STARTED) => {
                self.mark_uncertain();
                return;
            }
            Err(_) => (true, false),
        };
        if turn_start {
            self.reset_turn();
        }
        if self.uncertain || !keep {
            return;
        }
        let cost = encoded_len(line);
        if self.encoded.saturating_add(cost) > RETURN_LIMIT {
            self.mark_uncertain();
            return;
        }
        self.encoded += cost;
        self.candidates.push(text.to_string());
    }

    fn line(&mut self, line: &[u8], needle_seen: bool, overflow: bool) {
        if overflow {
            if needle_seen {
                self.mark_uncertain();
            }
            return;
        }
        if !needle_seen {
            return;
        }
        self.push_line(line);
    }
}

struct CompressedLineFeed {
    line: Vec<u8>,
    window: Vec<u8>,
    needle_seen: bool,
    overflow: bool,
    probe: CompressedProbe,
}

impl CompressedLineFeed {
    fn new() -> Self {
        Self {
            line: Vec::new(),
            window: Vec::new(),
            needle_seen: false,
            overflow: false,
            probe: CompressedProbe::new(),
        }
    }

    fn append(&mut self, part: &[u8]) {
        if !self.needle_seen && !part.is_empty() {
            if !self.window.is_empty() {
                let take = part.len().min(NEEDLE_WINDOW);
                let mut joined = [0u8; NEEDLE_WINDOW * 2];
                let n = self.window.len() + take;
                joined[..self.window.len()].copy_from_slice(&self.window);
                joined[self.window.len()..n].copy_from_slice(&part[..take]);
                if NEEDLES.iter().any(|needle| contains(&joined[..n], needle)) {
                    self.needle_seen = true;
                }
            }
            if !self.needle_seen && NEEDLES.iter().any(|needle| contains(part, needle)) {
                self.needle_seen = true;
            }
            if !self.needle_seen {
                if self.window.len() + part.len() > NEEDLE_WINDOW {
                    if part.len() >= NEEDLE_WINDOW {
                        self.window.clear();
                        self.window
                            .extend_from_slice(&part[part.len() - NEEDLE_WINDOW..]);
                    } else {
                        let drop = (self.window.len() + part.len() - NEEDLE_WINDOW)
                            .min(self.window.len());
                        self.window.drain(..drop);
                        self.window.extend_from_slice(part);
                    }
                } else {
                    self.window.extend_from_slice(part);
                }
            }
        }
        if !self.overflow {
            if self.line.len().saturating_add(part.len()) > MAX_LINE_BYTES {
                self.overflow = true;
                self.line.clear();
            } else {
                self.line.extend_from_slice(part);
            }
        }
    }

    fn finish_line(&mut self) {
        self.probe
            .line(&self.line, self.needle_seen, self.overflow);
        self.line.clear();
        self.window.clear();
        self.needle_seen = false;
        self.overflow = false;
    }

    fn feed(&mut self, bytes: &[u8]) {
        let mut begin = 0usize;
        while let Some(at) = memchr::memchr(b'\n', &bytes[begin..]) {
            let at = begin + at;
            self.append(&bytes[begin..at]);
            self.finish_line();
            begin = at + 1;
        }
        if begin < bytes.len() {
            self.append(&bytes[begin..]);
        }
    }
}

/// Mirror uniqueRollouts + findSessionFiles: prefer the uncompressed twin
/// of a file, then compare distinct rollouts by modification time. Let the
/// worker settle ties, archive moves and compressed winners.
fn locate_thread_rollout(home: &str, thread_id: &str) -> Option<String> {
    if home.is_empty()
        || thread_id.is_empty()
        || thread_id.len() > 256
        || thread_id.contains(['/', '\\', '\0'])
        || thread_id.contains("..")
    {
        return None;
    }
    let matches = super::thread_index::inventory(&serde_json::json!({
        "root": Path::new(home).join("sessions"),
        "nameContains": thread_id,
    })).ok()?;
    let mut files = std::collections::HashMap::new();
    for entry in matches.as_array()? {
        let path = entry.as_str()?;
        if let Some(plain) = path.strip_suffix(".zst") {
            files.entry(plain).or_insert(path);
        } else {
            files.insert(path, path);
        }
    }
    let mut newest = None;
    let mut tied = false;
    for path in files.into_values() {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() {
            return None;
        }
        let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
        match newest {
            Some((time, _)) if modified < time => continue,
            Some((time, _)) if modified == time => tied = true,
            _ => {
                newest = Some((modified, path));
                tied = false;
            }
        }
    }
    let (_, path) = newest?;
    (!tied && path.ends_with(".jsonl")).then(|| path.to_owned())
}

fn run_compressed(file: &str) -> Result<serde_json::Value, String> {
    let handle = File::open(file).map_err(|e| format!("approval: open {file}: {e}"))?;
    let mut feed = CompressedLineFeed::new();
    let outcome = crate::rollout_archive::decode_file(handle, &mut |chunk| {
        feed.feed(chunk);
        Ok(true)
    })?;
    let standard = match outcome {
        crate::rollout_archive::FrameDecode::Complete { standard } => standard,
        crate::rollout_archive::FrameDecode::Invalid => return Ok(serde_json::Value::Null),
    };
    let mut probe = feed.probe;
    if !standard || probe.uncertain {
        return Ok(serde_json::Value::Null);
    }
    probe.candidates.reverse();
    Ok(serde_json::Value::Array(
        probe
            .candidates
            .into_iter()
            .map(serde_json::Value::String)
            .collect(),
    ))
}

fn scan(buffer: &[u8], window_start: u64, limit: usize) -> Result<serde_json::Value, String> {
    let mut lines: Vec<String> = Vec::new();
    let mut encoded = 2usize;
    let mut end = memchr::memrchr(b'\n', buffer).unwrap_or(0);
    let mut hit_turn_start = false;
    while end > 0 {
        let (line, previous) = match memchr::memrchr(b'\n', &buffer[..end]) {
            Some(newline) => (&buffer[newline + 1..end], Some(newline)),
            None => {
                if window_start > 0 {
                    // The first line in the window continues before it; its
                    // head was not read, so it cannot be judged or a stop
                    // boundary. Discard it and report uncertain below.
                    break;
                }
                (&buffer[..end], None)
            }
        };
        let line = if line.last() == Some(&b'\r') {
            &line[..line.len() - 1]
        } else {
            line
        };

        if NEEDLES.iter().any(|needle| contains(line, needle)) {
            let Some(text) = std::str::from_utf8(line).ok() else {
                // The TypeScript path lossy-decodes such lines; do not guess.
                return Ok(serde_json::Value::Null);
            };
            let keep = match serde_json::from_str::<Envelope>(text) {
                Ok(row) => {
                    hit_turn_start = row.r#type == "event_msg"
                        && row.payload.as_ref().and_then(|p| p.r#type.as_deref())
                            == Some("task_started");
                    question_candidate(&row)
                }
                // Unknown payload shapes still go through the original parser.
                Err(_) if contains(line, TASK_STARTED) => return Ok(serde_json::Value::Null),
                Err(_) => true,
            };
            if keep {
                encoded += encoded_len(line);
                if encoded > limit {
                    return Ok(serde_json::Value::Null);
                }
                lines.push(text.to_string());
                if hit_turn_start {
                    break;
                }
            }
        }

        match previous {
            Some(newline) => end = newline,
            None => break,
        }
    }

    if hit_turn_start || window_start == 0 {
        Ok(serde_json::Value::Array(
            lines.into_iter().map(serde_json::Value::String).collect(),
        ))
    } else {
        // Neither the turn start nor the file head is inside the 16MB probe.
        Ok(serde_json::Value::Null)
    }
}
