use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Number, Value};
use std::collections::{HashMap, HashSet};

use super::cache::{
    build_previous_index, compare_rows_desc, row_changed, write_cache, DbStamp, IndexUpdate,
    MetadataState,
};
use super::value::{js_strict_eq, js_to_string, js_truthy};

const VISIBLE_SESSION_FILTER: &str = "s.time_deleted IS NULL AND s.time_archived IS NULL AND ((s.parent_id IS NULL AND s.task_type IN ('interactive','fork')) OR (s.parent_id IS NOT NULL AND s.task_type IN ('subagent_child','workflow_child')))";

fn selected_rows_sql(goal_fields: &str, filter: &str) -> String {
    format!(
        r#"WITH selected AS MATERIALIZED (
        SELECT s.id,s.parent_id,s.directory,s.title,s.task_type,s.time_created,s.time_updated,s.last_outcome,
          t.status target_status,t.active_run_last_seen_at{goal_fields},
          (SELECT id FROM message WHERE session_id=s.id AND coalesce(json_extract(data,'$.synthetic'),0)=0 AND coalesce(json_extract(data,'$.semantics.uiVisibility'),'visible')<>'hidden' ORDER BY sequence DESC,time_created DESC,id DESC LIMIT 1) last_id,
          (SELECT id FROM message WHERE session_id=s.id AND json_extract(data,'$.role')='user' AND coalesce(json_extract(data,'$.synthetic'),0)=0 AND coalesce(json_extract(data,'$.semantics.uiVisibility'),'visible')<>'hidden' ORDER BY sequence DESC,time_created DESC,id DESC LIMIT 1) user_id,
          (SELECT MAX(time_created) FROM message WHERE session_id=s.id AND (json_extract(data,'$.semantics.source')='interrupt_marker' OR json_extract(data,'$.error') IS NOT NULL)) settle_at
        FROM session s LEFT JOIN session_target t ON t.session_id=s.id
        WHERE {filter}
      ) SELECT s.*,MAX(l.time_updated,u.time_updated) message_updated,
        (SELECT MAX(time_updated) FROM part WHERE message_id=s.last_id) part_updated,
        json_object('role',json_extract(l.data,'$.role'),'time',json_extract(l.data,'$.time'),'finish',json_extract(l.data,'$.finish'),
          'error',json_extract(l.data,'$.error') IS NOT NULL,'providerId',json_extract(l.data,'$.providerId'),'modelId',json_extract(l.data,'$.modelId'),
          'modelSelection',json_extract(l.data,'$.modelSelection')) last_message,
        json_object('modelSelection',json_extract(u.data,'$.modelSelection'),'agent',json_extract(u.data,'$.agent'),'at',u.time_updated) user_message
      FROM selected s JOIN message l ON l.id=s.last_id JOIN message u ON u.id=s.user_id ORDER BY s.time_updated DESC"#,
        goal_fields = goal_fields,
        filter = filter
    )
}

struct Entry {
    at: Value,
    selection: Value,
}

pub(super) fn lookup_goal_fields(db: &Connection) -> Result<String, String> {
    let columns = table_columns(db, "session_target")?;
    let mut fields = String::new();
    for key in [
        "target_id",
        "objective",
        "token_budget",
        "tokens_used",
        "time_used_seconds",
        "time_created",
        "time_updated",
    ] {
        if columns.contains(key) {
            fields.push_str(&format!(",t.{key} goal_{key}"));
        }
    }
    Ok(fields)
}

fn lookup_selected_sql(goal_fields: &str, aliases: bool) -> String {
    let filter = if aliases {
        format!("s.id IN (SELECT value FROM json_each(?)) AND {VISIBLE_SESSION_FILTER}")
    } else {
        format!("s.id = ? AND {VISIBLE_SESSION_FILTER}")
    };
    selected_rows_sql(goal_fields, &filter)
}

pub(super) fn lookup_visible_row(
    db: &Connection,
    id: &str,
    goal_fields: &str,
) -> Result<Option<Value>, String> {
    let sql = lookup_selected_sql(goal_fields, false);
    let rows = query_objects_one(db, &sql, id)?;
    Ok(rows.into_iter().next())
}

pub(super) fn lookup_visible_rows(
    db: &Connection,
    ids: &[&str],
    goal_fields: &str,
) -> Result<Vec<Value>, String> {
    let sql = lookup_selected_sql(goal_fields, true);
    let ids_json = serde_json::to_string(ids).map_err(|error| error.to_string())?;
    query_objects_one(db, &sql, &ids_json)
}

fn table_exists(db: &Connection, table: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
        params![table],
        |_| Ok(()),
    )
    .optional()
    .map(|row| row.is_some())
    .map_err(sqlite_error)
}

pub(super) fn lookup_model_change(db: &Connection, id: &str) -> Result<Option<String>, String> {
    if !table_exists(db, "session_entry")? {
        return Ok(None);
    }
    let mut stmt = db
        .prepare("SELECT session_id,time_updated,json_extract(data,'$.modelSelection') sel FROM session_entry WHERE type='runtime/model_selection' AND session_id=?1")
        .map_err(sqlite_error)?;
    let mut rows = stmt.query(params![id]).map_err(sqlite_error)?;
    let mut found: Option<(Value, Value)> = None;
    while let Some(row) = rows.next().map_err(sqlite_error)? {
        let at = cell_value(row.get_ref(1).map_err(sqlite_error)?);
        let selection = cell_value(row.get_ref(2).map_err(sqlite_error)?);
        if !js_truthy(&selection) {
            continue;
        }
        let text = js_to_string(&selection);
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            found = Some((at, parsed));
        }
    }
    let Some((at, selection)) = found else {
        return Ok(None);
    };
    let mut change = Map::new();
    change.insert("selection".to_string(), selection);
    change.insert("at".to_string(), at);
    let text = serde_json::to_string(&Value::Object(change)).map_err(|error| error.to_string())?;
    Ok(Some(text))
}

pub(super) fn lookup_native_tokens(db: &Connection, id: &str) -> Result<Option<Value>, String> {
    let mut stmt = db
        .prepare(
            "SELECT SUM(input_tokens) input,SUM(output_tokens) output,SUM(cache_read_input_tokens) cached,
        SUM(reasoning_tokens) reasoning,SUM(input_tokens+output_tokens) total FROM model_usage WHERE session_id=?1 HAVING COUNT(*)>0",
        )
        .map_err(sqlite_error)?;
    let values = stmt
        .query_row(params![id], |row| {
            Ok((
                cell_value(row.get_ref(0)?),
                cell_value(row.get_ref(1)?),
                cell_value(row.get_ref(2)?),
                cell_value(row.get_ref(3)?),
                cell_value(row.get_ref(4)?),
            ))
        })
        .optional()
        .map_err(sqlite_error)?;
    let Some((input, output, cached, reasoning, total)) = values else {
        return Ok(None);
    };
    let mut tokens = Map::new();
    tokens.insert("input".to_string(), input);
    tokens.insert("output".to_string(), output);
    tokens.insert("cached".to_string(), cached);
    tokens.insert("reasoning".to_string(), reasoning);
    tokens.insert("total".to_string(), total);
    Ok(Some(Value::Object(tokens)))
}

fn table_columns(db: &Connection, table: &str) -> Result<HashSet<String>, String> {
    let mut stmt = db
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|error| error.to_string())?;
    let mut rows = stmt.query([]).map_err(|error| error.to_string())?;
    let mut columns = HashSet::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        if let Ok(name) = row.get::<_, String>(1) {
            columns.insert(name);
        }
    }
    Ok(columns)
}

fn cell_value(value: rusqlite::types::ValueRef<'_>) -> Value {
    match value {
        rusqlite::types::ValueRef::Null => Value::Null,
        rusqlite::types::ValueRef::Integer(value) => Value::from(value),
        rusqlite::types::ValueRef::Real(value) => {
            Number::from_f64(value).map_or(Value::Null, Value::Number)
        }
        rusqlite::types::ValueRef::Text(value) | rusqlite::types::ValueRef::Blob(value) => {
            Value::String(String::from_utf8_lossy(value).into_owned())
        }
    }
}

fn row_object(columns: &[String], row: &rusqlite::Row<'_>) -> Result<Value, String> {
    let mut object = Map::new();
    for (index, name) in columns.iter().enumerate() {
        let value = cell_value(row.get_ref(index).map_err(|error| error.to_string())?);
        object.insert(name.clone(), value);
    }
    Ok(Value::Object(object))
}

fn query_objects_no_params(db: &Connection, sql: &str) -> Result<Vec<Value>, String> {
    let mut stmt = db.prepare(sql).map_err(|error| error.to_string())?;
    let columns: Vec<String> = stmt
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let mut rows = stmt.query([]).map_err(|error| error.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        out.push(row_object(&columns, row)?);
    }
    Ok(out)
}

fn query_objects_one(db: &Connection, sql: &str, param: &str) -> Result<Vec<Value>, String> {
    let mut stmt = db.prepare(sql).map_err(|error| error.to_string())?;
    let columns: Vec<String> = stmt
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let mut rows = stmt
        .query(params![param])
        .map_err(|error| error.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        out.push(row_object(&columns, row)?);
    }
    Ok(out)
}

fn sqlite_error(error: rusqlite::Error) -> String {
    error.to_string()
}

pub(super) fn scan_index(
    state: &mut MetadataState,
    db: &Connection,
    stamp: DbStamp,
) -> Result<IndexUpdate, String> {
    let target_columns = table_columns(db, "session_target")?;
    let mut goal_fields = String::new();
    for key in [
        "target_id",
        "objective",
        "token_budget",
        "tokens_used",
        "time_used_seconds",
        "time_created",
        "time_updated",
    ] {
        if target_columns.contains(key) {
            goal_fields.push_str(&format!(",t.{key} goal_{key}"));
        }
    }
    let summaries_sql = format!(
        "SELECT s.id,s.parent_id,s.directory,s.title,s.task_type,s.time_created,s.time_updated,s.last_outcome,
        t.status target_status,t.active_run_last_seen_at {goal_fields} FROM session s LEFT JOIN session_target t ON t.session_id=s.id
        WHERE ((s.parent_id IS NULL AND s.task_type IN ('interactive','fork')) OR (s.parent_id IS NOT NULL AND s.task_type IN ('subagent_child','workflow_child'))) AND s.time_deleted IS NULL AND s.time_archived IS NULL"
    );
    let summaries = query_objects_no_params(db, &summaries_sql)?;
    let previous_index = build_previous_index(&state.rows);
    let mut changed_ids = Vec::new();
    for row in &summaries {
        let id = match row.get("id").and_then(Value::as_str) {
            Some(id) => id.to_string(),
            None => continue,
        };
        let old = previous_index
            .get(&id)
            .and_then(|index| state.rows.get(*index));
        let changed = match old {
            None => true,
            Some(old) => row_changed(row, old),
        };
        if changed {
            changed_ids.push(id);
        }
    }
    if changed_ids.is_empty() && summaries.len() == previous_index.len() {
        state.stamp = Some(stamp);
        return Ok(IndexUpdate::none());
    }
    let changed_ids_json =
        serde_json::to_string(&changed_ids).map_err(|error| error.to_string())?;
    let mut refreshed = if changed_ids.is_empty() {
        Vec::new()
    } else {
        query_objects_one(
            db,
            &selected_rows_sql("", "s.id IN (SELECT value FROM json_each(?))"),
            &changed_ids_json,
        )?
    };
    let has_entry = db
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_entry'",
            [],
            |_| Ok(()),
        )
        .optional()
        .map_err(sqlite_error)?
        .is_some();
    let mut by_session: HashMap<String, Entry> = HashMap::new();
    if has_entry && !changed_ids.is_empty() {
        let mut entry_stmt = db
            .prepare("SELECT session_id,time_updated,json_extract(data,'$.modelSelection') sel FROM session_entry WHERE type='runtime/model_selection' AND session_id IN (SELECT value FROM json_each(?))")
            .map_err(sqlite_error)?;
        let mut entries = entry_stmt
            .query(params![changed_ids_json.as_str()])
            .map_err(sqlite_error)?;
        while let Some(row) = entries.next().map_err(sqlite_error)? {
            let session_id = cell_value(row.get_ref(0).map_err(sqlite_error)?);
            let at = cell_value(row.get_ref(1).map_err(sqlite_error)?);
            let sel = cell_value(row.get_ref(2).map_err(sqlite_error)?);
            if !js_truthy(&sel) {
                continue;
            }
            let Some(session_id) = session_id.as_str() else {
                continue;
            };
            let text = js_to_string(&sel);
            if let Ok(selection) = serde_json::from_str::<Value>(&text) {
                by_session.insert(session_id.to_string(), Entry { at, selection });
            }
        }
    }
    let mut usage_stmt = db
        .prepare(
            "SELECT SUM(input_tokens) input,SUM(output_tokens) output,SUM(cache_read_input_tokens) cached,
        SUM(reasoning_tokens) reasoning,SUM(input_tokens+output_tokens) total FROM model_usage WHERE session_id=? HAVING COUNT(*)>0",
        )
        .map_err(sqlite_error)?;
    let mut updated: HashMap<String, Value> = HashMap::new();
    for row in &mut refreshed {
        let id = match row.get("id").and_then(Value::as_str) {
            Some(id) => id.to_string(),
            None => continue,
        };
        if let Some(entry) = by_session.get(&id) {
            let mut change = Map::new();
            change.insert("selection".to_string(), entry.selection.clone());
            change.insert("at".to_string(), entry.at.clone());
            if let Some(object) = row.as_object_mut() {
                object.insert(
                    "model_change".to_string(),
                    Value::String(
                        serde_json::to_string(&Value::Object(change))
                            .map_err(|error| error.to_string())?,
                    ),
                );
            }
        }
        let old = previous_index
            .get(&id)
            .and_then(|index| state.rows.get(*index));
        let changed = match old {
            None => true,
            Some(old_row) => [
                "time_updated",
                "message_updated",
                "part_updated",
                "last_message",
                "user_message",
                "model_change",
                "last_outcome",
                "target_status",
                "active_run_last_seen_at",
                "settle_at",
            ]
            .iter()
            .any(|key| !js_strict_eq(row.get(*key), old_row.get(*key))),
        };
        if changed {
            let fetched = usage_stmt
                .query_row(params![id.as_str()], |usage_row| {
                    Ok((
                        cell_value(usage_row.get_ref(0)?),
                        cell_value(usage_row.get_ref(1)?),
                        cell_value(usage_row.get_ref(2)?),
                        cell_value(usage_row.get_ref(3)?),
                        cell_value(usage_row.get_ref(4)?),
                    ))
                })
                .optional()
                .map_err(sqlite_error)?;
            if let Some((input, output, cached, reasoning, total)) = fetched {
                let mut tokens = Map::new();
                tokens.insert("input".to_string(), input);
                tokens.insert("output".to_string(), output);
                tokens.insert("cached".to_string(), cached);
                tokens.insert("reasoning".to_string(), reasoning);
                tokens.insert("total".to_string(), total);
                if let Some(object) = row.as_object_mut() {
                    object.insert("native_tokens".to_string(), Value::Object(tokens));
                }
            }
        } else if let Some(old_row) = old {
            if let Some(tokens) = old_row.get("native_tokens") {
                if let Some(object) = row.as_object_mut() {
                    object.insert("native_tokens".to_string(), tokens.clone());
                }
            }
        }
        updated.insert(id, row.clone());
    }
    let changed_set: HashSet<String> = changed_ids.iter().cloned().collect();
    let mut new_rows = Vec::with_capacity(summaries.len());
    for summary in &summaries {
        let Some(id) = summary.get("id").and_then(Value::as_str) else {
            continue;
        };
        let mut base = if changed_set.contains(id) {
            match updated.remove(id) {
                Some(Value::Object(map)) => map,
                _ => continue,
            }
        } else {
            let Some(index) = previous_index.get(id).copied() else {
                continue;
            };
            let Some(Value::Object(map)) = state.rows.get(index) else {
                continue;
            };
            map.clone()
        };
        if let Some(summary_object) = summary.as_object() {
            for (key, value) in summary_object {
                if key.starts_with("goal_") {
                    base.insert(key.clone(), value.clone());
                }
            }
        }
        new_rows.push(Value::Object(base));
    }
    new_rows.sort_by(compare_rows_desc);
    let new_ids: HashSet<String> = new_rows
        .iter()
        .filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut seen_removed = HashSet::new();
    let removed_ids: Vec<String> = state
        .rows
        .iter()
        .filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string))
        .filter(|id| !new_ids.contains(id) && seen_removed.insert(id.clone()))
        .collect();
    let had_changed_ids = !changed_ids.is_empty();
    let session_changed_ids: Vec<String> = changed_ids
        .into_iter()
        .filter(|id| new_ids.contains(id))
        .collect();
    let should_write_cache = had_changed_ids || previous_index.len() != new_rows.len();
    state.rows = new_rows;
    state.stamp = Some(stamp);
    if should_write_cache {
        write_cache(state)?;
    }
    Ok(IndexUpdate {
        changed: true,
        changed_ids: session_changed_ids,
        removed_ids,
    })
}
