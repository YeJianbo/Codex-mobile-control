//! Read-only parent progress candidates before per-round marks are computed.
//! Mirrors the collectParentProgress candidate query in crossHarnessTasks.ts:
//! same rounds_pending_progress partial-index predicate, batch filter and
//! order, without completion text or a transaction.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

// pendingProgressSql verbatim; also the predicate of rounds_pending_progress.
const PENDING_PROGRESS_SQL: &str = "notifyParent=1
  AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)
  AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion)
  AND (deliveryUncertainAt IS NULL OR deliveryUncertainVersion IS NOT resultVersion)
  AND (resultVersion IS NULL OR progressSeen IS NOT resultVersion)
  AND (queueState IS NOT 'cancelled' OR progressSeen IS NOT 'cancelled')";

fn row_value(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "taskId": row.get::<_, String>(1)?,
        "batchId": row.get::<_, Option<String>>(2)?,
        "approvalNoticeAt": row.get::<_, Option<String>>(3)?,
        "approvalQuestionId": row.get::<_, Option<String>>(4)?,
        "leaseNoticeAt": row.get::<_, Option<String>>(5)?,
        "queueState": row.get::<_, Option<String>>(6)?,
        "localState": row.get::<_, Option<String>>(7)?,
        "resultVersion": row.get::<_, Option<String>>(8)?,
        "progressSeen": row.get::<_, Option<String>>(9)?,
        "name": row.get::<_, Option<String>>(10)?,
        "state": row.get::<_, Option<String>>(11)?,
    }))
}

pub fn read(db: &Connection, parent: &str, live: &Value, now: i64) -> rusqlite::Result<Vec<Value>> {
    let live_json = live.to_string();
    let sql = format!(
        "WITH active AS MATERIALIZED (
           SELECT key AS id,value AS at FROM json_each(?2) WHERE value>=?3-60000
         )
         SELECT r.id,r.taskId,r.batchId,r.approvalNoticeAt,r.approvalQuestionId,
                r.leaseNoticeAt,r.queueState,r.localState,r.resultVersion,r.progressSeen,
                t.name,r.completionState,r.rowid
         FROM tasks t JOIN rounds r INDEXED BY rounds_pending_progress ON r.taskId=t.id
         LEFT JOIN batches b ON b.id=r.batchId
         LEFT JOIN active a ON a.id=r.id
         WHERE t.parentId=?1 AND {PENDING_PROGRESS_SQL}
           AND (r.batchId IS NULL OR (b.parentId=t.parentId AND b.delivery IN ('passive','passive_then_barrier')
             AND (b.receiptOutcome IS NULL OR b.receiptOutcome='passive')))
           AND (
             r.resultVersion IS NOT NULL
             OR r.queueState IS 'cancelled' OR r.localState IS 'cancelled'
             OR COALESCE(r.approvalNoticeAt,'')<>''
             OR COALESCE(r.leaseNoticeAt,'')<>''
             OR (a.id IS NOT NULL AND (
                  r.progressSeen IS NULL OR substr(r.progressSeen,1,4)<>'run:' OR (
                    CAST(substr(r.progressSeen,5) AS INTEGER)<=?3-45000
                    AND substr(r.progressSeen,-length(a.at)-1)<>(':'||a.at))))
           )
           AND NOT (
             COALESCE(r.approvalQuestionId,'')<>'' AND COALESCE(r.approvalNoticeAt,'')<>''
             AND r.resultVersion IS NULL
             AND r.queueState IS NOT 'cancelled' AND r.localState IS NOT 'cancelled'
           )
           AND NOT (
             r.resultVersion IS NULL
             AND (
               r.queueState IS 'cancelled' OR r.localState IS 'cancelled'
               OR COALESCE(r.approvalNoticeAt,'')<>'' OR COALESCE(r.leaseNoticeAt,'')<>''
             )
             AND (
               CASE
                 WHEN r.queueState IS 'cancelled' OR r.localState IS 'cancelled' THEN 'cancelled'
                 WHEN COALESCE(r.approvalNoticeAt,'')<>'' THEN 'approval:'||r.approvalNoticeAt
                 ELSE 'lease:'||r.leaseNoticeAt
               END
             ) IS r.progressSeen
           )
         ORDER BY (r.resultVersion IS NOT NULL) DESC,
           (r.approvalNoticeAt IS NOT NULL OR r.leaseNoticeAt IS NOT NULL OR r.queueState IS 'cancelled' OR r.localState IS 'cancelled') DESC, r.rowid DESC
         LIMIT 64"
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params![parent, live_json, now])?;
    let mut legacy = db.prepare("SELECT completion FROM rounds WHERE rowid=?")?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut item = row_value(row)?;
        if item["resultVersion"].is_string() && item["state"].is_null() {
            let state = legacy.query_row([row.get::<_, i64>(12)?], |r| {
                Ok(r.get_ref(0)?
                    .as_str()
                    .ok()
                    .and_then(|raw| crate::progress_unread::completion_state(raw, None)))
            })?;
            item["state"] = json!(state);
        }
        out.push(item);
    }
    Ok(out)
}
