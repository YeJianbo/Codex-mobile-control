//! Read-only speed aggregations backing the console's speed views:
//! - `harness`:  `harnessSpeed(source, rows, filters)` in
//!   `local-console/src/harness-analytics.mjs` over `external-history.sqlite`
//!   (`agy` reads `agy-usage.sqlite` and deduplicates by `(model, messageId)`).
//! - `native`:   `NativeSpeedService.summary(...)` in
//!   `local-console/src/native-speed.mjs` over `native-speed.sqlite` (`items`).
//!
//! All aggregation happens here; callers never receive the raw `items` rows.

use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

const MIN_MS: f64 = 1000.0;
const JS_SAFE_INT_MAX: f64 = 9_007_199_254_740_991.0;

pub fn run(input: &Value) -> Result<Value, String> {
    let mode = input
        .get("mode")
        .and_then(Value::as_str)
        .ok_or("missing mode")?;
    match mode {
        "harness" => run_harness(input),
        "harness_batch" => run_harness_batch(input),
        "native" => run_native(input),
        other => Err(format!("invalid mode: {other}")),
    }
}

fn open_read_only(file: &str) -> Result<Connection, String> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA mmap_size=268435456")
        .map_err(|e| e.to_string())?;
    Ok(db)
}

fn required_number(input: &Value, key: &str) -> Result<f64, String> {
    input
        .get(key)
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("missing {key}"))
}

// ---------------------------------------------------------------------------
// JavaScript value semantics used by the shared speed pipeline
// ---------------------------------------------------------------------------

fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64().filter(|v| v.is_finite() && *v >= 0.0),
        _ => None,
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|v| v != 0.0 && !v.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn js_slice_utf16(s: &str, max: usize) -> String {
    if s.encode_utf16().count() <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut units = 0usize;
    for ch in s.chars() {
        let width = ch.len_utf16();
        if units + width > max {
            break;
        }
        out.push(ch);
        units += width;
    }
    out
}

fn js_string_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn js_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(js_slice_utf16(s, 300)),
        _ => None,
    }
}

fn js_divide_1000(value: &Value) -> f64 {
    match value {
        Value::Number(n) => n.as_f64().map(|v| v / 1000.0).unwrap_or(f64::NAN),
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                0.001
            } else {
                0.0
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN) / 1000.0
            }
        }
        _ => f64::NAN,
    }
}

fn normalize_tier_str(value: &str) -> Option<String> {
    if value.trim().is_empty() {
        return None;
    }
    let lowered = value.to_lowercase();
    if lowered == "fast" || lowered == "priority" {
        return Some("fast".to_string());
    }
    if lowered == "default" || lowered == "standard" {
        return Some("standard".to_string());
    }
    Some(js_slice_utf16(&lowered, 80))
}

fn normalize_tier_value(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => normalize_tier_str(s),
        _ => None,
    }
}

fn validate_speed_filter(value: &str) -> Result<(), String> {
    if js_utf16_len(value) > 500
        || !(value == "all" || value == "missing" || value.starts_with("v:"))
    {
        return Err("速度筛选值无效".to_string());
    }
    Ok(())
}

fn parse_harness_filters(filters: &Value) -> Result<(Option<String>, Option<String>), String> {
    let mut model = None;
    let mut provider = None;
    for field in ["model", "provider"] {
        if let Some(value) = filters.get(field) {
            if value.is_null() {
                continue;
            }
            let text = value.as_str().ok_or("速度筛选值无效")?;
            validate_speed_filter(text)?;
            if field == "model" {
                model = Some(text.to_string());
            } else {
                provider = Some(text.to_string());
            }
        }
    }
    Ok((model, provider))
}

fn matches_filter(value: Option<&str>, filter: Option<&str>) -> bool {
    match filter {
        None => true,
        Some(f) if f.is_empty() || f == "all" => true,
        Some(f) if f == "missing" => value.is_none(),
        Some(f) => {
            let target = match value {
                Some(v) => format!("v:{v}"),
                None => "v:null".to_string(),
            };
            f == target
        }
    }
}

fn within_value(value: Option<&Value>, duration: Option<f64>) -> Option<f64> {
    let duration = duration?;
    let value = js_number(value?)?;
    if value <= duration {
        Some(value)
    } else {
        None
    }
}

fn within_number(value: Option<f64>, duration: f64) -> Option<f64> {
    match value {
        Some(v) if v.is_finite() && v >= 0.0 && v <= duration => Some(v),
        _ => None,
    }
}

fn sql_js_number(value: ValueRef<'_>) -> Option<f64> {
    match value {
        ValueRef::Null => None,
        ValueRef::Integer(i) => Some(i as f64),
        ValueRef::Real(f) => Some(f),
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        ValueRef::Blob(_) => None,
    }
}

fn sql_js_string(value: ValueRef<'_>) -> Option<String> {
    match value {
        ValueRef::Null => None,
        ValueRef::Integer(i) => Some(i.to_string()),
        ValueRef::Real(f) => Some(js_float_string(f)),
        ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
    }
}

fn sql_text_only(value: ValueRef<'_>) -> Option<String> {
    match value {
        ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        _ => None,
    }
}

fn sql_truthy(value: ValueRef<'_>) -> bool {
    match value {
        ValueRef::Null => false,
        ValueRef::Integer(i) => i != 0,
        ValueRef::Real(f) => f != 0.0 && !f.is_nan(),
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => !bytes.is_empty(),
    }
}

fn js_float_string(value: f64) -> String {
    if value.is_finite() && value == 0.0 {
        return "0".to_string();
    }
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= JS_SAFE_INT_MAX {
        return (value as i64).to_string();
    }
    value.to_string()
}

fn js_concat_sql_value(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Null => "null".to_string(),
        ValueRef::Integer(i) => i.to_string(),
        ValueRef::Real(f) => js_float_string(f),
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
            String::from_utf8_lossy(bytes).into_owned()
        }
    }
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

fn jnum(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value == 0.0 {
        return json!(0);
    }
    if value.fract() == 0.0 && value.abs() <= JS_SAFE_INT_MAX {
        return json!(value as i64);
    }
    serde_json::Number::from_f64(value)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

fn opt_num(value: Option<f64>) -> Value {
    match value {
        Some(v) => jnum(v),
        None => Value::Null,
    }
}

fn opt_str(value: Option<&str>) -> Value {
    match value {
        Some(v) => Value::String(v.to_string()),
        None => Value::Null,
    }
}

// ---------------------------------------------------------------------------
// Harness mode
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSpeedRow {
    #[serde(default)]
    time: Value,
    #[serde(default)]
    model: Value,
    #[serde(default)]
    provider: Value,
    #[serde(default)]
    tier: Value,
    #[serde(default)]
    effort: Value,
    #[serde(default)]
    output: Value,
    #[serde(default)]
    speed_output_tokens: Value,
    #[serde(default)]
    duration_ms: Value,
    #[serde(default)]
    requests: Value,
    #[serde(default)]
    first_output_ms: Value,
    #[serde(default)]
    first_text_ms: Value,
    #[serde(default)]
    status: Value,
    #[serde(default)]
    error_code: Value,
    #[serde(default)]
    message_id: Value,
}

fn parse_raw_speed_row(data: &str) -> Result<RawSpeedRow, String> {
    let trimmed = data.trim_start();
    if !trimmed.starts_with('{') {
        return Err("invalid usage row".to_string());
    }
    serde_json::from_str::<RawSpeedRow>(data).map_err(|e| format!("invalid usage row: {e}"))
}

fn push_speed_record(
    source: &str,
    raw: &RawSpeedRow,
    records: &mut Vec<SpeedRecord>,
    pending: &mut i64,
) {
    let timestamp = js_divide_1000(&raw.time);
    let model = js_text(&raw.model);
    let provider = js_text(&raw.provider).filter(|s| !s.is_empty());
    let tier = normalize_tier_value(&raw.tier);
    let effort = js_text(&raw.effort);
    let output = js_number(&raw.output);
    let speed_tokens = js_number(&raw.speed_output_tokens).or(output);
    let recorded_duration = js_number(&raw.duration_ms);
    let request_count = js_number(&raw.requests).unwrap_or(1.0);
    let duration_ms = if request_count > 1.0 || recorded_duration == Some(0.0) {
        None
    } else {
        recorded_duration
    };
    let first_output_ms = within_value(Some(&raw.first_output_ms), duration_ms);
    let first_text_ms = within_value(Some(&raw.first_text_ms), duration_ms);
    let raw_status = js_number(&raw.status);
    let failed = js_truthy(&raw.error_code)
        || raw_status
            .map(|s| s < 200.0 || s >= 400.0)
            .unwrap_or(false);
    let error_code = js_text(&raw.error_code);
    if source == "zcode" && raw_status.is_none() && !failed {
        *pending += 1;
        return;
    }
    let status = if failed {
        Some(500.0)
    } else if source == "zcode" {
        raw_status
    } else {
        Some(200.0)
    };
    records.push(SpeedRecord {
        timestamp,
        model,
        provider,
        tier,
        effort,
        phase: None,
        output_tokens: speed_tokens,
        duration_ms,
        first_output_ms,
        first_text_ms,
        status,
        error_code,
        session: None,
        raw_tokens: None,
        start_ms: None,
        end_ms: None,
    });
}

fn build_harness_result(
    source: &str,
    filters: &Value,
    model_filter: Option<&str>,
    provider_filter: Option<&str>,
    records: &[SpeedRecord],
    pending: i64,
    row_count: usize,
    version: Option<i64>,
) -> Value {
    let stats = token_speed_stats(records, model_filter, provider_filter);
    let groups: Vec<Value> = stats
        .groups
        .iter()
        .map(|group| {
            let mut map = Map::new();
            map.insert("model".to_string(), opt_str(group.model.as_deref()));
            map.insert("provider".to_string(), opt_str(group.provider.as_deref()));
            map.insert("tier".to_string(), opt_str(group.tier.as_deref()));
            map.insert("effort".to_string(), opt_str(group.effort.as_deref()));
            map.insert("phase".to_string(), opt_str(group.phase.as_deref()));
            insert_summary(&mut map, &group.stats);
            Value::Object(map)
        })
        .collect();
    let recent: Vec<Value> = stats.recent.iter().map(recent_to_value).collect();

    let mut coverage = Map::new();
    coverage.insert("requests".to_string(), json!(stats.coverage.requests));
    coverage.insert("failed".to_string(), json!(stats.coverage.failed));
    coverage.insert("unmeasured".to_string(), json!(stats.coverage.unmeasured));
    coverage.insert("excludedTests".to_string(), json!(0));
    coverage.insert("excludedCompact".to_string(), json!(0));
    coverage.insert("pending".to_string(), json!(pending));

    let mut result = Map::new();
    result.insert("source".to_string(), json!("harness"));
    result.insert("scope".to_string(), json!("local-router-only"));
    result.insert("unit".to_string(), json!("output-token/s"));
    result.insert("definition".to_string(), json!("end-to-end"));
    result.insert("filters".to_string(), filters.clone());
    result.insert("options".to_string(), stats.options);
    let mut totals = Map::new();
    insert_summary(&mut totals, &stats.totals);
    result.insert("totals".to_string(), Value::Object(totals));
    result.insert("coverage".to_string(), Value::Object(coverage));
    result.insert("groups".to_string(), Value::Array(groups));
    result.insert("recent".to_string(), Value::Array(recent));
    result.insert("harness".to_string(), json!(source));
    result.insert(
        "version".to_string(),
        match version {
            Some(v) => json!(v),
            None => Value::Null,
        },
    );
    result.insert("meta".to_string(), json!({"rows": row_count}));
    Value::Object(result)
}

fn run_harness(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or("missing file")?;
    let source = input
        .get("source")
        .and_then(Value::as_str)
        .ok_or("missing source")?;
    let since = required_number(input, "since")?;
    let until = required_number(input, "until")?;
    let filters = match input.get("filters") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(Value::Object(_)) => input["filters"].clone(),
        Some(_) => return Err("invalid filters".to_string()),
    };
    let (model_filter, provider_filter) = parse_harness_filters(&filters)?;
    let requested_version = input.get("version").and_then(Value::as_i64);

    let agy = source == "agy";
    let mut version: Option<i64> = None;
    let mut records: Vec<SpeedRecord> = Vec::new();
    let mut row_count: usize = 0;
    let mut pending: i64 = 0;

    if Path::new(file).exists() {
        let mut db = open_read_only(file)?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        if !agy {
            let has_state: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_source_state')",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if has_state {
                version = tx
                    .query_row(
                        "SELECT version FROM usage_source_state WHERE source=?1",
                        [source],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
            }
            if let (Some(current), Some(requested)) = (version, requested_version) {
                if current == requested {
                    return Ok(json!({"version": current, "unchanged": true}));
                }
            }
        }
        stream_harness_records(
            &tx,
            source,
            agy,
            since,
            until,
            &mut records,
            &mut row_count,
            &mut pending,
        )?;
    }

    Ok(build_harness_result(
        source,
        &filters,
        model_filter.as_deref(),
        provider_filter.as_deref(),
        &records,
        pending,
        row_count,
        version,
    ))
}

fn stream_harness_records(
    tx: &Transaction<'_>,
    source: &str,
    agy: bool,
    since: f64,
    until: f64,
    records: &mut Vec<SpeedRecord>,
    row_count: &mut usize,
    pending: &mut i64,
) -> Result<(), String> {
    if agy {
        let mut stmt = tx
            .prepare("SELECT file, idx, data FROM usage WHERE time>=?1 AND time<=?2")
            .map_err(|e| e.to_string())?;
        let mut cursor = stmt.query(params![since, until]).map_err(|e| e.to_string())?;
        let mut seen: HashSet<String> = HashSet::new();
        while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
            let file_text = js_concat_sql_value(row.get_ref(0).map_err(|e| e.to_string())?);
            let idx_text = js_concat_sql_value(row.get_ref(1).map_err(|e| e.to_string())?);
            let data: Option<String> = row.get(2).map_err(|e| e.to_string())?;
            let data = data.ok_or("invalid usage row")?;
            let raw = parse_raw_speed_row(&data)?;
            let identity = if js_truthy(&raw.message_id) {
                serde_json::to_string(&Value::Array(vec![
                    raw.model.clone(),
                    raw.message_id.clone(),
                ]))
                .map_err(|e| e.to_string())?
            } else {
                format!("{file_text}:{idx_text}")
            };
            if seen.insert(identity) {
                *row_count += 1;
                push_speed_record(source, &raw, records, pending);
            }
        }
    } else {
        let mut stmt = tx
            .prepare("SELECT data FROM usage WHERE source=?1 AND time>=?2 AND time<=?3")
            .map_err(|e| e.to_string())?;
        let mut cursor = stmt
            .query(params![source, since, until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
            let data: Option<String> = row.get(0).map_err(|e| e.to_string())?;
            let data = data.ok_or("invalid usage row")?;
            let raw = parse_raw_speed_row(&data)?;
            *row_count += 1;
            push_speed_record(source, &raw, records, pending);
        }
    }
    Ok(())
}

fn run_harness_batch(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or("missing file")?;
    let sources_val = input
        .get("sources")
        .and_then(Value::as_array)
        .ok_or("missing sources")?;
    let mut sources: Vec<String> = Vec::with_capacity(sources_val.len());
    for item in sources_val {
        let s = item.as_str().ok_or("invalid source")?;
        if s == "agy" {
            return Err("batch mode does not accept agy".to_string());
        }
        sources.push(s.to_string());
    }
    let since = required_number(input, "since")?;
    let until = required_number(input, "until")?;
    let filters = match input.get("filters") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(Value::Object(_)) => input["filters"].clone(),
        Some(_) => return Err("invalid filters".to_string()),
    };
    let (model_filter, provider_filter) = parse_harness_filters(&filters)?;
    let requested_versions: HashMap<String, i64> = input
        .get("versions")
        .and_then(Value::as_object)
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_i64().map(|n| (k.clone(), n)))
                .collect()
        })
        .unwrap_or_default();

    let mut out_sources = Map::new();
    if !Path::new(file).exists() || sources.is_empty() {
        for source in &sources {
            out_sources.insert(
                source.clone(),
                build_harness_result(
                    source,
                    &filters,
                    model_filter.as_deref(),
                    provider_filter.as_deref(),
                    &[],
                    0,
                    0,
                    None,
                ),
            );
        }
        return Ok(json!({ "sources": out_sources }));
    }

    let mut db = open_read_only(file)?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let has_state: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_source_state')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut versions: HashMap<String, i64> = HashMap::new();
    if has_state {
        let mut stmt = tx
            .prepare("SELECT source, version FROM usage_source_state")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            if let (Ok(s), Ok(v)) = (row.get::<_, String>(0), row.get::<_, i64>(1)) {
                versions.insert(s, v);
            }
        }
    }

    // Separate unchanged sources so their JSON rows are skipped entirely.
    let mut buckets: HashMap<String, (Vec<SpeedRecord>, usize, i64)> = HashMap::new();
    for source in &sources {
        let current = versions.get(source).copied();
        let requested = requested_versions.get(source).copied();
        if let (Some(cur), Some(req)) = (current, requested) {
            if cur == req {
                out_sources.insert(source.clone(), json!({"version": cur, "unchanged": true}));
                continue;
            }
        }
        buckets.insert(source.clone(), (Vec::new(), 0, 0));
    }

    if !buckets.is_empty() {
        let mut stmt = tx
            .prepare("SELECT source, data FROM usage WHERE time>=?1 AND time<=?2")
            .map_err(|e| e.to_string())?;
        let mut cursor = stmt.query(params![since, until]).map_err(|e| e.to_string())?;
        while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
            let src_ref = row.get_ref(0).map_err(|e| e.to_string())?;
            let src = match src_ref {
                ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
                    Ok(s) => s,
                    Err(_) => continue,
                },
                _ => continue,
            };
            let Some((records, row_count, pending)) = buckets.get_mut(src) else {
                continue;
            };
            let data: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            let data = data.ok_or("invalid usage row")?;
            let raw = parse_raw_speed_row(&data)?;
            *row_count += 1;
            push_speed_record(src, &raw, records, pending);
        }
    }

    for source in &sources {
        if let Some((records, row_count, pending)) = buckets.remove(source) {
            out_sources.insert(
                source.clone(),
                build_harness_result(
                    source,
                    &filters,
                    model_filter.as_deref(),
                    provider_filter.as_deref(),
                    &records,
                    pending,
                    row_count,
                    versions.get(source).copied(),
                ),
            );
        }
    }

    Ok(json!({ "sources": out_sources }))
}

// ---------------------------------------------------------------------------
// Native mode
// ---------------------------------------------------------------------------

fn run_native(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or("missing file")?;
    let since = required_number(input, "since")?;
    let until = required_number(input, "until")?;
    let cutoff = match input.get("cutoff") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or("invalid cutoff")?,
        ),
    };
    let compact = input.get("compact").and_then(Value::as_bool).unwrap_or(false);
    // `filters.model || 'all'` in NativeSpeedService.summary.
    let model_filter = match input.get("model") {
        None | Some(Value::Null) => "all".to_string(),
        Some(Value::Bool(false)) => "all".to_string(),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => "all".to_string(),
        Some(Value::String(s)) if s.is_empty() => "all".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("速度筛选值无效".to_string()),
    };
    validate_speed_filter(&model_filter)?;

    let mut db = open_read_only(file)?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let records = read_native_records(&tx, since, until)?;
    let titles = if compact {
        HashMap::new()
    } else {
        load_session_titles(&tx)?
    };

    let stats = token_speed_stats(&records, Some(&model_filter), None);

    if compact {
        let groups: Vec<Value> = stats
            .groups
            .iter()
            .map(|group| {
                json!({
                    "model": opt_str(group.model.as_deref()),
                    "provider": opt_str(group.provider.as_deref()),
                    "outputTokens": jnum(group.stats.output_tokens),
                    "durationMs": jnum(group.stats.duration_ms),
                })
            })
            .collect();
        return Ok(json!({"groups": groups}));
    }

    let mut groups = stats.groups;
    attach_native_sessions(&mut groups, &records, &stats.measured, &titles);
    let model_groups = build_model_groups(&groups);

    let recent: Vec<Value> = stats
        .recent
        .iter()
        .filter(|row| match cutoff {
            Some(cutoff) => row.timestamp * 1000.0 >= cutoff,
            None => true,
        })
        .map(recent_to_value)
        .collect();

    let mut coverage = Map::new();
    coverage.insert("requests".to_string(), json!(stats.coverage.requests));
    coverage.insert("failed".to_string(), json!(stats.coverage.failed));
    coverage.insert("unmeasured".to_string(), json!(stats.coverage.unmeasured));
    coverage.insert("excludedTests".to_string(), json!(0));
    coverage.insert("excludedCompact".to_string(), json!(0));
    coverage.insert("available".to_string(), json!(true));

    let mut filters_out = Map::new();
    filters_out.insert("model".to_string(), json!(model_filter));
    filters_out.insert("source".to_string(), json!("native"));

    let mut result = Map::new();
    result.insert("source".to_string(), json!("native"));
    result.insert("scope".to_string(), json!("codex-native-history"));
    result.insert("unit".to_string(), json!("output-token/s"));
    result.insert("definition".to_string(), json!("visible-text-estimate"));
    result.insert("encoding".to_string(), json!("o200k_base"));
    result.insert("filters".to_string(), Value::Object(filters_out));
    result.insert("options".to_string(), stats.options);
    let mut totals = Map::new();
    insert_summary(&mut totals, &stats.totals);
    result.insert("totals".to_string(), Value::Object(totals));
    result.insert("coverage".to_string(), Value::Object(coverage));
    let groups_value: Vec<Value> = groups
        .iter()
        .map(|group| {
            let mut map = Map::new();
            map.insert("model".to_string(), opt_str(group.model.as_deref()));
            map.insert("provider".to_string(), opt_str(group.provider.as_deref()));
            map.insert("tier".to_string(), opt_str(group.tier.as_deref()));
            map.insert("effort".to_string(), opt_str(group.effort.as_deref()));
            map.insert("phase".to_string(), opt_str(group.phase.as_deref()));
            insert_summary(&mut map, &group.stats);
            map.insert(
                "sessions".to_string(),
                Value::Array(group.sessions.iter().map(session_to_value).collect()),
            );
            map.insert("sessionCount".to_string(), json!(group.session_count));
            Value::Object(map)
        })
        .collect();
    result.insert("groups".to_string(), Value::Array(groups_value));
    result.insert("recent".to_string(), Value::Array(recent));
    result.insert("modelGroups".to_string(), Value::Array(model_groups));
    Ok(Value::Object(result))
}

fn read_native_records(
    tx: &Transaction<'_>,
    since: f64,
    until: f64,
) -> Result<Vec<SpeedRecord>, String> {
    let mut stmt = tx
        .prepare(
            "SELECT session,model,start_ms,end_ms,tokens,reason,tier,effort,phase FROM items \
             WHERE COALESCE(end_ms,start_ms)>=?1 AND COALESCE(end_ms,start_ms)<=?2 \
             AND COALESCE(phase,'')<>'reasoning'",
        )
        .map_err(|e| e.to_string())?;
    let mut cursor = stmt.query(params![since, until]).map_err(|e| e.to_string())?;
    let mut records = Vec::new();
    while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
        let session = sql_js_string(row.get_ref(0).map_err(|e| e.to_string())?);
        let raw_model = sql_js_string(row.get_ref(1).map_err(|e| e.to_string())?);
        let start_ms = sql_js_number(row.get_ref(2).map_err(|e| e.to_string())?);
        let end_ms = sql_js_number(row.get_ref(3).map_err(|e| e.to_string())?);
        let tokens = sql_js_number(row.get_ref(4).map_err(|e| e.to_string())?);
        let reason_ref = row.get_ref(5).map_err(|e| e.to_string())?;
        let reason_truthy = sql_truthy(reason_ref);
        let tier = sql_text_only(row.get_ref(6).map_err(|e| e.to_string())?)
            .as_deref()
            .and_then(normalize_tier_str);
        let effort = sql_js_string(row.get_ref(7).map_err(|e| e.to_string())?);
        let phase = sql_js_string(row.get_ref(8).map_err(|e| e.to_string())?);

        let timestamp = {
            let chosen = match end_ms {
                Some(end) if end != 0.0 => Some(end),
                _ => start_ms,
            };
            match chosen {
                Some(ms) => ms / 1000.0,
                None => 0.0,
            }
        };
        let output_tokens = if reason_truthy { None } else { tokens };
        let duration_ms = if reason_truthy {
            None
        } else {
            let diff = end_ms.unwrap_or(0.0) - start_ms.unwrap_or(0.0);
            if diff >= MIN_MS {
                Some(diff)
            } else {
                None
            }
        };
        let (provider, model) = split_native_model(raw_model.as_deref());
        records.push(SpeedRecord {
            timestamp,
            model,
            provider,
            tier,
            effort,
            phase,
            output_tokens,
            duration_ms,
            first_output_ms: None,
            first_text_ms: None,
            status: Some(200.0),
            error_code: None,
            session,
            raw_tokens: tokens,
            start_ms,
            end_ms,
        });
    }
    Ok(records)
}

fn split_native_model(raw: Option<&str>) -> (Option<String>, Option<String>) {
    let raw = raw.unwrap_or("");
    match raw.find("::") {
        Some(at) => {
            let vendor = &raw[..at];
            let model = &raw[at + 2..];
            (
                if vendor.is_empty() {
                    None
                } else {
                    Some(vendor.to_string())
                },
                if model.is_empty() {
                    None
                } else {
                    Some(model.to_string())
                },
            )
        }
        None => (
            None,
            if raw.is_empty() {
                None
            } else {
                Some(raw.to_string())
            },
        ),
    }
}

fn load_session_titles(
    tx: &Transaction<'_>,
) -> Result<HashMap<String, (Option<String>, Option<String>)>, String> {
    let has_sessions: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sessions')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut titles = HashMap::new();
    if !has_sessions {
        return Ok(titles);
    }
    let mut stmt = tx
        .prepare("SELECT id,title,cwd FROM sessions")
        .map_err(|e| e.to_string())?;
    let mut cursor = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
        let id = sql_js_string(row.get_ref(0).map_err(|e| e.to_string())?);
        let title = sql_js_string(row.get_ref(1).map_err(|e| e.to_string())?);
        let cwd = sql_js_string(row.get_ref(2).map_err(|e| e.to_string())?);
        if let Some(id) = id {
            titles.insert(id, (title, cwd));
        }
    }
    Ok(titles)
}

// ---------------------------------------------------------------------------
// Shared token-speed aggregation
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct SpeedRecord {
    timestamp: f64,
    model: Option<String>,
    provider: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    phase: Option<String>,
    output_tokens: Option<f64>,
    duration_ms: Option<f64>,
    first_output_ms: Option<f64>,
    first_text_ms: Option<f64>,
    status: Option<f64>,
    error_code: Option<String>,
    // Native-mode metadata (unused for harness rows).
    session: Option<String>,
    raw_tokens: Option<f64>,
    start_ms: Option<f64>,
    end_ms: Option<f64>,
}

#[derive(Clone)]
struct SummaryStats {
    samples: usize,
    output_tokens: f64,
    duration_ms: f64,
    average_tps: Option<f64>,
    p50_tps: Option<f64>,
    p95_tps: Option<f64>,
    p50_duration_ms: Option<f64>,
    p95_duration_ms: Option<f64>,
    first_output_samples: usize,
    p50_first_output_ms: Option<f64>,
    p95_first_output_ms: Option<f64>,
    first_text_samples: usize,
    p50_first_text_ms: Option<f64>,
    p95_first_text_ms: Option<f64>,
}

struct RecentRow {
    timestamp: f64,
    model: Option<String>,
    provider: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    phase: Option<String>,
    output_tokens: f64,
    duration_ms: f64,
    first_output_ms: Option<f64>,
    first_text_ms: Option<f64>,
    end_to_end_tps: f64,
}

struct SpeedGroup {
    model: Option<String>,
    provider: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    phase: Option<String>,
    stats: SummaryStats,
    sessions: Vec<SessionRow>,
    session_count: usize,
}

#[derive(Clone)]
struct SessionRow {
    id: String,
    title: String,
    cwd: String,
    last_at: f64,
    totals: SummaryStats,
}

struct Coverage {
    requests: usize,
    failed: usize,
    unmeasured: usize,
}

struct SpeedStats {
    options: Value,
    totals: SummaryStats,
    groups: Vec<SpeedGroup>,
    recent: Vec<RecentRow>,
    coverage: Coverage,
    measured: Vec<usize>,
}

fn is_valid_number(value: Option<f64>) -> bool {
    matches!(value, Some(v) if v.is_finite() && v >= 0.0)
}

fn is_successful(record: &SpeedRecord) -> bool {
    let status_ok = record
        .status
        .map(|s| s >= 200.0 && s < 300.0)
        .unwrap_or(false);
    let error_ok = record
        .error_code
        .as_deref()
        .map(|s| s.is_empty())
        .unwrap_or(true);
    status_ok && error_ok
}

fn is_measured(record: &SpeedRecord) -> bool {
    is_valid_number(record.output_tokens)
        && record.output_tokens.unwrap_or(0.0) > 0.0
        && is_valid_number(record.duration_ms)
        && record.duration_ms.unwrap_or(0.0) > 0.0
}

fn group_key(
    model: Option<&str>,
    provider: Option<&str>,
    tier: Option<&str>,
    effort: Option<&str>,
    phase: Option<&str>,
) -> String {
    serde_json::to_string(&json!([model, provider, tier, effort, phase]))
        .unwrap_or_else(|_| format!("{model:?}|{provider:?}|{tier:?}|{effort:?}|{phase:?}"))
}

fn pair_key(model: Option<&str>, provider: Option<&str>) -> String {
    serde_json::to_string(&json!([model, provider]))
        .unwrap_or_else(|_| format!("{model:?}|{provider:?}"))
}

fn option_entries(records: &[SpeedRecord], model: bool) -> Value {
    let mut seen: HashSet<Option<String>> = HashSet::new();
    let mut values: Vec<Option<String>> = Vec::new();
    for record in records {
        let value = if model {
            record.model.clone()
        } else {
            record.provider.clone()
        };
        if seen.insert(value.clone()) {
            values.push(value);
        }
    }
    values.sort_by(|a, b| {
        let left = a.as_deref().unwrap_or("null");
        let right = b.as_deref().unwrap_or("null");
        js_string_cmp(left, right)
    });
    Value::Array(
        values
            .into_iter()
            .map(|value| match value {
                None => json!({"value": "missing", "label": "未记录"}),
                Some(text) => json!({"value": format!("v:{text}"), "label": text}),
            })
            .collect(),
    )
}

fn percentile(values: &[f64], fraction: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut ordered = values.to_vec();
    ordered.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let raw = (ordered.len() as f64 * fraction).ceil() as isize - 1;
    let index = raw.max(0) as usize;
    let index = index.min(ordered.len() - 1);
    Some(ordered[index])
}

fn summarize(records: &[SpeedRecord], indices: &[usize]) -> SummaryStats {
    let mut output_tokens = 0.0f64;
    let mut duration_ms = 0.0f64;
    let mut speeds = Vec::with_capacity(indices.len());
    let mut durations = Vec::with_capacity(indices.len());
    let mut waits = Vec::new();
    let mut text_waits = Vec::new();
    for &index in indices {
        let record = match records.get(index) {
            Some(record) => record,
            None => continue,
        };
        let tokens = record.output_tokens.unwrap_or(0.0);
        let duration = record.duration_ms.unwrap_or(0.0);
        output_tokens += tokens;
        duration_ms += duration;
        if duration > 0.0 {
            speeds.push(tokens / duration * 1000.0);
        }
        durations.push(duration);
        if let Some(wait) = within_number(record.first_output_ms, duration) {
            waits.push(wait);
        }
        if let Some(wait) = within_number(record.first_text_ms, duration) {
            text_waits.push(wait);
        }
    }
    SummaryStats {
        samples: indices.len(),
        output_tokens,
        duration_ms,
        average_tps: if duration_ms > 0.0 {
            Some(output_tokens / duration_ms * 1000.0)
        } else {
            None
        },
        p50_tps: percentile(&speeds, 0.5),
        p95_tps: percentile(&speeds, 0.95),
        p50_duration_ms: percentile(&durations, 0.5),
        p95_duration_ms: percentile(&durations, 0.95),
        first_output_samples: waits.len(),
        p50_first_output_ms: percentile(&waits, 0.5),
        p95_first_output_ms: percentile(&waits, 0.95),
        first_text_samples: text_waits.len(),
        p50_first_text_ms: percentile(&text_waits, 0.5),
        p95_first_text_ms: percentile(&text_waits, 0.95),
    }
}

fn cmp_desc(a: f64, b: f64) -> Ordering {
    let diff = b - a;
    if diff.is_nan() {
        Ordering::Equal
    } else if diff < 0.0 {
        Ordering::Less
    } else if diff > 0.0 {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

fn token_speed_stats(
    records: &[SpeedRecord],
    model_filter: Option<&str>,
    provider_filter: Option<&str>,
) -> SpeedStats {
    let options = json!({
        "model": option_entries(records, true),
        "provider": option_entries(records, false),
    });

    let matched: Vec<usize> = (0..records.len())
        .filter(|&i| {
            let record = &records[i];
            matches_filter(record.model.as_deref(), model_filter)
                && matches_filter(record.provider.as_deref(), provider_filter)
        })
        .collect();
    let successful: Vec<usize> = matched
        .iter()
        .copied()
        .filter(|&i| is_successful(&records[i]))
        .collect();
    let measured: Vec<usize> = successful
        .iter()
        .copied()
        .filter(|&i| is_measured(&records[i]))
        .collect();
    let requests = matched.len();
    let failed = requests.saturating_sub(successful.len());
    let unmeasured = successful.len().saturating_sub(measured.len());

    let mut group_order: Vec<String> = Vec::new();
    let mut group_members: HashMap<String, Vec<usize>> = HashMap::new();
    let mut group_fields: HashMap<
        String,
        (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ),
    > = HashMap::new();
    for &index in &measured {
        let record = &records[index];
        let key = group_key(
            record.model.as_deref(),
            record.provider.as_deref(),
            record.tier.as_deref(),
            record.effort.as_deref(),
            record.phase.as_deref(),
        );
        if let Some(members) = group_members.get_mut(&key) {
            members.push(index);
        } else {
            group_order.push(key.clone());
            group_fields.insert(
                key.clone(),
                (
                    record.model.clone(),
                    record.provider.clone(),
                    record.tier.clone(),
                    record.effort.clone(),
                    record.phase.clone(),
                ),
            );
            group_members.insert(key, vec![index]);
        }
    }

    let mut groups: Vec<SpeedGroup> = group_order
        .iter()
        .map(|key| {
            let members = group_members
                .get(key)
                .map(|members| members.as_slice())
                .unwrap_or(&[]);
            let (model, provider, tier, effort, phase) = group_fields
                .get(key)
                .cloned()
                .unwrap_or((None, None, None, None, None));
            let stats = summarize(records, members);
            SpeedGroup {
                model,
                provider,
                tier,
                effort,
                phase,
                stats,
                sessions: Vec::new(),
                session_count: 0,
            }
        })
        .collect();
    groups.sort_by(|a, b| {
        b.stats
            .samples
            .cmp(&a.stats.samples)
            .then_with(|| js_string_cmp(a.model.as_deref().unwrap_or(""), b.model.as_deref().unwrap_or("")))
            .then_with(|| js_string_cmp(a.provider.as_deref().unwrap_or(""), b.provider.as_deref().unwrap_or("")))
            .then_with(|| js_string_cmp(a.tier.as_deref().unwrap_or(""), b.tier.as_deref().unwrap_or("")))
            .then_with(|| js_string_cmp(a.effort.as_deref().unwrap_or(""), b.effort.as_deref().unwrap_or("")))
            .then_with(|| js_string_cmp(a.phase.as_deref().unwrap_or(""), b.phase.as_deref().unwrap_or("")))
    });

    let mut recent_indices = measured.clone();
    recent_indices.sort_by(|&a, &b| cmp_desc(records[a].timestamp, records[b].timestamp));
    let recent = recent_indices
        .into_iter()
        .take(30)
        .filter_map(|index| records.get(index).and_then(build_recent))
        .collect();

    SpeedStats {
        options,
        totals: summarize(records, &measured),
        groups,
        recent,
        coverage: Coverage {
            requests,
            failed,
            unmeasured,
        },
        measured,
    }
}

fn build_recent(record: &SpeedRecord) -> Option<RecentRow> {
    let duration = record.duration_ms?;
    let output = record.output_tokens?;
    if duration <= 0.0 {
        return None;
    }
    let first_output_ms = within_number(record.first_output_ms, duration);
    let first_text_ms = within_number(record.first_text_ms, duration);
    Some(RecentRow {
        timestamp: record.timestamp,
        model: record.model.clone(),
        provider: record.provider.clone(),
        tier: record.tier.clone(),
        effort: record.effort.clone(),
        phase: record.phase.clone(),
        output_tokens: output,
        duration_ms: duration,
        first_output_ms,
        first_text_ms,
        end_to_end_tps: output / duration * 1000.0,
    })
}

fn insert_summary(map: &mut Map<String, Value>, stats: &SummaryStats) {
    map.insert("samples".to_string(), json!(stats.samples));
    map.insert("outputTokens".to_string(), jnum(stats.output_tokens));
    map.insert("durationMs".to_string(), jnum(stats.duration_ms));
    map.insert("averageTPS".to_string(), opt_num(stats.average_tps));
    map.insert("p50TPS".to_string(), opt_num(stats.p50_tps));
    map.insert("p95TPS".to_string(), opt_num(stats.p95_tps));
    map.insert("p50DurationMs".to_string(), opt_num(stats.p50_duration_ms));
    map.insert("p95DurationMs".to_string(), opt_num(stats.p95_duration_ms));
    map.insert(
        "firstOutputSamples".to_string(),
        json!(stats.first_output_samples),
    );
    map.insert(
        "p50FirstOutputMs".to_string(),
        opt_num(stats.p50_first_output_ms),
    );
    map.insert(
        "p95FirstOutputMs".to_string(),
        opt_num(stats.p95_first_output_ms),
    );
    map.insert(
        "firstTextSamples".to_string(),
        json!(stats.first_text_samples),
    );
    map.insert(
        "p50FirstTextMs".to_string(),
        opt_num(stats.p50_first_text_ms),
    );
    map.insert(
        "p95FirstTextMs".to_string(),
        opt_num(stats.p95_first_text_ms),
    );
}

fn recent_to_value(row: &RecentRow) -> Value {
    let mut map = Map::new();
    map.insert("timestamp".to_string(), jnum(row.timestamp));
    map.insert("model".to_string(), opt_str(row.model.as_deref()));
    map.insert("provider".to_string(), opt_str(row.provider.as_deref()));
    map.insert("tier".to_string(), opt_str(row.tier.as_deref()));
    map.insert("effort".to_string(), opt_str(row.effort.as_deref()));
    map.insert("phase".to_string(), opt_str(row.phase.as_deref()));
    map.insert("outputTokens".to_string(), jnum(row.output_tokens));
    map.insert("durationMs".to_string(), jnum(row.duration_ms));
    map.insert("firstOutputMs".to_string(), opt_num(row.first_output_ms));
    map.insert("firstTextMs".to_string(), opt_num(row.first_text_ms));
    map.insert("endToEndTPS".to_string(), jnum(row.end_to_end_tps));
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// Native session and model-group details
// ---------------------------------------------------------------------------

struct SessionItem {
    timestamp: f64,
    output_tokens: f64,
    duration_ms: f64,
}

struct SessionAcc {
    id: String,
    items: Vec<SessionItem>,
}

fn attach_native_sessions(
    groups: &mut [SpeedGroup],
    records: &[SpeedRecord],
    measured: &[usize],
    titles: &HashMap<String, (Option<String>, Option<String>)>,
) {
    let mut grouped: HashMap<String, Vec<SessionAcc>> = HashMap::new();
    for &index in measured {
        let record = match records.get(index) {
            Some(record) => record,
            None => continue,
        };
        let key = group_key(
            record.model.as_deref(),
            record.provider.as_deref(),
            record.tier.as_deref(),
            record.effort.as_deref(),
            record.phase.as_deref(),
        );
        let id = record.session.clone().unwrap_or_default();
        let end = record.end_ms.unwrap_or(0.0);
        let start = record.start_ms.unwrap_or(0.0);
        let item = SessionItem {
            timestamp: end / 1000.0,
            output_tokens: record.raw_tokens.unwrap_or(0.0),
            duration_ms: end - start,
        };
        let list = grouped.entry(key).or_default();
        if let Some(acc) = list.iter_mut().find(|acc| acc.id == id) {
            acc.items.push(item);
        } else {
            list.push(SessionAcc {
                id,
                items: vec![item],
            });
        }
    }
    for group in groups.iter_mut() {
        let key = group_key(
            group.model.as_deref(),
            group.provider.as_deref(),
            group.tier.as_deref(),
            group.effort.as_deref(),
            group.phase.as_deref(),
        );
        let accs = grouped.get(&key).map(|list| list.as_slice()).unwrap_or(&[]);
        let mut sessions: Vec<SessionRow> = accs
            .iter()
            .map(|acc| {
                let (title_opt, cwd_opt) = titles
                    .get(&acc.id)
                    .cloned()
                    .unwrap_or((None, None));
                let title = match title_opt {
                    Some(title) if !title.is_empty() => title,
                    _ => format!("会话 {}", js_slice_utf16(&acc.id, 8)),
                };
                let cwd = cwd_opt.unwrap_or_default();
                let last_at = acc
                    .items
                    .iter()
                    .fold(0.0f64, |at, item| at.max(item.timestamp));
                let totals = session_totals(&acc.items);
                SessionRow {
                    id: acc.id.clone(),
                    title,
                    cwd,
                    last_at,
                    totals,
                }
            })
            .collect();
        sessions.sort_by(|a, b| cmp_desc(a.last_at, b.last_at));
        group.session_count = sessions.len();
        group.sessions = sessions;
    }
}

fn session_totals(items: &[SessionItem]) -> SummaryStats {
    let mut output_tokens = 0.0f64;
    let mut duration_ms = 0.0f64;
    let mut speeds = Vec::with_capacity(items.len());
    let mut durations = Vec::with_capacity(items.len());
    for item in items {
        output_tokens += item.output_tokens;
        duration_ms += item.duration_ms;
        if item.duration_ms > 0.0 {
            speeds.push(item.output_tokens / item.duration_ms * 1000.0);
        }
        durations.push(item.duration_ms);
    }
    SummaryStats {
        samples: items.len(),
        output_tokens,
        duration_ms,
        average_tps: if duration_ms > 0.0 {
            Some(output_tokens / duration_ms * 1000.0)
        } else {
            None
        },
        p50_tps: percentile(&speeds, 0.5),
        p95_tps: percentile(&speeds, 0.95),
        p50_duration_ms: percentile(&durations, 0.5),
        p95_duration_ms: percentile(&durations, 0.95),
        first_output_samples: 0,
        p50_first_output_ms: None,
        p95_first_output_ms: None,
        first_text_samples: 0,
        p50_first_text_ms: None,
        p95_first_text_ms: None,
    }
}

struct ModelVariant {
    tier: Option<String>,
    effort: Option<String>,
    phase: Option<String>,
    samples: usize,
    average_tps: Option<f64>,
    p50_tps: Option<f64>,
}

struct ModelGroup {
    model: Option<String>,
    provider: Option<String>,
    samples: usize,
    output_tokens: f64,
    duration_ms: f64,
    sessions: Vec<SessionRow>,
    variants: Vec<ModelVariant>,
    session_count: usize,
    average_tps: Option<f64>,
    p50_tps: Option<f64>,
}

fn build_model_groups(groups: &[SpeedGroup]) -> Vec<Value> {
    let mut index_by_key: HashMap<String, usize> = HashMap::new();
    let mut model_groups: Vec<ModelGroup> = Vec::new();
    for group in groups {
        let key = pair_key(group.model.as_deref(), group.provider.as_deref());
        let index = match index_by_key.get(&key) {
            Some(&index) => index,
            None => {
                let index = model_groups.len();
                index_by_key.insert(key, index);
                model_groups.push(ModelGroup {
                    model: group.model.clone(),
                    provider: group.provider.clone(),
                    samples: 0,
                    output_tokens: 0.0,
                    duration_ms: 0.0,
                    sessions: Vec::new(),
                    variants: Vec::new(),
                    session_count: 0,
                    average_tps: None,
                    p50_tps: None,
                });
                index
            }
        };
        let row = &mut model_groups[index];
        row.samples = row.samples.saturating_add(group.stats.samples);
        row.output_tokens += group.stats.output_tokens;
        row.duration_ms += group.stats.duration_ms;
        row.sessions.extend(group.sessions.iter().cloned());
        row.variants.push(ModelVariant {
            tier: group.tier.clone(),
            effort: group.effort.clone(),
            phase: group.phase.clone(),
            samples: group.stats.samples,
            average_tps: group.stats.average_tps,
            p50_tps: group.stats.p50_tps,
        });
    }

    for row in model_groups.iter_mut() {
        row.sessions.sort_by(|a, b| cmp_desc(a.last_at, b.last_at));
        let mut seen: HashSet<String> = HashSet::new();
        row.sessions.retain(|session| seen.insert(session.id.clone()));
        row.session_count = row.sessions.len();
        row.average_tps = if row.duration_ms > 0.0 {
            Some(row.output_tokens / row.duration_ms * 1000.0)
        } else {
            None
        };
        let per_session: Vec<f64> = row
            .sessions
            .iter()
            .filter_map(|session| session.totals.average_tps)
            .filter(|value| value.is_finite())
            .collect();
        row.p50_tps = percentile(&per_session, 0.5);
    }
    model_groups.sort_by(|a, b| cmp_desc(a.output_tokens, b.output_tokens));

    model_groups
        .into_iter()
        .map(|row| {
            let mut map = Map::new();
            map.insert("model".to_string(), opt_str(row.model.as_deref()));
            map.insert("provider".to_string(), opt_str(row.provider.as_deref()));
            map.insert("samples".to_string(), json!(row.samples));
            map.insert("outputTokens".to_string(), jnum(row.output_tokens));
            map.insert("durationMs".to_string(), jnum(row.duration_ms));
            map.insert("sessionCount".to_string(), json!(row.session_count));
            map.insert(
                "sessions".to_string(),
                Value::Array(row.sessions.iter().map(session_to_value).collect()),
            );
            map.insert(
                "variants".to_string(),
                Value::Array(
                    row.variants
                        .iter()
                        .map(|variant| {
                            json!({
                                "tier": opt_str(variant.tier.as_deref()),
                                "effort": opt_str(variant.effort.as_deref()),
                                "phase": opt_str(variant.phase.as_deref()),
                                "samples": variant.samples,
                                "averageTPS": opt_num(variant.average_tps),
                                "p50TPS": opt_num(variant.p50_tps),
                            })
                        })
                        .collect(),
                ),
            );
            map.insert("averageTPS".to_string(), opt_num(row.average_tps));
            map.insert("p50TPS".to_string(), opt_num(row.p50_tps));
            Value::Object(map)
        })
        .collect()
}

fn session_to_value(session: &SessionRow) -> Value {
    let mut map = Map::new();
    map.insert("id".to_string(), json!(session.id));
    map.insert("title".to_string(), json!(session.title));
    map.insert("cwd".to_string(), json!(session.cwd));
    map.insert("lastAt".to_string(), jnum(session.last_at));
    insert_summary(&mut map, &session.totals);
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDb {
        path: PathBuf,
    }

    impl TempDb {
        fn new(tag: &str) -> Result<Self, String> {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let seq = SEQ.fetch_add(1, AtomicOrdering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "cmc-external-usage-speed-{}-{}-{}-{}.sqlite",
                tag,
                std::process::id(),
                nanos,
                seq
            ));
            Ok(Self { path })
        }

        fn path_str(&self) -> Result<&str, String> {
            self.path
                .to_str()
                .ok_or_else(|| "non-unicode temp path".to_string())
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
            for suffix in ["-wal", "-shm"] {
                let mut sibling = self.path.as_os_str().to_os_string();
                sibling.push(suffix);
                let _ = fs::remove_file(PathBuf::from(sibling));
            }
        }
    }

    fn create_external_history(
        db: &TempDb,
        rows: &[(&str, f64, Value)],
        version: Option<(&str, i64)>,
    ) -> Result<(), String> {
        let conn = Connection::open(&db.path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE usage(source TEXT,time REAL,data TEXT);\
             CREATE TABLE usage_source_state(source TEXT PRIMARY KEY,version INTEGER NOT NULL);",
        )
        .map_err(|e| e.to_string())?;
        for (source, time, data) in rows {
            conn.execute(
                "INSERT INTO usage(source,time,data) VALUES(?1,?2,?3)",
                params![source, time, data.to_string()],
            )
            .map_err(|e| e.to_string())?;
        }
        if let Some((source, value)) = version {
            conn.execute(
                "INSERT INTO usage_source_state(source,version) VALUES(?1,?2)",
                params![source, value],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn zrow(usage_id: &str, output: f64, duration: f64, status: f64) -> Value {
        json!({
            "usageId": usage_id,
            "model": "z-model",
            "provider": "p1",
            "tier": "priority",
            "effort": "high",
            "time": 10_000.0,
            "output": output,
            "durationMs": duration,
            "firstOutputMs": 100.0,
            "firstTextMs": 200.0,
            "status": status
        })
    }

    #[test]
    fn harness_version_short_circuit_and_aggregation() -> Result<(), String> {
        let db = TempDb::new("harness")?;
        let mut z2_row = zrow("z2", 60.0, 1000.0, 200.0);
        z2_row["time"] = json!(12_000.0);
        let mut failed_row = zrow("z3", 90.0, 1500.0, 404.0);
        failed_row["model"] = json!("z-other");
        failed_row["provider"] = json!("p2");
        let mut aggregate_row = zrow("z4", 50.0, 2000.0, 200.0);
        aggregate_row["requests"] = json!(2);
        aggregate_row["model"] = json!("z-other");
        let mut pending_row = zrow("z5", 80.0, 1000.0, 200.0);
        pending_row.as_object_mut().map(|map| map.remove("status"));
        pending_row["model"] = json!("z-pending");
        let fixture = vec![
            ("zcode", 10_000.0, zrow("z1", 100.0, 2000.0, 200.0)),
            ("zcode", 12_000.0, z2_row),
            ("zcode", 13_000.0, failed_row),
            ("zcode", 14_000.0, aggregate_row),
            ("zcode", 15_000.0, pending_row),
            ("zcode", 30_000.0, zrow("z-outside", 999.0, 1000.0, 200.0)),
        ];
        create_external_history(&db, &fixture, Some(("zcode", 7)))?;

        let base = json!({
            "mode": "harness",
            "file": db.path_str()?,
            "source": "zcode",
            "since": 0.0,
            "until": 20_000.0,
            "filters": {"model": "v:z-model"}
        });
        let mut unchanged_input = base.clone();
        unchanged_input["version"] = json!(7);
        let unchanged = run(&unchanged_input)?;
        assert_eq!(unchanged, json!({"version": 7, "unchanged": true}));

        let result = run(&base)?;
        assert_eq!(result["version"], json!(7));
        assert_eq!(result["meta"]["rows"], json!(5));
        assert_eq!(result["source"], json!("harness"));
        assert_eq!(result["harness"], json!("zcode"));
        assert_eq!(result["scope"], json!("local-router-only"));
        assert_eq!(result["unit"], json!("output-token/s"));
        assert_eq!(result["definition"], json!("end-to-end"));
        assert_eq!(result["filters"], json!({"model": "v:z-model"}));
        assert_eq!(result["totals"]["samples"], json!(2));
        assert_eq!(result["totals"]["outputTokens"], json!(160));
        assert_eq!(result["totals"]["durationMs"], json!(3000));
        let average = result["totals"]["averageTPS"]
            .as_f64()
            .ok_or("averageTPS missing")?;
        assert!((average - 160.0 / 3000.0 * 1000.0).abs() < 1e-9);
        assert_eq!(result["totals"]["firstOutputSamples"], json!(2));
        assert_eq!(result["totals"]["p50FirstOutputMs"], json!(100));
        assert_eq!(result["totals"]["firstTextSamples"], json!(2));
        assert_eq!(result["totals"]["p95FirstTextMs"], json!(200));
        assert_eq!(result["coverage"]["requests"], json!(2));
        assert_eq!(result["coverage"]["failed"], json!(0));
        assert_eq!(result["coverage"]["unmeasured"], json!(0));
        assert_eq!(result["coverage"]["excludedTests"], json!(0));
        assert_eq!(result["coverage"]["excludedCompact"], json!(0));
        assert_eq!(result["coverage"]["pending"], json!(1));
        assert_eq!(result["groups"].as_array().map(|v| v.len()), Some(1));
        assert_eq!(result["groups"][0]["model"], json!("z-model"));
        assert_eq!(result["groups"][0]["provider"], json!("p1"));
        assert_eq!(result["groups"][0]["tier"], json!("fast"));
        assert_eq!(result["groups"][0]["effort"], json!("high"));
        assert_eq!(result["groups"][0]["phase"], Value::Null);
        assert_eq!(result["groups"][0]["samples"], json!(2));
        assert_eq!(result["groups"][0]["p50TPS"].as_f64().map(|v| (v * 1000.0).round()), Some(50_000.0));
        assert_eq!(result["groups"][0]["p95TPS"].as_f64().map(|v| (v * 1000.0).round()), Some(60_000.0));
        assert_eq!(result["groups"][0]["p50DurationMs"], json!(1000));
        assert_eq!(result["groups"][0]["p95DurationMs"], json!(2000));
        let option_models = result["options"]["model"]
            .as_array()
            .ok_or("model options missing")?;
        let values: Vec<&str> = option_models
            .iter()
            .filter_map(|item| item["value"].as_str())
            .collect();
        assert_eq!(values, vec!["v:z-model", "v:z-other"]);
        assert_eq!(result["recent"].as_array().map(|v| v.len()), Some(2));
        assert_eq!(result["recent"][0]["timestamp"], json!(12));
        assert_eq!(result["recent"][1]["timestamp"], json!(10));

        // No filter -> failed rows appear as 500 and aggregate/requestless rows
        // become unmeasured; zcode pending is still skipped.
        let all = run(&json!({
            "mode": "harness",
            "file": db.path_str()?,
            "source": "zcode",
            "since": 0.0,
            "until": 20_000.0,
            "filters": {}
        }))?;
        assert_eq!(all["version"], json!(7));
        assert_eq!(all["coverage"]["requests"], json!(4));
        assert_eq!(all["coverage"]["failed"], json!(1));
        assert_eq!(all["coverage"]["unmeasured"], json!(1));
        assert_eq!(all["coverage"]["pending"], json!(1));
        assert_eq!(all["totals"]["samples"], json!(2));
        let group_count = all["groups"]
            .as_array()
            .map(|groups| groups.len())
            .unwrap_or(0);
        assert_eq!(group_count, 1);

        // Invalid filters are rejected before reading rows.
        let invalid = run(&json!({
            "mode": "harness",
            "file": db.path_str()?,
            "source": "zcode",
            "since": 0.0,
            "until": 20_000.0,
            "filters": {"model": "z-model"}
        }));
        assert!(invalid.is_err());

        // Stale version is not short-circuited.
        let stale = run(&json!({
            "mode": "harness",
            "file": db.path_str()?,
            "source": "zcode",
            "since": 0.0,
            "until": 20_000.0,
            "filters": {},
            "version": 3
        }))?;
        assert_eq!(stale["version"], json!(7));
        Ok(())
    }

    #[test]
    fn harness_agy_deduplicates_by_model_and_message_id() -> Result<(), String> {
        let db = TempDb::new("agy")?;
        let conn = Connection::open(&db.path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE usage(file TEXT,idx INTEGER,time REAL,data TEXT);\
             CREATE TABLE usage_source_state(source TEXT PRIMARY KEY,version INTEGER NOT NULL);",
        )
        .map_err(|e| e.to_string())?;
        let first = json!({
            "model": "gemini-x", "messageId": "m1", "time": 5000.0,
            "output": 100.0, "durationMs": 2000.0, "status": 200
        });
        let duplicate = first.clone();
        let no_id = json!({
            "model": "gemini-x", "time": 6000.0,
            "output": 50.0, "durationMs": 1000.0, "status": 200
        });
        let no_id_dup_idx = no_id.clone();
        let mut no_id_second = no_id.clone();
        no_id_second["output"] = json!(70.0);
        for (file, idx, data) in [
            ("a.db", 1, first),
            ("b.db", 2, duplicate),
            ("a.db", 3, no_id),
            ("a.db", 3, no_id_dup_idx),
            ("a.db", 4, no_id_second),
        ] {
            conn.execute(
                "INSERT INTO usage(file,idx,time,data) VALUES(?1,?2,?3,?4)",
                params![file, idx, if idx == 3 { 6000.0 } else { 5000.0 },
                    data.to_string()],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "INSERT INTO usage_source_state(source,version) VALUES('agy',9)",
            [],
        )
        .map_err(|e| e.to_string())?;
        drop(conn);

        let result = run(&json!({
            "mode": "harness",
            "file": db.path_str()?,
            "source": "agy",
            "since": 0.0,
            "until": 10_000.0,
            "filters": {},
            "version": 9
        }))?;
        assert_eq!(result["version"], Value::Null);
        assert_eq!(result["meta"]["rows"], json!(3));
        assert_eq!(result["totals"]["samples"], json!(3));
        assert_eq!(result["totals"]["outputTokens"], json!(220));
        assert_eq!(result["coverage"]["requests"], json!(3));
        assert_eq!(result["groups"][0]["outputTokens"], json!(220));
        Ok(())
    }

    #[test]
    fn harness_missing_file_returns_empty_stats() -> Result<(), String> {
        let db = TempDb::new("missing")?;
        let result = run(&json!({
            "mode": "harness",
            "file": db.path_str()?,
            "source": "claude",
            "since": 0.0,
            "until": 10_000.0,
            "filters": {}
        }))?;
        assert_eq!(result["version"], Value::Null);
        assert_eq!(result["meta"]["rows"], json!(0));
        assert_eq!(result["totals"]["samples"], json!(0));
        assert_eq!(result["totals"]["averageTPS"], Value::Null);
        assert_eq!(result["groups"].as_array().map(|v| v.len()), Some(0));
        assert_eq!(result["recent"].as_array().map(|v| v.len()), Some(0));
        assert_eq!(result["options"]["model"].as_array().map(|v| v.len()), Some(0));
        Ok(())
    }

    fn create_native_db(db: &TempDb) -> Result<(), String> {
        let conn = Connection::open(&db.path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE items(session TEXT,item TEXT,turn_id TEXT,model TEXT,start_ms INTEGER,end_ms INTEGER,tokens INTEGER,characters INTEGER,reason TEXT,tier TEXT,effort TEXT,phase TEXT,PRIMARY KEY(session,item));\
             CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,provider TEXT);",
        )
        .map_err(|e| e.to_string())?;
        let insert = "INSERT INTO items(session,item,turn_id,model,start_ms,end_ms,tokens,characters,reason,tier,effort,phase) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)";
        let rows: [(&str, &str, &str, &str, f64, f64, f64, Option<&str>, Option<&str>, Option<&str>, Option<&str>); 8] = [
            ("s1", "i1", "t1", "local_hash::deepseek-v4.1-flash", 1000.0, 3000.0, 100.0, None, Some("high"), Some("high"), None),
            ("s2", "i2", "t2", "deepseek-v4.1-flash", 4000.0, 5000.0, 60.0, None, Some("priority"), Some("high"), None),
            ("s3", "i3", "t3", "deepseek-v4.1-flash", 6000.0, 9000.0, 40.0, None, Some("fast"), Some("max"), Some("commentary")),
            ("s1", "i4", "t4", "other-model", 1000.0, 3000.0, 200.0, None, None, None, None),
            ("s4", "i5", "t5", "deepseek-v4.1-flash", 1000.0, 3000.0, 100.0, Some("empty-text"), None, None, None),
            ("s5", "i6", "t6", "deepseek-v4.1-flash", 1000.0, 1500.0, 10.0, None, None, None, None),
            ("s6", "i7", "t7", "deepseek-v4.1-flash", 1000.0, 5000.0, 500.0, None, None, None, Some("reasoning")),
            ("s7", "i8", "t8", "deepseek-v4.1-flash", 50_000.0, 52_000.0, 80.0, None, None, None, None),
        ];
        for (session, item, turn, model, start, end, tokens, reason, tier, effort, phase) in rows {
            conn.execute(
                insert,
                params![
                    session, item, turn, model, start, end, tokens,
                    tokens * 4.0, reason, tier, effort, phase
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "INSERT INTO sessions(id,title,cwd,provider) VALUES('s1','First Session','C:/work','codex'),('s2',NULL,'','codex')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[test]
    fn native_compact_groups_and_filters() -> Result<(), String> {
        let db = TempDb::new("native-compact")?;
        create_native_db(&db)?;
        let compact = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0,
            "model": "all",
            "compact": true
        }))?;
        let groups = compact
            .as_object()
            .ok_or("compact result not object")?
            .get("groups")
            .and_then(Value::as_array)
            .ok_or("compact groups missing")?;
        assert_eq!(compact.as_object().map(|m| m.len()), Some(1));
        assert_eq!(groups.len(), 4);
        assert_eq!(groups[0]["model"], json!("deepseek-v4.1-flash"));
        assert_eq!(groups[0]["provider"], json!("local_hash"));
        assert_eq!(groups[0]["outputTokens"], json!(100));
        assert_eq!(groups[0]["durationMs"], json!(2000));
        assert_eq!(groups[0].as_object().map(|m| m.len()), Some(4));
        assert_eq!(groups[1]["provider"], Value::Null);
        assert_eq!(groups[1]["outputTokens"], json!(60));
        assert_eq!(groups[1]["durationMs"], json!(1000));
        assert_eq!(groups[2]["outputTokens"], json!(40));
        assert_eq!(groups[2]["durationMs"], json!(3000));
        assert_eq!(groups[3]["model"], json!("other-model"));
        assert_eq!(groups[3]["outputTokens"], json!(200));
        assert_eq!(groups[3]["durationMs"], json!(2000));

        let filtered = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0,
            "model": "v:deepseek-v4.1-flash",
            "compact": true
        }))?;
        let filtered_groups = filtered["groups"].as_array().ok_or("groups")?;
        assert_eq!(filtered_groups.len(), 3);
        assert_eq!(filtered_groups[0]["outputTokens"], json!(100));
        assert_eq!(filtered_groups[1]["outputTokens"], json!(60));
        assert_eq!(filtered_groups[2]["outputTokens"], json!(40));

        let missing = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0,
            "model": "missing",
            "compact": true
        }))?;
        assert_eq!(missing["groups"].as_array().map(|v| v.len()), Some(0));

        let invalid = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0,
            "model": "deepseek-v4.1-flash",
            "compact": true
        }));
        assert!(invalid.is_err());
        Ok(())
    }

    #[test]
    fn native_full_summary_sessions_model_groups_and_cutoff() -> Result<(), String> {
        let db = TempDb::new("native-full")?;
        create_native_db(&db)?;
        let result = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0,
            "cutoff": 4000.0,
            "model": "all",
            "compact": false
        }))?;
        assert_eq!(result["source"], json!("native"));
        assert_eq!(result["scope"], json!("codex-native-history"));
        assert_eq!(result["encoding"], json!("o200k_base"));
        assert_eq!(result["definition"], json!("visible-text-estimate"));
        assert_eq!(result["filters"], json!({"model": "all", "source": "native"}));
        assert_eq!(result["coverage"]["requests"], json!(6));
        assert_eq!(result["coverage"]["failed"], json!(0));
        assert_eq!(result["coverage"]["unmeasured"], json!(2));
        assert_eq!(result["coverage"]["available"], json!(true));
        assert_eq!(result["totals"]["samples"], json!(4));
        assert_eq!(result["totals"]["outputTokens"], json!(400));
        assert_eq!(result["totals"]["durationMs"], json!(8000));

        let groups = result["groups"].as_array().ok_or("groups missing")?;
        assert_eq!(groups.len(), 4);
        assert_eq!(groups[0]["provider"], json!("local_hash"));
        assert_eq!(groups[0]["tier"], json!("high"));
        assert_eq!(groups[0]["sessionCount"], json!(1));
        let first_sessions = groups[0]["sessions"].as_array().ok_or("sessions")?;
        assert_eq!(first_sessions.len(), 1);
        assert_eq!(first_sessions[0]["id"], json!("s1"));
        assert_eq!(first_sessions[0]["title"], json!("First Session"));
        assert_eq!(first_sessions[0]["cwd"], json!("C:/work"));
        assert_eq!(first_sessions[0]["lastAt"], json!(3));
        assert_eq!(first_sessions[0]["averageTPS"], json!(50));

        assert_eq!(groups[1]["provider"], Value::Null);
        assert_eq!(groups[1]["tier"], json!("fast"));
        assert_eq!(groups[1]["sessionCount"], json!(1));
        let second_sessions = groups[1]["sessions"].as_array().ok_or("sessions")?;
        assert_eq!(second_sessions[0]["id"], json!("s2"));
        assert_eq!(second_sessions[0]["title"], json!("会话 s2"));
        assert_eq!(second_sessions[0]["cwd"], json!(""));

        assert_eq!(groups[2]["phase"], json!("commentary"));
        assert_eq!(groups[2]["effort"], json!("max"));
        let third_sessions = groups[2]["sessions"].as_array().ok_or("sessions")?;
        assert_eq!(third_sessions[0]["id"], json!("s3"));
        assert_eq!(third_sessions[0]["lastAt"], json!(9));

        assert_eq!(groups[3]["model"], json!("other-model"));
        assert_eq!(groups[3]["samples"], json!(1));
        assert_eq!(groups[3]["outputTokens"], json!(200));

        let model_groups = result["modelGroups"]
            .as_array()
            .ok_or("modelGroups missing")?;
        assert_eq!(model_groups.len(), 3);
        assert_eq!(model_groups[0]["model"], json!("other-model"));
        assert_eq!(model_groups[0]["outputTokens"], json!(200));
        assert_eq!(model_groups[0]["samples"], json!(1));
        assert_eq!(model_groups[1]["model"], json!("deepseek-v4.1-flash"));
        assert_eq!(model_groups[1]["provider"], json!("local_hash"));
        assert_eq!(model_groups[1]["outputTokens"], json!(100));
        assert_eq!(model_groups[2]["model"], json!("deepseek-v4.1-flash"));
        assert_eq!(model_groups[2]["provider"], Value::Null);
        assert_eq!(model_groups[2]["samples"], json!(2));
        assert_eq!(model_groups[2]["outputTokens"], json!(100));
        assert_eq!(model_groups[2]["durationMs"], json!(4000));
        assert_eq!(model_groups[2]["sessionCount"], json!(2));
        assert_eq!(model_groups[2]["variants"].as_array().map(|v| v.len()), Some(2));
        let mg_sessions = model_groups[2]["sessions"].as_array().ok_or("mg sessions")?;
        assert_eq!(mg_sessions.len(), 2);
        assert_eq!(mg_sessions[0]["id"], json!("s3"));
        assert_eq!(mg_sessions[1]["id"], json!("s2"));
        assert_eq!(result["recent"].as_array().map(|v| v.len()), Some(2));
        assert_eq!(result["recent"][0]["timestamp"], json!(9));
        assert_eq!(result["recent"][1]["timestamp"], json!(5));
        Ok(())
    }

    #[test]
    fn native_empty_items_table_and_missing_sessions() -> Result<(), String> {
        let db = TempDb::new("native-empty")?;
        let conn = Connection::open(&db.path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE items(session TEXT,item TEXT,turn_id TEXT,model TEXT,start_ms INTEGER,end_ms INTEGER,tokens INTEGER,characters INTEGER,reason TEXT,tier TEXT,effort TEXT,phase TEXT);",
        )
        .map_err(|e| e.to_string())?;
        drop(conn);

        let compact = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0,
            "compact": true
        }))?;
        assert_eq!(compact, json!({"groups": []}));

        let full = run(&json!({
            "mode": "native",
            "file": db.path_str()?,
            "since": 0.0,
            "until": 10_000.0
        }))?;
        assert_eq!(full["filters"], json!({"model": "all", "source": "native"}));
        assert_eq!(full["totals"]["samples"], json!(0));
        assert_eq!(full["totals"]["averageTPS"], Value::Null);
        assert_eq!(full["groups"].as_array().map(|v| v.len()), Some(0));
        assert_eq!(full["modelGroups"].as_array().map(|v| v.len()), Some(0));
        assert_eq!(full["recent"].as_array().map(|v| v.len()), Some(0));
        Ok(())
    }
}
