//! Outbound peer send from a Gemini child task to the virtual peer mailbox.
//! Mirrors `peerSendToVirtual` and `insertGeminiPeer` in crossHarnessTasks.ts.
//!
//! The caller has already verified the sender task binding, computed the
//! fingerprint and owns the transaction; `row` carries the old-TS outbound
//! message object with camelCase fields. This module computes the reply
//! chain depth and `createdAt`, keeps the idempotency conflict check, the
//! inbound reply validation, the depth cap and the queued-message cap, and
//! opens no transaction.

use super::{Error, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

const MAX_DEPTH: i64 = 8;
const MAX_PENDING: i64 = 6;

// Expiry matches `peerMessageExpired`: an instant at or before the supplied
// transaction time counts as expired, compared as UTC epoch milliseconds the
// same way the other Huddle SQL does.
const SQL_REPLY_LOOKUP: &str = "SELECT state,depth,\
(expiresAt IS NOT NULL AND \
CAST(strftime('%s',expiresAt) AS INTEGER)*1000+CAST(substr(strftime('%f',expiresAt),4) AS INTEGER) \
<= CAST(strftime('%s',?5) AS INTEGER)*1000+CAST(substr(strftime('%f',?5),4) AS INTEGER)) \
FROM gemini_peer_messages WHERE id=?1 AND parentId=?2 AND projectPath=?3 \
AND direction='inbound' AND taskId=?4";

const SQL_PENDING: &str =
    "SELECT COUNT(*) FROM gemini_peer_messages INDEXED BY gemini_outbox_pending \
WHERE direction='outbound' AND senderTaskId=?1 AND state='queued' AND (expiresAt IS NULL OR expiresAt>?2)";

const SQL_INSERT: &str = "INSERT INTO gemini_peer_messages(id,parentId,projectPath,\
direction,taskId,senderTaskId,senderChildId,senderLabel,replyTo,text,fingerprint,depth,state,\
error,roundId,requestId,createdAt,deliveredAt,claimedAt,completedAt,resultState,resultError,\
clientRequestId,kind,expiresAt) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,\
?16,?17,?18,?19,?20,?21,?22,?23,?24,?25)";

fn required<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    row.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Reject(format!("peer 消息缺少必填字段 {key}")))
}

fn optional<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str)
}

pub fn send(db: &rusqlite::Connection, row: &Value, now: &str) -> Result<Value> {
    let id = required(row, "id")?;
    let parent_id = required(row, "parentId")?;
    let project_path = required(row, "projectPath")?;
    let direction = required(row, "direction")?;
    let task_id = required(row, "taskId")?;
    let sender_task_id = required(row, "senderTaskId")?;
    let sender_label = required(row, "senderLabel")?;
    let text = required(row, "text")?;
    let fingerprint = required(row, "fingerprint")?;
    let state = required(row, "state")?;
    let kind = required(row, "kind")?;

    let sender_child_id = optional(row, "senderChildId");
    let reply_to = optional(row, "replyTo");
    let error = optional(row, "error");
    let round_id = optional(row, "roundId");
    let request_id = optional(row, "requestId");
    let delivered_at = optional(row, "deliveredAt");
    let claimed_at = optional(row, "claimedAt");
    let completed_at = optional(row, "completedAt");
    let result_state = optional(row, "resultState");
    let result_error = optional(row, "resultError");
    let client_request_id = optional(row, "clientRequestId");
    let expires_at = optional(row, "expiresAt");

    if let Some(key) = client_request_id {
        if let Some(existing) =
            super::peer_history_rows::virtual_sent(db, parent_id, sender_task_id, key)?
        {
            if existing["fingerprint"] != fingerprint
                || existing["senderTaskId"] != sender_task_id
                || existing["senderChildId"] != row["senderChildId"]
            {
                return Err(Error::Reject("请求 ID 已用于其他 peer 消息".into()));
            }
            return Ok(json!({"duplicate":true,"row":existing}));
        }
    }

    let depth = match reply_to.filter(|value| !value.is_empty()) {
        Some(reply_id) => {
            // The quoted message must be an inbound one delivered to this task.
            let reply = db
                .query_row(
                    SQL_REPLY_LOOKUP,
                    params![reply_id, parent_id, project_path, sender_task_id, now],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, Option<i64>>(2)?,
                        ))
                    },
                )
                .optional()?;
            let Some((reply_state, reply_depth, expired)) = reply else {
                return Err(Error::Reject(
                    "回复引用必须是远端送达本任务的 inbound 消息".into(),
                ));
            };
            if reply_state != "delivered" {
                return Err(Error::Reject("回复引用的远端消息尚未送达本任务".into()));
            }
            if expired == Some(1) {
                return Err(Error::Reject(
                    "回复引用的远端消息已过期，请新开一条 ask 或 tell".into(),
                ));
            }
            reply_depth + 1
        }
        None => 0,
    };
    if depth > MAX_DEPTH {
        return Err(Error::Reject(format!(
            "peer 自动往返已达上限（{} 轮），请交由父会话决定是否继续",
            MAX_DEPTH
        )));
    }

    let pending: i64 = db.query_row(SQL_PENDING, params![sender_task_id, now], |row| row.get(0))?;
    if pending >= MAX_PENDING {
        return Err(Error::Reject(
            "本任务发往远端的排队消息过多，请先等待现有消息被领取".into(),
        ));
    }

    db.execute(
        SQL_INSERT,
        params![
            id,
            parent_id,
            project_path,
            direction,
            task_id,
            sender_task_id,
            sender_child_id,
            sender_label,
            reply_to,
            text,
            fingerprint,
            depth,
            state,
            error,
            round_id,
            request_id,
            now,
            delivered_at,
            claimed_at,
            completed_at,
            result_state,
            result_error,
            client_request_id,
            kind,
            expires_at
        ],
    )?;
    Ok(json!({"duplicate": false, "depth": depth}))
}
