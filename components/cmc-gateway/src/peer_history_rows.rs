//! Raw peer-history rows for Huddle: the local `peer_messages` page and, for
//! a remote-child task without an id, the `gemini_peer_messages` page.
//!
//! Mirrors the TS `peerHistory` SQL and its stable page merge. Each side is
//! read through its own prefix index and bounded to the top K rowids before
//! the two sides are merged; no transaction is opened and nothing is written.

use rusqlite::types::{Type, Value as SqlValue, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde_json::{Map, Number, Value};

// Fields read by `peerView`, `verifiedPeerInstruction` (including its
// `mailScope` check) and the recipient mark pass. Large internal fields such
// as fingerprint, deliveryPolicy and requestId are intentionally omitted.
const LOCAL_COLUMNS: &str = "id,roundId,senderTaskId,senderChildId,targetTaskId,\
targetChildId,replyTo,parentId,projectPath,grantId,text,depth,state,error,\
createdAt,deliveredAt,completedAt,resultState,resultError,guide,deliveryMode,\
readAt,kind,expiresAt,injectedAt,wokenAt,repliedAt,repliedBy,replacedBy,processedAt,\
processedBy,ackPolicy,ackStatus,rootAskId,chainPath,budget";

// Fields read by `peerViewGemini`; `direction` is the remote/local marker.
const GEMINI_COLUMNS: &str = "id,direction,taskId,senderTaskId,senderChildId,\
senderLabel,replyTo,text,depth,state,error,roundId,createdAt,deliveredAt,\
claimedAt,completedAt,resultState,resultError,kind,expiresAt";

const ACTIVE: &str = "(expiresAt IS NULL OR expiresAt>?) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g \
WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

struct Entry {
    rowid: i64,
    created_at: String,
    value: Value,
}

fn query(db: &Connection, sql: &str, params: &[SqlValue]) -> rusqlite::Result<Vec<Entry>> {
    let mut stmt = db.prepare(sql)?;
    let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut cursor = stmt.query(params_from_iter(params.iter()))?;
    let mut entries = Vec::new();
    while let Some(row) = cursor.next()? {
        let rowid: i64 = row.get(0)?;
        let mut object = Map::with_capacity(columns.len().saturating_sub(1));
        for (index, name) in columns.iter().enumerate().skip(1) {
            let value = match row.get_ref(index)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(number) => Value::from(number),
                ValueRef::Real(number) => {
                    Number::from_f64(number).map(Value::Number).ok_or_else(|| {
                        rusqlite::Error::InvalidColumnType(index, name.clone(), Type::Real)
                    })?
                }
                ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
                    Ok(text) => Value::String(text.to_owned()),
                    Err(_) => {
                        return Err(rusqlite::Error::InvalidColumnType(
                            index,
                            name.clone(),
                            Type::Text,
                        ))
                    }
                },
                ValueRef::Blob(_) => {
                    return Err(rusqlite::Error::InvalidColumnType(
                        index,
                        name.clone(),
                        Type::Blob,
                    ))
                }
            };
            object.insert(name.clone(), value);
        }
        let created_at = object
            .get("createdAt")
            .and_then(Value::as_str)
            .ok_or(rusqlite::Error::InvalidQuery)?
            .to_owned();
        entries.push(Entry {
            rowid,
            created_at,
            value: Value::Object(object),
        });
    }
    Ok(entries)
}

pub fn virtual_sent(
    db: &Connection,
    parent: &str,
    sender: &str,
    key: &str,
) -> rusqlite::Result<Option<Value>> {
    let sql=format!("SELECT rowid,{GEMINI_COLUMNS},fingerprint FROM gemini_peer_messages WHERE parentId=? AND direction='outbound' AND COALESCE(senderTaskId,taskId)=? AND clientRequestId=?");
    Ok(query(
        db,
        &sql,
        &[
            SqlValue::Text(parent.into()),
            SqlValue::Text(sender.into()),
            SqlValue::Text(key.into()),
        ],
    )?
    .pop()
    .map(|entry| entry.value))
}

pub fn virtual_received(
    db: &Connection,
    parent: &str,
    task: &str,
    key: &str,
) -> rusqlite::Result<Option<Value>> {
    let sql = format!(
        "SELECT rowid,{GEMINI_COLUMNS},parentId,projectPath,fingerprint,clientRequestId
        FROM gemini_peer_messages WHERE parentId=?1 AND direction='inbound'
        AND COALESCE(senderTaskId,taskId)=?2 AND taskId=?2 AND clientRequestId=?3"
    );
    Ok(query(
        db,
        &sql,
        &[
            parent.to_owned().into(),
            task.to_owned().into(),
            key.to_owned().into(),
        ],
    )?
    .pop()
    .map(|entry| entry.value))
}

pub fn sent(db: &Connection, sender: &str, key: &str) -> rusqlite::Result<Option<Value>> {
    let sql=format!("SELECT rowid,{LOCAL_COLUMNS},fingerprint FROM peer_messages WHERE senderTaskId=? AND clientRequestId=?");
    Ok(query(
        db,
        &sql,
        &[SqlValue::Text(sender.into()), SqlValue::Text(key.into())],
    )?
    .pop()
    .map(|entry| entry.value))
}

fn local_branch(
    db: &Connection,
    side: &str,
    task: &str,
    child: &str,
    id: Option<&str>,
    now: &str,
    capped: i64,
) -> rusqlite::Result<Vec<Entry>> {
    let filter = if id.is_some() {
        format!(" AND id=? AND {ACTIVE}")
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT rowid,{LOCAL_COLUMNS} FROM peer_messages \
         WHERE {side}TaskId=? AND {side}ChildId=?{filter} \
         ORDER BY rowid DESC LIMIT ?"
    );
    let mut params = vec![
        SqlValue::Text(task.to_owned()),
        SqlValue::Text(child.to_owned()),
    ];
    if let Some(value) = id {
        params.push(SqlValue::Text(value.to_owned()));
        params.push(SqlValue::Text(now.to_owned()));
    }
    params.push(SqlValue::Integer(capped));
    query(db, &sql, &params)
}

fn gemini_branch(
    db: &Connection,
    predicate: &str,
    task: &str,
    capped: i64,
) -> rusqlite::Result<Vec<Entry>> {
    let sql = format!(
        "SELECT rowid,{GEMINI_COLUMNS} FROM gemini_peer_messages \
         WHERE {predicate} ORDER BY rowid DESC LIMIT ?"
    );
    let params = [SqlValue::Text(task.to_owned()), SqlValue::Integer(capped)];
    query(db, &sql, &params)
}

fn trim_page(entries: &mut Vec<Entry>, capped: i64) {
    entries.sort_by(|left, right| right.rowid.cmp(&left.rowid));
    entries.dedup_by_key(|entry| entry.rowid);
    entries.truncate(capped as usize);
}

pub fn read(
    db: &Connection,
    task: &str,
    child: &str,
    limit: i64,
    id: Option<&str>,
    remote: bool,
    now: &str,
) -> rusqlite::Result<Vec<Value>> {
    let capped = limit.clamp(1, 100);
    let mut local = local_branch(db, "sender", task, child, id, now, capped)?;
    local.extend(local_branch(db, "target", task, child, id, now, capped)?);
    trim_page(&mut local, capped);

    let mut remote_rows = Vec::new();
    if remote && id.is_none() {
        remote_rows.extend(gemini_branch(
            db,
            "direction='outbound' AND senderTaskId=?",
            task,
            capped,
        )?);
        remote_rows.extend(gemini_branch(
            db,
            "direction='inbound' AND taskId=?",
            task,
            capped,
        )?);
        trim_page(&mut remote_rows, capped);
    }

    // Local rows come first and each side is already in rowid-desc order, so
    // the stable createdAt sort matches the TS array merge before truncation.
    let mut page = local;
    page.extend(remote_rows);
    page.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    page.truncate(capped as usize);
    Ok(page.into_iter().map(|entry| entry.value).collect())
}

// The console may inspect a closed run or revoked grant without claiming mail.
pub fn timeline(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use rusqlite::{Transaction, TransactionBehavior};
    use serde_json::json;
    let key = input["id"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let limit = input["limit"]
        .as_i64()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)?;
    if input["op"] == "workflowHistory" {
        let rows = query(&tx,
            "SELECT m.rowid,m.id,s.workflowNodeId AS 'from',t.workflowNodeId AS 'to',
                m.text,m.createdAt,m.kind,m.replyTo,m.ackPolicy,m.ackStatus,
                CASE WHEN m.repliedAt IS NOT NULL THEN 'replied'
                     WHEN m.processedAt IS NOT NULL THEN 'processed'
                     WHEN m.kind='ask' AND julianday(m.expiresAt)<=julianday('now') THEN 'expired'
                     ELSE m.state END AS state
             FROM peer_messages m JOIN tasks s ON s.id=m.senderTaskId JOIN tasks t ON t.id=m.targetTaskId
             WHERE m.parentId GLOB 'workflow-run:*' AND m.parentId='workflow-run:'||?1 AND s.workflowRunId=?1 AND t.workflowRunId=s.workflowRunId
               AND s.workflowNodeId IS NOT NULL AND t.workflowNodeId IS NOT NULL
               AND m.deliveredAt IS NOT NULL AND m.state!='failed' ORDER BY m.rowid LIMIT ?2",
            &[key.to_owned().into(), limit.clamp(1,200).into()])?;
        let rows: Vec<_> = rows
            .into_iter()
            .map(|mut entry| {
                if entry.value["replyTo"].is_null() {
                    entry.value.as_object_mut().unwrap().remove("replyTo");
                }
                entry.value
            })
            .collect();
        tx.commit()?;
        return Ok(json!({"rows":rows}));
    }
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM peer_grants WHERE id=?)",
        [key],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(json!({"error":"找不到通信授权"}));
    }
    let project = input["project"] == true;
    let rows = query(
        &tx,
        &format!(
            "SELECT rowid,{LOCAL_COLUMNS} FROM peer_messages
        WHERE grantId=? ORDER BY createdAt DESC LIMIT ?"
        ),
        &[key.to_owned().into(), limit.clamp(1, 100).into()],
    )?;
    let mut ids = std::collections::HashSet::new();
    for row in &rows {
        for field in ["senderTaskId", "targetTaskId"] {
            if let Some(id) = row.value[field].as_str() {
                ids.insert(id);
            }
        }
    }
    if project {
        let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
            r.get(0)
        })?;
        let prefix = input["prefix"].as_str().unwrap_or("gemini-remote:");
        let mut label_map = std::collections::HashMap::new();
        if !ids.is_empty() {
            let mut stmt = tx.prepare(
                "SELECT id,name,model,(SELECT dispatchCommand FROM rounds
                 WHERE taskId=tasks.id ORDER BY rowid LIMIT 1) FROM tasks WHERE id IN (SELECT value FROM json_each(?))",
            )?;
            let mut cursor = stmt.query([json!(ids).to_string()])?;
            while let Some(r) = cursor.next()? {
                let id: String = r.get(0)?;
                let name: Option<String> = r.get(1)?;
                let model: String = r.get(2)?;
                let command: Option<String> = r.get(3)?;
                if let Some(label) = grant_label(name.as_deref(), &model, command.as_deref()) {
                    label_map.insert(id, label);
                }
            }
        }
        tx.commit()?;
        let raw_rows: Vec<_> = rows.into_iter().map(|entry| entry.value).collect();
        let messages =
            super::peer_history_view::project_grant_messages(&raw_rows, &label_map, &now, prefix);
        return Ok(json!({"messages": messages}));
    }
    let labels = {
        let mut stmt=tx.prepare("SELECT id,name,model,(SELECT dispatchCommand FROM rounds
             WHERE taskId=tasks.id ORDER BY rowid LIMIT 1) FROM tasks WHERE id IN (SELECT value FROM json_each(?))")?;
        let items = stmt.query_map([json!(ids).to_string()], |r| {
            Ok(json!({
                "id":r.get::<_,String>(0)?, "name":r.get::<_,Option<String>>(1)?,
                "model":r.get::<_,String>(2)?, "command":r.get::<_,Option<String>>(3)?
            }))
        })?;
        items.collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.commit()?;
    let rows: Vec<_> = rows.into_iter().map(|entry| entry.value).collect();
    Ok(json!({"rows":rows,"labels":labels}))
}

pub(crate) fn derived_from_command(raw: Option<&str>) -> Option<String> {
    let raw = raw.filter(|s| !s.is_empty())?;
    let command = match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => map
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        Ok(_) => String::new(),
        Err(_) => raw.to_owned(),
    };
    if command.is_empty() {
        return None;
    }
    let derived = super::text_view::derive_task_name(&command, 80);
    (!derived.is_empty()).then_some(derived)
}

fn grant_label(name: Option<&str>, model: &str, command: Option<&str>) -> Option<String> {
    if let Some(cleaned) = super::text_view::clean_task_display_name(name) {
        return Some(cleaned);
    }
    if let Some(derived) = derived_from_command(command) {
        return Some(derived);
    }
    let fallback = name.filter(|s| !s.is_empty()).unwrap_or(model);
    if let Some(cleaned) = super::text_view::clean_task_display_name(Some(fallback)) {
        return Some(cleaned);
    }
    (!fallback.is_empty()).then(|| fallback.to_owned())
}

// Prefilter only. The gateway still checks the canonical project and current
// session before returning any candidate. Unresolvable aliases need that check.
fn project_key(project: &str) -> Option<String> {
    use std::path::Path;
    let mut path = Path::new(project);
    if !path.is_absolute()
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return None;
    }
    let mut missing = Vec::new();
    loop {
        match path.canonicalize() {
            Ok(mut resolved) => {
                resolved.extend(missing.into_iter().rev());
                let key = resolved.to_str()?;
                return Some(if cfg!(windows) {
                    key.to_lowercase()
                } else {
                    key.to_owned()
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // A dangling symlink must be resolved by the gateway's own rules.
                if path.symlink_metadata().is_ok() {
                    return None;
                }
                missing.push(path.file_name()?);
                path = path.parent()?;
            }
            Err(_) => return None,
        }
    }
}

const GRANT_COLUMNS: &str = "id,leftId,leftChild,leftProject,rightId,rightChild,rightProject,maxMessages,createdAt,revokedAt,directUntil";

fn query_grants(db: &Connection, sql: &str, params: &[SqlValue]) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = db.prepare(sql)?;
    let mut cursor = stmt.query(params_from_iter(params.iter()))?;
    let mut out = Vec::new();
    while let Some(r) = cursor.next()? {
        let mut obj = Map::new();
        obj.insert("id".into(), Value::String(r.get(0)?));
        obj.insert("leftId".into(), Value::String(r.get(1)?));
        obj.insert("leftChild".into(), Value::String(r.get(2)?));
        obj.insert("leftProject".into(), Value::String(r.get(3)?));
        obj.insert("rightId".into(), Value::String(r.get(4)?));
        obj.insert("rightChild".into(), Value::String(r.get(5)?));
        obj.insert("rightProject".into(), Value::String(r.get(6)?));
        obj.insert("maxMessages".into(), Value::from(r.get::<_, i64>(7)?));
        obj.insert("createdAt".into(), Value::String(r.get(8)?));
        obj.insert(
            "revokedAt".into(),
            r.get::<_, Option<String>>(9)?
                .map_or(Value::Null, Value::String),
        );
        if let Some(until) = r.get::<_, Option<String>>(10)? {
            obj.insert("directUntil".into(), Value::String(until));
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

fn slice_utf16(text: &str, max_units: usize) -> &str {
    let mut units = 0usize;
    for (idx, ch) in text.char_indices() {
        let len = ch.len_utf16();
        if units + len > max_units {
            return &text[..idx];
        }
        units += len;
    }
    text
}

pub fn external_previews(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use serde_json::json;
    let prefix = input["prefix"].as_str().unwrap_or("gemini-remote:");
    let limit = input["limit"].as_i64().unwrap_or(60).clamp(1, 100);
    let rows = if prefix == "gemini-remote:" {
        let mut stmt = db.prepare(
            "SELECT senderTaskId,senderChildId,targetChildId,projectPath,substr(text,1,340),state
             FROM peer_messages
             WHERE senderTaskId GLOB 'gemini-remote:*' OR targetTaskId GLOB 'gemini-remote:*'
             ORDER BY createdAt DESC,rowid DESC LIMIT ?1",
        )?;
        let rows = stmt
            .query_map([limit], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    } else {
        let pattern = format!("{prefix}*");
        let mut stmt = db.prepare(
            "SELECT senderTaskId,senderChildId,targetChildId,projectPath,substr(text,1,340),state
             FROM peer_messages
             WHERE senderTaskId GLOB ?1 OR targetTaskId GLOB ?1
             ORDER BY createdAt DESC,rowid DESC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(rusqlite::params![pattern, limit], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let projected: Vec<Value> = rows
        .into_iter()
        .map(
            |(sender_task_id, sender_child_id, target_child_id, workspace, text, state)| {
                let incoming = sender_task_id.starts_with(prefix);
                let session_id = if incoming {
                    target_child_id.map_or(Value::Null, Value::String)
                } else {
                    Value::String(sender_child_id)
                };
                let body = if incoming {
                    super::peer_preview::legacy_external_body(&text)
                } else {
                    &text
                };
                let dir_label = if incoming {
                    "Gemini → 我"
                } else {
                    "我 → Gemini"
                };
                let state_label = if state == "read" {
                    " · 已读"
                } else {
                    " · 已入箱"
                };
                let preview = format!("{dir_label}{state_label}：{}", slice_utf16(body, 200));
                json!({
                    "sessionId": session_id,
                    "workspace": workspace,
                    "preview": preview,
                })
            },
        )
        .collect();
    Ok(json!({ "rows": projected }))
}

pub(crate) fn active_grants(
    db: &Connection,
    ids: &std::collections::HashSet<String>,
) -> rusqlite::Result<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    query_grants(
        db,
        &format!(
            "SELECT {GRANT_COLUMNS} FROM peer_grants
             WHERE revokedAt IS NULL AND id IN (SELECT value FROM json_each(?1))"
        ),
        &[SqlValue::Text(serde_json::json!(ids).to_string())],
    )
}

pub fn claim_scope(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use rusqlite::{Transaction, TransactionBehavior};
    use serde_json::json;
    let child_id = input["childId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let claim = input["claim"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    let mut stmt = tx.prepare(
        "SELECT senderTaskId,senderChildId,targetTaskId,targetChildId,parentId,projectPath,grantId
         FROM peer_messages
         WHERE targetChildId=?1 AND hintClaim=?2 AND hintUntil>?3
           AND state='inboxed' AND (wokenAt IS NULL OR (kind='ask' AND ackPolicy IS NOT NULL AND remindedAt IS NULL)) AND readAt IS NULL
           AND (expiresAt IS NULL OR expiresAt>?3)",
    )?;
    let mut rows = Vec::new();
    let mut grant_ids = std::collections::HashSet::new();
    let mut cursor = stmt.query(rusqlite::params![child_id, claim, now])?;
    while let Some(r) = cursor.next()? {
        let grant_id: Option<String> = r.get(6)?;
        if let Some(id) = grant_id.as_deref().filter(|s| !s.is_empty()) {
            grant_ids.insert(id.to_owned());
        }
        rows.push(json!({
            "senderTaskId": r.get::<_, String>(0)?,
            "senderChildId": r.get::<_, String>(1)?,
            "targetTaskId": r.get::<_, String>(2)?,
            "targetChildId": r.get::<_, Option<String>>(3)?,
            "parentId": r.get::<_, String>(4)?,
            "projectPath": r.get::<_, String>(5)?,
            "grantId": grant_id,
        }));
    }
    drop(cursor);
    drop(stmt);
    let grants = active_grants(&tx, &grant_ids)?;
    tx.commit()?;
    Ok(json!({ "rows": rows, "grants": grants }))
}

pub fn task_peer_summary(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use rusqlite::{Transaction, TransactionBehavior};
    let task_id = input["taskId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)?;
    let mut result = {
        let mut projector =
            super::task_peers::projector(&tx).map_err(|_| rusqlite::Error::InvalidQuery)?;
        projector(task_id, true, true).map_err(|_| rusqlite::Error::InvalidQuery)?
    };
    if let Some(round) = input["roundId"].as_str() {
        use rusqlite::OptionalExtension;
        result["parentNotification"] = tx.query_row(
            "SELECT CASE
               WHEN deliveredAt IS NOT NULL AND deliveredVersion IS resultVersion THEN 'delivered'
               WHEN parentConsumedAt IS NOT NULL AND parentConsumedVersion IS resultVersion THEN 'consumed'
               WHEN deliveryUncertainAt IS NOT NULL AND deliveryUncertainVersion IS resultVersion THEN 'uncertain'
               WHEN parentNotifiedAt IS NOT NULL THEN 'queued'
               ELSE 'pending' END,notificationError
             FROM rounds WHERE id=?1 AND taskId=?2 AND notifyParent=1",
            [round, task_id],
            |row| {
                let mut notice = serde_json::json!({"state":row.get::<_,String>(0)?});
                if let Some(error) = row.get::<_,Option<String>>(1)?.filter(|s| !s.is_empty()) {
                    notice["error"] = Value::from(error);
                }
                Ok(notice)
            },
        ).optional()?.unwrap_or(Value::Null);
    }
    tx.commit()?;
    Ok(result)
}

pub fn live_tasks(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use rusqlite::{Transaction, TransactionBehavior};
    use serde_json::json;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)?;
    let child_ids: Option<Vec<&str>> = input
        .get("childIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect());
    let mut rows = Vec::new();
    let skip_query = matches!(child_ids.as_deref(), Some([]));
    if !skip_query {
        let (sql, params): (&str, Vec<SqlValue>) = match child_ids {
            Some(ids) => (
                "SELECT id,parentId,projectPath,model,effort,accessMode,writablePaths,taskPolicy,
                        childId,createdAt,hidden,execution,workflowRunId,workflowNodeId,roleContext,name,
                        (SELECT dispatchCommand FROM rounds WHERE taskId=tasks.id ORDER BY rowid ASC LIMIT 1) AS firstCommand
                 FROM tasks WHERE hidden=0 AND childId IN (SELECT value FROM json_each(?1))",
                vec![SqlValue::Text(json!(ids).to_string())],
            ),
            None => (
                "SELECT id,parentId,projectPath,model,effort,accessMode,writablePaths,taskPolicy,
                        childId,createdAt,hidden,execution,workflowRunId,workflowNodeId,roleContext,name,
                        (SELECT dispatchCommand FROM rounds WHERE taskId=tasks.id ORDER BY rowid ASC LIMIT 1) AS firstCommand
                 FROM tasks WHERE hidden=0 AND childId IS NOT NULL",
                Vec::new(),
            ),
        };
        let mut stmt = tx.prepare(sql)?;
        let mut cursor = stmt.query(params_from_iter(params.iter()))?;
        while let Some(r) = cursor.next()? {
            let name: Option<String> = r.get(15)?;
            let first_command: Option<String> = r.get(16)?;
            let display_name = super::text_view::clean_task_display_name(name.as_deref())
                .or_else(|| derived_from_command(first_command.as_deref()));
            rows.push(json!({
                "id": r.get::<_, String>(0)?,
                "parentId": r.get::<_, String>(1)?,
                "projectPath": r.get::<_, String>(2)?,
                "model": r.get::<_, String>(3)?,
                "effort": r.get::<_, Option<String>>(4)?,
                "accessMode": r.get::<_, String>(5)?,
                "writablePaths": r.get::<_, Option<String>>(6)?,
                "taskPolicy": r.get::<_, Option<String>>(7)?,
                "childId": r.get::<_, Option<String>>(8)?,
                "createdAt": r.get::<_, String>(9)?,
                "hidden": r.get::<_, i64>(10)?,
                "execution": r.get::<_, Option<String>>(11)?,
                "workflowRunId": r.get::<_, Option<String>>(12)?,
                "workflowNodeId": r.get::<_, Option<String>>(13)?,
                "roleContext": r.get::<_, Option<String>>(14)?,
                "name": name,
                "displayName": display_name,
            }));
        }
    }
    let relations = match input["viewerId"].as_str().filter(|s| !s.is_empty()) {
        Some(viewer_id) => query_grants(
            &tx,
            &format!(
                "SELECT {GRANT_COLUMNS} FROM peer_grants WHERE leftId=?1 OR rightId=?1 ORDER BY rowid DESC"
            ),
            &[SqlValue::Text(viewer_id.to_owned())],
        )?,
        None => Vec::new(),
    };
    tx.commit()?;
    Ok(json!({ "rows": rows, "relations": relations }))
}

pub fn list_grants(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use serde_json::json;
    let limit = input["limit"].as_i64().unwrap_or(100).clamp(1, 500);
    let grants = query_grants(
        db,
        &format!("SELECT {GRANT_COLUMNS} FROM peer_grants ORDER BY createdAt DESC LIMIT ?1"),
        &[SqlValue::Integer(limit)],
    )?;
    Ok(json!({ "rows": grants }))
}

pub fn targets(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    use serde_json::json;
    let project = input["project"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let parent = input["parent"].as_str();
    let (predicate, params) = match parent {
        Some(id) => ("parentId=?1", vec![SqlValue::Text(id.to_owned())]),
        None => ("childId IS NOT NULL", vec![]),
    };
    // Release the SQLite cursor before doing any filesystem I/O.
    let mut projects = {
        let mut stmt = db.prepare(&format!(
            "SELECT DISTINCT projectPath FROM tasks WHERE hidden=0 AND {predicate}"
        ))?;
        let paths = stmt.query_map(params_from_iter(params.iter()), |r| r.get::<_, String>(0))?;
        paths.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if let Some(key) = project_key(project) {
        projects.retain(|candidate| {
            candidate == project || project_key(candidate).is_none_or(|other| other == key)
        });
    }
    if projects.is_empty() {
        return Ok(json!({"rows":[]}));
    }
    let mut params = params;
    params.push(SqlValue::Text(json!(projects).to_string()));
    if input["projected"] == true {
        use rusqlite::{Transaction, TransactionBehavior};
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)?;
        let exclude_sql = match input["excludeId"].as_str().filter(|s| !s.is_empty()) {
            Some(id) => {
                params.push(SqlValue::Text(id.to_owned()));
                " AND id!=?"
            }
            None => "",
        };
        let sql = format!(
            "SELECT id,parentId,name,model,childId,projectPath,createdAt,workflowRunId,workflowNodeId,
                (SELECT dispatchCommand FROM rounds WHERE taskId=tasks.id ORDER BY rowid ASC LIMIT 1) AS firstCommand
             FROM tasks WHERE hidden=0 AND {predicate} AND projectPath IN (SELECT value FROM json_each(?)){exclude_sql}
             ORDER BY rowid"
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut cursor = stmt.query(params_from_iter(params.iter()))?;
        let mut rows = Vec::new();
        while let Some(r) = cursor.next()? {
            let id: String = r.get(0)?;
            let parent_id: String = r.get(1)?;
            let name: Option<String> = r.get(2)?;
            let model: String = r.get(3)?;
            let child_id: Option<String> = r.get(4)?;
            let project_path: String = r.get(5)?;
            let created_at: String = r.get(6)?;
            let workflow_run_id: Option<String> = r.get(7)?;
            let workflow_node_id: Option<String> = r.get(8)?;
            let first_command: Option<String> = r.get(9)?;
            let display_name = super::text_view::clean_task_display_name(name.as_deref())
                .or_else(|| derived_from_command(first_command.as_deref()));
            rows.push(json!({
                "id": id,
                "parentId": parent_id,
                "displayName": display_name,
                "model": model,
                "childId": child_id,
                "projectPath": project_path,
                "createdAt": created_at,
                "workflowRunId": workflow_run_id,
                "workflowNodeId": workflow_node_id,
            }));
        }
        drop(cursor);
        drop(stmt);
        let mut out = json!({"rows": rows});
        if input["includeRelations"] == true {
            if let Some(viewer_id) = input["excludeId"].as_str().filter(|s| !s.is_empty()) {
                let relations = query_grants(
                    &tx,
                    &format!(
                        "SELECT {GRANT_COLUMNS} FROM peer_grants WHERE leftId=?1 OR rightId=?1 ORDER BY rowid DESC"
                    ),
                    &[SqlValue::Text(viewer_id.to_owned())],
                )?;
                out["relations"] = Value::Array(relations);
            }
        }
        tx.commit()?;
        return Ok(out);
    }
    let sql = format!("SELECT rowid,id,parentId,name,model,childId,projectPath,createdAt,workflowRunId,workflowNodeId
        FROM tasks WHERE hidden=0 AND {predicate} AND projectPath IN (SELECT value FROM json_each(?)) ORDER BY rowid");
    let rows: Vec<_> = query(db, &sql, &params)?
        .into_iter()
        .map(|entry| entry.value)
        .collect();
    Ok(json!({"rows":rows}))
}
