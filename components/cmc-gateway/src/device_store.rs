//! One writer lane for device credentials. No network or user-supplied SQL.
//! Return credentials only after the pairing, device and certificate commit together.
use ring::digest::{digest, SHA256};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Deserialize)]
pub(super) struct Input {
    file: String,
    #[serde(flatten)]
    command: Command,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    Create {
        code: String,
        device_token: String,
        expires_at: String,
        created_at: String,
    },
    Claim {
        code: String,
        id: String,
        name: String,
        user_agent: Option<String>,
        certificate: Option<String>,
    },
    Remember {
        id: String,
        name: String,
        user_agent: Option<String>,
        token_hash: Option<String>,
    },
    Rotate {
        id: String,
        token_hash: String,
        next_hash: String,
        user_agent: Option<String>,
    },
    Revoke {
        id: String,
    },
    Touch {
        id: String,
        token_hash: String,
        name: Option<String>,
        user_agent: Option<String>,
    },
}

pub(super) fn write(input: Input) -> rusqlite::Result<Value> {
    let mut db = Connection::open_with_flags(
        input.file,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_millis(1500))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    let mut issued = None;
    let id = match input.command {
        Command::Create {
            code,
            device_token,
            expires_at,
            created_at,
        } => {
            tx.execute(
                "DELETE FROM pairings WHERE julianday(expires_at) <= julianday(?1)",
                [&now],
            )?;
            tx.execute("INSERT INTO pairings(code,device_token,expires_at,created_at) VALUES (?1,?2,?3,?4)",params![code,device_token,expires_at,created_at])?;
            tx.commit()?;
            return Ok(json!({"status":"ok"}));
        }
        Command::Claim {
            code,
            id,
            name,
            user_agent,
            certificate,
        } => {
            let Some(token) = tx.query_row("DELETE FROM pairings WHERE code=?1 AND julianday(expires_at)>julianday(?2) RETURNING device_token",params![code,now],|row|row.get::<_,String>(0)).optional()? else {
                return Ok(json!({"status":"invalid"}));
            };
            let hash = digest(&SHA256, token.as_bytes())
                .as_ref()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            tx.execute("INSERT INTO devices(id,name,first_seen_at,last_seen_at,token_hash,user_agent) VALUES (?1,?2,?3,?3,?4,?5)",params![id,name,now,hash,user_agent])?;
            if let Some(cert) = certificate {
                tx.execute(
                    "INSERT INTO device_certificates(device_id,certificate) VALUES (?1,?2)",
                    params![id, cert],
                )?;
            }
            issued = Some(token);
            id
        }
        Command::Remember {
            id,
            name,
            user_agent,
            token_hash,
        } => {
            // Anonymous administrator connections never borrow a paired phone's row.
            let existing: Option<(String, bool)> = if let Some(hash) = &token_hash {
                tx.query_row("SELECT id,revoked_at IS NOT NULL FROM devices WHERE token_hash=?1 ORDER BY revoked_at IS NOT NULL LIMIT 1",[hash],|r|Ok((r.get(0)?,r.get(1)?))).optional()?
            } else {
                tx.query_row("SELECT id,0 FROM devices WHERE token_hash IS NULL AND name=?1 AND user_agent IS ?2 AND revoked_at IS NULL LIMIT 1",params![name,user_agent],|r|Ok((r.get(0)?,r.get(1)?))).optional()?
            };
            if let Some((key, revoked)) = existing {
                if revoked {
                    return Ok(json!({"status":"invalid"}));
                }
                tx.execute("UPDATE devices SET name=?1,user_agent=coalesce(?2,user_agent),last_seen_at=?3 WHERE id=?4",params![name,user_agent,now,key])?;
                key
            } else {
                tx.execute("INSERT INTO devices(id,name,first_seen_at,last_seen_at,token_hash,user_agent) VALUES (?1,?2,?3,?3,?4,?5)",params![id,name,now,token_hash,user_agent])?;
                id
            }
        }
        Command::Rotate {
            id,
            token_hash,
            next_hash,
            user_agent,
        } => {
            if tx.execute("UPDATE devices SET token_hash=?1,user_agent=coalesce(?2,user_agent),last_seen_at=?3 WHERE id=?4 AND token_hash=?5 AND revoked_at IS NULL",params![next_hash,user_agent,now,id,token_hash])?==0 {
                return Ok(json!({"status":"invalid"}));
            }
            id
        }
        Command::Revoke { id } => {
            if tx.execute(
                "UPDATE devices SET revoked_at=coalesce(revoked_at,?1) WHERE id=?2",
                params![now, id],
            )? == 0
            {
                return Ok(json!({"status":"invalid"}));
            }
            id
        }
        Command::Touch {
            id,
            token_hash,
            name,
            user_agent,
        } => {
            // One atomic update: defaults coalesce from the current row, so
            // a caller holding an old snapshot can never overwrite newer
            // name/user_agent values with stale ones.
            let Some(id) = tx
                .query_row(
                    "UPDATE devices SET name=coalesce(?2,name),user_agent=coalesce(?3,user_agent),last_seen_at=?4 WHERE token_hash=?1 AND revoked_at IS NULL AND id=?5 RETURNING id",
                    params![token_hash, name, user_agent, now, id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            else {
                return Ok(json!({"status":"invalid"}));
            };
            id
        }
    };
    let device=tx.query_row("SELECT id,name,first_seen_at,last_seen_at,token_hash,revoked_at,user_agent FROM devices WHERE id=?1",[id],|row|Ok(json!({
        "id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,
        "first_seen_at":row.get::<_,String>(2)?,"last_seen_at":row.get::<_,String>(3)?,
        "token_hash":row.get::<_,Option<String>>(4)?,"revoked_at":row.get::<_,Option<String>>(5)?,
        "user_agent":row.get::<_,Option<String>>(6)?
    })))?;
    tx.commit()?;
    Ok(json!({"status":"ok","device":device,"token":issued}))
}
