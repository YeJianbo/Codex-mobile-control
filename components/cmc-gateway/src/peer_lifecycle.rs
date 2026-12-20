//! Close, retry and grant revocation share the writer transaction used by
//! peer claims. Closing a run must retire pending mail before an id is reused.
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

fn fail(
    db: &Connection,
    scope: &str,
    key: &str,
    now: &str,
    error: &str,
) -> rusqlite::Result<usize> {
    let predicate = match scope {
        "run" => "parentId=?1 AND state IN ('queued','sending')",
        "grant" => "grantId=?1 AND state IN ('queued','sending','inboxed')",
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    db.execute(&format!("UPDATE peer_messages SET state='failed',error=?3,failedAt=?2,completedAt=COALESCE(completedAt,?2),
        dispatchToken=NULL,dispatchUntil=NULL,
        resultState=CASE WHEN resultState IS NULL AND EXISTS(SELECT 1 FROM rounds WHERE id=peer_messages.roundId) THEN 'failed' ELSE resultState END,
        resultError=CASE WHEN resultError IS NULL AND EXISTS(SELECT 1 FROM rounds WHERE id=peer_messages.roundId) THEN ?3 ELSE resultError END
        WHERE {predicate}"),params![key,now,error])
}

// The host validates project and participant eligibility. Recheck both
// addresses inside the transaction so concurrent group joins share one grant.
pub fn create_grant(db:&Connection, req:&Value, now:&str)->rusqlite::Result<Value>{
    let field=|k:&str|req[k].as_str().ok_or(rusqlite::Error::InvalidQuery);
    let (left,right)=(field("leftId")?,field("rightId")?);
    let (lc,rc)=(field("leftChild")?,field("rightChild")?);
    let (lp,rp)=(field("leftProject")?,field("rightProject")?);
    let prior=req["priorId"].as_str();
    let direct=req["direct"].as_bool()==Some(true);
    let existing=db.query_row("SELECT id,leftId,leftChild,leftProject,rightId,rightChild,rightProject,maxMessages,createdAt,directUntil
        FROM peer_grants WHERE revokedAt IS NULL AND (directUntil IS NULL OR ?7)
        AND ((leftId=?1 AND rightId=?2 AND leftChild=?3 AND rightChild=?4
              AND ((leftProject=?5 AND rightProject=?6) OR id=?8)) OR
             (leftId=?2 AND rightId=?1 AND leftChild=?4 AND rightChild=?3
              AND ((leftProject=?6 AND rightProject=?5) OR id=?8)))
        ORDER BY createdAt DESC LIMIT 1", params![left,right,lc,rc,lp,rp,direct,prior], |r|Ok(json!({
            "id":r.get::<_,String>(0)?,"leftId":r.get::<_,String>(1)?,"leftChild":r.get::<_,String>(2)?,
            "leftProject":r.get::<_,String>(3)?,"rightId":r.get::<_,String>(4)?,"rightChild":r.get::<_,String>(5)?,
            "rightProject":r.get::<_,String>(6)?,"maxMessages":r.get::<_,i64>(7)?,"createdAt":r.get::<_,String>(8)?,
            "directUntil":r.get::<_,Option<String>>(9)?,"revokedAt":null
        }))).optional()?;
    if let Some(grant)=existing{return Ok(json!({"ok":true,"created":false,"grant":grant}))}
    if prior.is_some(){return Ok(json!({"error":"跨项目通信授权已变化"}))}
    let id=field("id")?;
    let limit=req["maxMessages"].as_i64().ok_or(rusqlite::Error::InvalidQuery)?;
    db.execute("INSERT INTO peer_grants(id,leftId,leftChild,leftProject,rightId,rightChild,rightProject,maxMessages,createdAt)
        VALUES(?,?,?,?,?,?,?,?,?)",params![id,left,lc,lp,right,rc,rp,limit,now])?;
    Ok(json!({"ok":true,"created":true,"grant":{"id":id,"leftId":left,"leftChild":lc,"leftProject":lp,
        "rightId":right,"rightChild":rc,"rightProject":rp,"maxMessages":limit,"createdAt":now,"revokedAt":null}}))
}

pub fn revoke(db: &Connection, grant: &str, now: &str) -> rusqlite::Result<Value> {
    db.execute(
        "UPDATE peer_grants SET revokedAt=? WHERE id=? AND revokedAt IS NULL",
        params![now, grant],
    )?;
    let count = fail(db, "grant", grant, now, "跨项目通信授权已撤销")?;
    Ok(json!({"ok":true,"settled":count}))
}

pub fn close(db: &Connection, run: &str, request: &Value, now: &str) -> rusqlite::Result<Value> {
    let parent = format!("workflow-run:{run}");
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_runs WHERE runId=? AND generation<>?)",
        params![run, request["generation"].as_i64()],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(json!({"error":"运行已重开，拒绝旧轮次的关闭请求"}));
    }
    if request["whenIdle"] == true {
        let count:i64=db.query_row("SELECT COUNT(*) FROM peer_messages m WHERE m.parentId=?1 AND (
            m.state IN ('queued','sending') OR
            (m.state='delivered' AND m.resultState IS NULL AND (m.guide IS NULL OR m.guide='failed')) OR
            (m.deliveryMode='mailbox' AND m.kind='ask' AND m.state IN ('inboxed','read')
              AND m.processedAt IS NULL AND m.repliedAt IS NULL AND (m.expiresAt IS NULL OR m.expiresAt>?2)
              AND (m.grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=m.grantId AND g.revokedAt IS NULL))
              AND EXISTS(SELECT 1 FROM tasks s JOIN tasks t ON t.workflowRunId=s.workflowRunId
                WHERE s.workflowRunId=?3 AND s.id=m.senderTaskId AND t.id=m.targetTaskId
                  AND s.childId=m.senderChildId AND t.childId=m.targetChildId AND s.hidden=0 AND t.hidden=0)))",
                  params![parent,now,run],|r|r.get(0))?;
        if count > 0 {
            return Ok(
                json!({"ok":true,"closed":false,"pending":true,"pendingCount":count,"released":false,"settled":0}),
            );
        }
    }
    db.execute(
        "INSERT INTO workflow_runs(runId,createdAt,closedAt) VALUES(?1,?2,?2)
       ON CONFLICT(runId) DO UPDATE SET closedAt=excluded.closedAt",
        params![run, now],
    )?;
    let released = db.execute(
        "UPDATE tasks SET hidden=1 WHERE workflowRunId=? AND hidden=0",
        [run],
    )?;
    let expired=db.execute("UPDATE peer_messages SET expiresAt=?1 WHERE parentId=?2 AND deliveryMode='mailbox'
        AND state IN ('inboxed','read') AND processedAt IS NULL AND repliedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?1)",params![now,parent])?;
    let local = fail(db, "run", &parent, now, "运行已结束，消息未送达")?;
    let remote=db.execute("UPDATE gemini_peer_messages SET state='failed',error='运行已结束，消息未送达',completedAt=COALESCE(completedAt,?),
        dispatchToken=NULL,dispatchUntil=NULL WHERE parentId=? AND direction='inbound' AND state IN ('queued','sending')",params![now,parent])?;
    Ok(
        json!({"ok":true,"closed":true,"pending":false,"pendingCount":0,"released":released>0,"settled":local+remote+expired}),
    )
}

pub fn reopen(db: &Connection, run: &str, req: &Value, now: &str) -> rusqlite::Result<Value> {
    let retry = req["retryId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let fingerprint = req["fingerprint"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let replay=db.query_row("SELECT x.runId,x.fingerprint,x.resultJson,EXISTS(SELECT 1 FROM workflow_runs w
        WHERE w.runId=x.runId AND w.generation=x.generation AND w.closedAt IS NULL) FROM workflow_reopens x WHERE retryId=?",
        [retry],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,bool>(3)?))).optional()?;
    if let Some((id, digest, result, active)) = replay {
        if id != run {
            return Ok(json!({"error":"重试控制 ID 已用于其他运行"}));
        }
        if digest != fingerprint {
            return Ok(json!({"error":"重试控制 ID 参数冲突"}));
        }
        if !active {
            return Ok(json!({"error":"重开请求已过期，运行状态已变更"}));
        }
        let result: Value =
            serde_json::from_str(&result).map_err(|_| rusqlite::Error::InvalidQuery)?;
        return Ok(json!({"ok":true,"result":result}));
    }
    let generation:i64=db.query_row("INSERT INTO workflow_runs(runId,createdAt,closedAt,generation) VALUES(?,?,NULL,1)
        ON CONFLICT(runId) DO UPDATE SET closedAt=NULL,generation=workflow_runs.generation+1 RETURNING generation",params![run,now],|r|r.get(0))?;
    let reset_ids = req["reset"].to_string();
    db.execute("UPDATE workflow_intents SET revokedAt=? WHERE runId=? AND nodeId IN (SELECT value FROM json_each(?)) AND revokedAt IS NULL",
        params![now,run,reset_ids])?;
    let reset=db.execute("UPDATE tasks SET hidden=1,childId=NULL WHERE workflowRunId=? AND workflowNodeId IN (SELECT value FROM json_each(?))
        AND (hidden=0 OR childId IS NOT NULL)",params![run,reset_ids])?;
    let restored=db.execute("UPDATE tasks SET hidden=0 WHERE workflowRunId=? AND workflowNodeId IN (SELECT value FROM json_each(?))
        AND childId IS NOT NULL AND hidden=1",params![run,req["keep"].to_string()])?;
    let result = json!({"reopened":true,"generation":generation,"restored":restored,"reset":reset});
    db.execute("INSERT INTO workflow_reopens(retryId,runId,generation,fingerprint,resultJson,createdAt) VALUES(?,?,?,?,?,?)",
        params![retry,run,generation,fingerprint,result.to_string(),now])?;
    Ok(json!({"ok":true,"result":result}))
}
