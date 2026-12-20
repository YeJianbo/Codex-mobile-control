use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

// DSH catalog probes leave a session header and setup records. Only a
// complete, recognized log can stand in for the normal session projection.
fn setup_only(file: &Path, size: u64) -> Option<bool> {
    let mut raw = Vec::new();
    File::open(file)
        .ok()?
        .take(size + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() as u64 != size {
        return None;
    }
    // Each append is a frame. Decode into a fixed buffer, including the last
    // frame, so an unfinished append can never become a cached empty entry.
    let mut frames = raw.as_slice();
    let mut body = [0u8; 16384];
    let mut end = 0;
    while !frames.is_empty() {
        let size = zstd::zstd_safe::find_frame_compressed_size(frames).ok()?;
        let (frame, rest) = frames.split_at(size);
        end += zstd::bulk::decompress_to_buffer(frame, &mut body[end..]).ok()?;
        frames = rest;
    }
    let text = std::str::from_utf8(&body[..end]).ok()?;
    let mut lines = text.lines();
    let header: Value = serde_json::from_str(lines.next()?).ok()?;
    if header["type"] != "session"
        || header["version"] != 4
        || !header["id"].is_string()
        || header["cwd"].as_str()?.is_empty()
    {
        return None;
    }
    for line in lines {
        let row: Value = serde_json::from_str(line).ok()?;
        if !matches!(
            row["type"].as_str()?,
            "permission/preset" | "sandbox/mode" | "approval/policy"
        ) {
            return Some(false);
        }
    }
    Some(true)
}

// Cached build-path scans no longer pass the full summary cache to Rust.
// Remember verified setup probes by path/size/mtime so periodic scans do not
// reopen every small compressed setup log in this reader process.
fn setup_cache() -> &'static Mutex<HashMap<(String, u64, u128), bool>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, u64, u128), bool>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn setup_cached(file: &str, size: u64, stamp: u128) -> Option<bool> {
    let key = (file.to_string(), size, stamp);
    if let Ok(cache) = setup_cache().lock() {
        if let Some(value) = cache.get(&key).copied() {
            return Some(value);
        }
    }
    let value = setup_only(Path::new(file), size)?;
    if let Ok(mut cache) = setup_cache().lock() {
        if cache.len() > 16_384 {
            cache.clear();
        }
        cache.insert(key, value);
    }
    Some(value)
}

fn directories(root: &Path) -> io::Result<Vec<PathBuf>> {
    let mut dirs = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            dirs.push(entry.path());
        }
    }
    dirs.sort_unstable();
    Ok(dirs)
}

enum ScanFailure {
    Missing,
    Invalid,
    Error,
}

fn missing_parent_is_directory(path: &Path) -> bool {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    match fs::metadata(parent) {
        Ok(meta) => meta.is_dir(),
        Err(error) => error.kind() == io::ErrorKind::NotFound,
    }
}

fn directory_genuinely_missing(directory: &Path) -> bool {
    match fs::metadata(directory) {
        Ok(_) => false,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            missing_parent_is_directory(directory)
        }
        Err(_) => false,
    }
}

fn scan(dir: &Path, known: &HashSet<&str>) -> Result<Option<Value>, ScanFailure> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            return Err(if error.kind() == io::ErrorKind::NotFound
                && directory_genuinely_missing(dir)
            {
                ScanFailure::Missing
            } else {
                ScanFailure::Error
            });
        }
    };
    let mut plain = None;
    for entry in entries {
        let entry = entry.map_err(|_| ScanFailure::Error)?;
        let compressed = entry.file_name() == "session.v4.jsonl.zstd";
        if !compressed && entry.file_name() != "session.v4.jsonl" {
            continue;
        }
        let path = entry.path();
        let file = path.to_str().ok_or(ScanFailure::Invalid)?;
        let meta = entry.metadata().map_err(|_| ScanFailure::Error)?;
        if !meta.is_file() {
            return Err(ScanFailure::Invalid);
        }
        let time = meta
            .modified()
            .map_err(|_| ScanFailure::Invalid)?
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ScanFailure::Invalid)?;
        let ms = time.as_secs() as f64 * 1000.0 + time.subsec_nanos() as f64 / 1e6;
        let empty = compressed
            && meta.len() <= 4096
            && !known.contains(file)
            && matches!(setup_cached(file, meta.len(), time.as_nanos()), Some(true));
        let row = json!([file, meta.len(), ms, empty]);
        if compressed {
            return Ok(Some(row));
        }
        plain = Some(row);
    }
    Ok(plain)
}

pub(crate) fn load_summaries(cache_file: &str, root: &str) -> Value {
    let invalid = || json!({"loaded": false, "invalid": true, "events": []});
    let raw = match fs::read(cache_file) {
        Ok(raw) => raw,
        Err(_) => return invalid(),
    };
    let parsed: Value = match serde_json::from_slice(&raw) {
        Ok(parsed) => parsed,
        Err(_) => return invalid(),
    };
    if parsed.get("version").and_then(Value::as_f64) != Some(2.0)
        || parsed.get("root").and_then(Value::as_str) != Some(root)
    {
        return invalid();
    }
    let mut skipped = false;
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    match parsed.get("entries") {
        None | Some(Value::Null) => {}
        Some(Value::Object(entries)) => {
            for (file, entry) in entries {
                let revision = entry.get("revision").and_then(Value::as_str);
                let session = entry.get("session");
                let valid = revision.is_some()
                    && session
                        .and_then(Value::as_object)
                        .map(|object| {
                            object.contains_key("sessionId")
                                && object.get("file").and_then(Value::as_str) == Some(file.as_str())
                        })
                        .unwrap_or(false);
                if !valid {
                    skipped = true;
                    continue;
                }
                seen.insert(file.clone());
                rows.push(json!({
                    "kind": "entry",
                    "file": file,
                    "revision": revision.unwrap(),
                    "session": session.unwrap()
                }));
            }
        }
        Some(_) => skipped = true,
    }
    match parsed.get("setupOnly") {
        None | Some(Value::Null) => {}
        Some(Value::Object(setup)) => {
            for (file, revision) in setup {
                let Some(revision) = revision.as_str() else {
                    skipped = true;
                    continue;
                };
                if seen.contains(file) {
                    skipped = true;
                    continue;
                }
                rows.push(json!({
                    "kind": "setupOnly",
                    "file": file,
                    "revision": revision
                }));
            }
        }
        Some(_) => skipped = true,
    }
    json!({"loaded": true, "invalid": skipped, "events": rows})
}

fn cache_save(input: &Value) -> Result<Value, String> {
    let cache_file = input["cacheFile"]
        .as_str()
        .ok_or("missing cacheFile")?;
    let root = input["root"].as_str().ok_or("missing root")?;
    let tmp_file = input["tmpFile"].as_str().ok_or("missing tmpFile")?;
    let rebuild = input["rebuild"].as_bool().unwrap_or(false);
    let mut entries = serde_json::Map::new();
    let mut setup = serde_json::Map::new();
    if !rebuild {
        let raw = fs::read(cache_file).map_err(|_| "cache read failed".to_string())?;
        let parsed: Value = serde_json::from_slice(&raw).map_err(|_| "cache parse failed".to_string())?;
        if parsed.get("version").and_then(Value::as_f64) != Some(2.0)
            || parsed.get("root").and_then(Value::as_str) != Some(root)
        {
            return Err("cache mismatch".to_string());
        }
        match parsed.get("entries") {
            None | Some(Value::Null) => {}
            Some(Value::Object(map)) => entries = map.clone(),
            Some(_) => return Err("cache entries invalid".to_string()),
        }
        match parsed.get("setupOnly") {
            None | Some(Value::Null) => {}
            Some(Value::Object(map)) => setup = map.clone(),
            Some(_) => return Err("cache setupOnly invalid".to_string()),
        }
    }
    match input.get("remove") {
        None | Some(Value::Null) => {}
        Some(Value::Array(files)) => {
            for file in files {
                let file = file.as_str().ok_or("invalid remove item")?;
                entries.remove(file);
                setup.remove(file);
            }
        }
        Some(_) => return Err("invalid remove".to_string()),
    }
    match input.get("setupOnly") {
        None | Some(Value::Null) => {}
        Some(Value::Array(rows)) => {
            for row in rows {
                let file = row["file"].as_str().ok_or("invalid setupOnly item")?;
                let revision = row["revision"].as_str().ok_or("invalid setupOnly item")?;
                entries.remove(file);
                setup.insert(file.to_string(), Value::String(revision.to_string()));
            }
        }
        Some(_) => return Err("invalid setupOnly".to_string()),
    }
    match input.get("entries") {
        None | Some(Value::Null) => {}
        Some(Value::Array(rows)) => {
            for row in rows {
                let file = row["file"].as_str().ok_or("invalid entry item")?;
                let revision = row["revision"].as_str().ok_or("invalid entry item")?;
                let session = row
                    .get("session")
                    .filter(|session| session.is_object())
                    .ok_or("invalid entry item")?;
                setup.remove(file);
                entries.insert(
                    file.to_string(),
                    json!({"revision": revision, "session": session}),
                );
            }
        }
        Some(_) => return Err("invalid entries".to_string()),
    }
    let mut payload = serde_json::Map::new();
    payload.insert("version".to_string(), json!(2));
    payload.insert("root".to_string(), Value::String(root.to_string()));
    payload.insert("entries".to_string(), Value::Object(entries));
    payload.insert("setupOnly".to_string(), Value::Object(setup));
    let bytes = serde_json::to_vec(&Value::Object(payload)).map_err(|_| "cache encode failed".to_string())?;
    if let Some(parent) = Path::new(tmp_file).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|_| "cache mkdir failed".to_string())?;
        }
    }
    if fs::write(tmp_file, &bytes).is_err() {
        let _ = fs::remove_file(tmp_file);
        return Err("cache write failed".to_string());
    }
    if let Err(error) = fs::rename(tmp_file, cache_file) {
        let _ = fs::remove_file(tmp_file);
        return Err(error.to_string());
    }
    Ok(json!({"saved": true}))
}

fn known_files(input: &Value) -> HashSet<&str> {
    input
        .get("known")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn directory_scan(input: &Value) -> Result<Value, String> {
    let directory = input["directory"].as_str().ok_or("missing directory")?;
    let known = known_files(input);
    let rows = match scan(Path::new(directory), &known) {
        Ok(Some(row)) => vec![row],
        Ok(None) | Err(ScanFailure::Missing) => Vec::new(),
        Err(ScanFailure::Invalid) => return Err("invalid session directory".to_string()),
        Err(ScanFailure::Error) => return Err("read session directory".to_string()),
    };
    Ok(Value::Array(rows))
}

const DIRECTORY_SCAN_LIMIT: usize = 64;

fn directories_scan(input: &Value) -> Result<Value, String> {
    let directories = input
        .get("directories")
        .and_then(Value::as_array)
        .ok_or("missing directories")?;
    if directories.len() > DIRECTORY_SCAN_LIMIT {
        return Err("too many directories".to_string());
    }
    let known = known_files(input);
    let mut seen = HashSet::new();
    let mut results = Vec::with_capacity(directories.len());
    for value in directories {
        let directory = value.as_str().ok_or("invalid directory")?;
        if !seen.insert(directory) {
            continue;
        }
        let result = match scan(Path::new(directory), &known) {
            Ok(Some(entry)) => {
                json!({"directory": directory, "status": "found", "entry": entry})
            }
            Ok(None) => json!({"directory": directory, "status": "empty"}),
            Err(ScanFailure::Missing) => json!({"directory": directory, "status": "missing"}),
            Err(ScanFailure::Invalid) => json!({"directory": directory, "status": "invalid"}),
            Err(ScanFailure::Error) => json!({"directory": directory, "status": "error"}),
        };
        results.push(result);
    }
    Ok(json!({"results": results}))
}

pub fn run(input: &Value) -> Result<Value, String> {
    match input.get("action").and_then(Value::as_str) {
        Some("cache_load") => {
            let cache_file = input["cacheFile"].as_str().ok_or("missing cacheFile")?;
            let root = input["root"].as_str().ok_or("missing root")?;
            return Ok(load_summaries(cache_file, root));
        }
        Some("cache_save") => return cache_save(input),
        Some("directory") => return directory_scan(input),
        Some("directories") => return directories_scan(input),
        Some("inventory") | None => {}
        Some(_) => return Err("unknown action".to_string()),
    }
    let root = Path::new(input["root"].as_str().ok_or("missing root")?);
    match fs::metadata(root) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Err("read workspaces".to_string()),
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                && missing_parent_is_directory(root) =>
        {
            return Ok(Value::Array(Vec::new()));
        }
        Err(_) => return Err("read workspaces".to_string()),
    }
    let known = known_files(input);
    let mut dirs = Vec::new();
    for workspace in directories(root).map_err(|_| "read workspaces")? {
        dirs.extend(directories(&workspace).map_err(|_| "read sessions")?);
    }
    // Keep readdir order for duplicate ids regardless of completion order.
    let mut rows = vec![None; dirs.len()];
    let width = dirs.len().div_ceil(4).max(1);
    std::thread::scope(|scope| {
        let mut jobs = Vec::new();
        for (paths, slots) in dirs.chunks(width).zip(rows.chunks_mut(width)) {
            let known = &known;
            jobs.push(scope.spawn(move || {
                for (dir, slot) in paths.iter().zip(slots) {
                    *slot = scan(dir, known).map_err(|_| "read session")?;
                }
                Ok::<_, &str>(())
            }));
        }
        for job in jobs {
            job.join().map_err(|_| "reader failed")??;
        }
        Ok::<_, &str>(())
    })?;
    Ok(Value::Array(rows.into_iter().flatten().collect()))
}
