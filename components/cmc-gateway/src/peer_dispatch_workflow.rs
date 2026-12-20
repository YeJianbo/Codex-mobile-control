//! Read-only candidate selection for workflow peer-ask wakeups.
//! Mirrors `wakeWorkflowAsks` (crossHarnessTasks.ts): same workflowAskDue
//! predicate, expiry and sender checks, rowid order, and exact
//! deliveryPolicy grouping. Also enforces the live-grant and claim-lease
//! rules from `huddle_mail.rs` pending_sql so an actively claimed row cannot
//! hide the next claimable ask. Opens no transaction and returns no body.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

// workflowAskDue verbatim; also the predicate of peer_due_workflow.
const WORKFLOW_ASK_DUE: &str = "parentId GLOB 'workflow-run:*' AND deliveryMode='mailbox' \
AND kind='ask' AND state='inboxed' AND wokenAt IS NULL AND readAt IS NULL \
AND processedAt IS NULL AND repliedAt IS NULL";

/// UTC epoch milliseconds, matching the expression used by huddle_mail.rs.
fn ms_of(col: &str) -> String {
    format!("(CAST(strftime('%s',{col}) AS INTEGER)*1000+CAST(substr(strftime('%f',{col}),4) AS INTEGER))")
}

pub fn candidates(
    db: &Connection,
    task: &str,
    child: &str,
    parent: &str,
    run: &str,
    now: &str,
) -> rusqlite::Result<Option<Value>> {
    let now_ms = ms_of("?5");
    let sql = format!(
        "SELECT id,deliveryPolicy FROM peer_messages INDEXED BY peer_due_workflow \
         WHERE {WORKFLOW_ASK_DUE} \
           AND targetTaskId=?1 AND targetChildId=?2 AND parentId=?3 \
           AND targetChildId NOT GLOB 'gemini-remote:*' AND attempts<3 \
           AND (expiresAt IS NULL OR {expires} > {now_ms}) \
           AND (injectedAt IS NULL OR kind='ask' OR (kind='reply' AND wakeTurn IS NOT NULL)) \
           AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g \
             WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL)) \
           AND (hintClaim IS NULL OR {hint} <= {now_ms}) \
           AND EXISTS(SELECT 1 FROM tasks s \
             WHERE s.id=peer_messages.senderTaskId AND s.childId=peer_messages.senderChildId \
               AND s.parentId=?3 AND s.workflowRunId=?4 AND s.hidden=0) \
           AND EXISTS(SELECT 1 FROM tasks t \
             WHERE t.id=peer_messages.targetTaskId AND t.childId=peer_messages.targetChildId \
               AND t.parentId=?3 AND t.workflowRunId=?4 AND t.hidden=0) \
           AND NOT EXISTS(SELECT 1 FROM workflow_runs w \
             WHERE w.runId=?4 AND w.closedAt IS NOT NULL) \
         ORDER BY rowid",
        expires = ms_of("expiresAt"),
        hint = ms_of("hintUntil"),
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params![task, child, parent, run, now])?;
    let mut policy: Option<String> = None;
    let mut ids: Vec<String> = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let row_policy: String = row.get(1)?;
        if let Some(current) = &policy {
            if *current == row_policy {
                ids.push(id);
            }
            continue;
        }
        ids.push(id);
        policy = Some(row_policy);
    }
    Ok(policy.map(|policy| json!({ "policy": policy, "ids": ids })))
}
