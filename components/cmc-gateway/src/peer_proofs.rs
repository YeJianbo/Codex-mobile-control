//! Host-only session proof ledger. Only SHA-256 digests enter this pipe.
use rusqlite::{params, Connection, ErrorCode, TransactionBehavior};
use serde_json::Value;
use std::io::{self, BufRead, Write};

// Fixed categories only: never echo SQL text, paths, or proof material.
fn report_sql(err: &rusqlite::Error) {
    let category = match err.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => "busy",
        Some(_) => "tx",
        None => return,
    };
    eprintln!("cmc-write sqlite {category}");
}

fn digest(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn issue(db: &mut Connection, input: &Value) -> rusqlite::Result<bool> {
    let id = input["childId"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 256
                && s.as_bytes()[0].is_ascii_alphanumeric()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        })
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let fresh = digest(&input["fresh"]).ok_or(rusqlite::Error::InvalidQuery)?;
    if let Some(hash) = digest(&input["cached"]) {
        if db
            .prepare(
                "SELECT 1 FROM peer_proofs_multi WHERE childId=?1 AND proofHash=?2
           UNION ALL SELECT 1 FROM peer_proofs WHERE childId=?1 AND proofHash=?2 LIMIT 1",
            )?
            .exists(params![id, hash])?
        {
            return Ok(true);
        }
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("INSERT INTO peer_proofs(childId,proofHash,createdAt)
        VALUES(?1,?2,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ON CONFLICT(childId) DO UPDATE SET proofHash=excluded.proofHash,createdAt=excluded.createdAt",params![id,fresh])?;
    tx.execute(
        "INSERT OR IGNORE INTO peer_proofs_multi(childId,proofHash,createdAt)
        SELECT childId,proofHash,createdAt FROM peer_proofs WHERE childId=?1",
        [id],
    )?;
    tx.execute(
        "DELETE FROM peer_proofs_multi WHERE childId=?1 AND rowid NOT IN
        (SELECT rowid FROM peer_proofs_multi WHERE childId=?1 ORDER BY rowid DESC LIMIT 16)",
        [id],
    )?;
    tx.commit()?;
    Ok(false)
}

// Verification shares the mailbox FIFO. A missing legacy table is expected
// before first issuance, but an unreadable ledger must never mean "no proof".
pub fn check(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use subtle::ConstantTimeEq;
    let child = input["childId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let supplied = digest(&input["hash"]);
    let tx = db.unchecked_transaction()?;
    let multi = tx
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='peer_proofs_multi'")?
        .exists([])?;
    let sql = if multi {
        "SELECT proofHash FROM peer_proofs WHERE childId=?1 UNION ALL SELECT proofHash FROM peer_proofs_multi WHERE childId=?1"
    } else {
        "SELECT proofHash FROM peer_proofs WHERE childId=?1"
    };
    let mut issued = false;
    let mut valid = false;
    {
        let mut stmt = tx.prepare(sql)?;
        let mut rows = stmt.query([child])?;
        while let Some(row) = rows.next()? {
            issued = true;
            if let Some(hash) = supplied {
                let expected = row
                    .get_ref(0)?
                    .as_str()
                    .map_err(|_| rusqlite::Error::InvalidQuery)?;
                valid |= bool::from(expected.as_bytes().ct_eq(hash.as_bytes()));
            }
        }
    }
    tx.commit()?;
    Ok(serde_json::json!({"issued":issued,"valid":valid}))
}

pub fn check_file(input: &Value) -> Result<Value, String> {
    use rusqlite::OpenFlags;
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing file".to_string())?;
    if !std::path::Path::new(file).is_file() {
        return Ok(serde_json::json!({"issued": false, "valid": false}));
    }
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| "proof database unavailable".to_string())?;
    let _ = db.busy_timeout(std::time::Duration::from_millis(100));
    let has_table: bool = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='peer_proofs'")
        .and_then(|mut s| s.exists([]))
        .unwrap_or(false);
    if !has_table {
        return Ok(serde_json::json!({"issued": false, "valid": false}));
    }
    check(&db, input).map_err(|_| "proof check failed".to_string())
}

pub fn open(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(std::time::Duration::from_millis(100))?;
    db.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS peer_proofs(childId TEXT PRIMARY KEY,proofHash TEXT NOT NULL,createdAt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS peer_proofs_multi(childId TEXT NOT NULL,proofHash TEXT NOT NULL,createdAt TEXT NOT NULL,PRIMARY KEY(childId,proofHash));
        INSERT OR IGNORE INTO peer_proofs_multi(childId,proofHash,createdAt) SELECT childId,proofHash,createdAt FROM peer_proofs;")?;
    Ok(db)
}

pub fn serve(db: &mut Connection, input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let mut out = io::BufWriter::new(out);
    for line in input.lines() {
        let Ok(line) = line else { return 1 };
        let verdict = serde_json::from_str::<Value>(&line).ok().and_then(|v| {
            match issue(db, &v) {
                Ok(verdict) => Some(verdict),
                Err(err) => {
                    report_sql(&err);
                    None
                }
            }
        });
        let result = match verdict {
            Some(true) => "true",
            Some(false) => "false",
            None => "null",
        };
        if writeln!(out, "{result}").is_err() || out.flush().is_err() {
            return 1;
        }
    }
    0
}
