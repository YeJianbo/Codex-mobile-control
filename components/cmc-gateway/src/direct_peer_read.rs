//! Direct read responses for the auto-continue and peer-history GET routes.
//!
//! Authorization and request validation still run in the Node handler before
//! it returns the private permit. Every SQLite read and JSON serialization in
//! this module runs inside the gateway's blocking worker.

#[allow(dead_code)]
#[path = "peer_history_rows.rs"]
mod peer_history_rows;
#[allow(dead_code)]
#[path = "peer_history_view.rs"]
mod peer_history_view;
#[allow(dead_code)]
#[path = "peer_preview.rs"]
mod peer_preview;
#[allow(dead_code)]
#[path = "task_peers.rs"]
mod task_peers;
#[allow(dead_code)]
#[path = "huddle_conversation_view.rs"]
mod text_view;

use rusqlite::{params, types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Number, Value};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const GEMINI_REMOTE_PREFIX: &str = "gemini-remote:";

// Keep in sync with peer_history_rows::LOCAL_COLUMNS and the migration
// defaults for older peer_messages tables.
const LOCAL_FIELDS: &[&str] = &[
    "id",
    "roundId",
    "senderTaskId",
    "senderChildId",
    "targetTaskId",
    "targetChildId",
    "replyTo",
    "parentId",
    "projectPath",
    "grantId",
    "text",
    "depth",
    "state",
    "error",
    "createdAt",
    "deliveredAt",
    "completedAt",
    "resultState",
    "resultError",
    "guide",
    "deliveryMode",
    "readAt",
    "kind",
    "expiresAt",
    "injectedAt",
    "repliedAt",
    "repliedBy",
    "replacedBy",
    "processedAt",
    "processedBy",
];

const WORKFLOW_PEER_FIELDS: &[&str] = &[
    "id",
    "senderTaskId",
    "targetTaskId",
    "parentId",
    "text",
    "createdAt",
    "kind",
    "replyTo",
    "repliedAt",
    "processedAt",
    "expiresAt",
    "state",
    "deliveredAt",
];

pub struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
}

pub enum Request {
    AutoContinue(String),
    Workflow(String),
    Grant { id: String, limit: i64 },
}

pub fn read(file: &str, request: Request) -> Result<Reply, ()> {
    match request {
        Request::AutoContinue(thread_id) => auto_continue(file, &thread_id),
        Request::Workflow(run_id) => workflow_messages(file, &run_id),
        Request::Grant { id, limit } => grant_messages(file, &id, limit),
    }
}

fn json_reply(status: u16, value: &Value) -> Result<Reply, ()> {
    let body = serde_json::to_vec(value).map_err(|_| ())?;
    Ok(Reply { status, body })
}

fn error_reply(status: u16, message: &str) -> Result<Reply, ()> {
    json_reply(status, &json!({ "error": message }))
}

fn disabled_continue() -> Result<Reply, ()> {
    json_reply(200, &json!({ "enabled": false, "until": 0 }))
}

fn missing_grant() -> Result<Reply, ()> {
    error_reply(400, "找不到通信授权")
}

fn empty_messages() -> Result<Reply, ()> {
    json_reply(200, &json!({ "messages": [] }))
}

fn open_readonly(file: &str) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| error.to_string())?;
    db.busy_timeout(Duration::from_millis(100))
        .map_err(|error| error.to_string())?;
    Ok(db)
}

fn table_exists(db: &Connection, table: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get::<_, i64>(0),
    )
    .map(|value| value != 0)
    .map_err(|error| error.to_string())
}

fn table_columns(db: &Connection, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = db
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|error| error.to_string())?;
    let mut rows = stmt.query([]).map_err(|error| error.to_string())?;
    let mut columns = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        columns.push(row.get::<_, String>(1).map_err(|error| error.to_string())?);
    }
    Ok(columns)
}

fn has_column(columns: &[String], name: &str) -> bool {
    columns.iter().any(|column| column == name)
}

fn cell_value(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Value> {
    match row.get_ref(index)? {
        ValueRef::Null => Ok(Value::Null),
        ValueRef::Integer(value) => Ok(Value::from(value)),
        ValueRef::Real(value) => Number::from_f64(value)
            .map(Value::Number)
            .ok_or(rusqlite::Error::InvalidQuery),
        ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(text) => Ok(Value::String(text.to_owned())),
            Err(_) => Err(rusqlite::Error::InvalidQuery),
        },
        ValueRef::Blob(_) => Err(rusqlite::Error::InvalidQuery),
    }
}

fn collect_objects<P: rusqlite::Params>(
    stmt: &mut rusqlite::Statement<'_>,
    params: P,
) -> rusqlite::Result<Vec<Map<String, Value>>> {
    let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut cursor = stmt.query(params)?;
    let mut rows = Vec::new();
    while let Some(row) = cursor.next()? {
        let mut object = Map::with_capacity(columns.len());
        for (index, name) in columns.iter().enumerate() {
            object.insert(name.clone(), cell_value(row, index)?);
        }
        rows.push(object);
    }
    Ok(rows)
}

fn auto_continue(file: &str, thread_id: &str) -> Result<Reply, ()> {
    if !std::path::Path::new(file).exists() {
        return disabled_continue();
    }
    let db = match open_readonly(file) {
        Ok(db) => db,
        Err(error) => return error_reply(400, &error),
    };
    match table_exists(&db, "agent_sessions") {
        Ok(true) => {}
        Ok(false) => return disabled_continue(),
        Err(error) => return error_reply(400, &error),
    }
    let payload = match db
        .query_row(
            "SELECT payload FROM agent_sessions WHERE id=?1",
            [thread_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
    {
        Ok(Some(payload)) => payload,
        Ok(None) => None,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    let Some(payload) = payload else {
        return disabled_continue();
    };
    let meta: Value = match serde_json::from_str(&payload) {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    let Some(until) = meta
        .get("autoContinue")
        .and_then(Value::as_object)
        .and_then(|object| object.get("until"))
        .and_then(Value::as_number)
    else {
        return disabled_continue();
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as f64)
        .unwrap_or(0.0);
    if until.as_f64().is_some_and(|value| value > now) {
        return json_reply(
            200,
            &json!({
                "enabled": true,
                "until": Value::Number((*until).clone())
            }),
        );
    }
    disabled_continue()
}

fn workflow_messages(file: &str, run_id: &str) -> Result<Reply, ()> {
    if !std::path::Path::new(file).exists() {
        return empty_messages();
    }
    let db = match open_readonly(file) {
        Ok(db) => db,
        Err(error) => return error_reply(400, &error),
    };
    let has_peer = match table_exists(&db, "peer_messages") {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error),
    };
    let has_tasks = match table_exists(&db, "tasks") {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error),
    };
    if !has_peer || !has_tasks {
        return empty_messages();
    }
    let peer_columns = match table_columns(&db, "peer_messages") {
        Ok(columns) => columns,
        Err(error) => return error_reply(400, &error),
    };
    let task_columns = match table_columns(&db, "tasks") {
        Ok(columns) => columns,
        Err(error) => return error_reply(400, &error),
    };
    if !has_column(&task_columns, "id")
        || !has_column(&task_columns, "workflowRunId")
        || !has_column(&task_columns, "workflowNodeId")
    {
        return empty_messages();
    }
    if WORKFLOW_PEER_FIELDS
        .iter()
        .all(|field| has_column(&peer_columns, field))
    {
        let input = json!({ "op": "workflowHistory", "id": run_id, "limit": 64 });
        let value = match peer_history_rows::timeline(&db, &input) {
            Ok(value) => value,
            Err(error) => return error_reply(400, &error.to_string()),
        };
        let messages = value.get("rows").cloned().unwrap_or_else(|| json!([]));
        return json_reply(200, &json!({ "messages": messages }));
    }
    for field in [
        "id",
        "senderTaskId",
        "targetTaskId",
        "parentId",
        "text",
        "createdAt",
        "state",
        "deliveredAt",
    ] {
        if !has_column(&peer_columns, field) {
            return error_reply(400, &format!("no such column: m.{field}"));
        }
    }
    let kind = if has_column(&peer_columns, "kind") {
        "m.kind"
    } else {
        "'tell'"
    };
    let reply_to = if has_column(&peer_columns, "replyTo") {
        "m.replyTo"
    } else {
        "NULL"
    };
    let replied = if has_column(&peer_columns, "repliedAt") {
        "m.repliedAt"
    } else {
        "NULL"
    };
    let processed = if has_column(&peer_columns, "processedAt") {
        "m.processedAt"
    } else {
        "NULL"
    };
    let expires = if has_column(&peer_columns, "expiresAt") {
        "m.expiresAt"
    } else {
        "NULL"
    };
    let state = format!(
        "CASE WHEN {replied} IS NOT NULL THEN 'replied' \
         WHEN {processed} IS NOT NULL THEN 'processed' \
         WHEN {kind}='ask' AND julianday({expires})<=julianday('now') THEN 'expired' \
         ELSE m.state END"
    );
    let sql = format!(
        "SELECT m.id AS id, s.workflowNodeId AS \"from\", t.workflowNodeId AS \"to\", \
         m.text AS text, m.createdAt AS createdAt, {kind} AS kind, \
         {reply_to} AS replyTo, {state} AS state \
         FROM peer_messages m JOIN tasks s ON s.id=m.senderTaskId \
         JOIN tasks t ON t.id=m.targetTaskId \
         WHERE m.parentId GLOB 'workflow-run:*' \
         AND m.parentId='workflow-run:'||?1 AND s.workflowRunId=?1 \
         AND t.workflowRunId=s.workflowRunId \
         AND s.workflowNodeId IS NOT NULL AND t.workflowNodeId IS NOT NULL \
         AND m.deliveredAt IS NOT NULL AND m.state!='failed' \
         ORDER BY m.rowid LIMIT ?2"
    );
    let mut stmt = match db.prepare(&sql) {
        Ok(stmt) => stmt,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    let mut rows = match collect_objects(&mut stmt, params![run_id, 64i64]) {
        Ok(rows) => rows,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    for row in &mut rows {
        if row.get("replyTo").is_some_and(|value| value.is_null()) {
            row.remove("replyTo");
        }
    }
    let messages: Vec<Value> = rows.into_iter().map(Value::Object).collect();
    json_reply(200, &json!({ "messages": messages }))
}

fn derived_from_command(raw: Option<&str>) -> Option<String> {
    let raw = raw.filter(|value| !value.is_empty())?;
    let command = match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => map
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        Ok(_) => String::new(),
        Err(_) => raw.to_owned(),
    };
    if command.is_empty() {
        return None;
    }
    let derived = text_view::derive_task_name(&command, 80);
    (!derived.is_empty()).then_some(derived)
}

fn grant_label(name: Option<&str>, model: &str, command: Option<&str>) -> Option<String> {
    if let Some(cleaned) = text_view::clean_task_display_name(name) {
        return Some(cleaned);
    }
    if let Some(derived) = derived_from_command(command) {
        return Some(derived);
    }
    let fallback = name.filter(|value| !value.is_empty()).unwrap_or(model);
    if let Some(cleaned) = text_view::clean_task_display_name(Some(fallback)) {
        return Some(cleaned);
    }
    (!fallback.is_empty()).then(|| fallback.to_owned())
}

fn grant_label_map(
    db: &Connection,
    rows: &[Map<String, Value>],
    has_tasks: bool,
    task_columns: &[String],
    has_rounds: bool,
    round_columns: &[String],
) -> Result<HashMap<String, String>, String> {
    let mut labels = HashMap::new();
    if !has_tasks || !has_column(task_columns, "id") {
        return Ok(labels);
    }
    let mut ids: HashSet<&str> = HashSet::new();
    for row in rows {
        for field in ["senderTaskId", "targetTaskId"] {
            if let Some(id) = row.get(field).and_then(Value::as_str) {
                ids.insert(id);
            }
        }
    }
    if ids.is_empty() {
        return Ok(labels);
    }
    let ids_value: Vec<String> = ids.into_iter().map(str::to_owned).collect();
    let name = if has_column(task_columns, "name") {
        "name"
    } else {
        "NULL"
    };
    let model = if has_column(task_columns, "model") {
        "model"
    } else {
        "''"
    };
    let command = if has_rounds
        && has_column(round_columns, "taskId")
        && has_column(round_columns, "dispatchCommand")
    {
        "(SELECT dispatchCommand FROM rounds WHERE taskId=tasks.id ORDER BY rowid LIMIT 1)"
    } else {
        "NULL"
    };
    let sql = format!(
        "SELECT id, {name} AS name, {model} AS model, {command} AS command \
         FROM tasks WHERE id IN (SELECT value FROM json_each(?))"
    );
    let mut stmt = db.prepare(&sql).map_err(|error| error.to_string())?;
    let labels_rows = collect_objects(&mut stmt, params![json!(ids_value).to_string()])
        .map_err(|error| error.to_string())?;
    for row in labels_rows {
        let Some(id) = row.get("id").and_then(Value::as_str) else {
            continue;
        };
        let name = row.get("name").and_then(Value::as_str);
        let model = row.get("model").and_then(Value::as_str).unwrap_or_default();
        let command = row.get("command").and_then(Value::as_str);
        if let Some(label) = grant_label(name, model, command) {
            labels.insert(id.to_owned(), label);
        }
    }
    Ok(labels)
}

fn grant_messages(file: &str, grant_id: &str, limit: i64) -> Result<Reply, ()> {
    if !std::path::Path::new(file).exists() {
        return missing_grant();
    }
    let db = match open_readonly(file) {
        Ok(db) => db,
        Err(error) => return error_reply(400, &error),
    };
    let has_grants = match table_exists(&db, "peer_grants") {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error),
    };
    if !has_grants {
        return missing_grant();
    }
    let exists = match db.query_row(
        "SELECT EXISTS(SELECT 1 FROM peer_grants WHERE id=?1)",
        [grant_id],
        |row| row.get::<_, i64>(0),
    ) {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    if exists == 0 {
        return missing_grant();
    }
    let has_peer = match table_exists(&db, "peer_messages") {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error),
    };
    if !has_peer {
        return empty_messages();
    }
    let peer_columns = match table_columns(&db, "peer_messages") {
        Ok(columns) => columns,
        Err(error) => return error_reply(400, &error),
    };
    if !has_column(&peer_columns, "grantId") {
        return empty_messages();
    }
    let has_tasks = match table_exists(&db, "tasks") {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error),
    };
    let task_columns = if has_tasks {
        match table_columns(&db, "tasks") {
            Ok(columns) => columns,
            Err(error) => return error_reply(400, &error),
        }
    } else {
        Vec::new()
    };
    let has_rounds = match table_exists(&db, "rounds") {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error),
    };
    let round_columns = if has_rounds {
        match table_columns(&db, "rounds") {
            Ok(columns) => columns,
            Err(error) => return error_reply(400, &error),
        }
    } else {
        Vec::new()
    };
    let local_complete = LOCAL_FIELDS
        .iter()
        .all(|field| has_column(&peer_columns, field));
    let label_complete = has_tasks
        && ["id", "name", "model"]
            .iter()
            .all(|field| has_column(&task_columns, field))
        && has_rounds
        && has_column(&round_columns, "taskId")
        && has_column(&round_columns, "dispatchCommand");
    if local_complete && label_complete {
        let input = json!({
            "op": "grantHistory",
            "id": grant_id,
            "limit": limit,
            "project": true,
            "prefix": GEMINI_REMOTE_PREFIX,
        });
        let value = match peer_history_rows::timeline(&db, &input) {
            Ok(value) => value,
            Err(error) => return error_reply(400, &error.to_string()),
        };
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            return error_reply(400, error);
        }
        return json_reply(200, &value);
    }
    for field in [
        "id",
        "senderTaskId",
        "targetTaskId",
        "text",
        "createdAt",
        "state",
        "grantId",
    ] {
        if !has_column(&peer_columns, field) {
            return error_reply(400, &format!("no such column: {field}"));
        }
    }
    let select: Vec<String> = LOCAL_FIELDS
        .iter()
        .map(|field| {
            if has_column(&peer_columns, field) {
                format!("m.{field} AS {field}")
            } else {
                match *field {
                    "kind" => "'tell' AS kind".to_owned(),
                    "deliveryMode" => "'followup' AS deliveryMode".to_owned(),
                    _ => format!("NULL AS {field}"),
                }
            }
        })
        .collect();
    let sql = format!(
        "SELECT {} FROM peer_messages m WHERE m.grantId=?1 \
         ORDER BY m.createdAt DESC LIMIT ?2",
        select.join(", ")
    );
    let mut stmt = match db.prepare(&sql) {
        Ok(stmt) => stmt,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    let rows = match collect_objects(&mut stmt, params![grant_id, limit.clamp(1, 100)]) {
        Ok(rows) => rows,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    let labels = match grant_label_map(
        &db,
        &rows,
        has_tasks,
        &task_columns,
        has_rounds,
        &round_columns,
    ) {
        Ok(labels) => labels,
        Err(error) => return error_reply(400, &error),
    };
    let now: String = match db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
        row.get(0)
    }) {
        Ok(value) => value,
        Err(error) => return error_reply(400, &error.to_string()),
    };
    let values: Vec<Value> = rows.into_iter().map(Value::Object).collect();
    let messages =
        peer_history_view::project_grant_messages(&values, &labels, &now, GEMINI_REMOTE_PREFIX);
    json_reply(200, &json!({ "messages": messages }))
}
