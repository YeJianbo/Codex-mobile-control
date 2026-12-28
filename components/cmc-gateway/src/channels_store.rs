//! Persistent SQLite store for QQ / Weixin channel accounts, bindings,
//! request deduplication, and private credentials.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS channel_accounts(
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  label TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_bindings(
  id TEXT PRIMARY KEY,
  accountId TEXT NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  chatId TEXT NOT NULL,
  senderId TEXT NOT NULL,
  threadId TEXT NOT NULL,
  UNIQUE(accountId,chatId,senderId)
);
CREATE TABLE IF NOT EXISTS channel_requests(
  accountId TEXT NOT NULL,
  messageId TEXT NOT NULL,
  chatId TEXT NOT NULL,
  senderId TEXT NOT NULL,
  threadId TEXT NOT NULL,
  requestId TEXT NOT NULL UNIQUE,
  PRIMARY KEY(accountId,chatId,senderId,messageId)
);
CREATE TABLE IF NOT EXISTS channel_private(
  accountId TEXT NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY(accountId,key)
);
";

fn open_rw(file: &str) -> rusqlite::Result<Connection> {
    if let Some(parent) = Path::new(file).parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let db = Connection::open(file)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
    db.execute_batch(SCHEMA)?;
    Ok(db)
}

fn open_ro(file: &str) -> Result<Option<Connection>, String> {
    if !Path::new(file).exists() {
        return Ok(None);
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(1500))
        .map_err(|e| e.to_string())?;
    Ok(Some(db))
}

fn has_table(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    let found: Option<i64> = db
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 LIMIT 1",
            params![table],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn constant_time_eq_hex(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[allow(dead_code)]
pub fn read(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing channel db file".to_string())?;
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing channel read action".to_string())?;
    let Some(db) = open_ro(file)? else {
        return Ok(match action {
            "accounts" | "bindings" => json!([]),
            _ => Value::Null,
        });
    };
    match action {
        "accounts" => {
            if !has_table(&db, "channel_accounts").map_err(|e| e.to_string())? {
                return Ok(json!([]));
            }
            let mut stmt = db
                .prepare("SELECT id,channel,label FROM channel_accounts ORDER BY rowid")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "channel": r.get::<_, String>(1)?,
                        "label": r.get::<_, String>(2)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(Value::Array(rows))
        }
        "account" => {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing account id".to_string())?;
            if !has_table(&db, "channel_accounts").map_err(|e| e.to_string())? {
                return Ok(Value::Null);
            }
            let row = db
                .query_row(
                    "SELECT id,channel,label FROM channel_accounts WHERE id=?1",
                    params![id],
                    |r| {
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "channel": r.get::<_, String>(1)?,
                            "label": r.get::<_, String>(2)?,
                        }))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(row.unwrap_or(Value::Null))
        }
        "bindings" => {
            if !has_table(&db, "channel_bindings").map_err(|e| e.to_string())? {
                return Ok(json!([]));
            }
            let mut stmt = db
                .prepare("SELECT id,accountId,chatId,senderId,threadId FROM channel_bindings ORDER BY rowid")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "accountId": r.get::<_, String>(1)?,
                        "chatId": r.get::<_, String>(2)?,
                        "senderId": r.get::<_, String>(3)?,
                        "threadId": r.get::<_, String>(4)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(Value::Array(rows))
        }
        "privateValue" => {
            let account_id = input
                .get("accountId")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing accountId".to_string())?;
            let key = input
                .get("key")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing key".to_string())?;
            if !has_table(&db, "channel_private").map_err(|e| e.to_string())? {
                return Ok(Value::Null);
            }
            let raw: Option<String> = db
                .query_row(
                    "SELECT value FROM channel_private WHERE accountId=?1 AND key=?2",
                    params![account_id, key],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(match raw {
                Some(text) => serde_json::from_str(&text).map_err(|e| e.to_string())?,
                None => Value::Null,
            })
        }
        "findRequest" => {
            let account_id = input
                .get("accountId")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing accountId".to_string())?;
            let chat_id = input
                .get("chatId")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing chatId".to_string())?;
            let sender_id = input
                .get("senderId")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing senderId".to_string())?;
            let message_id = input
                .get("messageId")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing messageId".to_string())?;
            if !has_table(&db, "channel_requests").map_err(|e| e.to_string())? {
                return Ok(Value::Null);
            }
            let row = db
                .query_row(
                    "SELECT requestId,threadId FROM channel_requests WHERE accountId=?1 AND chatId=?2 AND senderId=?3 AND messageId=?4",
                    params![account_id, chat_id, sender_id, message_id],
                    |r| {
                        Ok(json!({
                            "requestId": r.get::<_, String>(0)?,
                            "threadId": r.get::<_, String>(1)?,
                        }))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(row.unwrap_or(Value::Null))
        }
        _ => Err("invalid channel read action".to_string()),
    }
}

#[allow(dead_code)]
pub fn write(input: Value) -> rusqlite::Result<Value> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)?;
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let mut db = open_rw(file)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match action {
        "addAccount" => {
            let id = input.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            let channel = input.get("channel").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            let label = input.get("label").and_then(Value::as_str).ok_or_else(invalid)?;
            tx.execute(
                "INSERT INTO channel_accounts(id,channel,label) VALUES(?1,?2,?3)",
                params![id, channel, label],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok","row":{"id":id,"channel":channel,"label":label}}))
        }
        "bind" => {
            let suggested_id = input.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            let account_id = input.get("accountId").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            let chat_id = input.get("chatId").and_then(Value::as_str).ok_or_else(invalid)?;
            let sender_id = input.get("senderId").and_then(Value::as_str).ok_or_else(invalid)?;
            let thread_id = input.get("threadId").and_then(Value::as_str).ok_or_else(invalid)?;
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM channel_bindings WHERE accountId=?1 AND chatId=?2 AND senderId=?3",
                    params![account_id, chat_id, sender_id],
                    |r| r.get(0),
                )
                .optional()?;
            let id = existing.unwrap_or_else(|| suggested_id.to_owned());
            tx.execute(
                "INSERT INTO channel_bindings(id,accountId,chatId,senderId,threadId) VALUES(?1,?2,?3,?4,?5) \
                 ON CONFLICT(accountId,chatId,senderId) DO UPDATE SET threadId=excluded.threadId",
                params![id, account_id, chat_id, sender_id, thread_id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok","row":{"id":id,"accountId":account_id,"chatId":chat_id,"senderId":sender_id,"threadId":thread_id}}))
        }
        "unbind" => {
            let id = input.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
            tx.execute("DELETE FROM channel_bindings WHERE id=?1", params![id])?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "removeAccount" => {
            let id = input.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
            tx.execute("DELETE FROM channel_accounts WHERE id=?1", params![id])?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "resetIdentity" => {
            let id = input.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
            tx.execute("DELETE FROM channel_bindings WHERE accountId=?1", params![id])?;
            tx.execute("DELETE FROM channel_requests WHERE accountId=?1", params![id])?;
            tx.execute(
                "DELETE FROM channel_private WHERE accountId=?1 AND key<>'projectPath'",
                params![id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "putPrivate" => {
            let account_id = input.get("accountId").and_then(Value::as_str).ok_or_else(invalid)?;
            let key = input.get("key").and_then(Value::as_str).ok_or_else(invalid)?;
            let raw_value = input.get("rawValue").and_then(Value::as_str).ok_or_else(invalid)?;
            tx.execute(
                "INSERT INTO channel_private(accountId,key,value) VALUES(?1,?2,?3) \
                 ON CONFLICT(accountId,key) DO UPDATE SET value=excluded.value",
                params![account_id, key, raw_value],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "assignRequest" => {
            let account_id = input.get("accountId").and_then(Value::as_str).ok_or_else(invalid)?;
            let request_id = input.get("requestId").and_then(Value::as_str).ok_or_else(invalid)?;
            let thread_id = input.get("threadId").and_then(Value::as_str).ok_or_else(invalid)?;
            let changed = tx.execute(
                "UPDATE channel_requests SET threadId=?1 WHERE accountId=?2 AND requestId=?3 AND threadId=''",
                params![thread_id, account_id, request_id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok","changed":changed > 0}))
        }
        "acceptThread" => {
            let request_id = input.get("requestId").and_then(Value::as_str).ok_or_else(invalid)?;
            let thread_id = input.get("threadId").and_then(Value::as_str).ok_or_else(invalid)?;
            let suggested_id = input.get("suggestedBindingId").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            let req_row: Option<(String, String, String)> = tx
                .query_row(
                    "SELECT accountId,chatId,senderId FROM channel_requests WHERE requestId=?1 AND threadId=''",
                    params![request_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let mut bound: Option<Value> = None;
            if let Some((account_id, chat_id, sender_id)) = req_row {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM channel_accounts WHERE id=?1 LIMIT 1",
                        params![account_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if exists.is_some() {
                    let changed = tx.execute(
                        "UPDATE channel_requests SET threadId=?1 WHERE accountId=?2 AND requestId=?3 AND threadId=''",
                        params![thread_id, account_id, request_id],
                    )?;
                    if changed > 0 {
                        let existing: Option<String> = tx
                            .query_row(
                                "SELECT id FROM channel_bindings WHERE accountId=?1 AND chatId=?2 AND senderId=?3",
                                params![account_id, chat_id, sender_id],
                                |r| r.get(0),
                            )
                            .optional()?;
                        let id = existing.unwrap_or_else(|| suggested_id.to_owned());
                        tx.execute(
                            "INSERT INTO channel_bindings(id,accountId,chatId,senderId,threadId) VALUES(?1,?2,?3,?4,?5) \
                             ON CONFLICT(accountId,chatId,senderId) DO UPDATE SET threadId=excluded.threadId",
                            params![id, account_id, chat_id, sender_id, thread_id],
                        )?;
                        bound = Some(json!({"id":id,"accountId":account_id,"chatId":chat_id,"senderId":sender_id,"threadId":thread_id}));
                    }
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok","binding":bound}))
        }
        "request" => {
            let account_id = input.get("accountId").and_then(Value::as_str).ok_or_else(invalid)?;
            let message_id = input.get("messageId").and_then(Value::as_str).ok_or_else(invalid)?;
            let chat_id = input.get("chatId").and_then(Value::as_str).ok_or_else(invalid)?;
            let sender_id = input.get("senderId").and_then(Value::as_str).ok_or_else(invalid)?;
            let thread_id = input.get("threadId").and_then(Value::as_str).ok_or_else(invalid)?;
            let request_id = input.get("requestId").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            tx.execute(
                "INSERT OR IGNORE INTO channel_requests(accountId,messageId,chatId,senderId,threadId,requestId) VALUES(?1,?2,?3,?4,?5,?6)",
                params![account_id, message_id, chat_id, sender_id, thread_id, request_id],
            )?;
            let row = tx.query_row(
                "SELECT requestId,threadId FROM channel_requests WHERE accountId=?1 AND chatId=?2 AND senderId=?3 AND messageId=?4",
                params![account_id, chat_id, sender_id, message_id],
                |r| {
                    Ok(json!({
                        "requestId": r.get::<_, String>(0)?,
                        "threadId": r.get::<_, String>(1)?,
                    }))
                },
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok","row":row}))
        }
        "revokeQqAccess" => {
            let account_id = input.get("accountId").and_then(Value::as_str).ok_or_else(invalid)?;
            tx.execute(
                "INSERT INTO channel_private(accountId,key,value) VALUES(?1,'qq-authorized','[]') \
                 ON CONFLICT(accountId,key) DO UPDATE SET value='[]'",
                params![account_id],
            )?;
            tx.execute(
                "INSERT INTO channel_private(accountId,key,value) VALUES(?1,'qq-pairing','null') \
                 ON CONFLICT(accountId,key) DO UPDATE SET value='null'",
                params![account_id],
            )?;
            tx.execute(
                "DELETE FROM channel_bindings WHERE accountId=?1",
                params![account_id],
            )?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        "claimQqPairing" => {
            let account_id = input.get("accountId").and_then(Value::as_str).ok_or_else(invalid)?;
            let sender_id = input.get("senderId").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
            let digest_hex = input.get("digestHex").and_then(Value::as_str).filter(|s| s.len() == 64).ok_or_else(invalid)?;
            let now_ms = input.get("nowMs").and_then(Value::as_f64).ok_or_else(invalid)?;
            let pairing_raw: Option<String> = tx
                .query_row(
                    "SELECT value FROM channel_private WHERE accountId=?1 AND key='qq-pairing'",
                    params![account_id],
                    |r| r.get(0),
                )
                .optional()?;
            let mut accepted = false;
            if let Some(raw) = pairing_raw {
                if let Ok(pairing) = serde_json::from_str::<Value>(&raw) {
                    let stored_digest = pairing.get("digest").and_then(Value::as_str).unwrap_or("");
                    let expires_at = pairing.get("expiresAt").and_then(Value::as_f64).unwrap_or(0.0);
                    let hex_ok = stored_digest.len() == 64 && stored_digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
                    if expires_at > now_ms && hex_ok && constant_time_eq_hex(stored_digest, digest_hex) {
                        let auth_raw: Option<String> = tx
                            .query_row(
                                "SELECT value FROM channel_private WHERE accountId=?1 AND key='qq-authorized'",
                                params![account_id],
                                |r| r.get(0),
                            )
                            .optional()?;
                        let mut allowed: Vec<String> = auth_raw
                            .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
                            .unwrap_or_default();
                        let already = allowed.iter().any(|s| s == sender_id);
                        if already || allowed.len() < 8 {
                            if !already {
                                allowed.push(sender_id.to_owned());
                            }
                            let next_auth = serde_json::to_string(&allowed).map_err(|_| invalid())?;
                            tx.execute(
                                "INSERT INTO channel_private(accountId,key,value) VALUES(?1,'qq-authorized',?2) \
                                 ON CONFLICT(accountId,key) DO UPDATE SET value=excluded.value",
                                params![account_id, next_auth],
                            )?;
                            tx.execute(
                                "INSERT INTO channel_private(accountId,key,value) VALUES(?1,'qq-pairing','null') \
                                 ON CONFLICT(accountId,key) DO UPDATE SET value='null'",
                                params![account_id],
                            )?;
                            accepted = true;
                        }
                    }
                }
            }
            tx.commit()?;
            Ok(json!({"status":"ok","accepted":accepted}))
        }
        _ => Err(invalid()),
    }
}
