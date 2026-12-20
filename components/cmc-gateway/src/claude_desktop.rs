//! Claude Desktop session discovery, metadata caching and tail/incremental
//! JSONL event projection inside cmc-read.
//!
//! Keeps the existing `claude` usage-metering op untouched. Live PID probes
//! stay in Node (`alive` / `isPrintProcess`) so this module never spawns
//! PowerShell or inspects remote processes.
use ring::digest::{Context, SHA256};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const DEFAULT_MAX_BYTES: u64 = 8 * 1024 * 1024;
const RECENT_SEARCH_LIMIT: usize = 200;
/// Stay below the 16MB per-response IPC cap, with room for the reply wrapper.
const RETURN_LIMIT: usize = 16 * 1024 * 1024 - 128 * 1024;
const STREAM_BUF_CAPACITY: usize = 64 * 1024;
const MAX_EVENTS_CACHE: usize = 16;
const MAX_EVENTS_CACHE_TOTAL: usize = 50_000;


#[path = "claude_desktop/cache.rs"]
mod cache;
#[path = "claude_desktop/events.rs"]
mod events;
#[path = "claude_desktop/projection.rs"]
mod projection;

use self::{cache::*, events::*, projection::*};

struct IndexCandidate {
    id: String,
    session_id: String,
    cli_session_id: String,
    jsonl_path: PathBuf,
    meta_mtime_ms: f64,
    meta_birthtime_ms: f64,
    jsonl_mtime_ms: f64,
    jsonl_size: u64,
    meta: Value,
    label_idx: Option<usize>,
}


fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn js_nonblank(text: &str) -> bool {
    !text.is_empty() && !text.chars().all(|c| c.is_whitespace() || c == '\u{feff}')
}


pub fn index(input: &Value) -> Result<Value, String> {
    let claude_home = input["claudeHome"].as_str().ok_or("missing claudeHome")?;
    let roots = input["roots"].as_array().ok_or("missing roots")?;
    let previous = input["previous"].as_str();
    let home = Path::new(claude_home);
    let projects_root = home.join("projects");

    let mut hasher = Context::new(&SHA256);
    feed_str(&mut hasher, "v2");
    feed_str(&mut hasher, claude_home);
    feed_u64(&mut hasher, roots.len() as u64);

    let mut peers: Vec<Value> = Vec::new();
    let mut seen_peers: HashSet<String> = HashSet::new();
    let peer_root = home.join("sessions");
    let (peer_dir, peer_dir_stable) = read_dir_classified(&peer_root);
    if !peer_dir_stable {
        return Err("claude desktop sessions unavailable".to_owned());
    }
    match peer_dir {
        DirRead::Missing => feed_str(&mut hasher, "peers:missing"),
        DirRead::Error => return Err("claude desktop sessions unavailable".to_owned()),
        DirRead::Entries(entries) => {
            feed_str(&mut hasher, "peers:ok");
            let mut peer_files: Vec<(String, PathBuf)> = entries
                .into_iter()
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    is_peer_filename(&name).then(|| (name, entry.path()))
                })
                .collect();
            peer_files.sort_by(|a, b| a.0.cmp(&b.0));
            for (name, path) in peer_files {
                let m = match fs::metadata(&path) {
                    Ok(m) if m.is_file() => m,
                    Ok(_) => continue,
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    Err(_) => return Err("claude desktop session peer unavailable".to_owned()),
                };
                let key = path.to_string_lossy().into_owned();
                seen_peers.insert(key);
                feed_str(&mut hasher, "peer");
                feed_str(&mut hasher, &name);
                feed_u64(&mut hasher, m.len());
                feed_u128(&mut hasher, file_mtime_ns(&m));
                let (peer_val, peer_stable) = read_cached_peer(&path, &m);
                if !peer_stable {
                    return Err("claude desktop session peer unavailable".to_owned());
                }
                if let Some(peer) = peer_val {
                    peers.push(peer);
                }
            }
        }
    }

    let mut label_maps: Vec<HashMap<String, String>> = Vec::new();
    let mut seen_labels: HashSet<String> = HashSet::new();
    let mut seen_meta: HashSet<String> = HashSet::new();
    let mut candidates: Vec<IndexCandidate> = Vec::new();

    for root_val in roots {
        let Some(root_str) = root_val.as_str().filter(|s| !s.is_empty()) else {
            feed_str(&mut hasher, "root:empty");
            continue;
        };
        feed_str(&mut hasher, "root");
        feed_str(&mut hasher, root_str);
        let root = Path::new(root_str);
        let is_3p = root
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            == Some("Claude-3p");
        let label_idx = if is_3p {
            let (labels, lbl_stable) = desktop_model_labels_cached(root, &mut hasher, &mut seen_labels);
            if !lbl_stable {
                return Err("claude desktop model labels unavailable".to_owned());
            }
            let idx = label_maps.len();
            label_maps.push(labels);
            Some(idx)
        } else {
            None
        };

        let (accounts, acc_stable) = child_dirs_classified(root);
        if !acc_stable {
            return Err("claude desktop sessions unavailable".to_owned());
        }
        for account in accounts {
            feed_str(&mut hasher, "acc");
            feed_str(&mut hasher, &account.to_string_lossy());
            let (scopes, scope_stable) = child_dirs_classified(&account);
            if !scope_stable {
                return Err("claude desktop sessions unavailable".to_owned());
            }
            for scope in scopes {
                feed_str(&mut hasher, "scope");
                feed_str(&mut hasher, &scope.to_string_lossy());
                let (scope_dir, sd_stable) = read_dir_classified(&scope);
                if !sd_stable {
                    return Err("claude desktop session scope unavailable".to_owned());
                }
                let entries = match scope_dir {
                    DirRead::Entries(entries) => entries,
                    DirRead::Missing => continue,
                    DirRead::Error => {
                        return Err("claude desktop session scope unavailable".to_owned())
                    }
                };
                let mut meta_files: Vec<(String, PathBuf)> = entries
                    .into_iter()
                    .filter_map(|entry| {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        is_local_meta_filename(&name).then(|| (name, entry.path()))
                    })
                    .collect();
                meta_files.sort_by(|a, b| a.0.cmp(&b.0));

                for (name, meta_path) in meta_files {
                    let m = match fs::metadata(&meta_path) {
                        Ok(m) if m.is_file() => m,
                        Ok(_) => continue,
                        Err(e) if e.kind() == ErrorKind::NotFound => continue,
                        Err(_) => {
                            return Err("claude desktop session metadata unavailable".to_owned())
                        }
                    };
                    let key = meta_path.to_string_lossy().into_owned();
                    seen_meta.insert(key);
                    let meta_mtime_ns = file_mtime_ns(&m);
                    feed_str(&mut hasher, "meta");
                    feed_str(&mut hasher, &name);
                    feed_u64(&mut hasher, m.len());
                    feed_u128(&mut hasher, meta_mtime_ns);

                    let (meta_opt, meta_stable) = read_cached_meta(&meta_path, &m);
                    if !meta_stable {
                        return Err("claude desktop session metadata unavailable".to_owned());
                    }
                    let Some(meta) = meta_opt else {
                        continue;
                    };
                    if js_truthy(meta.get("isArchived")) {
                        continue;
                    }
                    let Some(session_id) = meta.get("sessionId").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(cli_session_id) = meta.get("cliSessionId").and_then(Value::as_str)
                    else {
                        continue;
                    };
                    let Some(cwd) = meta.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    if !is_hex_uuid(cli_session_id) || !is_local_session_id(session_id) {
                        continue;
                    }
                    let project = project_dir_name(cwd);
                    let jsonl_path = projects_root
                        .join(project)
                        .join(format!("{cli_session_id}.jsonl"));
                    let s = match fs::metadata(&jsonl_path) {
                        Ok(s) if s.is_file() => {
                            feed_str(&mut hasher, "j:1");
                            feed_u64(&mut hasher, s.len());
                            feed_u128(&mut hasher, file_mtime_ns(&s));
                            s
                        }
                        Ok(_) => {
                            feed_str(&mut hasher, "j:0");
                            continue;
                        }
                        Err(e) if e.kind() == ErrorKind::NotFound => {
                            feed_str(&mut hasher, "j:0");
                            continue;
                        }
                        Err(_) => {
                            return Err("claude desktop transcript unavailable".to_owned())
                        }
                    };
                    let id = format!("claude-desktop-{}", &session_id[6..]);
                    let session_id_owned = session_id.to_owned();
                    let cli_session_id_owned = cli_session_id.to_owned();
                    candidates.push(IndexCandidate {
                        id,
                        session_id: session_id_owned,
                        cli_session_id: cli_session_id_owned,
                        jsonl_path,
                        meta_mtime_ms: file_mtime_ms(&m),
                        meta_birthtime_ms: file_birthtime_ms(&m),
                        jsonl_mtime_ms: file_mtime_ms(&s),
                        jsonl_size: s.len(),
                        meta,
                        label_idx,
                    });
                }
            }
        }
    }

    META_CACHE.with(|cache| cache.borrow_mut().retain(|k, _| seen_meta.contains(k)));
    PEER_CACHE.with(|cache| cache.borrow_mut().retain(|k, _| seen_peers.contains(k)));
    LABELS_CACHE.with(|cache| cache.borrow_mut().retain(|k, _| seen_labels.contains(k)));

    let stamp = hex_digest(hasher.finish().as_ref());
    if previous == Some(stamp.as_str()) {
        return Ok(json!({ "unchanged": true }));
    }

    let mut by_id: HashMap<String, (f64, Value)> = HashMap::new();
    for item in candidates {
        let last_activity = item
            .meta
            .get("lastActivityAt")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .unwrap_or(0.0);
        let created_raw = item
            .meta
            .get("createdAt")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .unwrap_or(0.0);
        let updated_ms = last_activity.max(item.jsonl_mtime_ms).max(created_raw);
        let created_ms = if created_raw > 0.0 {
            created_raw
        } else {
            item.meta_birthtime_ms
        };
        let title = item
            .meta
            .get("title")
            .and_then(Value::as_str)
            .filter(|t| js_nonblank(t))
            .unwrap_or("Claude 会话");
        let model = item.meta.get("model").and_then(Value::as_str);
        let model_label = model
            .and_then(|m| item.label_idx.and_then(|idx| label_maps[idx].get(m)))
            .map(String::as_str);
        let cwd = item
            .meta
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("");
        let record = json!({
            "id": item.id,
            "sessionId": item.session_id,
            "cliSessionId": item.cli_session_id,
            "file": item.jsonl_path.to_string_lossy(),
            "metaMtimeMs": item.meta_mtime_ms,
            "jsonlMtimeMs": item.jsonl_mtime_ms,
            "jsonlSize": item.jsonl_size,
            "createdMs": created_ms,
            "updatedMs": updated_ms,
            "title": title,
            "cwd": cwd,
            "model": model,
            "modelLabel": model_label,
            "effort": item.meta.get("effort").cloned().unwrap_or(Value::Null),
        });
        match by_id.get(&item.id) {
            Some((old_updated, _)) if *old_updated >= updated_ms => {}
            _ => {
                by_id.insert(item.id, (updated_ms, record));
            }
        }
    }

    let rows: Vec<Value> = by_id.into_values().map(|(_, v)| v).collect();
    Ok(json!({ "peers": peers, "rows": rows, "stamp": stamp }))
}

fn load_events_entry(input: &Value) -> Result<(CachedEvents, bool), String> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let thread_id = input["threadId"].as_str().ok_or("missing threadId")?;
    let max_bytes = input["maxBytes"]
        .as_u64()
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_MAX_BYTES);
    let cache_key = format!("{thread_id}\0{file}\0{max_bytes}");

    let mut handle = File::open(file).map_err(|e| e.to_string())?;
    let meta = handle.metadata().map_err(|e| e.to_string())?;
    let size = meta.len();
    let mtime_ns = file_mtime_ns(&meta);

    let cached_state = EVENTS_CACHE.with(|cache| {
        let mut list = cache.borrow_mut();
        let pos = list.iter().position(|entry| entry.key == cache_key)?;
        let entry = list.remove(pos);
        if entry.size == size && entry.mtime_ns == mtime_ns {
            return Some((true, entry, 0u64));
        }
        // Only resume incrementally when the previous snapshot ended at a
        // complete line boundary inside the full read window.
        if size > entry.size && entry.appendable && size <= max_bytes {
            let prev_size = entry.size;
            return Some((false, entry, prev_size));
        }
        None
    });

    if let Some((true, entry, _)) = cached_state {
        return Ok((entry, true));
    }

    let (base_full, mut turn_id, mut last_stop, mut result_events, read_from) = match cached_state
    {
        Some((false, entry, prev_size)) => {
            (true, entry.turn_id, entry.last_stop, entry.events, prev_size)
        }
        _ => (
            size <= max_bytes,
            String::new(),
            String::new(),
            Vec::new(),
            size.saturating_sub(max_bytes),
        ),
    };

    let remaining = size.saturating_sub(read_from);
    handle
        .seek(SeekFrom::Start(read_from))
        .map_err(|e| e.to_string())?;
    let mut reader = BufReader::with_capacity(STREAM_BUF_CAPACITY, handle.take(remaining));
    let mut line = Vec::with_capacity(4096);
    let mut total_read: u64 = 0;
    let mut skip_done = !(read_from > 0 && !base_full);
    let mut last_ended_with_newline = true;

    if !skip_done {
        // Guard against partial lines/UTF-8 sequences when starting mid-file.
        let n = reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
        total_read += n as u64;
        if n > 0 && line.ends_with(b"\n") {
            skip_done = true;
        }
        last_ended_with_newline = n > 0 && line.ends_with(b"\n");
    }

    if skip_done {
        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total_read += n as u64;
            last_ended_with_newline = line.ends_with(b"\n");
            parse_jsonl_line(&line, thread_id, &mut turn_id, &mut last_stop, &mut result_events);
        }
    }

    let new_end = read_from + total_read;
    let cacheable = total_read == remaining;
    let appendable = cacheable && base_full && last_ended_with_newline && new_end <= max_bytes;

    Ok((
        CachedEvents {
            key: cache_key,
            size: new_end,
            mtime_ns,
            appendable,
            turn_id,
            last_stop,
            events: result_events,
        },
        cacheable,
    ))
}

pub fn events(input: &Value) -> Result<Value, String> {
    let projection = parse_projection(input)?;
    if projection
        .event_ids
        .as_ref()
        .is_some_and(|ids| ids.is_empty())
    {
        return Ok(json!([]));
    }
    let (entry, cacheable) = load_events_entry(input)?;
    let selected: Vec<Value> = if let Some(target) = projection.output_source.as_deref() {
        output_source_event(&entry.events, target)
            .into_iter()
            .collect()
    } else if projection.is_empty() {
        entry.events.clone()
    } else {
        select_events(&entry.events, &projection)
            .into_iter()
            .cloned()
            .collect()
    };
    if cacheable {
        let out = check_ipc_budget(&selected).map(|()| Value::Array(selected));
        store_events_cache(entry);
        out
    } else {
        check_ipc_budget(&selected)?;
        Ok(Value::Array(selected))
    }
}

pub fn events_stream(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let projection = parse_projection(input)?;
    if projection
        .event_ids
        .as_ref()
        .is_some_and(|ids| ids.is_empty())
    {
        return Ok(json!([]));
    }
    let (entry, cacheable) = load_events_entry(input)?;
    // Emit one event at a time so large transcripts never duplicate the whole
    // array in memory or hit the 16MB single-reply IPC limit. Projected reads
    // only clone the selected events across the pipe.
    if let Some(target) = projection.output_source.as_deref() {
        if let Some(ev) = output_source_event(&entry.events, target) {
            emit(ev)?;
        }
    } else if projection.is_empty() {
        for ev in &entry.events {
            emit(ev.clone())?;
        }
    } else {
        let selected = select_events(&entry.events, &projection);
        for ev in selected {
            emit(ev.clone())?;
        }
    }
    if cacheable {
        store_events_cache(entry);
    }
    Ok(json!([]))
}
