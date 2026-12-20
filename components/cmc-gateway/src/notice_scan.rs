//! Pending single-round notice scan for the monitor and the per-parent flush.
//! Mirrors checkCompletions' single-round predicate globally and
//! flushReadyReceiptsForParent's single-round predicate for one parent.
//! Read-only: no transaction and no completion, prompt or dispatch payload.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

// Shares the rounds_due_notification partial index predicate verbatim.
pub(crate) const PENDING_NOTIFICATION_SQL: &str = "notifyParent=1
  AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)
  AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion)
  AND (deliveryUncertainAt IS NULL OR deliveryUncertainVersion IS NOT resultVersion)
  AND (parentNotifiedAt IS NULL OR (resultVersion IS NOT NULL AND parentNotifiedVersion IS NOT resultVersion))";

const FIELDS: &str = "r.rowid,r.id,r.taskId,r.requestId,r.approvalQuestionId,r.approvalNoticeAt,
  t.parentId,t.childId,r.resultVersion,r.wakePendingAt,
  CASE WHEN r.notificationError IS NOT NULL AND r.notificationError<>'' THEN 1 ELSE 0 END,
  COALESCE(octet_length(r.completion)>0,0),COALESCE(r.noticeUrgent,0),
  (r.localError IS NOT NULL OR r.localState IS NOT NULL OR t.execution IS 'native-schedule'),
  COALESCE(t.workflowRunId,'')<>''";

fn row_value(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "ordinal": row.get::<_, i64>(0)?,
        "id": row.get::<_, String>(1)?,
        "taskId": row.get::<_, String>(2)?,
        "requestId": row.get::<_, String>(3)?,
        "approvalQuestionId": row.get::<_, Option<String>>(4)?,
        "approvalNoticeAt": row.get::<_, Option<String>>(5)?,
        "parentId": row.get::<_, String>(6)?,
        "childId": row.get::<_, Option<String>>(7)?,
        "resultVersion": row.get::<_, Option<String>>(8)?,
        "wakePendingAt": row.get::<_, Option<String>>(9)?,
        "notificationError": row.get::<_, i64>(10)? != 0,
        "hasCompletion": row.get::<_, bool>(11)?,
        "urgent":row.get::<_,bool>(12)?,
        "needsInspection":row.get::<_,bool>(13)?,
        "workflow":row.get::<_,bool>(14)?,
    }))
}

pub fn read(
    db: &Connection,
    parent: Option<&str>,
    after: i64,
    upper: i64,
) -> rusqlite::Result<Vec<Value>> {
    if let Some(parent_id) = parent {
        let sql = format!(
            "SELECT {FIELDS}
             FROM rounds r INDEXED BY rounds_due_notification
             JOIN tasks t ON t.id=r.taskId
             LEFT JOIN batches b ON b.id=r.batchId
             WHERE t.parentId=?1 AND t.hidden=0 AND r.completion IS NOT NULL AND r.resultVersion IS NOT NULL
               AND {PENDING_NOTIFICATION_SQL}
               AND NOT EXISTS (SELECT 1 FROM rounds newer WHERE newer.taskId=r.taskId AND newer.rowid>r.rowid)
               AND (r.batchId IS NULL OR (b.wakeOn='each' AND b.delivery='callback'))
               AND r.rowid>?2 AND r.rowid<=?3
             ORDER BY r.rowid ASC LIMIT 64"
        );
        let mut stmt = db.prepare(&sql)?;
        let rows = stmt.query_map(params![parent_id, after, upper], row_value)?;
        rows.collect()
    } else {
        let sql = format!(
            "SELECT {FIELDS}
             FROM rounds r INDEXED BY rounds_notice_age
             JOIN tasks t ON t.id=r.taskId
             WHERE t.hidden=0 AND {PENDING_NOTIFICATION_SQL}
               AND NOT EXISTS (SELECT 1 FROM rounds newer WHERE newer.taskId=r.taskId AND newer.rowid>r.rowid)
               AND NOT EXISTS (SELECT 1 FROM batches b WHERE b.id=r.batchId
                 AND (b.wakeOn='all' OR b.delivery IN ('passive','wait')))
               AND r.rowid>?1 AND r.rowid<=?2
             ORDER BY r.rowid ASC LIMIT 64"
        );
        let mut stmt = db.prepare(&sql)?;
        let rows = stmt.query_map(params![after, upper], row_value)?;
        rows.collect()
    }
}
