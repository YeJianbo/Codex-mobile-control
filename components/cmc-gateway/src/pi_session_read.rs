//! Pi session lookup, terminal tail and branch header.
//!
//! `find`/`terminal_tail` locate by `{sessionId,sessionsRoot,cwdDir}`
//! (terminal_tail also accepts a direct `{file}`): encoded-cwd directory,
//! then the sessions root, then one level of its subdirectories, first
//! name match in `readdir` order wins. Missing directories and no match
//! return null; other primary listing errors are `Err`, while a failed
//! subdirectory is skipped. `header` takes `{file}` and returns only its
//! `id`. Errors never carry local paths (private read pipe).

use serde_json::{Map, Value};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const TAIL_BYTES: u64 = 256 * 1024;

fn invalid_input() -> String {
    "pi_session_read: invalid input".to_string()
}

fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

enum Listing {
    Missing,
    Failed,
    Paths(Vec<PathBuf>),
}

/// One directory listing in OS enumeration order (matching Node's
/// `readdir`, which likewise does not sort). `Failed` covers both an
/// entry error and a non-NotFound open error; callers decide whether
/// that fails the read (primary dirs) or skips one dir (nested dirs).
fn listing(directory: &Path) -> Listing {
    match std::fs::read_dir(directory) {
        Ok(entries) => {
            let mut paths = Vec::new();
            for entry in entries {
                match entry {
                    Ok(entry) => paths.push(entry.path()),
                    Err(_) => return Listing::Failed,
                }
            }
            Listing::Paths(paths)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Listing::Missing,
        Err(_) => Listing::Failed,
    }
}

fn find_in_listing(paths: &[PathBuf], suffix: &str) -> Option<PathBuf> {
    // Name-only match, as the former reader did.
    paths.iter().find_map(|path| {
        path.file_name()
            .map(|name| name.to_string_lossy())
            .filter(|name| name.ends_with(suffix))
            .map(|_| path.clone())
    })
}

/// Locate a session file from `{sessionId,sessionsRoot,cwdDir}` input.
/// Invalid ids and missing directories are `Ok(None)`, not failures.
pub(crate) fn locate_from_input(input: &Value) -> Result<Option<PathBuf>, String> {
    let session_id = input
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(invalid_input)?;
    if !valid_session_id(session_id) {
        return Ok(None);
    }
    let sessions_root = input
        .get("sessionsRoot")
        .and_then(Value::as_str)
        .filter(|root| !root.is_empty())
        .ok_or_else(invalid_input)?;
    let cwd_dir = match input.get("cwdDir") {
        None | Some(&Value::Null) => None,
        Some(value) => Some(PathBuf::from(
            value
                .as_str()
                .filter(|dir| !dir.is_empty())
                .ok_or_else(invalid_input)?,
        )),
    };
    let suffix = format!("_{session_id}.jsonl");
    let read_failed = || "pi_session_read: directory read failed".to_string();

    if let Some(directory) = &cwd_dir {
        match listing(directory) {
            Listing::Paths(paths) => {
                if let Some(hit) = find_in_listing(&paths, &suffix) {
                    return Ok(Some(hit));
                }
            }
            Listing::Missing => {}
            Listing::Failed => return Err(read_failed()),
        }
    }
    let root_paths = match listing(Path::new(sessions_root)) {
        Listing::Paths(paths) => paths,
        Listing::Missing => return Ok(None),
        Listing::Failed => return Err(read_failed()),
    };
    if let Some(hit) = find_in_listing(&root_paths, &suffix) {
        return Ok(Some(hit));
    }
    // One level down, in readdir order; `metadata` follows links like
    // the former `fs.stat`, and any failure skips only that subdirectory.
    for path in &root_paths {
        if !std::fs::metadata(path)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
        {
            continue;
        }
        if let Listing::Paths(paths) = listing(path) {
            if let Some(hit) = find_in_listing(&paths, &suffix) {
                return Ok(Some(hit));
            }
        }
    }
    Ok(None)
}

fn find_session(input: &Value) -> Result<Value, String> {
    Ok(match locate_from_input(input)? {
        Some(path) => Value::String(path.to_string_lossy().into_owned()),
        None => Value::Null,
    })
}

fn message_text(message: Option<&Value>) -> String {
    let Some(content) = message
        .and_then(|message| message.get("content"))
        .and_then(Value::as_array)
    else {
        return String::new();
    };
    let mut text = String::new();
    let mut started = false;
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(part) = block.get("text").and_then(Value::as_str) {
                if started {
                    text.push('\n');
                }
                started = true;
                text.push_str(part);
            }
        }
    }
    text
}

enum TailStep {
    Skip,
    Blocked,
    Candidate(Value),
}

fn tail_step(segment: &[u8]) -> TailStep {
    // Lossy decoding mirrors Node's utf8 read for stray invalid bytes.
    let text = String::from_utf8_lossy(segment);
    let Ok(entry) = serde_json::from_str::<Value>(&text) else {
        return TailStep::Skip;
    };
    // A null record aborted the former recovery; block earlier messages.
    if entry.is_null() {
        return TailStep::Blocked;
    }
    if entry.get("type").and_then(Value::as_str) != Some("message") {
        return TailStep::Skip;
    }
    let message = entry.get("message");
    let mut candidate = Map::new();
    if let Some(timestamp) = entry.get("timestamp") {
        candidate.insert("timestamp".to_string(), timestamp.clone());
    }
    if let Some(role) = message.and_then(|message| message.get("role")) {
        candidate.insert("role".to_string(), role.clone());
    }
    if let Some(stop_reason) = message.and_then(|message| message.get("stopReason")) {
        candidate.insert("stopReason".to_string(), stop_reason.clone());
    }
    candidate.insert("text".to_string(), Value::String(message_text(message)));
    if let Some(error) = message
        .and_then(|message| message.get("errorMessage"))
        .and_then(Value::as_str)
    {
        candidate.insert("errorMessage".to_string(), Value::String(error.to_string()));
    }
    TailStep::Candidate(Value::Object(candidate))
}

fn terminal_tail_for_file(path: &Path) -> Result<Value, String> {
    let read_failed = || "pi_session_read: terminal read failed".to_string();
    let mut handle = match File::open(path) {
        Ok(handle) => handle,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => return Err(read_failed()),
    };
    let metadata = match handle.metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => return Err(read_failed()),
    };
    if !metadata.is_file() {
        return Err(read_failed());
    }
    let size = metadata.len();
    let offset = size.saturating_sub(TAIL_BYTES);
    if offset > 0 {
        handle
            .seek(SeekFrom::Start(offset))
            .map_err(|_| read_failed())?;
    }
    let limit = usize::try_from(size - offset).map_err(|_| read_failed())?;
    let mut buffer = Vec::with_capacity(limit);
    handle
        .take(limit as u64)
        .read_to_end(&mut buffer)
        .map_err(|_| read_failed())?;

    // Scan complete lines backward without collecting them: everything
    // after the last '\n' is the dropped final segment, and when the
    // window starts mid-file the first segment is partial and dropped.
    let Some(last_newline) = buffer.iter().rposition(|byte| *byte == b'\n') else {
        return Ok(Value::Null);
    };
    let mut end = last_newline;
    let mut start_bound = 0;
    if offset > 0 {
        match buffer[..end].iter().position(|byte| *byte == b'\n') {
            Some(first) => start_bound = first + 1,
            None => return Ok(Value::Null),
        }
    }
    loop {
        let segment_start = match buffer[start_bound..end]
            .iter()
            .rposition(|byte| *byte == b'\n')
        {
            Some(index) => start_bound + index + 1,
            None => start_bound,
        };
        match tail_step(&buffer[segment_start..end]) {
            TailStep::Candidate(candidate) => return Ok(candidate),
            TailStep::Blocked => return Ok(Value::Null),
            TailStep::Skip => {}
        }
        if segment_start == start_bound {
            break;
        }
        end = segment_start - 1;
    }
    Ok(Value::Null)
}

fn terminal_tail(input: &Value) -> Result<Value, String> {
    // A direct `file` wins (previous contract); otherwise locate first,
    // in this same call.
    let file = if let Some(value) = input.get("file") {
        PathBuf::from(
            value
                .as_str()
                .filter(|file| !file.is_empty())
                .ok_or_else(invalid_input)?,
        )
    } else {
        match locate_from_input(input)? {
            Some(path) => path,
            None => return Ok(Value::Null),
        }
    };
    terminal_tail_for_file(&file)
}

fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\t'..='\r'
            | ' '
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn header(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(invalid_input)?;
    let read_failed = || "pi_session_read: header read failed".to_string();
    let handle = File::open(file).map_err(|_| read_failed())?;
    let mut reader = BufReader::with_capacity(8 * 1024, handle);
    let mut line: Vec<u8> = Vec::new();
    loop {
        line.clear();
        if reader
            .read_until(b'\n', &mut line)
            .map_err(|_| read_failed())?
            == 0
        {
            return Ok(Value::Null);
        }
        let text = String::from_utf8_lossy(&line);
        if !text.chars().any(|c| !is_js_whitespace(c)) {
            continue;
        }
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|_| "pi_session_read: header parse failed".to_string())?;
        // Only the id crosses the pipe.
        return Ok(parsed
            .get("id")
            .and_then(Value::as_str)
            .map(|id| Value::String(id.to_string()))
            .unwrap_or(Value::Null));
    }
}

pub fn run(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    match input.get("kind").and_then(Value::as_str) {
        Some("find") => find_session(input),
        Some("terminal_tail") => terminal_tail(input),
        Some("header") => header(input),
        _ => Err(invalid_input()),
    }
}
