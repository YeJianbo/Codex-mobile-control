//! Cross-harness handoff continuation persistence (read + atomic write).
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::Path;
use std::time::Duration;

fn ensure_schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS handoff_continuations(
            requestId TEXT PRIMARY KEY, roundId TEXT NOT NULL, fingerprint TEXT NOT NULL,
            sourceThreadId TEXT NOT NULL, sourceHarness TEXT NOT NULL, targetModel TEXT NOT NULL,
            projectPath TEXT NOT NULL, taskId TEXT, state TEXT NOT NULL, childId TEXT,
            selectedItemIds TEXT NOT NULL, omittedItemIds TEXT NOT NULL, omittedCount INTEGER NOT NULL,
            coveredFrom TEXT, coveredTo TEXT, budgetBytes INTEGER NOT NULL,
            error TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
        );",
    )?;
    let mut stmt = db.prepare("PRAGMA table_info(handoff_continuations)")?;
    let has_context = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|name| name == "contextText");
    if !has_context {
        db.execute(
            "ALTER TABLE handoff_continuations ADD COLUMN contextText TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    Ok(())
}

fn open_rw(file: &str) -> rusqlite::Result<Connection> {
    let path = Path::new(file);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_millis(100))?;
    let _ = db.pragma_update(None, "journal_mode", "WAL");
    ensure_schema(&db)?;
    Ok(db)
}

fn open_ro(file: &str) -> Option<Connection> {
    let path = Path::new(file);
    if !path.is_file() {
        return None;
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = db.busy_timeout(Duration::from_millis(100));
    Some(db)
}

fn row_to_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "requestId": row.get::<_, String>(0)?,
        "roundId": row.get::<_, String>(1)?,
        "fingerprint": row.get::<_, String>(2)?,
        "sourceThreadId": row.get::<_, String>(3)?,
        "sourceHarness": row.get::<_, String>(4)?,
        "targetModel": row.get::<_, String>(5)?,
        "projectPath": row.get::<_, String>(6)?,
        "taskId": row.get::<_, Option<String>>(7)?,
        "state": row.get::<_, String>(8)?,
        "childId": row.get::<_, Option<String>>(9)?,
        "selectedItemIds": row.get::<_, String>(10)?,
        "omittedItemIds": row.get::<_, String>(11)?,
        "omittedCount": row.get::<_, i64>(12)?,
        "coveredFrom": row.get::<_, Option<String>>(13)?,
        "coveredTo": row.get::<_, Option<String>>(14)?,
        "budgetBytes": row.get::<_, i64>(15)?,
        "contextText": row.get::<_, String>(16)?,
        "error": row.get::<_, Option<String>>(17)?,
        "createdAt": row.get::<_, String>(18)?,
        "updatedAt": row.get::<_, String>(19)?,
    }))
}

fn select_row(db: &Connection, request_id: &str) -> rusqlite::Result<Option<Value>> {
    // Legacy tables created before the contextText migration may be read before any write.
    let mut cols = db.prepare("PRAGMA table_info(handoff_continuations)")?;
    let mut exists = false;
    let mut has_context = false;
    let rows = cols.query_map([], |row| row.get::<_, String>(1))?;
    for col in rows.flatten() {
        exists = true;
        if col == "contextText" {
            has_context = true;
        }
    }
    if !exists {
        return Ok(None);
    }
    let ctx_expr = if has_context { "contextText" } else { "''" };
    let sql = format!(
        "SELECT requestId,roundId,fingerprint,sourceThreadId,sourceHarness,targetModel,\
         projectPath,taskId,state,childId,selectedItemIds,omittedItemIds,omittedCount,\
         coveredFrom,coveredTo,budgetBytes,{ctx_expr},error,createdAt,updatedAt \
         FROM handoff_continuations WHERE requestId=?1"
    );
    db.query_row(&sql, params![request_id], row_to_json)
        .optional()
}

pub fn read_record(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or_else(|| "missing file".to_string())?;
    let request_id = input["requestId"]
        .as_str()
        .ok_or_else(|| "missing requestId".to_string())?;
    let Some(db) = open_ro(file) else {
        return Ok(json!({ "row": null }));
    };
    let row = select_row(&db, request_id).map_err(|_| "handoff read failed".to_string())?;
    Ok(json!({ "row": row }))
}

fn run_write(input: &Value) -> rusqlite::Result<Value> {
    let file = input["file"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let action = input["action"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let mut db = open_rw(file)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = match action {
        "claim" => {
            let row = &input["row"];
            let s = |k: &str| row[k].as_str().unwrap_or("");
            let os = |k: &str| row[k].as_str();
            let changes = tx.execute(
                "INSERT INTO handoff_continuations(\
                    requestId,roundId,fingerprint,sourceThreadId,sourceHarness,targetModel,\
                    projectPath,taskId,state,childId,selectedItemIds,omittedItemIds,omittedCount,\
                    coveredFrom,coveredTo,budgetBytes,contextText,error,createdAt,updatedAt\
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20) \
                 ON CONFLICT(requestId) DO NOTHING",
                params![
                    s("requestId"),
                    s("roundId"),
                    s("fingerprint"),
                    s("sourceThreadId"),
                    s("sourceHarness"),
                    s("targetModel"),
                    s("projectPath"),
                    os("taskId"),
                    s("state"),
                    os("childId"),
                    s("selectedItemIds"),
                    s("omittedItemIds"),
                    row["omittedCount"].as_i64().unwrap_or(0),
                    os("coveredFrom"),
                    os("coveredTo"),
                    row["budgetBytes"].as_i64().unwrap_or(0),
                    s("contextText"),
                    os("error"),
                    s("createdAt"),
                    s("updatedAt"),
                ],
            )?;
            json!({ "ok": true, "claimed": changes == 1 })
        }
        "progress" => {
            let row = &input["row"];
            tx.execute(
                "UPDATE handoff_continuations SET taskId=?1,state=?2,childId=?3,error=?4,updatedAt=?5 WHERE requestId=?6",
                params![
                    row["taskId"].as_str(),
                    row["state"].as_str().unwrap_or(""),
                    row["childId"].as_str(),
                    row["error"].as_str(),
                    row["updatedAt"].as_str().unwrap_or(""),
                    row["requestId"].as_str().unwrap_or(""),
                ],
            )?;
            json!({ "ok": true })
        }
        "backfill" => {
            let request_id = input["requestId"].as_str().unwrap_or("");
            let context = input["context"].as_str().unwrap_or("");
            tx.execute(
                "UPDATE handoff_continuations SET contextText=?1 WHERE requestId=?2 AND contextText=''",
                params![context, request_id],
            )?;
            let stored = tx
                .query_row(
                    "SELECT contextText FROM handoff_continuations WHERE requestId=?1",
                    params![request_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| context.to_string());
            json!({ "ok": true, "contextText": stored })
        }
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    tx.commit()?;
    Ok(result)
}

pub fn serve(input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let mut line = String::new();
    while let Ok(n) = input.read_line(&mut line) {
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            let reply = match serde_json::from_str::<Value>(trimmed) {
                Ok(val) => match run_write(&val) {
                    Ok(res) => res,
                    Err(err) => {
                        let busy = matches!(
                            err.sqlite_error_code(),
                            Some(
                                rusqlite::ErrorCode::DatabaseBusy
                                    | rusqlite::ErrorCode::DatabaseLocked
                            )
                        );
                        json!({ "ok": false, "error": if busy { "sqlite_busy" } else { "write_failed" } })
                    }
                },
                Err(_) => json!({ "ok": false, "error": "invalid_json" }),
            };
            if writeln!(out, "{reply}").is_err() || out.flush().is_err() {
                return 1;
            }
        }
        line.clear();
    }
    0
}
