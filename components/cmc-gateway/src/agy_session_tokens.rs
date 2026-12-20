//! Aggregate single-session AGY token usage inside cmc-read.
//! Prefers native `gen_metadata` protobuf blobs with SHA-256 prefix resume
//! verification, then falls back to `agy_session_totals` + `usage` in analytics
//! SQLite. Model normalization and cross-session window scaling stay in Node so
//! CONTEXT_STEPS and baselines have one source of truth.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ring::digest::{Context, SHA256};
use rusqlite::{params_from_iter, types::ValueRef, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const MAX_SAFE_INTEGER: u128 = 9_007_199_254_740_991;
const MAX_BLOB_LEN: i64 = 16_777_216;
const MAX_CACHE_ENTRIES: usize = 32;
const MAX_COMPACTION_PEAKS: usize = 16;
const MAX_CONVERSATIONS: usize = 8;
const DEFAULT_MIN_INPUT: f64 = 64_000.0;
const DEFAULT_DROP_RATIO: f64 = 0.55;
const BUSY_TIMEOUT: Duration = Duration::from_millis(100);
const STATE_BUSY_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionSnapshot {
    source: &'static str,
    input: f64,
    cached: f64,
    output: f64,
    reasoning: f64,
    total: f64,
    last: Option<f64>,
    context: Option<f64>,
    last_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    max_context: f64,
    compaction_peaks: Vec<f64>,
}

#[derive(Default, Clone)]
struct Accumulator {
    seen: HashSet<(Option<String>, String)>,
    input: f64,
    cached: f64,
    output: f64,
    reasoning: f64,
    last: Option<f64>,
    context: Option<f64>,
    last_model: Option<String>,
    max_context: f64,
    prev_input: f64,
    prev_context: f64,
    prev_model: String,
    compaction_peaks: Vec<f64>,
}

impl Accumulator {
    fn record_peak(&mut self, peak: f64) {
        if self.compaction_peaks.len() >= MAX_COMPACTION_PEAKS {
            self.compaction_peaks.remove(0);
        }
        self.compaction_peaks.push(peak);
    }

    fn accumulate(&mut self, row: GenerationRow, model_hint: &str, min_input: f64, ratio: f64) {
        if let Some(ref message_id) = row.message_id {
            if !message_id.is_empty() {
                let key = (row.model.clone(), message_id.clone());
                if !self.seen.insert(key) {
                    return;
                }
            }
        }
        let cached = metric(row.cached);
        let input = metric(row.input) + cached + metric(row.cache_write);
        let output = metric(row.output);
        let step_context = input + output;
        let step_model = {
            let m = row.model.as_deref().map(normalize_agy_model).unwrap_or_default();
            if m.is_empty() {
                normalize_agy_model(model_hint)
            } else {
                m
            }
        };
        if self.prev_input >= min_input
            && input > 0.0
            && input < self.prev_input * ratio
            && (step_model.is_empty() || self.prev_model.is_empty() || step_model == self.prev_model)
        {
            self.record_peak(self.prev_context);
        }
        self.input += input;
        self.cached += cached;
        self.output += output;
        self.reasoning += metric(row.reasoning);
        if step_context > 0.0 {
            self.last = Some(step_context);
            self.context = Some(step_context);
            if step_context > self.max_context {
                self.max_context = step_context;
            }
            self.prev_input = input;
            self.prev_context = step_context;
        } else if self.last.is_none() {
            self.last = Some(0.0);
            self.context = Some(0.0);
        }
        if let Some(raw_model) = row.model {
            if !raw_model.is_empty() && !starts_with_ignore_ascii_case(&raw_model, "MODEL_PLACEHOLDER_")
            {
                self.last_model = Some(raw_model);
            }
        }
        if !step_model.is_empty() {
            self.prev_model = step_model;
        }
    }

    fn into_snapshot(self, source: &'static str) -> Option<SessionSnapshot> {
        if self.last.is_none() && self.input == 0.0 && self.output == 0.0 && self.reasoning == 0.0 {
            return None;
        }
        Some(SessionSnapshot {
            source,
            input: self.input,
            cached: self.cached,
            output: self.output,
            reasoning: self.reasoning,
            total: self.input + self.output,
            last: self.last,
            context: self.context,
            last_model: self.last_model,
            model_hint: None,
            session: None,
            max_context: self.max_context,
            compaction_peaks: self.compaction_peaks,
        })
    }
}

struct GenerationRow {
    model: Option<String>,
    message_id: Option<String>,
    input: f64,
    cached: f64,
    cache_write: f64,
    output: f64,
    reasoning: f64,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct AnalyticsUsage {
    model: Value,
    message_id: Value,
    input: Value,
    cached: Value,
    cache_write: Value,
    output: Value,
    reasoning: Value,
}

struct NativeStep {
    last_idx: i64,
    digest: String,
    model_hint: String,
    min_input_bits: u64,
    ratio_bits: u64,
    state: Accumulator,
}

struct NativeCacheEntry {
    signature: String,
    tokens: Option<SessionSnapshot>,
    step: Option<NativeStep>,
}

struct AnalyticsCacheEntry {
    signature: String,
    tokens: Option<SessionSnapshot>,
}

struct LruCache<V> {
    order: VecDeque<String>,
    map: HashMap<String, V>,
}

impl<V> Default for LruCache<V> {
    fn default() -> Self {
        Self {
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }
}

impl<V> LruCache<V> {
    fn get(&self, key: &str) -> Option<&V> {
        self.map.get(key)
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|item| item == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_owned());
    }

    fn insert(&mut self, key: String, value: V) {
        self.touch(&key);
        self.map.insert(key, value);
        while self.map.len() > MAX_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
    }
}

#[derive(Default)]
struct Caches {
    native: LruCache<NativeCacheEntry>,
    analytics: LruCache<AnalyticsCacheEntry>,
}

static CACHES: OnceLock<Mutex<Caches>> = OnceLock::new();

fn caches() -> &'static Mutex<Caches> {
    CACHES.get_or_init(|| Mutex::new(Caches::default()))
}

fn metric(value: f64) -> f64 {
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        0.0
    }
}

fn json_metric(value: &Value) -> f64 {
    value.as_f64().map(metric).unwrap_or(0.0)
}

fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len() && s.is_char_boundary(prefix.len()) && s[..prefix.len()].eq_ignore_ascii_case(prefix)
}

fn strip_prefix_ignore_ascii_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    starts_with_ignore_ascii_case(s, prefix).then(|| &s[prefix.len()..])
}

fn strip_effort_suffix(s: &str) -> &str {
    const EFFORTS: &[&str] = &["xhigh", "medium", "high", "max", "low"];
    let trimmed_end = s.trim_end();
    if let Some(without_close) = trimmed_end.strip_suffix(')') {
        if let Some(open) = without_close.rfind('(') {
            let inside = &without_close[open + 1..];
            if EFFORTS.iter().any(|e| inside.eq_ignore_ascii_case(e)) {
                return without_close[..open].trim();
            }
        }
    }
    s.trim()
}

fn strip_dash_effort(s: &str) -> &str {
    const EFFORTS: &[&str] = &["xhigh", "medium", "high", "max", "low"];
    if let Some(dash) = s.rfind('-') {
        let suffix = &s[dash + 1..];
        if EFFORTS.iter().any(|e| suffix.eq_ignore_ascii_case(e)) {
            return s[..dash].trim();
        }
    }
    s
}

pub(crate) fn normalize_agy_model(model: &str) -> String {
    let mut value = model.trim();
    if value.is_empty() || starts_with_ignore_ascii_case(value, "MODEL_PLACEHOLDER_") {
        return String::new();
    }
    if let Some(rest) = strip_prefix_ignore_ascii_case(value, "antigravity::") {
        let rest = strip_prefix_ignore_ascii_case(rest, "desktop/")
            .or_else(|| strip_prefix_ignore_ascii_case(rest, "acp/"))
            .unwrap_or(rest);
        value = rest.trim();
    }
    value = strip_effort_suffix(value);
    value = strip_dash_effort(value);
    let lower = value.to_lowercase();
    if lower.chars().any(char::is_whitespace) {
        let mut out = String::with_capacity(lower.len());
        let mut in_ws = false;
        for ch in lower.chars() {
            if ch.is_whitespace() {
                if !in_ws {
                    out.push('-');
                    in_ws = true;
                }
            } else {
                out.push(ch);
                in_ws = false;
            }
        }
        out
    } else {
        lower
    }
}

enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn read_varint(data: &[u8], offset: &mut usize) -> Result<u64, &'static str> {
    let mut value: u128 = 0;
    let mut shift: u32 = 0;
    for _ in 0..10 {
        if *offset >= data.len() {
            return Err("Truncated generation integer");
        }
        let byte = data[*offset];
        *offset += 1;
        value += u128::from(byte & 0x7f) << shift;
        if (byte & 0x80) == 0 {
            if value > MAX_SAFE_INTEGER {
                return Err("Invalid generation integer");
            }
            return Ok(value as u64);
        }
        shift += 7;
    }
    Err("Truncated generation integer")
}

fn native_fields(data: &[u8]) -> Result<Vec<(u64, Field<'_>)>, &'static str> {
    let mut offset = 0usize;
    let mut values: Vec<(u64, Field<'_>)> = Vec::new();
    while offset < data.len() {
        let tag = read_varint(data, &mut offset)?;
        let field = tag / 8;
        let wire = tag % 8;
        if field == 0 {
            return Err("Invalid generation field");
        }
        match wire {
            0 => {
                let value = read_varint(data, &mut offset)?;
                if !values.iter().any(|(k, _)| *k == field) {
                    values.push((field, Field::Varint(value)));
                }
            }
            2 => {
                let size = usize::try_from(read_varint(data, &mut offset)?)
                    .map_err(|_| "Truncated generation field")?;
                let end = offset
                    .checked_add(size)
                    .filter(|&e| e <= data.len())
                    .ok_or("Truncated generation field")?;
                if !values.iter().any(|(k, _)| *k == field) {
                    values.push((field, Field::Bytes(&data[offset..end])));
                }
                offset = end;
            }
            1 => {
                offset = offset
                    .checked_add(8)
                    .filter(|&e| e <= data.len())
                    .ok_or("Truncated generation field")?;
            }
            5 => {
                offset = offset
                    .checked_add(4)
                    .filter(|&e| e <= data.len())
                    .ok_or("Truncated generation field")?;
            }
            _ => return Err("Unsupported generation wire type"),
        }
    }
    Ok(values)
}

fn field_get<'a, 'b>(fields: &'b [(u64, Field<'a>)], id: u64) -> Option<&'b Field<'a>> {
    fields.iter().find_map(|(k, v)| (*k == id).then_some(v))
}

fn field_varint(fields: &[(u64, Field<'_>)], id: u64) -> f64 {
    match field_get(fields, id) {
        Some(Field::Varint(v)) => *v as f64,
        _ => 0.0,
    }
}

// Match JS `metadata.get(a) || metadata.get(b) || ...`: an empty buffer is
// truthy and stops fallback; only missing fields and Varint(0) are falsy.
fn first_truthy_text(fields: &[(u64, Field<'_>)], ids: &[u64]) -> String {
    for &id in ids {
        if let Some(value) = field_get(fields, id) {
            match value {
                Field::Bytes(bytes) => return String::from_utf8_lossy(bytes).into_owned(),
                Field::Varint(0) => continue,
                Field::Varint(_) => return String::new(),
            }
        }
    }
    String::new()
}

fn decode_generation_usage(bytes: &[u8]) -> Result<Option<GenerationRow>, &'static str> {
    let top = native_fields(bytes)?;
    let Some(Field::Bytes(chat_bytes)) = field_get(&top, 1) else {
        return Ok(None);
    };
    let metadata = native_fields(chat_bytes)?;
    let Some(Field::Bytes(raw_usage)) = field_get(&metadata, 4) else {
        return Ok(None);
    };
    let usage = native_fields(raw_usage)?;
    let model = first_truthy_text(&metadata, &[19, 22, 21]);
    let message_id = first_truthy_text(&usage, &[7, 11]);
    Ok(Some(GenerationRow {
        model: Some(model),
        message_id: Some(message_id),
        input: field_varint(&usage, 2),
        output: field_varint(&usage, 3),
        cache_write: field_varint(&usage, 4),
        cached: field_varint(&usage, 5),
        reasoning: field_varint(&usage, 9),
    }))
}

#[cfg(windows)]
fn stat_signature(path: &str) -> Option<String> {
    use std::os::windows::fs::MetadataExt;
    let meta = fs::metadata(path).ok()?;
    Some(format!(
        "{}:{}:{}",
        meta.file_size(),
        meta.last_write_time(),
        meta.creation_time()
    ))
}

#[cfg(unix)]
fn stat_signature(path: &str) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path).ok()?;
    Some(format!(
        "{}:{}:{}:{}:{}:{}",
        meta.ino(),
        meta.size(),
        meta.mtime(),
        meta.mtime_nsec(),
        meta.ctime(),
        meta.ctime_nsec()
    ))
}

#[cfg(not(any(windows, unix)))]
fn stat_signature(path: &str) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{}:{}", meta.len(), modified, created))
}

pub(crate) fn db_signature(file: &str) -> Option<String> {
    let main = stat_signature(file)?;
    let wal = stat_signature(&format!("{file}-wal")).unwrap_or_default();
    Some(format!("{main}|{wal}"))
}

fn update_row_digest(digest: &mut Context, idx: i64, data: &[u8]) {
    let header = format!("{idx}:{}:", data.len());
    digest.update(header.as_bytes());
    digest.update(data);
}

fn read_native(
    file: &str,
    model_hint: &str,
    min_input: f64,
    ratio: f64,
) -> Result<Option<SessionSnapshot>, String> {
    let Some(file_sig) = db_signature(file) else {
        return Ok(None);
    };
    let signature = format!(
        "{file_sig}|{model_hint}|{}|{}",
        min_input.to_bits(),
        ratio.to_bits()
    );
    let cached_step = {
        let mut guard = caches().lock().map_err(|_| "cache poisoned")?;
        if let Some(entry) = guard.native.get(file) {
            if entry.signature == signature {
                let tokens = entry.tokens.clone();
                guard.native.touch(file);
                return Ok(tokens);
            }
        }
        guard
            .native
            .get(file)
            .and_then(|entry| entry.step.as_ref())
            .filter(|step| {
                step.model_hint == model_hint
                    && step.min_input_bits == min_input.to_bits()
                    && step.ratio_bits == ratio.to_bits()
            })
            .map(|step| (step.last_idx, step.digest.clone(), step.state.clone()))
    };

    let db = match Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) => return Ok(None),
    };
    db.busy_timeout(BUSY_TIMEOUT).map_err(|e| e.to_string())?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;

    let mut digest = Context::new(&SHA256);
    let mut resume: Option<(i64, Accumulator)> = None;
    if let Some((saved_idx, saved_digest, saved_state)) = cached_step {
        let mut stmt = match db.prepare(
            "SELECT idx,data FROM gen_metadata WHERE idx<=?1 AND length(data)<=?2 ORDER BY idx",
        ) {
            Ok(stmt) => stmt,
            Err(_) => return Ok(None),
        };
        let mut rows = stmt
            .query((saved_idx, MAX_BLOB_LEN))
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let idx: i64 = row.get(0).map_err(|e| e.to_string())?;
            let data = match row.get_ref(1).map_err(|e| e.to_string())? {
                ValueRef::Blob(b) | ValueRef::Text(b) => b,
                _ => continue,
            };
            update_row_digest(&mut digest, idx, data);
        }
        let actual = STANDARD.encode(digest.clone().finish().as_ref());
        if actual == saved_digest {
            resume = Some((saved_idx, saved_state));
        } else {
            digest = Context::new(&SHA256);
        }
    }

    let (mut last_idx, mut state) = resume.unwrap_or((-1, Accumulator::default()));
    let mut stmt = match db.prepare(
        "SELECT idx,data FROM gen_metadata WHERE idx>?1 AND length(data)<=?2 ORDER BY idx",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return Ok(None),
    };
    let mut rows = stmt
        .query((last_idx, MAX_BLOB_LEN))
        .map_err(|e| e.to_string())?;
    let mut failed_row = false;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let idx: i64 = row.get(0).map_err(|e| e.to_string())?;
        let data = match row.get_ref(1).map_err(|e| e.to_string())? {
            ValueRef::Blob(b) | ValueRef::Text(b) => b,
            _ => continue,
        };
        match decode_generation_usage(data) {
            Ok(Some(usage)) => state.accumulate(usage, model_hint, min_input, ratio),
            Ok(None) => {}
            Err(_) => {
                // Skip unfinished row now; omit resume point so the next read retries it.
                failed_row = true;
            }
        }
        last_idx = idx;
        update_row_digest(&mut digest, idx, data);
    }

    let step = (!failed_row).then(|| NativeStep {
        last_idx,
        digest: STANDARD.encode(digest.finish().as_ref()),
        model_hint: model_hint.to_owned(),
        min_input_bits: min_input.to_bits(),
        ratio_bits: ratio.to_bits(),
        state: state.clone(),
    });
    let tokens = state.into_snapshot("native");
    let mut guard = caches().lock().map_err(|_| "cache poisoned")?;
    guard.native.insert(
        file.to_owned(),
        NativeCacheEntry {
            signature,
            tokens: tokens.clone(),
            step,
        },
    );
    Ok(tokens)
}

fn json_optional_string(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn read_analytics(
    analytics_file: &str,
    conversations: &[&str],
    model_hint: &str,
    min_input: f64,
    ratio: f64,
) -> Result<Option<SessionSnapshot>, String> {
    if !Path::new(analytics_file).exists() {
        return Ok(None);
    }
    let Some(file_sig) = db_signature(analytics_file) else {
        return Ok(None);
    };
    let cache_key = format!(
        "{analytics_file}\0{}\0{model_hint}\0{}\0{}",
        conversations.join("\0"),
        min_input.to_bits(),
        ratio.to_bits()
    );
    {
        let mut guard = caches().lock().map_err(|_| "cache poisoned")?;
        if let Some(entry) = guard.analytics.get(&cache_key) {
            if entry.signature == file_sig {
                let tokens = entry.tokens.clone();
                guard.analytics.touch(&cache_key);
                return Ok(tokens);
            }
        }
    }

    let db = match Connection::open_with_flags(analytics_file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(rusqlite::Error::SqliteFailure(_, _)) if !Path::new(analytics_file).exists() => {
            return Ok(None);
        }
        Err(e) => return Err(e.to_string()),
    };
    db.busy_timeout(BUSY_TIMEOUT).map_err(|e| e.to_string())?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;

    let mut state = Accumulator::default();
    let has_totals = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agy_session_totals'")
        .map_err(|e| e.to_string())?
        .exists([])
        .map_err(|e| e.to_string())?;
    if has_totals {
        let placeholders = vec!["?"; conversations.len()].join(",");
        let sql = format!(
            "SELECT input, cached, output, reasoning, maxContext FROM agy_session_totals WHERE file IN ({placeholders})"
        );
        let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params_from_iter(conversations.iter().copied()))
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            state.input += metric(row.get::<_, Option<f64>>(0).unwrap_or(None).unwrap_or(0.0));
            state.cached += metric(row.get::<_, Option<f64>>(1).unwrap_or(None).unwrap_or(0.0));
            state.output += metric(row.get::<_, Option<f64>>(2).unwrap_or(None).unwrap_or(0.0));
            state.reasoning += metric(row.get::<_, Option<f64>>(3).unwrap_or(None).unwrap_or(0.0));
            let max_ctx = metric(row.get::<_, Option<f64>>(4).unwrap_or(None).unwrap_or(0.0));
            if max_ctx > state.max_context {
                state.max_context = max_ctx;
            }
        }
    }

    let has_usage = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'")
        .map_err(|e| e.to_string())?
        .exists([])
        .map_err(|e| e.to_string())?;
    if !has_usage {
        return Err("unexpected usage data".into());
    }
    let mut stmt = db
        .prepare("SELECT data FROM usage WHERE lower(file)=lower(?1) ORDER BY time,idx")
        .map_err(|e| e.to_string())?;
    for &conversation in conversations {
        let mut rows = stmt.query([conversation]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let data = row
                .get_ref(0)
                .map_err(|e| e.to_string())?
                .as_str()
                .map_err(|e| e.to_string())?;
            let value: Value =
                serde_json::from_str(data).map_err(|_| "unexpected usage data".to_string())?;
            let parsed = match value {
                Value::Object(_) => serde_json::from_value::<AnalyticsUsage>(value)
                    .map_err(|_| "unexpected usage data".to_string())?,
                Value::Null => return Err("unexpected usage data".into()),
                _ => AnalyticsUsage::default(),
            };
            state.accumulate(
                GenerationRow {
                    model: json_optional_string(&parsed.model),
                    message_id: json_optional_string(&parsed.message_id),
                    input: json_metric(&parsed.input),
                    cached: json_metric(&parsed.cached),
                    cache_write: json_metric(&parsed.cache_write),
                    output: json_metric(&parsed.output),
                    reasoning: json_metric(&parsed.reasoning),
                },
                model_hint,
                min_input,
                ratio,
            );
        }
    }

    let tokens = state.into_snapshot("analytics");
    let mut guard = caches().lock().map_err(|_| "cache poisoned")?;
    guard.analytics.insert(
        cache_key,
        AnalyticsCacheEntry {
            signature: file_sig,
            tokens: tokens.clone(),
        },
    );
    Ok(tokens)
}

fn parse_agy_thread_id(thread_id: &str) -> Option<&str> {
    let rest = strip_prefix_ignore_ascii_case(thread_id, "antigravity-")?;
    if rest.len() == 36 && rest.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        Some(rest)
    } else {
        None
    }
}

fn is_valid_session_id(session: &str) -> bool {
    let len = session.len();
    (1..=100).contains(&len)
        && session
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn resolve_thread_session(
    state_file: &str,
    thread_id: &str,
    fallback_session: &str,
) -> Result<Option<(String, String)>, String> {
    let fallback = || Some((fallback_session.to_owned(), String::new()));
    if !Path::new(state_file).exists() {
        return Ok(fallback());
    }
    let db = match Connection::open_with_flags(state_file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) => return Ok(fallback()),
    };
    if db.busy_timeout(STATE_BUSY_TIMEOUT).is_err() {
        return Ok(fallback());
    }
    let has_table = match db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_sessions'")
        .and_then(|mut stmt| stmt.exists([]))
    {
        Ok(value) => value,
        Err(_) => return Ok(fallback()),
    };
    if !has_table {
        return Ok(fallback());
    }
    let mut stmt = match db.prepare(
        "SELECT json_extract(payload,'$.transport'),
                json_extract(payload,'$.session'),
                json_extract(payload,'$.actualModel'),
                json_extract(payload,'$.model')
         FROM agent_sessions WHERE id=?1",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return Ok(fallback()),
    };
    match stmt.query_row([thread_id], |row| {
        let transport = match row.get_ref(0)? {
            ValueRef::Text(b) => std::str::from_utf8(b).ok().map(str::to_owned),
            _ => None,
        };
        let session = match row.get_ref(1)? {
            ValueRef::Text(b) => std::str::from_utf8(b)
                .ok()
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            _ => None,
        };
        let actual_model = match row.get_ref(2)? {
            ValueRef::Text(b) => std::str::from_utf8(b)
                .ok()
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            _ => None,
        };
        let model = match row.get_ref(3)? {
            ValueRef::Text(b) => std::str::from_utf8(b)
                .ok()
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            _ => None,
        };
        Ok((transport, session, actual_model, model))
    }) {
        Ok((transport, session, actual_model, model)) => {
            if transport.as_deref() == Some("acp") {
                return Ok(None);
            }
            let chosen = session.unwrap_or_else(|| fallback_session.to_owned());
            if !is_valid_session_id(&chosen) {
                return Ok(None);
            }
            Ok(Some((chosen, actual_model.or(model).unwrap_or_default())))
        }
        Err(_) => Ok(fallback()),
    }
}

fn read_for_conversations(
    analytics_file: &str,
    conversations: &[&str],
    model_hint: &str,
    min_input: f64,
    ratio: f64,
) -> Result<Option<SessionSnapshot>, String> {
    for &conversation in conversations {
        if let Ok(Some(snapshot)) = read_native(conversation, model_hint, min_input, ratio) {
            return Ok(Some(snapshot));
        }
    }
    read_analytics(analytics_file, conversations, model_hint, min_input, ratio)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let analytics_file = input["analyticsFile"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing analyticsFile")?;
    let min_input = input["minInput"]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .unwrap_or(DEFAULT_MIN_INPUT);
    let ratio = input["ratio"]
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or(DEFAULT_DROP_RATIO);

    if let Some(raw_conversations) = input["conversations"].as_array() {
        if raw_conversations.is_empty() || raw_conversations.len() > MAX_CONVERSATIONS {
            return Err("invalid conversations".into());
        }
        let mut conversations: Vec<&str> = Vec::with_capacity(raw_conversations.len());
        for item in raw_conversations {
            let path = item
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("invalid conversation path")?;
            conversations.push(path);
        }
        let model_hint = input["model"].as_str().unwrap_or("");
        return match read_for_conversations(
            analytics_file,
            &conversations,
            model_hint,
            min_input,
            ratio,
        )? {
            Some(snapshot) => serde_json::to_value(snapshot).map_err(|e| e.to_string()),
            None => Ok(Value::Null),
        };
    }

    let thread_id = input["threadId"]
        .as_str()
        .ok_or("missing conversations or threadId")?;
    let Some(fallback_session) = parse_agy_thread_id(thread_id) else {
        return Ok(Value::Null);
    };
    let state_file = input["stateFile"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing stateFile")?;
    let raw_dirs = input["conversationDirs"]
        .as_array()
        .filter(|arr| !arr.is_empty() && arr.len() <= MAX_CONVERSATIONS)
        .ok_or("missing or invalid conversationDirs")?;
    let mut dirs: Vec<&str> = Vec::with_capacity(raw_dirs.len());
    for item in raw_dirs {
        let dir = item
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("invalid conversationDir")?;
        dirs.push(dir);
    }

    let Some((session, model_hint)) = resolve_thread_session(state_file, thread_id, fallback_session)?
    else {
        return Ok(Value::Null);
    };
    let filename = format!("{session}.db");
    let owned_conversations: Vec<String> = dirs
        .iter()
        .map(|dir| Path::new(dir).join(&filename).to_string_lossy().into_owned())
        .collect();
    let conversations: Vec<&str> = owned_conversations.iter().map(String::as_str).collect();

    match read_for_conversations(analytics_file, &conversations, &model_hint, min_input, ratio)? {
        Some(mut snapshot) => {
            if !model_hint.is_empty() {
                snapshot.model_hint = Some(model_hint);
            }
            snapshot.session = Some(session);
            serde_json::to_value(snapshot).map_err(|e| e.to_string())
        }
        None => Ok(Value::Null),
    }
}
