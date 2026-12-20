//! Token snapshot probe for uncompressed Codex rollout JSONL files.
//!
//! Protocol (see `codexTokenUsage.ts`):
//! - input: `{"file": "<rollout .jsonl path>"}` for one snapshot, or
//!   `{"files": ["<path>", ...]}` (at most 64) for a batch aligned with the
//!   input order.
//! - output: one `TokenSnapshot` (`{info, updatedAt, contextPending?,
//!   observedAt?}`) or `null` when the scanned range holds no token row.
//!   Batch entries are independently null when a file cannot be read.
//!   IO and input errors are `Err` for the single-file form.
//!
//! For uncompressed rollouts, scan the
//! tail backwards in windows of 64KiB doubling to 32MiB (whole file when
//! smaller), keep the newest `token_count` info plus a compaction that
//! sits newer than it, and never sum replayed counters. Compressed
//! (`.jsonl.zst`) rollouts use the joint lifecycle/usage projection.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::time::UNIX_EPOCH;

const MAX_FILES: usize = 64;
const WINDOW_LIMIT: u64 = 32 * 1024 * 1024;

const NEEDLES: &[&[u8]] = &[
    b"\"token_count\"",
    b"\"compacted\"",
    b"\"context_compacted\"",
    b"\"context_compaction\"",
];

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    memchr::memmem::find(haystack, needle).is_some()
}

/// Mirror of the TypeScript truthiness check on `payload.info`.
fn truthy(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(b) => *b,
        serde_json::Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        serde_json::Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn timestamp(row: &serde_json::Value) -> Option<String> {
    row.get("timestamp")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_compaction(row: &serde_json::Value) -> bool {
    let kind = row.get("type").and_then(serde_json::Value::as_str);
    if kind == Some("compacted") {
        return true;
    }
    if kind != Some("event_msg") {
        return false;
    }
    matches!(
        row.get("payload")
            .and_then(|payload| payload.get("type"))
            .and_then(serde_json::Value::as_str),
        Some("context_compacted") | Some("context_compaction")
    )
}

fn token_info(row: &serde_json::Value) -> Option<serde_json::Value> {
    if row.get("type").and_then(serde_json::Value::as_str) != Some("event_msg") {
        return None;
    }
    let payload = row.get("payload")?;
    if payload.get("type").and_then(serde_json::Value::as_str) != Some("token_count") {
        return None;
    }
    let info = payload.get("info")?;
    truthy(info).then(|| info.clone())
}

fn snapshot(
    info: serde_json::Value,
    updated_at: Option<String>,
    compacted_at: Option<String>,
) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    object.insert("info".to_string(), info);
    if let Some(updated_at) = updated_at {
        object.insert(
            "updatedAt".to_string(),
            serde_json::Value::String(updated_at),
        );
    }
    if let Some(compacted_at) = compacted_at {
        object.insert("contextPending".to_string(), serde_json::Value::Bool(true));
        object.insert(
            "observedAt".to_string(),
            serde_json::Value::String(compacted_at),
        );
    }
    serde_json::Value::Object(object)
}

fn read_snapshot(file: &str) -> Result<Option<serde_json::Value>, String> {
    let mut handle = File::open(file).map_err(|e| format!("usage: open {file}: {e}"))?;
    let size = handle
        .metadata()
        .map_err(|e| format!("usage: stat {file}: {e}"))?
        .len();
    if size == 0 {
        return Ok(None);
    }

    let mut window = 64 * 1024u64;
    let mut compacted_at: Option<String>;
    loop {
        let start = size.saturating_sub(window);
        let mut buffer = vec![0u8; (size - start) as usize];
        handle
            .seek(SeekFrom::Start(start))
            .and_then(|_| handle.read_exact(&mut buffer))
            .map_err(|e| format!("usage: read {file}: {e}"))?;

        // The newest compaction inside this window only; a wider retry
        // recomputes it.
        compacted_at = None;
        let mut end = buffer.len();
        let mut is_final = true;
        while end > 0 {
            let (line, previous) = match memchr::memrchr(b'\n', &buffer[..end]) {
                Some(newline) => (&buffer[newline + 1..end], Some(newline)),
                None => (&buffer[..end], None),
            };
            // The first line of a window may be truncated and the final
            // line may still be appended; both are skipped, as in TS.
            let skip = is_final || (previous.is_none() && start > 0);
            is_final = false;
            if !skip && NEEDLES.iter().any(|needle| contains(line, needle)) {
                if let Ok(row) = serde_json::from_slice::<serde_json::Value>(line) {
                    if compacted_at.is_none() && is_compaction(&row) {
                        compacted_at = timestamp(&row);
                    }
                    if let Some(info) = token_info(&row) {
                        return Ok(Some(snapshot(info, timestamp(&row), compacted_at)));
                    }
                }
            }
            match previous {
                Some(newline) => end = newline,
                None => break,
            }
        }

        if start == 0 || window >= WINDOW_LIMIT {
            break;
        }
        window *= 2;
    }

    Ok(compacted_at.map(|at| {
        snapshot(
            serde_json::Value::Object(Default::default()),
            Some(at.clone()),
            Some(at),
        )
    }))
}

// Match the sidebar's 2 MiB tail and its final unterminated line. A null
// result means "try an older rollout"; an empty timestamp means "not done".
fn completion_tail(path: &str, size: u64) -> Result<Option<String>, String> {
    let mut file = File::open(path).map_err(|_| "open failed")?;
    let len = size.min(2 * 1024 * 1024) as usize;
    let mut buf = vec![0; len];
    let mut right = len;
    let mut pos = len;
    while pos > 0 {
        let start = pos.saturating_sub(64 * 1024);
        file.seek(SeekFrom::Start(size - (len - start) as u64))
            .and_then(|_| file.read_exact(&mut buf[start..pos]))
            .map_err(|_| "read failed")?;
        for newline in memchr::memrchr_iter(b'\n', &buf[start..pos]) {
            let at = start + newline;
            if let Some(value) = line_completion(&buf[at + 1..right]) {
                return Ok(Some(value));
            }
            right = at;
        }
        pos = start;
    }
    if size == len as u64 || right == len {
        return Ok(line_completion(&buf[..right]));
    }
    Ok(None)
}

fn completion_entry(path: &str, size: u64) -> serde_json::Value {
    match completion_tail(path, size) {
        Ok(Some(value)) => value.into(),
        Ok(None) => serde_json::Value::Null,
        // Keep one bad file from failing the batch; false asks the caller to
        // use its original local fallback for this entry only.
        Err(_) => serde_json::Value::Bool(false),
    }
}

pub fn completion(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    if let Some(files) = input.get("files") {
        let files = files
            .as_array()
            .filter(|files| files.len() <= MAX_FILES)
            .ok_or("invalid completion batch")?;
        let rows = files
            .iter()
            .map(|entry| {
                entry
                    .get("file")
                    .and_then(serde_json::Value::as_str)
                    .zip(entry.get("size").and_then(serde_json::Value::as_u64))
                    .map(|(path, size)| completion_entry(path, size))
                    .unwrap_or(serde_json::Value::Bool(false))
            })
            .collect();
        return Ok(serde_json::Value::Array(rows));
    }
    let path = input["file"].as_str().ok_or("missing file")?;
    let size = input["size"].as_u64().ok_or("missing size")?;
    Ok(match completion_tail(path, size)? {
        Some(value) => value.into(),
        None => serde_json::Value::Null,
    })
}

fn line_completion(line: &[u8]) -> Option<String> {
    if !contains(line, b"event_msg")
        || !(contains(line, b"\"task_") || contains(line, b"\"turn_aborted\""))
    {
        return None;
    }
    lifecycle_timestamp(&serde_json::from_slice(line).ok()?)
}

fn lifecycle_timestamp(row: &serde_json::Value) -> Option<String> {
    if row["type"] != "event_msg" {
        return None;
    }
    match row["payload"]["type"].as_str() {
        Some("task_complete" | "task_completed") => Some(timestamp(row).unwrap_or_default()),
        Some("task_started" | "turn_aborted") => Some(String::new()),
        _ => None,
    }
}

// Match rollout_archive::read_tail's 4 MiB window, including the leading line
// discard. Drain all frames to EOF before accepting either projection.
const ARCHIVE_WINDOW: usize = 4 * 1024 * 1024;
fn archive(
    file: &str,
    ring: &mut [u8],
    decoder: &mut zstd::zstd_safe::DCtx<'static>,
) -> std::io::Result<serde_json::Value> {
    use zstd::zstd_safe::{get_error_name, DCtx};
    let input = std::io::BufReader::with_capacity(DCtx::in_size(), File::open(file)?);
    // Reset even after a truncated frame. Reuse only the lane's allocations.
    decoder
        .init()
        .map_err(|code| std::io::Error::other(get_error_name(code)))?;
    let mut stream = zstd::Decoder::with_context(input, decoder);
    let mut written = 0u64;
    loop {
        let pos = (written % ARCHIVE_WINDOW as u64) as usize;
        let n = stream.read(&mut ring[pos..])?;
        if n == 0 {
            break;
        }
        written += n as u64;
    }
    let buf = if written > ARCHIVE_WINDOW as u64 {
        ring.rotate_left((written % ARCHIVE_WINDOW as u64) as usize);
        let start = memchr::memchr(b'\n', ring).map_or(ARCHIVE_WINDOW, |i| i + 1);
        &ring[start..]
    } else {
        &ring[..written as usize]
    };

    let mut completion = None;
    let mut usage = None;
    let mut compacted_at = None;
    for (index, line) in buf.rsplit(|b| *b == b'\n').enumerate() {
        // A terminal marker can be the final unterminated line. Usage
        // snapshots only accept complete lines, matching the mobile reader.
        let lifecycle = completion.is_none()
            && contains(line, b"event_msg")
            && (contains(line, b"\"task_") || contains(line, b"\"turn_aborted\""));
        let counters =
            index != 0 && usage.is_none() && NEEDLES.iter().any(|needle| contains(line, needle));
        if !lifecycle && !counters {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<serde_json::Value>(line) else {
            continue;
        };
        if lifecycle {
            completion = lifecycle_timestamp(&row);
        }
        if counters {
            if compacted_at.is_none() && is_compaction(&row) {
                compacted_at = timestamp(&row);
            }
            if let Some(info) = token_info(&row) {
                usage = Some(snapshot(info, timestamp(&row), compacted_at.take()));
            }
        }
        if completion.is_some() && usage.is_some() {
            break;
        }
    }
    if let Some(at) = compacted_at {
        usage = Some(snapshot(serde_json::json!({}), Some(at.clone()), Some(at)));
    }
    Ok(serde_json::json!({"completion": completion, "usage": usage}))
}

pub fn archives(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let files = input["files"]
        .as_array()
        .filter(|a| a.len() <= MAX_FILES)
        .ok_or("invalid archive batch")?;
    let lane = || {
        let mut ring = vec![0; ARCHIVE_WINDOW];
        let mut decoder = zstd::zstd_safe::DCtx::create();
        move |file: &serde_json::Value| {
            file.as_str()
                .filter(|path| path.ends_with(".jsonl.zst"))
                .and_then(|path| archive(path, &mut ring, &mut decoder).ok())
                .unwrap_or_default()
        }
    };
    if files.len() < 2 {
        return Ok(serde_json::Value::Array(files.iter().map(lane()).collect()));
    }
    // One long zstd frame must not hold up the next group of short ones.
    // Keep at most four decoders alive and preserve request order in the reply.
    use std::sync::atomic::{AtomicUsize, Ordering};
    let next = AtomicUsize::new(0);
    let mut results = vec![serde_json::Value::Null; files.len()];
    std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..files.len().min(4))
            .map(|_| {
                scope.spawn(|| {
                    let mut one = lane();
                    let mut done = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(file) = files.get(i) else { break };
                        done.push((i, one(file)));
                    }
                    done
                })
            })
            .collect();
        for job in jobs {
            if let Ok(rows) = job.join() {
                for (index, value) in rows {
                    results[index] = value;
                }
            }
        }
    });
    Ok(serde_json::Value::Array(results))
}

fn mtime_ms(meta: &std::fs::Metadata) -> Option<f64> {
    let elapsed = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(elapsed.as_secs() as f64 * 1000.0 + elapsed.subsec_nanos() as f64 / 1e6)
}

fn strip_verbatim_prefix(text: &str) -> String {
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{rest}")
    } else if let Some(rest) = text.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else {
        text.to_string()
    }
}

#[cfg(windows)]
enum FastUsage {
    Hit(serde_json::Value),
    Continue,
    Fallback,
}

#[cfg(windows)]
fn final_path(file: &File) -> Option<String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
    };
    let mut buffer = vec![0u16; 260];
    loop {
        if buffer.len() > u32::MAX as usize {
            return None;
        }
        // SAFETY: `file` owns the handle for the duration of this call and
        // `buffer` is a live, writable allocation whose length in u16s is
        // passed as the capacity, so the API cannot write outside it and
        // retains no pointer past the call. The checked length fits u32.
        let len = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle() as _,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
            )
        };
        if len == 0 {
            return None;
        }
        if (len as usize) < buffer.len() {
            return String::from_utf16(&buffer[..len as usize]).ok();
        }
        // Too small: the API returned the required size including the NUL.
        buffer.resize((len as usize).max(buffer.len()) + 1, 0);
    }
}

#[cfg(windows)]
pub(super) fn archive_attributes(file: &File, path: &str) -> Option<serde_json::Value> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_BASIC_INFO,
    };
    let handle = file.as_raw_handle() as _;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: file owns the live handle. Both output pointers are aligned,
    // writable structures of the exact type and size expected by Win32.
    let ok = unsafe {
        GetFileInformationByHandle(handle, &mut info) != 0
            && GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                std::ptr::from_mut(&mut basic).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            ) != 0
    };
    if !ok || basic.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return None;
    }
    // Same tuple as Node's bigint stat. Keep the index and timestamps out
    // of JSON numbers: rounding either could hide a replacement archive.
    let nanos = |ticks: i64| (i128::from(ticks) - 116_444_736_000_000_000) * 100;
    let pair = |hi: u32, lo: u32| (u64::from(hi) << 32) | u64::from(lo);
    let written = info.ftLastWriteTime;
    if pair(written.dwHighDateTime, written.dwLowDateTime) != basic.LastWriteTime as u64 {
        return None;
    }
    let size = pair(info.nFileSizeHigh, info.nFileSizeLow);
    let ino = pair(info.nFileIndexHigh, info.nFileIndexLow);
    let modified = nanos(basic.LastWriteTime);
    let identity = format!(
        "{}:{ino}:{}:{size}:{modified}:{}",
        info.dwVolumeSerialNumber,
        nanos(basic.CreationTime),
        nanos(basic.ChangeTime)
    );
    let mtime_ms =
        (modified / 1_000_000_000) as f64 * 1000.0 + (modified % 1_000_000_000) as f64 / 1e6;
    Some(serde_json::json!({
        "file": path, "size": size, "mtimeMs": mtime_ms, "identity": identity,
    }))
}

#[cfg(windows)]
fn resolve_usage_file_fast(candidate: &str) -> FastUsage {
    use std::os::windows::fs::OpenOptionsExt;
    // access_mode(0) opens without read/write access: enough for stat and
    // final-path lookup, and reparse points are followed by default.
    let file = match std::fs::OpenOptions::new().access_mode(0).open(candidate) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return FastUsage::Continue,
        Err(_) => return FastUsage::Fallback,
    };
    let Some(raw) = final_path(&file) else {
        return FastUsage::Fallback;
    };
    let path = strip_verbatim_prefix(&raw);
    if path.ends_with(".jsonl.zst") {
        if let Some(row) = archive_attributes(&file, &path) {
            return FastUsage::Hit(row);
        }
    }
    let meta = match file.metadata() {
        Ok(meta) => meta,
        Err(_) => return FastUsage::Fallback,
    };
    if !meta.is_file() {
        return FastUsage::Continue;
    }
    let Some(mtime_ms) = mtime_ms(&meta) else {
        return FastUsage::Fallback;
    };
    FastUsage::Hit(serde_json::json!({
        "file": path,
        "size": meta.len(),
        "mtimeMs": mtime_ms,
    }))
}

// Mirror `resolveRollout`: the plain path wins over `.jsonl.zst`, symlinks
// and junctions are followed, and the returned path is the native real
// path (Windows drive / UNC form without the `\\?\` verbatim prefix).
fn resolve_usage_file(file: &str) -> Option<serde_json::Value> {
    let plain = if file.ends_with(".jsonl.zst") {
        &file[..file.len() - ".zst".len()]
    } else {
        file
    };
    let mut candidates = vec![plain.to_string()];
    if plain.ends_with(".jsonl") {
        candidates.push(format!("{plain}.zst"));
    }
    for candidate in &candidates {
        #[cfg(windows)]
        match resolve_usage_file_fast(candidate) {
            FastUsage::Hit(value) => return Some(value),
            FastUsage::Continue => continue,
            FastUsage::Fallback => {}
        }
        let canonical = match std::fs::canonicalize(candidate) {
            Ok(path) => path,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        let meta = std::fs::metadata(&canonical).ok()?;
        if !meta.is_file() {
            continue;
        }
        let mtime_ms = mtime_ms(&meta)?;
        let text = strip_verbatim_prefix(canonical.to_str()?);
        return Some(serde_json::json!({
            "file": text,
            "size": meta.len(),
            "mtimeMs": mtime_ms,
        }));
    }
    None
}

// The desktop index often still names the plain rollout after compression.
// Enumerate a shared directory once per request instead of failing an open
// for every plain name. Never cache directory entries across requests.
#[cfg(windows)]
struct UsageDir {
    path: std::path::PathBuf,
    names: std::collections::HashSet<String>,
}

#[cfg(windows)]
impl UsageDir {
    fn probe(&self, name: &std::ffi::OsStr) -> Option<serde_json::Value> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        let name = name.to_str().filter(|s| s.is_ascii())?;
        let plain = name.strip_suffix(".zst").unwrap_or(name);
        let candidate = self
            .names
            .get(plain)
            .or_else(|| self.names.get(&format!("{plain}.zst")))?;
        let physical = self.path.join(candidate);
        // Directory sizes can lag an open writer. Stat the file itself;
        // links still need the full final-path probe.
        let file = std::fs::OpenOptions::new()
            .access_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&physical)
            .ok()?;
        let path = strip_verbatim_prefix(physical.to_str()?);
        if candidate != plain {
            return archive_attributes(&file, &path);
        }
        // Exact directory spelling plus a non-link handle lets plain siblings
        // share the canonical parent without a final-path query per file.
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
        Some(serde_json::json!({"file": path, "size": meta.len(), "mtimeMs": mtime_ms(&meta)?}))
    }
}

#[cfg(windows)]
fn usage_names(dir: &std::path::Path) -> Option<std::collections::HashSet<String>> {
    use std::collections::HashSet;
    let mut plain = HashSet::new();
    let mut folded_plain = HashSet::new();
    let mut archives = HashSet::new();
    for (i, entry) in std::fs::read_dir(dir).ok()?.enumerate() {
        // Never infer absence from an incomplete or unbounded listing.
        if i >= 1024 {
            return None;
        }
        let name = entry.ok()?.file_name().into_string().ok()?;
        let folded = name.to_ascii_lowercase();
        if folded.ends_with(".jsonl") {
            folded_plain.insert(folded);
            plain.insert(name);
        } else if name.ends_with(".jsonl.zst") {
            archives.insert(name);
        }
    }
    plain.extend(
        archives
            .into_iter()
            .filter(|name| !folded_plain.contains(&name[..name.len() - 4].to_ascii_lowercase())),
    );
    Some(plain)
}

#[cfg(windows)]
fn shared_usage_dirs(
    files: &[serde_json::Value],
) -> std::collections::HashMap<&std::path::Path, UsageDir> {
    use std::collections::HashMap;
    use std::path::Path;
    let mut counts = HashMap::new();
    for dir in files.iter().filter_map(|v| Path::new(v.as_str()?).parent()) {
        *counts.entry(dir).or_insert(0) += 1;
    }
    counts
        .into_iter()
        .filter_map(|(dir, count)| {
            if count < 6 || !dir.is_absolute() {
                return None;
            }
            let path = std::fs::canonicalize(dir).ok()?;
            let names = usage_names(&path).unwrap_or_default();
            Some((dir, UsageDir { path, names }))
        })
        .collect()
}

pub fn usage_files(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let files = input
        .get("files")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "usage: input.files must be an array".to_string())?;
    if files.len() > MAX_FILES {
        return Err(format!("usage: input.files exceeds {MAX_FILES} entries"));
    }
    #[cfg(windows)]
    let dirs = shared_usage_dirs(files);
    let one = |entry: &serde_json::Value| -> serde_json::Value {
        #[cfg(windows)]
        if let Some(file) = entry
            .as_str()
            .filter(|s| s.ends_with(".jsonl") || s.ends_with(".jsonl.zst"))
        {
            let path = std::path::Path::new(file);
            if let (Some(dir), Some(name)) = (
                path.parent().and_then(|p| dirs.get(p)),
                path.file_name()
                    .filter(|n| !n.as_encoded_bytes().contains(&b':')),
            ) {
                if let Some(row) = dir.probe(name) {
                    return row;
                }
                if let Some(row) = dir.path.join(name).to_str().and_then(resolve_usage_file) {
                    return row;
                }
            }
        }
        entry
            .as_str()
            .filter(|file| !file.is_empty())
            .and_then(resolve_usage_file)
            .unwrap_or(serde_json::Value::Null)
    };
    if files.len() < 4 {
        return Ok(serde_json::Value::Array(files.iter().map(one).collect()));
    }
    // At most four strided lanes; results are reassembled in input order.
    let mut output = vec![serde_json::Value::Null; files.len()];
    std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..4)
            .map(|lane| {
                scope.spawn(move || {
                    files
                        .iter()
                        .skip(lane)
                        .step_by(4)
                        .map(one)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for (lane, job) in jobs.into_iter().enumerate() {
            if let Ok(values) = job.join() {
                for (slot, value) in output.iter_mut().skip(lane).step_by(4).zip(values) {
                    *slot = value;
                }
            }
        }
    });
    Ok(serde_json::Value::Array(output))
}

pub fn run(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    if let Some(files) = input.get("files") {
        let files = files
            .as_array()
            .ok_or_else(|| "usage: input.files must be an array".to_string())?;
        if files.len() > MAX_FILES {
            return Err(format!("usage: input.files exceeds {MAX_FILES} entries"));
        }
        let mut results = Vec::with_capacity(files.len());
        for entry in files {
            let file = entry
                .as_str()
                .filter(|file| !file.is_empty())
                .ok_or_else(|| {
                    "usage: input.files entries must be non-empty strings".to_string()
                })?;
            results.push(
                read_snapshot(file)
                    .ok()
                    .flatten()
                    .unwrap_or(serde_json::Value::Null),
            );
        }
        return Ok(serde_json::Value::Array(results));
    }

    let file = input
        .get("file")
        .and_then(serde_json::Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "usage: input.file must be a non-empty string".to_string())?;
    Ok(match read_snapshot(file)? {
        Some(snapshot) => snapshot,
        None => serde_json::Value::Null,
    })
}
