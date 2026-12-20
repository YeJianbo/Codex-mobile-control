//! Terminal claim release and dispatch-usage freeze for one round.
//!
//! The caller already holds the immediate write transaction and has checked
//! the request, the task/round pairing, and the terminal state. This module
//! only rechecks which round is currently latest for the task, mirrors
//! `crossHarnessTasks.ts:2060-2080`, and opens no transaction of its own.

use rusqlite::{params, OptionalExtension};

/// Returns `(is_latest_round, claim_deleted)`.
pub fn settle(
    db: &rusqlite::Connection,
    task: &str,
    round: &str,
    state: &str,
    tokens: Option<i64>,
    usage: &serde_json::Value,
) -> rusqlite::Result<(bool, bool)> {
    let latest = db
        .query_row(
            "SELECT id FROM rounds WHERE taskId=?1 ORDER BY rowid DESC LIMIT 1",
            [task],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let is_latest = latest.as_deref() == Some(round);

    let mut claim_deleted = false;
    if is_latest {
        claim_deleted = db.execute("DELETE FROM directory_claims WHERE taskId=?1", [task])? > 0;
    }

    // TS only reads usage for the latest round and passes null for missing or
    // invalid counts; the COALESCE below then preserves dispatchTokens. It
    // also preserves them when dispatchTokenBase is null, since
    // MAX(0, ?-dispatchTokenBase) is null in that case.
    let usage_tokens = if is_latest {
        tokens.filter(|value| *value >= 0)
    } else {
        None
    };
    db.execute(
        "UPDATE rounds SET dispatchOutcome=?1, dispatchTokens=COALESCE(MAX(0,?2-dispatchTokenBase),dispatchTokens) \
         WHERE id=?3 AND coalesce(dispatchReason,'')<>'' AND dispatchOutcome IS NOT ?1",
        params![state, usage_tokens, round],
    )?;

    // Freeze the first terminal sample only. A replay after a follow-up must
    // never attribute another round's cumulative counters to this receipt.
    if is_latest {
        if let (Some(input), Some(cached)) = (usage["input"].as_i64(), usage["cached"].as_i64()) {
            db.execute(
                "UPDATE rounds SET roundInputTokens=?1-roundInputBase,roundCachedTokens=?2-roundCachedBase
                 WHERE id=?3 AND resultVersion IS NULL AND roundInputTokens IS NULL
                   AND ?1>roundInputBase AND ?2>=roundCachedBase
                   AND (?2-roundCachedBase)<=(?1-roundInputBase)",
                params![input, cached, round],
            )?;
        }
    }
    Ok((is_latest, claim_deleted))
}
