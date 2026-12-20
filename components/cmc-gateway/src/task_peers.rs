//! Peer summaries for task listings.
//!
//! Reads only the projection columns below; message text is never selected.
//! `prepare` is used directly because `prepare_cached` needs the
//! `statement_cache` feature, which this crate builds without.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub fn projector(
    db: &Connection,
) -> Result<impl FnMut(&str, bool, bool) -> Result<Value, String> + '_, String> {
    let mut local = db.prepare("SELECT id,senderTaskId,state,repliedAt,processedAt,injectedAt,expiresAt,guide,error,resultState,resultError,createdAt FROM peer_messages WHERE senderTaskId=?1 OR targetTaskId=?1 ORDER BY rowid DESC LIMIT 8").map_err(|e|e.to_string())?;
    let mut inbound = db.prepare("SELECT id,state,error,resultState,resultError,createdAt FROM gemini_peer_messages WHERE taskId=?1 AND direction='inbound' ORDER BY rowid DESC LIMIT 1").map_err(|e|e.to_string())?;
    Ok(move |task_id: &str, has_peer: bool, has_remote: bool| {
        let peers = if has_peer {
            let stmt = &mut local;
            let rows = stmt
                .query_map(params![task_id], |row| {
                    Ok(json!({
                        "id": row.get::<_, Option<String>>(0)?,
                        "senderTaskId": row.get::<_, Option<String>>(1)?,
                        "state": row.get::<_, Option<String>>(2)?,
                        "repliedAt": row.get::<_, Option<String>>(3)?,
                        "processedAt": row.get::<_, Option<String>>(4)?,
                        "injectedAt": row.get::<_, Option<String>>(5)?,
                        "expiresAt": row.get::<_, Option<String>>(6)?,
                        "guide": row.get::<_, Option<String>>(7)?,
                        "error": row.get::<_, Option<String>>(8)?,
                        "resultState": row.get::<_, Option<String>>(9)?,
                        "resultError": row.get::<_, Option<String>>(10)?,
                        "createdAt": row.get::<_, Option<String>>(11)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        } else {
            Vec::new()
        };

        let remote = if has_remote {
            let stmt = &mut inbound;
            let rows = stmt
                .query_map(params![task_id], |row| {
                    Ok(json!({
                        "id": row.get::<_, Option<String>>(0)?,
                        "state": row.get::<_, Option<String>>(1)?,
                        "error": row.get::<_, Option<String>>(2)?,
                        "resultState": row.get::<_, Option<String>>(3)?,
                        "resultError": row.get::<_, Option<String>>(4)?,
                        "createdAt": row.get::<_, Option<String>>(5)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        } else {
            Vec::new()
        };

        Ok(json!({"peers": peers, "remote": remote}))
    })
}
