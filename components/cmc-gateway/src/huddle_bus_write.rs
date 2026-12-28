//! Atomic write transactions for `AgentBus` executed on `cmc-write --huddle`.
//! Every mutation runs inside a single `BEGIN IMMEDIATE` SQLite transaction
//! and bumps `huddle_meta.revision` atomically with its state and event rows.
//! Business rejections return `{"error": ..., "statusCode": ...}` after rollback.

#[path = "huddle_bus.rs"]
mod huddle_bus_read;
#[path = "huddle_hive_write.rs"]
mod huddle_hive_write;

use super::peer_dispatch::peer_lifecycle;
use rusqlite::{
    params, Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior,
};
use serde_json::{json, Value};

const TEXT_LIMIT: usize = 8000;

/// Mirror of `bound(value, limit)` (strip NUL, trim, cap by UTF-16 code units).
fn bound(value: &str, limit: usize) -> String {
    let cleaned: String = value.chars().filter(|c| *c != '\0').collect();
    let mut units = 0usize;
    let mut out = String::new();
    for ch in cleaned.trim().chars() {
        let width = ch.len_utf16();
        if units + width > limit {
            break;
        }
        units += width;
        out.push(ch);
    }
    out
}

fn reject(status_code: u16, message: &str) -> Value {
    json!({ "error": message, "statusCode": status_code })
}

fn parse_string_array(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn parse_json_array(raw: &str) -> Vec<Value> {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

fn bump_revision(tx: &Transaction<'_>) -> rusqlite::Result<u64> {
    let current: Option<String> = tx
        .query_row(
            "SELECT value FROM huddle_meta WHERE key='revision'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let base = current
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n as u64)
        .unwrap_or(0);
    let next = base + 1;
    tx.execute(
        "INSERT INTO huddle_meta(key,value) VALUES('revision',?1)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [next.to_string()],
    )?;
    Ok(next)
}

fn insert_event(tx: &Transaction<'_>, event: &Value) -> rusqlite::Result<()> {
    let id = event["id"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
    let group_id = event["groupId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let kind = event["kind"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let from_agent_id = event["fromAgentId"].as_str();
    let to_agent_id = event["toAgentId"].as_str();
    let text = bound(event["text"].as_str().unwrap_or_default(), TEXT_LIMIT);
    let generation = event["generation"].as_i64().unwrap_or(1);
    let client_request_id = event["clientRequestId"].as_str();
    let peer_message_id = event["peerMessageId"].as_str();
    let created_at = event["createdAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    tx.execute(
        "INSERT INTO huddle_events(id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            id,
            group_id,
            kind,
            from_agent_id,
            to_agent_id,
            text,
            generation,
            client_request_id,
            peer_message_id,
            created_at,
        ],
    )?;
    Ok(())
}

fn add_membership(
    tx: &Transaction<'_>,
    group_id: &str,
    member: &Value,
    stamp: &str,
) -> rusqlite::Result<()> {
    let agent_id = member["agentId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let participant_id = member["participantId"].as_str().unwrap_or("");
    let kind = member["kind"].as_str().unwrap_or("");
    let parent_id = member["parentId"].as_str().unwrap_or("");
    let project_path = member["projectPath"].as_str().unwrap_or("");
    tx.execute(
        "INSERT INTO huddle_memberships(groupId,agentId,participantId,kind,parentId,projectPath,joinedAt,leftAt)
         VALUES(?1,?2,?3,?4,?5,?6,?7,NULL)",
        params![
            group_id,
            agent_id,
            participant_id,
            kind,
            parent_id,
            project_path,
            stamp,
        ],
    )?;
    Ok(())
}

fn close_memberships(
    tx: &Transaction<'_>,
    group_id: &str,
    agent_ids: &[String],
    stamp: &str,
) -> rusqlite::Result<()> {
    for agent_id in agent_ids {
        tx.execute(
            "UPDATE huddle_memberships SET leftAt=?1 WHERE groupId=?2 AND agentId=?3 AND leftAt IS NULL",
            params![stamp, group_id, agent_id],
        )?;
    }
    Ok(())
}

fn merge_field(current: Option<&str>, patch: &Value, field: &str, limit: usize) -> Option<String> {
    let explicit = patch
        .as_object()
        .is_some_and(|object| object.contains_key(field));
    if explicit {
        let normalized = bound(patch[field].as_str().unwrap_or_default(), limit);
        (!normalized.is_empty()).then_some(normalized)
    } else {
        current.map(str::to_owned)
    }
}

fn set_me(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let caller_agent_id = input["agentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let session_id = input["sessionId"].as_str().unwrap_or(caller_agent_id);
    let child_id = input["childId"].as_str().filter(|s| !s.is_empty());
    let participant_id = input["participantId"].as_str().filter(|s| !s.is_empty());
    let stamp = input["updatedAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    // Match `AgentBus.meFor` order: scan `huddle_me` inside the write
    // transaction so concurrent patches never merge against a stale row.
    let mut wanted: Vec<&str> = vec![caller_agent_id];
    if !session_id.is_empty() {
        wanted.push(session_id);
    }
    if let Some(c) = child_id {
        wanted.push(c);
    }
    if let Some(p) = participant_id {
        wanted.push(p);
    }
    let existing = {
        let mut stmt =
            tx.prepare("SELECT agentId,sessionId,participantId,name,charter FROM huddle_me")?;
        let mut cursor = stmt.query([])?;
        let mut found: Option<(String, Option<String>, Option<String>)> = None;
        while let Some(r) = cursor.next()? {
            let aid: String = r.get(0)?;
            let sid: Option<String> = r.get(1)?;
            let pid: Option<String> = r.get(2)?;
            let matched = wanted.contains(&aid.as_str())
                || sid.as_deref().is_some_and(|s| wanted.contains(&s))
                || pid.as_deref().is_some_and(|p| wanted.contains(&p));
            if matched {
                found = Some((aid, r.get(3)?, r.get(4)?));
                break;
            }
        }
        found
    };
    let (target_agent_id, cur_name, cur_charter) = match existing {
        Some((aid, name, charter)) => (aid, name, charter),
        None => (caller_agent_id.to_owned(), None, None),
    };
    let (name, charter) = if let Some(merged) = input.get("merged").and_then(Value::as_object) {
        (
            merged
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_owned),
            merged
                .get("charter")
                .and_then(Value::as_str)
                .map(str::to_owned),
        )
    } else {
        let patch = &input["patch"];
        let name_limit = input["nameLimit"].as_u64().unwrap_or(240) as usize;
        let charter_limit = input["charterLimit"].as_u64().unwrap_or(2000) as usize;
        (
            merge_field(cur_name.as_deref(), patch, "name", name_limit),
            merge_field(cur_charter.as_deref(), patch, "charter", charter_limit),
        )
    };
    tx.execute(
        "INSERT INTO huddle_me(agentId,sessionId,participantId,name,charter,updatedAt)
         VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(agentId) DO UPDATE SET
           sessionId=excluded.sessionId,
           participantId=excluded.participantId,
           name=excluded.name,
           charter=excluded.charter,
           updatedAt=excluded.updatedAt",
        params![
            target_agent_id,
            session_id,
            participant_id,
            name,
            charter,
            stamp,
        ],
    )?;
    tx.commit()?;
    Ok(json!({
        "agentId": target_agent_id,
        "name": name,
        "charter": charter,
    }))
}

fn set_role(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let agent_id = input["agentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let role = input["role"].as_str();
    let stamp = input["updatedAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO huddle_roles(agentId,role,updatedAt) VALUES(?1,?2,?3)
         ON CONFLICT(agentId) DO UPDATE SET role=excluded.role,updatedAt=excluded.updatedAt",
        params![agent_id, role, stamp],
    )?;
    if let Some(event) = input.get("event").filter(|v| v.is_object()) {
        insert_event(&tx, event)?;
    }
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({ "revision": revision }))
}

// Both the preflight snapshot and the participant lookup can race another
// group. Check ownership under the same lock that inserts the memberships.
fn conflicting_member(tx: &Transaction<'_>, members: &Value) -> rusqlite::Result<Option<Value>> {
    let owner=tx.query_row("SELECT m.value,g.groupId FROM huddle_groups g,json_each(g.memberAgentIds) m
        WHERE g.status='active' AND m.value IN (SELECT json_extract(value,'$.agentId') FROM json_each(?1)) LIMIT 1",
        [members.to_string()], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).optional()?;
    Ok(owner.map(|(agent, group)| reject(400, &format!("Agent {agent} 已属于协作组 {group}"))))
}

// The gateway and its peer mailbox share this database. Only the host can
// resolve live sessions and their canonical paths. Creation, ownership and
// revocation of the resulting grants belong to this transaction.
fn apply_grants(
    tx: &Transaction<'_>,
    input: &Value,
    links: &mut Vec<Value>,
    removed: &[String],
    stamp: &str,
) -> rusqlite::Result<Option<Value>> {
    let Some(plans) = input["grantPlans"].as_array() else {
        return Ok(None);
    };
    for link in links.iter_mut() {
        if link["active"] == false {
            continue;
        }
        if !removed
            .iter()
            .any(|id| link["leftAgentId"] == *id || link["rightAgentId"] == *id)
        {
            continue;
        }
        if link["owned"] == true {
            let grant = link["grantId"]
                .as_str()
                .ok_or(rusqlite::Error::InvalidQuery)?;
            peer_lifecycle::revoke(tx, grant, stamp)?;
        }
        link["active"] = json!(false);
    }
    for plan in plans {
        let result = peer_lifecycle::create_grant(tx, plan, stamp)?;
        if let Some(reason) = result["error"].as_str() {
            return Ok(Some(reject(409, reason)));
        }
        let id = result["grant"]["id"]
            .as_str()
            .ok_or(rusqlite::Error::InvalidQuery)?;
        let record = json!({"grantId":id,"leftAgentId":plan["leftAgentId"],"rightAgentId":plan["rightAgentId"],"owned":result["created"],"active":true});
        if let Some(old) = links.iter_mut().find(|link| link["grantId"] == id) {
            *old = record;
        } else {
            links.push(record);
        }
    }
    Ok(None)
}

fn create_group(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group = &input["group"];
    let group_id = group["groupId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let title = group["title"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let status = group["status"].as_str().unwrap_or("active");
    let request_id = group["requestId"].as_str().filter(|s| !s.is_empty());
    let created_at = group["createdAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let updated_at = group["updatedAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let members: Vec<String> = group["memberAgentIds"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let mut grant_links = group
        .get("grantLinks")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let memberships = input["memberships"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let event = &input["event"];

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if let Some(req_id) = request_id {
        let replay: Option<(String, String, String, String)> = tx
            .query_row(
                "SELECT groupId,title,status,memberAgentIds FROM huddle_groups WHERE requestId=?1",
                [req_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        if let Some((old_id, old_title, old_status, old_members_raw)) = replay {
            let mut old_members = parse_string_array(&old_members_raw);
            old_members.sort();
            let mut wanted = members.clone();
            wanted.sort();
            if old_title != title || old_members != wanted {
                return Ok(reject(400, "请求编号已用于其他协作组创建"));
            }
            if old_status == "active" {
                return Ok(json!({ "duplicate": true, "groupId": old_id }));
            }
            return Ok(reject(400, "该协作组已解散，不能用相同请求编号重建"));
        }
    }
    if let Some(error) = conflicting_member(&tx, &input["memberships"])? {
        return Ok(error);
    }
    if let Some(error) = apply_grants(
        &tx,
        input,
        grant_links
            .as_array_mut()
            .ok_or(rusqlite::Error::InvalidQuery)?,
        &[],
        created_at,
    )? {
        return Ok(error);
    }
    let members_json =
        serde_json::to_string(&members).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let links_json =
        serde_json::to_string(&grant_links).map_err(|_| rusqlite::Error::InvalidQuery)?;
    tx.execute(
        "INSERT INTO huddle_groups(groupId,title,status,memberAgentIds,grantLinks,requestId,createdAt,updatedAt)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            group_id,
            title,
            status,
            members_json,
            links_json,
            request_id,
            created_at,
            updated_at,
        ],
    )?;
    for member in memberships {
        add_membership(&tx, group_id, member, created_at)?;
    }
    insert_event(&tx, event)?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "duplicate": false,
        "groupId": group_id,
        "revision": revision,
    }))
}

fn patch_members(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let expected_updated_at = input["expectedUpdatedAt"].as_str();
    let stamp = input["updatedAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let members_json = serde_json::to_string(&input["memberAgentIds"])
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let added = input["added"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let removed: Vec<String> = input["removed"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let event = &input["event"];

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let current: Option<(String, String, String, String)> = tx
        .query_row(
            "SELECT status,updatedAt,memberAgentIds,grantLinks FROM huddle_groups WHERE groupId=?1",
            [group_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((status, current_updated_at, old_members, old_links)) = current else {
        return Ok(reject(404, "协作组不存在"));
    };
    if status != "active" {
        return Ok(reject(400, "协作组已解散"));
    }
    if expected_updated_at.is_some_and(|expected| expected != current_updated_at) {
        return Ok(reject(409, "协作组成员已变化，请重试"));
    }
    if let Some(expected) = input["expectedMembers"].as_array() {
        if serde_json::from_str::<Vec<Value>>(&old_members)
            .ok()
            .as_ref()
            != Some(expected)
        {
            return Ok(reject(409, "协作组成员已变化，请重试"));
        }
    }
    if let Some(error) = conflicting_member(&tx, &input["added"])? {
        return Ok(error);
    }
    let links_json = if input["grantPlans"].is_array() {
        let mut links = serde_json::from_str::<Vec<Value>>(&old_links)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        if let Some(error) = apply_grants(&tx, input, &mut links, &removed, stamp)? {
            return Ok(error);
        }
        serde_json::to_string(&links).map_err(|_| rusqlite::Error::InvalidQuery)?
    } else {
        input["grantLinks"].to_string()
    };
    tx.execute(
        "UPDATE huddle_groups SET memberAgentIds=?1,grantLinks=?2,updatedAt=?3 WHERE groupId=?4",
        params![members_json, links_json, stamp, group_id],
    )?;
    for member in added {
        add_membership(&tx, group_id, member, stamp)?;
    }
    close_memberships(&tx, group_id, &removed, stamp)?;
    insert_event(&tx, event)?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({ "revision": revision }))
}

fn dissolve_group(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let group_id = input["groupId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let stamp = input["updatedAt"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let event = &input["event"];

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let current: Option<(String, String, String)> = tx
        .query_row(
            "SELECT status,memberAgentIds,grantLinks FROM huddle_groups WHERE groupId=?1",
            [group_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((status, members_raw, links_raw)) = current else {
        return Ok(reject(404, "协作组不存在"));
    };
    if status == "dissolved" {
        return Ok(json!({ "alreadyDissolved": true, "grantLinks": [] }));
    }
    let members = parse_string_array(&members_raw);
    let mut active_links: Vec<Value> = parse_json_array(&links_raw)
        .into_iter()
        .filter(|link| link.get("active") != Some(&Value::Bool(false)))
        .collect();
    tx.execute(
        "UPDATE huddle_groups SET status='dissolved',updatedAt=?1 WHERE groupId=?2",
        params![stamp, group_id],
    )?;
    if input["grantPlans"].is_array() {
        if let Some(error) = apply_grants(&tx, input, &mut active_links, &members, stamp)? {
            return Ok(error);
        }
        active_links.clear();
    }
    close_memberships(&tx, group_id, &members, stamp)?;
    insert_event(&tx, event)?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({
        "alreadyDissolved": false,
        "grantLinks": active_links,
        "revision": revision,
    }))
}

fn insert_group_event(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let event = &input["event"];
    let group_id = event["groupId"]
        .as_str()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let client_request_id = event["clientRequestId"].as_str();
    let from_agent_id = event["fromAgentId"].as_str();
    let to_agent_id = event["toAgentId"].as_str();
    let conflict_message = input["conflictMessage"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("请求编号已用于其他群聊消息");
    let bounded_text = bound(event["text"].as_str().unwrap_or_default(), TEXT_LIMIT);

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    match insert_event(&tx, event) {
        Ok(()) => {
            let revision = bump_revision(&tx)?;
            tx.commit()?;
            Ok(json!({ "duplicate": false, "revision": revision }))
        }
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == ErrorCode::ConstraintViolation && client_request_id.is_some() =>
        {
            let req_id = client_request_id.unwrap();
            let raced: Option<(String, String, String, Option<String>, Option<String>, String, i64, Option<String>, String)> = tx
                .query_row(
                    "SELECT id,groupId,kind,fromAgentId,toAgentId,text,generation,peerMessageId,createdAt
                     FROM huddle_events WHERE groupId=?1 AND clientRequestId=?2",
                    params![group_id, req_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                            r.get(8)?,
                        ))
                    },
                )
                .optional()?;
            if let Some((id, gid, kind, from_id, to_id, text, generation, peer_id, created_at)) =
                raced
            {
                if event["kind"].as_str() == Some(kind.as_str())
                    && from_id.as_deref() == from_agent_id
                    && to_id.as_deref() == to_agent_id
                    && text == bounded_text
                {
                    return Ok(json!({
                        "duplicate": true,
                        "event": {
                            "id": id,
                            "groupId": gid,
                            "kind": kind,
                            "fromAgentId": from_id,
                            "toAgentId": to_id,
                            "text": text,
                            "generation": generation,
                            "peerMessageId": peer_id,
                            "createdAt": created_at,
                        },
                    }));
                }
            }
            Ok(reject(400, conflict_message))
        }
        Err(err) => Err(err),
    }
}

fn bump_revision_action(db: &Connection) -> rusqlite::Result<Value> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let revision = bump_revision(&tx)?;
    tx.commit()?;
    Ok(json!({ "revision": revision }))
}

pub fn run(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    match input["action"].as_str() {
        Some("ensure") => {
            db.execute_batch("PRAGMA journal_mode=WAL")?;
            let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
            tx.execute_batch("
  CREATE TABLE IF NOT EXISTS huddle_groups(
    groupId TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
    memberAgentIds TEXT NOT NULL, grantLinks TEXT NOT NULL DEFAULT '[]',
    requestId TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS huddle_groups_request ON huddle_groups(requestId) WHERE requestId IS NOT NULL;
  CREATE TABLE IF NOT EXISTS huddle_roles(
    agentId TEXT PRIMARY KEY, role TEXT, updatedAt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS huddle_me(
    agentId TEXT PRIMARY KEY, sessionId TEXT, participantId TEXT, name TEXT, charter TEXT, updatedAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS huddle_me_session ON huddle_me(sessionId);
  CREATE INDEX IF NOT EXISTS huddle_me_participant ON huddle_me(participantId);
  CREATE TABLE IF NOT EXISTS huddle_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    groupId TEXT NOT NULL, kind TEXT NOT NULL, fromAgentId TEXT, toAgentId TEXT,
    text TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
    clientRequestId TEXT, peerMessageId TEXT, createdAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS huddle_events_group ON huddle_events(groupId, seq);
  CREATE INDEX IF NOT EXISTS huddle_events_group_time ON huddle_events(groupId, createdAt, id);
  CREATE TABLE IF NOT EXISTS huddle_memberships(
    groupId TEXT NOT NULL, agentId TEXT NOT NULL, participantId TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT '', parentId TEXT NOT NULL DEFAULT '', projectPath TEXT NOT NULL DEFAULT '',
    joinedAt TEXT NOT NULL, leftAt TEXT);
  CREATE INDEX IF NOT EXISTS huddle_memberships_group ON huddle_memberships(groupId, agentId, joinedAt);
  CREATE UNIQUE INDEX IF NOT EXISTS huddle_events_client ON huddle_events(groupId, clientRequestId)
    WHERE clientRequestId IS NOT NULL;
  CREATE TABLE IF NOT EXISTS huddle_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
            huddle_hive_write::ensure_schema(&tx)?;
            tx.commit()?;
            Ok(json!({"ready":true}))
        }
        Some("setMe") => set_me(db, input),
        Some("setRole") => set_role(db, input),
        Some("createGroup") => create_group(db, input),
        Some("patchMembers") => patch_members(db, input),
        Some("dissolveGroup") => dissolve_group(db, input),
        Some("insertEvent") => insert_group_event(db, input),
        Some("bumpRevision") => bump_revision_action(db),
        Some("postGroupBroadcast") => huddle_hive_write::post_group_broadcast(db, input),
        Some("createRoomTasks") => huddle_hive_write::create_room_tasks(db, input),
        Some("claimRoomTask") => huddle_hive_write::claim_room_task(db, input),
        Some("completeRoomTask") => huddle_hive_write::complete_room_task(db, input),
        Some("startBlindRound") => huddle_hive_write::start_blind_round(db, input),
        Some("submitBlindAnswer") => huddle_hive_write::submit_blind_answer(db, input),
        Some("setSeatPolicy") => huddle_hive_write::set_seat_policy(db, input),
        Some("proposeRoom") => huddle_hive_write::propose_room(db, input),
        Some("decideRoomProposal") => huddle_hive_write::decide_room_proposal(db, input),
        Some("upsertApprovalRule") => huddle_hive_write::upsert_approval_rule(db, input),
        Some("deleteApprovalRule") => huddle_hive_write::delete_approval_rule(db, input),
        // Read-only fallback for the host: when the dedicated reader pipe
        // fails, the same queries run here on the writer connection instead
        // of the host scanning tables synchronously. No writes, no replay.
        Some(action @ ("snapshot" | "groupEvents" | "roomTasks" | "blindRounds" | "seatPolicies" | "roomProposals" | "approvalRules" | "matchApprovalRule")) => {
            let tx = db.unchecked_transaction()?;
            let mode = match action {
                "snapshot" => "snapshot",
                "groupEvents" => "group_events",
                "roomTasks" => "room_tasks",
                "blindRounds" => "blind_rounds",
                "seatPolicies" => "seat_policies",
                "roomProposals" => "room_proposals",
                "approvalRules" => "approval_rules",
                "matchApprovalRule" => "match_approval_rule",
                _ => unreachable!(),
            };
            let mut query = input.clone();
            query["mode"] = json!(mode);
            huddle_bus_read::run_with_conn(&tx, &query)
                .map_err(|_| rusqlite::Error::InvalidQuery)
        }
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
