//! Model catalog and quota-history scans.
//!
//! Protocol (see `modelCatalog.ts` / `usage.ts`):
//! - op `catalog`, input without `account`: `{"file": "<catalog .json path>"}`.
//!   Output is the array of entries whose `visibility` is `"list"`, trimmed to
//!   the fields the TypeScript mapping reads (`slug`, `display_name`,
//!   reasoning levels/efforts, context/output sizes, modalities). This serves
//!   both the desktop catalog and the local relay catalog; entry mapping,
//!   provider detection and merging stay in TypeScript. IO, parse and shape
//!   errors are returned to the caller.
//! - op `quota`, input with `account`: `{"file": "<quota-history .jsonl>",
//!   "account": "<account id>"}`. Output mirrors `QuotaHistory.load` exactly:
//!   `{windows: [{at, name, durationMins, remainingPercent}], credits:
//!   [{at, balance}]}` for that one account only. The caller keeps its stat
//!   caching and day-range filtering. A scanned file with no matching rows
//!   yields empty arrays, not an error.

use serde_json::{json, Map, Value};

// Installation hints only. The host still resolves the command at launch.
// Preserve PATH order within each lookup and bound concurrent filesystem IO.
pub fn cli_paths(input: &Value) -> Result<Value, String> {
    let dirs = input["dirs"]
        .as_array()
        .filter(|v| v.len() <= 256)
        .ok_or("bad PATH")?;
    let names = input["names"]
        .as_array()
        .filter(|v| v.len() <= 32)
        .ok_or("bad names")?;
    let extensions = input["extensions"]
        .as_array()
        .filter(|v| v.len() <= 5)
        .ok_or("bad extensions")?;
    let dirs = dirs
        .iter()
        .map(|v| {
            v.as_str()
                .map(std::path::Path::new)
                .filter(|p| p.is_absolute())
                .ok_or("bad directory")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let extensions = extensions
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|ext| matches!(*ext, ".exe" | ".bat" | ".cmd" | ".js" | ".cjs"))
                .ok_or("bad extension")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let names = names
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 64
                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
                .ok_or("bad command")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let locate = |name: &str| {
        let files: Vec<_> = extensions
            .iter()
            .filter(|ext| name == "zcode" || !ext.ends_with("js"))
            .map(|ext| format!("{name}{ext}"))
            .collect();
        for dir in &dirs {
            for file in &files {
                let candidate = dir.join(file);
                if candidate.is_file() {
                    return candidate.to_str().map(str::to_owned);
                }
            }
        }
        None
    };
    let mut result = Map::new();
    std::thread::scope(|scope| {
        let jobs: Vec<_> = names
            .chunks(names.len().div_ceil(4).max(1))
            .map(|chunk| {
                scope.spawn(|| {
                    chunk
                        .iter()
                        .map(|name| (name.to_string(), json!(locate(name))))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for job in jobs {
            result.extend(job.join().map_err(|_| "CLI lookup failed")?);
        }
        Ok::<_, String>(())
    })?;
    // Optional standard-install batch: [{id, path}] -> {id: path|null}.
    // The caller still validates a returned file before launching it.
    // Without `installs` the reply keeps the legacy flat name->path map.
    let Some(installs) = input.get("installs") else {
        return Ok(Value::Object(result));
    };
    let installs = installs
        .as_array()
        .filter(|v| v.len() <= 64)
        .ok_or("bad installs")?;
    let installs: Vec<(&str, &str, &std::path::Path)> = installs
        .iter()
        .map(|entry| {
            let id = entry["id"]
                .as_str()
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 64
                        && s.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || b == b':' || b == b'-' || b == b'_'
                        })
                })
                .ok_or("bad install id")?;
            let path = entry["path"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 4096)
                .ok_or("bad install path")?;
            Ok((id, path, std::path::Path::new(path)))
        })
        .collect::<Result<_, &str>>()?;
    // A handful of fixed local candidates: serial stats on this thread,
    // no second worker batch. This is only an existence hint for the
    // caller's selection; the launched file still passes the caller's
    // own validity check (absolute path, extension, stat) before use.
    let mut found = Map::new();
    for (id, path, candidate) in &installs {
        let hit = candidate.is_absolute() && candidate.is_file();
        found.insert(id.to_string(), json!(hit.then_some(*path)));
    }
    Ok(json!({"hits": Value::Object(result), "installs": Value::Object(found)}))
}

/// Mirror of the TypeScript `number()` helper: a finite, non-negative number.
fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}

/// Mirror of `creditBalance` for the fields `QuotaHistory.load` consumes:
/// the numeric balance (a numeric string counts, as `Number(raw)` does) and
/// the `unlimited` flag. Returns `None` exactly where TS returns `null`.
fn credit_balance(value: &Value) -> Option<(Option<f64>, bool)> {
    if !value.is_object() {
        return None;
    }
    let balance = match value.get("balance") {
        Some(n @ Value::Number(_)) => number(n),
        Some(Value::String(s)) if !s.trim().is_empty() => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite() && *n >= 0.0),
        _ => None,
    };
    let unlimited = matches!(value.get("unlimited"), Some(Value::Bool(true)));
    Some((balance, unlimited))
}

const CATALOG_KEYS: &[&str] = &[
    "visibility",
    "slug",
    "display_name",
    "default_reasoning_level",
    "context_window",
    "contextWindow",
    "max_output_tokens",
    "maxOutputTokens",
    "input_modalities",
    "inputModalities",
];

fn catalog_entry(entry: &Map<String, Value>) -> Value {
    let mut kept = Map::new();
    for key in CATALOG_KEYS {
        if let Some(value) = entry.get(*key) {
            kept.insert((*key).to_string(), value.clone());
        }
    }
    if let Some(levels) = entry.get("supported_reasoning_levels") {
        // The TypeScript mapping reads only each level's `effort`.
        let levels = match levels {
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .map(|item| match item {
                        Value::Object(level) => {
                            let mut trimmed = Map::new();
                            if let Some(effort) = level.get("effort") {
                                trimmed.insert("effort".to_string(), effort.clone());
                            }
                            Value::Object(trimmed)
                        }
                        other => other.clone(),
                    })
                    .collect(),
            ),
            other => other.clone(),
        };
        kept.insert("supported_reasoning_levels".to_string(), levels);
    }
    Value::Object(kept)
}

fn catalog_entries(file: &str) -> Result<Value, String> {
    let bytes = std::fs::read(file).map_err(|e| format!("catalog: read {file}: {e}"))?;
    let root: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("catalog: parse {file}: {e}"))?;
    let models = root
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| "catalog: models must be an array".to_string())?;
    let mut kept = Vec::new();
    for entry in models {
        match entry {
            Value::Object(map) => {
                if map.get("visibility").and_then(Value::as_str) == Some("list") {
                    kept.push(catalog_entry(map));
                }
            }
            // Reject a corrupt catalog instead of returning a partial list.
            Value::Null => return Err("catalog: model entry must be an object".to_string()),
            _ => {}
        }
    }
    Ok(Value::Array(kept))
}

#[derive(Clone, Debug)]
pub struct QuotaWindow {
    pub at: f64,
    pub name: String,
    pub duration_mins: i64,
    pub remaining_percent: f64,
}

#[derive(Clone, Debug)]
pub struct QuotaCredit {
    pub at: f64,
    pub balance: f64,
}

pub struct QuotaHistoryRows {
    pub windows: Vec<QuotaWindow>,
    pub credits: Vec<QuotaCredit>,
}

pub fn quota_history_data(file: &str, account: &str) -> Result<QuotaHistoryRows, String> {
    let content = std::fs::read_to_string(file).map_err(|e| format!("quota: read {file}: {e}"))?;
    let suffix = format!("::{account}");
    let mut windows = Vec::new();
    let mut credits = Vec::new();
    for line in content.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let entry: Value = match serde_json::from_str(line) {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let Some(account_key) = entry.get("accountKey").and_then(Value::as_str) else {
            continue;
        };
        if account_key != account && !account_key.ends_with(&suffix) {
            continue;
        }
        let at = match entry.get("timestamp") {
            Some(Value::Number(n)) => n.as_f64(),
            Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
            _ => None,
        }
        .map(|timestamp| timestamp * 1000.0)
        .filter(|at| at.is_finite());
        let Some(at) = at else { continue };
        if let Some(credits_value) = entry.get("credits") {
            if let Some((Some(balance), unlimited)) = credit_balance(credits_value) {
                if !unlimited {
                    credits.push(QuotaCredit { at, balance });
                }
            }
        }
        for (key, duration_mins) in [
            ("primaryUsedPercent", 300_i64),
            ("secondaryUsedPercent", 10080_i64),
        ] {
            if let Some(used) = entry.get(key).and_then(number) {
                if used <= 100.0 {
                    windows.push(QuotaWindow {
                        at,
                        name: "Codex".to_string(),
                        duration_mins,
                        remaining_percent: 100.0 - used,
                    });
                }
            }
        }
    }
    Ok(QuotaHistoryRows { windows, credits })
}

fn quota_history(file: &str, account: &str) -> Result<Value, String> {
    let rows = quota_history_data(file, account)?;
    let windows: Vec<Value> = rows
        .windows
        .into_iter()
        .map(|row| {
            json!({
                "at": row.at,
                "name": row.name,
                "durationMins": row.duration_mins,
                "remainingPercent": row.remaining_percent,
            })
        })
        .collect();
    let credits: Vec<Value> = rows
        .credits
        .into_iter()
        .map(|row| json!({ "at": row.at, "balance": row.balance }))
        .collect();
    Ok(json!({ "windows": windows, "credits": credits }))
}

pub fn run(input: &serde_json::Value) -> Result<serde_json::Value, String> {
    // The presence of `account` selects the quota scan; without it the same
    // `file` input is a model catalog read.
    if let Some(account) = input.get("account") {
        let account = account
            .as_str()
            .filter(|account| !account.is_empty())
            .ok_or_else(|| "quota: input.account must be a non-empty string".to_string())?;
        let file = input
            .get("file")
            .and_then(Value::as_str)
            .filter(|file| !file.is_empty())
            .ok_or_else(|| "quota: input.file must be a non-empty string".to_string())?;
        return quota_history(file, account);
    }
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(|| "catalog: input.file must be a non-empty string".to_string())?;
    catalog_entries(file)
}
