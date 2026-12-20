//! Check queued parent wakes against one read snapshot without returning
//! completion bodies, task prompts or unrelated receipts to the gateway.
#[path = "notice_legacy.rs"]
mod legacy;
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde_json::{json, Value};

fn check(db: &Connection, input: &Value) -> Result<Value> {
    let id = input["id"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    if let Some(round) = input["blockedRound"].as_str() {
        let row = db.query_row(
            "SELECT t.childId,r.approvalQuestionId,
                r.approvalNoticeAt IS NOT NULL AND t.childId IS NOT NULL,
                (coalesce(r.localState,'')='' AND coalesce(r.queueState,'')=''),
                r.leaseNoticeAt IS NOT NULL AND r.queueState IS 'queued' AND coalesce(r.queueReason,'') LIKE '写租约冲突%'
             FROM rounds r JOIN tasks t ON t.id=r.taskId
             WHERE r.id=?1 AND t.hidden=0 AND r.notifyParent=1 AND r.completion IS NULL
             AND r.rowid=(SELECT max(rowid) FROM rounds WHERE taskId=r.taskId)",
            [round], |r| {
                if input["lease"] == true { return Ok(Value::Bool(r.get(4)?)); }
                let question: Option<String> = r.get(1)?;
                if !r.get::<_,bool>(2)? || (question.is_some() && !r.get::<_,bool>(3)?) {
                    return Ok(Value::Bool(false));
                }
                Ok(json!({"childId":r.get::<_,String>(0)?,"question":question}))
            },
        ).optional()?;
        return Ok(row.unwrap_or(Value::Bool(false)));
    }
    let batch = db.query_row(
        "SELECT receiptVersion IS NULL OR (
            receiptAckedVersion IS NOT receiptVersion AND (receiptOutcome IS NULL OR receiptOutcome='notified')
            AND (delivery!='passive_then_barrier' OR NOT EXISTS(
              SELECT 1 FROM batch_members m JOIN rounds r ON r.id=m.roundId WHERE m.batchId=b.id
                AND (r.deliveredAt IS NOT NULL OR r.deliveryUncertainAt IS NOT NULL)))
            AND EXISTS(SELECT 1 FROM batch_members m JOIN rounds r ON r.id=m.roundId WHERE m.batchId=b.id
              AND (r.parentConsumedAt IS NULL OR r.parentConsumedVersion IS NOT r.resultVersion)
              AND (r.parentStopAt IS NULL OR (r.queueState IS NOT 'cancelled' AND r.localState IS NOT 'cancelled'
                AND coalesce(CASE WHEN json_valid(r.completion) THEN json_extract(r.completion,'$.state') END,r.localState,'') NOT IN ('cancelled','interrupted'))))
         ) FROM batches b WHERE receiptId=?1",
        [id], |r| r.get::<_,bool>(0),
    ).optional()?;
    if let Some(ok) = batch {
        return Ok(Value::Bool(ok));
    }
    let mut round: Option<String> = db
        .query_row("SELECT id FROM rounds WHERE notificationId=?1", [id], |r| {
            r.get(0)
        })
        .optional()?;
    if round.is_none() {
        if let Some(hint) = input["roundHint"].as_str() {
            round = db
                .query_row("SELECT id FROM rounds WHERE id=?1", [hint], |r| r.get(0))
                .optional()?;
        }
        if round.is_none() {
            round = legacy::legacy_round(db, id, None)?;
        }
    }
    let Some(round) = round else {
        let receipt = id
            .strip_prefix("cross-result-")
            .or_else(|| id.strip_prefix("cross-batch-"));
        return Ok(Value::Bool(!receipt.is_some_and(|v| {
            v.len() == 64
                && v.bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        })));
    };
    let ok = db.query_row(
        "SELECT CASE WHEN coalesce(r.notificationId,'')='' THEN r.parentNotifiedAt IS NULL
                 AND r.parentConsumedAt IS NULL AND r.deliveredAt IS NULL AND r.deliveryUncertainAt IS NULL
             ELSE r.notificationId=?2 AND
                 (r.parentConsumedAt IS NULL OR (coalesce(r.resultVersion,'')<>'' AND r.parentConsumedVersion IS NOT r.resultVersion)) AND
                 (r.deliveredAt IS NULL OR (coalesce(r.resultVersion,'')<>'' AND r.deliveredVersion IS NOT r.resultVersion)) AND
                 (r.deliveryUncertainAt IS NULL OR (coalesce(r.resultVersion,'')<>'' AND r.deliveryUncertainVersion IS NOT r.resultVersion)) END
         FROM rounds r JOIN tasks t ON t.id=r.taskId
         WHERE r.id=?1 AND t.hidden=0 AND r.notifyParent=1 AND coalesce(r.completion,'')<>''
           AND r.rowid=(SELECT max(rowid) FROM rounds WHERE taskId=r.taskId)
           AND NOT EXISTS(SELECT 1 FROM batches b WHERE b.id=r.batchId AND b.delivery='passive_then_barrier' AND b.receiptId IS NOT NULL)",
        params![round,id], |r| r.get::<_,bool>(0)
    ).optional()?.unwrap_or(false);
    Ok(Value::Bool(ok))
}

fn blocked_header(db: &Connection, input: &Value, round_id: &str) -> Result<Value> {
    let task_id = input["taskId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let parent_id = input["parentId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let row = db
        .query_row(
            "SELECT r.id,r.taskId,r.resultVersion,r.notificationId,
                    r.approvalNoticeAt,r.approvalQuestionId,r.leaseNoticeAt,b.delivery
               FROM rounds r
               JOIN tasks t ON t.id=r.taskId AND t.parentId=?3 AND t.hidden=0
               LEFT JOIN batches b ON b.id=r.batchId
              WHERE r.id=?1 AND r.taskId=?2
                AND r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
                AND (r.batchId IS NULL OR (b.id IS NOT NULL AND b.parentId=?3))
              LIMIT 1",
            params![round_id, task_id, parent_id],
            |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "taskId": row.get::<_, String>(1)?,
                    "resultVersion": row.get::<_, Option<String>>(2)?,
                    "notificationId": row.get::<_, Option<String>>(3)?,
                    "approvalNoticeAt": row.get::<_, Option<String>>(4)?,
                    "approvalQuestionId": row.get::<_, Option<String>>(5)?,
                    "leaseNoticeAt": row.get::<_, Option<String>>(6)?,
                    "delivery": row.get::<_, Option<String>>(7)?,
                }))
            },
        )
        .optional()?;
    Ok(row.unwrap_or(json!({"missing": true})))
}

fn question(db: &Connection, input: &Value, child_id: &str) -> Result<Value> {
    let hint_task_id = input
        .get("hintTaskId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let row = db
        .query_row(
            "SELECT t.id,t.parentId,t.childId,t.model,t.name,
                    r.id,r.taskId,r.batchId,COALESCE(r.notifyParent,0),r.approvalNoticeAt,r.approvalQuestionId,
                    (r.completion IS NOT NULL AND r.completion<>'') AS hasCompletion,
                    r.localState,r.queueState
               FROM tasks t
               JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
              WHERE t.hidden=0 AND t.id=COALESCE((SELECT id FROM tasks WHERE childId=?1),?2)
                AND (t.childId=?1 OR (t.childId IS NULL AND t.id=?2))
              LIMIT 1",
            params![child_id, hint_task_id],
            |row| {
                Ok(json!({
                    "task": {
                        "id": row.get::<_, String>(0)?,
                        "parentId": row.get::<_, String>(1)?,
                        "childId": row.get::<_, Option<String>>(2)?,
                        "model": row.get::<_, String>(3)?,
                        "name": row.get::<_, Option<String>>(4)?,
                    },
                    "round": {
                        "id": row.get::<_, String>(5)?,
                        "taskId": row.get::<_, String>(6)?,
                        "batchId": row.get::<_, Option<String>>(7)?,
                        "notifyParent": row.get::<_, i64>(8)?,
                        "approvalNoticeAt": row.get::<_, Option<String>>(9)?,
                        "approvalQuestionId": row.get::<_, Option<String>>(10)?,
                        "hasCompletion": row.get::<_, bool>(11)?,
                        "localState": row.get::<_, Option<String>>(12)?,
                        "queueState": row.get::<_, Option<String>>(13)?,
                    },
                }))
            },
        )
        .optional()?;
    Ok(row.unwrap_or_else(|| json!({"missing": true})))
}

pub fn run(db: &Connection, input: &Value) -> Result<Value> {
    if let Some(child_id) = input["childId"].as_str().filter(|id| !id.is_empty()) {
        return question(db, input, child_id);
    }
    if let Some(round) = input["header"].as_str() {
        if input["blocked"] == true {
            return blocked_header(db, input, round);
        }
        // Only legacy receipts without a version need completion text. Bind
        // visibility and the batch policy to the same snapshot as the round.
        let mut stmt = db.prepare(
            "SELECT r.rowid,r.roundInputTokens,r.roundCachedTokens,r.id,r.batchId,r.notifyParent,
                    r.notificationError,r.notificationId,r.resultVersion,r.noticeToken,
                    r.parentConsumedAt,r.parentConsumedVersion,r.parentNotifiedAt,r.parentNotifiedVersion,
                    r.deliveredAt,r.deliveredVersion,r.deliveryUncertainAt,r.deliveryUncertainVersion,
                    r.wakePendingAt,r.parentStopAt,
                    CASE WHEN (r.parentNotifiedAt IS NOT NULL AND r.parentNotifiedVersion IS NULL)
                           OR (r.parentConsumedAt IS NOT NULL AND r.parentConsumedVersion IS NULL)
                         THEN r.completion END AS completion,
                    r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId) AS currentRound,
                    coalesce(b.wakeOn='all' OR b.delivery IN ('wait','passive'),0) AS barrierOnly
               FROM rounds r JOIN tasks t ON t.id=r.taskId LEFT JOIN batches b ON b.id=r.batchId
              WHERE r.id=?1 AND t.id=?2 AND t.hidden=0",
        )?;
        let names = stmt.column_names().into_iter().map(str::to_owned).collect::<Vec<_>>();
        let mut rows = stmt.query(params![round, input["taskId"].as_str().ok_or(rusqlite::Error::InvalidQuery)?])?;
        let Some(row) = rows.next()? else {
            return Ok(json!({"missing": true}));
        };
        return crate::task_listing::task_row(row, &names).map_err(|_| rusqlite::Error::InvalidQuery);
    }
    let notices = input["notices"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    notices
        .iter()
        .map(|n| check(db, n))
        .collect::<Result<Vec<_>>>()
        .map(Value::Array)
}
