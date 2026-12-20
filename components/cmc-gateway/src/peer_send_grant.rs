//! Grant persistence and revocation checks for one peer send.
//!
//! The caller has already resolved the participants and owns the SQLite write
//! transaction. This module inserts the durable pair row for a new direct
//! contact, rechecks the stored endpoints, rejects revoked rows, and enforces
//! an explicit positive grant budget. Zero-budget direct-contact rows and
//! direct-contact expiry are not send gates.

use super::{Error, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;

const SQL_LAST_REVOKED: &str =
    "SELECT revokedAt FROM peer_grants WHERE leftId=?1 AND rightId=?2 ORDER BY rowid DESC LIMIT 1";

const SQL_INSERT_GRANT: &str = "INSERT INTO peer_grants(id,leftId,leftChild,leftProject,rightId,rightChild,rightProject,maxMessages,createdAt,directUntil) \
VALUES(?,?,?,?,?,?,?,?,?,?)";

const SQL_GRANT: &str = "SELECT id,leftId,leftChild,leftProject,rightId,rightChild,rightProject,maxMessages,directUntil,revokedAt \
FROM peer_grants WHERE id=?";

struct StoredGrant {
    id: String,
    left_id: String,
    left_child: String,
    left_project: String,
    right_id: String,
    right_child: String,
    right_project: String,
    max_messages: i64,
    #[allow(dead_code)]
    direct_until: Option<String>,
    revoked_at: Option<String>,
}

fn grant_str<'a>(grant: &'a Value, key: &str) -> Result<&'a str> {
    grant
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Reject("跨项目通信授权已变化".into()))
}

fn assert_can_handshake(
    db: &rusqlite::Connection,
    left_id: &str,
    right_id: &str,
) -> Result<()> {
    let last: Option<Option<String>> = db
        .query_row(SQL_LAST_REVOKED, params![left_id, right_id], |r| r.get(0))
        .optional()?;
    if let Some(Some(revoked_at)) = last {
        if !revoked_at.is_empty() {
            return Err(Error::Reject("双方通信已撤销，不能自动重连".into()));
        }
    }
    Ok(())
}

pub fn apply(
    db: &rusqlite::Connection,
    row: &mut Value,
    grant: &Value,
    offer: bool,
    _now: &str,
) -> Result<()> {
    let id = grant_str(grant, "id")?;
    let left_id = grant_str(grant, "leftId")?;
    let left_child = grant_str(grant, "leftChild")?;
    let left_project = grant_str(grant, "leftProject")?;
    let right_id = grant_str(grant, "rightId")?;
    let right_child = grant_str(grant, "rightChild")?;
    let right_project = grant_str(grant, "rightProject")?;

    if offer {
        // A revoked pair never reconnects; an existing pair row is reused by
        // the gateway, so only a fresh pair reaches this insert path.
        assert_can_handshake(db, left_id, right_id)?;
        let max_messages = grant
            .get("maxMessages")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Reject("跨项目通信授权已变化".into()))?;
        let created_at = grant_str(grant, "createdAt")?;
        let direct_until = grant.get("directUntil").and_then(Value::as_str);
        db.execute(
            SQL_INSERT_GRANT,
            params![
                id,
                left_id,
                left_child,
                left_project,
                right_id,
                right_child,
                right_project,
                max_messages,
                created_at,
                direct_until
            ],
        )?;
    }

    let stored = db
        .query_row(SQL_GRANT, params![id], |r| {
            Ok(StoredGrant {
                id: r.get(0)?,
                left_id: r.get(1)?,
                left_child: r.get(2)?,
                left_project: r.get(3)?,
                right_id: r.get(4)?,
                right_child: r.get(5)?,
                right_project: r.get(6)?,
                max_messages: r.get(7)?,
                direct_until: r.get(8)?,
                revoked_at: r.get(9)?,
            })
        })
        .optional()?
        .ok_or_else(|| Error::Reject("跨项目通信授权已撤销".into()))?;
    if stored.id.as_str() != id
        || stored.left_id.as_str() != left_id
        || stored.left_child.as_str() != left_child
        || stored.left_project.as_str() != left_project
        || stored.right_id.as_str() != right_id
        || stored.right_child.as_str() != right_child
        || stored.right_project.as_str() != right_project
    {
        return Err(Error::Reject("跨项目通信授权已变化".into()));
    }
    if stored.revoked_at.as_deref().is_some_and(|value| !value.is_empty()) {
        return Err(Error::Reject("跨项目通信授权已撤销".into()));
    }
    // The durable row is pair-scoped; recheck it against the actual sender
    // and target inside the writer transaction rather than trusting the
    // caller's participant metadata alone.
    let sender = row.get("senderTaskId").and_then(Value::as_str).unwrap_or_default();
    let target = row.get("targetTaskId").and_then(Value::as_str).unwrap_or_default();
    let same_direction = sender == stored.left_id.as_str() && target == stored.right_id.as_str();
    let reverse_direction = sender == stored.right_id.as_str() && target == stored.left_id.as_str();
    if !same_direction && !reverse_direction {
        return Err(Error::Reject("跨项目通信授权与收发双方不匹配".into()));
    }
    if stored.max_messages > 0 {
        let used: i64 = db.query_row(
            "SELECT COUNT(*) FROM peer_messages WHERE grantId=?1",
            params![id],
            |r| r.get(0),
        )?;
        if used >= stored.max_messages {
            return Err(Error::Rate("这对跨项目子任务已达到本次通信上限".into()));
        }
    }
    Ok(())
}
