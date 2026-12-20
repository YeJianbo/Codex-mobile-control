//! Completion recovery only returns short rows. The caller fetches a specific
//! terminal payload after it has checked live parent and child state.
use rusqlite::{params, Connection, Error, Result};
use serde_json::{json, Value};

fn field<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key].as_str().ok_or(Error::InvalidQuery)
}

fn claims(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT r.id,r.taskId,r.requestId,t.childId,r.approvalQuestionId,r.approvalNoticeAt,
               t.parentId,COALESCE(t.workflowRunId,'')<>''
        FROM directory_claims c CROSS JOIN tasks t ON t.id=c.taskId
        CROSS JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=c.taskId)
        JOIN batches b ON b.id=r.batchId
        WHERE r.completion IS NULL AND r.queueState IS NULL AND r.localState IS NOT 'cancelled'
          AND t.hidden=0 AND (b.wakeOn='all' OR b.delivery IN ('passive','wait'))",
    )?;
    let rows=stmt.query_map([],|r|Ok(json!({
        "id":r.get::<_,String>(0)?, "taskId":r.get::<_,String>(1)?,
        "requestId":r.get::<_,String>(2)?, "childId":r.get::<_,Option<String>>(3)?,
        "approvalQuestionId":r.get::<_,Option<String>>(4)?, "approvalNoticeAt":r.get::<_,Option<String>>(5)?,
        "parentId":r.get::<_,String>(6)?, "workflow":r.get::<_,bool>(7)?
    })))?;
    rows.collect()
}

fn ready_batches(db: &Connection, parent: &str) -> Result<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT id FROM batches WHERE parentId=? AND receiptOutcome IS NULL
        AND delivery NOT IN ('wait','passive') AND (wakeOn='all' OR delivery='passive_then_barrier')
        ORDER BY receiptCreatedAt IS NULL,rowid LIMIT 32",
    )?;
    let rows = stmt.query_map([parent], |r| r.get(0))?;
    rows.collect()
}

pub fn read(db: &mut Connection, input: &Value) -> Result<Value> {
    if input["action"] == "payload" {
        let tx = db.transaction()?;
        let value = crate::notice_payload::read(
            &tx,
            field(input, "id")?,
            field(input, "taskId")?,
            field(input, "parentId")?,
            field(input, "version")?,
        )?;
        let withdrawals = if input["withdraw"] == true && !value.is_null() {
            Some(crate::task_terminal::withdraw(&tx, field(input, "taskId")?)?)
        } else {
            None
        };
        tx.commit()?;
        return Ok(json!({"status":"payload","value":value,"withdrawals":withdrawals}));
    }
    let tx = db.transaction()?;
    let parent = input["parentId"].as_str();
    let after = input["after"].as_i64().ok_or(Error::InvalidQuery)?;
    // A flush must drain its initial backlog but cannot chase new submissions
    // indefinitely while the parent's internal wake queue is held.
    let upper = if after == 0 {
        tx.query_row("SELECT coalesce(max(rowid),0) FROM rounds", [], |r| {
            r.get::<_, i64>(0)
        })?
    } else {
        input["upper"].as_i64().ok_or(Error::InvalidQuery)?
    };
    let rows = crate::notice_scan::read(&tx, parent, after, upper)?;
    let next = rows
        .last()
        .and_then(|v| v["ordinal"].as_i64())
        .filter(|last| rows.len() == 64 && *last < upper)
        .unwrap_or(0);
    let reply = if let Some(id) = parent {
        let batches = if after == 0 {
            ready_batches(&tx, id)?
        } else {
            Vec::new()
        };
        json!({"status":"parent","rows":rows,"upper":upper,"after":next,"batches":batches})
    } else if after > 0 {
        json!({"status":"more","rows":rows,"upper":upper,"after":next})
    } else {
        let batches = crate::batch_barrier::scan(
            &tx,
            input["batchAfter"].as_i64().ok_or(Error::InvalidQuery)?,
        )?;
        let queued: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM rounds WHERE queueState='queued')",
            params![],
            |r| r.get(0),
        )?;
        json!({"status":"monitor","rows":rows,"upper":upper,"after":next,"claimed":claims(&tx)?,"batches":batches,"queued":queued})
    };
    tx.commit()?;
    Ok(reply)
}
