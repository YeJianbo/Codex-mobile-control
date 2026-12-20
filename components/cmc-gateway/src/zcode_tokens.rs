//! One read snapshot per ZCode badge batch. Avoid a second table walk and
//! per-session sort for the latest metered request.
use rusqlite::{Connection, OpenFlags, OptionalExtension, Statement};
use serde_json::{json, Value};
use std::time::Duration;

struct Metered {
    started: Option<i64>,
    id: Option<String>,
    completed: i64,
    input: i64,
    output: Option<i64>,
    provider: Option<String>,
    model: Option<String>,
}

fn bad_session_data(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::InvalidColumnType(..)
            | rusqlite::Error::FromSqlConversionFailure(..)
            | rusqlite::Error::IntegralValueOutOfRange(..)
            | rusqlite::Error::Utf8Error(..)
    )
}

fn session(
    usage: &mut Statement<'_>,
    compaction: &mut Statement<'_>,
    id: &str,
) -> rusqlite::Result<Value> {
    let mut rows = usage.query([id])?;
    let mut totals = [None::<i64>; 4];
    let mut found = false;
    let mut latest: Option<Metered> = None;
    while let Some(row) = rows.next()? {
        found = true;
        let mut counts = [None::<i64>; 4];
        for (index, count) in counts.iter_mut().enumerate() {
            *count = row.get::<_, Option<i64>>(index)?;
            if let Some(value) = *count {
                let Some(sum) = totals[index].unwrap_or(0).checked_add(value) else {
                    return Ok(Value::Null);
                };
                totals[index] = Some(sum);
            }
        }
        let Some(input) = counts[0] else {
            continue;
        };
        if input <= 0 {
            continue;
        }
        let Some(completed) = row.get::<_, Option<i64>>(4)? else {
            continue;
        };
        let started: Option<i64> = row.get(5)?;
        let Ok(key) = row.get_ref(6)?.as_str_or_null() else {
            return Ok(Value::Null);
        };
        if let Some(prev) = &latest {
            if (started, key) <= (prev.started, prev.id.as_deref()) {
                continue;
            }
        }
        latest = Some(Metered {
            started,
            id: key.map(str::to_owned),
            completed,
            input,
            output: counts[1],
            provider: row.get::<_, Option<String>>(7)?,
            model: row.get::<_, Option<String>>(8)?,
        });
    }
    if !found {
        return Ok(Value::Null);
    }
    let measured_at = latest
        .as_ref()
        .map_or(0, |v| v.started.unwrap_or(0).max(v.completed));
    let pending = match compaction
        .query_row((id, measured_at), |row| row.get::<_, bool>(0))
        .optional()?
    {
        Some(false) => return Ok(Value::Null),
        Some(true) => true,
        None => false,
    };
    let latest = latest.map(|v| json!({
        "input_tokens":v.input, "output_tokens":v.output, "provider_id":v.provider, "model_id":v.model
    }));
    Ok(json!({
        "input_tokens": totals[0], "output_tokens": totals[1],
        "thinking_tokens": totals[2], "cache_read_input_tokens": totals[3],
        "latest": latest, "pending": pending
    }))
}

fn read(file: &str, ids: &[&str]) -> rusqlite::Result<Value> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_millis(250))?;
    db.execute_batch("PRAGMA cache_size=-16384; BEGIN")?;
    let mut usage = db.prepare(
        "SELECT input_tokens,output_tokens,reasoning_tokens,cache_read_input_tokens,
                completed_at,started_at,id,provider_id,model_id FROM model_usage WHERE session_id=?",
    )?;
    let mut compaction = db.prepare(
        // Stop at the first compaction or malformed message without failing unrelated sessions.
        "SELECT json_valid(data,6) FROM message WHERE session_id=? AND time_updated>?
           AND CASE WHEN json_valid(data,6)=0 THEN 1
                    ELSE json_extract(data,'$.semantics.kind')='compact_summary' END LIMIT 1",
    )?;
    let mut result = Vec::with_capacity(ids.len());
    for &id in ids {
        result.push(match session(&mut usage, &mut compaction, id) {
            Ok(value) => value,
            Err(error) if bad_session_data(&error) => Value::Null,
            Err(error) => return Err(error),
        });
    }
    Ok(Value::Array(result))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let ids = input["ids"]
        .as_array()
        .filter(|ids| ids.len() <= 32)
        .ok_or("invalid session batch")?;
    let ids = ids
        .iter()
        .map(|id| id.as_str().ok_or("invalid session batch"))
        .collect::<Result<Vec<_>, _>>()?;
    read(file, &ids).map_err(|e| e.to_string())
}
