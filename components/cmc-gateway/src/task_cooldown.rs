//! Model backoff and ECNU quota-recovery persistence.
//!
//! Mirrors the former crossHarnessTasks.ts writes for `pi_dispatch_backoff`
//! and `ecnu_dispatch_state` (`recordPiFailure`, the capacity clear in
//! `currentBackoff`, and the recovery write in `ecnuQuotaBlocked`). The host
//! keeps in-memory mirrors for its synchronous hot read path and adopts the
//! rows returned here. Every guard is rechecked against SQLite (alongside
//! the host-supplied mirror facts), so a stale mirror can never move the
//! recovery time backwards, overwrite a newer failure, or clear a block
//! that a newer failure has already replaced.

use rusqlite::{params, Connection, Error, OptionalExtension, Result};
use serde_json::{json, Value};

fn text<'a>(input: &'a Value, field: &str) -> Result<&'a str> {
    input[field].as_str().ok_or(Error::InvalidQuery)
}

fn integer(input: &Value, field: &str) -> Result<i64> {
    input[field].as_i64().ok_or(Error::InvalidQuery)
}

fn ecnu_state(db: &Connection) -> Result<(i64, i64)> {
    Ok(db
        .query_row(
            "SELECT failedAt,recoveredAt FROM ecnu_dispatch_state WHERE id=1",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()?
        .unwrap_or((0, 0)))
}

fn pi_row(db: &Connection, model: &str) -> Result<Option<Value>> {
    Ok(db
        .query_row(
            "SELECT kind,failedAt,untilMs,occupied FROM pi_dispatch_backoff WHERE model=?1",
            params![model],
            |row| {
                Ok(json!({
                    "model": model,
                    "kind": row.get::<_, String>(0)?,
                    "failedAt": row.get::<_, i64>(1)?,
                    "untilMs": row.get::<_, i64>(2)?,
                    "occupied": row.get::<_, i64>(3)?,
                }))
            },
        )
        .optional()?)
}

fn record_failure(db: &mut Connection, input: &Value) -> Result<Value> {
    let model = text(input, "model")?;
    let kind = text(input, "failureKind")?;
    let duration_ms: i64 = match kind {
        "capacity" => 30_000,
        "rate" | "service" => 60_000,
        "auth" => 300_000,
        "quota" => 900_000,
        _ => return Err(Error::InvalidQuery),
    };
    let failed_at = integer(input, "failedAt")?;
    let now_ms = integer(input, "nowMs")?;
    let occupied = input["occupied"].as_i64().unwrap_or(0);

    if input["ecnuQuota"].as_bool() == Some(true) {
        let mirror_failed = input["ecnuFailureAt"].as_i64().unwrap_or(0);
        let mirror_recovered = input["ecnuRecoveredAt"].as_i64().unwrap_or(0);
        if failed_at <= mirror_failed.max(mirror_recovered) {
            return Ok(json!({"status": "ignored"}));
        }
        // recoveredAt is preserved; failedAt only advances past both the
        // stored failure and the stored recovery sample.
        let changed = db.execute(
            "INSERT INTO ecnu_dispatch_state(id,failedAt,recoveredAt) VALUES(1,?1,0)
             ON CONFLICT(id) DO UPDATE SET failedAt=excluded.failedAt
             WHERE excluded.failedAt>ecnu_dispatch_state.failedAt
               AND excluded.failedAt>ecnu_dispatch_state.recoveredAt",
            params![failed_at],
        )?;
        let (failed, recovered) = ecnu_state(db)?;
        return Ok(json!({
            "status": if changed > 0 { "written" } else { "ignored" },
            "failedAt": failed,
            "recoveredAt": recovered,
        }));
    }

    let mirror_failed = input["currentFailedAt"].as_i64().unwrap_or(0);
    if failed_at <= mirror_failed {
        return Ok(json!({"status": "ignored"}));
    }
    let until_ms = failed_at.saturating_add(duration_ms);
    if until_ms <= now_ms {
        return Ok(json!({"status": "ignored"}));
    }
    let changed = db.execute(
        "INSERT INTO pi_dispatch_backoff(model,kind,failedAt,untilMs,occupied) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(model) DO UPDATE SET kind=excluded.kind,failedAt=excluded.failedAt,
             untilMs=excluded.untilMs,occupied=excluded.occupied
         WHERE excluded.failedAt>pi_dispatch_backoff.failedAt",
        params![model, kind, failed_at, until_ms, occupied],
    )?;
    if changed == 0 {
        // The database already holds a newer or equal failure; hand it back
        // so the host mirror syncs to the stored truth.
        return Ok(match pi_row(db, model)? {
            Some(row) => json!({"status": "ignored", "row": row}),
            None => json!({"status": "ignored"}),
        });
    }
    Ok(json!({
        "status": "written",
        "row": {
            "model": model,
            "kind": kind,
            "failedAt": failed_at,
            "untilMs": until_ms,
            "occupied": occupied,
        },
    }))
}

fn ecnu_recovered(db: &mut Connection, input: &Value) -> Result<Value> {
    let available_at = integer(input, "availableAt")?;
    // Recovery samples keep time order: recoveredAt only moves to a sample
    // strictly after both the failure and the previous recovery.
    db.execute(
        "UPDATE ecnu_dispatch_state SET recoveredAt=?1 WHERE id=1 AND ?1>failedAt AND ?1>recoveredAt",
        params![available_at],
    )?;
    let (failed, recovered) = ecnu_state(db)?;
    Ok(json!({
        "status": if failed <= recovered { "recovered" } else { "blocked" },
        "failedAt": failed,
        "recoveredAt": recovered,
    }))
}

fn clear_pi_backoff(db: &mut Connection, input: &Value) -> Result<Value> {
    let model = text(input, "model")?;
    let failed_at = integer(input, "failedAt")?;
    // Guarded by failedAt: a clear issued for an older block can never wipe
    // a newer failure recorded in the meantime.
    let changed = db.execute(
        "UPDATE pi_dispatch_backoff SET untilMs=0 WHERE model=?1 AND failedAt=?2",
        params![model, failed_at],
    )?;
    Ok(json!({"status": if changed > 0 { "cleared" } else { "stale" }}))
}

pub fn write(db: &mut Connection, input: &Value) -> Result<Value> {
    match input["action"].as_str() {
        Some("cooldownWriteRecordFailure") => record_failure(db, input),
        Some("cooldownWriteEcnuRecovered") => ecnu_recovered(db, input),
        Some("cooldownWriteClearPiBackoff") => clear_pi_backoff(db, input),
        _ => Err(Error::InvalidQuery),
    }
}
