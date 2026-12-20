//! A workflow launch may race close, reopen, replacement and receipt replay.
//! Recheck ownership and generation under the same lock as both binding writes.
use ring::digest::{digest, SHA256};
use rusqlite::{
    params, Connection, Error, OptionalExtension, Result, Transaction, TransactionBehavior,
};
use serde_json::{json, Value};

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::InvalidQuery)
}

pub fn run(db: &Connection, v: &Value) -> Result<Value> {
    let action = field(v, "action")?;
    let now = field(v, "now")?;
    let request = v["requestId"].as_str();
    // Ordinary thread-created events have no workflow intent. Never acquire
    // the WAL write lock for them.
    if matches!(action, "bind" | "bindStep" | "bindCoordinator") {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_intents WHERE requestId=?1)
            OR EXISTS(SELECT 1 FROM workflow_coordinator_intents WHERE requestId=?1)",
            [field(v, "requestId")?],
            |r| r.get(0),
        )?;
        if !exists {
            return Ok(json!({}));
        }
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let result = match action {
        "intendStep" => {
            let run = field(v, "runId")?;
            tx.execute("INSERT INTO workflow_runs(runId,createdAt) VALUES(?,?) ON CONFLICT(runId) DO NOTHING",params![run,now])?;
            tx.execute("INSERT INTO workflow_intents(requestId,runId,nodeId,taskId,projectPath,model,effort,permission,title,createdAt,generation,revokedAt)
                SELECT ?1,runId,?2,?3,?4,?5,?6,?7,?8,?9,generation,CASE WHEN closedAt IS NOT NULL THEN ?9 END
                FROM workflow_runs WHERE runId=?10 ON CONFLICT(requestId) DO NOTHING",
                params![request,field(v,"nodeId")?,field(v,"taskId")?,field(v,"projectPath")?,field(v,"model")?,v["effort"].as_str(),field(v,"permission")?,v["title"].as_str(),now,run])?;
            json!({})
        }
        "intendCoordinator" => {
            tx.execute("INSERT INTO workflow_coordinator_intents(requestId,workflowId,projectPath,createdAt) VALUES(?,?,?,?) ON CONFLICT(requestId) DO NOTHING",
                params![request,field(v,"workflowId")?,field(v,"projectPath")?,now])?;
            json!({})
        }
        "release" => {
            let changed = tx.execute(
                "UPDATE tasks SET hidden=1 WHERE workflowRunId=? AND workflowNodeId=? AND hidden=0",
                params![field(v, "runId")?, field(v, "nodeId")?],
            )?;
            json!({"released":changed>0})
        }
        "bindStep" => step(&tx, v, now)?,
        "bindCoordinator" | "adopt" => coordinator(&tx, v, now, action == "adopt")?,
        "bind" => {
            let row = step(&tx, v, now)?;
            if row["taskId"].is_string() || row["error"].is_string() {
                row
            } else {
                coordinator(&tx, v, now, false)?
            }
        }
        _ => return Err(Error::InvalidQuery),
    };
    if result.get("error").is_none() {
        tx.commit()?;
    }
    Ok(result)
}

fn step(db: &Connection, v: &Value, now: &str) -> Result<Value> {
    let request = field(v, "requestId")?;
    let thread = field(v, "threadId")?;
    let input=db.query_row("SELECT i.rowid,i.runId,i.nodeId,i.taskId,i.projectPath,i.model,i.effort,i.permission,i.title,i.createdAt
        FROM workflow_intents i JOIN workflow_runs w ON w.runId=i.runId AND w.generation=i.generation
        WHERE i.requestId=? AND i.revokedAt IS NULL AND w.closedAt IS NULL",
        [request],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,r.get::<_,Option<String>>(6)?,r.get::<_,String>(7)?,r.get::<_,Option<String>>(8)?,r.get::<_,String>(9)?))).optional()?;
    let Some((seq, run, node, task, project, model, effort, permission, title, created)) = input
    else {
        return Ok(json!({}));
    };
    if v["runId"].as_str().is_some_and(|s| s != run)
        || v["nodeId"].as_str().is_some_and(|s| s != node)
    {
        return Ok(json!({}));
    }
    if db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE childId=?1 AND id<>?2) OR EXISTS(SELECT 1 FROM workflow_coordinators WHERE threadId=?1)",params![thread,task],|r| r.get::<_,bool>(0))? {
        return Ok(json!({"error":"该会话已绑定其他工作流步骤、子代理或协调器"}));
    }
    let round = format!("wf-step:{task}");
    let parent = format!("workflow-run:{run}");
    let bound=db.query_row("SELECT t.childId,t.workflowRunId,r.requestId,i.rowid FROM tasks t
        LEFT JOIN rounds r ON r.taskId=t.id AND r.id=? LEFT JOIN workflow_intents i ON i.requestId=r.requestId WHERE t.id=?",
        params![round,task],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,Option<i64>>(3)?))).optional()?;
    let mut renamed = true;
    if let Some((child, owner, prior, ordinal)) = bound {
        if owner.as_deref().is_some_and(|s| s != run) {
            return Ok(json!({"error":"工作流步骤身份冲突"}));
        }
        if let Some(child) = child {
            renamed = child != thread;
            if prior.as_deref() == Some(request) {
                if renamed {
                    return Ok(json!({}));
                }
            } else if !ordinal.is_some_and(|old| old < seq) {
                return Ok(json!({}));
            }
        }
    }
    let paths = match permission.as_str() {
        "full" => Value::Null,
        "auto" => json!([project]),
        _ => return Err(Error::InvalidQuery),
    };
    let policy=json!({"version":1,"approval":permission,"source":"workflow-step","readOnly":false,"writablePaths":paths}).to_string();
    let writable = paths.as_array().map(|_| paths.to_string());
    let name = title.as_deref().unwrap_or(&node);
    // A retry updates the address and model but cannot replace the first grant.
    db.execute("INSERT INTO tasks(id,parentId,projectPath,model,effort,accessMode,writablePaths,taskPolicy,roleContext,createdAt,hidden,execution,name,childId,workflowRunId,workflowNodeId)
        VALUES(?,?,?,?,?,'write',?,?,NULL,?,0,'direct',?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET childId=excluded.childId,hidden=0,model=excluded.model,effort=excluded.effort,
        workflowRunId=excluded.workflowRunId,workflowNodeId=excluded.workflowNodeId",
        params![task,parent,project,model,effort,writable,policy,now,name,thread,run,node])?;
    let seed = json!({"nodeId":node,"requestId":request,"runId":run}).to_string();
    let fp = crate::terminal_payload::hex(digest(&SHA256, seed.as_bytes()).as_ref());
    db.execute("INSERT INTO rounds(id,taskId,requestId,fingerprint,accessMode,taskPolicy,createdAt,notifyParent)
        SELECT ?1,id,?2,?3,accessMode,coalesce(taskPolicy,?4),?5,-1 FROM tasks WHERE id=?6
        ON CONFLICT(id) DO UPDATE SET requestId=excluded.requestId,createdAt=excluded.createdAt WHERE rounds.requestId<>excluded.requestId",
        params![round,request,fp,policy,created,task])?;
    Ok(json!({"taskId":task,"parentId":parent,"title":if renamed {Some(name)} else {None}}))
}

fn coordinator(db: &Connection, v: &Value, now: &str, adopt: bool) -> Result<Value> {
    let thread = field(v, "threadId")?;
    let (workflow, project, request) = if adopt {
        (
            field(v, "workflowId")?.to_owned(),
            field(v, "projectPath")?.to_owned(),
            "legacy-migration",
        )
    } else {
        let req = field(v, "requestId")?;
        let Some((id, project)) = db
            .query_row(
                "SELECT workflowId,projectPath FROM workflow_coordinator_intents WHERE requestId=?",
                [req],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        else {
            return Ok(json!({}));
        };
        (id, project, req)
    };
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE childId=?)",
        [thread],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(
            json!({"error":if adopt{"该会话属于工作流步骤或子代理，不能作为规划协调器"}else{"工作流步骤或子代理会话不能绑定为规划协调器"}}),
        );
    }
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_coordinators WHERE threadId=? AND workflowId<>?)",
        params![thread, workflow],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(
            json!({"error":if adopt{"该规划会话属于其他工作流"}else{"该规划会话已绑定到其他工作流"}}),
        );
    }
    let changed=db.execute("INSERT INTO workflow_coordinators(workflowId,threadId,projectPath,requestId,createdAt,updatedAt)
        VALUES(?1,?2,?3,?4,?5,?5) ON CONFLICT(workflowId) DO UPDATE SET threadId=excluded.threadId,projectPath=excluded.projectPath,
        requestId=excluded.requestId,updatedAt=excluded.updatedAt WHERE NOT ?6",params![workflow,thread,project,request,now,adopt])?;
    if changed == 0
        && !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_coordinators WHERE workflowId=? AND threadId=?)",
            params![workflow, thread],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(json!({"error":"该工作流已有其他规划会话"}));
    }
    Ok(json!({"workflowId":workflow,"threadId":thread,"projectPath":project}))
}
