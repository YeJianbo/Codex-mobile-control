//! Virtual Gemini peer inbox history and claim.
//!
//! Mirrors `geminiPeerHistory` and `geminiPeerClaim` in crossHarnessTasks.ts,
//! returning the same `geminiPeerView` projection. History is read-only and
//! newest-first; claiming runs in an IMMEDIATE transaction so a queued
//! outbound drop can be claimed by at most one call.

use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde_json::{json, Map, Value};

const VIRTUAL_PEER_ID: &str = "gemini-peer";
const COLUMNS: &str = "id,parentId,projectPath,direction,taskId,senderTaskId,\
senderChildId,senderLabel,replyTo,depth,state,kind,expiresAt,text,error,\
resultState,resultError,createdAt,deliveredAt,claimedAt,completedAt";

fn put<T: Into<Value>>(view: &mut Map<String, Value>, key: &str, value: Option<T>) {
    if let Some(value) = value {
        view.insert(key.to_owned(), value.into());
    }
}

fn view(row: &rusqlite::Row, now: &str) -> rusqlite::Result<Value> {
    let id: String = row.get(0)?;
    let parent_id: String = row.get(1)?;
    let project_path: String = row.get(2)?;
    let direction: String = row.get(3)?;
    let task_id: String = row.get(4)?;
    let sender_task_id: Option<String> = row.get(5)?;
    let sender_child_id: Option<String> = row.get(6)?;
    let sender_label: String = row.get(7)?;
    let reply_to: Option<String> = row.get(8)?;
    let depth: i64 = row.get(9)?;
    let state: String = row.get(10)?;
    let kind: String = row.get(11)?;
    let expires_at: Option<String> = row.get(12)?;
    let text: String = row.get(13)?;
    let error: Option<String> = row.get(14)?;
    let result_state: Option<String> = row.get(15)?;
    let result_error: Option<String> = row.get(16)?;
    let created_at: String = row.get(17)?;
    let delivered_at: Option<String> = row.get(18)?;
    let claimed_at: Option<String> = row.get(19)?;
    let completed_at: Option<String> = row.get(20)?;

    let target_task_id = if direction == "outbound" {
        VIRTUAL_PEER_ID.to_owned()
    } else {
        task_id.clone()
    };
    let kind = match kind.as_str() {
        "ask" | "reply" => kind,
        _ => "tell".to_owned(),
    };
    let mut item = Map::new();
    item.insert("messageId".into(), id.into());
    item.insert("parentId".into(), parent_id.into());
    item.insert("projectPath".into(), project_path.into());
    item.insert("direction".into(), direction.into());
    item.insert("taskId".into(), task_id.into());
    item.insert("targetTaskId".into(), target_task_id.into());
    put(&mut item, "senderTaskId", sender_task_id);
    put(&mut item, "senderChildId", sender_child_id);
    item.insert("senderLabel".into(), sender_label.into());
    put(&mut item, "replyTo", reply_to);
    item.insert("depth".into(), depth.into());
    item.insert("state".into(), state.into());
    item.insert("kind".into(), kind.into());
    if let Some(expires_at) = expires_at.filter(|value| !value.is_empty()) {
        // Align expiry comparison with the rest of the read projections so
        // offset-bearing ISO timestamps match JS Date.parse semantics.
        let expired = super::text_view::is_expired(Some(&expires_at), now);
        item.insert("expiresAt".into(), expires_at.into());
        item.insert("expired".into(), expired.into());
    }
    item.insert("text".into(), text.into());
    put(&mut item, "error", error);
    put(&mut item, "resultState", result_state);
    put(&mut item, "resultError", result_error);
    item.insert("createdAt".into(), created_at.into());
    put(&mut item, "deliveredAt", delivered_at);
    put(&mut item, "claimedAt", claimed_at);
    put(&mut item, "completedAt", completed_at);
    Ok(Value::Object(item))
}

fn history(db: &Connection, parent: &str, project: &str, limit: i64) -> rusqlite::Result<Value> {
    let now: String = db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    let sql = format!(
        "SELECT {COLUMNS} FROM gemini_peer_messages \
         WHERE parentId=?1 AND projectPath=?2 ORDER BY rowid DESC LIMIT ?3"
    );
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt
        .query_map(params![parent, project, limit], |row| view(row, &now))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({ "rows": rows }))
}

fn claim(db: &Connection, parent: &str, project: &str, limit: i64) -> rusqlite::Result<Value> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    let ids = {
        let mut stmt = tx.prepare(
            "SELECT id FROM gemini_peer_messages \
             WHERE parentId=?1 AND projectPath=?2 AND direction='outbound' AND state='queued' \
             AND (expiresAt IS NULL OR expiresAt='' OR expiresAt>?3) \
             ORDER BY rowid LIMIT ?4",
        )?;
        let ids = stmt
            .query_map(params![parent, project, now, limit], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ids
    };
    if ids.is_empty() {
        tx.commit()?;
        return Ok(json!({ "rows": [] }));
    }
    let encoded = serde_json::to_string(&ids).map_err(|_| rusqlite::Error::InvalidQuery)?;
    tx.execute(
        "UPDATE gemini_peer_messages SET state='claimed',claimedAt=?1 \
         WHERE parentId=?2 AND projectPath=?3 AND direction='outbound' AND state='queued' \
         AND (expiresAt IS NULL OR expiresAt='' OR expiresAt>?1) \
         AND id IN (SELECT value FROM json_each(?4))",
        params![now, parent, project, encoded],
    )?;
    let rows = {
        let sql = format!(
            "SELECT {COLUMNS} FROM gemini_peer_messages \
             WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY rowid ASC"
        );
        let mut stmt = tx.prepare(&sql)?;
        let rows = stmt
            .query_map(params![encoded], |row| view(row, &now))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    tx.commit()?;
    Ok(json!({ "rows": rows }))
}

pub fn run(
    db: &rusqlite::Connection,
    input: &serde_json::Value,
) -> rusqlite::Result<serde_json::Value> {
    let op = input["op"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let parent = input["parent"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let project = input["project"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let limit = input["limit"].as_i64();
    match op {
        "virtualHistory" => history(db, parent, project, limit.unwrap_or(20).clamp(1, 100)),
        "virtualClaim" => claim(db, parent, project, limit.unwrap_or(10).clamp(1, 20)),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
