//! Batch `session_meta` probe: input `{"items":[{"id","file"}, ...]}` (JS has
//! already matched ids to files, at most 128 per batch); output maps each id
//! to the whitelisted fields of its file's first `session_meta` payload.
//! Skip unusable headers without reopening the same file in the host.

use serde_json::{Map, Value};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};


// Cache directory entries only. File contents and continuation mtimes are
// read separately by the caller, including when the inventory is unchanged.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};

struct Listing {
    modified: SystemTime,
    scanned: Instant,
    entries: Vec<(String, bool)>,
}

type Inventory = HashMap<PathBuf, Listing>;

#[derive(Default)]
struct DirectoryCache {
    listings: Inventory,
    #[cfg(windows)]
    watch: Option<names::Watch>,
}

#[cfg(windows)]
mod names {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Path, Prefix};
    use windows_sys::Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT},
        Storage::FileSystem::{
            FindCloseChangeNotification, FindFirstChangeNotificationW, GetDriveTypeW,
            FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
        },
        System::{Threading::WaitForSingleObject, WindowsProgramming::DRIVE_FIXED},
    };

    pub(super) struct Watch(HANDLE);

    impl Watch {
        pub(super) fn open(root: &Path) -> Option<Self> {
            // Only use local drive roots. Remote filesystems can silently
            // miss notifications; leave their existing stat path intact.
            let Some(Component::Prefix(prefix)) = root.components().next() else {
                return None;
            };
            let (Prefix::VerbatimDisk(letter) | Prefix::Disk(letter)) = prefix.kind() else {
                return None;
            };
            let drive = [letter as u16, b':' as u16, b'\\' as u16, 0];
            // SAFETY: drive is a NUL-terminated drive root, including its separator.
            if unsafe { GetDriveTypeW(drive.as_ptr()) } != DRIVE_FIXED {
                return None;
            }
            let wide: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
            // SAFETY: canonicalized root is NUL terminated for the call.
            let handle = unsafe {
                FindFirstChangeNotificationW(
                    wide.as_ptr(),
                    1,
                    FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_FILE_NAME,
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                None
            } else {
                Some(Self(handle))
            }
        }

        pub(super) fn unchanged(&self) -> bool {
            // SAFETY: this reader owns the live handle, never waits for I/O,
            // and treats a failed wait exactly like an invalidation.
            unsafe { WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT }
        }
    }

    impl Drop for Watch {
        fn drop(&mut self) {
            // SAFETY: a successful watch is closed once on replacement/eviction.
            unsafe {
                FindCloseChangeNotification(self.0);
            }
        }
    }
}

fn sample_chunk(dirs: &[&PathBuf]) -> Vec<(PathBuf, Option<SystemTime>)> {
    dirs.iter()
        .map(|&dir| (dir.clone(), dir.metadata().ok().and_then(|m| m.modified().ok())))
        .collect()
}

fn list_directory(
    dir: &Path,
    logical: &Path,
    previous: &mut Inventory,
    next: &mut Inventory,
    sampled: &mut HashMap<PathBuf, Option<SystemTime>>,
    name_filter: Option<&str>,
    files: &mut Vec<Value>,
) -> std::io::Result<()> {
    // A sampled `None` fails only if traversal reaches the dir; a deleted
    // dir dropped by a reread parent is never visited and stays silent.
    let modified = match sampled.get(dir) {
        Some(Some(m)) => *m,
        Some(None) => return Err(std::io::ErrorKind::NotFound.into()),
        None => dir.metadata()?.modified()?,
    };
    let listing = match previous.remove(dir) {
        Some(old) if old.modified == modified && old.scanned.elapsed().as_secs() < 60 => old,
        _ => {
            let mut entries = Vec::new();
            for item in dir.read_dir()? {
                let item = item?;
                let kind = item.file_type()?;
                let name = item.file_name().into_string().map_err(|_| std::io::ErrorKind::InvalidData)?;
                if kind.is_dir() || (kind.is_file() && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))) {
                    #[cfg(windows)]
                    if kind.is_dir() {
                        // Windows DirEntry metadata reuses read_dir data (no syscall);
                        // on failure leave sampled untouched so recursion re-stats.
                        if let Ok(child_modified) = item.metadata().and_then(|m| m.modified()) {
                            sampled.insert(dir.join(&name), Some(child_modified));
                        }
                    }
                    entries.push((name, kind.is_dir()));
                }
            }
            entries.sort_unstable();
            Listing { modified, scanned: Instant::now(), entries }
        }
    };
    for (name, is_dir) in &listing.entries {
        if *is_dir {
            list_directory(&dir.join(name), &logical.join(name), previous, next, sampled, name_filter, files)?;
        } else if name_filter.is_none_or(|needle| name.contains(needle)) {
            let path = logical.join(name);
            files.push(Value::String(path.into_os_string().into_string().map_err(|_| std::io::ErrorKind::InvalidData)?));
        }
    }
    next.insert(dir.to_owned(), listing);
    Ok(())
}

pub fn inventory(input: &Value) -> Result<Value, String> {
    thread_local! {
        static CACHE: std::cell::RefCell<HashMap<PathBuf, DirectoryCache>> = std::cell::RefCell::new(HashMap::new());
    }
    let logical = Path::new(input["root"].as_str().ok_or("missing root")?);
    let name_filter = input.get("nameContains").and_then(Value::as_str);
    // Resolve the home junction once, but return the caller's original paths.
    let root = match logical.canonicalize() {
        Ok(root) => root,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Array(Vec::new())),
        Err(_) => return Err("directory unavailable".into()),
    };
    CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        let refresh = input["refresh"] == true;
        let mut entry = cache.remove(&root).unwrap_or_default();
        let mut previous = std::mem::take(&mut entry.listings);
        #[cfg(windows)]
        let quiet = !refresh && entry.watch.as_ref().is_some_and(names::Watch::unchanged)
            && previous.get(&root).is_some_and(|listing| listing.scanned.elapsed().as_secs() < 60
                && root.metadata().and_then(|m| m.modified()).ok() == Some(listing.modified));
        #[cfg(not(windows))]
        let quiet = false;
        #[cfg(windows)]
        if !quiet {
            // Arm before enumerating so changes during traversal remain signalled.
            // Never attach a new watch to potentially stale directory entries.
            let watch = names::Watch::open(&root);
            if entry.watch.is_some() || watch.is_some() {
                previous.clear();
            }
            entry.watch = watch;
        }
        if refresh {
            previous.clear();
        }
        // Hot cache: pre-sample known dirs on <=4 threads (cache untouched
        // here); traversal reuses them (Windows rereads also fill it from
        // parent entries), and entries dropped by a failed thread are
        // simply re-stated on the visit.
        let mut sampled = if quiet {
            previous.iter().map(|(dir, listing)| (dir.clone(), Some(listing.modified))).collect()
        } else if !refresh && previous.len() >= 16 {
            let dirs: Vec<&PathBuf> = previous.keys().collect();
            let mut sampled = HashMap::with_capacity(dirs.len());
            std::thread::scope(|scope| {
                let mut handles = Vec::new();
                for chunk in dirs.chunks((dirs.len() + 3) / 4) {
                    match std::thread::Builder::new().spawn_scoped(scope, move || sample_chunk(chunk)) {
                        Ok(handle) => handles.push(handle),
                        Err(_) => sampled.extend(sample_chunk(chunk)),
                    }
                }
                for handle in handles {
                    if let Ok(pairs) = handle.join() {
                        sampled.extend(pairs);
                    }
                }
            });
            sampled
        } else {
            HashMap::new()
        };
        let mut next = Inventory::new();
        let mut files = Vec::new();
        list_directory(&root, logical, &mut previous, &mut next, &mut sampled, name_filter, &mut files)
            .map_err(|_| "incomplete inventory")?;
        if cache.len() >= 2 {
            cache.clear();
        }
        entry.listings = next;
        cache.insert(root, entry);
        Ok(Value::Array(files))
    })
}

const MAX_ITEMS: usize = 128;
const HEAD_LIMIT: u64 = 512 * 1024;

const STRING_FIELDS: &[&str] = &[
    "id",
    "timestamp",
    "cwd",
    "agent_nickname",
    "agent_role",
    "agent_path",
    "agentNickname",
    "agentRole",
    "agentPath",
    "thread_source",
    "threadSource",
];

fn project_session_meta(row: &Value) -> Option<Value> {
    if row.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let payload = row.get("payload").and_then(Value::as_object)?;
    let mut meta = Map::new();
    for field in STRING_FIELDS {
        match payload.get(*field) {
            None | Some(Value::Null) => {}
            Some(Value::String(text)) => {
                meta.insert((*field).to_string(), Value::String(text.clone()));
            }
            Some(_) => continue,
        }
    }
    if let Some(source) = payload.get("source") {
        match crate::desktop_index::project_source(source) {
            Ok(Some(projected)) => {
                meta.insert("source".to_string(), projected);
            }
            Ok(None) => {}
            Err(()) => { meta.insert("source".into(), Value::String("subagent".into())); }
        }
    }
    (!meta.is_empty()).then(|| Value::Object(meta))
}

fn read_session_meta(file: &str) -> Option<Value> {
    let handle = File::open(file).ok()?;
    let buffer = if file.ends_with(".jsonl.zst") {
        crate::rollout_archive::read_first_line(handle, HEAD_LIMIT as usize)
            .ok()
            .flatten()?
    } else {
        let mut buffer = Vec::new();
        BufReader::new(handle.take(HEAD_LIMIT))
            .read_until(b'\n', &mut buffer)
            .ok()?;
        buffer
    };
    let row: Value = serde_json::from_slice(&buffer).ok()?;
    project_session_meta(&row)
}

use crate::iso_timestamp::iso_ms;

struct IndexRow {
    id: String,
    thread_name: Option<String>,
    updated_at: Option<String>,
    ms: i64,
    seq: u64,
    first_seq: u64,
}

// Emit non-standard dates for JS Date.parse as we scan. Standard rows
// compete within Rust. A legacy candidate can only improve an id's rank,
// so only the top limit standard winners can affect the final page.
pub fn stream_index(input: &Value, emit: &mut dyn FnMut(Value) -> Result<(), String>) -> Result<Value, String> {
    let file = input["index"].as_str().ok_or("missing index")?;
    let limit = input
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok());
    let ids = match input.get("ids") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            let mut wanted = HashSet::with_capacity(items.len());
            for item in items {
                let Some(id) = item.as_str() else {
                    return Err("thread_index: input.ids entries must be strings".to_string());
                };
                wanted.insert(id.to_string());
            }
            Some(wanted)
        }
        Some(_) => return Err("thread_index: input.ids must be an array".to_string()),
    };
    let handle = File::open(file).map_err(|_| "index unavailable".to_string())?;
    let mut reader = BufReader::with_capacity(64 * 1024, handle);
    let mut by_id: HashMap<String, (u64, Option<usize>)> = HashMap::new();
    let mut rows: Vec<IndexRow> = Vec::new();
    let mut irregular = 0u64;
    let mut seq: u64 = 0;
    let mut line: Vec<u8> = Vec::new();
    loop {
        line.clear();
        let read = reader
            .read_until(b'\n', &mut line)
            .map_err(|_| "index unreadable".to_string())?;
        if read == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&line);
        // JS trim also removes a BOM; Pattern_White_Space does not.
        let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let Some(id_raw) = value.get("id").and_then(Value::as_str) else {
            continue;
        };
        let key = id_raw.trim();
        if key.is_empty() {
            continue;
        }
        seq += 1;
        if let Some(wanted) = &ids {
            if !wanted.contains(key) {
                continue;
            }
        }
        let (first, position) = by_id.entry(key.to_string()).or_insert((seq, None));
        let updated_value = value.get("updated_at").cloned();
        let (ms, legacy_date) = match &updated_value {
            None | Some(Value::Null) => (0, false),
            Some(Value::String(raw)) => {
                let bare = raw.trim();
                if bare.is_empty() {
                    (0, false)
                } else if bare != raw.as_str() {
                    (0, true)
                } else {
                    match iso_ms(bare) {
                        Some(ms) => (ms, false),
                        None => (0, true),
                    }
                }
            }
            Some(_) => (0, true),
        };
        let thread_value = value.get("thread_name").cloned();
        let legacy_name = matches!(&thread_value, Some(v) if !v.is_null() && !v.is_string());
        if legacy_date || legacy_name {
            let mut candidate = Map::new();
            candidate.insert("firstSeq".to_string(), Value::from(*first));
            candidate.insert("seq".to_string(), Value::from(seq));
            candidate.insert("id".to_string(), Value::String(id_raw.to_string()));
            if let Some(v) = thread_value {
                candidate.insert("thread_name".to_string(), v);
            }
            if let Some(v) = updated_value {
                candidate.insert("updated_at".to_string(), v);
            }
            emit(Value::Object(candidate))?;
            irregular += 1;
            continue;
        }
        let updated_at = match &updated_value {
            None | Some(Value::Null) => None,
            Some(Value::String(raw)) => Some(raw.clone()),
            Some(_) => unreachable!(),
        };
        let thread_name = match &thread_value {
            None | Some(Value::Null) => None,
            Some(Value::String(raw)) => Some(raw.clone()),
            Some(_) => unreachable!(),
        };
        let row = IndexRow {
            id: id_raw.to_string(),
            thread_name,
            updated_at,
            ms,
            seq,
            first_seq: *first,
        };
        match *position {
            Some(pos) => {
                if ms >= rows[pos].ms {
                    rows[pos] = row;
                }
            }
            None => {
                *position = Some(rows.len());
                rows.push(row);
            }
        }
    }
    let entry_of = |row: &IndexRow, with_seq: bool| {
        let mut entry = Map::new();
        entry.insert("id".to_string(), Value::String(row.id.clone()));
        if let Some(name) = &row.thread_name {
            entry.insert("thread_name".to_string(), Value::String(name.clone()));
        }
        if let Some(updated) = &row.updated_at {
            entry.insert("updated_at".to_string(), Value::String(updated.clone()));
        }
        if with_seq {
            entry.insert("seq".to_string(), Value::from(row.seq));
            entry.insert(
                "firstSeq".to_string(),
                Value::from(row.first_seq),
            );
        }
        Value::Object(entry)
    };
    rows.sort_unstable_by(|a, b| b.ms.cmp(&a.ms).then(a.first_seq.cmp(&b.first_seq)));
    if let Some(limit) = limit {
        rows.truncate(limit);
    }
    for row in &rows {
        emit(entry_of(row, irregular != 0))?;
    }
    Ok(serde_json::json!({"count": irregular + rows.len() as u64}))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let items = input
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "thread_index: input.items must be an array".to_string())?;
    if items.len() > MAX_ITEMS {
        return Err("thread_index: input.items exceeds 128 entries".to_string());
    }
    let mut result = Map::new();
    for item in items {
        let item = item
            .as_object()
            .ok_or_else(|| "thread_index: items entries must be objects".to_string())?;
        let text = |field: &str| {
            item.get(field)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("thread_index: items entry requires {field}"))
        };
        let id = text("id")?;
        let file = text("file")?;
        if result.contains_key(id) {
            continue;
        }
        if let Some(meta) = read_session_meta(file) {
            result.insert(id.to_string(), meta);
        }
    }
    Ok(Value::Object(result))
}
