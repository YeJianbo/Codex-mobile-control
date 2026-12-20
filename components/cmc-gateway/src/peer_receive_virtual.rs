//! Inbound remote peer send into a Gemini child task's mailbox.
//! Mirrors the inbound branch of `geminiPeerSend` and `insertGeminiPeer` in
//! crossHarnessTasks.ts.
//!
//! The caller has already resolved the canonical project, computed the
//! fingerprint and owns the IMMEDIATE transaction; `row` carries the
//! old-TS inbound message object with camelCase fields, `child` is the
//! target task's child id and `task_project` its raw projectPath. This module
//! rechecks the task binding, keeps the request-id replay check, validates
//! the quoted outbound message, computes the reply depth and inserts the row.

use super::peer_send::{Error, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

const MAX_DEPTH: i64 = 8;

const SQL_REPLY_LOOKUP: &str = "SELECT state,depth,\
(expiresAt IS NOT NULL AND \
CAST(strftime('%s',expiresAt) AS INTEGER)*1000+CAST(substr(strftime('%f',expiresAt),4) AS INTEGER) \
<= CAST(strftime('%s',?6) AS INTEGER)*1000+CAST(substr(strftime('%f',?6),4) AS INTEGER)) \
FROM gemini_peer_messages WHERE id=?1 AND parentId=?2 AND projectPath=?3 \
AND direction='outbound' AND senderTaskId=?4 AND senderChildId=?5";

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

pub fn receive(
    db: &rusqlite::Connection,
    row: &Value,
    child: &str,
    task_project: &str,
    now: &str,
) -> Result<Value> {
    let id = required(row, "id")?;
    let parent_id = required(row, "parentId")?;
    let project_path = required(row, "projectPath")?;
    let direction = required(row, "direction")?;
    let task_id = required(row, "taskId")?;
    let sender_label = required(row, "senderLabel")?;
    let text = required(row, "text")?;
    let fingerprint = required(row, "fingerprint")?;
    let state = required(row, "state")?;
    let kind = required(row, "kind")?;

    let sender_task_id = optional(row, "senderTaskId");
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

    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=?1 AND parentId=?2 AND childId=?3 \
         AND hidden=0 AND projectPath=?4)",
        params![task_id, parent_id, child, task_project],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(Error::Reject(
            "peer 目标必须是当前 Gemini 父项该项目下已授权的子任务".into(),
        ));
    }

    if let Some(key) = client_request_id {
        if let Some(existing) =
            super::peer_history_rows::virtual_received(db, parent_id, task_id, key)?
        {
            if existing["fingerprint"] != fingerprint {
                return Err(Error::Reject("请求 ID 已用于其他 peer 消息".into()));
            }
            return Ok(json!({"duplicate":true,"row":existing}));
        }
    }

    let depth = match reply_to.filter(|value| !value.is_empty()) {
        Some(reply_id) => {
            // The quoted drop must have been claimed by the remote for this
            // exact child, parent and canonical project.
            let reply = db
                .query_row(
                    SQL_REPLY_LOOKUP,
                    params![
                        reply_id,
                        parent_id,
                        project_path,
                        task_id,
                        child,
                        now
                    ],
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
                    "回复引用必须是该任务发往远端的消息".into(),
                ));
            };
            if reply_state != "claimed" {
                return Err(Error::Reject("回复引用的消息仍未被远端领取".into()));
            }
            if expired == Some(1) {
                return Err(Error::Reject("回复引用的消息已过期".into()));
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
    Ok(json!({
        "duplicate": false,
        "createdAt": now,
        "depth": depth,
        "expiresAt": expires_at
    }))
}
