//! Read-only terminal history, command aggregation and output paging over the
//! persisted `events` ring (op `terminal_history`).
//!
//! The original StateStore methods scanned at most the latest `maxEvents`
//! replay rows. SQLite may retain up to one trim interval more than that, so
//! the query first windows the persisted rows by `seq` and only then keeps
//! `terminal.output` payloads. A single bounded snapshot per read connection
//! caches those rows until `PRAGMA data_version` or the main database file
//! identity changes. Command metadata and per-event UTF-16 spans are indexed
//! lazily, so repeated pagination slices only the requested range instead of
//! rebuilding every command's full output. A slice that splits a surrogate
//! pair returns its exact UTF-16 code units so the caller can rebuild the JS
//! string.

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_EVENTS: i64 = 1000;
const DEFAULT_HISTORY_LIMIT: u64 = 500;
const DEFAULT_COMMAND_LIMIT: u64 = 100;
const DEFAULT_PREVIEW_CHARS: i64 = 8000;
const MAX_PREVIEW_CHARS: i64 = 100000;
const DEFAULT_OUTPUT_LIMIT: i64 = 16000;
const MAX_OUTPUT_LIMIT: i64 = 100000;
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;

fn err(message: impl Into<String>) -> String {
    format!("terminal_history: {}", message.into())
}

#[derive(Clone, PartialEq, Eq)]
struct MetaStamp {
    len: u64,
    modified: Option<u128>,
    created: Option<u128>,
}

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    main: MetaStamp,
}

fn time_ns(time: std::io::Result<SystemTime>) -> Option<u128> {
    time.ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_nanos())
}

fn meta_stamp(path: &str) -> Result<MetaStamp, String> {
    let metadata = fs::metadata(path).map_err(|_| err("database unavailable"))?;
    Ok(MetaStamp {
        len: metadata.len(),
        modified: time_ns(metadata.modified()),
        created: time_ns(metadata.created()),
    })
}

fn current_file_stamp(file: &str) -> Result<FileStamp, String> {
    Ok(FileStamp {
        main: meta_stamp(file)?,
    })
}

fn open_connection(file: &str) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| err("open failed"))?;
    db.busy_timeout(Duration::from_millis(1500))
        .map_err(|_| err("busy timeout failed"))?;
    Ok(db)
}

fn query_data_version(db: &Connection) -> Result<i64, String> {
    db.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
        .map_err(|_| err("data version failed"))
}

fn load_terminal_events(db: &Connection) -> Result<Vec<Value>, String> {
    let mut statement = db
        .prepare(
            "SELECT seq,payload FROM (SELECT seq,type,payload FROM events ORDER BY seq DESC LIMIT ?1) \
             WHERE type='terminal.output' ORDER BY seq ASC",
        )
        .map_err(|_| err("events query failed"))?;
    let mut rows = statement
        .query([MAX_EVENTS])
        .map_err(|_| err("events query failed"))?;
    let mut events = Vec::new();
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => break,
            Err(_) => return Err(err("events read failed")),
        };
        let payload: String = match row.get(1) {
            Ok(payload) => payload,
            Err(_) => continue,
        };
        let Ok(event) = serde_json::from_str::<Value>(&payload) else {
            continue;
        };
        if !event.is_object() {
            continue;
        }
        if event.get("type").and_then(Value::as_str) != Some("terminal.output") {
            continue;
        }
        events.push(event);
    }
    Ok(events)
}

fn estimate_value_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len().saturating_add(32),
        Value::Array(items) => items.iter().fold(32usize, |total, item| {
            total.saturating_add(estimate_value_bytes(item))
        }),
        Value::Object(fields) => fields.iter().fold(48usize, |total, (key, item)| {
            total
                .saturating_add(key.len())
                .saturating_add(estimate_value_bytes(item))
                .saturating_add(16)
        }),
        _ => 16,
    }
}

fn estimate_events_bytes(events: &[Value]) -> usize {
    events.iter().fold(0usize, |total, event| {
        total.saturating_add(estimate_value_bytes(event))
    })
}

enum JsText {
    String(String),
    Units(Vec<u16>),
}

fn js_text_from_units(units: Vec<u16>) -> JsText {
    match String::from_utf16(&units) {
        Ok(text) => JsText::String(text),
        Err(_) => JsText::Units(units),
    }
}

fn insert_js_text(map: &mut Map<String, Value>, field: &str, text: JsText) {
    match text {
        JsText::String(text) => {
            map.insert(field.to_owned(), Value::String(text));
        }
        JsText::Units(units) => {
            map.insert(
                format!("{field}Utf16"),
                Value::Array(units.into_iter().map(Value::from).collect()),
            );
        }
    }
}

fn terminal_command_identity(event: &Value) -> Option<(String, String)> {
    let thread_id = event.get("threadId").and_then(Value::as_str)?;
    let suffix = thread_id.strip_prefix("terminal:")?;
    let command_id = event
        .get("commandId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| suffix.to_owned());
    Some((command_id, thread_id.to_owned()))
}

fn status_from_event(event: &Value, current: &str) -> String {
    if let Some(status) = event
        .get("status")
        .and_then(Value::as_str)
        .filter(|status| !status.is_empty())
    {
        return status.to_owned();
    }
    let text = event.get("text").and_then(Value::as_str).unwrap_or("");
    if text.contains("[stopped]") || text.contains("已请求停止命令") {
        "stopped".to_owned()
    } else if text.contains("已终止") {
        "timeout".to_owned()
    } else if text.contains("[启动失败]") || text.contains("[signal ") || text.contains("[exit 1]")
    {
        "error".to_owned()
    } else if text.contains("[exit 0]") {
        "completed".to_owned()
    } else if current == "unknown" {
        "running".to_owned()
    } else {
        current.to_owned()
    }
}

fn is_terminal_final_status(status: &str) -> bool {
    matches!(status, "completed" | "stopped" | "error" | "timeout")
}

#[derive(Clone, Copy)]
enum StreamMode {
    Output,
    Stdout,
    Stderr,
}

struct Chunk {
    event: usize,
    output_start: usize,
    output_end: usize,
    stdout_start: usize,
    stdout_end: usize,
    stderr_start: usize,
    stderr_end: usize,
    ascii: bool,
}

struct CommandMeta {
    command_id: String,
    thread_id: String,
    cwd: Option<String>,
    command: Option<String>,
    status: String,
    started_at: String,
    ended_at: Option<String>,
    stdout_len: usize,
    stderr_len: usize,
    output_len: usize,
    chunks: u64,
}

impl CommandMeta {
    fn new(command_id: String, thread_id: String, event: &Value) -> Self {
        let started_at = event
            .get("createdAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        Self {
            command_id,
            thread_id,
            cwd: None,
            command: None,
            status: "unknown".to_owned(),
            started_at,
            ended_at: None,
            stdout_len: 0,
            stderr_len: 0,
            output_len: 0,
            chunks: 0,
        }
    }
}

struct CommandRecord {
    meta: CommandMeta,
    chunks: Vec<Chunk>,
}

struct CommandIndex {
    records: Vec<CommandRecord>,
    by_id: HashMap<String, usize>,
}

impl CommandIndex {
    fn build(events: &[Value]) -> Self {
        let mut records: Vec<CommandRecord> = Vec::new();
        let mut by_id: HashMap<String, usize> = HashMap::new();
        for (event_index, event) in events.iter().enumerate() {
            let Some((command_id, thread_id)) = terminal_command_identity(event) else {
                continue;
            };
            let position = match by_id.get(&command_id) {
                Some(&position) => position,
                None => {
                    let position = records.len();
                    by_id.insert(command_id.clone(), position);
                    records.push(CommandRecord {
                        meta: CommandMeta::new(command_id, thread_id, event),
                        chunks: Vec::new(),
                    });
                    position
                }
            };
            apply_command_event(&mut records[position], event_index, event);
        }
        Self { records, by_id }
    }
}

fn apply_command_event(record: &mut CommandRecord, event_index: usize, event: &Value) {
    let meta = &mut record.meta;
    let event_created_at = event.get("createdAt").and_then(Value::as_str);
    let created_at = event_created_at.unwrap_or(meta.started_at.as_str());
    if meta.started_at.is_empty() {
        meta.started_at = created_at.to_owned();
    }
    if let Some(cwd) = event.get("cwd").and_then(Value::as_str) {
        meta.cwd = Some(cwd.to_owned());
    }
    if let Some(command) = event.get("command").and_then(Value::as_str) {
        meta.command = Some(command.to_owned());
    }
    meta.status = status_from_event(event, &meta.status);
    if is_terminal_final_status(&meta.status) {
        if let Some(created_at) = event_created_at {
            meta.ended_at = Some(created_at.to_owned());
        }
    }
    let text = event.get("text").and_then(Value::as_str).unwrap_or("");
    let ascii = text.is_ascii();
    let len = if ascii {
        text.len()
    } else {
        text.chars().map(char::len_utf16).sum()
    };
    let output_start = meta.output_len;
    let stdout_start = meta.stdout_len;
    let stderr_start = meta.stderr_len;
    let is_stderr = event.get("stream").and_then(Value::as_str) == Some("stderr");
    if is_stderr {
        meta.stderr_len = meta.stderr_len.saturating_add(len);
    } else {
        meta.stdout_len = meta.stdout_len.saturating_add(len);
    }
    meta.output_len = meta.output_len.saturating_add(len);
    if len > 0 {
        let chunk = if is_stderr {
            Chunk {
                event: event_index,
                output_start,
                output_end: output_start.saturating_add(len),
                stdout_start,
                stdout_end: stdout_start,
                stderr_start,
                stderr_end: stderr_start.saturating_add(len),
                ascii,
            }
        } else {
            Chunk {
                event: event_index,
                output_start,
                output_end: output_start.saturating_add(len),
                stdout_start,
                stdout_end: stdout_start.saturating_add(len),
                stderr_start,
                stderr_end: stderr_start,
                ascii,
            }
        };
        record.chunks.push(chunk);
    }
    meta.chunks += 1;
}

fn append_utf16_range(out: &mut Vec<u16>, text: &str, start: usize, end: usize, ascii: bool) {
    if start >= end || text.is_empty() {
        return;
    }
    if ascii {
        let bytes = text.as_bytes();
        let start = start.min(bytes.len());
        let end = end.min(bytes.len());
        if start < end {
            out.extend(bytes[start..end].iter().map(|byte| u16::from(*byte)));
        }
        return;
    }
    let mut position = 0usize;
    for ch in text.chars() {
        let len = ch.len_utf16();
        let next = position + len;
        if next <= start {
            position = next;
            continue;
        }
        if position >= end {
            break;
        }
        let mut buffer = [0u16; 2];
        let units = ch.encode_utf16(&mut buffer);
        let take_start = start.saturating_sub(position).min(len);
        let take_end = end.saturating_sub(position).min(len);
        if take_start < take_end {
            out.extend_from_slice(&units[take_start..take_end]);
        }
        position = next;
    }
}

fn chunk_span(chunk: &Chunk, mode: StreamMode) -> (usize, usize) {
    match mode {
        StreamMode::Output => (chunk.output_start, chunk.output_end),
        StreamMode::Stdout => (chunk.stdout_start, chunk.stdout_end),
        StreamMode::Stderr => (chunk.stderr_start, chunk.stderr_end),
    }
}

fn slice_chunks(
    events: &[Value],
    chunks: &[Chunk],
    mode: StreamMode,
    start: usize,
    end: usize,
) -> JsText {
    if start >= end {
        return JsText::String(String::new());
    }
    let mut units = Vec::with_capacity(end.saturating_sub(start));
    for chunk in chunks {
        let (chunk_start, chunk_end) = chunk_span(chunk, mode);
        if chunk_end <= chunk_start || chunk_end <= start {
            continue;
        }
        if chunk_start >= end {
            break;
        }
        let take_start = start.max(chunk_start) - chunk_start;
        let take_end = end.min(chunk_end) - chunk_start;
        if take_start >= take_end {
            continue;
        }
        let Some(text) = events[chunk.event].get("text").and_then(Value::as_str) else {
            continue;
        };
        append_utf16_range(&mut units, text, take_start, take_end, chunk.ascii);
    }
    js_text_from_units(units)
}

fn full_stream_text(events: &[Value], chunks: &[Chunk], mode: StreamMode, len: usize) -> String {
    let mut text = String::with_capacity(len);
    for chunk in chunks {
        let (start, end) = chunk_span(chunk, mode);
        if end <= start {
            continue;
        }
        if let Some(value) = events[chunk.event].get("text").and_then(Value::as_str) {
            text.push_str(value);
        }
    }
    text
}

struct Snapshot {
    file: String,
    stamp: FileStamp,
    connection: Connection,
    data_version: i64,
    events: Vec<Value>,
    bytes: usize,
    index: Option<CommandIndex>,
    clean: bool,
}

impl Snapshot {
    fn ensure_index(&mut self) {
        if self.index.is_none() {
            self.index = Some(CommandIndex::build(&self.events));
        }
    }
}

static CACHE: OnceLock<Mutex<Option<Snapshot>>> = OnceLock::new();

fn cache_lock() -> MutexGuard<'static, Option<Snapshot>> {
    CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn build_snapshot(
    file: &str,
    stamp: FileStamp,
    connection: Connection,
) -> Result<Snapshot, String> {
    let mut data_version = 0i64;
    let mut events = Vec::new();
    let mut clean = false;
    for _ in 0..2 {
        let before = query_data_version(&connection)?;
        events = load_terminal_events(&connection)?;
        let after = query_data_version(&connection)?;
        data_version = after;
        if before == after {
            clean = true;
            break;
        }
    }
    if !clean {
        let after = query_data_version(&connection)?;
        data_version = after;
    }
    let bytes = estimate_events_bytes(&events);
    Ok(Snapshot {
        file: file.to_owned(),
        stamp,
        connection,
        data_version,
        events,
        bytes,
        index: None,
        clean,
    })
}

fn with_snapshot<T>(
    file: &str,
    input: &Value,
    operation: impl FnOnce(&mut Snapshot) -> Result<T, String>,
) -> Result<T, String> {
    // A short-lived store must not keep its SQLite file open in the
    // resident reader after the caller closes the store (Windows).
    if input["resident"] != true {
        let mut snapshot = build_snapshot(file, current_file_stamp(file)?, open_connection(file)?)?;
        return operation(&mut snapshot);
    }
    let stamp = match current_file_stamp(file) {
        Ok(stamp) => stamp,
        Err(error) => {
            let mut cache = cache_lock();
            if cache.as_ref().is_some_and(|snapshot| snapshot.file == file) {
                cache.take();
            }
            return Err(error);
        }
    };
    let mut cache = cache_lock();
    let same_file = cache.as_ref().is_some_and(|snapshot| {
        snapshot.file == file
            && snapshot.stamp == stamp
            && snapshot.clean
            && snapshot.bytes <= MAX_CACHE_BYTES
    });
    if same_file {
        let snapshot = cache.as_ref().expect("checked snapshot");
        if query_data_version(&snapshot.connection).ok() == Some(snapshot.data_version) {
            return operation(cache.as_mut().expect("checked snapshot"));
        }
    }
    // The main database file was replaced or its identity changed: release the
    // old handle before opening the path again. A plain commit kept the main
    // file identity and only bumped data_version, so that connection is reused.
    let reusable = cache.as_ref().is_some_and(|snapshot| {
        snapshot.file == file
            && snapshot.stamp == stamp
            && snapshot.clean
            && snapshot.bytes <= MAX_CACHE_BYTES
    });
    let previous = cache.take();
    let connection = if reusable {
        let snapshot = previous.expect("checked snapshot");
        let Snapshot { connection, .. } = snapshot;
        connection
    } else {
        drop(previous);
        open_connection(file)?
    };
    let mut snapshot = match build_snapshot(file, stamp.clone(), connection) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            let connection = open_connection(file).map_err(|_| error.clone())?;
            build_snapshot(file, stamp, connection)?
        }
    };
    let cacheable = snapshot.clean && snapshot.bytes <= MAX_CACHE_BYTES;
    if cacheable {
        let result = operation(&mut snapshot);
        if result.is_ok() {
            *cache = Some(snapshot);
        }
        result
    } else {
        drop(cache);
        operation(&mut snapshot)
    }
}

fn parse_non_negative_u64(input: &Value, field: &str, default: u64) -> Result<u64, String> {
    match input.get(field) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_u64()
            .ok_or_else(|| err(format!("invalid {field}"))),
    }
}

fn parse_preview_chars(input: &Value) -> Result<usize, String> {
    let value = match input.get("previewChars") {
        None | Some(Value::Null) => DEFAULT_PREVIEW_CHARS,
        Some(value) => {
            if let Some(number) = value.as_i64() {
                number
            } else if let Some(number) = value.as_u64() {
                return Ok(number.min(MAX_PREVIEW_CHARS as u64) as usize);
            } else {
                return Err(err("invalid previewChars"));
            }
        }
    };
    Ok(value.clamp(0, MAX_PREVIEW_CHARS) as usize)
}

fn history_events(file: &str, input: &Value) -> Result<Value, String> {
    let limit = parse_non_negative_u64(input, "limit", DEFAULT_HISTORY_LIMIT)?;
    with_snapshot(file, input, |snapshot| {
        let len = snapshot.events.len();
        let take = if limit == 0 {
            len
        } else {
            usize::try_from(limit).unwrap_or(usize::MAX).min(len)
        };
        let skip = len - take;
        Ok(Value::Array(snapshot.events[skip..].to_vec()))
    })
}

fn command_json(
    events: &[Value],
    record: &CommandRecord,
    include_output: bool,
    preview_chars: usize,
) -> Value {
    let meta = &record.meta;
    let output_offset = if include_output {
        0
    } else {
        meta.output_len.saturating_sub(preview_chars)
    };
    let mut map = Map::new();
    map.insert(
        "commandId".to_owned(),
        Value::String(meta.command_id.clone()),
    );
    map.insert("threadId".to_owned(), Value::String(meta.thread_id.clone()));
    if let Some(cwd) = &meta.cwd {
        map.insert("cwd".to_owned(), Value::String(cwd.clone()));
    }
    if let Some(command) = &meta.command {
        map.insert("command".to_owned(), Value::String(command.clone()));
    }
    map.insert("status".to_owned(), Value::String(meta.status.clone()));
    map.insert(
        "startedAt".to_owned(),
        Value::String(meta.started_at.clone()),
    );
    if let Some(ended_at) = &meta.ended_at {
        map.insert("endedAt".to_owned(), Value::String(ended_at.clone()));
    }
    if include_output {
        let stdout = full_stream_text(events, &record.chunks, StreamMode::Stdout, meta.stdout_len);
        let stderr = full_stream_text(events, &record.chunks, StreamMode::Stderr, meta.stderr_len);
        let output = full_stream_text(events, &record.chunks, StreamMode::Output, meta.output_len);
        map.insert("stdout".to_owned(), Value::String(stdout));
        map.insert("stderr".to_owned(), Value::String(stderr));
        map.insert("output".to_owned(), Value::String(output));
    } else {
        map.insert("stdout".to_owned(), Value::String(String::new()));
        map.insert("stderr".to_owned(), Value::String(String::new()));
        let preview = slice_chunks(
            events,
            &record.chunks,
            StreamMode::Output,
            output_offset,
            meta.output_len,
        );
        insert_js_text(&mut map, "output", preview);
    }
    map.insert("chunks".to_owned(), json!(meta.chunks));
    map.insert("stdoutLength".to_owned(), json!(meta.stdout_len));
    map.insert("stderrLength".to_owned(), json!(meta.stderr_len));
    map.insert("outputLength".to_owned(), json!(meta.output_len));
    map.insert("outputOffset".to_owned(), json!(output_offset));
    map.insert("outputEnd".to_owned(), json!(meta.output_len));
    map.insert(
        "outputTruncated".to_owned(),
        Value::Bool(!include_output && output_offset > 0),
    );
    Value::Object(map)
}

fn terminal_commands(file: &str, input: &Value) -> Result<Value, String> {
    let limit = parse_non_negative_u64(input, "limit", DEFAULT_COMMAND_LIMIT)?;
    let include_output = input
        .get("includeOutput")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let preview_chars = parse_preview_chars(input)?;
    let limit = usize::try_from(limit).unwrap_or(usize::MAX);
    with_snapshot(file, input, |snapshot| {
        snapshot.ensure_index();
        let events = &snapshot.events;
        let index = snapshot.index.as_ref().expect("index built");
        let mut result = Vec::new();
        for record in index.records.iter().rev().take(limit) {
            result.push(command_json(events, record, include_output, preview_chars));
        }
        Ok(Value::Array(result))
    })
}

fn terminal_command_output(file: &str, input: &Value) -> Result<Value, String> {
    let command_id = input
        .get("commandId")
        .and_then(Value::as_str)
        .ok_or_else(|| err("missing commandId"))?
        .to_owned();
    let stream = match input.get("stream") {
        None | Some(Value::Null) => "combined".to_owned(),
        Some(Value::String(stream)) => stream.clone(),
        Some(_) => return Err(err("invalid stream")),
    };
    let mode = match stream.as_str() {
        "stdout" => StreamMode::Stdout,
        "stderr" => StreamMode::Stderr,
        _ => StreamMode::Output,
    };
    let limit = match input.get("limit") {
        None | Some(Value::Null) => DEFAULT_OUTPUT_LIMIT as usize,
        Some(value) => {
            if let Some(number) = value.as_i64() {
                number.clamp(1, MAX_OUTPUT_LIMIT) as usize
            } else if let Some(number) = value.as_u64() {
                number.min(MAX_OUTPUT_LIMIT as u64) as usize
            } else {
                return Err(err("invalid limit"));
            }
        }
    };
    let requested_offset = match input.get("offset") {
        None | Some(Value::Null) => None,
        Some(value) => {
            if let Some(number) = value.as_i64() {
                Some(if number <= 0 {
                    0usize
                } else {
                    usize::try_from(number).unwrap_or(usize::MAX)
                })
            } else if let Some(number) = value.as_u64() {
                Some(usize::try_from(number).unwrap_or(usize::MAX))
            } else {
                return Err(err("invalid offset"));
            }
        }
    };
    with_snapshot(file, input, |snapshot| {
        snapshot.ensure_index();
        let events = &snapshot.events;
        let index = snapshot.index.as_ref().expect("index built");
        let Some(&position) = index.by_id.get(&command_id) else {
            return Ok(Value::Null);
        };
        let record = &index.records[position];
        let meta = &record.meta;
        let total_len = match mode {
            StreamMode::Output => meta.output_len,
            StreamMode::Stdout => meta.stdout_len,
            StreamMode::Stderr => meta.stderr_len,
        };
        let offset = match requested_offset {
            Some(offset) => offset.min(total_len),
            None => total_len.saturating_sub(limit),
        };
        let end = offset.saturating_add(limit).min(total_len);
        let text = slice_chunks(events, &record.chunks, mode, offset, end);
        let mut map = Map::new();
        map.insert("commandId".to_owned(), Value::String(command_id));
        map.insert("threadId".to_owned(), Value::String(meta.thread_id.clone()));
        map.insert("stream".to_owned(), Value::String(stream));
        map.insert("offset".to_owned(), json!(offset));
        map.insert("end".to_owned(), json!(end));
        map.insert("limit".to_owned(), json!(limit));
        map.insert("totalLength".to_owned(), json!(total_len));
        insert_js_text(&mut map, "text", text);
        map.insert("hasMoreBefore".to_owned(), Value::Bool(offset > 0));
        map.insert("hasMoreAfter".to_owned(), Value::Bool(end < total_len));
        Ok(Value::Object(map))
    })
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| err("missing file"))?;
    match input.get("kind").and_then(Value::as_str) {
        Some("events") => history_events(file, input),
        Some("commands") => terminal_commands(file, input),
        Some("output") => terminal_command_output(file, input),
        _ => Err(err("invalid kind")),
    }
}
