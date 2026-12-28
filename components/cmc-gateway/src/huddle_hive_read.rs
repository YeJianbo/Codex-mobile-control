//! Read-only projections for Agent Hive tables stored in `cross-harness.sqlite`.
//! Runs on both `cmc-read --mux` and the `cmc-write --huddle` fallback path.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

fn table_exists(db: &Connection, name: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get::<_, bool>(0),
    )
    .map_err(|_| "schema check failed".into())
}

fn parse_string_array(raw: Option<String>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

pub fn read_room_tasks(db: &Connection, group_id: &str) -> Result<Value, String> {
    if !table_exists(db, "huddle_room_tasks")? {
        return Ok(json!({ "tasks": [] }));
    }
    let mut stmt = db
        .prepare(
            "SELECT taskId,groupId,title,status,assigneeAgentId,filesJson,revision,reviewRound,createdAt,updatedAt
             FROM huddle_room_tasks WHERE groupId=?1 ORDER BY createdAt, taskId",
        )
        .map_err(|_| "room tasks query failed")?;
    let rows = stmt
        .query_map([group_id], |r| {
            Ok(json!({
                "taskId": r.get::<_, String>(0)?,
                "groupId": r.get::<_, String>(1)?,
                "title": r.get::<_, String>(2)?,
                "status": r.get::<_, String>(3)?,
                "assigneeAgentId": r.get::<_, Option<String>>(4)?,
                "files": parse_string_array(r.get::<_, Option<String>>(5)?),
                "revision": r.get::<_, i64>(6)?,
                "reviewRound": r.get::<_, i64>(7)?,
                "createdAt": r.get::<_, String>(8)?,
                "updatedAt": r.get::<_, String>(9)?,
            }))
        })
        .map_err(|_| "room tasks query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "room tasks read failed")?;
    Ok(json!({ "tasks": rows }))
}

pub fn read_blind_rounds(db: &Connection, group_id: &str, include_unrevealed: bool) -> Result<Value, String> {
    if !table_exists(db, "huddle_blind_rounds")? {
        return Ok(json!({ "rounds": [] }));
    }
    let mut stmt = db
        .prepare(
            "SELECT roundId,groupId,promptEventId,participantIdsJson,status,createdAt,revealedAt
             FROM huddle_blind_rounds WHERE groupId=?1 ORDER BY createdAt DESC, roundId DESC",
        )
        .map_err(|_| "blind rounds query failed")?;
    let raw_rows = stmt
        .query_map([group_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                parse_string_array(r.get::<_, Option<String>>(3)?),
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|_| "blind rounds query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "blind rounds read failed")?;

    let has_blind_col = table_exists(db, "huddle_events")?
        && db
            .prepare("PRAGMA table_info(huddle_events)")
            .map_err(|_| "pragma failed")?
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|_| "pragma failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "pragma failed")?
            .iter()
            .any(|name| name == "blindRoundId");

    let mut rounds = Vec::with_capacity(raw_rows.len());
    for (round_id, gid, prompt_id, participants, status, created_at, revealed_at) in raw_rows {
        let mut submitted = Vec::new();
        let mut answers = Vec::new();
        let expose_answers = status == "revealed" || include_unrevealed;
        if has_blind_col {
            let mut s = db
                .prepare(
                    "SELECT id, fromAgentId, text, createdAt FROM huddle_events
                     WHERE groupId=?1 AND blindRoundId=?2 ORDER BY createdAt ASC, id ASC",
                )
                .map_err(|_| "blind answers query failed")?;
            let list = s
                .query_map(params![gid, round_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|_| "blind answers query failed")?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| "blind answers read failed")?;
            for (eid, from_id, text, stamp) in list {
                if let Some(ref fid) = from_id {
                    if !submitted.contains(fid) {
                        submitted.push(fid.clone());
                    }
                }
                if expose_answers {
                    answers.push(json!({
                        "id": eid,
                        "fromAgentId": from_id,
                        "text": text,
                        "createdAt": stamp,
                    }));
                }
            }
        }
        rounds.push(json!({
            "roundId": round_id,
            "groupId": gid,
            "promptEventId": prompt_id,
            "participantIds": participants,
            "submittedIds": submitted,
            "answers": answers,
            "status": status,
            "createdAt": created_at,
            "revealedAt": revealed_at,
        }));
    }
    Ok(json!({ "rounds": rounds }))
}

pub fn read_seat_policies(db: &Connection, group_id: Option<&str>) -> Result<Value, String> {
    if !table_exists(db, "huddle_seat_policies")? {
        return Ok(json!({ "seatPolicies": [] }));
    }
    let rows = if let Some(gid) = group_id {
        let mut stmt = db
            .prepare(
                "SELECT groupId,agentId,tier,updatedAt FROM huddle_seat_policies
                 WHERE groupId=?1 ORDER BY agentId",
            )
            .map_err(|_| "seat policies query failed")?;
        let list = stmt
            .query_map([gid], |r| {
                Ok(json!({
                    "groupId": r.get::<_, String>(0)?,
                    "agentId": r.get::<_, String>(1)?,
                    "tier": r.get::<_, String>(2)?,
                    "updatedAt": r.get::<_, String>(3)?,
                }))
            })
            .map_err(|_| "seat policies query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "seat policies read failed")?;
        list
    } else {
        let mut stmt = db
            .prepare(
                "SELECT groupId,agentId,tier,updatedAt FROM huddle_seat_policies
                 ORDER BY groupId, agentId",
            )
            .map_err(|_| "seat policies query failed")?;
        let list = stmt
            .query_map([], |r| {
                Ok(json!({
                    "groupId": r.get::<_, String>(0)?,
                    "agentId": r.get::<_, String>(1)?,
                    "tier": r.get::<_, String>(2)?,
                    "updatedAt": r.get::<_, String>(3)?,
                }))
            })
            .map_err(|_| "seat policies query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "seat policies read failed")?;
        list
    };
    Ok(json!({ "seatPolicies": rows }))
}

pub fn read_room_proposals(db: &Connection, status: Option<&str>) -> Result<Value, String> {
    if !table_exists(db, "huddle_room_proposals")? {
        return Ok(json!({ "proposals": [] }));
    }
    let sql = if status.is_some() {
        "SELECT proposalId,callerAgentId,title,mode,memberAgentIdsJson,seatPoliciesJson,status,createdGroupId,createdAt,updatedAt
         FROM huddle_room_proposals WHERE status=?1 ORDER BY createdAt DESC LIMIT 100"
    } else {
        "SELECT proposalId,callerAgentId,title,mode,memberAgentIdsJson,seatPoliciesJson,status,createdGroupId,createdAt,updatedAt
         FROM huddle_room_proposals ORDER BY createdAt DESC LIMIT 100"
    };
    let mut stmt = db.prepare(sql).map_err(|_| "proposals query failed")?;
    let map_row = |r: &rusqlite::Row<'_>| {
        let policies_raw: Option<String> = r.get(5)?;
        Ok(json!({
            "proposalId": r.get::<_, String>(0)?,
            "callerAgentId": r.get::<_, String>(1)?,
            "title": r.get::<_, String>(2)?,
            "mode": r.get::<_, String>(3)?,
            "memberAgentIds": parse_string_array(r.get::<_, Option<String>>(4)?),
            "seatPolicies": policies_raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or_else(|| json!({})),
            "status": r.get::<_, String>(6)?,
            "createdGroupId": r.get::<_, Option<String>>(7)?,
            "createdAt": r.get::<_, String>(8)?,
            "updatedAt": r.get::<_, String>(9)?,
        }))
    };
    let rows = if let Some(st) = status {
        stmt.query_map([st], map_row)
            .map_err(|_| "proposals query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "proposals read failed")?
    } else {
        stmt.query_map([], map_row)
            .map_err(|_| "proposals query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "proposals read failed")?
    };
    Ok(json!({ "proposals": rows }))
}

pub fn read_approval_rules(db: &Connection, group_id: Option<&str>) -> Result<Value, String> {
    if !table_exists(db, "huddle_approval_rules")? {
        return Ok(json!({ "rules": [] }));
    }
    let rows = if let Some(gid) = group_id {
        let mut stmt = db
            .prepare(
                "SELECT id,scope,groupId,turnId,agentId,approvalType,pattern,decision,createdAt,expiresAt
                 FROM huddle_approval_rules WHERE groupId=?1 ORDER BY createdAt DESC LIMIT 200",
            )
            .map_err(|_| "approval rules query failed")?;
        let list = stmt
            .query_map([gid], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "scope": r.get::<_, String>(1)?,
                    "groupId": r.get::<_, Option<String>>(2)?,
                    "turnId": r.get::<_, Option<String>>(3)?,
                    "agentId": r.get::<_, Option<String>>(4)?,
                    "approvalType": r.get::<_, String>(5)?,
                    "pattern": r.get::<_, Option<String>>(6)?,
                    "decision": r.get::<_, String>(7)?,
                    "createdAt": r.get::<_, String>(8)?,
                    "expiresAt": r.get::<_, Option<String>>(9)?,
                }))
            })
            .map_err(|_| "approval rules query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "approval rules read failed")?;
        list
    } else {
        let mut stmt = db
            .prepare(
                "SELECT id,scope,groupId,turnId,agentId,approvalType,pattern,decision,createdAt,expiresAt
                 FROM huddle_approval_rules ORDER BY createdAt DESC LIMIT 200",
            )
            .map_err(|_| "approval rules query failed")?;
        let list = stmt
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "scope": r.get::<_, String>(1)?,
                    "groupId": r.get::<_, Option<String>>(2)?,
                    "turnId": r.get::<_, Option<String>>(3)?,
                    "agentId": r.get::<_, Option<String>>(4)?,
                    "approvalType": r.get::<_, String>(5)?,
                    "pattern": r.get::<_, Option<String>>(6)?,
                    "decision": r.get::<_, String>(7)?,
                    "createdAt": r.get::<_, String>(8)?,
                    "expiresAt": r.get::<_, Option<String>>(9)?,
                }))
            })
            .map_err(|_| "approval rules query failed")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "approval rules read failed")?;
        list
    };
    Ok(json!({ "rules": rows }))
}

fn has_shell_metacharacters(summary: &str) -> bool {
    summary.contains("&&")
        || summary.contains("||")
        || summary.contains('&')
        || summary.contains(';')
        || summary.contains('|')
        || summary.contains('`')
        || summary.contains("$(")
        || summary.contains("${")
        || summary.contains('>')
        || summary.contains('<')
        || summary.contains('\n')
        || summary.contains('\r')
}

fn is_dangerous_rm(lower: &str) -> bool {
    for (idx, _) in lower.match_indices("rm") {
        let before_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric() && lower.as_bytes()[idx - 1] != b'_';
        if !before_ok {
            continue;
        }
        let rest = &lower[idx + 2..];
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        let mut has_r = false;
        let mut has_f = false;
        for tok in rest.split_whitespace() {
            if !tok.starts_with('-') || tok == "--" {
                break;
            }
            if tok == "--recursive" {
                has_r = true;
            } else if tok == "--force" {
                has_f = true;
            } else if !tok.starts_with("--") {
                if tok[1..].contains('r') {
                    has_r = true;
                }
                if tok[1..].contains('f') {
                    has_f = true;
                }
            }
            if has_r && has_f {
                return true;
            }
        }
    }
    false
}

fn is_format_drive(lower: &str) -> bool {
    for (idx, _) in lower.match_indices("format") {
        let before_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric() && lower.as_bytes()[idx - 1] != b'_';
        let rest = &lower[idx + 6..];
        if !before_ok || !rest.starts_with(char::is_whitespace) {
            continue;
        }
        if let Some(tok) = rest.split_whitespace().next() {
            let b = tok.as_bytes();
            if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                return true;
            }
        }
    }
    false
}

fn is_dangerous_or_oob_summary(summary: &str) -> bool {
    let lower = summary.to_ascii_lowercase();
    if is_dangerous_rm(&lower) || is_format_drive(&lower) {
        return true;
    }
    let dangerous = [
        "del /s", "rmdir /s", "mkfs.",
        "dd if=", "git push --force", "git push -f", "git reset --hard",
        "git clean -f", "drop table", "truncate table", "chmod -r 777",
        "chown -r", "shutdown", "reboot", "reg delete",
    ];
    if dangerous.iter().any(|k| lower.contains(k)) {
        return true;
    }
    let oob = [
        "../", "..\\", "/etc/", "/usr/", "/bin/", "/sbin/", "/root/",
        "c:\\windows\\", "c:/windows/", "c:\\program files", "c:/program files",
        ".ssh/", ".ssh\\", ".gnupg/", ".gnupg\\", "id_rsa", "credentials.json", "credential.json",
    ];
    if oob.iter().any(|k| lower.contains(k)) {
        return true;
    }
    lower.contains(".env")
        && lower
            .match_indices(".env")
            .any(|(idx, _)| {
                let before_ok = idx == 0
                    || matches!(
                        lower.as_bytes()[idx - 1],
                        b' ' | b'\t' | b'"' | b'\'' | b'=' | b'/' | b'\\' | b'<' | b'>' | b';' | b'|' | b'(' | b':'
                    );
                let after = idx + 4;
                let after_ok = after == lower.len()
                    || !lower.as_bytes()[after].is_ascii_alphanumeric();
                before_ok && after_ok
            })
}

fn pattern_matches(pattern: Option<&str>, summary: &str) -> bool {
    let Some(pat) = pattern.filter(|s| !s.is_empty()) else {
        return false;
    };
    if summary == pat {
        return true;
    }
    if !summary.starts_with(pat) {
        return false;
    }
    if has_shell_metacharacters(summary) {
        return false;
    }
    let boundary_ok = pat.ends_with(char::is_whitespace)
        || pat.ends_with('/')
        || pat.ends_with('\\')
        || summary[pat.len()..]
            .chars()
            .next()
            .is_some_and(|ch| ch.is_whitespace() || ch == '/' || ch == '\\');
    boundary_ok
}

/// Returns the newest unexpired approval rule matching `(groupId, turnId, agentId, approvalType, pattern)`.
/// Enforces strict scope matching (no turn->agent fallback), rejects dangerous/OOB
/// summaries, and blocks shell command chaining on prefix matches.
pub fn match_approval_rule(db: &Connection, input: &Value) -> Result<Value, String> {
    if !table_exists(db, "huddle_approval_rules")? {
        return Ok(json!({ "rule": Value::Null }));
    }
    let group_id = input["groupId"].as_str().filter(|s| !s.is_empty());
    let turn_id = input["turnId"].as_str().filter(|s| !s.is_empty());
    let agent_id = input["agentId"].as_str().filter(|s| !s.is_empty());
    let approval_type = input["approvalType"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing approvalType")?;
    let summary = input["summary"].as_str().unwrap_or("");
    if is_dangerous_or_oob_summary(summary) {
        return Ok(json!({ "rule": Value::Null }));
    }
    let now: String = db
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
            r.get(0)
        })
        .map_err(|_| "clock query failed")?;

    let mut stmt = db
        .prepare(
            "SELECT id,scope,groupId,turnId,agentId,approvalType,pattern,decision,createdAt,expiresAt
             FROM huddle_approval_rules
             WHERE approvalType=?1
               AND (expiresAt IS NULL OR expiresAt>?2)
               AND ((scope='group' AND ?3 IS NOT NULL AND groupId=?3)
                 OR (scope='turn' AND ?4 IS NOT NULL AND turnId=?4))
               AND (agentId IS NULL OR agentId=?5)
             ORDER BY createdAt DESC LIMIT 200",
        )
        .map_err(|_| "approval match query failed")?;
    let rows = stmt
        .query_map(params![approval_type, now, group_id, turn_id, agent_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, Option<String>>(9)?,
            ))
        })
        .map_err(|_| "approval match query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "approval match read failed")?;

    for (id, scope, r_group, r_turn, r_agent, r_type, r_pattern, decision, created_at, expires_at) in rows {
        let agent_ok = r_agent.is_none() || r_agent.as_deref() == agent_id;
        let scope_ok = agent_ok
            && match scope.as_str() {
                "group" => r_group.is_some() && r_group.as_deref() == group_id,
                "turn" => r_turn.is_some() && r_turn.as_deref() == turn_id,
                _ => false,
            };
        if !scope_ok {
            continue;
        }
        if pattern_matches(r_pattern.as_deref(), summary) {
            return Ok(json!({
                "rule": {
                    "id": id,
                    "scope": scope,
                    "groupId": r_group,
                    "turnId": r_turn,
                    "agentId": r_agent,
                    "approvalType": r_type,
                    "pattern": r_pattern,
                    "decision": decision,
                    "createdAt": created_at,
                    "expiresAt": expires_at,
                }
            }));
        }
    }
    Ok(json!({ "rule": Value::Null }))
}
