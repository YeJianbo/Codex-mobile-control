//! Read-only inbox projection mirroring `peerInboxSummary`: unread/ask counts
//! and the newest visible mail from the local inbox plus, for task
//! participants, the inbound remote queue. Never writes or opens a transaction.
//! `latest.text` is only whitespace-normalized and bounded; the TypeScript
//! side still caps the final preview in UTF-16 units.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

#[path = "peer_preview.rs"]
mod peer_preview;

const SQL_LOCAL_COUNTS: &str = "SELECT COUNT(*),COALESCE(SUM(CASE WHEN kind='ask' THEN 1 ELSE 0 END),0) \
FROM peer_messages INDEXED BY peer_inbox_unread WHERE targetTaskId=?1 AND targetChildId=?2 AND state='inboxed' \
AND (expiresAt IS NULL OR expiresAt>?3) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

const SQL_LOCAL_LATEST: &str = "SELECT id,senderTaskId,kind,createdAt,text,expiresAt \
FROM peer_messages INDEXED BY peer_inbox_unread WHERE targetTaskId=?1 AND targetChildId=?2 AND state='inboxed' \
AND (expiresAt IS NULL OR expiresAt>?3) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL)) \
ORDER BY createdAt DESC,rowid DESC LIMIT 1";

const SQL_REMOTE_COUNTS: &str = "SELECT COUNT(*),COALESCE(SUM(CASE WHEN kind='ask' THEN 1 ELSE 0 END),0) \
FROM gemini_peer_messages INDEXED BY gemini_inbox_unread WHERE direction='inbound' AND taskId=?1 AND state='queued' \
AND (expiresAt IS NULL OR expiresAt>?2)";

const SQL_REMOTE_LATEST: &str = "SELECT id,senderTaskId,senderLabel,kind,createdAt,text,expiresAt \
FROM gemini_peer_messages INDEXED BY gemini_inbox_unread WHERE direction='inbound' AND taskId=?1 AND state='queued' \
AND (expiresAt IS NULL OR expiresAt>?2) \
ORDER BY createdAt DESC,rowid DESC LIMIT 1";

struct Latest {
    id: String,
    sender_task_id: Option<String>,
    sender_label: Option<String>,
    kind: String,
    created_at: String,
    text: String,
    expires_at: Option<String>,
}

fn latest_json(latest: &Latest) -> Value {
    let kind = match latest.kind.as_str() {
        "ask" | "reply" => latest.kind.as_str(),
        _ => "tell",
    };
    let text = if latest
        .sender_task_id
        .as_deref()
        .is_some_and(|id| id.starts_with("gemini-remote:"))
    {
        peer_preview::legacy_external_body(&latest.text)
    } else {
        &latest.text
    };
    json!({
        "id": latest.id,
        "senderTaskId": latest.sender_task_id,
        "senderLabel": latest.sender_label,
        "kind": kind,
        "createdAt": latest.created_at,
        "text": peer_preview::preview(text),
        "expiresAt": latest.expires_at,
    })
}

pub fn summary(
    db: &Connection,
    task: &str,
    child: &str,
    is_task: bool,
    now: &str,
) -> rusqlite::Result<Value> {
    let (mut unread, mut asks): (i64, i64) =
        db.query_row(SQL_LOCAL_COUNTS, params![task, child, now], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
    let mut latest = db
        .query_row(SQL_LOCAL_LATEST, params![task, child, now], |row| {
            Ok(Latest {
                id: row.get(0)?,
                sender_task_id: row.get(1)?,
                sender_label: None,
                kind: row.get(2)?,
                created_at: row.get(3)?,
                text: row.get(4)?,
                expires_at: row.get(5)?,
            })
        })
        .optional()?;
    if is_task {
        let (remote_unread, remote_asks): (i64, i64) =
            db.query_row(SQL_REMOTE_COUNTS, params![task, now], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        unread += remote_unread;
        asks += remote_asks;
        let remote = db
            .query_row(SQL_REMOTE_LATEST, params![task, now], |row| {
                Ok(Latest {
                    id: row.get(0)?,
                    sender_task_id: row.get(1)?,
                    sender_label: row.get(2)?,
                    kind: row.get(3)?,
                    created_at: row.get(4)?,
                    text: row.get(5)?,
                    expires_at: row.get(6)?,
                })
            })
            .optional()?;
        // Strict `>` mirrors TS: equal timestamps keep the local row.
        if let Some(remote) = remote {
            if latest
                .as_ref()
                .map_or(true, |current| remote.created_at > current.created_at)
            {
                latest = Some(remote);
            }
        }
    }
    let Some(latest) = latest.filter(|_| unread > 0) else {
        return Ok(json!({"unread": unread, "asks": asks}));
    };
    Ok(json!({"unread": unread, "asks": asks, "latest": latest_json(&latest)}))
}
