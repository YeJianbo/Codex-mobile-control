//! AGY CLI turn-result SQLite reads inside cmc-read.
//!
//! The long-lived worker process is reused by the caller. Every action
//! except `thinking` is stateless per call (fresh read-only connection);
//! `thinking` keeps a bounded per-reader connection cache because
//! PRAGMA data_version values are only comparable on the same
//! connection — see the cache below. All actions mirror one former JS
//! DatabaseSync helper statement-for-statement and return only decoded
//! scalars (thinking/response text for that turn's own transport, error
//! markers, step indices). Thinking-reader state (pending set,
//! emitted/native dedup, scan cursor) stays in the JS reader, which
//! applies rows through its existing diff logic at apply time — so a
//! native step event arriving mid-poll still suppresses the poll chunk.
//! The wire decoding follows agy_desktop_steps (first
//! occurrence wins, fields 20->3 thinking, 20->1 response, 24->3->1|2
//! error message, executor 1/3/12), matching agyNativeFields semantics.

use crate::agy_desktop_steps::proto::{first_bytes, first_varint, walk_fields, Wire};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn has_field(fields: &[(u64, Wire<'_>)], id: u64) -> bool {
    fields.iter().any(|(k, _)| *k == id)
}

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// JS `nested(nested(payload, outer), inner)?.toString('utf8')`:
/// absent at either level is None; a present empty field is Some("").
fn nested_text(payload: &[u8], outer: u64, inner: u64) -> Option<String> {
    let fields = walk_fields(payload).ok()?;
    let body = first_bytes(&fields, outer)?;
    let inner_fields = walk_fields(body).ok()?;
    first_bytes(&inner_fields, inner).map(lossy)
}

/// JS errorStepMessage: field 24 -> field 3 -> details, then field 1 || field 2.
/// A present-but-empty field 1 wins (empty text), exactly as the JS
/// Buffer-truthiness expression behaved.
fn error_step_message(payload: &[u8]) -> Option<String> {
    let fields = walk_fields(payload).ok()?;
    let wrapper = walk_fields(first_bytes(&fields, 24)?).ok()?;
    let details = first_bytes(&wrapper, 3)?;
    let inner = walk_fields(details).ok()?;
    if let Some(b) = first_bytes(&inner, 1) {
        return Some(lossy(b));
    }
    first_bytes(&inner, 2).map(lossy)
}

fn contains_ci(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn contains_word_eof(message: &str) -> bool {
    let bytes = message.as_bytes();
    let mut start = 0usize;
    while start + 3 <= bytes.len() {
        match bytes[start..].windows(3).position(|w| w.eq_ignore_ascii_case(b"eof")) {
            Some(off) => {
                let i = start + off;
                let before_ok = i == 0
                    || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
                let after = i + 3;
                let after_ok = after >= bytes.len()
                    || !(bytes[after].is_ascii_alphanumeric() || bytes[after] == b'_');
                if before_ok && after_ok {
                    return true;
                }
                start = i + 1;
            }
            None => return false,
        }
    }
    false
}

/// Mirrors recoveredTransportError (JS regexes, case-insensitive):
/// `^API error \(attempt \d+\): request failed:` plus one of the
/// transport-failure markers.
fn recovered_transport_error(message: &str) -> bool {
    let lower_prefix = b"api error (attempt ";
    let bytes = message.as_bytes();
    if bytes.len() <= lower_prefix.len() || !bytes[..lower_prefix.len()].eq_ignore_ascii_case(lower_prefix) {
        return false;
    }
    let mut i = lower_prefix.len();
    let digits_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start || bytes.len() - i < 18 {
        return false;
    }
    if !bytes[i..i + 18].eq_ignore_ascii_case(b"): request failed:") {
        return false;
    }
    contains_ci(bytes, b"tls: bad record mac")
        || contains_ci(bytes, b"connection reset by peer")
        || contains_ci(bytes, b"tls handshake timeout")
        || contains_word_eof(message)
}

fn trim_end_js(value: &str) -> &str {
    value.trim_end_matches(|c: char| c.is_whitespace())
}

fn open_db(file: &str, busy_ms: u64) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "unavailable".to_string())?;
    db.busy_timeout(Duration::from_millis(busy_ms))
        .map_err(|_| "unavailable".to_string())?;
    Ok(db)
}

fn payload_bytes(row: &rusqlite::Row<'_>, col: usize) -> Vec<u8> {
    match row.get_ref(col) {
        Ok(ValueRef::Blob(b)) => b.to_vec(),
        _ => Vec::new(),
    }
}

fn required_i64(input: &Value, key: &str) -> Result<i64, String> {
    input[key].as_i64().ok_or_else(|| "bad input".to_string())
}

/// First readable candidate wins (antigravity-cli, then antigravity),
/// with the same maxima semantics as readAgyNativeCursorRow.
fn cursor(input: &Value) -> Result<Value, String> {
    let files = input["files"].as_array().ok_or("bad input")?;
    for entry in files {
        let Some(file) = entry.as_str() else { continue };
        let Ok(db) = open_db(file, 100) else { continue };
        let row = db.query_row(
            "SELECT (SELECT MAX(idx) FROM steps) step,(SELECT MAX(idx) FROM executor_metadata) executor",
            [],
            |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?)),
        );
        if let Ok((step, executor)) = row {
            return Ok(json!({
                "file": file,
                "step": step.unwrap_or(-1),
                "executor": executor.unwrap_or(-1),
            }));
        }
    }
    Ok(Value::Null)
}

/// Bounded cache of thinking connections, keyed by (readerId, file).
/// PRAGMA data_version is per-connection: comparing a value read on a
/// fresh connection against a previous connection's value can spuriously
/// match while rows were committed in between, skipping them forever.
/// So a reader's connection is reused here (statements are prepared
/// per poll on that connection; this crate builds rusqlite without the
/// statement_cache feature), and
/// each entry carries a random generation token issued when the
/// connection was opened. The caller echoes (generation, lastVersion);
/// the unchanged fast path requires a cache hit with the same
/// generation and both version records equal to the version read on
/// that very connection. Cache miss (first poll, file switch, eviction,
/// explicit release, worker restart) always reads steps once, and the
/// reply carries the entry's generation for the next comparison.
const THINKING_CACHE_MAX: usize = 8;

struct CachedThinkingReader {
    conn: Connection,
    generation: String,
    last_version: Option<i64>,
}

struct ThinkingCache {
    entries: HashMap<String, CachedThinkingReader>,
    order: Vec<String>,
}

fn thinking_cache() -> &'static Mutex<ThinkingCache> {
    static CACHE: OnceLock<Mutex<ThinkingCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(ThinkingCache {
            entries: HashMap::new(),
            order: Vec::new(),
        })
    })
}

fn fresh_generation() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}-{:x}-{:x}", std::process::id(), nanos, seq)
}

fn thinking_key(reader_id: &str, file: &str) -> String {
    format!("{reader_id}\u{1f}{file}")
}

fn cache_touch(cache: &mut ThinkingCache, key: &str) {
    if let Some(pos) = cache.order.iter().position(|k| k == key) {
        cache.order.remove(pos);
    }
    cache.order.push(key.to_string());
}

fn cache_insert(cache: &mut ThinkingCache, key: &str, entry: CachedThinkingReader) {
    while cache.order.len() >= THINKING_CACHE_MAX {
        let oldest = cache.order.remove(0);
        cache.entries.remove(&oldest);
    }
    cache.entries.insert(key.to_string(), entry);
    cache.order.push(key.to_string());
}

fn cache_remove(cache: &mut ThinkingCache, key: &str) {
    cache.entries.remove(key);
    cache.order.retain(|k| k != key);
}

/// One thinking poll on the reader's cached connection. The caller owns
/// pending/emitted/native state and diffs the decoded rows itself.
fn thinking(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("bad input")?;
    let scan_from = required_i64(input, "scanFromStep")?;
    let caller_version = input["lastDataVersion"].as_i64().unwrap_or(-1);
    let force = input["force"].as_bool().unwrap_or(false);
    let pending: Vec<i64> = input["pending"]
        .as_array()
        .ok_or("bad input")?
        .iter()
        .filter_map(Value::as_i64)
        .collect();
    let reader_id = input["readerId"].as_str().unwrap_or("");
    let known_generation = input["connectionGeneration"].as_str().unwrap_or("");
    // No readerId (legacy callers): an ephemeral key can never hit, so
    // the poll always reads — correct, just uncached.
    let key = if reader_id.is_empty() {
        format!("ephemeral\u{1f}{}\u{1f}{file}", fresh_generation())
    } else {
        thinking_key(reader_id, file)
    };
    let mut cache = thinking_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let created = !cache.entries.contains_key(&key);
    if created {
        let conn = open_db(file, 5)?;
        cache_insert(
            &mut cache,
            &key,
            CachedThinkingReader {
                conn,
                generation: fresh_generation(),
                last_version: None,
            },
        );
    } else {
        cache_touch(&mut cache, &key);
    }
    let mut broken = false;
    let (generation, version, can_skip) = {
        let entry = cache
            .entries
            .get_mut(&key)
            .expect("thinking cache entry");
        match entry.conn.query_row("PRAGMA data_version", [], |r| r.get(0)) {
            Ok(v) => {
                let can_skip = !created
                    && !force
                    && known_generation == entry.generation
                    && entry.last_version == Some(v)
                    && caller_version == v;
                (entry.generation.clone(), v, can_skip)
            }
            Err(_) => {
                broken = true;
                (entry.generation.clone(), -1, false)
            }
        }
    };
    if broken {
        // Drop the broken connection: the next poll reopens and, being a
        // fresh generation, reads steps instead of trusting any version.
        cache_remove(&mut cache, &key);
        return Err("unavailable".to_string());
    }
    if can_skip {
        return Ok(json!({"unchanged": true, "version": version, "generation": generation}));
    }
    let (pending_rows, step_rows) = {
        let entry = cache
            .entries
            .get_mut(&key)
            .expect("thinking cache entry");
        let mut pending_rows = Vec::with_capacity(pending.len());
        {
            let mut stmt = entry
                .conn
                .prepare(
                    "SELECT status,step_payload FROM steps WHERE idx=?1 AND step_type=15",
                )
                .map_err(|e| e.to_string())?;
            for idx in pending {
                let row = stmt.query_row([idx], |r| {
                    Ok((r.get::<_, i64>(0)?, payload_bytes(r, 1)))
                });
                match row {
                    Ok((status, payload)) => {
                        pending_rows.push(json!({
                            "idx": idx,
                            "status": status,
                            "thinking": nested_text(&payload, 20, 3),
                        }));
                    }
                    Err(rusqlite::Error::QueryReturnedNoRows) => {
                        pending_rows.push(json!({"idx": idx, "status": null}));
                    }
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        let mut step_rows = Vec::new();
        {
            let mut stmt = entry
                .conn
                .prepare(
                    "SELECT idx,status,step_payload FROM steps WHERE step_type=15 AND idx>?1 ORDER BY idx ASC",
                )
                .map_err(|e| e.to_string())?;
            let steps = stmt
                .query_map([scan_from], |r| {
                    Ok(json!({
                        "idx": r.get::<_, i64>(0)?,
                        "status": r.get::<_, i64>(1)?,
                        "thinking": nested_text(&payload_bytes(r, 2), 20, 3),
                    }))
                })
                .map_err(|e| e.to_string())?;
            for row in steps {
                step_rows.push(row.map_err(|e| e.to_string())?);
            }
        }
        (pending_rows, step_rows)
    };
    // Record the version only after both queries succeeded, on this
    // connection; a failed poll re-reads next beat.
    if let Some(entry) = cache.entries.get_mut(&key) {
        entry.last_version = Some(version);
    }
    Ok(json!({"version": version, "generation": generation, "pending": pending_rows, "steps": step_rows}))
}

/// Explicit release of one reader's cached connection (reader close).
/// Bounded eviction remains as the backstop for lost releases.
fn thinking_release(input: &Value) -> Result<Value, String> {
    let reader_id = input["readerId"].as_str().unwrap_or("");
    let file = input["file"].as_str().unwrap_or("");
    if reader_id.is_empty() || file.is_empty() {
        return Ok(json!(true));
    }
    let key = thinking_key(reader_id, file);
    let mut cache = thinking_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache_remove(&mut cache, &key);
    Ok(json!(true))
}

struct NativeLast {
    idx: i64,
    step_type: i64,
    status: i64,
    payload: Vec<u8>,
}

fn last_step(db: &Connection) -> Result<Option<NativeLast>, String> {
    let row = db.query_row(
        "SELECT idx,step_type,status,step_payload FROM steps ORDER BY idx DESC LIMIT 1",
        [],
        |r| {
            Ok(NativeLast {
                idx: r.get(0)?,
                step_type: r.get(1)?,
                status: r.get(2)?,
                payload: payload_bytes(r, 3),
            })
        },
    );
    match row {
        Ok(last) => Ok(Some(last)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn last_executor(db: &Connection) -> Result<Option<(i64, Vec<u8>)>, String> {
    let row = db.query_row(
        "SELECT idx,data FROM executor_metadata ORDER BY idx DESC LIMIT 1",
        [],
        |r| Ok((r.get::<_, i64>(0)?, payload_bytes(r, 1))),
    );
    match row {
        Ok(v) => Ok(Some(v)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn error_rows_desc(db: &Connection) -> Result<Vec<(i64, Vec<u8>)>, String> {
    let mut stmt = db
        .prepare("SELECT idx,step_payload FROM steps WHERE step_type=17 ORDER BY idx DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, payload_bytes(r, 1))))
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// Executor gate shared by native completion and reconcile:
/// termination_reason 4 (NO_TOOL_CALL), field 3 is the last step, and
/// no execution_error field 12.
fn executor_matches(data: &[u8], last_idx: i64) -> bool {
    let Ok(state) = walk_fields(data) else {
        return false;
    };
    first_varint(&state, 1) == Some(4)
        && first_varint(&state, 3) == u64::try_from(last_idx).ok()
        && !has_field(&state, 12)
}

fn native_completed(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("bad input")?;
    let before_step = required_i64(input, "beforeStep")?;
    let before_executor = required_i64(input, "beforeExecutor")?;
    let db = open_db(file, 100)?;
    let user: Option<i64> = db
        .query_row(
            "SELECT MAX(idx) idx FROM steps WHERE step_type=14",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let Some(user_idx) = user else { return Ok(Value::Null) };
    if user_idx <= before_step {
        return Ok(Value::Null);
    }
    let Some(last) = last_step(&db)? else {
        return Ok(Value::Null);
    };
    if last.idx <= user_idx || last.step_type != 15 || last.status != 3 {
        return Ok(Value::Null);
    }
    let Some((executor_idx, executor_data)) = last_executor(&db)? else {
        return Ok(Value::Null);
    };
    if executor_idx <= before_executor || !executor_matches(&executor_data, last.idx) {
        return Ok(Value::Null);
    }
    let response = nested_text(&last.payload, 20, 1).filter(|s| !s.is_empty());
    let Some(response) = response else {
        return Ok(Value::Null);
    };
    for (idx, payload) in error_rows_desc(&db)? {
        if idx > last.idx {
            return Ok(Value::Null);
        }
        if idx > before_step {
            let message = error_step_message(&payload).unwrap_or_default();
            if !recovered_transport_error(&message) {
                return Ok(Value::Null);
            }
        }
    }
    Ok(json!({"response": response, "lastIdx": last.idx}))
}

fn executor_contradicts(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("bad input")?;
    let before_executor = required_i64(input, "beforeExecutor")?;
    let db = match open_db(file, 100) {
        Ok(db) => db,
        Err(_) => return Ok(json!(false)),
    };
    let executor = match last_executor(&db) {
        Ok(v) => v,
        Err(_) => return Ok(json!(false)),
    };
    let Some((executor_idx, data)) = executor else {
        return Ok(json!(false));
    };
    if executor_idx <= before_executor {
        return Ok(json!(false));
    }
    let Ok(state) = walk_fields(&data) else {
        return Ok(json!(false));
    };
    Ok(json!(first_varint(&state, 1) != Some(4) || has_field(&state, 12)))
}

fn stale_or_recovered(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("bad input")?;
    let before_step = required_i64(input, "beforeStep")?;
    let error = input["error"].as_str().ok_or("bad input")?;
    let db = match open_db(file, 100) {
        Ok(db) => db,
        Err(_) => return Ok(json!(false)),
    };
    let rows = match error_rows_desc(&db) {
        Ok(rows) => rows,
        Err(_) => return Ok(json!(false)),
    };
    let mut historical = false;
    for (idx, payload) in rows {
        let message = error_step_message(&payload);
        if idx > before_step {
            match &message {
                Some(m) if !m.is_empty() && recovered_transport_error(m) => {}
                _ => return Ok(json!(false)),
            }
        } else if message.as_deref() == Some(error) {
            historical = true;
        }
    }
    Ok(json!(historical))
}

fn reconcile_sqlite(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("bad input")?;
    let before_step = required_i64(input, "beforeStep")?;
    let before_executor = required_i64(input, "beforeExecutor")?;
    let result = input["result"].as_object().ok_or("bad input")?;
    let error_text = result.get("error").and_then(Value::as_str).unwrap_or("");
    let result_response = result.get("response").and_then(Value::as_str);
    let db = open_db(file, 100)?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    let outcome = reconcile_sqlite_inner(&db, input, result, error_text, result_response, before_step, before_executor);
    let _ = db.execute_batch("ROLLBACK");
    outcome
}

fn reconcile_sqlite_inner(
    db: &Connection,
    input: &Value,
    result: &serde_json::Map<String, Value>,
    error_text: &str,
    result_response: Option<&str>,
    before_step: i64,
    before_executor: i64,
) -> Result<Value, String> {
    let user: Option<i64> = db
        .query_row(
            "SELECT MAX(idx) idx FROM steps WHERE step_type=14",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let Some(user_idx) = user else { return Ok(Value::Null) };
    if user_idx <= before_step {
        return Ok(Value::Null);
    }
    let Some(last) = last_step(db)? else {
        return Ok(Value::Null);
    };
    if last.idx <= user_idx || last.step_type != 15 || last.status != 3 {
        return Ok(Value::Null);
    }
    let Some((executor_idx, executor_data)) = last_executor(db)? else {
        return Ok(Value::Null);
    };
    if executor_idx <= before_executor || !executor_matches(&executor_data, last.idx) {
        return Ok(Value::Null);
    }
    let response = nested_text(&last.payload, 20, 1).filter(|s| !s.is_empty());
    let Some(response) = response else {
        return Ok(Value::Null);
    };
    let result_matches = result_response
        .map(|r| trim_end_js(&response) == trim_end_js(r))
        .unwrap_or(false);
    let streamed_text = input["streamed"]
        .as_object()
        .and_then(|m| m.get(&last.idx.to_string()))
        .and_then(Value::as_str);
    let streamed_matches = recovered_transport_error(error_text)
        && streamed_text
            .map(|s| trim_end_js(&response) == trim_end_js(s))
            .unwrap_or(false);
    if !result_matches && !streamed_matches {
        return Ok(Value::Null);
    }
    let mut historical = false;
    for (idx, payload) in error_rows_desc(db)? {
        if idx > last.idx {
            return Ok(Value::Null);
        }
        let message = error_step_message(&payload);
        if idx > before_step {
            match &message {
                Some(m) if !m.is_empty() && recovered_transport_error(m) => {}
                _ => return Ok(Value::Null),
            }
        } else if message.as_deref() == Some(error_text) {
            historical = true;
        }
    }
    if !historical && !recovered_transport_error(error_text) {
        return Ok(Value::Null);
    }
    let mut completed = result.clone();
    completed.remove("error");
    completed.insert("status".to_string(), json!("SUCCESS"));
    completed.insert(
        "response".to_string(),
        match result_response {
            Some(r) if result_matches => Value::String(r.to_string()),
            _ => Value::String(response),
        },
    );
    Ok(Value::Object(completed))
}

#[derive(Clone)]
struct TranscriptBoundary {
    file_size: u64,
    last_answer: String,
    last_user_offset: i64,
    user_count: u64,
}

struct TranscriptCandidate {
    candidate: Option<String>,
}

fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

// Preserve JS property order and number formatting for structured answers.
fn parse_transcript_record(line: &str) -> Option<(String, String)> {
    use crate::js_value::{js_stringify, JVal};
    let root = serde_json::from_str::<JVal>(line).ok()?;
    let kind = root.get("type")?.as_str()?;
    let content = match (kind, root.get("content")) {
        ("PLANNER_RESPONSE", Some(JVal::Str(text))) => text.clone(),
        ("PLANNER_RESPONSE", Some(JVal::Arr(parts))) => parts
            .iter()
            .filter_map(|item| item.get("text").and_then(JVal::as_str))
            .collect(),
        (_, None | Some(JVal::Null)) => String::new(),
        ("PLANNER_RESPONSE", Some(other)) => js_stringify(other),
        _ => String::new(),
    };
    Some((kind.to_owned(), content))
}

fn update_transcript_boundary(
    kind: &str,
    content: String,
    end: i64,
    last_answer: &mut String,
    user_count: &mut u64,
    last_user_offset: &mut i64,
) {
    if kind == "USER_INPUT" {
        last_answer.clear();
        *user_count += 1;
        *last_user_offset = end;
    } else if kind == "PLANNER_RESPONSE" && !js_trim(&content).is_empty() {
        *last_answer = content;
    }
}

/// Mirrors agyTranscriptBoundary over a decoded transcript string.
fn transcript_boundary_text(text: &str) -> TranscriptBoundary {
    let mut last_answer = String::new();
    let mut user_count = 0u64;
    let mut last_user_offset = -1i64;
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut pos = 0usize;
    loop {
        let end = match bytes[start..].iter().position(|&b| b == b'\n') {
            Some(offset) => start + offset,
            None => bytes.len(),
        };
        let has_newline = end < bytes.len();
        let line = &text[start..end];
        pos += line.len() + if has_newline { 1 } else { 0 };
        if let Some((kind, content)) = parse_transcript_record(js_trim(line)) {
            update_transcript_boundary(
                &kind,
                content,
                pos as i64,
                &mut last_answer,
                &mut user_count,
                &mut last_user_offset,
            );
        }
        if !has_newline {
            break;
        }
        start = end + 1;
        if start == bytes.len() {
            break;
        }
    }
    TranscriptBoundary {
        file_size: text.len() as u64,
        last_answer,
        last_user_offset,
        user_count,
    }
}

/// Streaming form of transcript_boundary_text for whole-file cursor capture.
fn read_transcript_boundary(path: &Path) -> Option<TranscriptBoundary> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut last_answer = String::new();
    let mut user_count = 0u64;
    let mut last_user_offset = -1i64;
    let mut pos = 0u64;
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        let n = reader.read_until(b'\n', &mut buffer).ok()?;
        if n == 0 {
            break;
        }
        pos += n as u64;
        let line = String::from_utf8_lossy(&buffer);
        if let Some((kind, content)) = parse_transcript_record(js_trim(line.as_ref())) {
            update_transcript_boundary(
                &kind,
                content,
                pos as i64,
                &mut last_answer,
                &mut user_count,
                &mut last_user_offset,
            );
        }
    }
    Some(TranscriptBoundary {
        file_size: pos,
        last_answer,
        last_user_offset,
        user_count,
    })
}

fn effective_transcript_path(file: &str) -> PathBuf {
    let path = Path::new(file);
    let full = path.with_file_name("transcript_full.jsonl");
    if full.exists() {
        full
    } else {
        path.to_path_buf()
    }
}

/// Read exactly [start, size-at-open), with a short
/// read (file truncated mid-read) returning None so the whole fallback runs.
fn read_transcript_range(path: &Path, start: u64) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if start > size {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let length = usize::try_from(size - start).ok()?;
    let mut buffer = vec![0u8; length];
    let mut read = 0usize;
    while read < length {
        let n = file.read(&mut buffer[read..]).ok()?;
        if n == 0 {
            break;
        }
        read += n;
    }
    if read == length {
        Some(buffer)
    } else {
        None
    }
}

fn boundary_from_segment_slice(bytes: &[u8], offset: i64) -> TranscriptBoundary {
    if offset < 0 {
        return transcript_boundary_text("");
    }
    let index = usize::try_from(offset)
        .unwrap_or(usize::MAX)
        .min(bytes.len());
    if index >= bytes.len() {
        return transcript_boundary_text("");
    }
    let text = String::from_utf8_lossy(&bytes[index..]);
    transcript_boundary_text(&text)
}

fn transcript_reply_candidate_whole(
    effective: &Path,
    capture_prev: &str,
    capture_users: Option<i64>,
    capture_last_user: i64,
    marker_offset: Option<i64>,
    start: i64,
) -> TranscriptCandidate {
    let Ok(bytes) = std::fs::read(effective) else {
        return TranscriptCandidate { candidate: None };
    };
    if bytes.is_empty() {
        return TranscriptCandidate { candidate: None };
    }
    let content = String::from_utf8_lossy(&bytes).into_owned();
    if content.is_empty() {
        return TranscriptCandidate { candidate: None };
    }
    let whole = transcript_boundary_text(&content);
    if whole.user_count == 0 {
        return TranscriptCandidate { candidate: None };
    }
    let slice = if start > 0 {
        let index = usize::try_from(start)
            .unwrap_or(usize::MAX)
            .min(content.len());
        if index >= content.len() {
            String::new()
        } else {
            let encoded = content.as_bytes();
            String::from_utf8_lossy(&encoded[index..]).into_owned()
        }
    } else {
        content.clone()
    };
    let slice_boundary = transcript_boundary_text(&slice);
    let advanced = marker_offset.is_some()
        || capture_users.map_or(false, |users| whole.user_count as i64 > users)
        || slice_boundary.user_count > 0
        || capture_users.is_none()
        || (capture_prev.is_empty() && start >= capture_last_user);
    if !slice_boundary.last_answer.is_empty() && advanced {
        return TranscriptCandidate {
            candidate: Some(slice_boundary.last_answer),
        };
    }
    let settle = !whole.last_answer.is_empty()
        && whole.last_answer.as_str() != capture_prev
        && match capture_users {
            Some(users) => whole.user_count as i64 > users,
            None => start == 0,
        };
    if settle {
        return TranscriptCandidate {
            candidate: Some(whole.last_answer),
        };
    }
    TranscriptCandidate { candidate: None }
}

fn transcript_reply_candidate_segment(
    effective: &Path,
    capture_offset: Option<i64>,
    capture_prev: &str,
    capture_users: Option<i64>,
    capture_last_user: i64,
    marker_offset: Option<i64>,
    start: i64,
) -> TranscriptCandidate {
    let segment_start = match capture_offset {
        Some(capture) if capture < start => capture,
        _ => start,
    };
    if start < 0 || segment_start < 0 {
        return transcript_reply_candidate_whole(
            effective,
            capture_prev,
            capture_users,
            capture_last_user,
            marker_offset,
            start,
        );
    }
    let Some(bytes) = read_transcript_range(effective, segment_start as u64) else {
        return transcript_reply_candidate_whole(
            effective,
            capture_prev,
            capture_users,
            capture_last_user,
            marker_offset,
            start,
        );
    };
    let slice_boundary = boundary_from_segment_slice(&bytes, start - segment_start);
    let capture_boundary = match capture_offset {
        Some(capture) if capture != start => {
            boundary_from_segment_slice(&bytes, capture - segment_start)
        }
        _ => slice_boundary.clone(),
    };
    let users_since_capture = capture_offset.map(|_| capture_boundary.user_count);
    let whole_users: Option<i64> = match (capture_users, users_since_capture) {
        (Some(users), Some(since)) => Some(users.saturating_add(since as i64)),
        _ => {
            if start == 0 {
                Some(slice_boundary.user_count as i64)
            } else {
                None
            }
        }
    };
    if whole_users == Some(0) {
        return TranscriptCandidate { candidate: None };
    }
    let advanced = marker_offset.is_some()
        || users_since_capture.map_or(false, |since| since > 0)
        || slice_boundary.user_count > 0
        || capture_users.is_none()
        || (capture_prev.is_empty() && start >= capture_last_user);
    if !slice_boundary.last_answer.is_empty() && advanced {
        return TranscriptCandidate {
            candidate: Some(slice_boundary.last_answer),
        };
    }
    let settle = !capture_boundary.last_answer.is_empty()
        && capture_boundary.last_answer.as_str() != capture_prev
        && match capture_users {
            Some(_) => users_since_capture.map_or(false, |since| since > 0),
            None => start == 0,
        };
    if settle {
        return TranscriptCandidate {
            candidate: Some(capture_boundary.last_answer),
        };
    }
    TranscriptCandidate { candidate: None }
}

fn transcript_cursor(input: &Value) -> Result<Value, String> {
    let candidates = input["candidates"].as_array().ok_or("bad input")?;
    let fallback = input["fallback"].as_str().ok_or("bad input")?;
    let mut chosen = fallback.to_owned();
    for candidate in candidates {
        let Some(candidate) = candidate.as_str() else {
            continue;
        };
        if !candidate.is_empty() && Path::new(candidate).exists() {
            chosen = candidate.to_owned();
            break;
        }
    }
    let (file_size, last_answer, last_user_offset, user_count) =
        match read_transcript_boundary(Path::new(&chosen)) {
            Some(boundary) => (
                boundary.file_size,
                boundary.last_answer,
                boundary.last_user_offset,
                boundary.user_count,
            ),
            None => (0, String::new(), -1, 0),
        };
    Ok(json!({
        "file": chosen,
        "fileSize": file_size,
        "prevText": last_answer,
        "lastUserOffset": last_user_offset,
        "userCount": user_count,
    }))
}

fn transcript_candidate(input: &Value) -> Result<Value, String> {
    let Some(file) = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
    else {
        return Ok(json!({"candidate": Value::Null}));
    };
    let capture_offset = input.get("offset").and_then(Value::as_i64);
    let capture_prev = input
        .get("prevText")
        .and_then(Value::as_str)
        .unwrap_or("");
    let capture_users = input.get("userCount").and_then(Value::as_i64);
    let capture_last_user = input
        .get("lastUserOffset")
        .and_then(Value::as_i64)
        .unwrap_or(-1);
    let marker_offset = input.get("markerOffset").and_then(Value::as_i64);
    let effective = effective_transcript_path(file);
    let start = marker_offset.or(capture_offset).unwrap_or(0);
    let candidate = if capture_users.is_none() && start > 0 {
        transcript_reply_candidate_whole(
            &effective,
            capture_prev,
            capture_users,
            capture_last_user,
            marker_offset,
            start,
        )
    } else {
        transcript_reply_candidate_segment(
            &effective,
            capture_offset,
            capture_prev,
            capture_users,
            capture_last_user,
            marker_offset,
            start,
        )
    };
    Ok(json!({
        "candidate": candidate.candidate.map(Value::String).unwrap_or(Value::Null),
    }))
}

pub fn run(input: &Value) -> Result<Value, String> {
    match input["action"].as_str() {
        Some("cursor") => cursor(input),
        Some("thinking") => thinking(input),
        Some("thinking_release") => thinking_release(input),
        Some("native_completed") => native_completed(input),
        Some("executor_contradicts") => executor_contradicts(input),
        Some("stale_or_recovered") => stale_or_recovered(input),
        Some("reconcile_sqlite") => reconcile_sqlite(input),
        Some("transcript_cursor") => transcript_cursor(input),
        Some("transcript_candidate") => transcript_candidate(input),
        _ => Err("unknown action".to_string()),
    }
}
