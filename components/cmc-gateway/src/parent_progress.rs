//! Progress hints have their own cursor. A tool-result acknowledgement must
//! never consume a receipt, or overwrite a different approval or result.
use rusqlite::{params, Connection, Error, Result, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashMap;

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key].as_str().ok_or(Error::InvalidQuery)
}

fn acknowledge(db: &Connection, parent: &str, claim: &Value, now: &str) -> Result<bool> {
    let id = text(claim, "id")?;
    if claim["kind"] == "ask" {
        return crate::progress_owner::claim(db, parent, id, now);
    }
    let mark = text(claim, "mark")?;
    // Match the current source of the hint as well as the previous cursor.
    // A late ACK for a blocker must not hide the next blocker on this round.
    let changed=db.execute("UPDATE rounds AS r SET progressSeen=?1
        WHERE id=?2 AND progressSeen IS ?3 AND notifyParent=1
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=r.taskId AND t.parentId=?4)
        AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)
        AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion)
        AND (deliveryUncertainAt IS NULL OR deliveryUncertainVersion IS NOT resultVersion)
        AND (batchId IS NULL OR EXISTS(SELECT 1 FROM batches b WHERE b.id=r.batchId AND b.parentId=?4
            AND b.delivery IN ('passive','passive_then_barrier') AND (b.receiptOutcome IS NULL OR b.receiptOutcome='passive')))
        AND CASE WHEN resultVersion IS NOT NULL THEN resultVersion=?1
                 WHEN queueState='cancelled' OR localState='cancelled' THEN ?1='cancelled'
                 WHEN approvalNoticeAt IS NOT NULL THEN approvalQuestionId IS NULL AND ?1='approval:'||approvalNoticeAt
                 WHEN leaseNoticeAt IS NOT NULL THEN ?1='lease:'||leaseNoticeAt
                 ELSE substr(?1,1,4)='run:' END",params![mark,id,claim["previous"].as_str(),parent])?;
    Ok(changed == 1)
}

fn change(row: &Value, live: &Value, now: i64) -> Option<(u8, String, &'static str)> {
    let state = row["state"].as_str();
    let version = row["resultVersion"].as_str();
    let previous = row["progressSeen"].as_str();
    let cancelled = row["queueState"] == "cancelled" || row["localState"] == "cancelled";
    let (mark, label, priority) = if let Some(version) = version {
        let (label, priority) = match state? {
            "failed" => ("失败", 0),
            "completed" => ("完成", 1),
            "interrupted" => ("中断", 1),
            "cancelled" => ("取消", 1),
            _ => return None,
        };
        (version.to_owned(), label, priority)
    } else if cancelled {
        ("cancelled".to_owned(), "取消", 1)
    } else if let Some(at) = row["approvalNoticeAt"].as_str() {
        if row["approvalQuestionId"].is_string() {
            return None;
        }
        (format!("approval:{at}"), "待审批", 1)
    } else if let Some(at) = row["leaseNoticeAt"].as_str() {
        (format!("lease:{at}"), "等待写租约", 1)
    } else {
        let at = live[row["id"].as_str()?].as_i64()?;
        (format!("run:{now}:{at}"), "有新进展", 2)
    };
    (previous != Some(&mark)).then_some((priority, mark, label))
}

fn collect(
    db: &Connection,
    input: &Value,
    parent: &str,
    stamp: &str,
    immediate: bool,
) -> Result<Value> {
    let now = input["nowMs"].as_i64().ok_or(Error::InvalidQuery)?;
    let live = &input["live"];
    let rows = crate::progress_candidates::read(db, parent, live, now)?;
    let mut changes: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let (priority, mark, label) = change(row, live, now)?;
            Some((priority, row, mark, label))
        })
        .collect();
    changes.sort_by_key(|v| v.0);
    let mut hints = Vec::new();
    let mut tally = HashMap::new();
    for (_, row, mark, status) in changes.into_iter().take(3) {
        let claim =
            json!({"kind":"round","id":row["id"],"previous":row["progressSeen"],"mark":mark});
        if immediate && !acknowledge(db, parent, &claim, stamp)? {
            continue;
        }
        let count = if let Some(batch) = row["batchId"].as_str() {
            if !tally.contains_key(batch) {
                let summary=db.query_row("SELECT count(*),count(CASE WHEN resultVersion IS NOT NULL OR queueState='cancelled' THEN 1 END)
                    FROM rounds WHERE batchId=?",[batch],|r|Ok(format!(" {}/{}",r.get::<_,i64>(1)?,r.get::<_,i64>(0)?)))?;
                tally.insert(batch, summary);
            }
            &tally[batch]
        } else {
            ""
        };
        hints.push(json!({"status":status,"count":count,"name":row["name"],"taskId":row["taskId"],"claim":claim}));
    }
    let asks = if hints.len() < 3 {
        crate::progress_owner::pending(db, parent, stamp)?
    } else {
        Vec::new()
    };
    Ok(json!({"status":"progress","hints":hints,"asks":asks}))
}

pub fn run(db: &mut Connection, input: &Value) -> Result<Value> {
    let parent = text(input, "parentId")?;
    let action = text(input, "action")?;
    if action == "unread" {
        let limit = input["limit"]
            .as_i64()
            .ok_or(Error::InvalidQuery)?
            .clamp(1, 100);
        return Ok(
            json!({"status":"unread","rows":crate::progress_unread::read(db,parent,limit)?}),
        );
    }
    let now = text(input, "now")?;
    if action == "owner" {
        let claimed = crate::progress_owner::claim(db, parent, text(input, "id")?, now)?;
        return Ok(json!({"status":"owner","claimed":claimed}));
    }
    let immediate = action == "take";
    let claims = input["claims"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let behavior = if immediate || !claims.is_empty() {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = db.transaction_with_behavior(behavior)?;
    for claim in claims {
        acknowledge(&tx, parent, claim, now)?;
    }
    let result = collect(&tx, input, parent, now, immediate)?;
    tx.commit()?;
    Ok(result)
}
