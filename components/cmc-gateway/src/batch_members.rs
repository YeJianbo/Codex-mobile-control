//! Fixed-member projection for one batch, read in ordinal order.
//! Members are joined to their exact task and frozen round rows, never to a
//! task's newer round. Command prompts are fetched only when both label and
//! taskName are missing. Only the derived title leaves the reader.

use rusqlite::{params, Connection};
use serde_json::{Map, Value};

const NEED_COMMANDS: &str = "TRIM(COALESCE(b.label,''), ' '||char(9)||char(10)||char(13))='' \
AND TRIM(COALESCE(t.name,''), ' '||char(9)||char(10)||char(13))=''";

fn opt_text(row: &rusqlite::Row<'_>, index: usize) -> Result<Option<String>, String> {
    row.get(index).map_err(|e| e.to_string())
}

fn text(row: &rusqlite::Row<'_>, index: usize) -> Result<String, String> {
    row.get(index).map_err(|e| e.to_string())
}

fn nullable(value: Option<String>) -> Value {
    value.map(Value::String).unwrap_or(Value::Null)
}

fn common_fields(row: &rusqlite::Row<'_>) -> Result<Map<String, Value>, String> {
    let mut member = Map::new();
    member.insert("taskId".into(), Value::String(text(row, 0)?));
    member.insert("roundId".into(), Value::String(text(row, 1)?));
    member.insert(
        "ordinal".into(),
        Value::from(row.get::<_, i64>(2).map_err(|e| e.to_string())?),
    );
    member.insert("label".into(), nullable(opt_text(row, 3)?));
    member.insert("key".into(), nullable(opt_text(row, 4)?));
    member.insert("dependsOn".into(), nullable(opt_text(row, 5)?));
    member.insert("afterTaskId".into(), nullable(opt_text(row, 6)?));
    // Legacy batches may have no label or stored name. Never serialize
    // the original prompt (often duplicated in the frozen round) for a title.
    let name = opt_text(row, 7)?;
    let name = if name.as_deref().is_none_or(|s| s.trim().is_empty()) {
        let command = |index: usize| row.get_ref(index).ok()?.as_str().ok();
        crate::huddle_conversations::derived_name_from_row(None, command(8))
            .or_else(|| crate::huddle_conversations::derived_name_from_row(None, command(9)))
    } else {
        name
    };
    member.insert("taskName".into(), nullable(name));
    Ok(member)
}

pub fn read(
    db: &Connection,
    batch_id: &str,
    parent_id: &str,
    mode: &str,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    if mode == "plan" {
        let sql = format!(
            "SELECT b.taskId,b.roundId,b.ordinal,b.label,b.key,b.dependsOn,b.afterTaskId,\
             t.name AS taskName,\
             CASE WHEN {NEED_COMMANDS} THEN (SELECT f.dispatchCommand FROM rounds f \
             WHERE f.taskId=t.id ORDER BY f.rowid ASC LIMIT 1) ELSE NULL END AS firstCommand,\
             CASE WHEN {NEED_COMMANDS} THEN (SELECT r.dispatchCommand FROM rounds r \
             WHERE r.id=b.roundId AND r.taskId=t.id) ELSE NULL END AS roundCommand \
             FROM batch_members b LEFT JOIN tasks t ON t.id=b.taskId AND t.parentId=b.parentId \
             WHERE b.batchId=?1 AND b.parentId=?2 ORDER BY b.ordinal"
        );
        let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![batch_id, parent_id])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            emit(Value::Object(common_fields(row)?))?;
        }
        return Ok(());
    }
    if mode == "full" {
        let sql = format!(
            "SELECT b.taskId,b.roundId,b.ordinal,b.label,b.key,b.dependsOn,b.afterTaskId,\
             t.name AS taskName,\
             CASE WHEN {NEED_COMMANDS} THEN (SELECT f.dispatchCommand FROM rounds f \
             WHERE f.taskId=t.id ORDER BY f.rowid ASC LIMIT 1) ELSE NULL END AS firstCommand,\
             CASE WHEN {NEED_COMMANDS} THEN r.dispatchCommand ELSE NULL END AS roundCommand,\
             COALESCE(CAST(CASE WHEN json_valid(r.dispatchCommand) \
             THEN json_extract(r.dispatchCommand,'$.model') END AS TEXT),t.model) AS model,\
             r.id AS matchedRound,r.queueState,r.queueReason,r.queuePosition,r.queuedAt,\
             r.localError,r.completion,r.resultVersion,r.localState,r.requestId \
             FROM batch_members b LEFT JOIN tasks t ON t.id=b.taskId AND t.parentId=b.parentId \
             LEFT JOIN rounds r ON r.id=b.roundId AND r.taskId=t.id \
             WHERE b.batchId=?1 AND b.parentId=?2 ORDER BY b.ordinal"
        );
        let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![batch_id, parent_id])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let mut member = common_fields(row)?;
            member.insert("model".into(), nullable(opt_text(row, 10)?));
            member.insert("matchedRound".into(), nullable(opt_text(row, 11)?));
            member.insert("queueState".into(), nullable(opt_text(row, 12)?));
            member.insert("queueReason".into(), nullable(opt_text(row, 13)?));
            member.insert(
                "queuePosition".into(),
                match row.get::<_, Option<i64>>(14).map_err(|e| e.to_string())? {
                    Some(position) => Value::from(position),
                    None => Value::Null,
                },
            );
            member.insert("queuedAt".into(), nullable(opt_text(row, 15)?));
            member.insert("localError".into(), nullable(opt_text(row, 16)?));
            member.insert("completion".into(), nullable(opt_text(row, 17)?));
            member.insert("resultVersion".into(), nullable(opt_text(row, 18)?));
            member.insert("localState".into(), nullable(opt_text(row, 19)?));
            member.insert("requestId".into(), nullable(opt_text(row, 20)?));
            emit(Value::Object(member))?;
        }
        return Ok(());
    }
    if mode == "unchanged" {
        let sql = format!(
            "SELECT b.taskId,b.roundId,b.ordinal,b.label,b.key,b.dependsOn,b.afterTaskId,\
             t.name AS taskName,\
             CASE WHEN {NEED_COMMANDS} THEN (SELECT f.dispatchCommand FROM rounds f \
             WHERE f.taskId=t.id ORDER BY f.rowid ASC LIMIT 1) ELSE NULL END AS firstCommand,\
             CASE WHEN {NEED_COMMANDS} THEN r.dispatchCommand ELSE NULL END AS roundCommand,\
             r.id AS matchedRound,r.queueState,r.localState,r.requestId,r.resultVersion,
             CASE WHEN r.completion IS NULL OR r.completion='' THEN NULL
                  WHEN json_valid(r.completion) THEN json_object('state',json_extract(r.completion,'$.state'))
                  ELSE json_object() END \
             FROM batch_members b LEFT JOIN tasks t ON t.id=b.taskId AND t.parentId=b.parentId \
             LEFT JOIN rounds r ON r.id=b.roundId AND r.taskId=t.id \
             WHERE b.batchId=?1 AND b.parentId=?2 ORDER BY b.ordinal"
        );
        let mut stmt = db.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![batch_id, parent_id])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let mut member = common_fields(row)?;
            member.insert("matchedRound".into(), nullable(opt_text(row, 10)?));
            member.insert("queueState".into(), nullable(opt_text(row, 11)?));
            member.insert("localState".into(), nullable(opt_text(row, 12)?));
            member.insert("requestId".into(), nullable(opt_text(row, 13)?));
            member.insert("resultVersion".into(), nullable(opt_text(row, 14)?));
            member.insert("completion".into(), nullable(opt_text(row, 15)?));
            emit(Value::Object(member))?;
        }
        return Ok(());
    }
    Err("invalid batch mode".to_string())
}
