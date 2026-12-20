//! A receipt consumes only the result versions observed by its parent.
//! Return notice headers for post-commit suppression, never completion bodies.
use ring::digest::{digest, SHA256};
use rusqlite::{params, Connection, Error, OptionalExtension, Result, Row, TransactionBehavior};
use serde_json::{json, Value};

fn header(row: &Row<'_>) -> Result<Value> {
    Ok(json!({
        "id":row.get::<_,String>(0)?, "taskId":row.get::<_,String>(1)?,
        "resultVersion":row.get::<_,Option<String>>(2)?,
        "notificationId":row.get::<_,Option<String>>(3)?,
        "approvalNoticeAt":row.get::<_,Option<String>>(4)?,
        "approvalQuestionId":row.get::<_,Option<String>>(5)?,
        "leaseNoticeAt":row.get::<_,Option<String>>(6)?,
        "pending":row.get::<_,bool>(7)?,
    }))
}

// Return only identities that can still be waiting in the parent mailbox.
// Snapshot them before commit so a later followup cannot be withdrawn.
pub(crate) fn withdraw(db: &Connection, task: &str) -> Result<Vec<Value>> {
    let mut query = db.prepare(
        "SELECT id,taskId,resultVersion,notificationId,approvalNoticeAt,approvalQuestionId,leaseNoticeAt,0
         FROM rounds WHERE taskId=?1
           AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion OR resultVersion IS NULL)
           AND (resultVersion IS NOT NULL OR notificationId IS NOT NULL OR approvalNoticeAt IS NOT NULL
             OR approvalQuestionId IS NOT NULL OR leaseNoticeAt IS NOT NULL) ORDER BY rowid",
    )?;
    let rows = query.query_map([task], header)?;
    rows.collect()
}

#[path = "notice_legacy.rs"]
mod legacy;
use legacy::{legacy_round,matches_legacy};

// Read only the header on the hot path. Decode a legacy completion only when
// the denormalized resultVersion is missing.
fn legacy_version(payload: Option<String>) -> String {
    let v = payload
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or(Value::Null);
    if let Some(version) = v["version"].as_str().filter(|s| !s.is_empty()) {
        return version.into();
    }
    let seed = match (v["state"].as_str(), v["result"].as_str()) {
        (Some(state), Some(result)) => json!([state, result, v["error"].as_str().unwrap_or("")]),
        _ => json!(["completed", "", ""]),
    };
    crate::terminal_payload::hex(&digest(&SHA256, seed.to_string().as_bytes()).as_ref()[..8])
}

pub fn outcome(db: &mut Connection, input: &Value) -> Result<Value> {
    let field = |key: &str| input[key].as_str().ok_or(Error::InvalidQuery);
    let now = field("now")?;
    if input["action"] == "consumeRound" {
        let (round, task, version) = (field("roundId")?, field("taskId")?, field("version")?);
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let prior=tx.query_row("SELECT id,taskId,resultVersion,notificationId,approvalNoticeAt,approvalQuestionId,leaseNoticeAt,
            wakePendingAt IS NOT NULL,batchId FROM rounds WHERE id=? AND taskId=?",params![round,task],|r|Ok((header(r)?,r.get::<_,Option<String>>(8)?))).optional()?;
        let Some((row, batch)) = prior else {
            return Ok(json!({"status":"missing"}));
        };
        let count=tx.execute("UPDATE rounds SET parentConsumedAt=CASE WHEN parentConsumedVersion=?1 THEN coalesce(parentConsumedAt,?2) ELSE ?2 END,
            parentConsumedVersion=?1,wakePendingAt=NULL,noticeToken=NULL,noticeUntilMs=NULL WHERE id=?3 AND taskId=?4 AND (resultVersion=?1 OR
            (resultVersion IS NULL AND CASE WHEN json_valid(completion) THEN json_extract(completion,'$.version')=?1 END))",params![version,now,round,task])?;
        if count == 0 {
            return Ok(json!({"status":"superseded"}));
        }
        // A stale recovery pass can consume its own round, never withdraw
        // notifications belonging to a follow-up committed in the meantime.
        let withdrawals = if input["withdraw"] == true && tx.query_row(
            "SELECT id=?1 FROM rounds WHERE taskId=?2 ORDER BY rowid DESC LIMIT 1",
            params![round, task], |r| r.get::<_, bool>(0),
        )? {
            withdraw(&tx, task)?
        } else {
            Vec::new()
        };
        tx.commit()?;
        return Ok(json!({"status":"written","row":row,"batchId":batch,"withdrawals":withdrawals}));
    }
    let id = field("notificationId")?;
    let sent = match field("outcome")? {
        "sent" => true,
        "uncertain" => false,
        _ => return Err(Error::InvalidQuery),
    };
    let error = input["error"].as_str();
    let batch = db
        .query_row("SELECT id FROM batches WHERE receiptId=?", [id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    if let Some(batch) = batch {
        if sent {
            db.execute("UPDATE batches SET receiptNotifiedAt=coalesce(receiptNotifiedAt,?1),receiptNotifiedVersion=coalesce(receiptNotifiedVersion,receiptVersion,?2),
                receiptError=NULL,receiptOutcome='notified',receiptWakePendingAt=NULL,receiptClaimAt=NULL WHERE id=?3 AND receiptId=?4 AND receiptOutcome IS NULL",
                params![now,legacy_version(None),batch,id])?;
        } else {
            db.execute("UPDATE batches SET receiptError=? WHERE id=? AND receiptId=? AND receiptOutcome IS NULL",params![error,batch,id])?;
        }
        return Ok(json!({"status":"written"}));
    }
    let mut round = db
        .query_row("SELECT id FROM rounds WHERE notificationId=?", [id], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    if round.is_none() {
        if let Some(hint) = input["roundHint"].as_str() {
            round = db
                .query_row("SELECT id FROM rounds WHERE id=?", [hint], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?;
        }
        if round.is_none() {
            round = legacy_round(db, id, None)?;
        }
    }
    let Some(round) = round else {
        return Ok(json!({"status":"superseded"}));
    };
    let prior = db
        .query_row(
            "SELECT resultVersion,CASE WHEN resultVersion IS NULL THEN completion END FROM rounds
        WHERE id=? AND (notificationId IS NULL OR notificationId=?)",
            params![round, id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                ))
            },
        )
        .optional()?;
    let Some((version, payload)) = prior else {
        return Ok(json!({"status":"superseded"}));
    };
    let version = version.unwrap_or_else(|| legacy_version(payload));
    let changes=db.execute("UPDATE rounds SET notificationId=coalesce(notificationId,?1),resultVersion=coalesce(resultVersion,?2),
        deliveredAt=CASE WHEN NOT ?3 THEN deliveredAt WHEN deliveredVersion IS ?2 THEN coalesce(deliveredAt,?4) ELSE ?4 END,deliveredVersion=CASE WHEN ?3 THEN ?2 ELSE deliveredVersion END,
        deliveryUncertainAt=CASE WHEN ?3 THEN deliveryUncertainAt WHEN deliveryUncertainVersion IS ?2 THEN coalesce(deliveryUncertainAt,?4) ELSE ?4 END,deliveryUncertainVersion=CASE WHEN ?3 THEN deliveryUncertainVersion ELSE ?2 END,
        notificationError=?5 WHERE id=?6 AND (notificationId IS NULL OR notificationId=?1) AND (resultVersion IS NULL OR resultVersion=?2)
        AND (?3 OR deliveredVersion IS NOT ?2)",params![id,version,sent,now,error,round])?;
    Ok(json!({"status":if changes==1{"written"}else{"superseded"}}))
}

pub fn write(db: &mut Connection, input: &Value) -> Result<Value> {
    let field = |key: &str| input[key].as_str().ok_or(Error::InvalidQuery);
    let (receipt, version, parent, now) = (
        field("receiptId")?,
        field("version")?,
        field("parentId")?,
        field("now")?,
    );
    let legacy = if receipt.starts_with("cross-result-")
        && !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM rounds WHERE notificationId=?)",
            [receipt],
            |r| r.get::<_, bool>(0),
        )? {
        legacy_round(db, receipt, Some(parent))?
    } else {
        None
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let batch=tx.query_row("SELECT id,parentId,receiptVersion,receiptAckedVersion,receiptNotifiedVersion FROM batches WHERE receiptId=?",
        [receipt],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?))).optional()?;
    if let Some((id, owner, current, acked, notified)) = batch {
        if owner != parent {
            return Ok(json!({"error":"回执不存在或不属于当前会话"}));
        }
        if current.is_none() {
            return Ok(json!({"error":"批次尚未形成完成回执"}));
        }
        if current.as_deref() != Some(version) {
            return Ok(json!({"error":"回执版本已更新，请重新读取"}));
        }
        if acked.as_deref() == Some(version) {
            return Ok(json!({"status":"acked","batchId":id,"alreadyAcked":true,"rows":[]}));
        }
        let changed=tx.execute("UPDATE batches SET receiptAckedAt=?1,receiptAckedVersion=?2,receiptOutcome='acked',
            receiptWakePendingAt=NULL,receiptClaimAt=NULL WHERE id=?3 AND parentId=?4 AND receiptId=?5 AND receiptVersion=?2
            AND CASE WHEN json_valid(receiptPayload) THEN json_extract(receiptPayload,'$.version')=?2
            AND json_type(receiptPayload,'$.members')='array' END",params![now,version,id,parent,receipt])?;
        if changed != 1 {
            return Ok(json!({"error":"批次回执内容不可用"}));
        }
        let rows = {
            let mut query=tx.prepare("SELECT r.id,r.taskId,r.resultVersion,r.notificationId,r.approvalNoticeAt,
                r.approvalQuestionId,r.leaseNoticeAt,r.wakePendingAt IS NOT NULL
                FROM batches b,json_each(b.receiptPayload,'$.members') j
                JOIN batch_members m ON m.batchId=b.id AND m.parentId=b.parentId
                    AND m.roundId=json_extract(j.value,'$.roundId') AND m.taskId=json_extract(j.value,'$.taskId')
                JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId
                WHERE b.id=? AND r.resultVersion=json_extract(j.value,'$.resultVersion') AND r.completion IS NOT NULL
                AND (r.parentConsumedAt IS NULL OR r.parentConsumedVersion IS NOT r.resultVersion) ORDER BY j.key")?;
            let rows = query
                .query_map([&id], header)?
                .collect::<Result<Vec<_>>>()?;
            rows
        };
        for row in &rows {
            let changes=tx.execute("UPDATE rounds SET parentConsumedAt=?,parentConsumedVersion=resultVersion,wakePendingAt=NULL,
                noticeToken=NULL,noticeUntilMs=NULL WHERE id=? AND resultVersion=?",params![now,row["id"].as_str(),row["resultVersion"].as_str()])?;
            if changes != 1 {
                return Err(Error::InvalidQuery);
            }
        }
        tx.commit()?;
        return Ok(
            json!({"status":"acked","batchId":id,"alreadyAcked":false,"pending":notified.as_deref()!=Some(version),"rows":rows}),
        );
    }
    let row=tx.query_row("SELECT r.id,r.taskId,r.resultVersion,r.notificationId,r.approvalNoticeAt,r.approvalQuestionId,
        r.leaseNoticeAt,r.wakePendingAt IS NOT NULL,t.parentId,r.batchId,
        CASE WHEN json_valid(r.completion) THEN coalesce(r.resultVersion,json_extract(r.completion,'$.version')) END,
        r.parentConsumedAt IS NOT NULL AND r.parentConsumedVersion IS ?3,r.notifyParent
        FROM rounds r JOIN tasks t ON t.id=r.taskId WHERE r.notificationId=?1 OR r.id=?2
        ORDER BY r.notificationId IS ?1 DESC LIMIT 1",params![receipt,legacy,version],
        |r| Ok((header(r)?,r.get::<_,String>(8)?,r.get::<_,Option<String>>(9)?,r.get::<_,Option<String>>(10)?,r.get::<_,bool>(11)?,r.get::<_,i64>(12)?))).optional()?;
    let Some((notice, owner, batch, current, already, notify)) = row else {
        return Ok(json!({"error":"回执不存在或已失效"}));
    };
    if owner != parent {
        return Ok(json!({"error":"回执不存在或不属于当前会话"}));
    }
    let round = notice["id"].as_str().ok_or(Error::InvalidQuery)?;
    let task = notice["taskId"].as_str().ok_or(Error::InvalidQuery)?;
    if current.is_none()
        || (notice["notificationId"] != receipt
            && (notify != 1
                || legacy.as_deref() != Some(round)
                || !matches_legacy(receipt, round, task, notice["resultVersion"].as_str())))
    {
        return Ok(json!({"error":"回执不存在或已失效"}));
    }
    if current.as_deref() != Some(version) {
        return Ok(json!({"error":"回执版本已更新，请重新读取"}));
    }
    if !already {
        let changed=tx.execute("UPDATE rounds SET parentConsumedAt=?,parentConsumedVersion=?,wakePendingAt=NULL,noticeToken=NULL,noticeUntilMs=NULL
            WHERE id=? AND taskId=?",params![now,version,round,task])?;
        if changed != 1 {
            return Err(Error::InvalidQuery);
        }
    }
    tx.commit()?;
    Ok(json!({"status":"acked","alreadyAcked":already,"settleBatch":batch,"rows":[notice]}))
}
