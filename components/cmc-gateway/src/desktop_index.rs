//! Read-only rows from Codex's desktop index (`state_5.sqlite`). The TS side
//! keeps the display mapping: `desktop_archived` returns raw projected thread
//! fields (optionally one thread by id), and `desktop_sections` returns
//! `{id,name}` rows in the index's own order. Unreadable or incompatible
//! schemas return `Err`, which stays distinct from an empty result array.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ring::digest::{Context, SHA256};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{Map, Number, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const BUSY_TIMEOUT: Duration = Duration::from_millis(30);

// Columns consumed by desktopArchivedThreads() and subagentMetadata(). Each is
// projected only when the installed schema has it, so older tables with missing
// name/title/timestamp/subagent columns still read without invented fields.
const ARCHIVED_FIELDS: &[&str] = &[
    "id",
    "name",
    "title",
    "cwd",
    "created_at_ms",
    "updated_at_ms",
    "source",
    "thread_source",
    "agent_path",
    "agent_nickname",
    "agent_role",
    "agentPath",
    "agentNickname",
    "agentRole",
];

// Keep desktopSidebar's updated_at_ms DESC order; only fall back when an old
// table lacks that column. Untimed tables still get a deterministic order.
const ARCHIVED_ORDER: &[&str] = &[
    "updated_at_ms",
    "updated_at",
    "recency_at_ms",
    "created_at_ms",
    "created_at",
];

fn open_index(file: &str) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "open failed")?;
    db.busy_timeout(BUSY_TIMEOUT).map_err(|_| "busy")?;
    Ok(db)
}

fn table_columns(db: &Connection, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = db
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|_| "query failed")?;
    let mut cursor = stmt.query([]).map_err(|_| "query failed")?;
    let mut columns = Vec::new();
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        columns.push(row.get::<_, String>(1).map_err(|_| "read failed")?);
    }
    Ok(columns)
}

fn has_column(columns: &[String], name: &str) -> bool {
    columns.iter().any(|column| column == name)
}

fn desktop_state(file: &std::path::Path) -> DesktopState {
    std::fs::read(file.with_file_name(".codex-global-state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn cell_value(row: &rusqlite::Row<'_>, index: usize) -> Result<Value, String> {
    match row.get_ref(index).map_err(|_| "bad column")? {
        ValueRef::Null => Ok(Value::Null),
        ValueRef::Integer(number) => Ok(Value::from(number)),
        ValueRef::Real(number) => Number::from_f64(number)
            .map(Value::Number)
            .ok_or_else(|| "unsupported column".to_string()),
        ValueRef::Text(bytes) => Ok(Value::String(String::from_utf8_lossy(bytes).into_owned())),
        ValueRef::Blob(_) => Err("unsupported column".into()),
    }
}

const SPAWN_FIELDS: &[&str] = &[
    "parent_thread_id",
    "parentThreadId",
    "agent_path",
    "agentPath",
    "agent_nickname",
    "agentNickname",
    "agent_role",
    "agentRole",
];

/// `Err` marks a shape this projection cannot mirror exactly; JS re-reads it.
fn prune_spawn(spawn: &Value) -> Result<Option<Map<String, Value>>, ()> {
    let Some(obj) = spawn.as_object() else {
        return Ok(None);
    };
    let mut out = Map::new();
    for field in SPAWN_FIELDS {
        match obj.get(*field) {
            None | Some(Value::Null) => {}
            Some(Value::String(text)) => {
                out.insert((*field).to_string(), Value::String(text.clone()));
            }
            Some(_) => return Err(()),
        }
    }
    Ok(Some(out))
}

/// Mirror `subagentMetadata()`: agent presence alone (even without a spawn)
/// marks a subagent, and the `??` chains pick the first non-null key/value.
fn project_agent(obj: &Map<String, Value>) -> Result<Option<Value>, ()> {
    let (key, agent) = match obj.get("subagent").filter(|value| !value.is_null()) {
        Some(agent) => ("subagent", agent),
        None => match obj.get("subAgent").filter(|value| !value.is_null()) {
            Some(agent) => ("subAgent", agent),
            None => return Ok(None),
        },
    };
    let Some(agent) = agent.as_object() else {
        if agent == false || agent == "" || agent.as_f64() == Some(0.0) {
            return Ok(None);
        }
        return Err(());
    };
    let mut pruned_agent = Map::new();
    let spawn = match agent.get("thread_spawn").filter(|value| !value.is_null()) {
        Some(spawn) => Some(("thread_spawn", spawn)),
        None => agent
            .get("threadSpawn")
            .filter(|value| !value.is_null())
            .map(|spawn| ("threadSpawn", spawn)),
    };
    if let Some((spawn_key, spawn)) = spawn {
        if let Some(pruned) = prune_spawn(spawn)? {
            pruned_agent.insert(spawn_key.to_string(), Value::Object(pruned));
        }
    }
    let mut out = Map::new();
    out.insert(key.to_string(), Value::Object(pruned_agent));
    Ok(Some(Value::Object(out)))
}

pub(crate) fn project_source(source: &Value) -> Result<Option<Value>, ()> {
    match source {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::Array(_) => Ok(None),
        Value::Object(obj) => project_agent(obj),
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Object(obj)) => project_agent(&obj),
            // Identity only: a plain (or JSON-string) "subagent" survives,
            // the raw string is never forwarded.
            Ok(Value::String(parsed)) if parsed == "subagent" => {
                Ok(Some(Value::String("subagent".to_string())))
            }
            Ok(_) => Ok(None),
            Err(_) if text == "subagent" => Ok(Some(Value::String("subagent".to_string()))),
            Err(_) => Ok(None),
        },
    }
}

fn collect_rows(
    cursor: &mut rusqlite::Rows<'_>,
    columns: &[&str],
    rows: &mut Vec<Value>,
) -> Result<(), String> {
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        let mut record = Map::new();
        for (index, column) in columns.iter().enumerate() {
            let mut value = cell_value(row, index)?;
            if *column == "source" {
                // A spawn may embed a whole task prompt. Only the display metadata
                // belongs on the pipe. Preserve child identity for unknown shapes.
                value = match project_source(&value) {
                    Ok(Some(source)) => source,
                    Ok(None) => Value::Null,
                    Err(()) => Value::String("subagent".into()),
                };
            }
            record.insert((*column).to_owned(), value);
        }
        rows.push(Value::Object(record));
    }
    Ok(())
}

pub fn archived(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing desktop index")?;
    let thread_id = match input.get("threadId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => return Err("invalid threadId".into()),
    };
    let db = open_index(file)?;
    let existing = table_columns(&db, "threads")?;
    if existing.is_empty() {
        return Err("missing threads table".into());
    }
    if !has_column(&existing, "id") || !has_column(&existing, "archived") {
        return Err("unsupported threads table".into());
    }
    let fields: Vec<&str> = ARCHIVED_FIELDS
        .iter()
        .copied()
        .filter(|field| has_column(&existing, field))
        .collect();
    let order = ARCHIVED_ORDER
        .iter()
        .copied()
        .find(|field| has_column(&existing, field));
    let mut sql = format!("SELECT {} FROM threads WHERE archived=1", fields.join(","));
    if thread_id.is_some() {
        sql.push_str(" AND id=?1");
    }
    sql.push_str(" ORDER BY ");
    match order {
        Some(field) => {
            sql.push_str(field);
            sql.push_str(" DESC");
        }
        None => sql.push_str("id DESC"),
    }
    let mut stmt = db.prepare(&sql).map_err(|_| "query failed")?;
    let mut rows = Vec::new();
    if let Some(id) = thread_id {
        let mut cursor = stmt.query([id]).map_err(|_| "query failed")?;
        collect_rows(&mut cursor, &fields, &mut rows)?;
    } else {
        let mut cursor = stmt.query([]).map_err(|_| "query failed")?;
        collect_rows(&mut cursor, &fields, &mut rows)?;
    }
    Ok(Value::Array(rows))
}

// Keep pin edits independent of the cached, much larger sidebar snapshot.
pub fn pinned(input: &Value) -> Result<Value, String> {
    let db = open_index(input["file"].as_str().ok_or("missing desktop index")?)?;
    let section = input["sectionId"].as_str().ok_or("missing pin section")?;
    let mut stmt = db.prepare("SELECT id FROM threads WHERE archived=0 AND thread_section_id=?1 ORDER BY section_position IS NULL,section_position")
        .map_err(|_| "pin section unavailable")?;
    let ids = stmt
        .query_map([section], |row| row.get::<_, String>(0))
        .map_err(|_| "pin lookup failed")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "pin lookup failed")?;
    Ok(Value::from(ids))
}

// Consumers use JS trim().slice(0, n). Keep one non-space character beyond
// the boundary when a second trim would change the visible ending.
fn compact_preview(row: &mut Value, key: &str, limit: usize) {
    let Some(Value::String(text)) = row.get_mut(key) else {
        return;
    };
    if text.len() <= limit {
        return;
    }
    let space = |c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace());
    let trimmed = text.trim_matches(space);
    let mut units = 0;
    let mut end = 0;
    for c in trimmed.chars() {
        end += c.len_utf8();
        units += c.len_utf16();
        if units >= limit && !space(c) {
            break;
        }
    }
    if end < text.len() {
        *text = trimmed[..end].to_owned();
    }
}

fn project_source_value(value: &Value) -> Value {
    match project_source(value) {
        Ok(Some(source)) => source,
        Ok(None) => Value::Null,
        Err(()) => Value::String("subagent".into()),
    }
}

fn hash_json_value(context: &mut Context, value: &Value) {
    match value {
        Value::Null => hash_part(context, 0, &[]),
        Value::Bool(false) => hash_part(context, 1, &[]),
        Value::Bool(true) => hash_part(context, 2, &[]),
        Value::Number(number) => {
            if let Some(value) = number.as_i64() {
                hash_part(context, 3, &value.to_le_bytes());
            } else if let Some(value) = number.as_u64() {
                hash_part(context, 4, &value.to_le_bytes());
            } else if let Some(value) = number.as_f64() {
                hash_part(context, 5, &value.to_bits().to_le_bytes());
            } else {
                hash_part(context, 6, &[]);
            }
        }
        Value::String(text) => hash_part(context, 7, text.as_bytes()),
        Value::Array(items) => {
            hash_part(context, 8, &(items.len() as u64).to_le_bytes());
            for item in items {
                hash_json_value(context, item);
            }
        }
        Value::Object(map) => {
            hash_part(context, 9, &(map.len() as u64).to_le_bytes());
            for (key, value) in map {
                hash_part(context, 10, key.as_bytes());
                hash_json_value(context, value);
            }
        }
    }
}

fn hash_projected_cell(
    context: &mut Context,
    row: &rusqlite::Row<'_>,
    index: usize,
    column: &str,
) -> Result<(), String> {
    if column == "source" {
        let value = project_source_value(&cell_value(row, index)?);
        hash_json_value(context, &value);
    } else if column == "title" || column == "first_user_message" {
        let limit = if column == "title" { 160 } else { 100 };
        let mut record = Map::new();
        record.insert(column.to_owned(), cell_value(row, index)?);
        let mut holder = Value::Object(record);
        compact_preview(&mut holder, column, limit);
        if let Some(value) = holder.get(column) {
            hash_json_value(context, value);
        }
    } else if let ValueRef::Text(bytes) = row.get_ref(index).map_err(|_| "bad column")? {
        hash_part(context, 7, String::from_utf8_lossy(bytes).as_bytes());
    } else {
        let value = cell_value(row, index)?;
        hash_json_value(context, &value);
    }
    Ok(())
}

fn hash_projected_row(context: &mut Context, fields: &[&str], row: &Value) {
    hash_part(context, 20, &[]);
    for field in fields {
        hash_part(context, 21, field.as_bytes());
        if let Some(value) = row.get(*field) {
            hash_json_value(context, value);
        }
    }
}

fn hash_projected_row_cells(
    context: &mut Context,
    row: &rusqlite::Row<'_>,
    fields: &[&str],
) -> Result<(), String> {
    hash_part(context, 20, &[]);
    for (index, column) in fields.iter().enumerate() {
        hash_part(context, 21, column.as_bytes());
        hash_projected_cell(context, row, index, *column)?;
    }
    Ok(())
}

type RowDigest = [u8; 32];

fn finish_digest(context: Context) -> RowDigest {
    let digest = context.finish();
    let mut out = [0u8; 32];
    out.copy_from_slice(digest.as_ref());
    out
}

fn row_digest_from_value(fields: &[&str], row: &Value) -> RowDigest {
    let mut context = Context::new(&SHA256);
    hash_projected_row(&mut context, fields, row);
    finish_digest(context)
}

fn row_digest_from_cells(
    row: &rusqlite::Row<'_>,
    fields: &[&str],
) -> Result<RowDigest, String> {
    let mut context = Context::new(&SHA256);
    hash_projected_row_cells(&mut context, row, fields)?;
    Ok(finish_digest(context))
}

fn sequence_stamp(rows: &[RowDigest]) -> String {
    let mut context = Context::new(&SHA256);
    for digest in rows {
        hash_part(&mut context, 30, digest);
    }
    STANDARD.encode(context.finish().as_ref())
}

struct SidebarBaseline {
    file: String,
    stamp: String,
    rows: Arc<Vec<RowDigest>>,
}

const SIDEBAR_BASELINE_LIMIT: usize = 4;
static SIDEBAR_BASELINES: OnceLock<Mutex<Vec<SidebarBaseline>>> = OnceLock::new();

fn sidebar_baselines() -> &'static Mutex<Vec<SidebarBaseline>> {
    SIDEBAR_BASELINES.get_or_init(|| Mutex::new(Vec::new()))
}

fn baseline_lookup(file: &str, known: &str) -> Option<Arc<Vec<RowDigest>>> {
    let guard = sidebar_baselines().lock().ok()?;
    guard
        .iter()
        .find(|entry| entry.file == file && entry.stamp == known)
        .map(|entry| Arc::clone(&entry.rows))
}

fn baseline_store(file: &str, stamp: String, rows: Vec<RowDigest>) {
    let Ok(mut guard) = sidebar_baselines().lock() else {
        return;
    };
    guard.retain(|entry| entry.file != file);
    while guard.len() >= SIDEBAR_BASELINE_LIMIT {
        guard.remove(0);
    }
    guard.push(SidebarBaseline {
        file: file.to_owned(),
        stamp,
        rows: Arc::new(rows),
    });
}

fn projected_row(row: &rusqlite::Row<'_>, fields: &[&str]) -> Result<Value, String> {
    let mut record = Map::new();
    for (index, column) in fields.iter().enumerate() {
        let mut value = cell_value(row, index)?;
        if *column == "source" {
            value = project_source_value(&value);
        }
        record.insert((*column).to_owned(), value);
    }
    let mut object = Value::Object(record);
    compact_preview(&mut object, "title", 160);
    compact_preview(&mut object, "first_user_message", 100);
    Ok(object)
}

fn pinned_rows_from_threads(threads: &[Value], section: &str) -> Vec<(i64, Value)> {
    threads
        .iter()
        .filter(|row| row["thread_section_id"] == section)
        .map(|row| {
            (
                row["section_position"].as_i64().unwrap_or(i64::MAX),
                row["id"].clone(),
            )
        })
        .collect()
}

fn collect_threads(
    tx: &rusqlite::Transaction<'_>,
    sql: &str,
    fields: &[&str],
) -> Result<Vec<Value>, String> {
    let mut threads = Vec::new();
    {
        let mut stmt = tx.prepare(sql).map_err(|_| "thread query failed")?;
        let mut rows = stmt.query([]).map_err(|_| "thread query failed")?;
        collect_rows(&mut rows, fields, &mut threads)?;
    }
    for row in &mut threads {
        compact_preview(row, "title", 160);
        compact_preview(row, "first_user_message", 100);
    }
    Ok(threads)
}

fn push_pinned_row(
    row: &rusqlite::Row<'_>,
    section: &str,
    section_idx: Option<usize>,
    position_idx: Option<usize>,
    id_idx: Option<usize>,
    pinned: &mut Vec<(i64, Value)>,
) -> Result<(), String> {
    if let (Some(section_idx), Some(id_idx)) = (section_idx, id_idx) {
        let is_section = match row.get_ref(section_idx).map_err(|_| "bad column")? {
            ValueRef::Text(bytes) => &*String::from_utf8_lossy(bytes) == section,
            _ => false,
        };
        if is_section {
            let position = match position_idx {
                Some(index) => cell_value(row, index)?.as_i64().unwrap_or(i64::MAX),
                None => i64::MAX,
            };
            pinned.push((position, cell_value(row, id_idx)?));
        }
    }
    Ok(())
}

fn scan_delta_rows(
    tx: &rusqlite::Transaction<'_>,
    sql: &str,
    fields: &[&str],
    section: &str,
    has_section: bool,
    old_rows: &[RowDigest],
) -> Result<
    (
        Vec<RowDigest>,
        Vec<Value>,
        Vec<(i64, Value)>,
        Option<HashMap<RowDigest, usize>>,
    ),
    String,
> {
    let section_idx = fields.iter().position(|field| *field == "thread_section_id");
    let position_idx = fields.iter().position(|field| *field == "section_position");
    let id_idx = fields.iter().position(|field| *field == "id");
    let mut digests = Vec::new();
    let mut changed = Vec::new();
    let mut pinned = Vec::new();
    let mut old_index: Option<HashMap<RowDigest, usize>> = None;
    {
        let mut stmt = tx.prepare(sql).map_err(|_| "thread query failed")?;
        let mut rows = stmt.query([]).map_err(|_| "thread query failed")?;
        while let Some(row) = rows.next().map_err(|_| "read failed")? {
            let digest = row_digest_from_cells(&row, fields)?;
            let matched = old_rows
                .get(digests.len())
                .is_some_and(|old| *old == digest);
            if !matched {
                let map = old_index.get_or_insert_with(|| {
                    let mut map = HashMap::with_capacity(old_rows.len());
                    for (index, value) in old_rows.iter().enumerate() {
                        map.insert(*value, index);
                    }
                    map
                });
                if !map.contains_key(&digest) {
                    changed.push(projected_row(&row, fields)?);
                }
            }
            digests.push(digest);
            if has_section {
                push_pinned_row(
                    &row,
                    section,
                    section_idx,
                    position_idx,
                    id_idx,
                    &mut pinned,
                )?;
            }
        }
    }
    Ok((digests, changed, pinned, old_index))
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct DesktopState {
    #[serde(rename = "pinned-thread-ids")]
    pinned: Vec<String>,
    #[serde(rename = "project-order")]
    order: Option<Vec<String>>,
    #[serde(rename = "electron-persisted-atom-state")]
    atoms: DesktopAtoms,
    #[serde(rename = "local-projects", deserialize_with = "ordered_projects")]
    projects: Vec<(String, LocalProject)>,
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct DesktopAtoms {
    #[serde(rename = "app-server-pinned-thread-order-v1")]
    pinned: Option<Vec<String>>,
    #[serde(rename = "unified-sidebar-project-order-v1")]
    order: Vec<String>,
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct LocalProject {
    id: Option<String>,
    name: Option<String>,
    #[serde(rename = "rootPaths")]
    roots: Vec<String>,
}

// Preserve insertion order for local projects not listed in project-order.
// Only deserialize the fields we consume, skipping the rest of the desktop state.
fn ordered_projects<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<(String, LocalProject)>, D::Error> {
    struct Projects;
    impl<'de> serde::de::Visitor<'de> for Projects {
        type Value = Vec<(String, LocalProject)>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("local projects")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            mut map: A,
        ) -> Result<Self::Value, A::Error> {
            let mut entries = Vec::new();
            while let Some(item) = map.next_entry()? {
                entries.push(item);
            }
            Ok(entries)
        }
        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
    }
    d.deserialize_any(Projects)
}

pub fn sidebar(input: &Value) -> Result<Value, String> {
    let file = std::path::Path::new(input["file"].as_str().ok_or("missing desktop index")?);
    let known = input["known"].as_str();
    let delta = input["delta"].as_bool().unwrap_or(false);
    let state = desktop_state(file);
    let mut snapshot = match sidebar_index(input, known, delta) {
        Ok(mut index) => {
            index["threadsLoaded"] = Value::Bool(true);
            index
        }
        Err(_) => {
            serde_json::json!({"threads":[],"projects":[],"archived":[],"threadsLoaded":false})
        }
    };
    let has_section = snapshot["pinned"].is_array();
    snapshot["pinsAuthoritative"] = Value::Bool(has_section);
    if !has_section {
        snapshot["pinned"] = Value::from(state.atoms.pinned.unwrap_or(state.pinned));
    }
    let projects = snapshot["projects"]
        .as_array_mut()
        .ok_or("missing projects")?;
    if projects.is_empty() {
        for (key, p) in &state.projects {
            for root in &p.roots {
                projects.push(serde_json::json!({"id":p.id.as_ref().unwrap_or(key),"name":p.name,"path":root}));
            }
        }
    }
    let order = state.order.unwrap_or(state.atoms.order);
    if !order.is_empty() {
        let normalize = |s: &str| s.replace('\\', "/").to_lowercase();
        let local: HashMap<_, _> = state
            .projects
            .iter()
            .map(|(k, v)| (k.as_str(), v))
            .collect();
        let mut ids = HashMap::new();
        let mut paths = HashMap::new();
        let mut rank = 0;
        for (i, key) in order.iter().enumerate() {
            let id = key.strip_prefix("codex:project:").unwrap_or(key);
            ids.entry(id).or_insert(i);
            if let Some(p) = local.get(id) {
                for root in &p.roots {
                    paths.entry(normalize(root)).or_insert(rank);
                    rank += 1;
                }
            }
        }
        projects.sort_by_cached_key(|p| {
            p["path"]
                .as_str()
                .and_then(|s| paths.get(&normalize(s)))
                .or_else(|| p["id"].as_str().and_then(|id| ids.get(id)))
                .copied()
                .unwrap_or(usize::MAX)
        });
    }
    Ok(snapshot)
}

fn legacy_section_pins(file: &str, section: &str) -> Result<Vec<String>, String> {
    let db = open_index(file)?;
    let columns = table_columns(&db, "threads")?;
    if !has_column(&columns, "id")
        || !has_column(&columns, "archived")
        || !has_column(&columns, "thread_section_id")
        || has_column(&columns, "section_position")
    {
        return Err("pin fallback unavailable".into());
    }
    let order = match (
        has_column(&columns, "recency_at_ms"),
        has_column(&columns, "updated_at_ms"),
    ) {
        (true, true) => "COALESCE(recency_at_ms,updated_at_ms)",
        (true, false) => "recency_at_ms",
        (false, true) => "updated_at_ms",
        _ => "id",
    };
    let sql = format!(
        "SELECT id FROM threads WHERE archived=0 AND thread_section_id=?1 ORDER BY {order} DESC"
    );
    let mut stmt = db.prepare(&sql).map_err(|_| "pin lookup failed")?;
    let rows = stmt.query_map([section], |row| row.get::<_, String>(0))
        .map_err(|_| "pin lookup failed")?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|_| "pin lookup failed".into())
}

// Pins use the sidebar section table when present. A legacy schema with
// thread_section_id but no section_position falls back to the sidebar's
// recency ordering before the desktop global-state pinned list.
pub fn sidebar_pins(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing desktop index")?;
    let section = input["sectionId"].as_str().ok_or("missing pin section")?;
    match pinned(input) {
        Ok(pinned) => Ok(pinned),
        Err(_) => {
            if let Ok(pins) = legacy_section_pins(file, section) {
                return Ok(Value::from(pins));
            }
            let state = desktop_state(std::path::Path::new(file));
            Ok(Value::from(state.atoms.pinned.unwrap_or(state.pinned)))
        }
    }
}

fn sidebar_index(input: &Value, known: Option<&str>, delta: bool) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing desktop index")?;
    let mut db = open_index(file)?;
    let section = input["sectionId"].as_str().ok_or("missing pin section")?;
    // The active and archived sets must reflect the same WAL snapshot.
    let tx = db.transaction().map_err(|_| "index busy")?;
    let columns = table_columns(&tx, "threads")?;
    if !has_column(&columns, "id") || !has_column(&columns, "archived") {
        return Err("unsupported threads table".into());
    }
    let fields: Vec<_> = ARCHIVED_FIELDS
        .iter()
        .copied()
        .chain([
            "recency_at_ms",
            "is_pinned",
            "section_position",
            "thread_section_id",
            "has_user_event",
            "first_user_message",
            "tokens_used",
        ])
        .filter(|field| has_column(&columns, field))
        .collect();
    let order = match (
        has_column(&columns, "recency_at_ms"),
        has_column(&columns, "updated_at_ms"),
    ) {
        (true, true) => "COALESCE(recency_at_ms,updated_at_ms)",
        (true, false) => "recency_at_ms",
        (false, true) => "updated_at_ms",
        _ => "id",
    };
    let sql = format!(
        "SELECT {} FROM threads WHERE archived=0 ORDER BY {order} DESC",
        fields.join(",")
    );
    let has_section = has_column(&columns, "thread_section_id");
    let baseline = if delta {
        known.and_then(|known| baseline_lookup(file, known))
    } else {
        None
    };
    let threads: Vec<Value>;
    let mut pinned_rows: Vec<(i64, Value)> = Vec::new();
    let stamp: String;
    let mut unchanged = false;
    let mut threads_delta = false;
    let mut threads_order: Option<Vec<i64>> = None;
    let mut baseline_rows: Option<Vec<RowDigest>> = None;
    if let Some(old_rows) = baseline {
        let (current_rows, changed_rows, pinned, old_index) =
            scan_delta_rows(&tx, &sql, &fields, section, has_section, &old_rows)?;
        pinned_rows = pinned;
        unchanged = current_rows.len() == old_rows.len()
            && current_rows
                .iter()
                .zip(old_rows.iter())
                .all(|(left, right)| left == right);
        stamp = sequence_stamp(&current_rows);
        if unchanged {
            threads = Vec::new();
        } else {
            // Non-negative refs index the cached previous rows; negative
            // refs (-1 - n) index changed_rows[n].
            let old_index = old_index.unwrap_or_else(|| {
                let mut map = HashMap::with_capacity(old_rows.len());
                for (index, digest) in old_rows.iter().enumerate() {
                    map.insert(*digest, index);
                }
                map
            });
            let mut refs = Vec::with_capacity(current_rows.len());
            let mut changed_index = 0usize;
            for digest in &current_rows {
                if let Some(index) = old_index.get(digest) {
                    refs.push(*index as i64);
                } else {
                    refs.push(-(changed_index as i64) - 1);
                    changed_index += 1;
                }
            }
            threads = changed_rows;
            threads_delta = true;
            threads_order = Some(refs);
        }
        baseline_rows = Some(current_rows);
    } else {
        let rows = collect_threads(&tx, &sql, &fields)?;
        let mut digests = Vec::with_capacity(rows.len());
        for row in &rows {
            digests.push(row_digest_from_value(&fields, row));
        }
        stamp = sequence_stamp(&digests);
        if has_section {
            pinned_rows = pinned_rows_from_threads(&rows, section);
        }
        threads = rows;
        if delta {
            baseline_rows = Some(digests);
        }
    }
    let archived = tx
        .prepare("SELECT id FROM threads WHERE archived=1")
        .map_err(|_| "archive query failed")?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "archive query failed")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "archive query failed")?;
    let mut projects = Vec::new();
    if let Ok(mut stmt) = tx.prepare("SELECT p.id,p.name,p.position,r.path FROM projects p JOIN project_roots r ON p.id=r.project_id ORDER BY p.position,r.position") {
        let mut rows = stmt.query([]).map_err(|_| "project query failed")?;
        collect_rows(&mut rows, &["id","name","position","path"], &mut projects)?;
    }
    drop(tx);
    if delta && !unchanged {
        if let Some(rows) = baseline_rows {
            baseline_store(file, stamp.clone(), rows);
        }
    }
    let mut out = Map::new();
    if has_section {
        let mut pins = pinned_rows;
        pins.sort_by_key(|(position, _)| *position);
        out.insert(
            "pinned".into(),
            Value::Array(pins.into_iter().map(|(_, id)| id).collect()),
        );
    }
    out.insert("threads".into(), Value::Array(threads));
    out.insert("projects".into(), Value::Array(projects));
    out.insert("archived".into(), Value::from(archived));
    out.insert("stamp".into(), Value::String(stamp));
    out.insert("threadsUnchanged".into(), Value::Bool(unchanged));
    if threads_delta {
        out.insert("threadsDelta".into(), Value::Bool(true));
        if let Some(refs) = threads_order {
            out.insert(
                "threadsOrder".into(),
                Value::Array(refs.into_iter().map(Value::from).collect()),
            );
        }
    }
    Ok(Value::Object(out))
}

pub fn sections(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing desktop index")?;
    let db = open_index(file)?;
    // The prepare itself rejects a missing table or column; a separate
    // PRAGMA probe would only repeat that check.
    let mut stmt = db
        .prepare("SELECT id,name FROM thread_sections ORDER BY name")
        .map_err(|_| "query failed")?;
    let columns = ["id", "name"];
    let mut rows = Vec::new();
    let mut cursor = stmt.query([]).map_err(|_| "query failed")?;
    collect_rows(&mut cursor, &columns, &mut rows)?;
    Ok(Value::Array(rows))
}

const THREAD_FIELDS: &[&str] = &[
    "id",
    "model",
    "reasoning_effort",
    "rollout_path",
    "source",
    "thread_source",
    "archived",
];

const THREAD_BATCH: usize = 512;

pub fn threads(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing desktop index")?;
    let ids = input["ids"].as_array().ok_or("missing thread ids")?;
    let mut requested = Vec::with_capacity(ids.len());
    for id in ids {
        requested.push(id.as_str().ok_or("invalid thread id")?);
    }
    requested.sort_unstable();
    requested.dedup();
    let db = open_index(file)?;
    let existing = table_columns(&db, "threads")?;
    if existing.is_empty() {
        return Err("missing threads table".into());
    }
    if !has_column(&existing, "id") {
        return Err("unsupported threads table".into());
    }
    // Usage lookups only need the path, never the embedded spawn prompt.
    let projection = if input["pathsOnly"] == true {
        &["id", "rollout_path"][..]
    } else {
        THREAD_FIELDS
    };
    let fields: Vec<&str> = projection
        .iter()
        .copied()
        .filter(|field| has_column(&existing, field))
        .collect();
    let mut rows = Vec::new();
    // Full chunks share one prepared statement (same placeholder count);
    // only a differently sized tail batch prepares its own.
    let mut prepared_len = 0usize;
    let mut prepared: Option<rusqlite::Statement<'_>> = None;
    for batch in requested.chunks(THREAD_BATCH) {
        if prepared_len != batch.len() {
            let placeholders = vec!["?"; batch.len()].join(",");
            let sql = format!(
                "SELECT {} FROM threads WHERE id IN ({placeholders})",
                fields.join(",")
            );
            prepared = Some(db.prepare(&sql).map_err(|_| "query failed")?);
            prepared_len = batch.len();
        }
        let Some(stmt) = prepared.as_mut() else {
            return Err("query failed".into());
        };
        let mut cursor = stmt
            .query(rusqlite::params_from_iter(batch.iter().copied()))
            .map_err(|_| "query failed")?;
        collect_rows(&mut cursor, &fields, &mut rows)?;
    }
    Ok(Value::Array(rows))
}

const RELATION_FIELDS: &[&str] = &[
    "id",
    "source",
    "rollout_path",
    "agent_nickname",
    "name",
    "title",
];

fn nullish<'a>(object: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
}

fn relation_parent_id(source: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(source).ok()?;
    let root = parsed.as_object()?;
    let agent = nullish(root, &["subagent", "subAgent"])?.as_object()?;
    let spawn = nullish(agent, &["thread_spawn", "threadSpawn"])?.as_object()?;
    let text = nullish(spawn, &["parent_thread_id", "parentThreadId"])?.as_str()?;
    let stripped: String = text
        .chars()
        .filter(|c| !('\u{0}'..='\u{1f}').contains(c))
        .collect();
    let trimmed = stripped.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()));
    if trimmed.is_empty() {
        return None;
    }
    // Mirror JS slice(0, 256), which counts UTF-16 code units.
    let mut units = 0usize;
    let mut end = 0usize;
    for c in trimmed.chars() {
        let width = c.len_utf16();
        if units + width > 256 {
            break;
        }
        units += width;
        end += c.len_utf8();
    }
    Some(trimmed[..end].to_owned())
}

fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn relation_name(row: &rusqlite::Row<'_>) -> Result<Value, String> {
    for index in [3, 4, 5] {
        let value = cell_value(row, index)?;
        if json_truthy(&value) {
            return Ok(value);
        }
    }
    Ok(Value::String("子代理".into()))
}

fn hash_part(context: &mut Context, tag: u8, bytes: &[u8]) {
    context.update(&[tag]);
    context.update(&(bytes.len() as u64).to_le_bytes());
    context.update(bytes);
}

fn hash_cell(context: &mut Context, value: ValueRef<'_>) {
    match value {
        ValueRef::Null => hash_part(context, 0, &[]),
        ValueRef::Integer(number) => hash_part(context, 1, &number.to_le_bytes()),
        ValueRef::Real(number) => hash_part(context, 2, &number.to_bits().to_le_bytes()),
        ValueRef::Text(bytes) => hash_part(context, 3, bytes),
        ValueRef::Blob(bytes) => hash_part(context, 4, bytes),
    }
}

// Discover Codex subagent relations from the desktop index. Hash the same
// six-column projection row by row with type/length-framed cell boundaries;
// unchanged polls return only the stamp without parsing source metadata. Only
// changed stamps take a second pass, on the same read-only snapshot, so the
// returned metadata always matches the stamp.
pub fn usage_relations(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing desktop index")?;
    let known = input["known"].as_str();
    let mut db = open_index(file)?;
    let tx = db.transaction().map_err(|_| "relations query failed")?;
    let existing = table_columns(&tx, "threads")?;
    if existing.is_empty() {
        return Err("missing threads table".into());
    }
    let selection = RELATION_FIELDS
        .iter()
        .copied()
        .map(|field| if has_column(&existing, field) { field } else { "NULL" })
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!("SELECT {selection} FROM threads WHERE source LIKE '%subagent%'");
    let mut digest = Context::new(&SHA256);
    {
        let mut stmt = tx.prepare(&sql).map_err(|_| "relations query failed")?;
        let mut rows = stmt.query([]).map_err(|_| "relations query failed")?;
        while let Some(row) = rows.next().map_err(|_| "relations read failed")? {
            for index in 0..RELATION_FIELDS.len() {
                let value = row.get_ref(index).map_err(|_| "relations read failed")?;
                hash_cell(&mut digest, value);
            }
        }
    }
    let stamp = STANDARD.encode(digest.finish().as_ref());
    if known == Some(stamp.as_str()) {
        return Ok(serde_json::json!({"stamp": stamp}));
    }
    let mut children = Vec::new();
    {
        let mut stmt = tx.prepare(&sql).map_err(|_| "relations query failed")?;
        let mut rows = stmt.query([]).map_err(|_| "relations query failed")?;
        while let Some(row) = rows.next().map_err(|_| "relations read failed")? {
            let source = match row.get_ref(1).map_err(|_| "relations read failed")? {
                ValueRef::Text(bytes) => String::from_utf8_lossy(bytes),
                _ => continue,
            };
            let Some(parent) = relation_parent_id(&source) else {
                continue;
            };
            let mut child = Map::new();
            child.insert("threadId".into(), cell_value(row, 0)?);
            child.insert("parentThreadId".into(), Value::String(parent));
            child.insert("name".into(), relation_name(row)?);
            child.insert("agent".into(), Value::String("codex".into()));
            child.insert("file".into(), cell_value(row, 2)?);
            children.push(Value::Object(child));
        }
    }
    Ok(serde_json::json!({"stamp": stamp, "children": children}))
}

fn unread_string_ids(value: &Value) -> Vec<Value> {
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut ids = Vec::new();
    for item in items {
        if let Value::String(id) = item {
            if seen.insert(id.as_str()) {
                ids.push(Value::String(id.clone()));
            }
        }
    }
    ids
}

// Mirror desktopUnreadThreads() in threadReadState.ts: account and host
// keys are opaque, so only an unambiguous single local scope is usable.
// Returns just the deduped local ids; the rest of the desktop state (and
// every account/host key) stays in Rust. A missing file or bad JSON is
// Err, never an empty list. json_truthy mirrors the JS truthiness checks
// for the v1 presence test and the unreadByIdentity guard.
pub fn desktop_unread(input: &Value) -> Result<Value, String> {
    #[derive(serde::Deserialize)]
    struct UnreadState {
        #[serde(rename = "electron-thread-read-state-v1", default)]
        read_state: Value,
        #[serde(rename = "unread-thread-ids-by-host-v1", default)]
        unread_ids: Value,
    }
    let file = input["file"].as_str().ok_or("bad file")?;
    let text = std::fs::read_to_string(file).map_err(|_| "read failed".to_string())?;
    if !text.trim_start().starts_with('{') {
        return Err("read failed".into());
    }
    let state: UnreadState = serde_json::from_str(&text).map_err(|_| "read failed".to_string())?;
    let empty = || Ok(Value::Array(Vec::new()));
    let read_state = &state.read_state;
    if json_truthy(read_state) {
        if read_state.get("version").and_then(|value| value.as_f64()) != Some(1.0) {
            return empty();
        }
        let Some(by_identity) = read_state
            .get("unreadByIdentity")
            .and_then(Value::as_object)
        else {
            return empty();
        };
        if by_identity.len() != 1 {
            return empty();
        }
        let Some(identity) = by_identity.values().next().and_then(Value::as_object) else {
            return empty();
        };
        let mut local: Option<&Value> = None;
        let mut local_hosts = 0usize;
        for (host, value) in identity {
            if host.starts_with("local:") {
                local_hosts += 1;
                local = Some(value);
            }
        }
        if local_hosts != 1 {
            return empty();
        }
        return Ok(Value::Array(local.map(unread_string_ids).unwrap_or_default()));
    }
    let legacy = state.unread_ids.get("local");
    Ok(Value::Array(match legacy {
        Some(value) => unread_string_ids(value),
        None => Vec::new(),
    }))
}
