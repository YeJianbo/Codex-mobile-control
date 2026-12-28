use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::time::Duration;

// Read only the requested page. The revision and rows must come from the
// same WAL snapshot, even when a different process marks a thread as read.
pub fn run(
    input: &Value,
    op: &str,
    mut emit: Option<&mut dyn FnMut(Value) -> Result<(), String>>,
) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing state database")?;
    match input.get("action").and_then(Value::as_str) {
        Some("refresh_approval") => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .ok_or("missing approval id")?;
            let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| e.to_string())?;
            db.busy_timeout(Duration::from_millis(500))
                .map_err(|e| e.to_string())?;
            let row = db
                .query_row(
                    "SELECT id,rpc_id,method,thread_id,turn_id,item_id,approval_id,approval_type,title,detail,status,created_at,resolved_at FROM approvals WHERE id=?1",
                    [id],
                    |r| {
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "rpc_id": r.get::<_, String>(1)?,
                            "method": r.get::<_, String>(2)?,
                            "thread_id": r.get::<_, String>(3)?,
                            "turn_id": r.get::<_, Option<String>>(4)?,
                            "item_id": r.get::<_, Option<String>>(5)?,
                            "approval_id": r.get::<_, Option<String>>(6)?,
                            "approval_type": r.get::<_, String>(7)?,
                            "title": r.get::<_, String>(8)?,
                            "detail": r.get::<_, Option<String>>(9)?,
                            "status": r.get::<_, String>(10)?,
                            "created_at": r.get::<_, String>(11)?,
                            "resolved_at": r.get::<_, Option<String>>(12)?,
                        }))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?;
            return Ok(json!({"row": row}));
        }
        Some("host_cursor") => {
            let scope = input
                .get("scope")
                .and_then(Value::as_str)
                .ok_or("missing cursor scope")?;
            let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| e.to_string())?;
            db.busy_timeout(Duration::from_millis(500))
                .map_err(|e| e.to_string())?;
            let row = db
                .query_row(
                    "SELECT scope,host_id,seq FROM host_event_cursors WHERE scope=?1",
                    [scope],
                    |r| {
                        Ok(json!({
                            "scope": r.get::<_, String>(0)?,
                            "hostId": r.get::<_, String>(1)?,
                            "seq": r.get::<_, i64>(2)?,
                        }))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?;
            return Ok(json!({"row": row}));
        }
        Some("is_archived") => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .ok_or("missing thread id")?;
            let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| e.to_string())?;
            db.busy_timeout(Duration::from_millis(500))
                .map_err(|e| e.to_string())?;
            let found: Option<i64> = db
                .query_row(
                    "SELECT 1 FROM archived_threads WHERE id=?1 LIMIT 1",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            return Ok(json!({"archived": found.is_some()}));
        }
        _ => {}
    }
    let (history, local_threads) = match input.get("action") {
        None | Some(Value::Null) => (false, false),
        Some(Value::String(action)) if action.as_str() == "agent_history" => (true, false),
        Some(Value::String(action)) if action.as_str() == "local_threads" => (false, true),
        Some(_) => return Err("invalid sidebar action".into()),
    };
    let ids: &[Value] = match input.get("ids").and_then(Value::as_array) {
        Some(values) => values.as_slice(),
        None if local_threads => &[],
        None => return Err("missing ids".into()),
    };
    if ids.iter().any(|id| !id.is_string()) {
        return Err("invalid sidebar ids".into());
    }
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(500))
        .map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let mut result = if history {
        // Distinguishes this lookup from the read-state page so callers can
        // reject a reader that ignored the action instead of reading no rows.
        json!({"action":"agent_history"})
    } else if local_threads {
        json!({"action":"local_threads","revision": tx.query_row("SELECT revision FROM agent_sessions_revision WHERE id=1", [], |r| r.get::<_, i64>(0)).unwrap_or(0)})
    } else {
        let revision: i64 = tx
            .query_row(
                if op != "sidebar_state" {
                    "SELECT revision FROM agent_sessions_revision WHERE id=1"
                } else {
                    "SELECT revision FROM thread_read_revision WHERE id=1"
                },
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        json!({"revision":revision})
    };
    let mut rows = Vec::new();
    let mut aliases: Vec<Value> = Vec::new();
    if local_threads {
        aliases = read_local_threads(&tx, ids, &mut emit, &mut rows)?;
    } else {
        for page in ids.chunks(2048) {
            let keys = serde_json::to_string(page).map_err(|e| e.to_string())?;
            let part = read(&tx, &keys, op, history).map_err(|e| e.to_string())?;
            if let Some(push) = emit.as_mut() {
                for row in part {
                    push(row)?;
                }
            } else {
                rows.extend(part);
            }
        }
    }
    result["rows"] = Value::Array(rows);
    if local_threads {
        result["aliases"] = Value::Array(aliases);
    }
    Ok(result)
}

fn local_thread_cell(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => Value::from(value),
        ValueRef::Real(value) => {
            serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
        }
        ValueRef::Text(value) | ValueRef::Blob(value) => {
            Value::String(String::from_utf8_lossy(value).into_owned())
        }
    }
}

// An empty ID list selects all visible threads. Resolve ZCode aliases in the
// same transaction so a concurrent update cannot mix two snapshots.
fn read_local_threads(
    tx: &Transaction<'_>,
    ids: &[Value],
    emit: &mut Option<&mut dyn FnMut(Value) -> Result<(), String>>,
    rows: &mut Vec<Value>,
) -> Result<Vec<Value>, String> {
    const VISIBLE: &str = "SELECT t.id,t.project_path,t.title,t.status,t.created_at,t.updated_at FROM threads t WHERE NOT EXISTS (SELECT 1 FROM hidden_threads h WHERE h.id=t.id) AND NOT EXISTS (SELECT 1 FROM archived_threads a WHERE a.id=t.id)";
    let mut aliases: Vec<Value> = Vec::new();
    let pages: Vec<&[Value]> = if ids.is_empty() {
        vec![&[]]
    } else {
        ids.chunks(2048).collect()
    };
    for page in pages {
        let list_all = ids.is_empty();
        let sql = if list_all {
            VISIBLE.to_string()
        } else {
            format!("{VISIBLE} AND t.id IN (SELECT value FROM json_each(?1))")
        };
        let mut stmt = tx.prepare(&sql).map_err(|e| e.to_string())?;
        let keys = if list_all {
            None
        } else {
            Some(serde_json::to_string(page).map_err(|e| e.to_string())?)
        };
        let mut cursor = match &keys {
            Some(keys) => stmt.query([keys.as_str()]).map_err(|e| e.to_string())?,
            None => stmt.query(rusqlite::params![]).map_err(|e| e.to_string())?,
        };
        while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
            let id = local_thread_cell(row.get_ref(0).map_err(|e| e.to_string())?);
            let row = json!({
                "id": id,
                "project_path": local_thread_cell(row.get_ref(1).map_err(|e| e.to_string())?),
                "title": local_thread_cell(row.get_ref(2).map_err(|e| e.to_string())?),
                "status": local_thread_cell(row.get_ref(3).map_err(|e| e.to_string())?),
                "created_at": local_thread_cell(row.get_ref(4).map_err(|e| e.to_string())?),
                "updated_at": local_thread_cell(row.get_ref(5).map_err(|e| e.to_string())?),
            });
            match emit.as_mut() {
                Some(push) => push(row)?,
                None => rows.push(row),
            }
        }
        drop(cursor);
        drop(stmt);
        // Aliases come from the requested ids in batch mode (a hidden or
        // missing threads row must not lose its mapping), and from the full
        // zcode agent_sessions enumeration in list mode (mappings whose
        // threads row is not visible still seed the native list merge).
        // CASE WHEN json_valid guards json_extract so one malformed payload
        // yields NULL for that row instead of failing the whole page.
        let alias_sql = if list_all {
            "SELECT id,CASE WHEN json_valid(payload) THEN json_extract(payload,'$.session') END FROM agent_sessions WHERE id LIKE 'zcode-%'".to_string()
        } else {
            "SELECT id,CASE WHEN json_valid(payload) THEN json_extract(payload,'$.session') END FROM agent_sessions WHERE id IN (SELECT value FROM json_each(?1))".to_string()
        };
        let wanted: Vec<String> = if list_all {
            Vec::new()
        } else {
            page.iter()
                .filter_map(Value::as_str)
                .filter(|id| id.starts_with("zcode-"))
                .map(str::to_owned)
                .collect()
        };
        if list_all || !wanted.is_empty() {
            // Best-effort: an older store without agent_sessions must not
            // lose the thread rows already read over the alias lookup.
            let found: Vec<Value> = (|| {
                let mut stmt = tx.prepare(&alias_sql).map_err(|e| e.to_string())?;
                let keys = if list_all {
                    None
                } else {
                    Some(serde_json::to_string(&wanted).map_err(|e| e.to_string())?)
                };
                let mut cursor = match &keys {
                    Some(keys) => stmt.query([keys.as_str()]).map_err(|e| e.to_string())?,
                    None => stmt.query(rusqlite::params![]).map_err(|e| e.to_string())?,
                };
                let mut found = Vec::new();
                while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
                    let id = local_thread_cell(row.get_ref(0).map_err(|e| e.to_string())?);
                    let session = local_thread_cell(row.get_ref(1).map_err(|e| e.to_string())?);
                    if let (Value::String(id), Value::String(session)) = (id, session) {
                        if id.starts_with("zcode-") && !session.is_empty() {
                            found.push(json!([id, session]));
                        }
                    }
                }
                Ok::<_, String>(found)
            })()
            .unwrap_or_default();
            aliases.extend(found);
        }
    }
    Ok(aliases)
}

fn read(tx: &Transaction<'_>, ids: &str, op: &str, history: bool) -> rusqlite::Result<Vec<Value>> {
    let mut rows = Vec::new();
    if history {
        let mut stmt = tx.prepare(
            "SELECT k.value FROM json_each(?1) k
             WHERE EXISTS(SELECT 1 FROM agent_history h WHERE h.thread_id=k.value)",
        )?;
        let mut cursor = stmt.query([ids])?;
        while let Some(r) = cursor.next()? {
            rows.push(Value::String(r.get::<_, String>(0)?));
        }
    } else if op == "task_meta" {
        let mut stmt = tx.prepare(
            "SELECT s.id, json_extract(s.payload,'$.actualModel','$.tokens','$.zcodeSchedule')
            FROM json_each(?1) k JOIN agent_sessions s ON s.id=k.value",
        )?;
        let mut cursor = stmt.query([ids])?;
        while let Some(r) = cursor.next()? {
            let mut fields = serde_json::Map::new();
            let values: Vec<Value> =
                serde_json::from_str(r.get_ref(1)?.as_str()?).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
            for (key, value) in ["actualModel", "tokens", "zcodeSchedule"]
                .into_iter()
                .zip(values)
            {
                if !value.is_null() {
                    fields.insert(key.to_owned(), value);
                }
            }
            rows.push(json!([r.get::<_, String>(0)?, fields]));
        }
    } else if op == "sidebar_meta" {
        let mut stmt = tx.prepare(
            "SELECT s.id,json_extract(s.payload,'$.session'),json_extract(s.payload,'$.transport'),
             json_extract(s.payload,'$.actualModel'),json_extract(s.payload,'$.model'),
             json_extract(s.payload,'$.effort'),
             CAST(CASE WHEN json_type(s.payload,'$.tokens.total') IN ('integer','real')
                  THEN json_extract(s.payload,'$.tokens.total') END AS REAL)
             FROM json_each(?1) k JOIN agent_sessions s ON s.id=k.value",
        )?;
        let mut cursor = stmt.query([ids])?;
        while let Some(r) = cursor.next()? {
            let mut fields = serde_json::Map::new();
            for (index, key) in ["session", "transport", "actualModel", "model", "effort"]
                .iter()
                .enumerate()
            {
                if let Ok(text) = r.get_ref(index + 1)?.as_str() {
                    fields.insert((*key).into(), Value::from(text));
                }
            }
            match r.get_ref(6)? {
                ValueRef::Integer(value) => {
                    fields.insert("tokens".into(), json!({"total": value}));
                }
                ValueRef::Real(value) if value.is_finite() => {
                    fields.insert("tokens".into(), json!({"total": value}));
                }
                _ => {}
            }
            rows.push(json!([r.get::<_, String>(0)?, fields]));
        }
    } else if op == "agent_meta_batch" {
        let mut stmt = tx.prepare(
            "SELECT s.id,s.payload FROM json_each(?1) k JOIN agent_sessions s ON s.id=k.value",
        )?;
        let mut cursor = stmt.query([ids])?;
        while let Some(r) = cursor.next()? {
            let payload: Value =
                serde_json::from_str(r.get_ref(1)?.as_str()?).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
            rows.push(json!([r.get::<_, String>(0)?, payload]));
        }
    } else {
        let mut stmt = tx.prepare(
            "SELECT k.value,c.completed_at_ms,c.desktop_unread_seen,u.completed_at_ms,r.completed_at_ms
             FROM json_each(?1) k
             LEFT JOIN thread_completions c ON c.thread_id=k.value
             LEFT JOIN unread_threads u ON u.id=k.value
             LEFT JOIN thread_read_receipts r ON r.thread_id=k.value
             WHERE c.thread_id IS NOT NULL OR u.id IS NOT NULL OR r.thread_id IS NOT NULL",
        )?;
        let mut cursor = stmt.query([ids])?;
        while let Some(r) = cursor.next()? {
            let at = |i: usize| r.get::<_, Option<i64>>(i);
            rows.push(json!([
                r.get::<_, String>(0)?,
                at(1)?,
                at(2)? == Some(1),
                at(3)?,
                at(4)?
            ]));
        }
    }
    Ok(rows)
}
