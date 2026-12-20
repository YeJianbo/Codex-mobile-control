use rusqlite::{Connection, OpenFlags, Row};
use serde_json::{json, Value};

use super::agy_desktop_index::{effective_statuses, is_orphan_fragment, StatusEntry};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

// AGY indexes conversation_id but not parent_conversation_id. Keep the
// parent graph and recently queried status rows, never an open DB handle.
type Children = HashMap<String, Vec<Value>>;
struct Snapshot {
    version: Vec<u8>,
    children: Children,
    known: HashMap<String, Value>,
}
thread_local! {
    static CACHE: RefCell<Option<Snapshot>> = const { RefCell::new(None) };
}

fn stamp(path: &str) -> Option<Vec<u8>> {
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    super::agy_models::summary_stamp(path, &mut hash)?;
    Some(hash.finish().as_ref().to_vec())
}

fn status(row: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "conversation_id":row.get::<_,String>(0)?,
        "status":row.get::<_,Option<String>>(1)?,
        "killed":row.get::<_,Option<i64>>(2)?,
        "not_fully_idle":row.get::<_,Option<i64>>(3)?,
        "nesting_depth":row.get::<_,Option<i64>>(4)?,
        "parent_conversation_id":row.get::<_,Option<String>>(5)?,
        "visible":row.get::<_,Option<i64>>(6)?,
    }))
}

fn descendants(db: &Connection) -> rusqlite::Result<Children> {
    let mut stmt = db.prepare(
        "SELECT conversation_id,status,killed,not_fully_idle,nesting_depth,
        parent_conversation_id,0 FROM conversation_summaries WHERE nesting_depth>0",
    )?;
    let mut children = Children::new();
    for row in stmt.query_map([], status)? {
        let row = row?;
        if let Some(parent) = row["parent_conversation_id"].as_str() {
            children
                .entry(parent.trim().to_owned())
                .or_default()
                .push(row);
        }
    }
    Ok(children)
}

fn read(file: &str, ids: &[&str]) -> rusqlite::Result<Value> {
    let before = stamp(file);
    // CLI ownership was checked for this request. A non-empty WAL, active
    // journal or file replacement rules out reuse even within the same turn.
    if let Some(hit) = CACHE.with(|cache| {
        let cached = cache.borrow();
        let snapshot = cached
            .as_ref()
            .filter(|s| Some(&s.version) == before.as_ref())?;
        let rows = ids
            .iter()
            .map(|id| snapshot.known.get(*id).cloned())
            .collect::<Option<Vec<_>>>()?;
        Some(with_descendants(rows, &snapshot.children))
    }) {
        return Ok(hit);
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_millis(40))?;
    let tx = db.unchecked_transaction()?;
    let mut stmt = tx.prepare("SELECT conversation_id,status,killed,not_fully_idle,nesting_depth,
        parent_conversation_id,source<>'CORTEX_TRAJECTORY_SOURCE_CLI'
        AND (winning_conversation_id IS NULL OR winning_conversation_id='' OR winning_conversation_id=conversation_id)
        FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?1))")?;
    let rows = stmt
        .query_map([json!(ids).to_string()], status)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.is_empty() {
        return Ok(Value::Array(rows));
    }
    // The initial stamp may predate a commit that became visible to this
    // transaction. Check it again after SQLite acquired the read snapshot.
    let stable = before.filter(|v| stamp(file).as_ref() == Some(v));
    CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        let Some(version) = stable else {
            *cache = None;
            return Ok(with_descendants(rows, &descendants(&tx)?));
        };
        let snapshot = match cache.as_mut() {
            Some(s) if s.version == version => s,
            _ => cache.insert(Snapshot {
                version,
                children: descendants(&tx)?,
                known: HashMap::new(),
            }),
        };
        if rows.len() <= 512 {
            if snapshot.known.len() + rows.len() > 512 {
                snapshot.known.clear();
            }
            for row in &rows {
                snapshot.known.insert(
                    row["conversation_id"].as_str().unwrap().to_owned(),
                    row.clone(),
                );
            }
        }
        Ok(with_descendants(rows, &snapshot.children))
    })
}

fn entry_of(row: &Value) -> StatusEntry {
    StatusEntry {
        conversation_id: row["conversation_id"].as_str().unwrap_or_default().to_owned(),
        status: row["status"].as_str().unwrap_or_default().to_owned(),
        killed: row["killed"].as_i64().unwrap_or_default(),
        not_fully_idle: row["not_fully_idle"].as_i64().unwrap_or_default(),
        nesting_depth: row["nesting_depth"].as_i64().unwrap_or_default(),
        parent_conversation_id: row["parent_conversation_id"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
    }
}

// Final projection (previously done by the TS caller): expand descendants
// for the effective-status computation, then return only the requested,
// visible, non-orphan rows with their effective status.
fn with_descendants(mut rows: Vec<Value>, children: &Children) -> Value {
    let requested = rows.len();
    let mut seen: HashSet<String> = rows
        .iter()
        .map(|row| row["conversation_id"].as_str().unwrap().to_owned())
        .collect();
    let mut cursor = 0;
    while cursor < rows.len() {
        if let Some(batch) = children.get(rows[cursor]["conversation_id"].as_str().unwrap()) {
            for child in batch {
                if seen.insert(child["conversation_id"].as_str().unwrap().to_owned()) {
                    rows.push(child.clone());
                }
            }
        }
        cursor += 1;
    }
    let entries: Vec<StatusEntry> = rows.iter().map(entry_of).collect();
    let statuses = effective_statuses(&entries);
    let mut projected = Vec::new();
    for (index, row) in rows.iter().enumerate().take(requested) {
        if row["visible"].as_i64() != Some(1) {
            continue;
        }
        if is_orphan_fragment(&entries[index]) {
            continue;
        }
        let id = &entries[index].conversation_id;
        if let Some(status) = statuses.get(id) {
            projected.push(json!({"conversation_id": id, "effective_status": status}));
        }
    }
    Value::Array(projected)
}

fn registration_name(name: &str) -> bool {
    let Some(rest) = name
        .strip_prefix("hub_")
        .or_else(|| name.strip_prefix("ls_"))
    else {
        return false;
    };
    let Some(stem) = rest.strip_suffix(".json") else {
        return false;
    };
    !stem.is_empty() && !stem.chars().any(char::is_whitespace)
}

fn modified_ms(meta: &fs::Metadata) -> Option<f64> {
    let (after_epoch, elapsed) = match meta.modified().ok()?.duration_since(UNIX_EPOCH) {
        Ok(elapsed) => (true, elapsed),
        Err(error) => (false, error.duration()),
    };
    let ms = elapsed.as_secs() as f64 * 1000.0 + elapsed.subsec_nanos() as f64 / 1e6;
    Some(if after_epoch { ms } else { -ms })
}

fn entry_metadata(entry: &fs::DirEntry) -> std::io::Result<fs::Metadata> {
    let meta = entry.metadata()?;
    if meta.file_type().is_symlink() {
        fs::metadata(entry.path())
    } else {
        Ok(meta)
    }
}

fn read_registration(path: &Path) -> Option<(Value, Value, String)> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let pid = parsed.get("pid")?.clone();
    if !pid.is_number() || !pid.as_f64().is_some_and(f64::is_finite) {
        return None;
    }
    let http_port = parsed.get("httpPort")?.clone();
    if !http_port.is_number()
        || !http_port
            .as_f64()
            .is_some_and(|port| port.is_finite() && port > 0.0)
    {
        return None;
    }
    let token = parsed
        .get("csrfToken")?
        .as_str()
        .filter(|token| !token.is_empty())?
        .to_owned();
    Some((pid, http_port, token))
}

fn safe_registration_path(directory: &Path, name: &str) -> Option<PathBuf> {
    if !registration_name(name) {
        return None;
    }
    let mut components = Path::new(name).components();
    let Some(Component::Normal(only)) = components.next() else {
        return None;
    };
    if components.next().is_some() || only.to_str() != Some(name) {
        return None;
    }
    Some(directory.join(only))
}

struct HostCandidate {
    name: String,
    mtime_ms: f64,
    pid: Value,
    http_port: Value,
    csrf_token: String,
}

fn host(input: &Value) -> Result<Value, String> {
    let directory = input["directory"].as_str().ok_or("missing directory")?;
    let directory = Path::new(directory);
    if let Some(name) = input["name"].as_str() {
        let Some(path) = safe_registration_path(directory, name) else {
            return Ok(Value::Null);
        };
        let Some((pid, http_port, csrf_token)) = read_registration(&path) else {
            return Ok(Value::Null);
        };
        return Ok(json!({
            "pid": pid,
            "httpPort": http_port,
            "csrfToken": csrf_token,
        }));
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => return Ok(Value::Array(Vec::new())),
    };
    let mut registrations = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !registration_name(&name) {
            continue;
        }
        let Ok(meta) = entry_metadata(&entry) else {
            continue;
        };
        let Some(mtime_ms) = modified_ms(&meta) else {
            continue;
        };
        registrations.push((mtime_ms, name, entry.path()));
    }
    registrations.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut index = 0;
    while index < registrations.len() {
        let group_mtime = registrations[index].0;
        let mut end = index + 1;
        while end < registrations.len() && registrations[end].0 == group_mtime {
            end += 1;
        }
        let mut active = Vec::new();
        for (_, name, path) in &registrations[index..end] {
            let Some((pid, http_port, csrf_token)) = read_registration(path) else {
                continue;
            };
            if super::followup_owner::owner(&pid).is_none() {
                continue;
            }
            active.push(HostCandidate {
                name: name.clone(),
                mtime_ms: group_mtime,
                pid,
                http_port,
                csrf_token,
            });
        }
        if active.len() == 1 {
            let candidate = active.pop().unwrap();
            return Ok(json!([{
                "name": candidate.name,
                "mtimeMs": candidate.mtime_ms,
                "pid": candidate.pid,
                "httpPort": candidate.http_port,
                "csrfToken": candidate.csrf_token,
            }]));
        }
        if !active.is_empty() {
            return Ok(Value::Array(
                active
                    .into_iter()
                    .map(|candidate| {
                        json!({
                            "name": candidate.name,
                            "mtimeMs": candidate.mtime_ms,
                            "pid": candidate.pid,
                            "httpPort": candidate.http_port,
                        })
                    })
                    .collect(),
            ));
        }
        index = end;
    }
    Ok(Value::Array(Vec::new()))
}

pub fn run(input: &Value) -> Result<Value, String> {
    if input.get("kind").and_then(Value::as_str) == Some("host") {
        return host(input);
    }
    let file = input["file"].as_str().ok_or("missing file")?;
    let cli = Path::new(input["cli"].as_str().ok_or("missing cli")?);
    let requested = input["ids"].as_array().ok_or("missing ids")?;
    // A sidebar refresh can include thousands of CLI-owned mirrors. One
    // listing replaces thousands of individual Windows metadata opens.
    let mut names = HashSet::new();
    let bulk = requested.len() >= 16;
    if bulk {
        match cli.read_dir() {
            Ok(entries) => {
                for entry in entries {
                    let name = entry.map_err(|_| "incomplete cli listing")?.file_name();
                    let mut name = name.to_string_lossy().into_owned();
                    if cfg!(windows) {
                        name.make_ascii_lowercase();
                    }
                    names.insert(name);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("cli unavailable".into()),
        }
    }
    let mut ids = Vec::new();
    for value in requested {
        let id = value.as_str().ok_or("invalid id")?;
        let mut name = format!("{id}.db");
        let owned = if bulk {
            if cfg!(windows) {
                name.make_ascii_lowercase();
            }
            names.contains(&name)
        } else {
            cli.join(name).try_exists().map_err(|_| "cli unavailable")?
        };
        if !owned {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return Ok(json!([]));
    }
    read(file, &ids).map_err(|_| "status unavailable".to_owned())
}
