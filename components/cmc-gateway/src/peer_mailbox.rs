use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

#[path = "huddle_conversation_view.rs"]
#[allow(dead_code)]
pub(super) mod text_view;
#[path = "peer_preview.rs"]
#[allow(dead_code)]
pub(super) mod peer_preview;
#[path = "peer_history_rows.rs"]
pub(super) mod peer_history_rows;
#[path = "peer_history_view.rs"]
mod peer_history_view;
#[path = "task_peers.rs"]
mod task_peers;
#[path = "peer_inbox.rs"]
mod peer_inbox;
#[path = "peer_read_marks.rs"]
mod peer_read_marks;
#[path = "peer_receive_virtual.rs"]
mod peer_receive_virtual;
#[path = "peer_send.rs"]
pub(super) mod peer_send;
#[path = "peer_virtual_inbox.rs"]
pub(super) mod peer_virtual_inbox;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    op: String,
    task: String,
    child: String,
    is_task: bool,
    prefix: String,
    id: Option<String>,
    limit: Option<i64>,
    #[serde(default)]
    summary: bool,
    #[serde(default)]
    mark_read: bool,
    #[serde(default)]
    processed: bool,
    #[serde(default)]
    project: bool,
}

fn idle_targets(db: &Connection, page: &[Value], task: &str) -> rusqlite::Result<Vec<Value>> {
    let ids: Vec<_> = page
        .iter()
        .filter(|row| {
            row.get("direction").is_none()
                && row["senderTaskId"] == task
                && row["targetTaskId"] != row["targetChildId"]
                && row["kind"] == "ask"
                && row["state"] == "inboxed"
                && row["injectedAt"].is_null()
                && row["processedAt"].is_null()
                && row["repliedAt"].is_null()
        })
        .filter_map(|row| row["targetTaskId"].as_str())
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt=db.prepare("SELECT id,childId,parentId,workflowRunId,hidden FROM tasks WHERE id IN (SELECT value FROM json_each(?))")?;
    let rows = stmt.query_map([json!(ids).to_string()], |r| {
        Ok(json!({
            "id":r.get::<_,String>(0)?, "childId":r.get::<_,Option<String>>(1)?,
            "parentId":r.get::<_,String>(2)?, "workflowRunId":r.get::<_,Option<String>>(3)?,
            "hidden":r.get::<_,i64>(4)?
        }))
    })?;
    rows.collect()
}

pub fn run(db: &Connection, q: Query) -> rusqlite::Result<Value> {
    let write = q.op == "claimHint" || (q.op == "history" && (q.mark_read || q.processed));
    // Select the exact visible page, acknowledge only those rows and compute
    // the remaining unread counts from the same SQLite snapshot.
    let tx = Transaction::new_unchecked(
        db,
        if write {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        },
    )?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    let task = q.task.as_str();
    let child = q.child.as_str();
    if q.is_task
        && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=? AND childId=?)",
            [task, child],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    let result = match q.op.as_str() {
        "summary" => peer_inbox::summary(&tx, task, child, q.is_task, &now)?,
        "history" => {
            let remote = q.id.is_none()
                && q.is_task
                && tx
                    .query_row("SELECT parentId FROM tasks WHERE id=?", [task], |r| {
                        r.get::<_, String>(0)
                    })?
                    .starts_with(&q.prefix);
            let mut page = peer_history_rows::read(
                &tx,
                task,
                child,
                q.limit.unwrap_or(20).clamp(1, 100),
                q.id.as_deref(),
                remote,
                &now,
            )?;
            let external = write
                && peer_read_marks::mark(
                    &tx,
                    task,
                    child,
                    &mut page,
                    q.processed,
                    &now,
                    &q.prefix,
                )?;
            let targets = idle_targets(&tx, &page, task)?;
            let summary = if q.summary {
                peer_inbox::summary(&tx, task, child, q.is_task, &now)?
            } else {
                Value::Null
            };
            if q.project {
                let (messages, idle_asks) =
                    peer_history_view::project(&page, &targets, task, &now, &q.prefix);
                let mut result = json!({"external":external,"messages":messages,"summary":summary});
                if !idle_asks.is_empty() {
                    result["idleAsks"] = Value::Array(idle_asks);
                }
                result
            } else {
                let mut result = json!({"external":external,"targets":targets,"summary":summary});
                result["rows"] = Value::Array(page);
                result
            }
        }
        "hint" => {
            let row=tx.query_row("SELECT id,kind,senderTaskId,parentId,projectPath FROM peer_messages
              WHERE targetTaskId=? AND targetChildId=? AND state='inboxed' AND hintedAt IS NULL AND hintClaim IS NULL
              AND senderTaskId GLOB ? AND senderChildId=senderTaskId AND grantId IS NULL
              AND (expiresAt IS NULL OR expiresAt>?) ORDER BY createdAt,rowid LIMIT 1",
              params![task,child,format!("{}*",q.prefix),now],|r|{
                let sender:String=r.get(2)?;
                Ok(json!({"id":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,"senderTaskId":sender,"senderChildId":sender,
                "parentId":r.get::<_,String>(3)?,"projectPath":r.get::<_,String>(4)?,"targetTaskId":task,"targetChildId":child,"grantId":null}))
              }).optional()?;
            json!({"row":row})
        }
        "claimHint" => {
            json!({"ok":peer_read_marks::claim_hint(&tx,task,child,q.id.as_deref().ok_or(rusqlite::Error::InvalidQuery)?,&now,&q.prefix)?})
        }
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    tx.commit()?;
    Ok(result)
}
