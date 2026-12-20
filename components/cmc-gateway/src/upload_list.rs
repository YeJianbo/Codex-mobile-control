use super::upload_files::{self as files, Item};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::Path,
    time::Duration,
};

fn scan(root: &Path) -> io::Result<Vec<Item>> {
    if files::root_metadata(root)?.is_none() {
        return Ok(Vec::new());
    }
    // Windows directory entries already carry size, attributes and dates.
    // Index companions in the same pass, including images with no JSON file.
    let mut images = Vec::new();
    let mut companions = HashMap::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let image = name.strip_suffix(".json");
        if !files::valid_image_id(image.unwrap_or(&name)) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() || files::is_link_or_reparse(&metadata) {
            continue;
        }
        if let Some(id) = image {
            companions.insert(id.to_owned(), metadata);
        } else {
            images.push((name, metadata));
        }
    }
    let mut rows = Vec::with_capacity(images.len());
    for (id, metadata) in images {
        if let Some(item) = files::image(root, &id, metadata, companions.remove(&id)) {
            rows.push(item);
        }
    }
    let folder = root.join("files");
    if files::plain_metadata(&folder).is_some_and(|v| v.is_dir()) {
        for entry in fs::read_dir(folder)? {
            let Ok(id) = entry?.file_name().into_string() else {
                continue;
            };
            if let Some(item) = files::inspect(root, "file", &id)? {
                rows.push(item);
            }
        }
    }
    rows.sort_by_key(|row| std::cmp::Reverse(row.created_ms));
    Ok(rows)
}

// Old image uploads predate their JSON companion; their first displayed name
// survives only in the replay ring's recent user.message events. Match the
// historical JS semantics within that bounded recent window: scan ascending
// sequence order and keep the first entry even when its name is empty.
fn legacy_image_names(
    db: &Connection,
    window: i64,
    wanted: &HashSet<String>,
) -> rusqlite::Result<HashMap<String, Option<String>>> {
    let mut names = HashMap::new();
    if window <= 0 || wanted.is_empty() {
        return Ok(names);
    }
    let has_events: i64 = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='events')",
        [],
        |row| row.get(0),
    )?;
    if has_events == 0 {
        return Ok(names);
    }
    // The JS caller reads the recent in-memory ring, not all archived history.
    let mut statement = db.prepare(
        "SELECT payload -> '$.images'
         FROM (
             SELECT seq, type, payload FROM events ORDER BY seq DESC LIMIT ?1
         )
         WHERE type = 'user.message'
           AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.images') END = 'array'
         ORDER BY seq",
    )?;
    let mut rows = statement.query(params![window])?;
    let mut seen = HashSet::new();
    while let Some(row) = rows.next()? {
        let Some(raw) = row.get::<_, Option<String>>(0)? else {
            continue;
        };
        let Ok(Value::Array(images)) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        for image in images {
            let Some(id) = image.get("id").and_then(Value::as_str) else {
                continue;
            };
            if !wanted.contains(id) || !seen.insert(id.to_owned()) {
                continue;
            }
            let name = image
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(str::to_owned);
            names.insert(id.to_owned(), name);
        }
    }
    Ok(names)
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + (if mp < 10 { 3 } else { -9 });
    (
        if month <= 2 { year + 1 } else { year },
        month as u32,
        day as u32,
    )
}

// Node formats createdAt via Date#toISOString() on the millisecond value.
fn iso_time(ms: u64) -> String {
    const DAY: u64 = 86_400_000;
    let days = (ms / DAY) as i64;
    let rem = ms % DAY;
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1_000;
    let millis = rem % 1_000;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    )
}

pub fn run(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let file = Path::new(input["file"].as_str().ok_or("missing state database")?);
    let root = file
        .parent()
        .ok_or("missing state directory")?
        .join("uploads");
    let mut rows = scan(&root).map_err(|e| e.to_string())?;
    // Scan the filesystem before opening a snapshot, so an expensive listing
    // never pins the WAL or delays an upload's draft write.
    let rich = input["format"].as_u64() == Some(2);
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(1500))
        .map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let protected =
        super::upload_refs::protections(&tx).map_err(|e| e.to_string())?;
    let mut legacy: HashMap<String, Option<String>> = HashMap::new();
    if rich {
        let mut wanted = HashSet::new();
        for row in &rows {
            if row.kind == "image" && row.name == row.id {
                wanted.insert(row.id.clone());
            }
        }
        let window = match input["eventWindow"].as_u64() {
            Some(value) => i64::try_from(value).unwrap_or(i64::MAX),
            None => 1000,
        };
        if !wanted.is_empty() && window > 0 {
            legacy = legacy_image_names(&tx, window, &wanted).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    if rich {
        for row in &mut rows {
            if row.kind == "image" && row.name == row.id {
                if let Some(name) = legacy.get(&row.id).and_then(|name| name.as_deref()) {
                    row.name = name.to_owned();
                }
            }
        }
        let mut total_bytes = 0u64;
        for row in &rows {
            total_bytes = total_bytes.saturating_add(row.size);
            let reason = protected
                .get(&format!("{}:{}", row.kind, row.id))
                .map(String::as_str)
                .unwrap_or_default();
            emit(json!({
                "kind":row.kind,
                "id":row.id,
                "name":row.name,
                "size":row.size,
                "protectedReason":reason,
                "createdAt":iso_time(row.created_ms)
            }))?;
        }
        emit(json!({"summary":true,"totalBytes":total_bytes}))?;
        return Ok(json!([]));
    }
    for row in rows {
        let reason = protected
            .get(&format!("{}:{}", row.kind, row.id))
            .map(String::as_str)
            .unwrap_or_default();
        emit(
            json!({"kind":row.kind,"id":row.id,"name":row.name,"size":row.size,"createdMs":row.created_ms,"protectedReason":reason}),
        )?;
    }
    Ok(json!([]))
}
