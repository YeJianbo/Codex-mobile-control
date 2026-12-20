//! Single-round parent-notification claim. Each action is one UPDATE with
//! no payload write, so a claim, its settlement and its
//! release are each atomic against the current round only.
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::notice_scan::PENDING_NOTIFICATION_SQL;
const LATEST_ROUND_SQL: &str =
    "rowid=(SELECT max(r.rowid) FROM rounds r WHERE r.taskId=rounds.taskId)";
const VISIBLE_ROUND_SQL: &str =
    "NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=rounds.taskId AND t.hidden<>0)";

fn text<'a>(input: &'a Value, key: &str) -> rusqlite::Result<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)
}

fn integer(input: &Value, key: &str) -> rusqlite::Result<i64> {
    input
        .get(key)
        .and_then(Value::as_i64)
        .ok_or(rusqlite::Error::InvalidQuery)
}

pub fn write(
    db: &rusqlite::Connection,
    input: &serde_json::Value,
) -> rusqlite::Result<serde_json::Value> {
    if input["notice"] == "batchBlocked" {
        let n=db.execute("UPDATE batch_members SET noticeAt=?1,noticeState=?2 WHERE batchId=?3 AND roundId=?4
            AND noticeState IS NOT ?2 AND EXISTS (SELECT 1 FROM rounds WHERE id=?4 AND completion IS NULL AND localState IS NULL)",
            params![text(input,"now")?,text(input,"state")?,text(input,"batchId")?,text(input,"roundId")?])?;
        return Ok(json!({"status":if n==1{"written"}else{"superseded"}}));
    }
    if input["notice"] == "hide" {
        let n=db.execute("UPDATE tasks SET hidden=1 WHERE id=?1 AND ?2=(SELECT id FROM rounds WHERE taskId=?1 ORDER BY rowid DESC LIMIT 1)
            AND EXISTS(SELECT 1 FROM rounds WHERE id=?2 AND (completion IS NOT NULL OR queueState='cancelled' OR localState IN ('cancelled','failed','interrupted','completed')))",
             params![text(input,"taskId")?,text(input,"roundId")?])?;
        if n == 1 && input["withdraw"] == true {
            let rows = crate::task_terminal::withdraw(db, text(input,"taskId")?)?;
            return Ok(json!({"status":"written","withdrawals":rows}));
        }
        return Ok(json!({"status":if n==1{"written"}else{"superseded"}}));
    }
    if matches!(
        input["notice"].as_str(),
        Some("blockClaim" | "blockClear" | "blockRelease")
    ) {
        let round = text(input, "roundId")?;
        let approval = match text(input, "block")? {
            "approval" => true,
            "lease" => false,
            _ => return Err(rusqlite::Error::InvalidQuery),
        };
        let prior = input["stamp"].as_str();
        let q = input["questionId"].as_str();
        let changed = if input["notice"] == "blockClaim" {
            let now = text(input, "now")?;
            let gate = format!(
                "id=?2 AND completion IS NULL AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL}"
            );
            if approval {
                db.execute(&format!("UPDATE rounds SET approvalNoticeAt=?1,approvalQuestionId=?3 WHERE {gate}
                    AND approvalNoticeAt IS ?4 AND (approvalNoticeAt IS NULL OR approvalQuestionId IS NOT ?3)"),
                    params![now,round,q,prior])?
            } else {
                db.execute(&format!("UPDATE rounds SET leaseNoticeAt=?1 WHERE {gate} AND leaseNoticeAt IS NULL AND queueState='queued'"),params![now,round])?
            }
        } else if approval {
            db.execute("UPDATE rounds SET approvalNoticeAt=NULL,approvalQuestionId=NULL WHERE id=? AND approvalNoticeAt IS ? AND approvalQuestionId IS ?",params![round,prior,q])?
        } else {
            db.execute(
                "UPDATE rounds SET leaseNoticeAt=NULL WHERE id=? AND leaseNoticeAt IS ?",
                params![round, prior],
            )?
        };
        if changed == 1 && input["withdraw"] == true && input["notice"] == "blockClaim" {
            let task: String = db.query_row("SELECT taskId FROM rounds WHERE id=?", [round], |r| r.get(0))?;
            let rows = crate::task_terminal::withdraw(db, &task)?;
            return Ok(json!({"status":"written","withdrawals":rows}));
        }
        return Ok(json!({"status":if changed==1{"written"}else{"superseded"}}));
    }
    let round = text(input, "roundId")?;
    let version = text(input, "version")?;
    if input["notice"] == "pending" {
        let sql=format!("UPDATE rounds SET wakePendingAt=?1 WHERE id=?2 AND resultVersion=?3 AND wakePendingAt IS NULL AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL} AND {PENDING_NOTIFICATION_SQL}");
        let n = db.execute(&sql, params![text(input, "now")?, round, version])?;
        return Ok(json!({"status":if n==1{"written"}else{"superseded"}}));
    }
    let token = text(input, "token")?;
    let written = match text(input, "notice")? {
        "claim" => {
            let now_ms = integer(input, "nowMs")?;
            // No live claim by another token; the claim's own token may
            // refresh its deadline on a retry.
            let sql = format!(
                "UPDATE rounds SET noticeToken=?1,noticeUntilMs=?2 \
                 WHERE id=?3 AND resultVersion=?4 AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL} \
                 AND (noticeToken IS NULL OR noticeUntilMs IS NULL \
                      OR noticeUntilMs<=?5 OR noticeToken IS ?1) \
                 AND {PENDING_NOTIFICATION_SQL}
                 RETURNING CASE WHEN completionState='completed' AND json_valid(completion)
                         THEN json_extract(completion,'$.lastModelAt') END"
            );
            let claimed = db.query_row(
                &sql,
                params![token, integer(input, "untilMs")?, round, version, now_ms],
                |row| Ok(row.get::<_,String>(0).ok()),
            ).optional()?;
            if let Some(seen) = claimed {
                return Ok(json!({"status":"written","lastModelAt":seen}));
            }
            // Still claimable except for another holder's live claim:
            // busy, not superseded, so the caller neither sends nor
            // suppresses the holder's in-flight notification.
            let sql = format!(
                "SELECT 1 FROM rounds WHERE id=?1 AND resultVersion=?2 \
                 AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL} AND {PENDING_NOTIFICATION_SQL} \
                 AND noticeToken IS NOT NULL AND noticeUntilMs>?3 \
                 AND noticeToken IS NOT ?4 LIMIT 1"
            );
            let busy = db
                .query_row(&sql, params![round, version, now_ms, token], |_| Ok(()))
                .optional()?
                .is_some();
            return Ok(json!({"status":if busy{"busy"}else{"superseded"}}));
        }
        "sent" => db.execute(
            &format!(
                "UPDATE rounds SET noticeToken=NULL,noticeUntilMs=NULL, \
                 parentNotifiedAt=?1,parentNotifiedVersion=?2,notificationError=NULL \
                 WHERE id=?3 AND resultVersion=?2 AND noticeToken IS ?4 \
                 AND parentConsumedVersion IS NOT resultVersion AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL}"
            ),
            params![text(input, "now")?, version, round, token],
        )?,
        "failed" => db.execute(
            &format!(
                "UPDATE rounds SET noticeToken=NULL,noticeUntilMs=NULL,notificationError=?1 \
                 WHERE id=?2 AND resultVersion=?3 AND noticeToken IS ?4 \
                 AND parentConsumedVersion IS NOT resultVersion AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL} \
                 AND parentNotifiedVersion IS NOT ?3 AND deliveredVersion IS NOT ?3"
            ),
            params![text(input, "error")?, round, version, token],
        )?,
        "release" => db.execute(
            &format!(
                "UPDATE rounds SET noticeToken=NULL,noticeUntilMs=NULL \
                 WHERE id=?1 AND resultVersion=?2 AND noticeToken IS ?3 \
                 AND parentConsumedVersion IS NOT resultVersion AND {VISIBLE_ROUND_SQL} AND {LATEST_ROUND_SQL}"
            ),
            params![round, version, token],
        )?,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(json!({"status":if written==1{"written"}else{"superseded"}}))
}
// Coalesce the fsync, not the result. A rejected update rolls back to its
// own savepoint. No success escapes if the enclosing commit fails.
pub fn write_group<'a>(
    file: &str,
    items: impl Iterator<Item = &'a Value>,
) -> rusqlite::Result<Vec<Value>> {
    let mut db = crate::task_submit::open(file)?;
    let mut tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut replies = Vec::new();
    for item in items {
        let mut sp = tx.savepoint()?;
        match write(&sp, item) {
            Ok(value) => {
                sp.commit()?;
                replies.push(value);
            }
            Err(_) => {
                sp.rollback()?;
                sp.commit()?;
                replies.push(json!({"status":"failed"}));
            }
        }
    }
    tx.commit()?;
    Ok(replies)
}
