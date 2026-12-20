//! Local durable command-receipt store for `cmc-write --receipts`.
//!
//! Each request opens its own SQLite handle on the dedicated worker pipe; no
//! handle or transaction survives between frames. Every lookup returns an
//! explicit `status` and optional null row so callers never confuse a missing
//! database answer with an absent receipt.

use ring::digest::{digest, SHA256};
use rusqlite::types::Type;
use rusqlite::{
    params, Connection, Error, OpenFlags, OptionalExtension, Result, Transaction,
    TransactionBehavior,
};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::time::Duration;

const INVALID_LEGACY: &str = "提交记录格式无效，原文件已保留";
const LEGACY_CONFLICT: &str = "旧提交记录的请求 ID 与当前记录冲突，原文件已保留";
const STARTING_RECOVERY_ERROR: &str =
    "连接中断，提交结果尚未确认。请查看会话后再决定是否重试，系统不会重复启动。";

fn invalid() -> Error {
    Error::InvalidQuery
}

fn json_error(error: serde_json::Error) -> Error {
    Error::FromSqlConversionFailure(0, Type::Text, Box::new(error))
}

fn status_error(message: &str) -> Value {
    json!({"status":"error","message":message})
}

fn sha256_hex(text: &str) -> String {
    digest(&SHA256, text.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn open_existing(file: &str) -> Result<Connection> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    Ok(db)
}

fn row_columns(row: &Value) -> Result<(&str, &str, &str)> {
    let object = row.as_object().ok_or_else(invalid)?;
    let request_id = object
        .get("requestId")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let updated_at = object
        .get("updatedAt")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let state = object
        .get("state")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    Ok((request_id, updated_at, state))
}

fn put_row(db: &Connection, row: &Value) -> Result<()> {
    let (request_id, updated_at, state) = row_columns(row)?;
    let payload = serde_json::to_string(row).map_err(json_error)?;
    db.execute(
        "INSERT INTO receipts(request_id,updated_at,state,payload) VALUES (?1,?2,?3,?4) \
         ON CONFLICT(request_id) DO UPDATE SET \
         updated_at=excluded.updated_at,state=excluded.state,payload=excluded.payload",
        params![request_id, updated_at, state, payload],
    )?;
    Ok(())
}

fn open_database(file: &str, legacy_file: &str) -> Result<Value> {
    if let Some(parent) = Path::new(file).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|_| invalid())?;
        }
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(file).map_err(|_| invalid())?;

    let mut db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    db.busy_timeout(Duration::from_millis(1500))?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS receipts (request_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS receipts_updated ON receipts(updated_at DESC);
         CREATE TABLE IF NOT EXISTS receipt_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )?;

    let raw = match fs::read(legacy_file) {
        Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(invalid()),
    };
    let digest = match &raw {
        Some(text) => sha256_hex(text),
        None => "missing".to_owned(),
    };
    let imported = db
        .query_row(
            "SELECT value FROM receipt_meta WHERE key='legacy-source'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .as_deref()
        == Some(digest.as_str());
    let legacy = if imported || raw.is_none() {
        None
    } else {
        match serde_json::from_str::<Value>(raw.as_deref().unwrap_or("")) {
            Ok(Value::Array(rows)) => Some(rows),
            _ => return Ok(status_error(INVALID_LEGACY)),
        }
    };

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !imported {
        if let Some(rows) = legacy {
            for row in rows {
                let Some(object) = row.as_object() else {
                    tx.rollback()?;
                    return Ok(status_error(INVALID_LEGACY));
                };
                let Some(request_id) = object.get("requestId").and_then(Value::as_str) else {
                    tx.rollback()?;
                    return Ok(status_error(INVALID_LEGACY));
                };
                let previous_payload: Option<String> = tx
                    .query_row(
                        "SELECT payload FROM receipts WHERE request_id=?1",
                        [request_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                if let Some(payload) = previous_payload {
                    let previous: Value = serde_json::from_str(&payload).map_err(json_error)?;
                    if js_truthy(&previous) {
                        if previous.get("fingerprint") != object.get("fingerprint") {
                            tx.rollback()?;
                            return Ok(status_error(LEGACY_CONFLICT));
                        }
                        let newer = match (
                            object.get("updatedAt").and_then(Value::as_str),
                            previous.get("updatedAt").and_then(Value::as_str),
                        ) {
                            (Some(newer), Some(older)) => newer > older,
                            _ => false,
                        };
                        if !newer {
                            continue;
                        }
                    }
                }
                put_row(&tx, &row)?;
            }
        }
        tx.execute(
            "INSERT INTO receipt_meta(key,value) VALUES ('legacy-source',?1) \
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![digest],
        )?;
    }

    let starting = {
        let mut statement = tx.prepare("SELECT payload FROM receipts WHERE state='starting'")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>>>()?
    };
    for payload in starting {
        let value: Value = serde_json::from_str(&payload).map_err(json_error)?;
        let mut row = value.as_object().cloned().ok_or_else(invalid)?;
        row.insert("state".into(), Value::String("uncertain".into()));
        row.insert("failureKind".into(), Value::String("uncertain".into()));
        row.insert(
            "error".into(),
            Value::String(STARTING_RECOVERY_ERROR.into()),
        );
        put_row(&tx, &Value::Object(row))?;
    }
    tx.commit()?;
    Ok(json!({"status":"ok"}))
}

fn get_row(db: &Connection, id: &str) -> Result<Value> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM receipts WHERE request_id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    let row = match payload {
        Some(payload) => serde_json::from_str(&payload).map_err(json_error)?,
        None => Value::Null,
    };
    Ok(json!({"status":"ok","row":row}))
}

fn load_rows(db: &Connection, sql: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let mut rows = statement.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let payload: String = row.get(0)?;
        out.push(serde_json::from_str(&payload).map_err(json_error)?);
    }
    Ok(out)
}

fn put_database(db: &mut Connection, row: &Value) -> Result<()> {
    let tx: Transaction<'_> = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    put_row(&tx, row)?;
    tx.commit()
}

pub fn write(input: Value) -> Result<Value> {
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .filter(|action| !action.is_empty())
        .ok_or_else(invalid)?;
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(invalid)?;
    match action {
        "open" => {
            let legacy_file = input
                .get("legacyFile")
                .and_then(Value::as_str)
                .filter(|file| !file.is_empty())
                .ok_or_else(invalid)?;
            open_database(file, legacy_file)
        }
        "get" => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let db = open_existing(file)?;
            get_row(&db, id)
        }
        "put" => {
            let row = input.get("row").ok_or_else(invalid)?;
            let mut db = open_existing(file)?;
            put_database(&mut db, row)?;
            Ok(json!({"status":"ok"}))
        }
        "list" => {
            let db = open_existing(file)?;
            let rows = load_rows(
                &db,
                "SELECT payload FROM receipts ORDER BY updated_at DESC LIMIT 200",
            )?;
            Ok(json!({"status":"ok","rows":rows}))
        }
        "export" => {
            let db = open_existing(file)?;
            let rows = load_rows(&db, "SELECT payload FROM receipts ORDER BY updated_at")?;
            Ok(json!({"status":"ok","rows":rows}))
        }
        _ => Err(invalid()),
    }
}
