//! Send-side marks for one new peer message: retire the mailbox row it
//! replaces, enforce the per-pair delivery backlog cap, and stamp the quoted message
//! as answered. Mirrors the marked block in `sendPeer`
//! (crossHarnessTasks.ts), in the same order.
//!
//! The caller has already validated `replyTo` identity, authorization,
//! state and depth before the transaction, and owns the transaction itself;
//! this module opens none. The replacement UPDATE still re-checks every
//! original condition, and the reply UPDATE re-checks both parties'
//! task/child ids and the grant id, so a row changed after that validation
//! can still not be stamped.

use super::{Error, Result};
use rusqlite::params;
use serde_json::Value;

const SQL_REPLACE: &str = "UPDATE peer_messages SET state='failed',failedAt=?,completedAt=?,error='消息已被替换',replacedBy=? \
WHERE id=? AND senderTaskId=? AND senderChildId=? AND targetTaskId=? AND targetChildId=? AND grantId IS ? \
AND deliveryMode='mailbox' AND state='inboxed' AND kind!='reply' AND readAt IS NULL AND repliedAt IS NULL \
AND injectedAt IS NULL AND hintedAt IS NULL AND hintClaim IS NULL AND guide IS NULL AND (expiresAt IS NULL OR expiresAt>?)";

// Adapted from DevriesL/huddle 423ccdd, hub.rs::TargetQueue::waiting_from.
// Our durable queue releases a slot on confirmed injection. A claim or a
// preview can still fail. Explicit reads and replies have their own lifetime.
const SQL_WAITING: &str = "SELECT COUNT(*) FROM (SELECT 1 FROM peer_messages \
WHERE senderTaskId=? AND targetTaskId=? AND state='inboxed' AND injectedAt IS NULL \
AND (expiresAt IS NULL OR expiresAt>?) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL)) LIMIT 16)";

const SQL_REPLY: &str = "UPDATE peer_messages SET repliedAt=?,repliedBy=?, \
processedAt=CASE WHEN kind='ask' THEN COALESCE(processedAt,?) ELSE processedAt END, \
processedBy=CASE WHEN kind='ask' THEN COALESCE(processedBy,?) ELSE processedBy END, \
state=CASE WHEN state='inboxed' THEN 'read' ELSE state END,readAt=COALESCE(readAt,?) \
WHERE id=? AND senderTaskId=? AND senderChildId=? AND targetTaskId=? AND targetChildId=? AND grantId IS ? \
AND repliedAt IS NULL AND state IN ('inboxed','read','delivered') AND (expiresAt IS NULL OR expiresAt>?)";

/// Stamp the effective ack status onto the original explicit-handoff row.
/// `ackStatus IS NULL` plus the repliedAt stamp in SQL_REPLY keep a second
/// reply from ever rewriting the verdict; same identity/grant/expiry checks
/// as SQL_REPLY, so a row changed after validation matches nothing.
const SQL_ACK_STAMP: &str = "UPDATE peer_messages SET ackStatus=? \
WHERE id=? AND senderTaskId=? AND senderChildId=? AND targetTaskId=? AND targetChildId=? AND grantId IS ? \
AND ackPolicy IS NOT NULL AND ackStatus IS NULL AND state IN ('inboxed','read','delivered') AND (expiresAt IS NULL OR expiresAt>?)";

fn required<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    row.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Reject(format!("peer 消息缺少必填字段 {key}")))
}

fn optional<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str)
}

pub fn apply(
    db: &rusqlite::Connection,
    row: &Value,
    replace: Option<&str>,
    now: &str,
) -> Result<()> {
    let id = required(row, "id")?;
    let sender_task = required(row, "senderTaskId")?;
    let sender_child = required(row, "senderChildId")?;
    let target_task = required(row, "targetTaskId")?;
    let target_child = optional(row, "targetChildId");
    let grant_id = optional(row, "grantId");
    let delivery_mode = required(row, "deliveryMode")?;

    if let Some(replaced_id) = replace {
        let replaced = db.execute(
            SQL_REPLACE,
            params![
                now,
                now,
                id,
                replaced_id,
                sender_task,
                sender_child,
                target_task,
                target_child,
                grant_id,
                now
            ],
        )?;
        if replaced != 1 {
            return Err(Error::Reject(
                "只能替换同一收发双方、同一授权下尚未投递的有效未读消息".into(),
            ));
        }
    }
    if delivery_mode == "mailbox" {
        let waiting: i64 =
            db.query_row(SQL_WAITING, params![sender_task, target_task, now], |row| {
                row.get(0)
            })?;
        if waiting >= 16 {
            return Err(Error::Reject(
                "向该目标发送的待投递消息已达 16 条，请等待投递或指定 replaceMessageId 替换未投递消息".into(),
            ));
        }
    }
    // The host quotes messages into the group timeline and is not a peer
    // party, so host sends never stamp the quoted row. An explicit ack reply
    // is the one exception: its verdict is stamped below even from the host,
    // in this same transaction, while ordinary host quotes stay unstamped.
    if sender_task != "host" {
        if let Some(reply_id) = optional(row, "replyTo") {
            let answered = db.execute(
                SQL_REPLY,
                params![
                    now,
                    id,
                    now,
                    sender_child,
                    now,
                    reply_id,
                    target_task,
                    target_child,
                    sender_task,
                    sender_child,
                    grant_id,
                    now
                ],
            )?;
            if answered != 1 {
                return Err(Error::Reject("引用的消息已回复、过期或已失效".into()));
            }
        }
    }
    if let Some(reply_id) = optional(row, "replyTo") {
        if let Some(status) = optional(row, "ackStatus") {
            let stamped = db.execute(
                SQL_ACK_STAMP,
                params![
                    status,
                    reply_id,
                    target_task,
                    target_child,
                    sender_task,
                    sender_child,
                    grant_id,
                    now
                ],
            )?;
            if stamped != 1 {
                return Err(Error::Reject(
                    "引用的交接已回执、过期或状态不匹配".into(),
                ));
            }
        }
    }
    Ok(())
}
