//! Read-only Huddle dispatch scan over the four peer lanes.
//!
//! Mirrors `peerLanes` and the recipient-rotating query in
//! `drainPeerMessages` (crossHarnessTasks.ts): each lane returns at most
//! `limit` recipients in ascending order, with only that recipient's oldest
//! matching row (`MIN(rowid)`). A full page advances the lane cursor to its
//! last recipient; a short page clears it, and an empty page past a cursor
//! wraps to the start once. The partial-index predicates stay verbatim so
//! `INDEXED BY peer_due_*` remains usable. No transaction is opened and no
//! message body is returned; callers own expiry/claim filtering for the
//! non-workflow lanes and all delivery settlement.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

const LOCAL_WHERE: &str =
    "state IN ('queued','sending') AND COALESCE(deliveryMode,'followup')!='mailbox' \
     AND resultState IS NULL \
     AND (dispatchToken IS NULL OR NOT EXISTS (SELECT 1 FROM peer_messages p \
       WHERE p.dispatchToken=peer_messages.dispatchToken AND p.rowid<peer_messages.rowid))";
const REMOTE_WHERE: &str = "direction='inbound' AND state IN ('queued','sending')";
const WORKFLOW_WHERE: &str = "parentId GLOB 'workflow-run:*' AND deliveryMode='mailbox' \
AND kind='ask' AND state='inboxed' AND wokenAt IS NULL AND readAt IS NULL \
AND processedAt IS NULL AND repliedAt IS NULL";
const OUTCOME_WHERE: &str =
    "state='delivered' AND resultState IS NULL AND (guide IS NULL OR guide='failed')";

// Rechecks the workflow sender/target task pairing, expiry at the caller's
// UTC clock, and that the shared run has not been closed.
const WORKFLOW_GUARD: &str = " AND (expiresAt IS NULL OR expiresAt>?3) \
AND EXISTS(SELECT 1 FROM tasks s JOIN tasks t ON t.workflowRunId=s.workflowRunId \
WHERE s.id=peer_messages.senderTaskId AND t.id=peer_messages.targetTaskId \
AND s.childId=peer_messages.senderChildId AND t.childId=peer_messages.targetChildId \
AND s.hidden=0 AND t.hidden=0 AND s.parentId=peer_messages.parentId \
AND NOT EXISTS(SELECT 1 FROM workflow_runs w \
WHERE w.runId=t.workflowRunId AND w.closedAt IS NOT NULL))";

struct Lane {
    name: &'static str,
    table: &'static str,
    target: &'static str,
    predicate: &'static str,
    guard: &'static str,
    child_expr: &'static str,
    join_sql: &'static str,
}

const LANES: [Lane; 4] = [
    Lane {
        name: "local",
        table: "peer_messages",
        target: "targetTaskId",
        predicate: LOCAL_WHERE,
        guard: "",
        child_expr: "NULL",
        join_sql: "",
    },
    Lane {
        name: "remote",
        table: "gemini_peer_messages",
        target: "taskId",
        predicate: REMOTE_WHERE,
        guard: "",
        child_expr: "NULL",
        join_sql: "",
    },
    Lane {
        name: "workflow",
        table: "peer_messages",
        target: "targetTaskId",
        predicate: WORKFLOW_WHERE,
        guard: WORKFLOW_GUARD,
        child_expr: "NULL",
        join_sql: "",
    },
    Lane {
        name: "outcome",
        table: "peer_messages",
        target: "targetTaskId",
        predicate: OUTCOME_WHERE,
        guard: "",
        child_expr: "t.childId",
        join_sql: "LEFT JOIN tasks t ON t.id=m.targetTaskId",
    },
];

type PageRow = (String, String, Option<String>);

fn page(
    db: &Connection,
    lane: &Lane,
    cursor: &str,
    limit: i64,
    now: &str,
) -> rusqlite::Result<Vec<PageRow>> {
    let sql = format!(
        "SELECT h.recipient,m.id,{child_expr} \
         FROM (SELECT {target} AS recipient,MIN(rowid) AS pos \
           FROM {table} INDEXED BY peer_due_{lane} \
           WHERE {predicate}{guard} AND {target}>?1 \
           GROUP BY {target} ORDER BY {target} LIMIT ?2) h \
         JOIN {table} m ON m.rowid=h.pos {join_sql} \
         ORDER BY h.recipient",
        child_expr = lane.child_expr,
        target = lane.target,
        table = lane.table,
        lane = lane.name,
        predicate = lane.predicate,
        guard = lane.guard,
        join_sql = lane.join_sql,
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = if lane.name == "workflow" {
        stmt.query(params![cursor, limit, now])?
    } else {
        stmt.query(params![cursor, limit])?
    };
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        result.push((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
        ));
    }
    Ok(result)
}

pub fn scan(db: &Connection, cursors: &Value, limit: i64, now: &str) -> rusqlite::Result<Value> {
    let limit = limit.max(0);
    let mut next_cursors = [String::new(), String::new(), String::new(), String::new()];
    let mut result_rows = Vec::new();

    for (index, lane) in LANES.iter().enumerate() {
        let cursor = cursors.get(lane.name).and_then(Value::as_str).unwrap_or("");
        let mut rows = page(db, lane, cursor, limit, now)?;
        if rows.is_empty() && !cursor.is_empty() {
            rows = page(db, lane, "", limit, now)?;
        }
        if limit > 0 && rows.len() as i64 == limit {
            if let Some((recipient, _, _)) = rows.last() {
                next_cursors[index] = recipient.clone();
            }
        }
        for (recipient, id, child_id) in rows {
            result_rows.push(json!({
                "lane": lane.name,
                "recipient": recipient,
                "id": id,
                "childId": child_id,
            }));
        }
    }

    Ok(json!({
        "cursors": {
            "local": next_cursors[0],
            "remote": next_cursors[1],
            "workflow": next_cursors[2],
            "outcome": next_cursors[3],
        },
        "rows": result_rows,
    }))
}
