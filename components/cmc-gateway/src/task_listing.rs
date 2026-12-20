//! Task listing projection: full task rows, all round headers by rowid, the
//! latest round's listing fields with peer-existence flags, and first-round
//! titles derived only when requested. Prompts stay in the native reader.

use rusqlite::{params, types::ValueRef, OptionalExtension};
use serde_json::{json, Map, Number, Value};
use std::collections::{HashMap, HashSet};

struct Header {
    id: String,
    created_at: String,
    access_mode: Option<String>,
}

pub(crate) fn task_row(row: &rusqlite::Row<'_>, columns: &[String]) -> Result<Value, String> {
    let mut record = Map::new();
    for (index, key) in columns.iter().enumerate() {
        let value = match row.get_ref(index).map_err(|e| e.to_string())? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => Value::from(n),
            ValueRef::Real(f) => Number::from_f64(f)
                .map(Value::Number)
                .ok_or_else(|| "unsupported task number".to_string())?,
            ValueRef::Text(bytes) => Value::String(
                std::str::from_utf8(bytes)
                    .map_err(|e| e.to_string())?
                    .to_owned(),
            ),
            ValueRef::Blob(_) => return Err("unsupported task column".into()),
        };
        record.insert(key.clone(), value);
    }
    Ok(Value::Object(record))
}

// Peek reads only the parent-owned task and the requested round (or its
// latest round) without loading headers, dispatchCommand or the full
// completion body; SQLite extracts the state and the final 8000 characters.
fn peek(
    db: &rusqlite::Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let id = input["taskId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("missing task id")?;
    let parent_id = input["parentId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("missing parent id")?;
    let round_id = input
        .get("roundId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let row = db
        .query_row(
            "SELECT t.id,t.parentId,t.childId,
                    r.id,r.taskId,r.requestId,r.createdAt,r.queueState,r.localState,r.localError,r.queueReason,
                    CASE WHEN r.id IS NULL THEN 0 ELSE (r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)) END AS isLatest,
                    CASE WHEN r.id IS NULL THEN 0
                         WHEN r.completion IS NULL OR r.completion='' THEN 0
                         WHEN json_valid(r.completion) THEN (json_type(r.completion)<>'null')
                         ELSE 1 END AS hasCompletion,
                    COALESCE(NULLIF(r.queueState,''),NULLIF(r.localState,''),
                        NULLIF(CASE WHEN json_valid(r.completion) THEN json_extract(r.completion,'$.state') END,''),
                        'unknown') AS state,
                    CASE WHEN json_valid(r.completion)
                         THEN substr(json_extract(r.completion,'$.result'), -8000) END AS resultTail,
                    CASE WHEN r.id IS NULL THEN NULL ELSE (
                        SELECT n.createdAt FROM rounds n
                         WHERE n.taskId=t.id AND n.rowid>r.rowid
                         ORDER BY n.rowid LIMIT 1) END AS nextCreatedAt
               FROM tasks t
               LEFT JOIN rounds r ON r.taskId=t.id AND r.id=COALESCE(?3,(
                    SELECT id FROM rounds WHERE taskId=t.id ORDER BY rowid DESC LIMIT 1))
              WHERE t.id=?1 AND t.parentId=?2",
            params![id, parent_id, round_id],
            |row| {
                let task = json!({
                    "id": row.get::<_, String>(0)?,
                    "parentId": row.get::<_, String>(1)?,
                    "childId": row.get::<_, Option<String>>(2)?,
                });
                let round = match row.get::<_, Option<String>>(3)? {
                    Some(round_id) => json!({
                        "id": round_id,
                        "taskId": row.get::<_, String>(4)?,
                        "requestId": row.get::<_, String>(5)?,
                        "createdAt": row.get::<_, String>(6)?,
                        "queueState": row.get::<_, Option<String>>(7)?,
                        "localState": row.get::<_, Option<String>>(8)?,
                        "localError": row.get::<_, Option<String>>(9)?,
                        "queueReason": row.get::<_, Option<String>>(10)?,
                        "isLatest": row.get::<_, bool>(11)?,
                        "hasCompletion": row.get::<_, bool>(12)?,
                        "state": row.get::<_, String>(13)?,
                        "resultTail": row.get::<_, Option<String>>(14)?,
                        "nextCreatedAt": row.get::<_, Option<String>>(15)?,
                    }),
                    None => Value::Null,
                };
                Ok(json!({"peek":true,"task":task,"round":round}))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        Some(row) => emit(row),
        None => emit(json!({"peek":true,"missing":true})),
    }
}

// One reader transaction binds the task, its header order and the selected
// receipt. Only a historical round needs its submitted model and effort.
pub fn inspect(
    db: &rusqlite::Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    if input["peek"] == true {
        return peek(db, input, emit);
    }
    let id = input["taskId"].as_str().ok_or("missing task id")?;
    let mut task_stmt = db
        .prepare("SELECT * FROM tasks WHERE id=?1")
        .map_err(|e| e.to_string())?;
    let names = task_stmt
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut tasks = task_stmt.query([id]).map_err(|e| e.to_string())?;
    let Some(row) = tasks.next().map_err(|e| e.to_string())? else {
        return emit(json!({"missing":true}));
    };
    let task = task_row(row, &names)?;
    if input["scope"] == "dispatch" {
        // The newest request guards delivery. Batch ownership and the context
        // cutoff belong to the dispatched round, even if it has been superseded.
        let round_id = input["roundId"].as_str().ok_or("missing round id")?;
        let mut stmt = db.prepare(
            "SELECT r.id,r.taskId,r.requestId,r.queueState,r.dispatchReason,d.batchId,d.createdAt
             FROM rounds r JOIN rounds d ON d.id=?1 AND d.taskId=r.taskId
             WHERE r.taskId=?2 ORDER BY r.rowid DESC LIMIT 1",
        ).map_err(|e| e.to_string())?;
        let columns = stmt.column_names().into_iter().map(str::to_owned).collect::<Vec<_>>();
        let mut rows = stmt.query(params![round_id, id]).map_err(|e| e.to_string())?;
        let Some(row) = rows.next().map_err(|e| e.to_string())? else {
            return emit(json!({"missing": true}));
        };
        return emit(json!({"task": task, "latest": task_row(row, &columns)?}));
    }
    let mut headers = db
        .prepare("SELECT id,createdAt,accessMode FROM rounds WHERE taskId=?1 ORDER BY rowid")
        .map_err(|e| e.to_string())?;
    let rounds = headers
        .query_map([id], |row| {
            Ok(json!({
                "id":row.get::<_,String>(0)?,
                "createdAt":row.get::<_,String>(1)?,
                "accessMode":row.get::<_,Option<String>>(2)?
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let latest = rounds.last().and_then(|h| h["id"].as_str());
    let selected = input["roundId"].as_str().or(latest);
    let mut response = json!({"task":task});
    if input["needName"] == true
        && crate::huddle_conversations::derived_name_from_row(response["task"]["name"].as_str(), None).is_none()
    {
        if let Some(first) = rounds.first().and_then(|header| header["id"].as_str()) {
            let name = db.query_row(
                "SELECT dispatchCommand FROM rounds WHERE id=?1 AND taskId=?2",
                params![first, id],
                |row| Ok(crate::huddle_conversations::derived_name_from_row(None, row.get_ref(0)?.as_str().ok())),
            ).map_err(|e| e.to_string())?;
            response["derivedName"] = json!(name);
        }
    }
    if let Some(round) = selected {
        let mut stmt = db.prepare(
            "SELECT id,taskId,requestId,fingerprint,accessMode,createdAt,localError,localState,
                    notifyParent,parentNotifiedAt,notificationError,completion,resultVersion,batchId,
                    notificationId,parentNotifiedVersion,parentConsumedAt,parentConsumedVersion,
                    deliveredAt,deliveredVersion,deliveryUncertainAt,deliveryUncertainVersion,
                    wakePendingAt,parentStopAt,approvalNoticeAt,approvalQuestionId,leaseNoticeAt,
                    queueState,queueReason,queuePosition,queuedAt,admittedAt,dispatchReason,dispatchOutcome,
                    CASE WHEN ?3 AND dispatchCommand IS NOT NULL AND dispatchCommand<>''
                         THEN json_object('model',json_extract(dispatchCommand,'$.model'),
                                          'effort',json_extract(dispatchCommand,'$.effort'))
                    END AS dispatchCommand
             FROM rounds WHERE id=?1 AND taskId=?2"
        ).map_err(|e| e.to_string())?;
        let names = stmt
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut rows = stmt
            .query(params![round, id, selected != latest])
            .map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            response["round"] = task_row(row, &names)?;
        }
    }
    response["rounds"] = Value::Array(rounds);
    emit(response)
}

pub fn run(
    db: &rusqlite::Connection,
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let raw_ids = input
        .get("ids")
        .and_then(Value::as_array)
        .ok_or("missing ids")?;
    if raw_ids.is_empty() || raw_ids.len() > 128 {
        return Err("invalid ids".into());
    }
    let mut ids = Vec::with_capacity(raw_ids.len());
    for value in raw_ids {
        let id = value
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("invalid ids")?;
        ids.push(id);
    }
    let need_names: HashSet<&str> = input
        .get("needNames")
        .and_then(Value::as_array)
        .ok_or("missing needNames")?
        .iter()
        .map(|value| value.as_str().ok_or("invalid needNames"))
        .collect::<Result<_, _>>()?;
    let parent_id = match input.get("parentId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_str().ok_or("invalid parentId")?),
    };

    let keys = serde_json::to_string(&ids).map_err(|e| e.to_string())?;
    let mut tasks: HashMap<String, Value> = HashMap::new();
    {
        let mut stmt = db
            .prepare(
                "SELECT * FROM tasks WHERE hidden=0 AND id IN (SELECT value FROM json_each(?1)) \
                 AND (?2 IS NULL OR parentId=?2)",
            )
            .map_err(|e| e.to_string())?;
        let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = stmt
            .query(params![keys, parent_id])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let task = task_row(row, &columns)?;
            let id = task["id"].as_str().ok_or("missing task id")?.to_owned();
            tasks.insert(id, task);
        }
    }

    let mut headers: HashMap<String, Vec<Header>> = HashMap::new();
    {
        let round_ids: Vec<&str> = tasks.keys().map(String::as_str).collect();
        let round_keys = serde_json::to_string(&round_ids).map_err(|e| e.to_string())?;
        let mut stmt = db
            .prepare(
                "SELECT taskId,id,createdAt,accessMode FROM rounds \
                 WHERE taskId IN (SELECT value FROM json_each(?1)) ORDER BY rowid",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![round_keys]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let task_id: String = row.get(0).map_err(|e| e.to_string())?;
            let id: String = row.get(1).map_err(|e| e.to_string())?;
            let created_at: String = row.get(2).map_err(|e| e.to_string())?;
            let access_mode: Option<String> = row.get(3).map_err(|e| e.to_string())?;
            headers.entry(task_id).or_default().push(Header {
                id,
                created_at,
                access_mode,
            });
        }
    }

    let latest_ids: Vec<&str> = headers
        .values()
        .filter_map(|rounds| rounds.last())
        .map(|header| header.id.as_str())
        .collect();
    let latest_keys = serde_json::to_string(&latest_ids).map_err(|e| e.to_string())?;
    let mut latest: HashMap<String, Value> = HashMap::new();
    {
        let mut stmt = db
            .prepare(
                "SELECT r.taskId,r.requestId,r.queueState,r.localError,r.localState,r.completion,\
                 r.resultVersion,r.notifyParent,r.parentNotifiedAt,r.deliveredAt,\
                 r.deliveredVersion,r.parentConsumedAt,r.parentConsumedVersion,\
                 r.deliveryUncertainAt,r.deliveryUncertainVersion,r.notificationError,\
                 EXISTS(SELECT 1 FROM peer_messages WHERE senderTaskId=r.taskId OR targetTaskId=r.taskId) AS hasPeer,\
                 EXISTS(SELECT 1 FROM gemini_peer_messages WHERE taskId=r.taskId AND direction='inbound') AS hasRemote \
                 FROM rounds r WHERE r.id IN (SELECT value FROM json_each(?1))",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![latest_keys])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let task_id: String = row.get(0).map_err(|e| e.to_string())?;
            let value = json!({
                "taskId": task_id.clone(),
                "requestId": row.get::<_, String>(1).map_err(|e| e.to_string())?,
                "queueState": row.get::<_, Option<String>>(2).map_err(|e| e.to_string())?,
                "localError": row.get::<_, Option<String>>(3).map_err(|e| e.to_string())?,
                "localState": row.get::<_, Option<String>>(4).map_err(|e| e.to_string())?,
                "completion": row.get::<_, Option<String>>(5).map_err(|e| e.to_string())?,
                "resultVersion": row.get::<_, Option<String>>(6).map_err(|e| e.to_string())?,
                "notifyParent": row.get::<_, i64>(7).map_err(|e| e.to_string())?,
                "parentNotifiedAt": row.get::<_, Option<String>>(8).map_err(|e| e.to_string())?,
                "deliveredAt": row.get::<_, Option<String>>(9).map_err(|e| e.to_string())?,
                "deliveredVersion": row.get::<_, Option<String>>(10).map_err(|e| e.to_string())?,
                "parentConsumedAt": row.get::<_, Option<String>>(11).map_err(|e| e.to_string())?,
                "parentConsumedVersion": row.get::<_, Option<String>>(12).map_err(|e| e.to_string())?,
                "deliveryUncertainAt": row.get::<_, Option<String>>(13).map_err(|e| e.to_string())?,
                "deliveryUncertainVersion": row.get::<_, Option<String>>(14).map_err(|e| e.to_string())?,
                "notificationError": row.get::<_, Option<String>>(15).map_err(|e| e.to_string())?,
                "hasPeer": row.get::<_, i64>(16).map_err(|e| e.to_string())?,
                "hasRemote": row.get::<_, i64>(17).map_err(|e| e.to_string())?,
            });
            latest.insert(task_id, value);
        }
    }

    let queue_ids: Vec<&str> = headers
        .iter()
        .filter(|(id, _)| {
            matches!(
                latest.get(*id).and_then(|row| row["queueState"].as_str()),
                Some("queued" | "cancelled")
            )
        })
        .filter_map(|(_, rounds)| rounds.last().map(|h| h.id.as_str()))
        .collect();
    let mut queue = if queue_ids.is_empty() {
        HashMap::new()
    } else {
        crate::task_queue::read(db, &queue_ids)?
    };

    let first_ids: Vec<&str> = headers
        .iter()
        .filter(|(task_id, _)| {
            need_names.contains(task_id.as_str())
                && tasks[*task_id]["name"]
                    .as_str()
                    .map_or(true, |n| n.trim().is_empty())
        })
        .filter_map(|(_, rounds)| rounds.first())
        .map(|header| header.id.as_str())
        .collect();
    let first_keys = serde_json::to_string(&first_ids).map_err(|e| e.to_string())?;
    let mut derived_names = HashMap::new();
    if !first_ids.is_empty() {
        let mut stmt = db
            .prepare(
                "SELECT taskId,dispatchCommand FROM rounds \
                 WHERE id IN (SELECT value FROM json_each(?1))",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![first_keys]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let task_id: String = row.get(0).map_err(|e| e.to_string())?;
            let command = row.get_ref(1).map_err(|e| e.to_string())?.as_str().ok();
            let name = crate::huddle_conversations::derived_name_from_row(None, command);
            derived_names.insert(task_id, name);
        }
    }

    for id in ids {
        let Some(task) = tasks.remove(id) else {
            continue;
        };
        let Some(rounds) = headers.get(id) else {
            continue;
        };
        if rounds.is_empty() {
            continue;
        }
        let Some(latest_value) = latest.remove(id) else {
            continue;
        };
        let rounds_json: Vec<Value> = rounds
            .iter()
            .map(|header| {
                json!({
                    "id": header.id,
                    "createdAt": header.created_at,
                    "accessMode": header.access_mode,
                })
            })
            .collect();
        let mut item = Value::Object(Map::new());
        item["task"] = task;
        item["rounds"] = Value::Array(rounds_json);
        item["latest"] = latest_value;
        if let Some(detail) = queue.remove(&rounds.last().unwrap().id) {
            item["queue"] = detail;
        }
        if let Some(name) = derived_names.remove(id) {
            item["derivedName"] = json!(name);
        }
        emit(item)?;
    }
    Ok(())
}
