//! Unhandled owner-ask hints for parent progress.
//!
//! Mirrors `unhandledOwnerAsk` and the immediate-branch claim in
//! crossHarnessTasks.ts. `pending` is read-only, oldest first, capped
//! at three; live running state and mail scope stay with the host.
//! `claim` is a single atomic UPDATE setting only `senderHintedAt`:
//! it never consumes the recipient's mail. No transaction is opened.

use rusqlite::params;
use serde_json::json;

// pendingOwnerAskSql verbatim; also the predicate of the peer_owner_ask
// partial index.
const PENDING_OWNER_ASK_SQL: &str = "deliveryMode='mailbox' AND kind='ask' AND state='inboxed'
  AND senderTaskId=senderChildId AND targetTaskId<>targetChildId AND grantId IS NULL
  AND senderHintedAt IS NULL AND injectedAt IS NULL AND readAt IS NULL
  AND processedAt IS NULL AND repliedAt IS NULL AND replacedBy IS NULL";

// The target task's latest round is completed. json_valid gates the
// extraction so malformed completion text yields NULL, not an error.
fn latest_completed_exists(outer: &str) -> String {
    format!(
        "EXISTS (
          SELECT 1 FROM tasks t JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
          WHERE t.id={outer}.targetTaskId AND t.childId={outer}.targetChildId AND t.parentId={outer}.senderChildId
            AND t.hidden=0 AND t.workflowRunId IS NULL AND r.parentStopAt IS NULL
            AND r.resultVersion IS NOT NULL
            AND COALESCE(r.completionState, CASE WHEN json_valid(r.completion) THEN json_extract(r.completion,'$.state') END)='completed')"
    )
}

fn row_value(row: &rusqlite::Row<'_>) -> rusqlite::Result<serde_json::Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "senderTaskId": row.get::<_, String>(1)?,
        "senderChildId": row.get::<_, String>(2)?,
        "targetTaskId": row.get::<_, String>(3)?,
        "targetChildId": row.get::<_, Option<String>>(4)?,
        "parentId": row.get::<_, String>(5)?,
        "projectPath": row.get::<_, String>(6)?,
        "grantId": row.get::<_, Option<String>>(7)?,
    }))
}

pub fn pending(
    db: &rusqlite::Connection,
    parent: &str,
    now: &str,
) -> rusqlite::Result<Vec<serde_json::Value>> {
    let sql = format!(
        "SELECT id,senderTaskId,senderChildId,targetTaskId,targetChildId,parentId,projectPath,grantId
         FROM peer_messages m INDEXED BY peer_owner_ask
         WHERE senderChildId=?1 AND {PENDING_OWNER_ASK_SQL} AND (expiresAt IS NULL OR expiresAt>?2)
           AND {}
         ORDER BY createdAt LIMIT 3",
        latest_completed_exists("m")
    );
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(params![parent, now], row_value)?;
    rows.collect()
}

pub fn claim(
    db: &rusqlite::Connection,
    parent: &str,
    id: &str,
    now: &str,
) -> rusqlite::Result<bool> {
    let sql = format!(
        "UPDATE peer_messages SET senderHintedAt=?1 WHERE id=?2 AND senderChildId=?3
           AND {PENDING_OWNER_ASK_SQL} AND (expiresAt IS NULL OR expiresAt>?1) AND {}",
        latest_completed_exists("peer_messages")
    );
    Ok(db.execute(&sql, params![now, id, parent])? == 1)
}
