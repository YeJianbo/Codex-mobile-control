//! The monitor projects queue heads without message bodies. A body is only
//! released to the owner of a durable claim immediately before host dispatch.
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
#[path = "peer_dispatch_finish.rs"]
mod peer_dispatch_finish;
#[path = "peer_dispatch_scan.rs"]
mod peer_dispatch_scan;
#[path = "peer_dispatch_workflow.rs"]
mod peer_dispatch_workflow;
#[path = "peer_lifecycle.rs"]
pub(super) mod peer_lifecycle;

const LEASE_MS: i64 = 60_000;
const LOCAL:&str="SELECT json_object('id',m.id,'roundId',m.roundId,'senderTaskId',m.senderTaskId,'senderChildId',m.senderChildId,
    'targetTaskId',m.targetTaskId,'targetChildId',m.targetChildId,'replyTo',m.replyTo,'parentId',m.parentId,'projectPath',m.projectPath,
    'deliveryPolicy',m.deliveryPolicy,'deliveryMode',m.deliveryMode,'depth',m.depth,'state',m.state,'grantId',m.grantId,'guide',m.guide,
    'kind',m.kind,'expiresAt',m.expiresAt,'previous',m.dispatchToken,'requestId',m.requestId,
    'senderBusy',EXISTS(SELECT 1 FROM directory_claims c WHERE c.taskId=m.senderTaskId),
    'busyChild',CASE WHEN m.deliveryMode='followup' AND r.id IS NULL AND t.hidden=0 AND t.workflowRunId IS NULL
       AND m.targetChildId=t.childId AND m.grantId IS NULL AND m.guide IS NOT 'pending' AND (m.expiresAt IS NULL OR m.expiresAt>?3) THEN t.childId END,
    'roundRequest',r.requestId,'roundCreated',r.createdAt,'roundError',r.localError)
    FROM peer_messages m LEFT JOIN tasks t ON t.id=m.targetTaskId LEFT JOIN rounds r ON r.id=m.roundId AND r.taskId=m.targetTaskId
    WHERE m.id=?1 AND (m.dispatchToken IS NULL OR m.dispatchUntil IS NULL OR m.dispatchUntil<=?2)";
const REMOTE:&str="SELECT json_object('id',m.id,'roundId',m.roundId,'parentId',m.parentId,'projectPath',m.projectPath,
    'direction',m.direction,'taskId',m.taskId,'senderLabel',m.senderLabel,'replyTo',m.replyTo,'depth',m.depth,'state',m.state,
    'kind',m.kind,'expiresAt',m.expiresAt,'previous',m.dispatchToken,'requestId',m.requestId,
    'busyChild',CASE WHEN r.id IS NULL AND t.hidden=0 AND t.parentId=m.parentId AND (m.expiresAt IS NULL OR m.expiresAt>?3) THEN t.childId END,
    'roundRequest',r.requestId,'roundCreated',r.createdAt,'roundError',r.localError)
    FROM gemini_peer_messages m LEFT JOIN tasks t ON t.id=m.taskId LEFT JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId
    WHERE m.id=?1 AND (m.dispatchToken IS NULL OR m.dispatchUntil IS NULL OR m.dispatchUntil<=?2)";

fn scan(db: &Connection, req: &Value, now: &str, ms: i64) -> rusqlite::Result<Value> {
    let mut page =
        peer_dispatch_scan::scan(db, &req["cursors"], req["limit"].as_i64().unwrap_or(8), now)?;
    let mut local = db.prepare(LOCAL)?;
    let mut remote = db.prepare(REMOTE)?;
    for entry in page["rows"]
        .as_array_mut()
        .ok_or(rusqlite::Error::InvalidQuery)?
    {
        let read = match entry["lane"].as_str() {
            Some("local") => &mut local,
            Some("remote") => &mut remote,
            _ => continue,
        };
        let raw = read
            .query_row(params![entry["id"].as_str(), ms, now], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        // Keep a leased head in the page so an apparently empty scan cannot
        // turn off crash recovery or skip ahead of this recipient's FIFO.
        if let Some(value) = raw {
            entry["message"] =
                serde_json::from_str(&value).map_err(|_| rusqlite::Error::InvalidQuery)?;
        }
    }
    Ok(page)
}

fn update(db: &Connection, req: &Value, now: &str, ms: i64) -> rusqlite::Result<Value> {
    let local = match req["lane"].as_str() {
        Some("local") => true,
        Some("remote") => false,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    let table = if local {
        "peer_messages"
    } else {
        "gemini_peer_messages"
    };
    let id = req["id"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let token = req["token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let until = ms + LEASE_MS;
    if req["step"] == "renew" {
        let n = if local && req["batch"] == true {
            db.execute("UPDATE peer_messages SET dispatchUntil=? WHERE dispatchToken=? AND state='sending'", params![until, token])?
        } else {
            db.execute(&format!("UPDATE {table} SET dispatchUntil=? WHERE id=? AND dispatchToken=? AND state='sending'"), params![until, id, token])?
        };
        return Ok(json!({"ok":n >= 1}));
    }
    let finish = req["step"] == "finish";
    if !finish && req["step"] != "start" {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if !finish || req["observed"] == true {
        // An observation can settle a stale row only if the snapshot's state,
        // previous owner and request still match, including after a restart.
        let guard = if local {
            "AND guide IS ?7 AND deliveryMode!='mailbox'"
        } else {
            "AND direction='inbound' AND ?7 IS NULL"
        };
        let sql=format!("UPDATE {table} SET dispatchToken=?1,dispatchUntil=?2 WHERE id=?3 AND state=?4 AND state IN ('queued','sending')
          AND dispatchToken IS ?5 AND (dispatchToken IS NULL OR dispatchUntil IS NULL OR dispatchUntil<=?6)
          AND requestId IS ?8 AND roundId=?9 {guard}");
        if db.execute(
            &sql,
            params![
                token,
                until,
                id,
                req["state"].as_str(),
                req["previous"].as_str(),
                ms,
                req["priorGuide"].as_str(),
                req["priorRequest"].as_str(),
                req["roundId"].as_str()
            ],
        )? != 1
        {
            return Ok(json!({"ok":false}));
        }
    }
    // Reclaim the whole expired lease before reconciling the head receipt.
    // If no round was admitted, release the followers for normal dispatch.
    if local && (!finish || req["observed"] == true) {
        if let Some(old) = req["previous"].as_str() {
            if finish || req["mode"] == "resume" {
                db.execute(
                    "UPDATE peer_messages SET dispatchToken=?1,dispatchUntil=?2
                    WHERE dispatchToken=?3 AND state='sending' AND resultState IS NULL",
                    params![token, until, old],
                )?;
            } else {
                db.execute(
                    "UPDATE peer_messages SET state='queued',dispatchToken=NULL,dispatchUntil=NULL
                    WHERE dispatchToken=?1 AND state='sending' AND resultState IS NULL",
                    [old],
                )?;
            }
        }
    }
    if finish {
        // No durable request yet. Leave the lease intact for reconciliation.
        if local
            && req["batch"] == true
            && req["action"] == "pending"
            && req["requestId"].as_str().is_none()
        {
            return Ok(json!({"ok":false}));
        }
        return Ok(json!({"ok":peer_dispatch_finish::finish(db,req,now)?}));
    }

    let guide = req["mode"] == "guide";
    let resume = req["mode"] == "resume";
    let target = req["child"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let sql = if local {
        "UPDATE peer_messages AS m SET state='sending',attempts=attempts+1,
          requestId=CASE WHEN ?1 THEN id ELSE COALESCE(?2,requestId) END,guide=CASE WHEN ?1 THEN 'pending' ELSE guide END
          WHERE id=?3 AND targetChildId=?4 AND (expiresAt IS NULL OR expiresAt>?5)
          AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants WHERE id=m.grantId AND revokedAt IS NULL))
          AND (NOT ?1 OR (state='queued' AND guide IS NULL)) AND guide IS NOT 'pending'
          AND (deliveryMode='steer' OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=m.targetTaskId AND t.childId=?4 AND t.hidden=0
            AND t.projectPath=m.projectPath AND NOT EXISTS(SELECT 1 FROM workflow_runs w WHERE w.runId=t.workflowRunId AND w.closedAt IS NOT NULL)))
          AND (?1 OR ?6 OR NOT EXISTS(SELECT 1 FROM directory_claims WHERE taskId=m.senderTaskId))
          AND (?6=EXISTS(SELECT 1 FROM rounds r WHERE r.id=m.roundId))
          AND (NOT ?6 OR EXISTS(SELECT 1 FROM rounds r WHERE r.id=m.roundId AND r.taskId=m.targetTaskId AND r.requestId=?2))
          RETURNING text"
    } else {
        "UPDATE gemini_peer_messages AS m SET state='sending'
         WHERE id=?3 AND direction='inbound' AND NOT ?1 AND ?2 IS NULL AND NOT ?6 AND (expiresAt IS NULL OR expiresAt>?5)
           AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=m.taskId AND t.childId=?4 AND t.parentId=m.parentId AND t.hidden=0)
           AND NOT EXISTS(SELECT 1 FROM rounds r WHERE r.id=m.roundId)
         RETURNING text"
    };
    let text = db
        .query_row(
            sql,
            params![guide, req["roundRequest"].as_str(), id, target, now, resume],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    if local && resume && text.is_some() {
        let mut stmt=db.prepare("SELECT id,roundId,kind,replyTo,text,expiresAt FROM peer_messages
            WHERE id<>?1 AND state='sending' AND (dispatchToken=?2 OR (resultState='merged-pending' AND requestId=?3))
            ORDER BY rowid")?;
        let mut batch = stmt
            .query_map(params![id, token, req["roundRequest"].as_str()], member)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if !batch.is_empty() {
            batch.insert(
                0,
                db.query_row(
                    "SELECT id,roundId,kind,replyTo,text,expiresAt FROM peer_messages WHERE id=?1",
                    [id],
                    member,
                )?,
            );
            return Ok(json!({"ok":true,"text":text,"batch":batch}));
        }
    }
    if local && !guide && !resume && req["batch"] == true {
        let Some(head_text) = text else {
            return Ok(json!({"ok":false,"text":null}));
        };
        return start_local_batch(db, id, token, until, now, ms, head_text);
    }
    Ok(json!({"ok":text.is_some(),"text":text}))
}

fn member(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":r.get::<_,String>(0)?,"roundId":r.get::<_,String>(1)?,
        "kind":r.get::<_,Option<String>>(2)?,"replyTo":r.get::<_,Option<String>>(3)?,
        "text":r.get::<_,String>(4)?,"expiresAt":r.get::<_,Option<String>>(5)?}),
    )
}

// Claims the head row plus queued peers with the same target, sender relation,
// grant and policy in the same transaction. All batch rows share one lease
// token; settling the head cascades the batch (peer_dispatch_finish.rs). Only
// plain non-workflow followups from real task senders qualify; user commands,
// guides, resume/retry rows, mailboxes, steer and Gemini rows stay single.
fn start_local_batch(
    db: &Connection,
    id: &str,
    token: &str,
    until: i64,
    now: &str,
    ms: i64,
    head_text: String,
) -> rusqlite::Result<Value> {
    let head = db.query_row(
        "SELECT roundId,kind,replyTo,expiresAt,targetTaskId,targetChildId,projectPath,parentId,
         senderTaskId,senderChildId,grantId,deliveryPolicy FROM peer_messages WHERE id=?1",
        params![id],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
                r.get::<_, Option<String>>(10)?,
                r.get::<_, String>(11)?,
            ))
        },
    )?;
    let (
        head_round,
        head_kind,
        head_reply,
        head_expires,
        target_task,
        target_child,
        project,
        parent,
        sender_task,
        sender_child,
        grant_id,
        policy,
    ) = head;
    let candidates = {
        let mut stmt = db.prepare(
            "SELECT id,roundId,kind,replyTo,text,expiresAt FROM peer_messages
             WHERE id<>?1 AND targetTaskId=?2 AND targetChildId IS ?3 AND projectPath=?4 AND parentId=?5
               AND senderTaskId=?6 AND senderChildId=?7 AND grantId IS ?8 AND deliveryPolicy=?9
               AND deliveryMode='followup' AND state='queued' AND NOT EXISTS(SELECT 1 FROM rounds r WHERE r.id=peer_messages.roundId)
               AND guide IS NULL AND requestId IS NULL AND resultState IS NULL
               AND parentId NOT GLOB 'workflow-run:*' AND targetTaskId NOT GLOB 'workflow-run:*'
               AND senderTaskId NOT GLOB 'workflow-run:*'
               AND targetChildId NOT GLOB 'gemini-remote:*' AND senderChildId NOT GLOB 'gemini-remote:*'
               AND (expiresAt IS NULL OR expiresAt>?10)
               AND (dispatchToken IS NULL OR dispatchUntil IS NULL OR dispatchUntil<=?11)
               AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))
               AND NOT EXISTS(SELECT 1 FROM directory_claims c WHERE c.taskId=peer_messages.senderTaskId)
               AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=peer_messages.targetTaskId AND t.childId IS peer_messages.targetChildId
                 AND t.hidden=0 AND t.projectPath=peer_messages.projectPath AND t.workflowRunId IS NULL)
               AND EXISTS(SELECT 1 FROM tasks s WHERE s.id=peer_messages.senderTaskId AND s.childId=peer_messages.senderChildId
                 AND s.workflowRunId IS NULL)
               AND peer_messages.rowid>(SELECT rowid FROM peer_messages WHERE id=?1)
             ORDER BY rowid LIMIT 5",
        )?;
        let mut rows = stmt.query(params![
            id,
            target_task.as_str(),
            target_child.as_deref(),
            project.as_str(),
            parent.as_str(),
            sender_task.as_str(),
            sender_child.as_str(),
            grant_id.as_deref(),
            policy.as_str(),
            now,
            ms
        ])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            ));
        }
        out
    };
    if candidates.is_empty() {
        return Ok(json!({"ok":true,"text":head_text}));
    }
    let mut batch = vec![json!({
        "id": id,
        "roundId": head_round,
        "kind": head_kind,
        "replyTo": head_reply,
        "text": head_text.clone(),
        "expiresAt": head_expires,
    })];
    for (sid, round_id, kind, reply_to, _text, expires_at) in candidates {
        let updated = db
            .query_row(
                "UPDATE peer_messages SET state='sending',attempts=attempts+1,dispatchToken=?1,dispatchUntil=?2
                 WHERE id=?3 AND state IN ('queued','sending') AND guide IS NULL AND requestId IS NULL
                   AND resultState IS NULL AND deliveryMode='followup'
                   AND (expiresAt IS NULL OR expiresAt>?4)
                   AND (dispatchToken IS NULL OR dispatchUntil IS NULL OR dispatchUntil<=?5)
                   AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))
                 RETURNING text",
                params![token, until, sid, now, ms],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let Some(sibling_text) = updated else {
            return Ok(json!({"ok":false}));
        };
        batch.push(json!({
            "id": sid,
            "roundId": round_id,
            "kind": kind,
            "replyTo": reply_to,
            "text": sibling_text,
            "expiresAt": expires_at,
        }));
    }
    Ok(json!({"ok":true,"text":head_text,"batch":batch}))
}

pub fn run(db: &Connection, req: Value) -> rusqlite::Result<Value> {
    let step = req["step"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let read = matches!(step, "scan" | "workflow" | "receipt");
    let tx = Transaction::new_unchecked(
        db,
        if read {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        },
    )?;
    let (now, ms) = tx.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'),CAST(unixepoch('subsec')*1000 AS INTEGER)",
        [],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
    )?;
    let field = |k: &str| req[k].as_str().ok_or(rusqlite::Error::InvalidQuery);
    let result=match step{
        "scan"=>scan(&tx,&req,&now,ms)?,
        "closeRun"=>peer_lifecycle::close(&tx,field("run")?,&req,&now)?,
        "reopenRun"=>peer_lifecycle::reopen(&tx,field("run")?,&req,&now)?,
        "createGrant"=>peer_lifecycle::create_grant(&tx,&req,&now)?,
        "revoke"=>peer_lifecycle::revoke(&tx,field("grant")?,&now)?,
        "receipt"=>tx.query_row("SELECT requestId,localError FROM rounds WHERE id=? AND taskId=?",
            [field("roundId")?,field("task")?],|r|Ok(json!({"requestId":r.get::<_,String>(0)?,"localError":r.get::<_,Option<String>>(1)?}))).optional()?.unwrap_or(json!({})),
        "workflow"=>json!({"group":peer_dispatch_workflow::candidates(&tx,field("task")?,field("child")?,field("parent")?,field("run")?,&now)?}),
        _=>update(&tx,&req,&now,ms)?,
    };
    if read || result["ok"] == true {
        tx.commit()?
    }
    Ok(result)
}
