//! Long-lived JSONL peer-mail transactions for `cmc-write --huddle`.
//!
//! The host filters candidates by session and project. Render their bounded
//! envelope before opening the write transaction, then reserve all or none.
//! Only a committed claim returns text. Errors never echo message content.
#[path = "collaboration_write.rs"]
mod collaboration_write;
#[path = "huddle_bus_write.rs"]
mod huddle_bus_write;
#[path = "peer_dispatch.rs"]
mod peer_dispatch;
#[path = "peer_external.rs"]
mod peer_external;
#[path = "../../cmc-core/src/peer_mail.rs"]
mod peer_mail;
#[path = "../../cmc-core/src/subagents.rs"]
pub(super) mod subagents;
#[path = "peer_mailbox.rs"]
mod peer_mailbox;
pub(crate) use peer_mailbox::peer_history_rows::derived_from_command;
#[path = "subagent_retention.rs"]
mod subagent_retention;
#[path = "workflow_binding.rs"]
mod workflow_binding;
#[path = "workflow_dag_write.rs"]
mod workflow_dag_write;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, ErrorCode};
use serde::Deserialize;
use serde_json::{json, Value as JsonValue};
use std::io::{self, BufRead, Write};

const SQL_CLAIM: &str = "UPDATE peer_messages SET hintClaim=?,hintUntil=? \
WHERE id=? AND targetChildId=? AND state='inboxed' AND deliveryMode='mailbox' \
AND readAt IS NULL AND (wokenAt IS NULL OR (? AND kind='ask' AND ackPolicy IS NOT NULL AND remindedAt IS NULL AND injectedAt IS NOT NULL)) AND attempts<3 \
AND (expiresAt IS NULL OR expiresAt>?) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL)) \
AND grantId IS ? AND hintClaim IS ? AND injectedAt IS ? AND wakeTurn IS ? AND remindedAt IS ? AND attempts IS ? \
AND (hintClaim IS NULL OR hintUntil<=?)";

const SQL_RESERVE_COUNT: &str = "SELECT COUNT(*) FROM peer_messages \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed' AND wokenAt IS NULL \
AND readAt IS NULL AND hintUntil>strftime('%Y-%m-%dT%H:%M:%fZ','now') \
AND (expiresAt IS NULL OR expiresAt>?) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

const SQL_RESERVE: &str = "UPDATE peer_messages SET wakeTurn=? \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed' AND wokenAt IS NULL \
AND (wakeTurn IS NULL OR (wakeTurn NOT LIKE 'hosted:%' AND ? NOT LIKE 'hosted:%')) \
AND readAt IS NULL AND hintUntil>strftime('%Y-%m-%dT%H:%M:%fZ','now') \
AND (expiresAt IS NULL OR expiresAt>?) \
AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

const SQL_CONFIRM_HOLD: &str = "UPDATE peer_messages SET \
remindedAt=CASE WHEN injectedAt IS NOT NULL AND kind='ask' THEN COALESCE(remindedAt,?) ELSE remindedAt END, \
injectedAt=COALESCE(injectedAt,?),hintedAt=COALESCE(hintedAt,?) \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed' AND (expiresAt IS NULL OR expiresAt>?)";

const SQL_CONFIRM: &str = "UPDATE peer_messages SET \
remindedAt=CASE WHEN injectedAt IS NOT NULL AND kind='ask' THEN COALESCE(remindedAt,?) ELSE remindedAt END, \
injectedAt=COALESCE(injectedAt,?),hintedAt=COALESCE(hintedAt,?),hintClaim=NULL,hintUntil=NULL \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed' AND (expiresAt IS NULL OR expiresAt>?)";

const SQL_FINISH: &str =
    "UPDATE peer_messages SET hintClaim=NULL,hintUntil=NULL,wokenAt=COALESCE(?,wokenAt), \
attempts=attempts+?,error=CASE WHEN attempts+?>=3 THEN 'Huddle 投递重试耗尽' ELSE error END, \
failedAt=CASE WHEN attempts+?>=3 THEN ? ELSE failedAt END, \
state=CASE WHEN attempts+?>=3 AND injectedAt IS NULL THEN 'failed' ELSE state END \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed'";

// 仅用于确定未发出时的释放：清掉本次写入的 hosted wakeTurn，不碰已确认或他通道状态。
const SQL_FINISH_CLEAR_WAKE: &str =
    "UPDATE peer_messages SET hintClaim=NULL,hintUntil=NULL, \
wakeTurn=CASE WHEN injectedAt IS NULL AND wokenAt IS NULL AND COALESCE(wakeTurn,'') LIKE 'hosted:%' THEN NULL ELSE wakeTurn END \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed'";

const SQL_RECONCILE: &str = "UPDATE peer_messages SET injectedAt=?,hintedAt=? \
WHERE targetChildId=? AND id=? AND hintClaim=? AND state='inboxed'";

const SQL_RECONCILE_PI: &str = "UPDATE peer_messages SET injectedAt=COALESCE(injectedAt,?),hintedAt=COALESCE(hintedAt,?), \
wokenAt=?,hintClaim=NULL,hintUntil=NULL \
WHERE targetChildId=? AND hintClaim=? AND state='inboxed' AND wakeTurn IN (SELECT value FROM json_each(?))";

#[derive(Deserialize)]
struct ClaimRow {
    id: String,
    #[serde(rename = "hintClaim", default)]
    hint_claim: Option<String>,
    #[serde(rename = "injectedAt", default)]
    injected_at: Option<String>,
    #[serde(rename = "wakeTurn", default)]
    wake_turn: Option<String>,
    #[serde(rename = "remindedAt", default)]
    reminded_at: Option<String>,
    #[serde(default)]
    attempts: Option<i64>,
    #[serde(rename = "grantId", default)]
    grant_id: Option<String>,
}

#[derive(Deserialize)]
struct Request {
    op: String,
    #[serde(default)]
    idle: Option<bool>,
    #[serde(rename = "childId")]
    child_id: String,
    claim: String,
    #[serde(default)]
    rows: Option<Vec<ClaimRow>>,
    #[serde(rename = "turnId", default)]
    turn_id: Option<String>,
    #[serde(default)]
    count: Option<i64>,
    #[serde(rename = "holdForWake", default)]
    hold_for_wake: Option<bool>,
    #[serde(default)]
    outcome: Option<String>,
    #[serde(rename = "clearWake", default)]
    clear_wake: Option<bool>,
    #[serde(default)]
    ids: Option<Vec<String>>,
    #[serde(default)]
    turns: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct CursorIn {
    injected: i64,
    #[serde(rename = "createdAt")]
    created_at: String,
    pos: i64,
}

#[derive(Deserialize)]
struct ReadRequest {
    op: String,
    #[serde(rename = "childId", default)]
    child_id: Option<String>,
    #[serde(rename = "geminiOnly", default)]
    gemini_only: Option<bool>,
    #[serde(rename = "reminderMs", default)]
    reminder_ms: Option<i64>,
    #[serde(default)]
    idle: Option<bool>,
    #[serde(default)]
    native: Option<bool>,
    #[serde(rename = "tellPool", default)]
    tell_pool: bool,
    #[serde(default)]
    cursor: Option<CursorIn>,
}

const NOW_MS: &str =
    "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4) AS INTEGER))";

fn ms_of(col: &str) -> String {
    format!("(CAST(strftime('%s',{col}) AS INTEGER)*1000+CAST(substr(strftime('%f',{col}),4) AS INTEGER))")
}

/// Pending-mail predicate (formerly `pendingMailSql`), with all instants
/// compared as SQLite UTC epoch milliseconds. A row also needs a live
/// grant: not revoked. Direct contact rows do not expire.
fn pending_sql() -> String {
    format!(
        "state='inboxed' AND (wokenAt IS NULL OR (kind='ask' AND ackPolicy IS NOT NULL AND remindedAt IS NULL AND injectedAt IS NOT NULL)) AND deliveryMode='mailbox' \
         AND targetChildId NOT GLOB 'gemini-remote:*' \
         AND readAt IS NULL AND attempts<3 \
         AND NOT (injectedAt IS NULL AND wokenAt IS NULL AND COALESCE(wakeTurn,'') LIKE 'hosted:%') \
         AND (expiresAt IS NULL OR {expires} > {NOW_MS}) \
         AND (injectedAt IS NULL OR kind='ask' OR (kind IN ('reply','tell') AND wakeTurn IS NOT NULL)) \
         AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId \
             AND g.revokedAt IS NULL))",
        expires = ms_of("expiresAt"),
        NOW_MS = NOW_MS,
    )
}

struct Candidate {
    pos: i64,
    injected_flag: i64,
    created_at: String,
    id: String,
    sender_task_id: String,
    sender_child_id: String,
    target_task_id: String,
    target_child_id: Option<String>,
    parent_id: String,
    project_path: String,
    grant_id: Option<String>,
    kind: String,
    reply_to: Option<String>,
    injected_at: Option<String>,
    hint_claim: Option<String>,
    wake_turn: Option<String>,
    reminded_at: Option<String>,
    attempts: i64,
}

fn process_read(conn: &Connection, req: &ReadRequest) -> Result<JsonValue, Fail> {
    match req.op.as_str() {
        "pending" => {
            if matches!(req.child_id.as_deref(), Some("")) {
                return Err(Fail::Invalid);
            }
            let mut sql = format!(
                "SELECT DISTINCT targetChildId FROM peer_messages WHERE {} AND targetChildId IS NOT NULL",
                pending_sql()
            );
            let mut values: Vec<SqlValue> = Vec::new();
            if let Some(child) = &req.child_id {
                sql.push_str(" AND targetChildId=?");
                values.push(SqlValue::Text(child.clone()));
            }
            if req.gemini_only.unwrap_or(false) {
                sql.push_str(" AND senderTaskId GLOB 'gemini-remote:*'");
            }
            let mut stmt = conn.prepare(&sql).map_err(|e| fail_of(&e))?;
            let mapped = stmt
                .query_map(params_from_iter(values), |row| row.get::<_, String>(0))
                .map_err(|e| fail_of(&e))?;
            let mut ids = Vec::new();
            for id in mapped {
                ids.push(id.map_err(|e| fail_of(&e))?);
            }
            Ok(json!({ "ids": ids }))
        }
        "schedule" => {
            let child = req
                .child_id
                .as_deref()
                .filter(|child| !child.is_empty())
                .ok_or(Fail::Invalid)?;
            let reminder_ms = req.reminder_ms.filter(|ms| *ms >= 0).ok_or(Fail::Invalid)?;
            let sql = format!(
                "SELECT COUNT(*), COALESCE(MAX(injectedAt IS NULL),0), \
                 MIN(CASE WHEN hintUntil IS NOT NULL AND {hint_until} > {NOW_MS} THEN {hint_until} END), \
                 MIN(CASE WHEN kind='ask' AND remindedAt IS NULL AND (wakeTurn IS NULL OR wokenAt IS NOT NULL) THEN {injected} END), \
                 {NOW_MS}, COALESCE(MAX(kind IN ('ask','reply') AND injectedAt IS NULL \
                     AND wakeTurn IS NULL AND (hintClaim IS NULL OR {hint_until}<={NOW_MS})),0) \
                 FROM peer_messages WHERE targetChildId=? AND {pending}",
                hint_until = ms_of("hintUntil"),
                injected = ms_of("injectedAt"),
                pending = pending_sql(),
                NOW_MS = NOW_MS,
            );
            let (n, fresh, until_ms, unanswered_ms, now_ms, waiting): (
                i64,
                i64,
                Option<i64>,
                Option<i64>,
                i64,
                bool,
            ) = conn
                .query_row(&sql, params![child], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, Option<i64>>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, bool>(5)?,
                    ))
                })
                .map_err(|e| fail_of(&e))?;
            if n == 0 {
                return Ok(json!({ "schedule": null }));
            }
            let mut schedule = serde_json::Map::new();
            schedule.insert("fresh".to_string(), json!(fresh != 0));
            if let Some(unanswered) = unanswered_ms {
                let remind_at = unanswered.checked_add(reminder_ms).ok_or(Fail::Invalid)?;
                schedule.insert("remindAt".to_string(), json!(remind_at));
            }
            // DevriesL/huddle 79723e6 src/hub.rs run_target_worker: wake on
            // status changes or recheck after one second. Only unclaimed
            // requests need this fallback, never reminders or pooled tells.
            let lease = until_ms.map(|until| (until - now_ms + 50).max(50));
            if waiting {
                schedule.insert("delay".to_string(), json!(lease.unwrap_or(1000).min(1000)));
            } else if let Some(delay) = lease {
                schedule.insert("delay".to_string(), json!(delay));
            }
            Ok(json!({ "schedule": schedule }))
        }
        "candidates" => {
            let child = req
                .child_id
                .as_deref()
                .filter(|child| !child.is_empty())
                .ok_or(Fail::Invalid)?;
            let idle = req.idle.ok_or(Fail::Invalid)?;
            let native = req.native.ok_or(Fail::Invalid)?;
            let reminder_ms = req.reminder_ms.filter(|ms| *ms >= 0).ok_or(Fail::Invalid)?;
            if let Some(cursor) = &req.cursor {
                if cursor.injected < 0 || cursor.pos < 0 || cursor.created_at.is_empty() {
                    return Err(Fail::Invalid);
                }
            }
            let mut sql = format!(
                "SELECT rowid, (injectedAt IS NOT NULL), createdAt, id, senderTaskId, senderChildId, \
                 targetTaskId, targetChildId, parentId, projectPath, grantId, kind, replyTo, \
                 injectedAt, hintClaim, wakeTurn, remindedAt, attempts \
                 FROM peer_messages WHERE targetChildId=? AND {pending} \
                 AND (hintClaim IS NULL OR {hint_until} <= {NOW_MS})",
                pending = pending_sql(),
                hint_until = ms_of("hintUntil"),
                NOW_MS = NOW_MS,
            );
            let mut values: Vec<SqlValue> = vec![SqlValue::Text(child.to_string())];
            if !native {
                sql.push_str(" AND (hintClaim IS NULL OR hintClaim NOT LIKE 'native:%')");
            }
            // A previously woken explicit handoff can be reminded once at a tool
            // boundary. It must never start a second turn.
            if idle {
                sql.push_str(" AND wokenAt IS NULL");
            }
            if idle && native && req.tell_pool {
                sql.push_str(" AND kind='tell'");
            } else if idle {
                sql.push_str(&format!(
                    " AND (kind='ask' OR (kind='reply' AND EXISTS( \
                     SELECT 1 FROM peer_messages q WHERE q.id=peer_messages.replyTo AND q.kind='ask' \
                     AND q.repliedBy=peer_messages.id AND q.senderChildId=peer_messages.targetChildId \
                     AND q.targetChildId=peer_messages.senderChildId AND q.state!='failed' \
                     AND (q.expiresAt IS NULL OR {q_expires} > {NOW_MS}))))",
                    q_expires = ms_of("q.expiresAt"),
                    NOW_MS = NOW_MS,
                ));
            } else {
                sql.push_str(&format!(
                    " AND (injectedAt IS NULL OR (kind='ask' AND (wakeTurn IS NULL OR wokenAt IS NOT NULL) AND remindedAt IS NULL \
                     AND {injected} <= {NOW_MS} - ?))",
                    injected = ms_of("injectedAt"),
                    NOW_MS = NOW_MS,
                ));
                values.push(SqlValue::Integer(reminder_ms));
            }
            if let Some(cursor) = &req.cursor {
                sql.push_str(" AND ((injectedAt IS NOT NULL), createdAt, rowid) > (?, ?, ?)");
                values.push(SqlValue::Integer(if cursor.injected > 0 { 1 } else { 0 }));
                values.push(SqlValue::Text(cursor.created_at.clone()));
                values.push(SqlValue::Integer(cursor.pos));
            }
            sql.push_str(" ORDER BY injectedAt IS NOT NULL, createdAt, rowid LIMIT 13");
            let tx = conn.unchecked_transaction().map_err(|e| fail_of(&e))?;
            let mut stmt = tx.prepare(&sql).map_err(|e| fail_of(&e))?;
            let mut rows_iter = stmt
                .query(params_from_iter(values))
                .map_err(|e| fail_of(&e))?;
            let mut found: Vec<Candidate> = Vec::new();
            while let Some(row) = rows_iter.next().map_err(|e| fail_of(&e))? {
                found.push(Candidate {
                    pos: row.get(0).map_err(|e| fail_of(&e))?,
                    injected_flag: row.get(1).map_err(|e| fail_of(&e))?,
                    created_at: row.get(2).map_err(|e| fail_of(&e))?,
                    id: row.get(3).map_err(|e| fail_of(&e))?,
                    sender_task_id: row.get(4).map_err(|e| fail_of(&e))?,
                    sender_child_id: row.get(5).map_err(|e| fail_of(&e))?,
                    target_task_id: row.get(6).map_err(|e| fail_of(&e))?,
                    target_child_id: row.get(7).map_err(|e| fail_of(&e))?,
                    parent_id: row.get(8).map_err(|e| fail_of(&e))?,
                    project_path: row.get(9).map_err(|e| fail_of(&e))?,
                    grant_id: row.get(10).map_err(|e| fail_of(&e))?,
                    kind: row.get(11).map_err(|e| fail_of(&e))?,
                    reply_to: row.get(12).map_err(|e| fail_of(&e))?,
                    injected_at: row.get(13).map_err(|e| fail_of(&e))?,
                    hint_claim: row.get(14).map_err(|e| fail_of(&e))?,
                    wake_turn: row.get(15).map_err(|e| fail_of(&e))?,
                    reminded_at: row.get(16).map_err(|e| fail_of(&e))?,
                    attempts: row
                        .get::<_, Option<i64>>(17)
                        .map_err(|e| fail_of(&e))?
                        .unwrap_or(0),
                });
            }
            drop(rows_iter);
            drop(stmt);
            let has_more = found.len() > 12;
            let next_cursor = if has_more {
                let last = &found[11];
                Some(json!({
                    "injected": last.injected_flag,
                    "createdAt": last.created_at,
                    "pos": last.pos,
                }))
            } else {
                None
            };
            found.truncate(12);
            // Fetch only the grants referenced by this page, in its read snapshot.
            let grant_ids = found.iter()
                .filter_map(|c| c.grant_id.as_ref().filter(|id| !id.is_empty()).cloned())
                .collect();
            let grants = peer_mailbox::peer_history_rows::active_grants(&tx, &grant_ids)
                .map_err(|e| fail_of(&e))?;
            tx.commit().map_err(|e| fail_of(&e))?;
            let rows: Vec<JsonValue> = found
                .into_iter()
                .map(|c| {
                    json!({
                        "id": c.id,
                        "senderTaskId": c.sender_task_id,
                        "senderChildId": c.sender_child_id,
                        "targetTaskId": c.target_task_id,
                        "targetChildId": c.target_child_id,
                        "parentId": c.parent_id,
                        "projectPath": c.project_path,
                        "grantId": c.grant_id,
                        "kind": c.kind,
                        "replyTo": c.reply_to,
                        "injectedAt": c.injected_at,
                        "hintClaim": c.hint_claim,
                        "wakeTurn": c.wake_turn,
                        "remindedAt": c.reminded_at,
                        "attempts": c.attempts,
                    })
                })
                .collect();
            let mut out = serde_json::Map::new();
            out.insert("rows".to_string(), JsonValue::Array(rows));
            out.insert("grants".to_string(), JsonValue::Array(grants));
            if let Some(cursor) = next_cursor {
                out.insert("cursor".to_string(), cursor);
            }
            Ok(JsonValue::Object(out))
        }
        _ => Err(Fail::Invalid),
    }
}

/// Client-visible failure of one line. The process keeps serving; only a
/// broken pipe (stdin/stdout) ends the loop.
#[derive(Clone, Copy)]
enum Fail {
    Invalid,
    Busy,
    Database,
}

impl Fail {
    fn reply(self) -> String {
        let (text, kind, reason) = match self {
            Fail::Invalid => ("invalid request", "invalid", "mail_invalid_request"),
            Fail::Busy => ("busy", "busy", "mail_busy"),
            Fail::Database => ("database error", "database", "mail_database_error"),
        };
        json!({ "error": text, "errorKind": kind, "errorReason": reason }).to_string()
    }
}

fn is_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn fail_of(err: &rusqlite::Error) -> Fail {
    if is_busy(err) {
        Fail::Busy
    } else {
        Fail::Database
    }
}

fn rollback(conn: &Connection) {
    if !conn.is_autocommit() {
        if let Err(err) = conn.execute_batch("ROLLBACK") {
            // Fixed categories only: never echo SQL text, paths, or bodies.
            eprintln!(
                "cmc-write sqlite {}",
                if is_busy(&err) { "busy" } else { "tx" }
            );
        }
    }
}

/// Run `work` inside one BEGIN IMMEDIATE transaction with a single pair of
/// SQLite-generated timestamps. `Ok(false)` rolls back, so a failed CAS
/// batch leaves no partial writes behind.
fn transact<F>(conn: &Connection, work: F) -> Result<bool, Fail>
where
    F: FnOnce(&Connection, &str, &str) -> Result<bool, Fail>,
{
    if !conn.is_autocommit() {
        rollback(conn);
        if !conn.is_autocommit() {
            return Err(Fail::Database);
        }
    }
    if let Err(err) = conn.execute_batch("BEGIN IMMEDIATE") {
        let fail = fail_of(&err);
        rollback(conn);
        return Err(fail);
    }
    let stamps = match conn.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 seconds')",
        [],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
    ) {
        Ok(stamps) => stamps,
        Err(err) => {
            let fail = fail_of(&err);
            rollback(conn);
            return Err(fail);
        }
    };
    match work(conn, &stamps.0, &stamps.1) {
        Ok(true) => match conn.execute_batch("COMMIT") {
            Ok(()) => Ok(true),
            Err(err) => {
                let fail = fail_of(&err);
                rollback(conn);
                Err(fail)
            }
        },
        Ok(false) => {
            rollback(conn);
            Ok(false)
        }
        Err(fail) => {
            rollback(conn);
            Err(fail)
        }
    }
}

fn process(conn: &Connection, req: &Request) -> Result<bool, Fail> {
    if req.child_id.is_empty() || req.claim.is_empty() {
        return Err(Fail::Invalid);
    }
    let child = req.child_id.as_str();
    let claim = req.claim.as_str();
    match req.op.as_str() {
        "claim" => {
            let rows = req.rows.as_ref().ok_or(Fail::Invalid)?;
            if rows.is_empty() || rows.len() > 16 || rows.iter().any(|row| row.id.is_empty()) {
                return Err(Fail::Invalid);
            }
            transact(conn, |db, now, until| {
                let mut stmt = db.prepare(SQL_CLAIM).map_err(|e| fail_of(&e))?;
                for row in rows {
                    let changed = stmt
                        .execute(params![
                            claim,
                            until,
                            row.id.as_str(),
                            child,
                            req.idle == Some(false),
                            now,
                            row.grant_id.as_deref(),
                            row.hint_claim.as_deref(),
                            row.injected_at.as_deref(),
                            row.wake_turn.as_deref(),
                            row.reminded_at.as_deref(),
                            row.attempts,
                            now,
                        ])
                        .map_err(|e| fail_of(&e))?;
                    if changed != 1 {
                        return Ok(false);
                    }
                }
                Ok(true)
            })
        }
        "reserve" => {
            let count = req.count.ok_or(Fail::Invalid)?;
            if !(1..=16).contains(&count) || matches!(req.turn_id.as_deref(), Some("")) {
                return Err(Fail::Invalid);
            }
            transact(conn, |db, now, _until| match req.turn_id.as_deref() {
                None => {
                    let found: i64 = db
                        .query_row(SQL_RESERVE_COUNT, params![child, claim, now], |row| {
                            row.get(0)
                        })
                        .map_err(|e| fail_of(&e))?;
                    Ok(found == count)
                }
                Some(turn) => {
                    let changed = db
                        .execute(SQL_RESERVE, params![turn, child, claim, turn, now])
                        .map_err(|e| fail_of(&e))?;
                    Ok(u64::try_from(changed).unwrap_or(u64::MAX) == count as u64)
                }
            })
        }
        "confirm" => {
            let hold = req.hold_for_wake.ok_or(Fail::Invalid)?;
            transact(conn, |db, now, _until| {
                let sql = if hold { SQL_CONFIRM_HOLD } else { SQL_CONFIRM };
                let changed = db
                    .execute(sql, params![now, now, now, child, claim, now])
                    .map_err(|e| fail_of(&e))?;
                Ok(changed > 0)
            })
        }
        "finish" => {
            let outcome = req.outcome.as_deref().ok_or(Fail::Invalid)?;
            if !matches!(outcome, "release" | "retry" | "woken") {
                return Err(Fail::Invalid);
            }
            transact(conn, |db, now, _until| {
                if outcome == "release" && req.clear_wake == Some(true) {
                    db.execute(SQL_FINISH_CLEAR_WAKE, params![child, claim])
                        .map_err(|e| fail_of(&e))?;
                    return Ok(true);
                }
                let retry: i64 = if outcome == "retry" { 1 } else { 0 };
                let woken: Option<&str> = if outcome == "woken" { Some(now) } else { None };
                db.execute(
                    SQL_FINISH,
                    params![woken, retry, retry, retry, now, retry, child, claim],
                )
                .map_err(|e| fail_of(&e))?;
                Ok(true)
            })
        }
        "reconcile" => {
            let ids = req.ids.as_ref().ok_or(Fail::Invalid)?;
            transact(conn, |db, now, _until| {
                let mut stmt = db.prepare(SQL_RECONCILE).map_err(|e| fail_of(&e))?;
                for id in ids {
                    stmt.execute(params![now, now, child, id.as_str(), claim])
                        .map_err(|e| fail_of(&e))?;
                }
                Ok(true)
            })
        }
        "reconcilePi" => {
            let turns = req.turns.as_ref().ok_or(Fail::Invalid)?;
            let encoded = serde_json::to_string(turns).map_err(|_| Fail::Invalid)?;
            transact(conn, |db, now, _until| {
                db.execute(
                    SQL_RECONCILE_PI,
                    params![now, now, now, child, claim, encoded.as_str()],
                )
                .map_err(|e| fail_of(&e))?;
                Ok(true)
            })
        }
        _ => Err(Fail::Invalid),
    }
}

// Limit the sidebar join to apparent live children and inspect only their
// latest round. An old completion must never shadow a new follow-up.
fn terminal_rounds(conn: &Connection, input: &JsonValue) -> rusqlite::Result<Vec<JsonValue>> {
    let ids = input["childIds"]
        .as_array()
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let mut stmt = conn.prepare(
        "SELECT t.childId, CASE COALESCE(r.completionState,r.localState)
             WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'error'
             WHEN 'interrupted' THEN 'interrupted' WHEN 'cancelled' THEN 'interrupted' END AS terminal
         FROM tasks t JOIN rounds r ON r.rowid=(
             SELECT rowid FROM rounds WHERE taskId=t.id ORDER BY rowid DESC LIMIT 1)
         WHERE t.childId IN (SELECT value FROM json_each(?1)) AND t.hidden=0
           AND r.queueState IS NOT 'queued' AND terminal IS NOT NULL")?;
    let rows = stmt.query_map([json!(ids).to_string()], |row| {
        Ok(json!([row.get::<_, String>(0)?, row.get::<_, String>(1)?]))
    })?;
    rows.collect()
}

fn receipt_readers(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT targetChildId FROM peer_messages INDEXED BY peer_inbox_unread
         WHERE state='inboxed' AND targetChildId IS NOT NULL AND deliveryMode='mailbox'
           AND kind IN ('tell','reply') AND readAt IS NULL AND injectedAt IS NOT NULL
           AND (expiresAt IS NULL OR expiresAt>strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    rows.collect()
}

fn handle_line(conn: &Connection, line: &str) -> String {
    let mut input: serde_json::Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => return Fail::Invalid.reply(),
    };
    if input["op"] == "terminalRounds" {
        return match terminal_rounds(conn, &input) {
            Ok(rows) => json!({"rows":rows}).to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "receiptReaders" {
        return match receipt_readers(conn) {
            Ok(ids) => json!({"ids":ids}).to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "consumedNative" {
        let (Some(child), Some(at), Some(ids)) = (
            input["childId"].as_str(), input["at"].as_str(), input["ids"].as_array(),
        ) else {
            return Fail::Invalid.reply();
        };
        if ids.is_empty() || ids.len() > 64 || !ids.iter().all(|id| id.as_str().is_some_and(|id| !id.is_empty())) {
            return Fail::Invalid.reply();
        }
        return match conn.execute(
            "UPDATE peer_messages SET state='read',readAt=?2
             WHERE targetChildId=?1 AND id IN (SELECT value FROM json_each(?3))
               AND state='inboxed' AND deliveryMode='mailbox' AND kind IN ('tell','reply')
               AND readAt IS NULL AND injectedAt IS NOT NULL AND hintClaim IS NULL
               AND (wakeTurn IS NULL OR wokenAt IS NOT NULL)
               AND (expiresAt IS NULL OR expiresAt>?2)
               AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))",
            params![child, at, input["ids"].to_string()],
        ) {
            Ok(changed) => json!({"ok":true,"changed":changed}).to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "consumed" {
        let (Some(child), Some(at), Some(before)) = (input["childId"].as_str(), input["at"].as_str(), input["before"].as_str()) else {
            return Fail::Invalid.reply();
        };
        // The recipient has produced new output after the injection. A mere
        // claim, injection, replayed event or failed wake never acknowledges it.
        return match conn.execute(
            "UPDATE peer_messages SET state='read',readAt=?2
             WHERE targetChildId=?1 AND state='inboxed' AND deliveryMode='mailbox'
               AND kind IN ('tell','reply') AND readAt IS NULL AND injectedAt < ?3 AND ?3 <= ?2
               AND hintClaim IS NULL AND (wakeTurn IS NULL OR wokenAt IS NOT NULL)
               AND (expiresAt IS NULL OR expiresAt>?2)
               AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))",
            params![child, at, before],
        ) {
            Ok(changed) => json!({"ok":true,"changed":changed}).to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "peerProof" {
        return match crate::peer_proofs::check(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "retention" {
        return match subagent_retention::run(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if matches!(
        input["op"].as_str(),
        Some("pending" | "schedule" | "candidates")
    ) {
        let req: ReadRequest = match serde_json::from_value(input) {
            Ok(req) => req,
            Err(_) => return Fail::Invalid.reply(),
        };
        return match process_read(conn, &req) {
            Ok(value) => value.to_string(),
            Err(fail) => fail.reply(),
        };
    }
    if matches!(
        input["op"].as_str(),
        Some("history" | "summary" | "hint" | "claimHint")
    ) {
        let req = match serde_json::from_value(input) {
            Ok(req) => req,
            Err(_) => return Fail::Invalid.reply(),
        };
        return match peer_mailbox::run(conn, req) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "peerTargets" {
        return match peer_mailbox::peer_history_rows::targets(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "externalPreviews" {
        return match peer_mailbox::peer_history_rows::external_previews(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "claimScope" {
        return match peer_mailbox::peer_history_rows::claim_scope(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "taskPeerSummary" {
        return match peer_mailbox::peer_history_rows::task_peer_summary(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "liveTasks" {
        return match peer_mailbox::peer_history_rows::live_tasks(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "listGrants" {
        return match peer_mailbox::peer_history_rows::list_grants(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if matches!(
        input["op"].as_str(),
        Some("virtualHistory" | "virtualClaim")
    ) {
        return match peer_mailbox::peer_virtual_inbox::run(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if matches!(
        input["op"].as_str(),
        Some("send" | "sendVirtual" | "receiveVirtual")
    ) {
        return match peer_mailbox::peer_send::run(conn, input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if matches!(
        input["op"].as_str(),
        Some("externalPaths" | "externalPage" | "claimGuide" | "finishGuide")
    ) {
        let req = match serde_json::from_value(input) {
            Ok(req) => req,
            Err(_) => return Fail::Invalid.reply(),
        };
        return match peer_external::run(conn, req) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if matches!(
        input["op"].as_str(),
        Some("workflowHistory" | "grantHistory")
    ) {
        return match peer_mailbox::peer_history_rows::timeline(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "artifactWrite" {
        return match collaboration_write::run(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "settingsPatch" {
        // Two concurrent partial updates must not replace one another.
        let saved = conn.query_row(
            "INSERT INTO huddle_settings(id,payload) VALUES(1,?1)
             ON CONFLICT(id) DO UPDATE SET payload=json_patch(huddle_settings.payload,?2) RETURNING payload",
            [input["initial"].to_string(),input["patch"].to_string()],
            |r| r.get::<_,String>(0),
        );
        return match saved {
            Ok(payload) => json!({"payload":payload}).to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "workflowBinding" {
        return match workflow_binding::run(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "dagWrite" {
        return match workflow_dag_write::run(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "busWrite" {
        return match huddle_bus_write::run(conn, &input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    if input["op"] == "dispatch" {
        return match peer_dispatch::run(conn, input) {
            Ok(value) => value.to_string(),
            Err(err) => fail_of(&err).reply(),
        };
    }
    let mut envelope = None;
    if input["op"] == "claim" {
        // The caller sends only authorization metadata rows: fetch each
        // body (and header fields) from the DB by child+id so plan() can
        // never render caller-supplied text. The CAS in process() then
        // validates the whole batch before any text leaves this worker.
        let Some(child_id) = input["childId"]
            .as_str()
            .filter(|child| !child.is_empty())
            .map(str::to_owned)
        else {
            return Fail::Invalid.reply();
        };
        let Some(rows) = input["rows"].as_array_mut() else {
            return Fail::Invalid.reply();
        };
        let mut stmt = match conn.prepare(
            "SELECT text,senderTaskId,kind,replyTo,grantId,ackPolicy,ackStatus FROM peer_messages WHERE targetChildId=? AND id=?",
        ) {
            Ok(stmt) => stmt,
            Err(err) => return fail_of(&err).reply(),
        };
        for row in rows.iter_mut() {
            let Some(id) = row["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
            else {
                return Fail::Invalid.reply();
            };
            let fetched = stmt.query_row(params![child_id.as_str(), id.as_str()], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                ))
            });
            let (text, from, kind, reply_to, grant, ack_policy, ack_status) = match fetched {
                Ok(fetched) => fetched,
                Err(rusqlite::Error::QueryReturnedNoRows) => return Fail::Invalid.reply(),
                Err(err) => return fail_of(&err).reply(),
            };
            row["ackPolicy"] = json!(ack_policy);
            row["ackStatus"] = json!(ack_status);
            row["text"] = json!(text);
            row["sameProject"] =
                json!(grant.is_none() && from != "host" && !from.starts_with("gemini-remote:"));
            row["from"] = json!(from);
            row["kind"] = json!(kind);
            row["replyTo"] = match reply_to {
                Some(reply_to) => json!(reply_to),
                None => JsonValue::Null,
            };
        }
        drop(stmt);
        let plan = peer_mail::plan(&input);
        let Some(indices) = plan["selected"].as_array() else {
            return Fail::Invalid.reply();
        };
        if indices.is_empty() {
            return json!({"ok": false}).to_string();
        }
        let mut selected = Vec::with_capacity(indices.len());
        for index in indices {
            selected.push(input["rows"][index.as_u64().unwrap() as usize].take());
        }
        input["rows"] = selected.into();
        envelope = Some(plan);
    }
    let req: Request = match serde_json::from_value(input) {
        Ok(req) => req,
        Err(_) => return Fail::Invalid.reply(),
    };
    match process(conn, &req) {
        Ok(true) if envelope.is_some() => envelope.unwrap().to_string(),
        Ok(ok) => json!({ "ok": ok }).to_string(),
        Err(fail) => fail.reply(),
    }
}

pub fn serve(conn: Connection, input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let mut lines = input.lines();
    let mut out = io::BufWriter::new(out);
    while let Some(line) = lines.next() {
        let line = match line {
            Ok(line) => line,
            Err(_) => {
                let _ = out.flush();
                return 1;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        if writeln!(out, "{}", handle_line(&conn, &line)).is_err() || out.flush().is_err() {
            return 1;
        }
    }
    let _ = out.flush();
    0
}
