//! AGY Desktop index and single-session summary aggregation inside cmc-read.
//! Keeps parent/descendant status graphs cached per `summary_stamp`, mirroring
//! `agy_status.rs` without holding open SQLite handles across requests.
use rusqlite::{Connection, OpenFlags, Row};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::Path,
    time::{Duration, UNIX_EPOCH},
};

const BUSY_TIMEOUT: Duration = Duration::from_millis(100);
const DESKTOP_VISIBLE_SQL: &str = "source<>'CORTEX_TRAJECTORY_SOURCE_CLI'
  AND (winning_conversation_id IS NULL OR winning_conversation_id='' OR winning_conversation_id=conversation_id)";

#[derive(Clone)]
pub(super) struct StatusEntry {
    pub(super) conversation_id: String,
    pub(super) status: String,
    pub(super) killed: i64,
    pub(super) not_fully_idle: i64,
    pub(super) nesting_depth: i64,
    pub(super) parent_conversation_id: String,
}

#[derive(Clone)]
struct SummaryRecord {
    conversation_id: String,
    title: Option<String>,
    preview: Option<String>,
    step_count: Option<i64>,
    last_modified_time: Option<String>,
    last_user_input_time: Option<String>,
    workspace_uris: Option<String>,
    status: Option<String>,
    source: Option<String>,
    killed: Option<i64>,
    not_fully_idle: Option<i64>,
    winning_conversation_id: Option<String>,
    nesting_depth: Option<i64>,
    parent_conversation_id: Option<String>,
    revision: String,
}

impl SummaryRecord {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            conversation_id: row.get(0)?,
            title: row.get(1)?,
            preview: row.get(2)?,
            step_count: row.get(3)?,
            last_modified_time: row.get(4)?,
            last_user_input_time: row.get(5)?,
            workspace_uris: row.get(6)?,
            status: row.get(7)?,
            source: row.get(8)?,
            killed: row.get(9)?,
            not_fully_idle: row.get(10)?,
            winning_conversation_id: row.get(11)?,
            nesting_depth: row.get(12)?,
            parent_conversation_id: row.get(13)?,
            revision: row.get::<_, Option<String>>(14)?.unwrap_or_default(),
        })
    }

    fn status_entry(&self) -> StatusEntry {
        StatusEntry {
            conversation_id: self.conversation_id.clone(),
            status: self.status.clone().unwrap_or_default(),
            killed: self.killed.unwrap_or(0),
            not_fully_idle: self.not_fully_idle.unwrap_or(0),
            nesting_depth: self.nesting_depth.unwrap_or(0),
            parent_conversation_id: self.parent_conversation_id.clone().unwrap_or_default(),
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "conversation_id": self.conversation_id,
            "title": self.title,
            "preview": self.preview,
            "step_count": self.step_count,
            "last_modified_time": self.last_modified_time,
            "last_user_input_time": self.last_user_input_time,
            "workspace_uris": self.workspace_uris,
            "status": self.status,
            "source": self.source,
            "killed": self.killed,
            "not_fully_idle": self.not_fully_idle,
            "winning_conversation_id": self.winning_conversation_id,
            "nesting_depth": self.nesting_depth,
            "parent_conversation_id": self.parent_conversation_id,
            "revision": self.revision,
        })
    }
}

struct CachedChildren {
    version: Vec<u8>,
    rows: Vec<StatusEntry>,
}

thread_local! {
    static CHILDREN_CACHE: RefCell<Option<CachedChildren>> = const { RefCell::new(None) };
}

fn summary_version(path: &str) -> Option<Vec<u8>> {
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    super::agy_models::summary_stamp(path, &mut hash)?;
    Some(hash.finish().as_ref().to_vec())
}

fn is_valid_id(session: &str) -> bool {
    let len = session.len();
    if !(11..=82).contains(&len) {
        return false;
    }
    session.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && session.as_bytes()[0].is_ascii_hexdigit()
}

fn valid_parent_id(entry: &StatusEntry) -> &str {
    let parent = entry.parent_conversation_id.trim();
    if !parent.is_empty() && parent != entry.conversation_id && is_valid_id(parent) {
        parent
    } else {
        ""
    }
}

pub(super) fn is_orphan_fragment(entry: &StatusEntry) -> bool {
    entry.nesting_depth > 0 && valid_parent_id(entry).is_empty()
}

fn base_status(status: &str, killed: i64, not_fully_idle: i64) -> &'static str {
    if killed != 0 {
        return "interrupted";
    }
    let upper = status.to_ascii_uppercase();
    if not_fully_idle != 0
        || upper.contains("RUNNING")
        || upper.contains("EXECUTING")
        || upper.contains("ACTIVE")
        || upper.contains("WAITING_INPUT")
    {
        return "running";
    }
    if upper.contains("FAIL") || upper.contains("ERROR") {
        return "error";
    }
    "idle"
}

pub(super) fn effective_statuses(entries: &[StatusEntry]) -> HashMap<String, &'static str> {
    let mut statuses: HashMap<String, &'static str> = HashMap::with_capacity(entries.len());
    let mut parents: HashMap<&str, &str> = HashMap::new();
    let mut running: Vec<String> = Vec::new();
    let mut running_set: HashSet<String> = HashSet::new();

    for entry in entries {
        let st = base_status(&entry.status, entry.killed, entry.not_fully_idle);
        statuses.insert(entry.conversation_id.clone(), st);
        if st == "running" && running_set.insert(entry.conversation_id.clone()) {
            running.push(entry.conversation_id.clone());
        }
        if entry.nesting_depth > 0 {
            let parent = valid_parent_id(entry);
            if !parent.is_empty() {
                parents.insert(entry.conversation_id.as_str(), parent);
            }
        }
    }

    let mut cursor = 0;
    while cursor < running.len() {
        let id = running[cursor].clone();
        cursor += 1;
        if let Some(&parent) = parents.get(id.as_str()) {
            if !running_set.contains(parent) && statuses.contains_key(parent) {
                running_set.insert(parent.to_owned());
                running.push(parent.to_owned());
                if statuses.get(parent).copied() != Some("interrupted") {
                    statuses.insert(parent.to_owned(), "running");
                }
            }
        }
    }
    statuses
}

fn load_nested_rows(db: &Connection) -> rusqlite::Result<Vec<StatusEntry>> {
    let mut stmt = db.prepare(
        "SELECT conversation_id,status,killed,not_fully_idle,nesting_depth,parent_conversation_id
         FROM conversation_summaries WHERE nesting_depth>0",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(StatusEntry {
                conversation_id: row.get(0)?,
                status: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                killed: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                not_fully_idle: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                nesting_depth: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                parent_conversation_id: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter(|entry| !valid_parent_id(entry).is_empty())
        .collect())
}

fn cached_nested_rows(file: &str, db: &Connection, before: Option<&[u8]>) -> rusqlite::Result<Vec<StatusEntry>> {
    if let Some(version) = before {
        if let Some(hit) = CHILDREN_CACHE.with(|cache| {
            let guard = cache.borrow();
            guard
                .as_ref()
                .filter(|c| c.version.as_slice() == version)
                .map(|c| c.rows.clone())
        }) {
            return Ok(hit);
        }
    }
    let rows = load_nested_rows(db)?;
    let stable = before.filter(|v| summary_version(file).as_deref() == Some(*v));
    CHILDREN_CACHE.with(|cache| {
        let mut guard = cache.borrow_mut();
        if let Some(version) = stable {
            *guard = Some(CachedChildren {
                version: version.to_vec(),
                rows: rows.clone(),
            });
        } else {
            *guard = None;
        }
    });
    Ok(rows)
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (y + i64::from(m <= 2), m as u32, d as u32)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn format_iso_millis(total_ms: i64) -> String {
    let secs = total_ms.div_euclid(1000);
    let ms = total_ms.rem_euclid(1000) as u32;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

fn parse_native_time(value: Option<&str>) -> String {
    let text = match value {
        Some(s) => s,
        None => return String::new(),
    };
    let bytes = text.as_bytes();
    if bytes.len() < 19
        || !bytes[..19].is_ascii()
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b' ' && bytes[10] != b'T')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return String::new();
    }
    let parse_u = |s: &str| s.parse::<u32>().ok();
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        text[0..4].parse::<i64>().ok(),
        parse_u(&text[5..7]),
        parse_u(&text[8..10]),
        parse_u(&text[11..13]),
        parse_u(&text[14..16]),
        parse_u(&text[17..19]),
    ) else {
        return String::new();
    };
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return String::new();
    }
    let mut rest = &text[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if digits_len == 0 {
            return String::new();
        }
        let frac = &after_dot[..digits_len];
        let mut padded = [b'0'; 3];
        for (i, b) in frac.bytes().take(3).enumerate() {
            padded[i] = b;
        }
        millis = std::str::from_utf8(&padded)
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        rest = &after_dot[digits_len..];
    }
    let mut offset_minutes: i64 = 0;
    if !rest.is_empty() {
        let b = rest.as_bytes();
        if b.len() != 6 || (b[0] != b'+' && b[0] != b'-') || b[3] != b':' {
            return String::new();
        }
        let (Some(oh), Some(om)) = (rest[1..3].parse::<i64>().ok(), rest[4..6].parse::<i64>().ok())
        else {
            return String::new();
        };
        let sign = if b[0] == b'-' { -1 } else { 1 };
        offset_minutes = sign * (oh * 60 + om);
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second);
    let total_ms = secs * 1000 - offset_minutes * 60_000 + millis;
    format_iso_millis(total_ms)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let val = u8::from_str_radix(hex, 16).ok()?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn workspace_path(raw: Option<&str>) -> String {
    let text = raw.unwrap_or("[]");
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(text) else {
        return String::new();
    };
    let Some(uri) = items
        .iter()
        .find_map(|v| v.as_str().filter(|s| s.starts_with("file://")))
    else {
        return String::new();
    };
    let Some(mut local) = percent_decode(&uri["file://".len()..]) else {
        return String::new();
    };
    let bytes = local.as_bytes();
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes.len() == 3 || bytes[3] == b'/')
    {
        local.remove(0);
    }
    if cfg!(windows) {
        local.replace('/', "\\")
    } else {
        local
    }
}

fn cleaned_title(title: Option<&str>, preview: Option<&str>) -> String {
    let t = title.unwrap_or("").trim();
    if !t.is_empty() {
        return t.to_owned();
    }
    let p = preview.unwrap_or("").trim();
    if !p.is_empty() {
        return p.chars().take(60).collect();
    }
    "AGY 桌面会话".to_owned()
}

fn summaries_query() -> String {
    format!(
        "SELECT conversation_id,title,preview,step_count,last_modified_time,last_user_input_time,workspace_uris,status,source,killed,not_fully_idle,winning_conversation_id,nesting_depth,parent_conversation_id,
         step_count||':'||last_modified_time||':'||status||':'||coalesce(killed,0)||':'||coalesce(title,'')||':'||coalesce(parent_conversation_id,'') revision
         FROM conversation_summaries WHERE {DESKTOP_VISIBLE_SQL}"
    )
}

pub fn index(input: &Value, stamp_only: bool) -> Result<Value, String> {
    let compact = input["compact"].as_bool().unwrap_or(false);
    // idsOnly serves list filtering from `conversation_summaries` ids plus
    // the CLI name set only: no desktop trajectory scan, no full rows.
    let ids_only = input["idsOnly"].as_bool().unwrap_or(false);
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut cli_names: HashSet<String> = HashSet::new();
    let mut cli_list: Vec<Value> = Vec::new();
    let mut desktop_revs: HashMap<String, String> = HashMap::new();
    let mut desktop_list: Vec<Value> = Vec::new();

    let dir_specs: &[(&str, bool)] = if ids_only {
        &[("cli", false)]
    } else {
        &[("cli", false), ("desktop", true)]
    };
    for &(key, revisions) in dir_specs {
        let dir = input[key].as_str().ok_or("missing directory")?;
        hash.update(dir.as_bytes());
        hash.update(&[0]);
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(_) => return Err("directory unavailable".into()),
        };
        for entry in entries {
            let entry = entry.map_err(|_| "incomplete listing")?;
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.ends_with(".db") {
                continue;
            }
            hash.update(name.as_bytes());
            hash.update(&[0]);
            if !revisions {
                if stamp_only { continue; }
                cli_names.insert(name.clone());
                cli_list.push(Value::String(name));
                continue;
            }
            let meta = entry.metadata().map_err(|_| "trajectory unavailable")?;
            if !meta.is_file() {
                return Err("non-regular trajectory".into());
            }
            let modified = meta
                .modified()
                .map_err(|_| "missing timestamp")?
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "invalid timestamp")?;
            hash.update(&meta.len().to_le_bytes());
            hash.update(&modified.as_nanos().to_le_bytes());
            if stamp_only { continue; }
            let ms = modified.as_secs() as f64 * 1000.0 + modified.subsec_nanos() as f64 / 1e6;
            desktop_revs.insert(name.clone(), format!("{}:{ms}", meta.len()));
            if compact {
                desktop_list.push(Value::String(name));
            } else {
                desktop_list.push(json!([name, meta.len(), ms]));
            }
        }
    }

    let summaries_path = input["summaries"].as_str().ok_or("missing summaries")?;
    let stamp = super::agy_models::summary_stamp(summaries_path, &mut hash).map(|_| {
        hash.finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    });
    if stamp_only {
        return Ok(json!(stamp));
    }
    if stamp.is_some() && stamp.as_deref() == input["previous"].as_str() {
        return Ok(json!({ "unchanged": true }));
    }

    if ids_only {
        // Missing summaries file is a determined empty set; an unreadable
        // or unparsable one stays None so callers apply failure semantics
        // instead of caching an empty snapshot.
        let mut summary_ids: Option<Vec<Value>> = None;
        if Path::new(summaries_path)
            .try_exists()
            .map_err(|_| "summaries unavailable")?
        {
            if let Ok(db) =
                Connection::open_with_flags(summaries_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            {
                if db.busy_timeout(BUSY_TIMEOUT).is_ok() && db.execute_batch("BEGIN").is_ok() {
                    let parsed = (|| -> rusqlite::Result<Vec<String>> {
                        let mut id_stmt =
                            db.prepare("SELECT conversation_id FROM conversation_summaries")?;
                        let rows = id_stmt.query_map([], |r| r.get::<_, String>(0))?;
                        rows.collect()
                    })();
                    if let Ok(all_ids) = parsed {
                        summary_ids = Some(
                            all_ids
                                .into_iter()
                                .map(|id| Value::String(format!("antigravity-{id}")))
                                .collect(),
                        );
                    }
                }
            }
        } else {
            summary_ids = Some(Vec::new());
        }
        return Ok(json!({
            "summaryIds": summary_ids,
            "cli": cli_list,
            "stamp": stamp,
        }));
    }

    let mut sessions: Vec<Value> = Vec::new();
    let mut ids: Vec<Value> = Vec::new();
    let mut summary_ids: Option<Vec<Value>> = None;

    if Path::new(summaries_path).exists() {
        if let Ok(db) = Connection::open_with_flags(summaries_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        {
            if db.busy_timeout(BUSY_TIMEOUT).is_ok() && db.execute_batch("BEGIN").is_ok() {
                let sql = format!(
                    "{} ORDER BY coalesce(last_modified_time,'') DESC",
                    summaries_query()
                );
                let parsed = (|| -> rusqlite::Result<(Vec<SummaryRecord>, Vec<String>, Vec<StatusEntry>)> {
                    let mut stmt = db.prepare(&sql)?;
                    let rows = stmt
                        .query_map([], SummaryRecord::from_row)?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    let mut id_stmt = db.prepare("SELECT conversation_id FROM conversation_summaries")?;
                    let all_ids = id_stmt
                        .query_map([], |r| r.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    let nested = load_nested_rows(&db)?;
                    Ok((rows, all_ids, nested))
                })();
                if let Ok((rows, all_ids, nested)) = parsed {
                    let mut all_status_entries: Vec<StatusEntry> =
                        Vec::with_capacity(rows.len() + nested.len());
                    let mut seen_status: HashSet<String> = HashSet::with_capacity(rows.len());
                    for row in &rows {
                        seen_status.insert(row.conversation_id.clone());
                        all_status_entries.push(row.status_entry());
                    }
                    for child in nested {
                        if seen_status.insert(child.conversation_id.clone()) {
                            all_status_entries.push(child);
                        }
                    }
                    let statuses = effective_statuses(&all_status_entries);

                    summary_ids = Some(
                        all_ids
                            .into_iter()
                            .map(|id| Value::String(format!("antigravity-{id}")))
                            .collect(),
                    );

                    for row in rows {
                        let session = &row.conversation_id;
                        if !is_valid_id(session) {
                            continue;
                        }
                        let db_name = format!("{session}.db").to_ascii_lowercase();
                        if cli_names.contains(&db_name) {
                            continue;
                        }
                        let Some(file_rev) = desktop_revs.get(&db_name) else {
                            continue;
                        };
                        let entry = row.status_entry();
                        if is_orphan_fragment(&entry) {
                            continue;
                        }
                        let thread_id = format!("antigravity-{session}");
                        ids.push(Value::String(thread_id.clone()));
                        let status = statuses.get(session).copied().unwrap_or_else(|| {
                            base_status(&entry.status, entry.killed, entry.not_fully_idle)
                        });
                        let updated = {
                            let t = parse_native_time(row.last_modified_time.as_deref());
                            if !t.is_empty() {
                                t
                            } else {
                                parse_native_time(row.last_user_input_time.as_deref())
                            }
                        };
                        let title = cleaned_title(row.title.as_deref(), row.preview.as_deref());
                        let parent = valid_parent_id(&entry);
                        let mut thread = json!({
                            "id": thread_id,
                            "projectPath": workspace_path(row.workspace_uris.as_deref()),
                            "title": title,
                            "status": status,
                            "createdAt": updated,
                            "updatedAt": updated,
                            "readOnly": false,
                        });
                        if !parent.is_empty() {
                            thread["subagent"] = json!({
                                "parentThreadId": format!("antigravity-{parent}"),
                                "role": "原生子代理",
                                "nickname": "",
                                "task": title,
                            });
                        }
                        if compact {
                            sessions.push(json!({
                                "sessionId": session,
                                "revision": format!("{}|{file_rev}", row.revision),
                                "thread": thread,
                            }));
                        } else {
                            sessions.push(json!({
                                "sessionId": session,
                                "revision": format!("{}|{file_rev}", row.revision),
                                "events": [],
                                "thread": thread,
                            }));
                        }
                    }
                }
            }
        }
    }

    if compact {
        Ok(json!({
            "sessions": sessions,
            "summaryIds": summary_ids,
            "cli": cli_list,
            "desktop": desktop_list,
            "stamp": stamp,
        }))
    } else {
        Ok(json!({
            "sessions": sessions,
            "ids": ids,
            "summaryIds": summary_ids,
            "cli": cli_list,
            "desktop": desktop_list,
            "stamp": stamp,
        }))
    }
}

pub fn summary(input: &Value) -> Result<Value, String> {
    let summaries_path = input["summaries"].as_str().ok_or("missing summaries")?;
    let cli_dir = input["cli"].as_str().ok_or("missing cli")?;
    let session = input["session"].as_str().ok_or("missing session")?;
    let include_model = input["includeModel"].as_bool().unwrap_or(false);
    if !is_valid_id(session) {
        return Ok(json!({ "state": "cli" }));
    }
    let cli_file = Path::new(cli_dir).join(format!("{session}.db"));
    if cli_file.try_exists().map_err(|_| "cli unavailable")? {
        return Ok(json!({ "state": "cli" }));
    }
    // Trajectory facts the gateway used to stat itself on the main thread:
    // existence for thread-only reads and the file revision that decides
    // whether a cached model snapshot still describes this trajectory.
    let trajectory = input["trajectory"].as_str();
    // A missing trajectory is a plain false; an unreadable one (e.g.
    // permission denied) is an error, never silently reported missing.
    let has_file = match trajectory {
        Some(path) => Some(Path::new(path).try_exists().map_err(|_| "trajectory unavailable")?),
        None => None,
    };
    let model_revision = trajectory.and_then(|path| super::agy_models::model_file_revision(path).ok());
    let summaries = Path::new(summaries_path);
    if !summaries.try_exists().map_err(|_| "summaries unavailable")? {
        return Ok(json!({ "state": "missing", "hasFile": has_file }));
    }
    let before = summary_version(summaries_path);
    let db = match Connection::open_with_flags(summaries_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) if matches!(summaries.try_exists(), Ok(false)) => {
            return Ok(json!({ "state": "missing", "hasFile": has_file }))
        }
        Err(e) => return Err(e.to_string()),
    };
    db.busy_timeout(BUSY_TIMEOUT).map_err(|e| e.to_string())?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;

    let sql = format!("{} AND conversation_id=?1", summaries_query());
    let row_opt = match db.prepare(&sql) {
        Ok(mut stmt) => match stmt.query_row([session], SummaryRecord::from_row) {
            Ok(row) => Some(row),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(_) => return Ok(json!({ "state": "hidden" })),
        },
        Err(e) => return Err(e.to_string()),
    };

    let Some(row) = row_opt else {
        let has_shadow = db
            .prepare("SELECT 1 FROM conversation_summaries WHERE conversation_id=?1")
            .and_then(|mut stmt| stmt.exists([session]))
            .map_err(|e| e.to_string())?;
        return Ok(if has_shadow {
            json!({ "state": "hidden" })
        } else {
            json!({ "state": "missing", "hasFile": has_file })
        });
    };

    let entry = row.status_entry();
    if is_orphan_fragment(&entry) {
        return Ok(json!({ "state": "hidden" }));
    }
    let mut status = base_status(&entry.status, entry.killed, entry.not_fully_idle);
    if status != "running" && status != "interrupted" {
        if let Ok(nested) = cached_nested_rows(summaries_path, &db, before.as_deref()) {
            let mut entries = Vec::with_capacity(1 + nested.len());
            entries.push(entry);
            entries.extend(nested);
            if let Some(&eff) = effective_statuses(&entries).get(session) {
                status = eff;
            }
        }
    }

    // A carried expected revision lets this same read answer from the
    // caller's cached snapshot when unchanged, and re-read the model
    // when the revision has moved — never a stale hint, never a
    // deferred empty result.
    let expected_revision = input["expectedModelRevision"].as_str().filter(|value| !value.is_empty());
    let model_unchanged = expected_revision.is_some() && model_revision.as_deref() == expected_revision;
    let model = if include_model || (expected_revision.is_some() && !model_unchanged) {
        trajectory.and_then(super::agy_models::read)
    } else {
        None
    };

    Ok(json!({
        "state": "visible",
        "row": row.to_json(),
        "status": status,
        "model": model,
        "hasFile": has_file,
        "modelRevision": model_revision,
        "modelUnchanged": model_unchanged,
    }))
}
