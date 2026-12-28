//! Single-snapshot read projection for AgentBus (`huddle_roles`, `huddle_me`,
//! `huddle_groups`, `huddle_meta`, `huddle_events`, `huddle_memberships` and
//! eligible `peer_messages`). Read-only, never mutates or creates tables.

use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension,
};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::time::Duration;

#[path = "huddle_hive_read.rs"]
mod huddle_hive_read;

fn table_exists(db: &Connection, name: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get::<_, bool>(0),
    )
    .map_err(|_| "schema check failed".into())
}

fn parse_json_array(raw: Option<String>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_array)
        .unwrap_or_else(|| Value::Array(Vec::new()))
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

fn read_revision(db: &Connection) -> Result<u64, String> {
    if !table_exists(db, "huddle_meta")? {
        return Ok(0);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM huddle_meta WHERE key='revision'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "revision query failed")?;
    Ok(raw
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n as u64)
        .unwrap_or(0))
}

fn read_roles(db: &Connection) -> Result<Value, String> {
    if !table_exists(db, "huddle_roles")? {
        return Ok(Value::Object(Map::new()));
    }
    let mut stmt = db
        .prepare("SELECT agentId, role FROM huddle_roles")
        .map_err(|_| "roles query failed")?;
    let mut map = Map::new();
    let mut cursor = stmt.query([]).map_err(|_| "roles query failed")?;
    while let Some(row) = cursor.next().map_err(|_| "roles read failed")? {
        let id: String = row.get(0).map_err(|_| "roles bad column")?;
        let role: Option<String> = row.get(1).map_err(|_| "roles bad column")?;
        map.insert(id, role.map_or(Value::Null, Value::String));
    }
    Ok(Value::Object(map))
}

fn read_me(db: &Connection) -> Result<Value, String> {
    if !table_exists(db, "huddle_me")? {
        return Ok(Value::Array(Vec::new()));
    }
    let mut stmt = db
        .prepare("SELECT agentId,sessionId,participantId,name,charter FROM huddle_me")
        .map_err(|_| "me query failed")?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "agentId": r.get::<_, String>(0)?,
                "sessionId": r.get::<_, Option<String>>(1)?,
                "participantId": r.get::<_, Option<String>>(2)?,
                "name": r.get::<_, Option<String>>(3)?,
                "charter": r.get::<_, Option<String>>(4)?,
            }))
        })
        .map_err(|_| "me query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "me read failed")?;
    Ok(Value::Array(rows))
}

fn map_group_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let members = parse_json_array(r.get::<_, Option<String>>(3)?);
    let links = parse_json_array(r.get::<_, Option<String>>(4)?);
    Ok(json!({
        "groupId": r.get::<_, String>(0)?,
        "title": r.get::<_, String>(1)?,
        "status": r.get::<_, String>(2)?,
        "memberAgentIds": members,
        "grantLinks": links,
        "requestId": r.get::<_, Option<String>>(5)?,
        "createdAt": r.get::<_, String>(6)?,
        "updatedAt": r.get::<_, String>(7)?,
    }))
}

fn read_groups(db: &Connection, active_only: bool) -> Result<Value, String> {
    if !table_exists(db, "huddle_groups")? {
        return Ok(Value::Array(Vec::new()));
    }
    let sql = if active_only {
        "SELECT groupId,title,status,memberAgentIds,grantLinks,requestId,createdAt,updatedAt
         FROM huddle_groups WHERE status='active' ORDER BY createdAt, groupId"
    } else {
        "SELECT groupId,title,status,memberAgentIds,grantLinks,requestId,createdAt,updatedAt
         FROM huddle_groups ORDER BY createdAt, groupId"
    };
    let mut stmt = db.prepare(sql).map_err(|_| "groups query failed")?;
    let rows = stmt
        .query_map([], map_group_row)
        .map_err(|_| "groups query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "groups read failed")?;
    Ok(Value::Array(rows))
}

fn read_group_row(db: &Connection, group_id: &str) -> Result<Option<Value>, String> {
    if !table_exists(db, "huddle_groups")? {
        return Ok(None);
    }
    db.query_row(
        "SELECT groupId,title,status,memberAgentIds,grantLinks,requestId,createdAt,updatedAt
         FROM huddle_groups WHERE groupId=?1",
        [group_id],
        map_group_row,
    )
    .optional()
    .map_err(|_| "group lookup failed".into())
}

/// Single `huddle_me` row matching any identity key (agentId, sessionId or
/// participantId), first row in storage order — the row-retrieval semantics
/// of scanning the whole table in the host, without transferring every row.
fn read_me_row(db: &Connection, keys: &[String]) -> Result<Value, String> {
    if keys.is_empty() || !table_exists(db, "huddle_me")? {
        return Ok(json!({ "row": null }));
    }
    let marks = vec!["?"; keys.len()].join(",");
    let sql = format!(
        "SELECT agentId,sessionId,participantId,name,charter FROM huddle_me
         WHERE agentId IN ({0}) OR sessionId IN ({0}) OR participantId IN ({0})
         ORDER BY rowid LIMIT 1",
        marks
    );
    let values: Vec<SqlValue> = keys
        .iter()
        .chain(keys.iter())
        .chain(keys.iter())
        .map(|k| SqlValue::Text(k.clone()))
        .collect();
    let row = db
        .query_row(&sql, params_from_iter(values.iter()), |r| {
            Ok(json!({
                "agentId": r.get::<_, String>(0)?,
                "sessionId": r.get::<_, Option<String>>(1)?,
                "participantId": r.get::<_, Option<String>>(2)?,
                "name": r.get::<_, Option<String>>(3)?,
                "charter": r.get::<_, Option<String>>(4)?,
            }))
        })
        .optional()
        .map_err(|_| "me lookup failed")?;
    Ok(json!({ "row": row }))
}

/// Idempotency replay lookup: the stored event for one client request
/// inside one group, or null. Source/target/body verification stays with
/// the caller, which owns the expected payload for each message kind.
fn read_event_by_request(
    db: &Connection,
    group_id: &str,
    client_request_id: &str,
) -> Result<Value, String> {
    if !table_exists(db, "huddle_events")? {
        return Ok(json!({ "event": null }));
    }
    let row = db
        .query_row(
            "SELECT id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt
             FROM huddle_events WHERE groupId=?1 AND clientRequestId=?2",
            params![group_id, client_request_id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "groupId": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "fromAgentId": r.get::<_, Option<String>>(3)?,
                    "toAgentId": r.get::<_, Option<String>>(4)?,
                    "text": r.get::<_, String>(5)?,
                    "generation": r.get::<_, i64>(6)?,
                    "clientRequestId": r.get::<_, Option<String>>(7)?,
                    "peerMessageId": r.get::<_, Option<String>>(8)?,
                    "createdAt": r.get::<_, String>(9)?,
                }))
            },
        )
        .optional()
        .map_err(|_| "event lookup failed")?;
    Ok(json!({ "event": row }))
}

fn run_snapshot(db: &Connection) -> Result<Value, String> {
    Ok(json!({
        "revision": read_revision(db)?,
        "roles": read_roles(db)?,
        "me": read_me(db)?,
        "groups": read_groups(db, true)?,
    }))
}

fn run_groups(db: &Connection, input: &Value) -> Result<Value, String> {
    if let Some(caller_arr) = input.get("callerIds").and_then(Value::as_array) {
        if !table_exists(db, "huddle_groups")? {
            return Ok(json!({ "grantPartnerIds": [] }));
        }
        let caller_ids: HashSet<&str> = caller_arr.iter().filter_map(Value::as_str).collect();
        let mut partners: HashSet<String> = HashSet::new();
        if !caller_ids.is_empty() {
            let mut stmt = db
                .prepare("SELECT grantLinks FROM huddle_groups")
                .map_err(|_| "groups query failed")?;
            let mut cursor = stmt.query([]).map_err(|_| "groups query failed")?;
            while let Some(row) = cursor.next().map_err(|_| "groups read failed")? {
                let raw: Option<String> = row.get(0).map_err(|_| "groups bad column")?;
                let links = parse_json_array(raw);
                if let Some(arr) = links.as_array() {
                    for link in arr {
                        if link.get("active") == Some(&Value::Bool(false)) {
                            continue;
                        }
                        let left = link.get("leftAgentId").and_then(Value::as_str);
                        let right = link.get("rightAgentId").and_then(Value::as_str);
                        if let (Some(l), Some(r)) = (left, right) {
                            if caller_ids.contains(l) {
                                partners.insert(r.to_owned());
                            }
                            if caller_ids.contains(r) {
                                partners.insert(l.to_owned());
                            }
                        }
                    }
                }
            }
        }
        let list: Vec<Value> = partners.into_iter().map(Value::String).collect();
        return Ok(json!({ "grantPartnerIds": list }));
    }
    let active_only = input["activeOnly"] == true;
    Ok(json!({ "groups": read_groups(db, active_only)? }))
}

fn resolve_boundary(
    db: &Connection,
    group_id: &str,
    cursor_id: &str,
) -> Result<Option<(String, String)>, String> {
    if table_exists(db, "huddle_events")? {
        let hit: Option<(String, String)> = db
            .query_row(
                "SELECT createdAt,id FROM huddle_events WHERE id=?1 AND groupId=?2",
                params![cursor_id, group_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "cursor lookup failed")?;
        if hit.is_some() {
            return Ok(hit);
        }
    }
    if table_exists(db, "peer_messages")? {
        let hit: Option<(String, String)> = db
            .query_row(
                "SELECT createdAt,id FROM peer_messages WHERE id=?1",
                [cursor_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "cursor lookup failed")?;
        return Ok(hit);
    }
    Ok(None)
}

fn map_event_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "groupId": r.get::<_, String>(1)?,
        "kind": r.get::<_, String>(2)?,
        "fromAgentId": r.get::<_, Option<String>>(3)?,
        "toAgentId": r.get::<_, Option<String>>(4)?,
        "text": r.get::<_, String>(5)?,
        "generation": r.get::<_, i64>(6)?,
        "createdAt": r.get::<_, String>(7)?,
    }))
}

// Address a handoff without walking the bounded recent-traffic pages.
// Blind-round answers remain hidden from other agents until revealed unless the
// caller is the trusted admin view (`includeUnrevealed: true`).
fn read_handoff(db: &Connection, input: &Value) -> Result<Value, String> {
    let id = input["id"].as_str().ok_or("missing handoff id")?;
    let include_unrevealed = input["includeUnrevealed"] == true;
    let caller_agent_id = input["callerAgentId"].as_str().filter(|s| !s.is_empty());
    let has_blind = has_event_column(db, "blindRoundId")?;
    let has_blind_table = has_blind && table_exists(db, "huddle_blind_rounds")?;
    let blind_select = if has_blind { ", blindRoundId" } else { ", NULL" };
    let sql = format!(
        "SELECT id,groupId,kind,fromAgentId,toAgentId,text,generation,createdAt{blind_select}
         FROM huddle_events WHERE id=?1"
    );
    let stored = db
        .query_row(&sql, [id], |r| {
            Ok((
                map_event_row(r)?,
                r.get::<_, Option<String>>(8)?,
            ))
        })
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((mut row, blind_round_id)) = stored {
        if let Some(round_id) = blind_round_id.as_deref().filter(|s| !s.is_empty()) {
            let is_revealed = if has_blind_table {
                db.query_row(
                    "SELECT status FROM huddle_blind_rounds WHERE roundId=?1",
                    [round_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(|_| "blind round lookup failed".to_string())?
                .is_some_and(|st| st == "revealed")
            } else {
                false
            };
            let author = row["fromAgentId"].as_str().filter(|s| !s.is_empty());
            let is_author = caller_agent_id.is_some() && caller_agent_id == author;
            if !is_revealed && !include_unrevealed && !is_author {
                return Ok(json!({ "stored": Value::Null, "hidden": true }));
            }
            if let Some(map) = row.as_object_mut() {
                map.insert("blindRoundId".into(), Value::String(round_id.to_owned()));
            }
        }
        return Ok(json!({ "stored": row }));
    }
    let Some(run) = input["runId"].as_str() else {
        return Ok(json!({"stored":null}));
    };
    if !table_exists(db, "peer_messages")? || !table_exists(db, "tasks")? {
        return Ok(json!({"stored":null,"external":true}));
    }
    // Match the production workflow timeline's delivery and mirror filters.
    let message = db.query_row(
        "SELECT m.id,s.workflowNodeId,t.workflowNodeId,m.text,m.createdAt
         FROM peer_messages m JOIN tasks s ON s.id=m.senderTaskId JOIN tasks t ON t.id=m.targetTaskId
         WHERE m.id=?1 AND m.parentId='workflow-run:'||?2 AND s.workflowRunId=?2 AND t.workflowRunId=?2
           AND s.workflowNodeId IS NOT NULL AND t.workflowNodeId IS NOT NULL
           AND m.deliveredAt IS NOT NULL AND m.state!='failed'
           AND NOT EXISTS(SELECT 1 FROM huddle_events WHERE groupId='workflow:'||?2 AND peerMessageId=m.id)",
        params![id,run],
        |row| Ok(json!({
            "id":row.get::<_,String>(0)?, "from":row.get::<_,String>(1)?,
            "to":row.get::<_,String>(2)?, "text":row.get::<_,String>(3)?,
            "createdAt":row.get::<_,String>(4)?,
        })),
    ).optional().map_err(|e| e.to_string())?;
    Ok(json!({"stored":null,"message":message}))
}

fn has_event_column(db: &Connection, col: &str) -> Result<bool, String> {
    let mut stmt = db
        .prepare("PRAGMA table_info(huddle_events)")
        .map_err(|_| "events pragma failed")?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|_| "events pragma failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "events pragma read failed")?;
    Ok(cols.iter().any(|name| name == col))
}

fn read_stored_events(
    db: &Connection,
    group_id: &str,
    boundary: Option<&(String, String)>,
    fetch_limit: i64,
    caller_agent_id: Option<&str>,
    include_unrevealed: bool,
) -> Result<Vec<Value>, String> {
    if !table_exists(db, "huddle_events")? {
        return Ok(Vec::new());
    }
    let has_mentions = has_event_column(db, "mentionsJson")?;
    let has_blind = has_event_column(db, "blindRoundId")?;
    let has_blind_table = has_blind && table_exists(db, "huddle_blind_rounds")?;
    let extra_select = format!(
        "{},{}",
        if has_mentions { "e.mentionsJson" } else { "NULL" },
        if has_blind { "e.blindRoundId" } else { "NULL" }
    );
    // Blind-round isolation (fail-closed): only an explicit admin view
    // (`include_unrevealed == true`) sees open blind-round answers from other
    // authors. Missing `caller_agent_id` never falls open.
    let blind_filter = if has_blind_table && !include_unrevealed {
        if caller_agent_id.is_some() {
            " AND (e.blindRoundId IS NULL OR e.fromAgentId=?caller OR EXISTS(SELECT 1 FROM huddle_blind_rounds r WHERE r.roundId=e.blindRoundId AND r.status='revealed'))"
        } else {
            " AND (e.blindRoundId IS NULL OR EXISTS(SELECT 1 FROM huddle_blind_rounds r WHERE r.roundId=e.blindRoundId AND r.status='revealed'))"
        }
    } else if has_blind && !include_unrevealed {
        " AND e.blindRoundId IS NULL"
    } else {
        ""
    };
    let uses_caller_param = blind_filter.contains("?caller");
    let mapper = |r: &rusqlite::Row<'_>| {
        let mut obj = json!({
            "id": r.get::<_, String>(0)?,
            "groupId": r.get::<_, String>(1)?,
            "kind": r.get::<_, String>(2)?,
            "fromAgentId": r.get::<_, Option<String>>(3)?,
            "toAgentId": r.get::<_, Option<String>>(4)?,
            "text": r.get::<_, String>(5)?,
            "generation": r.get::<_, i64>(6)?,
            "createdAt": r.get::<_, String>(7)?,
        });
        if let Some(raw) = r.get::<_, Option<String>>(8)? {
            let parsed = parse_json_array(Some(raw));
            if let Some(map) = obj.as_object_mut() {
                map.insert("mentions".into(), parsed);
            }
        }
        if let Some(round_id) = r.get::<_, Option<String>>(9)? {
            if let Some(map) = obj.as_object_mut() {
                map.insert("blindRoundId".into(), Value::String(round_id));
            }
        }
        Ok(obj)
    };
    if let Some((created_at, id)) = boundary {
        let (sql, args): (String, Vec<SqlValue>) = if uses_caller_param {
            (
                format!(
                    "SELECT e.id,e.groupId,e.kind,e.fromAgentId,e.toAgentId,e.text,e.generation,e.createdAt,{extra_select}
                     FROM huddle_events e
                     WHERE e.groupId=?1 AND (e.createdAt<?2 OR (e.createdAt=?2 AND e.id<?3)){}
                     ORDER BY e.createdAt DESC, e.id DESC LIMIT ?4",
                    blind_filter.replace("?caller", "?5")
                ),
                vec![
                    SqlValue::Text(group_id.into()),
                    SqlValue::Text(created_at.into()),
                    SqlValue::Text(id.into()),
                    SqlValue::Integer(fetch_limit),
                    SqlValue::Text(caller_agent_id.unwrap_or_default().into()),
                ],
            )
        } else {
            (
                format!(
                    "SELECT e.id,e.groupId,e.kind,e.fromAgentId,e.toAgentId,e.text,e.generation,e.createdAt,{extra_select}
                     FROM huddle_events e
                     WHERE e.groupId=?1 AND (e.createdAt<?2 OR (e.createdAt=?2 AND e.id<?3)){blind_filter}
                     ORDER BY e.createdAt DESC, e.id DESC LIMIT ?4"
                ),
                vec![
                    SqlValue::Text(group_id.into()),
                    SqlValue::Text(created_at.into()),
                    SqlValue::Text(id.into()),
                    SqlValue::Integer(fetch_limit),
                ],
            )
        };
        let mut stmt = db.prepare(&sql).map_err(|_| "events query failed")?;
        let rows = stmt
            .query_map(params_from_iter(args.iter()), mapper)
            .map_err(|_| "events query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "events read failed")?;
        Ok(rows)
    } else {
        let (sql, args): (String, Vec<SqlValue>) = if uses_caller_param {
            (
                format!(
                    "SELECT e.id,e.groupId,e.kind,e.fromAgentId,e.toAgentId,e.text,e.generation,e.createdAt,{extra_select}
                     FROM huddle_events e WHERE e.groupId=?1{}
                     ORDER BY e.createdAt DESC, e.id DESC LIMIT ?2",
                    blind_filter.replace("?caller", "?3")
                ),
                vec![
                    SqlValue::Text(group_id.into()),
                    SqlValue::Integer(fetch_limit),
                    SqlValue::Text(caller_agent_id.unwrap_or_default().into()),
                ],
            )
        } else {
            (
                format!(
                    "SELECT e.id,e.groupId,e.kind,e.fromAgentId,e.toAgentId,e.text,e.generation,e.createdAt,{extra_select}
                     FROM huddle_events e WHERE e.groupId=?1{blind_filter}
                     ORDER BY e.createdAt DESC, e.id DESC LIMIT ?2"
                ),
                vec![
                    SqlValue::Text(group_id.into()),
                    SqlValue::Integer(fetch_limit),
                ],
            )
        };
        let mut stmt = db.prepare(&sql).map_err(|_| "events query failed")?;
        let rows = stmt
            .query_map(params_from_iter(args.iter()), mapper)
            .map_err(|_| "events query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "events read failed")?;
        Ok(rows)
    }
}

fn read_mirrored_peer_ids(db: &Connection, group_id: &str) -> Result<Vec<String>, String> {
    if !table_exists(db, "huddle_events")? {
        return Ok(Vec::new());
    }
    let mut stmt = db
        .prepare("SELECT peerMessageId FROM huddle_events WHERE groupId=?1 AND peerMessageId IS NOT NULL")
        .map_err(|_| "mirrored query failed")?;
    let rows = stmt
        .query_map([group_id], |r| r.get::<_, String>(0))
        .map_err(|_| "mirrored query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "mirrored read failed")?;
    Ok(rows)
}

fn read_memberships(db: &Connection, group_id: &str) -> Result<Vec<Value>, String> {
    if !table_exists(db, "huddle_memberships")? {
        return Ok(Vec::new());
    }
    let mut stmt = db
        .prepare(
            "SELECT agentId,participantId,kind,parentId,projectPath,joinedAt,leftAt
             FROM huddle_memberships WHERE groupId=?1 ORDER BY joinedAt, agentId",
        )
        .map_err(|_| "memberships query failed")?;
    let rows = stmt
        .query_map([group_id], |r| {
            Ok(json!({
                "agentId": r.get::<_, String>(0)?,
                "participantId": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "parentId": r.get::<_, String>(3)?,
                "projectPath": r.get::<_, String>(4)?,
                "joinedAt": r.get::<_, String>(5)?,
                "leftAt": r.get::<_, Option<String>>(6)?,
            }))
        })
        .map_err(|_| "memberships query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "memberships read failed")?;
    Ok(rows)
}

fn project_key(path: &str) -> String {
    let normalized = path.trim().replace('\\', "/");
    let key = normalized.trim_end_matches('/');
    if cfg!(windows) { key.to_lowercase() } else { key.to_owned() }
}

fn membership_at<'a>(members: &'a [Value], participant: &str, at: &str) -> Option<&'a Value> {
    members.iter().find(|m| {
        m["participantId"] == participant
            && m["joinedAt"].as_str().is_some_and(|joined| joined <= at)
            && (m["leftAt"].is_null() || m["leftAt"].as_str().is_some_and(|left| at <= left))
    })
}

fn visible_pair(sender: &Value, target: &Value, grant: Option<&str>, grants: &[String]) -> bool {
    if let Some(id) = grant.filter(|s| !s.is_empty()) {
        return grants.iter().any(|known| known == id);
    }
    let a = sender["projectPath"].as_str().unwrap_or_default();
    let b = target["projectPath"].as_str().unwrap_or_default();
    if a.is_empty() || b.is_empty() || project_key(a) != project_key(b) {
        return false;
    }
    sender["kind"] == "live" || target["kind"] == "live"
        || (sender["kind"] == "task" && target["kind"] == "task"
            && sender["parentId"].as_str().is_some_and(|p| !p.is_empty())
            && sender["parentId"] == target["parentId"])
}

fn read_peer_group_rows(
    db: &Connection,
    group_id: &str,
    memberships: &[Value],
    participant_ids: &[String],
    grant_ids: &[String],
    boundary: Option<&(String, String)>,
    fetch_limit: i64,
) -> Result<Vec<Value>, String> {
    if (participant_ids.is_empty() && grant_ids.is_empty()) || !table_exists(db, "peer_messages")? {
        return Ok(Vec::new());
    }
    let mut scopes = Vec::new();
    let mut params: Vec<SqlValue> = Vec::new();
    if !participant_ids.is_empty() {
        let encoded = serde_json::to_string(participant_ids).map_err(|_| "encode failed")?;
        scopes.push(
            "(senderTaskId IN (SELECT value FROM json_each(?)) AND targetTaskId IN (SELECT value FROM json_each(?)))",
        );
        params.push(SqlValue::Text(encoded.clone()));
        params.push(SqlValue::Text(encoded));
    }
    if !grant_ids.is_empty() {
        let encoded = serde_json::to_string(grant_ids).map_err(|_| "encode failed")?;
        scopes.push("grantId IN (SELECT value FROM json_each(?))");
        params.push(SqlValue::Text(encoded));
    }
    let sql = format!(
        "SELECT id,senderTaskId,targetTaskId,text,createdAt,grantId FROM peer_messages
         WHERE ({}) AND state IN ('queued','sending','inboxed','read','delivered')
         AND NOT EXISTS (SELECT 1 FROM huddle_events e WHERE e.groupId=? AND e.peerMessageId=peer_messages.id)",
        scopes.join(" OR ")
    );
    params.push(SqlValue::Text(group_id.to_owned()));
    // A candidate page can consist entirely of messages outside this room.
    // Advance within the same read transaction until we have a visible lookahead.
    let chunk = fetch_limit.max(64);
    let mut cursor = boundary.cloned();
    let mut events = Vec::new();
    loop {
        let mut query = sql.clone();
        let mut args = params.clone();
        if let Some((created_at, id)) = cursor.as_ref() {
            query.push_str(" AND (createdAt<? OR (createdAt=? AND id<?))");
            args.push(SqlValue::Text(created_at.clone()));
            args.push(SqlValue::Text(created_at.clone()));
            args.push(SqlValue::Text(id.clone()));
        }
        query.push_str(" ORDER BY createdAt DESC, id DESC LIMIT ?");
        args.push(SqlValue::Integer(chunk));
        let mut stmt = db.prepare(&query).map_err(|_| "peer events query failed")?;
        let mut rows = stmt.query(params_from_iter(args.iter())).map_err(|_| "peer events query failed")?;
        let mut scanned = 0;
        let invalid = "peer events read failed";
        while let Some(r) = rows.next().map_err(|_| invalid)? {
            scanned += 1;
            let id: String = r.get(0).map_err(|_| invalid)?;
            let at: String = r.get(4).map_err(|_| invalid)?;
            let from: String = r.get(1).map_err(|_| invalid)?;
            let to: String = r.get(2).map_err(|_| invalid)?;
            let grant: Option<String> = r.get(5).map_err(|_| invalid)?;
            if let (Some(sender), Some(target)) = (
                membership_at(memberships, &from, &at),
                membership_at(memberships, &to, &at),
            ) {
                if visible_pair(sender, target, grant.as_deref(), grant_ids) {
                    let text: String = r.get(3).map_err(|_| invalid)?;
                    events.push(json!({
                        "id": id, "groupId": group_id, "kind": "peer_message",
                        "fromAgentId": sender["agentId"], "toAgentId": target["agentId"],
                        "text": slice_utf16(&text, 8000), "generation": 1, "createdAt": at,
                    }));
                    if events.len() == fetch_limit as usize {
                        return Ok(events);
                    }
                }
            }
            cursor = Some((at, id));
        }
        if scanned < chunk {
            return Ok(events);
        }
    }
}

/// Forward incremental cursor query for Phase 4 cross-host federation.
/// Orders strictly by `(createdAt ASC, id ASC)` so disconnected hosts never
/// miss events beyond a single recent page. Never exposes unrevealed blind answers.
fn read_federation_events(db: &Connection, input: &Value) -> Result<Value, String> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing groupId")?;
    let limit = input["limit"].as_i64().unwrap_or(100).clamp(1, 200);
    let fetch_limit = limit + 1;
    let after_id = input["afterEventId"].as_str().filter(|s| !s.is_empty());
    if !table_exists(db, "huddle_events")? {
        return Ok(json!({ "events": [], "lastEventId": after_id, "hasMore": false }));
    }
    let has_mentions = has_event_column(db, "mentionsJson")?;
    let has_blind = has_event_column(db, "blindRoundId")?;
    let has_blind_table = has_blind && table_exists(db, "huddle_blind_rounds")?;
    let extra_select = format!(
        "{},{}",
        if has_mentions { "e.mentionsJson" } else { "NULL" },
        if has_blind { "e.blindRoundId" } else { "NULL" }
    );
    let blind_filter = if has_blind_table {
        " AND (e.blindRoundId IS NULL OR EXISTS(SELECT 1 FROM huddle_blind_rounds r WHERE r.roundId=e.blindRoundId AND r.status='revealed'))"
    } else if has_blind {
        " AND e.blindRoundId IS NULL"
    } else {
        ""
    };
    let boundary = if let Some(cid) = after_id {
        let hit: Option<(String, String)> = db
            .query_row(
                "SELECT createdAt, id FROM huddle_events WHERE groupId=?1 AND id=?2",
                params![group_id, cid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "cursor lookup failed")?;
        if hit.is_none() {
            return Ok(json!({ "events": [], "lastEventId": cid, "cursorMissing": true, "hasMore": false }));
        }
        hit
    } else {
        None
    };
    let (sql, args): (String, Vec<SqlValue>) = if let Some((created_at, cid)) = boundary {
        (
            format!(
                "SELECT e.id,e.groupId,e.kind,e.fromAgentId,e.toAgentId,e.text,e.generation,e.createdAt,{extra_select}
                 FROM huddle_events e
                 WHERE e.groupId=?1 AND (e.createdAt>?2 OR (e.createdAt=?2 AND e.id>?3)){blind_filter}
                 ORDER BY e.createdAt ASC, e.id ASC LIMIT ?4"
            ),
            vec![
                SqlValue::Text(group_id.into()),
                SqlValue::Text(created_at),
                SqlValue::Text(cid),
                SqlValue::Integer(fetch_limit),
            ],
        )
    } else {
        (
            format!(
                "SELECT e.id,e.groupId,e.kind,e.fromAgentId,e.toAgentId,e.text,e.generation,e.createdAt,{extra_select}
                 FROM huddle_events e
                 WHERE e.groupId=?1{blind_filter}
                 ORDER BY e.createdAt ASC, e.id ASC LIMIT ?2"
            ),
            vec![
                SqlValue::Text(group_id.into()),
                SqlValue::Integer(fetch_limit),
            ],
        )
    };
    let mut stmt = db.prepare(&sql).map_err(|_| "federation events query failed")?;
    let mut rows = stmt
        .query_map(params_from_iter(args.iter()), |r| {
            let mut obj = json!({
                "id": r.get::<_, String>(0)?,
                "groupId": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "fromAgentId": r.get::<_, Option<String>>(3)?,
                "toAgentId": r.get::<_, Option<String>>(4)?,
                "text": r.get::<_, String>(5)?,
                "generation": r.get::<_, i64>(6)?,
                "createdAt": r.get::<_, String>(7)?,
            });
            if let Some(raw) = r.get::<_, Option<String>>(8)? {
                if let Some(map) = obj.as_object_mut() {
                    map.insert("mentions".into(), parse_json_array(Some(raw)));
                }
            }
            if let Some(round_id) = r.get::<_, Option<String>>(9)? {
                if let Some(map) = obj.as_object_mut() {
                    map.insert("blindRoundId".into(), Value::String(round_id));
                }
            }
            Ok(obj)
        })
        .map_err(|_| "federation events query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "federation events read failed")?;
    let has_more = rows.len() > limit as usize;
    if has_more {
        rows.truncate(limit as usize);
    }
    let last_event_id = rows
        .last()
        .and_then(|row| row["id"].as_str())
        .or(after_id);
    Ok(json!({
        "events": rows,
        "lastEventId": last_event_id,
        "hasMore": has_more,
    }))
}

fn run_group_events(db: &Connection, input: &Value) -> Result<Value, String> {
    let group_id = input["groupId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing groupId")?;
    let limit = input["limit"].as_i64().unwrap_or(50).clamp(1, 100);
    let fetch_limit = limit + 1;
    let cursor_id = input["cursor"].as_str().filter(|s| !s.is_empty());
    let boundary = match cursor_id {
        Some(id) => resolve_boundary(db, group_id, id)?,
        None => None,
    };
    let cursor_missing = cursor_id.is_some() && boundary.is_none();
    let boundary_json = boundary
        .as_ref()
        .map(|(c, i)| json!({ "createdAt": c, "id": i }))
        .unwrap_or(Value::Null);
    if cursor_missing && !group_id.starts_with("workflow:") {
        return Ok(json!({
            "cursorMissing": true,
            "boundary": Value::Null,
            "stored": [],
        }));
    }
    let caller_agent_id = input["callerAgentId"].as_str().filter(|s| !s.is_empty());
    let include_unrevealed = input["includeUnrevealed"] == true;
    let stored = read_stored_events(
        db,
        group_id,
        boundary.as_ref(),
        fetch_limit,
        caller_agent_id,
        include_unrevealed,
    )?;
    if group_id.starts_with("workflow:") {
        let mirrored = read_mirrored_peer_ids(db, group_id)?;
        return Ok(json!({
            "cursorMissing": cursor_missing,
            "boundary": boundary_json,
            "stored": stored,
            "mirroredPeerIds": mirrored,
        }));
    }
    if group_id.starts_with("batch:") {
        return Ok(json!({
            "cursorMissing": false,
            "boundary": boundary_json,
            "stored": stored,
        }));
    }
    let Some(group) = read_group_row(db, group_id)? else {
        return Ok(json!({
            "cursorMissing": false,
            "boundary": boundary_json,
            "missing": true,
            "stored": stored,
        }));
    };
    let mut memberships = read_memberships(db, group_id)?;
    // Pre-membership rooms need the host's live agent -> participant mapping.
    // Use only currently listed members with no durable membership interval.
    if let Some(legacy) = input["legacyMembers"].as_array() {
        if let Some(members) = group["memberAgentIds"].as_array() {
            for m in legacy {
                if members.contains(&m["agentId"])
                    && !memberships.iter().any(|old| old["agentId"] == m["agentId"])
                {
                    let mut interval = m.clone();
                    interval["joinedAt"] = group["createdAt"].clone();
                    interval["leftAt"] = Value::Null;
                    memberships.push(interval);
                }
            }
        }
    }
    let covered: HashSet<&str> = memberships
        .iter()
        .filter_map(|m| m.get("agentId").and_then(Value::as_str))
        .collect();
    let uncovered = group
        .get("memberAgentIds")
        .and_then(Value::as_array)
        .is_some_and(|members| {
            members
                .iter()
                .filter_map(Value::as_str)
                .any(|id| !covered.contains(id))
        });
    let peer_rows = if uncovered {
        Value::Null
    } else {
        let mut p_seen = HashSet::new();
        let mut participant_ids = Vec::new();
        for m in &memberships {
            if let Some(pid) = m
                .get("participantId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                if p_seen.insert(pid.to_owned()) {
                    participant_ids.push(pid.to_owned());
                }
            }
        }
        let mut g_seen = HashSet::new();
        let mut grant_ids = Vec::new();
        if let Some(links) = group.get("grantLinks").and_then(Value::as_array) {
            for link in links {
                if let Some(gid) = link
                    .get("grantId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    if g_seen.insert(gid.to_owned()) {
                        grant_ids.push(gid.to_owned());
                    }
                }
            }
        }
        Value::Array(read_peer_group_rows(
            db,
            group_id,
            &memberships,
            &participant_ids,
            &grant_ids,
            boundary.as_ref(),
            fetch_limit,
        )?)
    };
    Ok(json!({
        "cursorMissing": false,
        "boundary": boundary_json,
        "group": group,
        "stored": stored,
        "memberships": memberships,
        "uncoveredMembers": uncovered,
        "peerEvents": peer_rows,
    }))
}

#[path = "policy/peers.rs"]
mod discovery_policy;

fn discover_normalized(value: &str) -> String {
    let normalized = value.replace('\\', "/");
    normalized
        .strip_prefix("./")
        .map(str::to_owned)
        .unwrap_or(normalized)
}

fn discover_module(normalized: &str) -> Option<String> {
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() > 1 {
        Some(format!("{}/{}", parts[0], parts[1]))
    } else {
        None
    }
}

// Mirrors AgentBus.discoveryFileOverlap: exact hits score 10 per left-side
// occurrence, shared two-segment modules score 2 per distinct right module.
fn discover_overlap(mine_files: &[String], right_files: &[String]) -> i64 {
    let right_set: HashSet<String> = right_files
        .iter()
        .map(|file| discover_normalized(file))
        .collect();
    let mut score: i64 = 0;
    for file in mine_files {
        if right_set.contains(&discover_normalized(file)) {
            score += 10;
        }
    }
    let left_modules: HashSet<String> = mine_files
        .iter()
        .filter_map(|file| discover_module(&discover_normalized(file)))
        .collect();
    let right_modules: HashSet<String> = right_files
        .iter()
        .filter_map(|file| discover_module(&discover_normalized(file)))
        .collect();
    for module in &right_modules {
        if left_modules.contains(module) {
            score += 2;
        }
    }
    score
}

fn discover_string_list(value: Option<&Value>) -> Result<Vec<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| "bad file list".to_string()),
        Some(_) => Err("bad file list".into()),
    }
}

fn discover_flag(candidate: &Value, key: &str) -> i32 {
    match candidate.get(key) {
        Some(Value::Bool(value)) => i32::from(*value),
        Some(value) => i32::from(value.as_i64().unwrap_or(0) != 0),
        None => 0,
    }
}

// Pure batch ranking for discoverAgents / discoverAgentsWide. The host has
// already resolved caller identity, peer authorization, path keys and every
// initiator/parent association into scalar flags; candidates carry only the
// ids needed to dedup and tie-break, updatedAt, flags and (group mode) the
// already project-relative file lists. Returns candidate indexes in final
// discovery order (group mode dedups by agentId, first passing wins).
fn run_discover_rank(input: &Value) -> Result<Value, String> {
    let wide = input["wide"] == true;
    let candidates = input["candidates"].as_array().ok_or("bad candidates")?;
    let mine_files = discover_string_list(input.get("mineFiles"))?;
    let mut selected_ids: HashSet<String> = HashSet::new();
    let mut rows: Vec<(usize, String, String, i32, i64)> = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if discover_flag(candidate, "skip") != 0 {
            continue;
        }
        let agent_id = candidate["id"]
            .as_str()
            .ok_or("bad candidate id")?
            .to_owned();
        if !wide && selected_ids.contains(&agent_id) {
            continue;
        }
        let address = candidate["address"].as_i64().ok_or("bad candidate address")? as i32;
        let rank = discovery_policy::peer_rank(
            i32::from(wide),
            address,
            discover_flag(candidate, "member"),
            discover_flag(candidate, "equalGroup"),
            discover_flag(candidate, "preferred"),
            discover_flag(candidate, "workflow"),
            discover_flag(candidate, "child"),
            discover_flag(candidate, "related"),
            discover_flag(candidate, "local"),
            discover_flag(candidate, "active"),
        );
        if rank < 0 {
            continue;
        }
        let overlap = if wide {
            0
        } else {
            discover_overlap(&mine_files, &discover_string_list(candidate.get("files"))?)
        };
        if !wide {
            selected_ids.insert(agent_id.clone());
        }
        let updated_at = candidate["updatedAt"].as_str().unwrap_or("").to_owned();
        rows.push((index, agent_id, updated_at, rank, overlap));
    }
    rows.sort_by(|left, right| {
        let ord = if wide {
            left.3.cmp(&right.3)
        } else {
            (left.3 >> 2)
                .cmp(&(right.3 >> 2))
                .then_with(|| right.4.cmp(&left.4))
                .then_with(|| left.3.cmp(&right.3))
        };
        ord.then_with(|| right.2.cmp(&left.2))
    });
    // The caller owns localeCompare. Include the entire tie at the cutoff.
    let limit = input.get("limit").and_then(Value::as_u64).unwrap_or(u64::MAX) as usize;
    let mut sorted = Vec::new();
    for group in rows.chunk_by(|a, b| a.2 == b.2 && a.3 == b.3 && a.4 == b.4) {
        if sorted.len() >= limit { break; }
        let first = sorted.len();
        for row in group {
            sorted.push(json!({"index":row.0, "agentId":row.1, "tie":first}));
        }
    }
    Ok(json!({"rows":sorted}))
}

#[path = "huddle_projection.rs"]
mod projection;

// A send needs one pair, not every grant held by the sender. Keep the
// last contact even when revoked and preserve createdAt order for bounded grants.
// The writer rechecks the selected identity, quota and reply in its transaction.
fn send_scope(db: &Connection, input: &Value) -> Result<Value, String> {
    let sender = input["sender"].as_str().ok_or("missing sender")?;
    let target = input["target"].as_str().ok_or("missing target")?;
    let mut contact = Value::Null;
    let mut grants = Vec::new();
    if input["crossProject"] == true {
        // Endpoint order is chosen by the host (JavaScript UTF-16 ordering).
        let pair = if input["senderFirst"] == true { [sender, target] } else { [target, sender] };
        let latest: Option<i64> = db.query_row(
            "SELECT MAX(rowid) FROM peer_grants WHERE leftId=?1 AND rightId=?2",
            pair, |r| r.get(0),
        ).map_err(|e| e.to_string())?;
        let mut stmt = db.prepare(
            "SELECT id,leftId,leftChild,leftProject,rightId,rightChild,rightProject,
                    maxMessages,createdAt,revokedAt,directUntil,rowid
             FROM peer_grants
             WHERE (leftId=?1 AND rightId=?2 AND (revokedAt IS NULL OR rowid=?3))
                OR (leftId=?2 AND rightId=?1 AND revokedAt IS NULL)
             ORDER BY createdAt DESC, rowid"
        ).map_err(|e| e.to_string())?;
        let mut names = stmt.column_names().into_iter().map(str::to_owned).collect::<Vec<_>>();
        names.pop();
        let mut rows = stmt.query(params![pair[0], pair[1], latest]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let grant = task_row(row, &names)?;
            if row.get::<_, Option<i64>>(names.len()).map_err(|e| e.to_string())? == latest {
                contact = grant.clone();
            }
            if grant["revokedAt"].is_null() {
                grants.push(grant);
            }
        }
    }
    let quote: Option<String> = match input["replyTo"].as_str() {
        Some(id) => db.query_row(
            "SELECT projectPath FROM peer_messages
             WHERE id=?1 AND senderTaskId=?2 AND targetTaskId=?3 AND targetChildId=?4",
            params![id, target, sender, input["childId"].as_str()], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?,
        None => None,
    };
    // Cold start: only the addressed, recent correspondent is eligible.
    // Use the sender/time index; no history is loaded into the gateway.
    let recent_project: Option<String> = match input["recentSince"].as_str() {
        Some(since) => db.query_row(
            "SELECT projectPath FROM peer_messages
             WHERE senderTaskId=?1 AND senderChildId=?1 AND targetTaskId=?2 AND targetChildId=?2
               AND createdAt>=?3 AND deliveryMode='mailbox' AND grantId IS NULL AND state IN ('inboxed','read')
             ORDER BY createdAt DESC LIMIT 1",
            params![target, sender, since], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?,
        None => None,
    };
    Ok(json!({"contact":contact,"grants":grants,"quoteProject":quote,"recentProject":recent_project}))
}

// Resolve only the requested endpoint pairs. Legacy contacts can store the
// reverse order. The host still checks canonical project aliases and current
// bindings, and the writer checks the selected id again before committing.
fn grant_pairs(db: &Connection, input: &Value) -> Result<Value, String> {
    let pairs = input["pairs"].as_array().ok_or("missing pairs")?;
    let mut stmt = db.prepare(
        "WITH wanted(l,r) AS (
            SELECT value->>0, value->>1 FROM json_each(?1)
            UNION SELECT value->>1, value->>0 FROM json_each(?1)
         )
         SELECT g.id,g.leftId,g.leftChild,g.leftProject,g.rightId,g.rightChild,g.rightProject,
                g.maxMessages,g.createdAt,g.revokedAt,g.directUntil
         FROM wanted w CROSS JOIN peer_grants g
         WHERE g.leftId=w.l AND g.rightId=w.r AND g.revokedAt IS NULL
         ORDER BY g.createdAt DESC,g.rowid"
    ).map_err(|e| e.to_string())?;
    let names = stmt.column_names().into_iter().map(str::to_owned).collect::<Vec<_>>();
    let encoded = serde_json::to_string(pairs).map_err(|e| e.to_string())?;
    let mut rows = stmt.query([encoded]).map_err(|e| e.to_string())?;
    let mut grants = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        grants.push(task_row(row, &names)?);
    }
    Ok(Value::Array(grants))
}

// Local copy of task_listing::task_row so this module also compiles
// inside the cmc-write crate, which has no task_listing module.
fn task_row(row: &rusqlite::Row<'_>, columns: &[String]) -> Result<Value, String> {
    let mut record = Map::new();
    for (index, key) in columns.iter().enumerate() {
        let value = match row.get_ref(index).map_err(|e| e.to_string())? {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(n) => Value::from(n),
            rusqlite::types::ValueRef::Real(f) => serde_json::Number::from_f64(f)
                .map(Value::Number)
                .ok_or_else(|| "unsupported task number".to_string())?,
            rusqlite::types::ValueRef::Text(bytes) => Value::String(
                std::str::from_utf8(bytes)
                    .map_err(|e| e.to_string())?
                    .to_owned(),
            ),
            rusqlite::types::ValueRef::Blob(_) => return Err("unsupported task column".into()),
        };
        record.insert(key.clone(), value);
    }
    Ok(Value::Object(record))
}

pub fn run(input: &Value) -> Result<Value, String> {
    if input["mode"].as_str() == Some("collaboration_projection") {
        return projection::project(input);
    }
    if input["mode"].as_str() == Some("discover_rank") {
        return run_discover_rank(input);
    }
    let file = input["file"].as_str().ok_or("missing database")?;
    let mode = input["mode"].as_str().ok_or("missing mode")?;
    let mut conn = match Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(err) if std::path::Path::new(file).exists() => return Err(format!("open failed: {err}")),
        Err(_) => {
            return Ok(match mode {
                "snapshot" => json!({ "revision": 0, "roles": {}, "me": [], "groups": [] }),
                "groups" if input.get("callerIds").is_some() => json!({ "grantPartnerIds": [] }),
                "groups" => json!({ "groups": [] }),
                _ => return Err("open failed".into()),
            });
        }
    };
    conn.busy_timeout(Duration::from_millis(100))
        .map_err(|_| "busy")?;
    let db = conn.transaction().map_err(|_| "snapshot failed")?;
    run_with_conn(&db, input)
}

/// Read-mode dispatch on an already-open connection or transaction. The
/// Bus write pipe reuses snapshot/group_events through this entry; it
/// never opens its own connection, so a failed open/read there stays an
/// error instead of masquerading as an empty (but successful) snapshot.
pub fn run_with_conn(db: &Connection, input: &Value) -> Result<Value, String> {
    let mode = input["mode"].as_str().ok_or("missing mode")?;
    match mode {
        "send_scope" => send_scope(db, input),
        "grant_pairs" => grant_pairs(db, input),
        "snapshot" => run_snapshot(db),
        "groups" => run_groups(db, input),
        "group_events" => run_group_events(db, input),
        "federation_events" => read_federation_events(db, input),
        "read_handoff" => read_handoff(db, input),
        "room_tasks" => {
            let group_id = input["groupId"].as_str().ok_or("missing groupId")?;
            huddle_hive_read::read_room_tasks(db, group_id)
        }
        "blind_rounds" => {
            let group_id = input["groupId"].as_str().ok_or("missing groupId")?;
            huddle_hive_read::read_blind_rounds(db, group_id, input["includeUnrevealed"] == true)
        }
        "seat_policies" => huddle_hive_read::read_seat_policies(db, input["groupId"].as_str()),
        "room_proposals" => huddle_hive_read::read_room_proposals(db, input["status"].as_str()),
        "approval_rules" => huddle_hive_read::read_approval_rules(db, input["groupId"].as_str()),
        "match_approval_rule" => huddle_hive_read::match_approval_rule(db, input),
        "me" => {
            let keys: Vec<String> = input["keys"]
                .as_array()
                .ok_or("missing keys")?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            read_me_row(db, &keys)
        }
        "event_by_request" => {
            let group_id = input["groupId"].as_str().ok_or("missing groupId")?;
            let request_id = input["clientRequestId"]
                .as_str()
                .ok_or("missing clientRequestId")?;
            read_event_by_request(db, group_id, request_id)
        }
        _ => Err("unknown mode".into()),
    }
}
