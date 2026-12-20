//! Early fatal-alert claim for one `passive_then_barrier` batch.
//! Mirrors the fatal branch of TS `settleBatchBarrierOnce`: the caller owns
//! the IMMEDIATE transaction and has already found a still-pending member
//! set with an unconsumed fatal target. This file only re-checks the batch,
//! the fixed members and the target completion inside that transaction,
//! then stamps the claim with the original CAS. It never opens a transaction.

use rusqlite::{params, OptionalExtension};
use serde_json::Value;

fn field<'a>(notice: &'a Value, key: &str) -> Option<&'a str> {
    notice.get(key).and_then(Value::as_str)
}

pub fn claim(
    db: &rusqlite::Connection,
    batch: &str,
    parent: &str,
    round: &str,
    version: &str,
    now: &str,
) -> rusqlite::Result<Option<serde_json::Value>> {
    let batch_open = db
        .query_row(
            "SELECT 1 FROM batches WHERE id=?1 AND parentId=?2 \
             AND delivery='passive_then_barrier' \
             AND receiptId IS NULL AND receiptOutcome IS NULL LIMIT 1",
            params![batch, parent],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !batch_open {
        return Ok(None);
    }

    // No fixed member may already carry a notification/delivery stamp:
    // one stamped member spends or suppresses this batch's single wake.
    let stamped = db
        .query_row(
            "SELECT 1 FROM batch_members m JOIN rounds r ON r.id=m.roundId \
             WHERE m.batchId=?1 AND m.parentId=?2 \
             AND (r.parentNotifiedAt IS NOT NULL OR r.deliveredAt IS NOT NULL \
                  OR r.deliveryUncertainAt IS NOT NULL) LIMIT 1",
            params![batch, parent],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if stamped {
        return Ok(None);
    }

    // The target must be a fixed member of this batch, and its persisted
    // completion must name this exact version, round, parent and task.
    // A missing notificationId is filled from the completion below; an
    // existing one must already be the completion's id.
    let target = db
        .query_row(
            "SELECT r.completion,r.resultVersion,r.taskId,r.notificationId \
             FROM rounds r JOIN batch_members m \
             ON m.roundId=r.id AND m.batchId=?2 AND m.parentId=?3 AND m.taskId=r.taskId \
             WHERE r.id=?1",
            params![round, batch, parent],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((Some(raw), Some(result_version), task_id, notification_id)) = target else {
        return Ok(None);
    };
    if result_version != version {
        return Ok(None);
    }
    let notice: Value = match serde_json::from_str(&raw) {
        Ok(notice) => notice,
        Err(_) => return Ok(None),
    };
    if field(&notice, "version") != Some(version)
        || field(&notice, "roundId") != Some(round)
        || field(&notice, "parentId") != Some(parent)
        || field(&notice, "taskId") != Some(task_id.as_str())
    {
        return Ok(None);
    }
    let Some(notice_id) = field(&notice, "id").filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    if notification_id
        .as_deref()
        .is_some_and(|existing| existing != notice_id)
    {
        return Ok(None);
    }

    // Claim before enqueue so the final barrier and a concurrent ack can
    // suppress the exact alert, even for a row missing its notification id.
    let written = db.execute(
        "UPDATE rounds SET parentNotifiedAt=?1,parentNotifiedVersion=?2,\
         notificationId=COALESCE(notificationId,?3) \
         WHERE id=?4 AND resultVersion=?5 AND (notificationId IS NULL OR notificationId=?6) \
         AND parentNotifiedAt IS NULL AND deliveredAt IS NULL AND deliveryUncertainAt IS NULL \
         AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)",
        params![now, version, notice_id, round, version, notice_id],
    )?;
    if written == 0 {
        return Ok(None);
    }
    Ok(Some(notice))
}

pub fn release(
    db: &rusqlite::Connection,
    round: &str,
    version: &str,
    claimed_at: &str,
) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE rounds SET parentNotifiedAt=NULL,parentNotifiedVersion=NULL \
         WHERE id=?1 AND resultVersion=?2 AND parentNotifiedAt=?3 \
         AND deliveredAt IS NULL AND deliveryUncertainAt IS NULL",
        params![round, version, claimed_at],
    )?;
    Ok(())
}
