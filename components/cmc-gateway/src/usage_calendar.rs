use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    cached: Option<u64>,
    model: Option<String>,
    message_id: Option<String>,
}

// The caller supplies local midnights: a day need not be 24 hours long.
pub fn run(input: &Value) -> Result<Value, String> {
    read(input).map_err(|e| e.to_string())
}

fn read(input: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let source = input["source"].as_str().ok_or("missing source")?;
    let starts: Vec<i64> = serde_json::from_value(input["starts"].clone())?;
    let until = input["until"].as_i64().ok_or("missing end")?;
    if starts.is_empty() || starts.len() > 366 || starts.windows(2).any(|w| w[1] <= w[0]) {
        return Err("invalid day boundaries".into());
    }
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_millis(250))?;
    db.execute_batch("PRAGMA mmap_size=268435456")?;
    let tx = db.transaction()?;
    let agy = source == "agy";
    // A pre-versioned database or a source with no rows is still readable.
    // Only return unchanged when this snapshot actually has a version.
    let versioned = !agy && tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_source_state')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    let version: Option<i64> = if versioned {
        tx.query_row(
            "SELECT version FROM usage_source_state WHERE source=?",
            [source],
            |row| row.get(0),
        )
        .optional()?
    } else {
        None
    };
    if version.is_some() && version == input["version"].as_i64() {
        return Ok(json!({"version":version,"unchanged":true,"rollups":true}));
    }
    let has_rollups: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)",
        [if agy { "agy_hourly" } else { "usage_daily" }],
        |row| row.get(0),
    )?;
    let mut stmt = tx.prepare(if agy {
        "SELECT time,data FROM usage WHERE time>=? AND time<=? ORDER BY time,rowid"
    } else if has_rollups {
        "SELECT time,data FROM usage WHERE source=?1 AND time>=?2 AND time<=?3
         UNION ALL SELECT time,data FROM usage_daily WHERE source=?1 AND time>=?2 AND time<=?3"
    } else {
        "SELECT time,data FROM usage WHERE source=? AND time>=? AND time<=?"
    })?;
    let mut rows = if agy {
        stmt.query((starts[0], until))?
    } else {
        stmt.query((source, starts[0], until))?
    };
    let mut seen = HashSet::new();
    let mut days = vec![None; starts.len()];
    while let Some(row) = rows.next()? {
        let at = row.get::<_, f64>(0)? as i64;
        let i = starts.partition_point(|&start| start <= at) - 1;
        let usage: Usage = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        let mut total = usage.input.unwrap_or(0) + usage.output.unwrap_or(0);
        if agy {
            if let Some(id) = usage.message_id.filter(|id| !id.is_empty()) {
                if !seen.insert((usage.model, id)) {
                    continue;
                }
            }
            total += usage.cached.unwrap_or(0) + usage.cache_write.unwrap_or(0);
        } else if source == "claude" {
            total += usage.cache_read.unwrap_or(0) + usage.cache_write.unwrap_or(0);
        }
        *days[i].get_or_insert(0u64) += total;
    }
    // Archived AGY messages were already deduplicated before aggregation.
    if agy && has_rollups {
        let mut hourly = tx.prepare(
            "SELECT time,input+cached+cacheWrite+output FROM agy_hourly WHERE time>=? AND time<=?",
        )?;
        let mut rows = hourly.query((starts[0], until))?;
        while let Some(row) = rows.next()? {
            let at = row.get::<_, i64>(0)?;
            let i = starts.partition_point(|&start| start <= at) - 1;
            *days[i].get_or_insert(0) += u64::try_from(row.get::<_, i64>(1)?)?;
        }
    }
    Ok(json!({"days":days,"version":version,"rollups":true}))
}
