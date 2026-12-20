use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::catalog::{quota_history_data, QuotaCredit, QuotaHistoryRows, QuotaWindow};

const DEFAULT_MAX_POINTS: usize = 600;
const BUCKET_MS: f64 = 300_000.0;
const HISTORY_CACHE_CAPACITY: usize = 8;

#[derive(Hash, PartialEq, Eq)]
struct HistoryCacheKey {
    file: String,
    account: String,
    signature: String,
}

struct HistoryCacheEntry {
    key: HistoryCacheKey,
    rows: Arc<OnceLock<Result<Arc<QuotaHistoryRows>, String>>>,
}

static HISTORY_CACHE: OnceLock<Mutex<Vec<HistoryCacheEntry>>> = OnceLock::new();

fn time_stamp(value: Option<SystemTime>) -> String {
    match value.and_then(|time| time.duration_since(UNIX_EPOCH).ok()) {
        Some(duration) => format!("{}.{}", duration.as_secs(), duration.subsec_nanos()),
        None => "-".to_string(),
    }
}

fn history_signature(file: &str, explicit: Option<&str>) -> Result<String, String> {
    let metadata = std::fs::metadata(file).map_err(|_| "quota history unavailable".to_string())?;
    let modified = time_stamp(metadata.modified().ok());
    let created = time_stamp(metadata.created().ok());
    Ok(format!(
        "{}:{}:{}:{}",
        metadata.len(),
        modified,
        created,
        explicit.unwrap_or("")
    ))
}

fn history_rows_cached(
    file: &str,
    account: &str,
    explicit_key: Option<&str>,
) -> Result<Arc<QuotaHistoryRows>, String> {
    let signature = history_signature(file, explicit_key)?;
    let key = HistoryCacheKey {
        file: file.to_string(),
        account: account.to_string(),
        signature,
    };
    let cache = HISTORY_CACHE.get_or_init(|| Mutex::new(Vec::new()));
    // Coalesce one revision without holding the directory lock during file IO.
    let slot = {
        let mut entries = cache
            .lock()
            .map_err(|_| "quota history cache unavailable")?;
        if let Some(entry) = entries.iter().find(|entry| entry.key == key) {
            Arc::clone(&entry.rows)
        } else {
            entries.retain(|entry| entry.key.file != key.file || entry.key.account != key.account);
            if entries.len() >= HISTORY_CACHE_CAPACITY {
                entries.remove(0);
            }
            let rows = Arc::new(OnceLock::new());
            entries.push(HistoryCacheEntry {
                key,
                rows: Arc::clone(&rows),
            });
            rows
        }
    };
    let result = slot
        .get_or_init(|| quota_history_data(file, account).map(Arc::new))
        .clone();
    if result.is_err() {
        cache
            .lock()
            .map_err(|_| "quota history cache unavailable")?
            .retain(|entry| !Arc::ptr_eq(&entry.rows, &slot));
    }
    result
}

fn local_windows(file: &str, account_key: &str, since: i64) -> Result<Vec<QuotaWindow>, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "trend unavailable")?;
    db.busy_timeout(Duration::from_millis(60))
        .map_err(|_| "trend unavailable")?;
    let mut stmt = db
        .prepare(
            "SELECT bucket AS at,name,duration_mins AS durationMins,remaining_percent AS remainingPercent \
             FROM quota_samples WHERE account_key = ? AND bucket >= ? ORDER BY bucket ASC",
        )
        .map_err(|_| "trend unavailable")?;
    let rows = stmt
        .query_map(params![account_key, since], |row| {
            Ok(QuotaWindow {
                at: row.get::<_, i64>(0)? as f64,
                name: row.get::<_, String>(1)?,
                duration_mins: row.get::<_, i64>(2)?,
                remaining_percent: row.get::<_, f64>(3)?,
            })
        })
        .map_err(|_| "trend query failed")?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "trend read failed".to_string())
}

fn decimate_indices<T>(
    rows: &[T],
    max: usize,
    series: impl Fn(&T) -> String,
    vary: impl Fn(&T) -> f64,
) -> Vec<bool> {
    if rows.len() <= max {
        return vec![true; rows.len()];
    }
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let key = series(row);
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(index);
    }
    let series_count = order.len().max(1);
    let buckets = (max / (series_count * 4)).max(1);
    let mut kept = vec![false; rows.len()];
    for key in order {
        let Some(list) = groups.get(&key) else {
            continue;
        };
        if list.len() <= buckets * 4 {
            for &index in list {
                kept[index] = true;
            }
            continue;
        }
        for at in 0..buckets {
            let from = at * list.len() / buckets;
            let to = ((at + 1) * list.len() / buckets)
                .max(from + 1)
                .min(list.len());
            let slice = &list[from..to];
            let first = slice[0];
            let last = *slice.last().unwrap_or(&first);
            let mut low = first;
            let mut high = first;
            for &index in slice {
                if vary(&rows[index]) < vary(&rows[low]) {
                    low = index;
                }
                if vary(&rows[index]) > vary(&rows[high]) {
                    high = index;
                }
            }
            for index in [first, low, high, last] {
                kept[index] = true;
            }
        }
    }
    kept
}

fn decimate_windows(rows: Vec<QuotaWindow>, max: usize) -> Vec<QuotaWindow> {
    if rows.len() <= max {
        return rows;
    }
    let kept = decimate_indices(
        &rows,
        max,
        |row| row.duration_mins.to_string(),
        |row| row.remaining_percent,
    );
    rows.into_iter()
        .zip(kept)
        .filter_map(|(row, keep)| keep.then_some(row))
        .collect()
}

fn decimate_credits(rows: Vec<QuotaCredit>, max: usize) -> Vec<QuotaCredit> {
    if rows.len() <= max {
        return rows;
    }
    let kept = decimate_indices(&rows, max, |_| "credits".to_string(), |row| row.balance);
    rows.into_iter()
        .zip(kept)
        .filter_map(|(row, keep)| keep.then_some(row))
        .collect()
}

fn trend_value(row: &QuotaWindow) -> Value {
    json!({
        "at": row.at,
        "name": row.name,
        "durationMins": row.duration_mins,
        "remainingPercent": row.remaining_percent,
    })
}

fn credit_value(row: &QuotaCredit) -> Value {
    json!({ "at": row.at, "balance": row.balance })
}

fn combined(input: &Value, history_file: Option<&str>) -> Result<Value, String> {
    let account = input
        .get("account")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or("bad account")?;
    let account_key = match input.get("accountKey") {
        Some(value) => value.as_str().ok_or("bad accountKey")?,
        None => "",
    };
    let history_key = match input.get("historyKey") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.as_str()),
        _ => return Err("bad historyKey".into()),
    };
    let since = input["since"].as_i64().ok_or("bad since")?;
    let until = match input.get("until") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64().ok_or("bad until")?),
    };
    let include_local = match input.get("includeLocal") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        _ => return Err("bad includeLocal".into()),
    };
    let max_points = match input.get("maxPoints") {
        None | Some(Value::Null) => DEFAULT_MAX_POINTS,
        Some(value) => value
            .as_u64()
            .filter(|value| *value > 0)
            .map(|value| value as usize)
            .ok_or("bad maxPoints")?,
    };
    let live_credit = match input.get("liveCredit") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let at = value
                .get("at")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
                .ok_or("bad liveCredit")?;
            let balance = value
                .get("balance")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
                .ok_or("bad liveCredit")?;
            Some(QuotaCredit { at, balance })
        }
    };
    let since_value = since as f64;
    let until_value = until.map(|value| value as f64);
    let history = history_file
        .and_then(|path| history_rows_cached(path, account, history_key).ok())
        .unwrap_or_else(|| {
            Arc::new(QuotaHistoryRows {
                windows: Vec::new(),
                credits: Vec::new(),
            })
        });
    let history_windows: Vec<QuotaWindow> = history
        .windows
        .iter()
        .filter(|row| row.at >= since_value && until_value.map_or(true, |until| row.at <= until))
        .cloned()
        .collect();
    let mut credits: Vec<QuotaCredit> = history
        .credits
        .iter()
        .filter(|row| row.at >= since_value && until_value.map_or(true, |until| row.at <= until))
        .cloned()
        .collect();
    if let Some(live) = live_credit {
        let last = credits.last().map(|row| row.at).unwrap_or(0.0);
        if live.at >= since_value && live.at > last {
            credits.push(live);
        }
    }
    let local = if include_local {
        let file = input["file"].as_str().ok_or("trend unavailable")?;
        local_windows(file, account_key, since)?
    } else {
        Vec::new()
    };
    let mut samples: HashMap<(i64, i64), QuotaWindow> = HashMap::new();
    for row in history_windows {
        samples.insert(
            ((row.at / BUCKET_MS).floor() as i64, row.duration_mins),
            row,
        );
    }
    for row in local {
        samples.insert(
            ((row.at / BUCKET_MS).floor() as i64, row.duration_mins),
            row,
        );
    }
    let mut merged: Vec<QuotaWindow> = samples.into_values().collect();
    merged.sort_by(|a, b| {
        a.at.partial_cmp(&b.at)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.duration_mins.cmp(&b.duration_mins))
    });
    let quota_trend = decimate_windows(merged, max_points);
    let credit_trend = decimate_credits(credits, max_points);
    Ok(json!({
        "quotaTrend": quota_trend.iter().map(trend_value).collect::<Vec<_>>(),
        "creditTrend": credit_trend.iter().map(credit_value).collect::<Vec<_>>(),
    }))
}

fn prepare_history(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or("missing file")?;
    let account = input
        .get("account")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or("bad account")?;
    let explicit_key = match input.get("key").or_else(|| input.get("historyKey")) {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.as_str()),
        _ => return Err("bad historyKey".into()),
    };
    history_rows_cached(file, account, explicit_key)?;
    Ok(json!({ "ok": true }))
}

// Read-only mirror of the UsageTrends `read` select. The caller filters by
// account and cutoff; the ordering and column types stay byte-for-byte the
// SQLite query the TypeScript reader used, so a successful reply (including
// a legitimate empty array) can replace the synchronous scan unchanged.
// With `historyFile` the same op merges the history file and local samples,
// applies the live credit and decimates both series before crossing IPC.
pub fn run(input: &Value) -> Result<Value, String> {
    if input.get("prepareHistory").and_then(Value::as_bool) == Some(true) {
        return prepare_history(input);
    }
    if let Some(value) = input.get("historyFile") {
        return combined(
            input,
            match value {
                Value::Null => None,
                Value::String(path) => Some(path),
                _ => return Err("bad historyFile".to_string()),
            },
        );
    }
    let file = input["file"].as_str().ok_or("missing file")?;
    let account_key = match input.get("accountKey") {
        Some(value) => value.as_str().ok_or("bad accountKey")?,
        None => "",
    };
    let since = input["since"].as_i64().ok_or("bad since")?;
    let rows = local_windows(file, account_key, since)?;
    Ok(Value::Array(rows.iter().map(trend_value).collect()))
}
