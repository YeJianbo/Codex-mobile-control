use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

// Serde skips the message body (including images and tool output) without
// materializing it. Only the request id and usage participate in accounting.
#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "type", default)]
    kind: String,
    id: Option<String>,
    message: Option<Message>,
    usage: Option<Value>,
}

#[derive(Deserialize)]
struct Message {
    usage: Option<Value>,
}

fn count(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}

struct Totals {
    seen: HashSet<String>,
    index: usize,
    input: f64,
    cached: f64,
    written: f64,
    output: f64,
    reasoning: f64,
    last: Option<f64>,
    last_index: isize,
    compaction_index: isize,
}

impl Totals {
    fn new() -> Self {
        Self {
            seen: HashSet::new(),
            index: 0,
            input: 0.,
            cached: 0.,
            written: 0.,
            output: 0.,
            reasoning: 0.,
            last: None,
            last_index: -1,
            compaction_index: -1,
        }
    }

    fn next_order(&mut self) -> usize {
        let order = self.index;
        self.index += 1;
        order
    }

    fn add(&mut self, order: usize, summary: bool, usage: Option<&Value>, id: Option<String>) {
        if summary {
            self.compaction_index = order as isize;
        }
        let Some(u) = usage else {
            return;
        };
        let (Some(i), Some(o)) = (count(&u["input"]), count(&u["output"])) else {
            return;
        };
        let key = id.unwrap_or_else(|| format!("line:{order}"));
        if !self.seen.insert(key) {
            return;
        }
        let read = count(&u["cacheRead"]).unwrap_or(0.);
        let write = count(&u["cacheWrite"]).unwrap_or(0.);
        self.input += i;
        self.cached += read;
        self.written += write;
        self.output += o;
        self.reasoning += count(&u["reasoning"]).unwrap_or(0.);
        if !summary && order as isize > self.last_index {
            self.last_index = order as isize;
            self.last = Some(count(&u["totalTokens"]).unwrap_or(i + read + write + o));
        }
    }

    fn finish(self) -> Value {
        if self.seen.is_empty() {
            return Value::Null;
        }
        let prompt = self.input + self.cached + self.written;
        let pending = self.compaction_index > self.last_index;
        let context = if pending { None } else { self.last };
        let mut tokens = json!({
            "input":prompt, "cached":self.cached, "output":self.output,
            "reasoning":self.reasoning, "total":prompt+self.output,
            "last":self.last, "context":context, "contextWindow":null
        });
        if pending {
            tokens["contextState"] = json!("awaiting_usage");
        }
        tokens
    }
}

fn apply_entry(totals: &mut Totals, order: usize, entry: Entry) {
    let summary = matches!(entry.kind.as_str(), "compaction" | "branch_summary");
    if !summary && !matches!(entry.kind.as_str(), "message" | "usage") {
        return;
    }
    let usage = entry
        .message
        .and_then(|m| m.usage)
        .filter(|u| !u.is_null())
        .or(entry.usage);
    let id = entry.id.filter(|id| !id.is_empty());
    totals.add(order, summary, usage.as_ref(), id);
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value
            .as_f64()
            .map(|number| number != 0.0 && !number.is_nan())
            .unwrap_or(false),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => {
            if let Some(number) = value.as_i64() {
                number.to_string()
            } else if let Some(number) = value.as_u64() {
                number.to_string()
            } else if let Some(number) = value.as_f64() {
                if number.fract() == 0.0 && number.abs() < 9_007_199_254_740_992.0 {
                    (number as i64).to_string()
                } else {
                    number.to_string()
                }
            } else {
                value.to_string()
            }
        }
        Value::String(value) => value.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn apply_value(totals: &mut Totals, order: usize, entry: &Value) {
    let kind = entry.get("type").and_then(Value::as_str);
    let summary = matches!(kind, Some("compaction") | Some("branch_summary"));
    if !summary && !matches!(kind, Some("message") | Some("usage")) {
        return;
    }
    let message_usage = entry
        .get("message")
        .and_then(Value::as_object)
        .and_then(|message| message.get("usage"));
    let usage = match message_usage {
        Some(usage) if !usage.is_null() => Some(usage),
        _ => entry.get("usage"),
    };
    let id = entry
        .get("id")
        .filter(|value| js_truthy(*value))
        .map(js_string);
    totals.add(order, summary, usage, id);
}

fn parse_file(file: &str) -> Result<Value, String> {
    let mut reader = BufReader::with_capacity(128 * 1024, File::open(file).map_err(|_| "open")?);
    let mut totals = Totals::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line).map_err(|_| "read")? == 0 {
            break;
        }
        if let Ok(entry) = serde_json::from_slice::<Entry>(&line) {
            let order = totals.next_order();
            apply_entry(&mut totals, order, entry);
        } else if let Ok(entry) = serde_json::from_slice::<Value>(&line) {
            // Unusual schemas: parse the whole line with JS-equivalent truthiness
            // and string coercion. Corrupt or incomplete lines are skipped.
            let order = totals.next_order();
            apply_value(&mut totals, order, &entry);
        }
    }
    Ok(totals.finish())
}

const FILE_CACHE_LIMIT: usize = 64;
const TOKEN_CACHE_LIMIT: usize = 32;

struct TokenCacheEntry {
    signature: String,
    tokens: Value,
}

struct OrderedCache<V> {
    entries: HashMap<String, (V, u64)>,
    order: BTreeMap<u64, String>,
    next: u64,
    limit: usize,
}

impl<V> OrderedCache<V> {
    fn new(limit: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            next: 0,
            limit,
        }
    }

    fn get(&self, key: &str) -> Option<&V> {
        self.entries.get(key).map(|(value, _)| value)
    }

    fn set(&mut self, key: String, value: V) {
        if let Some((existing, _)) = self.entries.get_mut(&key) {
            *existing = value;
            return;
        }
        let seq = self.next;
        self.next = self.next.wrapping_add(1);
        self.entries.insert(key.clone(), (value, seq));
        self.order.insert(seq, key);
        while self.entries.len() > self.limit {
            let Some((&seq, oldest)) = self.order.iter().next() else {
                break;
            };
            let oldest = oldest.clone();
            self.order.remove(&seq);
            if self
                .entries
                .get(&oldest)
                .is_some_and(|(_, entry_seq)| *entry_seq == seq)
            {
                self.entries.remove(&oldest);
            }
        }
    }
}

struct PiCache {
    files: OrderedCache<String>,
    tokens: OrderedCache<TokenCacheEntry>,
}

static CACHE: OnceLock<Mutex<PiCache>> = OnceLock::new();

fn cache() -> MutexGuard<'static, PiCache> {
    CACHE
        .get_or_init(|| {
            Mutex::new(PiCache {
                files: OrderedCache::new(FILE_CACHE_LIMIT),
                tokens: OrderedCache::new(TOKEN_CACHE_LIMIT),
            })
        })
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn valid_thread(thread_id: &str) -> bool {
    let Some(rest) = thread_id.strip_prefix("pi-") else {
        return false;
    };
    let bytes = rest.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 100
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

fn valid_session(session: &str) -> bool {
    let bytes = session.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 100
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

fn home_dir() -> Option<PathBuf> {
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(profile));
    }
    #[cfg(windows)]
    if let (Some(drive), Some(path)) = (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH"))
    {
        if !drive.is_empty() {
            let mut home = PathBuf::from(drive);
            home.push(PathBuf::from(path));
            return Some(home);
        }
    }
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn state_path(input: &Value) -> Option<PathBuf> {
    if let Some(path) = input
        .get("state")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
    {
        return Some(PathBuf::from(path));
    }
    let home = std::env::var_os("CODEX_MOBILE_CONTROL_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|home| home.join(".codex-mobile-control")))?;
    Some(home.join("state.sqlite"))
}

fn agent_dir_path(input: &Value) -> Option<PathBuf> {
    if let Some(path) = input
        .get("agentDir")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
    {
        return Some(PathBuf::from(path));
    }
    if let Some(path) = std::env::var_os("PI_CODING_AGENT_DIR").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    home_dir().map(|home| home.join(".pi").join("agent"))
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn sessions_root(input: &Value, agent_dir: &Path) -> PathBuf {
    if let Some(root) = input
        .get("root")
        .and_then(Value::as_str)
        .filter(|root| !root.is_empty())
    {
        return normalize(Path::new(root));
    }
    if let Ok(text) = std::fs::read_to_string(agent_dir.join("settings.json")) {
        if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&text) {
            if let Some(Value::String(configured)) = object.get("sessionDir") {
                if !configured.trim().is_empty() {
                    let configured = PathBuf::from(configured);
                    let base = if agent_dir.is_absolute() {
                        agent_dir.to_path_buf()
                    } else {
                        std::env::current_dir().unwrap_or_default().join(agent_dir)
                    };
                    let joined = if configured.is_absolute() {
                        configured
                    } else {
                        base.join(configured)
                    };
                    return normalize(&joined);
                }
            }
        }
    }
    normalize(&agent_dir.join("sessions"))
}

fn lookup_session(state: &Path, thread_id: &str) -> Option<String> {
    let db = Connection::open_with_flags(state, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(Duration::from_millis(500)).ok()?;
    let mut statement = db
        .prepare(
            "SELECT json_extract(payload,'$.session') AS session FROM agent_sessions WHERE id=?",
        )
        .ok()?;
    let value: Option<rusqlite::types::Value> = statement
        .query_row([thread_id], |row| row.get::<_, rusqlite::types::Value>(0))
        .optional()
        .ok()?;
    match value {
        Some(rusqlite::types::Value::Text(session)) => Some(session),
        _ => Some(thread_id[3..].to_owned()),
    }
}

fn find_session_file(root: &Path, session: &str, depth: usize) -> Option<PathBuf> {
    if depth > 8 || !root.exists() {
        return None;
    }
    let entries = std::fs::read_dir(root).ok()?;
    let suffix = format!("_{session}.jsonl");
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let target = root.join(entry.file_name());
        if file_type.is_dir() {
            if let Some(found) = find_session_file(&target, session, depth + 1) {
                return Some(found);
            }
        } else if file_type.is_file() && entry.file_name().to_string_lossy().ends_with(&suffix) {
            return Some(target);
        }
    }
    None
}

#[cfg(windows)]
fn file_signature(path: &Path) -> Option<String> {
    use std::os::windows::fs::OpenOptionsExt;
    if let Some(path_str) = path.to_str() {
        if let Ok(file) = std::fs::OpenOptions::new().access_mode(0).open(path) {
            if let Some(attributes) = super::usage::archive_attributes(&file, path_str) {
                if let Some(identity) = attributes.get("identity").and_then(Value::as_str) {
                    return Some(identity.to_owned());
                }
            }
        }
    }
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let created = meta
        .created()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Some(format!("win:{}:{created}:{modified}", meta.len()))
}

#[cfg(unix)]
fn file_signature(path: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta.mtime() as i128 * 1_000_000_000 + meta.mtime_nsec() as i128;
    let ctime = meta.ctime() as i128 * 1_000_000_000 + meta.ctime_nsec() as i128;
    Some(format!("{}:{}:{}:{}", meta.ino(), meta.len(), mtime, ctime))
}

#[cfg(not(any(windows, unix)))]
fn file_signature(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let created = meta
        .created()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{created}:{modified}", meta.len()))
}

fn read_thread(input: &Value, thread_id: &str) -> Result<Value, String> {
    if !valid_thread(thread_id) {
        return Ok(Value::Null);
    }
    let Some(state) = state_path(input) else {
        return Ok(Value::Null);
    };
    let Some(agent_dir) = agent_dir_path(input) else {
        return Ok(Value::Null);
    };
    let Some(session) = lookup_session(&state, thread_id) else {
        return Ok(Value::Null);
    };
    if !valid_session(&session) {
        return Ok(Value::Null);
    }
    let root = sessions_root(input, &agent_dir);
    let cache_key = format!("{}\0{session}", root.to_string_lossy());
    let cached_file = cache().files.get(&cache_key).cloned();
    let file = match cached_file.filter(|file| Path::new(file).exists()) {
        Some(file) => Some(file),
        None => {
            let found = find_session_file(&root, &session, 0)
                .map(|path| path.to_string_lossy().into_owned());
            if let Some(path) = &found {
                cache().files.set(cache_key, path.clone());
            }
            found
        }
    };
    let Some(file) = file else {
        return Ok(Value::Null);
    };
    let Some(signature) = file_signature(Path::new(&file)) else {
        return Ok(Value::Null);
    };
    let cached = cache()
        .tokens
        .get(&file)
        .filter(|entry| entry.signature == signature)
        .map(|entry| entry.tokens.clone());
    if let Some(value) = cached {
        return Ok(value);
    }
    match parse_file(&file) {
        Ok(value) => {
            cache().tokens.set(
                file,
                TokenCacheEntry {
                    signature,
                    tokens: value.clone(),
                },
            );
            Ok(value)
        }
        Err(_) => Ok(Value::Null),
    }
}

pub fn usage_total(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing file".to_string())?;
    let session = input
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing sessionId".to_string())?;
    if !Path::new(file).is_file() {
        return Ok(json!({ "total": Value::Null }));
    }
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| "usage database unavailable".to_string())?;
    let _ = db.busy_timeout(Duration::from_millis(100));
    let total: Option<f64> = db
        .query_row(
            "SELECT SUM(json_extract(data,'$.input')+json_extract(data,'$.output')) \
             FROM usage WHERE source='pi' AND json_extract(data,'$.sessionId')=?1",
            [session],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| "usage total query failed".to_string())?
        .flatten();
    Ok(json!({ "total": total }))
}

pub fn run(input: &Value) -> Result<Value, String> {
    if let Some(file) = input.get("file").and_then(Value::as_str) {
        return parse_file(file);
    }
    if let Some(thread_id) = input.get("threadId").and_then(Value::as_str) {
        return read_thread(input, thread_id);
    }
    Err("missing file".into())
}
