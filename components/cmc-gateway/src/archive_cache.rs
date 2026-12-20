//! Persistent metadata cache for compressed Codex rollouts.
//!
//! `codex_archive_metadata` lives in the gateway state database and stores the
//! projected completion/token-usage JSON for `.jsonl.zst` archives keyed by the
//! archive path hash and filesystem identity. The in-memory LRU and the SQLite
//! hit/miss/writeback path live together here so the JavaScript worker only
//! batches probes and never touches that table directly.
//!
//! Protocol:
//! - input: `{"database": "<state.sqlite>", "files": ["<path>" |
//!   {"file": "<path>", "identity": "<id>"}, ...]}` (at most 64 entries).
//! - output: an array aligned with `files`; each entry is the cached
//!   `{"completion": ..., "usage": ...}` projection or `null` when the archive
//!   could not be read or changed while it was being decoded.
//! - SQLite lock/schema/write errors are cache misses, never request errors.

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard, OnceLock};

const BATCH_LIMIT: usize = 64;
const MEMORY_LIMIT: usize = 512;
const PROJECTION_LIMIT: usize = 4096;

struct Probe {
    file: String,
    identity: Option<String>,
}

struct MemoryEntry {
    identity: String,
    value: Value,
    seq: u64,
}

struct ArchiveMemory {
    entries: HashMap<String, MemoryEntry>,
    order: BTreeMap<u64, String>,
    next: u64,
}

impl ArchiveMemory {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            next: 0,
        }
    }

    fn get(&self, file: &str, identity: &str) -> Option<Value> {
        self.entries
            .get(file)
            .filter(|entry| entry.identity == identity)
            .map(|entry| entry.value.clone())
    }

    fn store(&mut self, file: &str, identity: &str, value: Value) {
        if let Some(old) = self.entries.remove(file) {
            self.order.remove(&old.seq);
        }
        let seq = self.next;
        self.next = self.next.wrapping_add(1);
        self.entries.insert(
            file.to_owned(),
            MemoryEntry {
                identity: identity.to_owned(),
                value,
                seq,
            },
        );
        self.order.insert(seq, file.to_owned());
        while self.entries.len() > MEMORY_LIMIT {
            let Some((&seq, key)) = self.order.iter().next() else {
                break;
            };
            let key = key.clone();
            self.order.remove(&seq);
            if self
                .entries
                .get(&key)
                .is_some_and(|entry| entry.seq == seq)
            {
                self.entries.remove(&key);
            }
        }
    }
}

static MEMORY: OnceLock<Mutex<ArchiveMemory>> = OnceLock::new();

fn memory() -> MutexGuard<'static, ArchiveMemory> {
    MEMORY
        .get_or_init(|| Mutex::new(ArchiveMemory::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn path_key(file: &str) -> String {
    use ring::digest::{Context, SHA256};
    use std::fmt::Write as _;
    let mut context = Context::new(&SHA256);
    context.update(file.as_bytes());
    let digest = context.finish();
    let mut key = String::with_capacity(64);
    for byte in digest.as_ref() {
        let _ = write!(&mut key, "{byte:02x}");
    }
    key
}

#[cfg(windows)]
fn file_identity(path: &str) -> Option<String> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new().access_mode(0).open(path).ok()?;
    super::usage::archive_attributes(&file, path)
        .and_then(|value| value.get("identity").and_then(Value::as_str).map(str::to_owned))
}

#[cfg(unix)]
fn file_identity(path: &str) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta.mtime() as i128 * 1_000_000_000 + meta.mtime_nsec() as i128;
    let ctime = meta.ctime() as i128 * 1_000_000_000 + meta.ctime_nsec() as i128;
    let birthtime = meta
        .created()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos() as i128)
        .unwrap_or(0);
    Some(format!(
        "{}:{}:{birthtime}:{}:{mtime}:{ctime}",
        meta.dev(),
        meta.ino(),
        meta.len()
    ))
}

#[cfg(not(any(windows, unix)))]
fn file_identity(path: &str) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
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
    Some(format!(
        "0:0:{created}:{}:{modified}:0",
        meta.len()
    ))
}

fn valid_projection(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let completion = matches!(
        object.get("completion"),
        Some(Value::Null) | Some(Value::String(_))
    );
    let usage = match object.get("usage") {
        Some(Value::Null) => true,
        Some(Value::Object(usage)) => matches!(
            usage.get("info"),
            Some(Value::Object(_)) | Some(Value::Array(_))
        ),
        _ => false,
    };
    completion && usage
}

fn open_cache(path: &str) -> Option<Connection> {
    if !std::path::Path::new(path).is_file() {
        return None;
    }
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE).ok()?;
    connection
        .busy_timeout(std::time::Duration::from_millis(0))
        .ok()?;
    Some(connection)
}

fn write_back(
    db: &mut Connection,
    writes: &[(String, String, String)],
) -> Result<(), rusqlite::Error> {
    db.execute_batch("PRAGMA synchronous=NORMAL; BEGIN IMMEDIATE")?;
    let result = (|| -> Result<(), rusqlite::Error> {
        {
            let mut put = db.prepare(
                "INSERT OR REPLACE INTO codex_archive_metadata(path_key,identity,projection) VALUES(?1,?2,?3)",
            )?;
            for (key, identity, projection) in writes {
                put.execute(rusqlite::params![
                    key.as_str(),
                    identity.as_str(),
                    projection.as_str()
                ])?;
            }
        }
        db.execute_batch(
            "DELETE FROM codex_archive_metadata WHERE rowid <= (SELECT rowid FROM codex_archive_metadata ORDER BY rowid DESC LIMIT 1 OFFSET 4096); COMMIT",
        )
    })();
    if result.is_err() {
        let _ = db.execute_batch("ROLLBACK");
    }
    result
}

pub fn read(input: &Value) -> Result<Value, String> {
    let files = input
        .get("files")
        .and_then(Value::as_array)
        .filter(|files| files.len() <= BATCH_LIMIT)
        .ok_or_else(|| "invalid archive batch".to_string())?;
    let database = input
        .get("database")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty());
    let mut probes = Vec::with_capacity(files.len());
    for entry in files {
        match entry {
            Value::String(file) => probes.push(Probe {
                file: file.clone(),
                identity: None,
            }),
            Value::Object(map) => {
                let file = map
                    .get("file")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "invalid archive batch".to_string())?;
                let identity = match map.get("identity") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(identity)) => Some(identity.clone()),
                    Some(_) => None,
                };
                probes.push(Probe {
                    file: file.to_owned(),
                    identity,
                });
            }
            _ => return Err("invalid archive batch".to_string()),
        }
    }
    // The Windows batch reader already had each archive open. Single reads and
    // older helpers still obtain the identical tuple from bigint-equivalent stat.
    let stamps: Vec<Option<String>> = probes
        .iter()
        .map(|probe| {
            probe
                .identity
                .clone()
                .or_else(|| file_identity(&probe.file))
        })
        .collect();
    let mut results = vec![Value::Null; probes.len()];
    let mut pending = Vec::new();
    {
        let cache = memory();
        for (index, probe) in probes.iter().enumerate() {
            if let Some(identity) = stamps[index]
                .as_deref()
                .filter(|identity| !identity.is_empty())
            {
                if let Some(value) = cache.get(&probe.file, identity) {
                    results[index] = value;
                    continue;
                }
            }
            pending.push(index);
        }
    }
    if pending.is_empty() {
        return Ok(Value::Array(results));
    }
    let keys: Vec<String> = probes.iter().map(|probe| path_key(&probe.file)).collect();
    let mut db = database.and_then(open_cache);
    // Only one caller touches this disposable index at a time (cmc-read is
    // serial). Locked or older ledgers are cache misses; never wait for a writer.
    if let Some(connection) = db.as_ref() {
        if let Ok(mut statement) = connection
            .prepare("SELECT projection FROM codex_archive_metadata WHERE path_key=? AND identity=?")
        {
            for &index in &pending {
                let Some(identity) = stamps[index]
                    .as_deref()
                    .filter(|identity| !identity.is_empty())
                else {
                    continue;
                };
                let raw = statement
                    .query_row(
                        rusqlite::params![keys[index].as_str(), identity],
                        |row| row.get::<_, String>(0),
                    )
                    .optional();
                let Ok(Some(raw)) = raw else {
                    continue;
                };
                if let Ok(value) = serde_json::from_str::<Value>(&raw) {
                    if valid_projection(&value) {
                        results[index] = value;
                    }
                }
            }
        }
    }
    let missing: Vec<usize> = pending
        .iter()
        .copied()
        .filter(|&index| results[index].is_null())
        .collect();
    if !missing.is_empty() {
        let request = json!({
            "files": missing
                .iter()
                .map(|&index| probes[index].file.clone())
                .collect::<Vec<_>>()
        });
        if let Ok(Value::Array(rows)) = super::usage::archives(&request) {
            let mut writes = Vec::new();
            for (slot, &index) in missing.iter().enumerate() {
                let Some(value) = rows.get(slot) else {
                    continue;
                };
                if value.is_null() {
                    continue;
                }
                let Some(identity) = stamps[index]
                    .as_deref()
                    .filter(|identity| !identity.is_empty())
                else {
                    continue;
                };
                if file_identity(&probes[index].file).as_deref() != Some(identity) {
                    continue;
                }
                results[index] = value.clone();
                if let Ok(projection) = serde_json::to_string(value) {
                    if projection.len() <= PROJECTION_LIMIT {
                        writes.push((keys[index].clone(), identity.to_owned(), projection));
                    }
                }
            }
            if let Some(connection) = db.as_mut() {
                if !writes.is_empty() {
                    // Dropping the connection rolls back the optional fill.
                    let _ = write_back(connection, &writes);
                }
            }
        }
    }
    {
        let mut cache = memory();
        for &index in &pending {
            if results[index].is_null() {
                continue;
            }
            let Some(identity) = stamps[index]
                .as_deref()
                .filter(|identity| !identity.is_empty())
            else {
                continue;
            };
            cache.store(&probes[index].file, identity, results[index].clone());
        }
    }
    Ok(Value::Array(results))
}
