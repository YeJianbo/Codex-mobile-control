//! Transactional backoff/quota admission gate for one queued automatic round.
//! Mirrors crossHarnessTasks.ts currentBackoff, ecnuQuotaBlocked and the
//! queueReason check at promotion time. State is read from SQLite on every
//! call rather than any in-process cache; the caller owns the transaction.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

struct Sample {
    exhausted: bool,
    available_at: Option<i64>,
}

fn parse_sample(input: &Value) -> Result<Option<Sample>, String> {
    match input.get("sample") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(map)) => Ok(Some(Sample {
            exhausted: map
                .get("exhausted")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            available_at: map.get("availableAt").and_then(Value::as_i64),
        })),
        Some(_) => Err("sample 必须是对象".to_string()),
    }
}

fn iso_utc_ms(db: &Connection, at_ms: i64) -> Result<String, String> {
    db.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ?1 / 1000.0, 'unixepoch')",
        params![at_ms],
        |row| row.get::<_, String>(0),
    )
    .map_err(|error| error.to_string())
}

fn ecnu_quota_blocked(db: &Connection, sample: Option<&Sample>) -> Result<bool, String> {
    if sample.is_some_and(|sample| sample.exhausted) {
        return Ok(true);
    }
    let state = db
        .query_row(
            "SELECT failedAt,recoveredAt FROM ecnu_dispatch_state WHERE id=1",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let (failed_at, recovered_at) = state.unwrap_or((0, 0));
    if failed_at <= recovered_at {
        return Ok(false);
    }
    let Some(available_at) = sample.and_then(|sample| sample.available_at) else {
        return Ok(true);
    };
    if available_at <= failed_at {
        return Ok(true);
    }
    db.execute(
        "UPDATE ecnu_dispatch_state SET recoveredAt=?1 WHERE id=1",
        params![available_at],
    )
    .map_err(|error| error.to_string())?;
    Ok(false)
}

pub fn check(
    db: &Connection,
    input: &Value,
    occupied: usize,
    now: i64,
) -> Result<Option<String>, String> {
    let model = input
        .get("candidate")
        .and_then(|candidate| candidate.get("model"))
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 candidate.model".to_string())?;
    let ecnu_max_model = input
        .get("ecnuMaxModel")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 ecnuMaxModel".to_string())?;
    let sample = parse_sample(input)?;

    let backoff = db
        .query_row(
            "SELECT kind,untilMs,occupied FROM pi_dispatch_backoff WHERE model=?1",
            params![model],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let until_ms = match backoff {
        Some((kind, until_ms, backoff_occupied)) if until_ms > now => {
            if kind == "capacity" && (occupied as i64) < backoff_occupied {
                db.execute(
                    "UPDATE pi_dispatch_backoff SET untilMs=0 WHERE model=?1",
                    params![model],
                )
                .map_err(|error| error.to_string())?;
                None
            } else {
                Some(until_ms)
            }
        }
        _ => None,
    };

    if model == ecnu_max_model && ecnu_quota_blocked(db, sample.as_ref())? {
        return Ok(Some("等待 ECNU 额度恢复".to_string()));
    }
    let Some(until_ms) = until_ms else {
        return Ok(None);
    };
    Ok(Some(format!("等待模型恢复：{}", iso_utc_ms(db, until_ms)?)))
}
