//! Read the two model strings without materializing the conversation carried
//! inside the same generation blob. SQLite stays in one read snapshot.
use rusqlite::{blob::Blob, Connection, OpenFlags};
use serde_json::{json, Value};
use std::{ops::Range, time::Duration};

fn varint(bytes: &mut &[u8]) -> Option<usize> {
    let mut n = 0u64;
    for shift in (0..=63).step_by(7) {
        let (&b, rest) = bytes.split_first()?;
        *bytes = rest;
        if shift == 63 && b > 1 {
            return None;
        }
        n |= u64::from(b & 127) << shift;
        if b < 128 {
            return usize::try_from(n).ok();
        }
    }
    None
}

// A key and its length take at most two ten-byte varints. Advance by the
// encoded length, fetching payload bytes only for selected string fields.
fn fields<const N: usize>(
    blob: &Blob<'_>,
    range: Range<usize>,
    ids: [usize; N],
) -> Option<[Option<Range<usize>>; N]> {
    let mut result = std::array::from_fn(|_| None);
    let mut pos = range.start;
    while pos < range.end {
        let mut header = [0; 20];
        let size = header.len().min(range.end - pos);
        blob.read_at_exact(&mut header[..size], pos).ok()?;
        let mut bytes = &header[..size];
        let tag = varint(&mut bytes)?;
        let field = tag >> 3;
        if field == 0 {
            return None;
        }
        let len = match tag & 7 {
            0 => {
                varint(&mut bytes)?;
                0
            }
            1 => 8,
            2 => varint(&mut bytes)?,
            5 => 4,
            _ => return None,
        };
        let start = pos + size - bytes.len();
        pos = start.checked_add(len)?;
        if pos > range.end {
            return None;
        }
        if tag & 7 == 2 {
            if let Some(slot) = ids.iter().position(|&id| id == field) {
                result[slot].get_or_insert(start..pos);
            }
        }
    }
    Some(result)
}

pub(super) fn read(file: &str) -> Option<Value> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(Duration::from_millis(100)).ok()?;
    // The model id follows the message list. SQLite must walk the overflow
    // pages even for a tiny positional blob read near the end of a long chat.
    db.execute_batch("PRAGMA mmap_size=268435456; BEGIN").ok()?;
    let mut statement = db.prepare("SELECT rowid FROM gen_metadata ORDER BY idx DESC").ok()?;
    let mut rows = statement.query([]).ok()?;
    while let Some(row) = rows.next().ok()? {
        let blob = db.blob_open("main", "gen_metadata", "data", row.get(0).ok()?, true).ok()?;
        let [chat, error] = fields(&blob, 0..blob.len(), [1, 5])?;
        // A canceled generation can carry a requested label without ever
        // running that model. Use the last generation with model metadata.
        if error.is_some_and(|span| !span.is_empty()) {
            continue;
        }
        let Some(chat) = chat else { continue };
        let [id, alt, label] = fields(&blob, chat, [19, 22, 21])?;
        let string = |span: Option<Range<usize>>| -> Option<String> {
            let Some(span) = span else {
                return Some(String::new());
            };
            if span.len() > 4096 {
                return None;
            }
            let mut bytes = vec![0; span.len()];
            blob.read_at_exact(&mut bytes, span.start).ok()?;
            Some(String::from_utf8_lossy(&bytes).trim().to_owned())
        };
        let label = string(label)?;
        let model = [string(id)?, string(alt)?]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or_else(|| label.clone());
        if !model.is_empty() {
            return Some(json!({"model":model,"label":label}));
        }
    }
    Some(json!({}))
}

// Only reuse a main-file snapshot when no journal can supersede it.
// The header includes SQLite's change counter even when Windows has not
// published a fresh modification time for an open file.
pub(super) fn summary_stamp(path: &str, hash: &mut ring::digest::Context) -> Option<()> {
    use std::{fs, io::{ErrorKind, Read}, time::UNIX_EPOCH};

    let mut file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let mut header = [0; 100];
    file.read_exact(&mut header).ok()?;
    if !header.starts_with(b"SQLite format 3\0") {
        return None;
    }
    for suffix in ["-wal", "-journal"] {
        match fs::metadata(format!("{path}{suffix}")) {
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Ok(m) if suffix == "-wal" && m.len() == 0 => {}
            _ => return None,
        }
    }
    hash.update(path.as_bytes());
    hash.update(&header);
    hash.update(&meta.len().to_le_bytes());
    for time in [meta.created().ok()?, meta.modified().ok()?] {
        hash.update(&time.duration_since(UNIX_EPOCH).ok()?.as_nanos().to_le_bytes());
    }
    Some(())
}

// A native child's status lives in the shared summary, not the parent's
// trajectory. Reuse a page only when both files are stable and desktop-owned.
pub fn page_stamp(input: &Value) -> Result<Value, String> {
    let cli = input["cli"].as_str().ok_or("missing cli")?;
    if std::path::Path::new(cli).try_exists().map_err(|_| "cli unavailable")? {
        return Ok(Value::Null);
    }
    // The first component is shared across pages. The worker may reuse
    // summary rows without treating two trajectories as the same page.
    let mut revisions = Vec::with_capacity(2);
    for key in ["summaries", "trajectory"] {
        let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
        let file = input[key].as_str().ok_or("missing file")?;
        if summary_stamp(file, &mut hash).is_none() {
            return Ok(Value::Null);
        }
        revisions.push(hash.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>());
    }
    Ok(Value::String(revisions.join(":")))
}

// On Windows DirEntry already carries size and modification time from
// FindNextFile. Avoid reopening every trajectory on each watcher tick.
pub fn inventory(input: &Value) -> Result<Value, String> {
    use std::{fs, io::ErrorKind, time::UNIX_EPOCH};

    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut scan = |key: &str, revisions: bool| -> Result<Vec<Value>, String> {
        let dir = input[key].as_str().ok_or("missing directory")?;
        hash.update(dir.as_bytes());
        hash.update(&[0]);
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(_) => return Err("directory unavailable".into()),
        };
        let mut files = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|_| "incomplete listing")?;
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.ends_with(".db") {
                continue;
            }
            hash.update(name.as_bytes());
            hash.update(&[0]);
            if !revisions {
                files.push(Value::String(name));
                continue;
            }
            let meta = entry.metadata().map_err(|_| "trajectory unavailable")?;
            if !meta.is_file() {
                return Err("non-regular trajectory".into());
            }
            let modified = meta.modified().map_err(|_| "missing timestamp")?
                .duration_since(UNIX_EPOCH).map_err(|_| "invalid timestamp")?;
            hash.update(&meta.len().to_le_bytes());
            hash.update(&modified.as_nanos().to_le_bytes());
            let ms = modified.as_secs() as f64 * 1000.0 + modified.subsec_nanos() as f64 / 1e6;
            files.push(json!([name, meta.len(), ms]));
        }
        Ok(files)
    };
    let cli = scan("cli", false)?;
    let desktop = scan("desktop", true)?;
    let stamp = input["summaries"].as_str()
        .and_then(|path| summary_stamp(path, &mut hash))
        .map(|_| hash.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>());
    if stamp.is_some() && stamp.as_deref() == input["previous"].as_str() {
        return Ok(json!({"unchanged":true}));
    }
    Ok(json!({"cli":cli, "desktop":desktop, "stamp":stamp}))
}

fn file_part_revision(path: &str) -> std::io::Result<String> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(err) => return Err(err),
    };
    let nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(format!("{}:{nanos}", meta.len()))
}

pub(super) fn model_file_revision(file: &str) -> std::io::Result<String> {
    Ok(format!(
        "{}|{}",
        file_part_revision(file)?,
        file_part_revision(&format!("{file}-wal"))?
    ))
}

fn read_with_revision(file: &str, expected: Option<&str>) -> Value {
    let Ok(before) = model_file_revision(file) else {
        return json!({"error":true});
    };
    if before.starts_with('|') {
        return json!({"missing": true});
    }
    if expected.is_some_and(|rev| !rev.is_empty() && rev == before) {
        return json!({"unchanged": true, "revision": before});
    }
    // A failed read is neither missing nor legitimately empty: report it
    // distinctly so the caller can keep its cached snapshot.
    let mut metadata = match read(file) {
        Some(metadata) => metadata,
        None => return json!({"error": true}),
    };
    let after = model_file_revision(file);
    if let Some(obj) = metadata.as_object_mut() {
        obj.insert(
            "revision".to_owned(),
            if after.ok().as_ref() == Some(&before) {
                Value::String(before)
            } else {
                Value::Null
            },
        );
    }
    metadata
}

pub fn run(input: &Value) -> Result<Value, String> {
    let files = input["files"].as_array().ok_or("missing files")?;
    let revisions = input["revisions"].as_array();
    let one = |index: usize| {
        let Some(file) = files[index].as_str() else {
            return Value::Null;
        };
        let Some(revs) = revisions else {
            return read(file).unwrap_or(Value::Null);
        };
        let expected = revs.get(index).and_then(Value::as_str);
        read_with_revision(file, expected)
    };
    if files.len() < 4 {
        return Ok(Value::Array((0..files.len()).map(one).collect()));
    }
    // Each trajectory is an independent SQLite database. Interleave the
    // newest (often largest) conversations without spawning one thread each.
    let mut output = vec![Value::Null; files.len()];
    std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..4)
            .map(|lane| {
                scope.spawn(move || {
                    (lane..files.len())
                        .step_by(4)
                        .map(one)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for (lane, job) in jobs.into_iter().enumerate() {
            for (slot, value) in output
                .iter_mut()
                .skip(lane)
                .step_by(4)
                .zip(job.join().unwrap())
            {
                *slot = value;
            }
        }
    });
    Ok(Value::Array(output))
}
