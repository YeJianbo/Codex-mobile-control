use super::*;

pub(super) struct CachedMeta {
    stamp: (u64, u128),
    value: Option<Value>,
}

pub(super) struct CachedPeer {
    stamp: (u64, u128),
    value: Option<Value>,
}

pub(super) struct CachedLabels {
    meta_stamp: (u64, u128),
    applied_id: Option<String>,
    profile_stamp: Option<(u64, u128)>,
    labels: HashMap<String, String>,
}

pub(super) struct CachedEvents {
    pub(super) key: String,
    pub(super) size: u64,
    pub(super) mtime_ns: u128,
    pub(super) appendable: bool,
    pub(super) turn_id: String,
    pub(super) last_stop: String,
    pub(super) events: Vec<Value>,
}


pub(super) enum DirRead {
    Entries(Vec<fs::DirEntry>),
    Missing,
    Error,
}

thread_local! {
    pub(super) static META_CACHE: RefCell<HashMap<String, CachedMeta>> = RefCell::new(HashMap::new());
    pub(super) static PEER_CACHE: RefCell<HashMap<String, CachedPeer>> = RefCell::new(HashMap::new());
    pub(super) static LABELS_CACHE: RefCell<HashMap<String, CachedLabels>> = RefCell::new(HashMap::new());
    pub(super) static EVENTS_CACHE: RefCell<Vec<CachedEvents>> = const { RefCell::new(Vec::new()) };
}

pub(super) fn file_mtime_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub(super) fn file_mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
        .unwrap_or(0.0)
}

pub(super) fn file_birthtime_ms(meta: &fs::Metadata) -> f64 {
    meta.created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
        .unwrap_or(0.0)
}

pub(super) fn feed_str(ctx: &mut Context, value: &str) {
    ctx.update(&(value.len() as u64).to_le_bytes());
    ctx.update(value.as_bytes());
}

pub(super) fn feed_u64(ctx: &mut Context, value: u64) {
    ctx.update(&value.to_le_bytes());
}

pub(super) fn feed_u128(ctx: &mut Context, value: u128) {
    ctx.update(&value.to_le_bytes());
}

pub(super) fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(super) fn is_hex_uuid(value: &str) -> bool {
    value.len() == 36
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
}

pub(super) fn is_local_session_id(value: &str) -> bool {
    value
        .strip_prefix("local_")
        .is_some_and(is_hex_uuid)
}

pub(super) fn is_local_meta_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.len() > "local_.json".len()
        && lower.starts_with("local_")
        && lower.ends_with(".json")
        && lower["local_".len()..lower.len() - ".json".len()]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
}

pub(super) fn is_peer_filename(name: &str) -> bool {
    name.len() > ".json".len()
        && name.ends_with(".json")
        && name[..name.len() - ".json".len()]
            .bytes()
            .all(|b| b.is_ascii_digit())
}

pub(super) fn read_json_classified(path: &Path) -> (Option<Value>, bool, bool) {
    // Returns (parsed_value, not_found, io_stable)
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return (None, true, true),
        Err(_) => return (None, false, false),
    };
    (serde_json::from_str(&text).ok(), false, true)
}

pub(super) fn read_dir_classified(path: &Path) -> (DirRead, bool) {
    let iter = match fs::read_dir(path) {
        Ok(iter) => iter,
        Err(e) if e.kind() == ErrorKind::NotFound => return (DirRead::Missing, true),
        Err(_) => return (DirRead::Error, false),
    };
    let mut entries = Vec::new();
    let mut stable = true;
    for item in iter {
        match item {
            Ok(entry) => entries.push(entry),
            Err(_) => stable = false,
        }
    }
    (DirRead::Entries(entries), stable)
}

pub(super) fn child_dirs_classified(root: &Path) -> (Vec<PathBuf>, bool) {
    let (dir_read, mut stable) = read_dir_classified(root);
    let DirRead::Entries(entries) = dir_read else {
        return (Vec::new(), stable);
    };
    let mut dirs = Vec::new();
    for entry in entries {
        match entry.file_type() {
            Ok(ft) if ft.is_dir() => dirs.push(entry.path()),
            Ok(_) => {}
            Err(_) => stable = false,
        }
    }
    dirs.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));
    (dirs, stable)
}

pub(super) fn project_dir_name(cwd: &str) -> String {
    cwd.chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect()
}

fn parse_labels_from_profile(profile: &Value) -> HashMap<String, String> {
    let mut labels = HashMap::new();
    let Some(models) = profile.get("inferenceModels").and_then(Value::as_array) else {
        return labels;
    };
    for model in models {
        let Some(name) = model.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(label) = model.get("labelOverride").and_then(Value::as_str) else {
            continue;
        };
        let trimmed = label.trim();
        if !trimmed.is_empty() {
            labels.insert(name.to_owned(), trimmed.to_owned());
        }
    }
    labels
}

pub(super) fn desktop_model_labels_cached(
    root: &Path,
    hasher: &mut Context,
    seen_labels: &mut HashSet<String>,
) -> (HashMap<String, String>, bool) {
    let Some(parent) = root.parent() else {
        feed_str(hasher, "lbl:noparent");
        return (HashMap::new(), true);
    };
    let library = parent.join("configLibrary");
    let lib_key = library.to_string_lossy().into_owned();
    let meta_path = library.join("_meta.json");
    let meta_stat = match fs::metadata(&meta_path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => {
            feed_str(hasher, "lbl:meta:nonfile");
            LABELS_CACHE.with(|c| c.borrow_mut().remove(&lib_key));
            return (HashMap::new(), true);
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            feed_str(hasher, "lbl:meta:0");
            LABELS_CACHE.with(|c| c.borrow_mut().remove(&lib_key));
            return (HashMap::new(), true);
        }
        Err(_) => {
            feed_str(hasher, "lbl:meta:err");
            return (HashMap::new(), false);
        }
    };
    let meta_stamp = (meta_stat.len(), file_mtime_ns(&meta_stat));
    feed_str(hasher, "lbl:meta:1");
    feed_u64(hasher, meta_stamp.0);
    feed_u128(hasher, meta_stamp.1);
    seen_labels.insert(lib_key.clone());

    let cached_meta = LABELS_CACHE.with(|c| {
        c.borrow()
            .get(&lib_key)
            .filter(|entry| entry.meta_stamp == meta_stamp)
            .map(|entry| (entry.applied_id.clone(), entry.profile_stamp, entry.labels.clone()))
    });

    let (applied_id, cached_profile_stamp, cached_labels) = match cached_meta {
        Some((id, p_stamp, labels)) => (id, Some(p_stamp), Some(labels)),
        None => {
            let (meta_val, not_found, stable) = read_json_classified(&meta_path);
            if not_found {
                feed_str(hasher, "lbl:meta:gone");
                LABELS_CACHE.with(|c| c.borrow_mut().remove(&lib_key));
                return (HashMap::new(), true);
            }
            if !stable {
                feed_str(hasher, "lbl:meta:readerr");
                return (HashMap::new(), false);
            }
            let id = meta_val
                .as_ref()
                .and_then(|v| v.get("appliedId"))
                .and_then(Value::as_str)
                .filter(|s| is_hex_uuid(s))
                .map(str::to_owned);
            (id, None, None)
        }
    };

    let Some(applied_id_str) = applied_id else {
        feed_str(hasher, "lbl:prof:none");
        LABELS_CACHE.with(|c| {
            c.borrow_mut().insert(
                lib_key,
                CachedLabels {
                    meta_stamp,
                    applied_id: None,
                    profile_stamp: None,
                    labels: HashMap::new(),
                },
            );
        });
        return (HashMap::new(), true);
    };

    let profile_path = library.join(format!("{applied_id_str}.json"));
    let profile_stat = match fs::metadata(&profile_path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => {
            feed_str(hasher, "lbl:prof:nonfile");
            feed_str(hasher, &applied_id_str);
            LABELS_CACHE.with(|c| {
                c.borrow_mut().insert(
                    lib_key,
                    CachedLabels {
                        meta_stamp,
                        applied_id: Some(applied_id_str),
                        profile_stamp: None,
                        labels: HashMap::new(),
                    },
                );
            });
            return (HashMap::new(), true);
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            feed_str(hasher, "lbl:prof:0");
            feed_str(hasher, &applied_id_str);
            LABELS_CACHE.with(|c| {
                c.borrow_mut().insert(
                    lib_key,
                    CachedLabels {
                        meta_stamp,
                        applied_id: Some(applied_id_str),
                        profile_stamp: None,
                        labels: HashMap::new(),
                    },
                );
            });
            return (HashMap::new(), true);
        }
        Err(_) => {
            feed_str(hasher, "lbl:prof:err");
            feed_str(hasher, &applied_id_str);
            return (HashMap::new(), false);
        }
    };

    let profile_stamp = (profile_stat.len(), file_mtime_ns(&profile_stat));
    feed_str(hasher, "lbl:prof:1");
    feed_str(hasher, &applied_id_str);
    feed_u64(hasher, profile_stamp.0);
    feed_u128(hasher, profile_stamp.1);

    if let (Some(Some(old_p_stamp)), Some(labels)) = (cached_profile_stamp, cached_labels) {
        if old_p_stamp == profile_stamp {
            return (labels, true);
        }
    }

    let (profile_val, not_found, stable) = read_json_classified(&profile_path);
    if not_found {
        feed_str(hasher, "lbl:prof:gone");
        LABELS_CACHE.with(|c| {
            c.borrow_mut().insert(
                lib_key,
                CachedLabels {
                    meta_stamp,
                    applied_id: Some(applied_id_str),
                    profile_stamp: None,
                    labels: HashMap::new(),
                },
            );
        });
        return (HashMap::new(), true);
    }
    if !stable {
        feed_str(hasher, "lbl:prof:readerr");
        return (HashMap::new(), false);
    }

    let labels = profile_val
        .as_ref()
        .map(parse_labels_from_profile)
        .unwrap_or_default();
    LABELS_CACHE.with(|c| {
        c.borrow_mut().insert(
            lib_key,
            CachedLabels {
                meta_stamp,
                applied_id: Some(applied_id_str),
                profile_stamp: Some(profile_stamp),
                labels: labels.clone(),
            },
        );
    });
    (labels, true)
}

pub(super) fn read_cached_peer(path: &Path, meta: &fs::Metadata) -> (Option<Value>, bool) {
    let key = path.to_string_lossy().into_owned();
    let stamp = (meta.len(), file_mtime_ns(meta));
    let hit = PEER_CACHE.with(|cache| {
        cache
            .borrow()
            .get(&key)
            .filter(|entry| entry.stamp == stamp)
            .map(|entry| entry.value.clone())
    });
    if let Some(value) = hit {
        return (value, true);
    }
    let (raw, not_found, stable) = read_json_classified(path);
    if not_found {
        PEER_CACHE.with(|cache| cache.borrow_mut().remove(&key));
        return (None, true);
    }
    if !stable {
        return (None, false);
    }
    let value = raw.and_then(|peer| {
        let session_id = peer.get("sessionId").and_then(Value::as_str)?;
        let pid = peer.get("pid").and_then(Value::as_i64)?;
        Some(json!({
            "sessionId": session_id,
            "pid": pid,
            "procStart": peer.get("procStart").cloned().unwrap_or(Value::Null),
            "status": peer.get("status").cloned().unwrap_or(Value::Null),
            "entrypoint": peer.get("entrypoint").cloned().unwrap_or(Value::Null),
        }))
    });
    PEER_CACHE.with(|cache| {
        cache.borrow_mut().insert(
            key,
            CachedPeer {
                stamp,
                value: value.clone(),
            },
        );
    });
    (value, true)
}

pub(super) fn read_cached_meta(path: &Path, meta: &fs::Metadata) -> (Option<Value>, bool) {
    let key = path.to_string_lossy().into_owned();
    let stamp = (meta.len(), file_mtime_ns(meta));
    let hit = META_CACHE.with(|cache| {
        cache
            .borrow()
            .get(&key)
            .filter(|entry| entry.stamp == stamp)
            .map(|entry| entry.value.clone())
    });
    if let Some(value) = hit {
        return (value, true);
    }
    let (value, not_found, stable) = read_json_classified(path);
    if not_found {
        META_CACHE.with(|cache| cache.borrow_mut().remove(&key));
        return (None, true);
    }
    if !stable {
        return (None, false);
    }
    META_CACHE.with(|cache| {
        cache.borrow_mut().insert(
            key,
            CachedMeta {
                stamp,
                value: value.clone(),
            },
        );
    });
    (value, true)
}
