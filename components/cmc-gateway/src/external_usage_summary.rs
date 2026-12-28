use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const PRICE_DATE: &str = "2026-12-07";
const ECNU_PRICE_SOURCE: &str = "https://developer.ecnu.edu.cn/vitepress/llm/limit.html";
const DEEPSEEK_PRICE_SOURCE: &str = "https://api-docs.deepseek.com/quick_start/pricing/";
const DEEPSEEK_HOLIDAY_SOURCE: &str =
    "https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html";
const QWEN_PRICE_SOURCE: &str = "https://www.qwencloud.com/models/qwen3.8-flash";
const GLM_PRICE_SOURCE: &str = "https://docs.z.ai/guides/overview/pricing";

const SAFE_INT_MAX: f64 = 9_007_199_254_740_991.0;
const VALID_SOURCES: [&str; 8] = [
    "claude", "grok", "zcode", "pi", "research", "deepseek", "hermes", "opencode",
];

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct RawRow {
    time: Option<f64>,
    model: Option<String>,
    provider: Option<String>,
    billing_mode: Option<String>,
    session_id: Option<IdVal>,
    input: Option<f64>,
    output: Option<f64>,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
    reasoning: Option<f64>,
    requests: Option<f64>,
    turns: Option<f64>,
    sessions: Option<f64>,
    day_sessions: Option<f64>,
    daily: Option<bool>,
    daily_cost: Option<DailyCost>,
    has_glm: Option<bool>,
    partial_usage: Option<bool>,
    cost: Option<RawCost>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(untagged)]
enum IdVal {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
    Other(Value),
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct RawCost {
    basis: Option<String>,
    usd: Option<f64>,
    credits: Option<f64>,
    currency: Option<String>,
    window: Option<String>,
    free: Option<bool>,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct DailyCost {
    usd: Option<f64>,
    actual_usd: Option<f64>,
    estimated_usd: Option<f64>,
    credits: Option<f64>,
    peak_credits: Option<f64>,
    off_peak_credits: Option<f64>,
    priced_records: Option<f64>,
    free_records: Option<f64>,
    credit_records: Option<f64>,
    actual_records: Option<f64>,
    estimated_records: Option<f64>,
    included_records: Option<f64>,
    unpriced_records: Option<f64>,
    partial_records: Option<f64>,
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or("missing file")?;
    let source = input
        .get("source")
        .and_then(Value::as_str)
        .ok_or("missing source")?;
    if !VALID_SOURCES.contains(&source) {
        return Err("invalid source".into());
    }
    let range = input
        .get("range")
        .and_then(Value::as_str)
        .ok_or("missing range")?;
    let since = input
        .get("since")
        .and_then(Value::as_i64)
        .ok_or("missing since")?;
    let until = input
        .get("until")
        .and_then(Value::as_i64)
        .ok_or("missing until")?;
    let buckets = TimeBuckets::from_input(input)?;
    let coverage = input
        .get("coverage")
        .cloned()
        .unwrap_or_else(|| json!({"available": true, "historyOnly": true}));

    let mut db =
        Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA mmap_size=268435456")
        .map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;

    let has_state: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_source_state')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let version: Option<i64> = if has_state {
        tx.query_row(
            "SELECT version FROM usage_source_state WHERE source=?1",
            [source],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    } else {
        None
    };
    if let (Some(db_version), Some(requested)) = (version, input.get("version").and_then(Value::as_i64)) {
        if db_version == requested {
            return Ok(json!({"version": db_version, "unchanged": true}));
        }
    }

    let mut usage_rows: Vec<RawRow> = Vec::new();
    let mut usage_row_count: i64 = 0;
    {
        let mut stmt = tx
            .prepare("SELECT time, data FROM usage WHERE source=?1 AND time>=?2 AND time<=?3")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![source, since, until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            usage_row_count += 1;
            let data: String = row.get(1).map_err(|e| e.to_string())?;
            let parsed: RawRow =
                serde_json::from_str(&data).map_err(|e| format!("invalid usage row: {e}"))?;
            usage_rows.push(parsed);
        }
    }

    let has_daily: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_daily')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut daily_rows: Vec<RawRow> = Vec::new();
    let mut daily_row_count: i64 = 0;
    if has_daily {
        let mut stmt = tx
            .prepare("SELECT time, data FROM usage_daily WHERE source=?1 AND time>=?2 AND time<=?3")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![source, since, until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            daily_row_count += 1;
            let data: String = row.get(1).map_err(|e| e.to_string())?;
            let parsed: RawRow =
                serde_json::from_str(&data).map_err(|e| format!("invalid usage_daily row: {e}"))?;
            daily_rows.push(parsed);
        }
    }

    // The SQL queries deliberately have no ORDER BY. Sort the parsed records in
    // memory by their JSON timestamp to keep first-seen ordering close to the
    // JS reader without asking SQLite for a TEMP B-TREE.
    usage_rows.sort_by(cmp_row_time);
    daily_rows.sort_by(cmp_row_time);

    let rows = usage_rows.iter().chain(daily_rows.iter());
    let simple = source == "claude" || source == "grok";
    let mut output = if simple {
        aggregate_simple(source, range, since, until, &buckets, rows, coverage, version)?
    } else {
        aggregate_harness(source, range, since, until, &buckets, rows, coverage, version)?
    };
    if let Value::Object(map) = &mut output {
        map.insert(
            "meta".into(),
            json!({"usageRows": usage_row_count, "dailyRows": daily_row_count}),
        );
    }
    Ok(output)
}

fn cmp_row_time(a: &RawRow, b: &RawRow) -> std::cmp::Ordering {
    match (a.time, b.time) {
        (Some(x), Some(y)) => x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    }
}

// ---------------------------------------------------------------------------
// Local-day / local-hour buckets
// ---------------------------------------------------------------------------

struct TimeBuckets {
    day_starts: Vec<i64>,
    local_dates: Vec<String>,
    hour_mode: HourMode,
}

enum HourMode {
    Explicit {
        starts: Vec<i64>,
        labels: Vec<String>,
    },
    OffsetMinutes(f64),
    DayElapsed,
}

impl TimeBuckets {
    fn from_input(input: &Value) -> Result<Self, String> {
        let day_value = input
            .get("dayStarts")
            .or_else(|| input.get("starts"))
            .ok_or("missing dayStarts")?;
        let day_starts = parse_i64_array(day_value, "dayStarts")?;
        let local_dates = parse_string_array(
            input.get("localDates").ok_or("missing localDates")?,
            "localDates",
        )?;
        if day_starts.is_empty() || day_starts.len() != local_dates.len() {
            return Err("invalid day boundaries".into());
        }
        if day_starts.windows(2).any(|w| w[1] <= w[0]) {
            return Err("invalid day boundaries".into());
        }
        let hour_mode = if let Some(hour_starts_value) = input.get("hourStarts") {
            let starts = parse_i64_array(hour_starts_value, "hourStarts")?;
            let labels = parse_string_array(
                input.get("hourLabels").ok_or("missing hourLabels")?,
                "hourLabels",
            )?;
            if starts.is_empty() || starts.len() != labels.len() {
                return Err("invalid hour boundaries".into());
            }
            if starts.windows(2).any(|w| w[1] <= w[0]) {
                return Err("invalid hour boundaries".into());
            }
            HourMode::Explicit { starts, labels }
        } else if input.get("hourLabels").is_some() {
            return Err("hourLabels requires hourStarts".into());
        } else if let Some(offset) = input
            .get("hourOffsetMinutes")
            .or_else(|| input.get("hourOffset"))
            .and_then(Value::as_f64)
        {
            if !offset.is_finite() {
                return Err("invalid hourOffsetMinutes".into());
            }
            HourMode::OffsetMinutes(offset)
        } else {
            HourMode::DayElapsed
        };
        Ok(Self {
            day_starts,
            local_dates,
            hour_mode,
        })
    }

    fn bucket(&self, ms: i64) -> Result<(String, String), String> {
        let day_pos = self.day_starts.partition_point(|&start| start <= ms);
        if day_pos == 0 {
            return Err(format!("row time {ms} is before the first day boundary"));
        }
        let date = self.local_dates[day_pos - 1].clone();
        let hour = match &self.hour_mode {
            HourMode::Explicit { starts, labels } => {
                let pos = starts.partition_point(|&start| start <= ms);
                if pos == 0 {
                    return Err(format!("row time {ms} is before the first hour boundary"));
                }
                labels[pos - 1].clone()
            }
            HourMode::OffsetMinutes(offset) => {
                let shifted = ms + (*offset * 60_000.0) as i64;
                let (year, month, day, hour) = utc_ymdh(shifted);
                return Ok((
                    format!("{year:04}-{month:02}-{day:02}"),
                    format!("{year:04}-{month:02}-{day:02}T{hour:02}"),
                ));
            }
            HourMode::DayElapsed => {
                let elapsed = ms - self.day_starts[day_pos - 1];
                let hour = ((elapsed as f64) / 3_600_000.0).floor().clamp(0.0, 23.0) as i64;
                format!("{date}T{hour:02}")
            }
        };
        Ok((date, hour))
    }
}

fn parse_i64_array(value: &Value, name: &str) -> Result<Vec<i64>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| format!("invalid {name}"))?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(
            item.as_i64()
                .ok_or_else(|| format!("invalid {name}"))?,
        );
    }
    Ok(out)
}

fn parse_string_array(value: &Value, name: &str) -> Result<Vec<String>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| format!("invalid {name}"))?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(
            item.as_str()
                .ok_or_else(|| format!("invalid {name}"))?
                .to_string(),
        );
    }
    Ok(out)
}

fn row_time_ms(row: &RawRow) -> Option<i64> {
    row.time
        .filter(|v| v.is_finite() && v.abs() <= 8.64e15)
        .map(|v| v.trunc() as i64)
}

// ---------------------------------------------------------------------------
// Shared JS-compatible helpers
// ---------------------------------------------------------------------------

fn js_number(value: f64) -> Value {
    if !value.is_finite() {
        Value::Null
    } else if value == 0.0 {
        json!(0)
    } else if value.fract() == 0.0 && value.abs() <= SAFE_INT_MAX {
        json!(value as i64)
    } else {
        serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn number_value(value: Option<f64>) -> f64 {
    match value {
        Some(v) if v.is_finite() => v.max(0.0),
        _ => 0.0,
    }
}

fn count_value(value: Option<f64>) -> f64 {
    match value {
        Some(v)
            if v.is_finite()
                && v >= 0.0
                && v.fract() == 0.0
                && v <= SAFE_INT_MAX =>
        {
            v
        }
        _ => 0.0,
    }
}

fn amount(value: Option<f64>) -> Option<f64> {
    match value {
        Some(v) if v.is_finite() && v >= 0.0 => Some(v),
        _ => None,
    }
}

fn quote_model(model: Option<&str>) -> String {
    let raw = model.unwrap_or("");
    raw.rsplit("::")
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_lowercase()
}

fn alias_of(model: Option<&str>) -> String {
    let raw = model.unwrap_or("");
    raw.rsplit("::")
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_lowercase()
}

fn usage_model_key(model: Option<&str>) -> String {
    let raw = model.unwrap_or("");
    let mut key = raw
        .rsplit("::")
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if is_gemini_key(&key) {
        let trimmed = key.trim_end();
        if trimmed.ends_with(')') {
            if let Some(open) = trimmed.rfind('(') {
                let inside = &trimmed[open + 1..trimmed.len() - 1];
                if is_effort_token(inside) {
                    key = trimmed[..open].trim_end().to_string();
                }
            }
        }
        if let Some(stripped) = strip_dash_effort_suffix(&key) {
            key = stripped;
        }
        let mut out = String::with_capacity(key.len());
        let mut in_whitespace = false;
        for ch in key.chars() {
            if ch.is_whitespace() {
                if !in_whitespace {
                    out.push('-');
                    in_whitespace = true;
                }
            } else {
                out.push(ch);
                in_whitespace = false;
            }
        }
        key = out;
    }
    key
}

fn is_gemini_key(key: &str) -> bool {
    let Some(rest) = key.strip_prefix("gemini") else {
        return false;
    };
    match rest.chars().next() {
        None => true,
        Some(ch) => ch == '-' || ch.is_whitespace(),
    }
}

const EFFORT_TOKENS: [&str; 10] = [
    "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "off", "none", "disabled",
];

fn is_effort_token(value: &str) -> bool {
    EFFORT_TOKENS.contains(&value)
}

fn strip_dash_effort_suffix(key: &str) -> Option<String> {
    for token in EFFORT_TOKENS {
        if let Some(prefix) = key.strip_suffix(token) {
            if let Some(last) = prefix.chars().last() {
                if last == '-' || last == '_' || last.is_whitespace() {
                    let trimmed = &prefix[..prefix.len() - last.len_utf8()];
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

fn id_truthy(value: &IdVal) -> bool {
    match value {
        IdVal::Str(value) => !value.is_empty(),
        IdVal::Num(value) => *value != 0.0 && !value.is_nan(),
        IdVal::Bool(value) => *value,
        IdVal::Null => false,
        IdVal::Other(value) => match value {
            Value::Null => false,
            Value::Bool(value) => *value,
            Value::Number(value) => value.as_f64().map(|v| v != 0.0 && !v.is_nan()).unwrap_or(false),
            Value::String(value) => !value.is_empty(),
            _ => true,
        },
    }
}

fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value == 0.0 {
        "0".into()
    } else if value.fract() == 0.0 && value.abs() <= SAFE_INT_MAX {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

fn id_to_js_string(value: Option<&IdVal>) -> String {
    match value {
        None => "undefined".into(),
        Some(IdVal::Null) => "null".into(),
        Some(IdVal::Str(value)) => value.clone(),
        Some(IdVal::Num(value)) => js_number_to_string(*value),
        Some(IdVal::Bool(value)) => value.to_string(),
        Some(IdVal::Other(value)) => match value {
            Value::Null => "null".into(),
            Value::String(value) => value.clone(),
            other => other.to_string(),
        },
    }
}

#[derive(Hash, PartialEq, Eq, Clone, Debug)]
enum SessionKey {
    Undefined,
    Null,
    Str(String),
    Num(u64),
    Bool(bool),
    Other(String),
}

impl SessionKey {
    fn from_id(value: Option<&IdVal>) -> Self {
        match value {
            None => SessionKey::Undefined,
            Some(IdVal::Null) => SessionKey::Null,
            Some(IdVal::Str(value)) => SessionKey::Str(value.clone()),
            Some(IdVal::Num(value)) => {
                let bits = if value.is_nan() {
                    0x7ff8_0000_0000_0000
                } else if *value == 0.0 {
                    0
                } else {
                    value.to_bits()
                };
                SessionKey::Num(bits)
            }
            Some(IdVal::Bool(value)) => SessionKey::Bool(*value),
            Some(IdVal::Other(value)) => SessionKey::Other(value.to_string()),
        }
    }
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

// ---------------------------------------------------------------------------
// claude / grok aggregation (collectRecords + finish)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Default)]
struct Counts {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
    reasoning: f64,
    requests: f64,
    sessions: f64,
    turns: f64,
}

impl Counts {
    fn add_simple_all(&mut self, row: &RawRow) {
        self.input += number_value(row.input);
        self.output += number_value(row.output);
        self.cache_read += number_value(row.cache_read);
        self.cache_write += number_value(row.cache_write);
        self.reasoning += number_value(row.reasoning);
        self.requests += number_value(row.requests);
        self.sessions += number_value(row.sessions);
        self.turns += number_value(row.turns);
    }

    fn add_simple_group(&mut self, row: &RawRow) {
        self.input += number_value(row.input);
        self.output += number_value(row.output);
        self.cache_read += number_value(row.cache_read);
        self.cache_write += number_value(row.cache_write);
        self.reasoning += number_value(row.reasoning);
        self.requests += number_value(row.requests);
        self.turns += number_value(row.turns);
    }

    fn add_harness_hourly(&mut self, row: &RawRow) {
        self.input += count_value(row.input);
        self.output += count_value(row.output);
        self.cache_read += count_value(row.cache_read);
        self.cache_write += count_value(row.cache_write);
        self.reasoning += count_value(row.reasoning);
        self.requests += count_value(row.requests);
    }

    fn insert_json(&self, map: &mut Map<String, Value>, sessions: f64) {
        map.insert("input".into(), js_number(self.input));
        map.insert("output".into(), js_number(self.output));
        map.insert("cacheRead".into(), js_number(self.cache_read));
        map.insert("cacheWrite".into(), js_number(self.cache_write));
        map.insert("reasoning".into(), js_number(self.reasoning));
        map.insert("requests".into(), js_number(self.requests));
        map.insert("sessions".into(), js_number(sessions));
        map.insert("turns".into(), js_number(self.turns));
    }
}

struct SimpleGroup {
    model: String,
    counts: Counts,
    session_ids: HashSet<String>,
}

struct SimpleHourly {
    date: String,
    hour: String,
    model: Option<String>,
    counts: Counts,
}

fn aggregate_simple<'a>(
    source: &str,
    range: &str,
    since: i64,
    until: i64,
    buckets: &TimeBuckets,
    rows: impl Iterator<Item = &'a RawRow>,
    coverage: Value,
    version: Option<i64>,
) -> Result<Value, String> {
    let mut group_index: HashMap<String, usize> = HashMap::new();
    let mut groups: Vec<SimpleGroup> = Vec::new();
    let mut hourly_index: HashMap<(String, Option<String>), usize> = HashMap::new();
    let mut hourly: Vec<SimpleHourly> = Vec::new();

    for row in rows {
        let Some(ms) = row_time_ms(row) else {
            continue;
        };
        let (date, hour) = buckets.bucket(ms)?;
        let label = match row.model.as_deref() {
            Some(model) if !model.is_empty() => truncate_chars(model, 120),
            _ => "未知模型".to_string(),
        };
        let group_idx = match group_index.get(&label) {
            Some(&idx) => idx,
            None => {
                let idx = groups.len();
                group_index.insert(label.clone(), idx);
                groups.push(SimpleGroup {
                    model: label,
                    counts: Counts::default(),
                    session_ids: HashSet::new(),
                });
                idx
            }
        };
        let hourly_key = (hour.clone(), row.model.clone());
        let hourly_idx = match hourly_index.get(&hourly_key) {
            Some(&idx) => idx,
            None => {
                let idx = hourly.len();
                hourly_index.insert(hourly_key, idx);
                hourly.push(SimpleHourly {
                    date: date.clone(),
                    hour: hour.clone(),
                    model: row.model.clone(),
                    counts: Counts::default(),
                });
                idx
            }
        };

        hourly[hourly_idx].counts.add_simple_all(row);
        let group = &mut groups[group_idx];
        group.counts.add_simple_group(row);
        if row.daily.unwrap_or(false) {
            group.counts.sessions += row.sessions.unwrap_or(f64::NAN);
        }
        if let Some(session) = row.session_id.as_ref() {
            if id_truthy(session) {
                let model_part = row.model.as_deref().unwrap_or("undefined");
                let id = format!("{model_part}:{}", id_to_js_string(Some(session)));
                group.session_ids.insert(id);
            }
        }
    }

    // finish(): add unique session ids, sort by input+output+turns, sum groups.
    struct SimpleFinal {
        sort_key: f64,
        model: String,
        counts: Counts,
        sessions: f64,
    }
    let mut finalized: Vec<SimpleFinal> = groups
        .into_iter()
        .map(|group| {
            let sessions = group.counts.sessions + group.session_ids.len() as f64;
            SimpleFinal {
                sort_key: group.counts.input + group.counts.output + group.counts.turns,
                model: group.model,
                counts: group.counts,
                sessions,
            }
        })
        .collect();
    finalized.sort_by(|a, b| {
        b.sort_key
            .partial_cmp(&a.sort_key)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut totals = Counts::default();
    let mut group_values = Vec::with_capacity(finalized.len());
    for item in finalized {
        totals.input += item.counts.input;
        totals.output += item.counts.output;
        totals.cache_read += item.counts.cache_read;
        totals.cache_write += item.counts.cache_write;
        totals.reasoning += item.counts.reasoning;
        totals.requests += item.counts.requests;
        totals.sessions += item.sessions;
        totals.turns += item.counts.turns;
        let mut map = Map::new();
        map.insert("model".into(), Value::String(item.model));
        item.counts.insert_json(&mut map, item.sessions);
        group_values.push(Value::Object(map));
    }

    let mut totals_map = Map::new();
    totals.insert_json(&mut totals_map, totals.sessions);

    let mut series_values = Vec::with_capacity(hourly.len());
    for item in &hourly {
        let mut map = Map::new();
        map.insert("date".into(), Value::String(item.date.clone()));
        map.insert("hour".into(), Value::String(item.hour.clone()));
        if let Some(model) = &item.model {
            map.insert("model".into(), Value::String(model.clone()));
        }
        item.counts.insert_json(&mut map, item.counts.sessions);
        series_values.push(Value::Object(map));
    }

    Ok(json!({
        "source": source,
        "range": range,
        "since": since,
        "until": until,
        "totals": totals_map,
        "groups": group_values,
        "modelSeries": series_values,
        "coverage": coverage,
        "version": version,
    }))
}

// ---------------------------------------------------------------------------
// Harness aggregation (collectHarnessUsage + harnessSummary)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Default)]
struct CostAccum {
    usd: f64,
    actual_usd: f64,
    estimated_usd: f64,
    credits: f64,
    peak_credits: f64,
    off_peak_credits: f64,
    priced_records: f64,
    free_records: f64,
    credit_records: f64,
    actual_records: f64,
    estimated_records: f64,
    included_records: f64,
    unpriced_records: f64,
    partial_records: f64,
}

impl CostAccum {
    fn add_daily(&mut self, cost: &DailyCost) {
        self.usd += cost.usd.unwrap_or(f64::NAN);
        self.actual_usd += cost.actual_usd.unwrap_or(f64::NAN);
        self.estimated_usd += cost.estimated_usd.unwrap_or(f64::NAN);
        self.credits += cost.credits.unwrap_or(f64::NAN);
        self.peak_credits += cost.peak_credits.unwrap_or(f64::NAN);
        self.off_peak_credits += cost.off_peak_credits.unwrap_or(f64::NAN);
        self.priced_records += cost.priced_records.unwrap_or(f64::NAN);
        self.free_records += cost.free_records.unwrap_or(f64::NAN);
        self.credit_records += cost.credit_records.unwrap_or(f64::NAN);
        self.actual_records += cost.actual_records.unwrap_or(f64::NAN);
        self.estimated_records += cost.estimated_records.unwrap_or(f64::NAN);
        self.included_records += cost.included_records.unwrap_or(f64::NAN);
        self.unpriced_records += cost.unpriced_records.unwrap_or(f64::NAN);
        self.partial_records += cost.partial_records.unwrap_or(f64::NAN);
    }

    fn insert_finished_json(&self, map: &mut Map<String, Value>) {
        let usd = if (self.priced_records != 0.0 && self.usd > 0.0)
            || self.actual_records != 0.0
            || self.estimated_records != 0.0
        {
            js_number(self.usd)
        } else {
            Value::Null
        };
        map.insert("usd".into(), usd);
        map.insert(
            "actualUsd".into(),
            if self.actual_records != 0.0 {
                js_number(self.actual_usd)
            } else {
                Value::Null
            },
        );
        map.insert(
            "estimatedUsd".into(),
            if self.estimated_records != 0.0 {
                js_number(self.estimated_usd)
            } else {
                Value::Null
            },
        );
        map.insert(
            "credits".into(),
            if self.credit_records != 0.0 {
                js_number(self.credits)
            } else {
                Value::Null
            },
        );
        map.insert(
            "peakCredits".into(),
            if self.credit_records != 0.0 {
                js_number(self.peak_credits)
            } else {
                Value::Null
            },
        );
        map.insert(
            "offPeakCredits".into(),
            if self.credit_records != 0.0 {
                js_number(self.off_peak_credits)
            } else {
                Value::Null
            },
        );
        map.insert("pricedRecords".into(), js_number(self.priced_records));
        map.insert("freeRecords".into(), js_number(self.free_records));
        map.insert("creditRecords".into(), js_number(self.credit_records));
        map.insert("actualRecords".into(), js_number(self.actual_records));
        map.insert(
            "estimatedRecords".into(),
            js_number(self.estimated_records),
        );
        map.insert("includedRecords".into(), js_number(self.included_records));
        map.insert("unpricedRecords".into(), js_number(self.unpriced_records));
        map.insert("partialRecords".into(), js_number(self.partial_records));
    }
}

#[derive(Clone, Copy)]
struct CostInput<'a> {
    basis: Option<&'a str>,
    usd: Option<f64>,
    credits: Option<f64>,
    currency: Option<&'a str>,
    window: Option<&'a str>,
    free: bool,
}

fn add_cost(
    target: &mut CostAccum,
    requests: Option<f64>,
    partial_usage: bool,
    cost: Option<CostInput<'_>>,
) {
    let n = match requests {
        Some(value) if value.is_finite() && value != 0.0 => value,
        _ => 1.0,
    };
    if partial_usage {
        target.partial_records += n;
    }
    let (basis, usd, credits, currency, window, free) = match cost {
        Some(cost) => (
            cost.basis,
            cost.usd,
            cost.credits,
            cost.currency,
            cost.window,
            cost.free,
        ),
        None => (None, None, None, None, None, false),
    };
    if basis == Some("subscription_included") {
        target.included_records += n;
        return;
    }
    if let (Some(credits), Some("credits")) = (amount(credits), currency) {
        target.credits += credits;
        target.credit_records += n;
        target.priced_records += n;
        if window == Some("peak") {
            target.peak_credits += credits;
        } else {
            target.off_peak_credits += credits;
        }
        return;
    }
    let Some(usd) = amount(usd) else {
        target.unpriced_records += n;
        return;
    };
    target.usd += usd;
    target.priced_records += n;
    if usd == 0.0 && free {
        target.free_records += n;
    }
    if basis == Some("provider_reported") {
        target.actual_usd += usd;
        target.actual_records += n;
    } else {
        target.estimated_usd += usd;
        target.estimated_records += n;
    }
}

#[derive(Clone, Debug)]
struct Quote {
    usd: Option<f64>,
    credits: Option<f64>,
    currency: Option<&'static str>,
    window: Option<&'static str>,
    free: Option<bool>,
}

impl Quote {
    fn usd(usd: f64, currency: &'static str, free: Option<bool>) -> Self {
        Self {
            usd: Some(usd),
            credits: None,
            currency: Some(currency),
            window: None,
            free,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
enum BillingMode {
    Undefined,
    Null,
    Str(String),
}

#[derive(Clone)]
struct HarnessGroup {
    model: String,
    provider: Option<String>,
    billing_mode: BillingMode,
    counts: Counts,
    cost: CostAccum,
    session_ids: HashSet<String>,
}

struct HarnessHourly {
    date: String,
    hour: String,
    model: String,
    counts: Counts,
}

fn merge_provider(current: &mut Option<String>, incoming: Option<&str>) {
    let Some(provider) = incoming else {
        return;
    };
    if provider.is_empty() {
        return;
    }
    let existing = current.as_deref().unwrap_or("");
    if !existing.split('、').any(|part| part == provider) {
        *current = Some(if existing.is_empty() {
            provider.to_string()
        } else {
            format!("{existing}、{provider}")
        });
    }
}

fn merge_billing(current: &mut BillingMode, incoming: Option<&str>) {
    let incoming = match incoming {
        Some(value) => BillingMode::Str(value.to_string()),
        None => BillingMode::Undefined,
    };
    if *current != incoming {
        *current = BillingMode::Null;
    }
}

fn row_has_glm(row: &RawRow) -> bool {
    if row.daily.unwrap_or(false) {
        row.has_glm.unwrap_or(false)
    } else {
        glm_quote(row).is_some()
    }
}

fn reference_quote(row: &RawRow, source: &str) -> Option<Quote> {
    if row.daily.unwrap_or(false) || source == "opencode" {
        return None;
    }
    if let Some(quote) = ecnu_quote(row, source) {
        return Some(quote);
    }
    if let Some(quote) = deepseek_reference(row) {
        return Some(quote);
    }
    if let Some(quote) = longcat_quote(row) {
        return Some(quote);
    }
    if let Some(quote) = muse_quote(row) {
        return Some(quote);
    }
    let glm_allowed = match row.cost.as_ref() {
        None => true,
        Some(cost) => {
            cost.usd.is_none() || cost.basis.as_deref() == Some("official_reference")
        }
    };
    if glm_allowed {
        return glm_quote(row);
    }
    None
}

fn aggregate_harness<'a>(
    source: &str,
    range: &str,
    since: i64,
    until: i64,
    buckets: &TimeBuckets,
    rows: impl Iterator<Item = &'a RawRow>,
    coverage: Value,
    version: Option<i64>,
) -> Result<Value, String> {
    let mut group_index: HashMap<String, usize> = HashMap::new();
    let mut groups: Vec<HarnessGroup> = Vec::new();
    let mut hourly_index: HashMap<(String, String), usize> = HashMap::new();
    let mut hourly: Vec<HarnessHourly> = Vec::new();
    let mut total_counts = Counts::default();
    let mut total_cost = CostAccum::default();
    let mut sessions: HashSet<SessionKey> = HashSet::new();
    let mut aliases: HashSet<String> = HashSet::new();
    let mut has_glm = false;

    for row in rows {
        let Some(ms) = row_time_ms(row) else {
            continue;
        };
        let (date, hour) = buckets.bucket(ms)?;
        aliases.insert(alias_of(row.model.as_deref()));
        if row_has_glm(row) {
            has_glm = true;
        }
        let reference = reference_quote(row, source);
        let key = usage_model_key(row.model.as_deref());

        let group_idx = match group_index.get(&key) {
            Some(&idx) => idx,
            None => {
                let idx = groups.len();
                group_index.insert(key.clone(), idx);
                let billing_mode = match row.billing_mode.as_deref() {
                    Some(value) => BillingMode::Str(value.to_string()),
                    None => BillingMode::Undefined,
                };
                groups.push(HarnessGroup {
                    model: key.clone(),
                    provider: row.provider.clone(),
                    billing_mode,
                    counts: Counts::default(),
                    cost: CostAccum::default(),
                    session_ids: HashSet::new(),
                });
                idx
            }
        };
        let hourly_idx = match hourly_index.get(&(hour.clone(), key.clone())) {
            Some(&idx) => idx,
            None => {
                let idx = hourly.len();
                hourly_index.insert((hour.clone(), key.clone()), idx);
                hourly.push(HarnessHourly {
                    date: date.clone(),
                    hour: hour.clone(),
                    model: key.clone(),
                    counts: Counts::default(),
                });
                idx
            }
        };

        let group = &mut groups[group_idx];
        merge_provider(&mut group.provider, row.provider.as_deref());
        merge_billing(&mut group.billing_mode, row.billing_mode.as_deref());

        let input_count = count_value(row.input);
        group.counts.input += input_count;
        total_counts.input += input_count;
        let output_count = count_value(row.output);
        group.counts.output += output_count;
        total_counts.output += output_count;
        let cache_read_count = count_value(row.cache_read);
        group.counts.cache_read += cache_read_count;
        total_counts.cache_read += cache_read_count;
        let cache_write_count = count_value(row.cache_write);
        group.counts.cache_write += cache_write_count;
        total_counts.cache_write += cache_write_count;
        let reasoning_count = count_value(row.reasoning);
        group.counts.reasoning += reasoning_count;
        total_counts.reasoning += reasoning_count;
        let request_count = count_value(row.requests);
        group.counts.requests += request_count;
        total_counts.requests += request_count;
        let turns = count_value(row.turns);
        group.counts.turns += turns;
        total_counts.turns += turns;

        hourly[hourly_idx].counts.add_harness_hourly(row);

        if row.daily.unwrap_or(false) {
            group.counts.sessions += row.sessions.unwrap_or(f64::NAN);
            total_counts.sessions += row.day_sessions.unwrap_or(f64::NAN);
            let daily_cost = row.daily_cost.clone().unwrap_or_default();
            group.cost.add_daily(&daily_cost);
            total_cost.add_daily(&daily_cost);
        } else {
            sessions.insert(SessionKey::from_id(row.session_id.as_ref()));
            group
                .session_ids
                .insert(id_to_js_string(row.session_id.as_ref()));
            let replace_with_reference = reference.is_some()
                && !matches!(
                    row.cost.as_ref().and_then(|cost| cost.basis.as_deref()),
                    Some("provider_reported") | Some("subscription_included")
                );
            let cost_input = if replace_with_reference {
                let quote = reference.as_ref().unwrap();
                Some(CostInput {
                    basis: Some("official_reference"),
                    usd: quote.usd,
                    credits: quote.credits,
                    currency: quote.currency,
                    window: quote.window,
                    free: quote.free.unwrap_or(false),
                })
            } else {
                row.cost.as_ref().map(|cost| CostInput {
                    basis: cost.basis.as_deref(),
                    usd: cost.usd,
                    credits: cost.credits,
                    currency: cost.currency.as_deref(),
                    window: cost.window.as_deref(),
                    free: cost.free.unwrap_or(false),
                })
            };
            let partial = row.partial_usage.unwrap_or(false);
            add_cost(&mut group.cost, row.requests, partial, cost_input);
            add_cost(&mut total_cost, row.requests, partial, cost_input);
        }
    }

    let has_ecnu = aliases
        .iter()
        .any(|model| model == "ecnu-max" || model == "ecnu-plus");
    let aliases_have_deepseek = aliases.iter().any(|model| model.starts_with("deepseek"));
    let aliases_have_qwen = aliases
        .iter()
        .any(|model| model == "qwen3.8-flash" || model == "qwen3.8-flash-next");

    let mut price_sources: Vec<&str> = Vec::new();
    if source != "opencode" {
        if has_ecnu {
            price_sources.push(ECNU_PRICE_SOURCE);
        }
        if source == "deepseek" || aliases_have_deepseek {
            price_sources.push(DEEPSEEK_PRICE_SOURCE);
            price_sources.push(DEEPSEEK_HOLIDAY_SOURCE);
        }
        if aliases_have_qwen {
            price_sources.push(QWEN_PRICE_SOURCE);
        }
        if has_glm {
            price_sources.push(GLM_PRICE_SOURCE);
        }
    }
    let price_date = if has_glm {
        Some(PRICE_DATE)
    } else if !price_sources.is_empty() {
        Some(PRICE_DATE)
    } else {
        None
    };
    let currency = if has_ecnu {
        if total_cost.credit_records != 0.0
            && (total_cost.actual_records != 0.0 || total_cost.estimated_records != 0.0)
        {
            "mixed"
        } else {
            "credits"
        }
    } else {
        "USD"
    };

    let mut finalized: Vec<(f64, Map<String, Value>)> = Vec::with_capacity(groups.len());
    for group in &groups {
        let mut map = Map::new();
        map.insert("model".into(), Value::String(group.model.clone()));
        if let Some(provider) = &group.provider {
            map.insert("provider".into(), Value::String(provider.clone()));
        }
        match &group.billing_mode {
            BillingMode::Undefined => {}
            BillingMode::Null => {
                map.insert("billingMode".into(), Value::Null);
            }
            BillingMode::Str(value) => {
                map.insert("billingMode".into(), Value::String(value.clone()));
            }
        }
        let sessions = group.counts.sessions + group.session_ids.len() as f64;
        group.counts.insert_json(&mut map, sessions);
        let mut cost_map = Map::new();
        group.cost.insert_finished_json(&mut cost_map);
        map.insert("cost".into(), Value::Object(cost_map));
        map.insert(
            "usd".into(),
            if group.cost.priced_records != 0.0 {
                js_number(group.cost.usd)
            } else {
                Value::Null
            },
        );
        let sort_key = group.counts.input + group.counts.output;
        finalized.push((sort_key, map));
    }
    finalized.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let groups_value: Vec<Value> = finalized.into_iter().map(|(_, map)| Value::Object(map)).collect();

    let mut totals_map = Map::new();
    let total_sessions = total_counts.sessions + sessions.len() as f64;
    total_counts.insert_json(&mut totals_map, total_sessions);

    let mut series_values = Vec::with_capacity(hourly.len());
    for item in &hourly {
        let mut map = Map::new();
        map.insert("date".into(), Value::String(item.date.clone()));
        map.insert("hour".into(), Value::String(item.hour.clone()));
        map.insert("model".into(), Value::String(item.model.clone()));
        item.counts.insert_json(&mut map, item.counts.sessions);
        series_values.push(Value::Object(map));
    }

    let mut cost_map = Map::new();
    total_cost.insert_finished_json(&mut cost_map);
    cost_map.insert(
        "basis".into(),
        Value::String(if source == "opencode" {
            "native_recorded".into()
        } else {
            "native_and_reference".into()
        }),
    );
    cost_map.insert(
        "date".into(),
        price_date
            .map(|date| Value::String(date.to_string()))
            .unwrap_or(Value::Null),
    );
    cost_map.insert("currency".into(), Value::String(currency.to_string()));
    cost_map.insert(
        "sources".into(),
        Value::Array(
            price_sources
                .iter()
                .map(|value| Value::String((*value).to_string()))
                .collect(),
        ),
    );

    Ok(json!({
        "source": source,
        "range": range,
        "since": since,
        "until": until,
        "totals": totals_map,
        "groups": groups_value,
        "modelSeries": series_values,
        "cost": cost_map,
        "coverage": coverage,
        "version": version,
    }))
}

// ---------------------------------------------------------------------------
// Reference price quotes (mirrors harness-usage.mjs / model-prices.mjs)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Rate {
    input: f64,
    cached: f64,
    output: f64,
}

fn glm_rate(model: &str) -> Option<Rate> {
    match model {
        "glm-5.3" => Some(Rate {
            input: 1.4,
            cached: 0.26,
            output: 4.4,
        }),
        "glm-5.3-flash" => Some(Rate {
            input: 0.15,
            cached: 0.03,
            output: 0.5,
        }),
        "glm-5.3-flashx" => Some(Rate {
            input: 0.37,
            cached: 0.075,
            output: 1.25,
        }),
        _ => None,
    }
}

fn longcat_rate(model: &str) -> Option<Rate> {
    let rate = |input: f64, cached: f64, output: f64| Rate {
        input,
        cached,
        output,
    };
    match model {
        "longcat-2.5-free" => Some(rate(0.0, 0.0, 0.0)),
        "longcat-2.5-preview-free" => Some(rate(0.0, 0.0, 0.0)),
        "longcat-2.0-free" => Some(rate(0.0, 0.0, 0.0)),
        "longcat-2.5-preview" => Some(rate(0.3, 0.006, 1.2)),
        "longcat-2.0" => Some(rate(0.3, 0.006, 1.2)),
        _ => None,
    }
}

fn muse_rate(model: &str) -> Option<Rate> {
    match model {
        "muse-spark-1.1" | "muse-spark-1.2" | "muse-spark-1.3" | "muse-spark-open" => Some(Rate {
            input: 1.25,
            cached: 0.15,
            output: 4.25,
        }),
        "muse-spark-1.2-contributor" | "muse-spark-1.3-contributor" => Some(Rate {
            input: 0.1,
            cached: 0.002,
            output: 0.2,
        }),
        "muse-spark-1.2-contributor-free" | "muse-spark-1.3-contributor-free" => Some(Rate {
            input: 0.0,
            cached: 0.0,
            output: 0.0,
        }),
        "muse-ember-1.1" => Some(Rate {
            input: 0.07,
            cached: 0.002,
            output: 0.35,
        }),
        "muse-ember-1.0" => Some(Rate {
            input: 0.1,
            cached: 0.004,
            output: 0.5,
        }),
        "muse-wonder-1.0" => Some(Rate {
            input: 4.0,
            cached: 0.2,
            output: 20.0,
        }),
        _ => None,
    }
}

fn ecnu_rate(model: &str) -> Option<(f64, f64, f64)> {
    match model {
        "ecnu-max" => Some((300.0, 30.0, 1200.0)),
        "ecnu-plus" => Some((80.0, 8.0, 320.0)),
        _ => None,
    }
}

fn all_inputs_valid(row: &RawRow) -> bool {
    let valid = |value: Option<f64>| matches!(value, Some(v) if v.is_finite() && v >= 0.0);
    valid(row.input) && valid(row.cache_read.or(Some(0.0))) && valid(row.output)
}

fn glm_quote(row: &RawRow) -> Option<Quote> {
    let model = quote_model(row.model.as_deref());
    let rate = glm_rate(&model)?;
    if row.partial_usage.unwrap_or(false) || !all_inputs_valid(row) {
        return None;
    }
    let input = row.input?;
    let cache_read = row.cache_read.unwrap_or(0.0);
    if cache_read > input {
        return None;
    }
    let output = row.output?;
    let usd = ((input - cache_read) * rate.input + cache_read * rate.cached + output * rate.output)
        / 1_000_000.0;
    Some(Quote::usd(usd, "USD", None))
}

fn ecnu_quote(row: &RawRow, source: &str) -> Option<Quote> {
    let model = quote_model(row.model.as_deref());
    let (miss_rate, hit_rate, output_rate) = ecnu_rate(&model)?;
    let time = row.time.filter(|v| v.is_finite())?;
    if row.partial_usage.unwrap_or(false) {
        return None;
    }
    let input = number_value(row.input);
    let cached = number_value(row.cache_read) + number_value(row.cache_write);
    let output = number_value(row.output);
    let total = if source == "claude" || cached > input {
        input + cached
    } else {
        input
    };
    let hit = total.min(cached);
    let peak = ecnu_peak(time);
    let credits = (total - hit) * miss_rate / 1_000_000.0
        + hit * hit_rate / 1_000_000.0
        + output * output_rate / 1_000_000.0;
    let credits = credits * if peak { 2.0 } else { 1.0 };
    Some(Quote {
        usd: None,
        credits: Some(credits),
        currency: Some("credits"),
        window: Some(if peak { "peak" } else { "off_peak" }),
        free: None,
    })
}

fn strip_deepseek_version(model: &str) -> String {
    if let Some(pos) = model.rfind('-') {
        let tail = &model[pos + 1..];
        if (4..=8).contains(&tail.len()) && tail.bytes().all(|b| b.is_ascii_digit()) {
            return model[..pos].to_string();
        }
    }
    model.to_string()
}

fn deepseek_reference(row: &RawRow) -> Option<Quote> {
    let model = strip_deepseek_version(&quote_model(row.model.as_deref()));
    let flash = matches!(
        model.as_str(),
        "deepseek-flash"
            | "deepseek-v4.1-flash"
            | "deepseek-v4-flash"
            | "deepseek-v4-flash-vision-exp"
            | "ecnu-max"
    );
    let pro = model == "deepseek-v4-pro";
    if (!flash && !pro) || row.partial_usage.unwrap_or(false) {
        return None;
    }
    let time = row.time.filter(|v| v.is_finite())?;
    let ms = time.trunc() as i64;
    let (china_year, china_month, china_day, _) = utc_ymdh(ms + 8 * 3_600_000);
    let china_date = format!("{china_year:04}-{china_month:02}-{china_day:02}");
    if !china_date.starts_with("2026-") {
        return None;
    }
    let holiday = is_china_holiday(&china_date);
    let (_, _, _, utc_hour_whole, utc_minute, _, utc_day) = utc_parts(ms);
    let hour = utc_hour_whole as f64 + utc_minute as f64 / 60.0;
    let peak = !holiday
        && (1..=5).contains(&utc_day)
        && ((1.0..4.0).contains(&hour) || (6.0..10.0).contains(&hour));
    let rate = if flash {
        Rate {
            input: 0.3,
            cached: 0.006,
            output: 1.2,
        }
    } else {
        Rate {
            input: 1.32,
            cached: 0.044,
            output: 3.96,
        }
    };
    let multiplier = if peak { 1.0 } else { 0.5 };
    let input = number_value(row.input);
    let cache_read = number_value(row.cache_read);
    let miss = if cache_read > input {
        input
    } else {
        input - cache_read
    };
    let output = row.output.unwrap_or(f64::NAN);
    let usd =
        (miss * rate.input + cache_read * rate.cached + output * rate.output) * multiplier
            / 1_000_000.0;
    Some(Quote {
        usd: Some(usd),
        credits: None,
        currency: Some("USD"),
        window: Some(if peak { "peak" } else { "off_peak" }),
        free: None,
    })
}

fn longcat_quote(row: &RawRow) -> Option<Quote> {
    let model = quote_model(row.model.as_deref());
    let rate = longcat_rate(&model)?;
    if row.partial_usage.unwrap_or(false) || !all_inputs_valid(row) {
        return None;
    }
    let input = number_value(row.input);
    let hit = input.min(number_value(row.cache_read));
    let miss = input - hit;
    let output = number_value(row.output);
    let free = rate.input == 0.0 && rate.output == 0.0;
    let usd = (miss * rate.input + hit * rate.cached + output * rate.output) / 1_000_000.0;
    Some(Quote::usd(usd, "USD", Some(free)))
}

fn muse_quote(row: &RawRow) -> Option<Quote> {
    let model = quote_model(row.model.as_deref());
    let rate = muse_rate(&model)?;
    if row.partial_usage.unwrap_or(false) || !all_inputs_valid(row) {
        return None;
    }
    let input = number_value(row.input);
    let hit = input.min(number_value(row.cache_read));
    let miss = input - hit;
    let output = number_value(row.output);
    let free = rate.input == 0.0 && rate.output == 0.0;
    let usd = (miss * rate.input + hit * rate.cached + output * rate.output) / 1_000_000.0;
    Some(Quote::usd(usd, "USD", Some(free)))
}

fn is_china_holiday(date: &str) -> bool {
    if !date.starts_with("2026-") || date.len() < 10 {
        return false;
    }
    let md = &date[5..];
    const HOLIDAYS: [(&str, &str); 7] = [
        ("01-01", "01-03"),
        ("02-15", "02-23"),
        ("04-04", "04-06"),
        ("05-01", "05-05"),
        ("06-19", "06-21"),
        ("09-25", "09-27"),
        ("10-01", "10-07"),
    ];
    HOLIDAYS
        .iter()
        .any(|(from, to)| md >= *from && md <= *to)
}

fn ecnu_peak(time_ms: f64) -> bool {
    let shifted = time_ms.trunc() as i64 + 8 * 3_600_000;
    let (year, month, day, hour, _, _, weekday) = utc_parts(shifted);
    if weekday == 0 || weekday == 6 || hour < 8 {
        return false;
    }
    let date = format!("{year:04}-{month:02}-{day:02}");
    if date.as_str() >= "2026-11-30" {
        return hour < 22;
    }
    if date.as_str() >= "2026-09-30" {
        return hour < 18 && (date.as_str() < "2026-10-01" || date.as_str() > "2026-10-07");
    }
    if date.as_str() >= "2026-09-18" {
        return hour < 23;
    }
    hour < 18 && !is_china_holiday(&date)
}

// ---------------------------------------------------------------------------
// Civil time helpers (UTC / fixed-offset arithmetic without external crates)
// ---------------------------------------------------------------------------

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 }.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe.div_euclid(1460) + doe.div_euclid(36_524) - doe.div_euclid(146_096))
        .div_euclid(365);
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe.div_euclid(4) - yoe.div_euclid(100));
    let mp = (5 * doy + 2).div_euclid(153);
    let d = doy - (153 * mp + 2).div_euclid(5) + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

fn utc_parts(ms: i64) -> (i64, i64, i64, i64, i64, i64, i64) {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1000;
    let (year, month, day) = civil_from_days(days);
    let weekday = (days + 4).rem_euclid(7);
    (year, month, day, hour, minute, second, weekday)
}

fn utc_ymdh(ms: i64) -> (i64, i64, i64, i64) {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let hour = rem / 3_600_000;
    let (year, month, day) = civil_from_days(days);
    (year, month, day, hour)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_db_path() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!(
            "cmc-external-usage-summary-{}-{}-{}.sqlite",
            std::process::id(),
            nanos,
            seq
        ))
    }

    fn create_db(path: &PathBuf, with_daily: bool) {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id));
             CREATE INDEX usage_time ON usage(time);
             CREATE INDEX usage_source_page ON usage(source,time DESC,id DESC);
             CREATE TABLE usage_source_state(source TEXT PRIMARY KEY,version INTEGER NOT NULL,at INTEGER);
             CREATE TABLE IF NOT EXISTS usage_daily(source TEXT,date TEXT,model TEXT,time REAL,data TEXT,PRIMARY KEY(source,date,model));
             CREATE INDEX IF NOT EXISTS usage_daily_time ON usage_daily(source,time);",
        )
        .unwrap();
        if !with_daily {
            db.execute_batch("DROP TABLE usage_daily").unwrap();
        }
    }

    fn insert_row(db: &Connection, table: &str, source: &str, id: &str, time: i64, data: Value) {
        let text = serde_json::to_string(&data).unwrap();
        if table == "usage" {
            db.execute(
                "INSERT INTO usage(source,id,time,data) VALUES(?1,?2,?3,?4)",
                params![source, id, time as f64, text],
            )
            .unwrap();
        } else {
            let model = data["model"].as_str().unwrap_or("");
            let date = data["date"].as_str().unwrap_or("2026-01-01");
            db.execute(
                "INSERT INTO usage_daily(source,date,model,time,data) VALUES(?1,?2,?3,?4,?5)",
                params![source, date, model, time as f64, text],
            )
            .unwrap();
        }
    }

    fn base_input(file: &PathBuf, source: &str, since: i64, until: i64) -> Value {
        // Two local days with a deliberately short first day (23h) to exercise
        // DST-safe day boundaries; explicit hour labels map each hour.
        let day1 = 1_767_225_600_000i64; // arbitrary local midnight
        let day2 = day1 + 23 * 3_600_000;
        let _ = (since, until);
        json!({
            "file": file.to_string_lossy(),
            "source": source,
            "range": "week",
            "since": day1,
            "until": day2 + 23 * 3_600_000,
            "dayStarts": [day1, day2],
            "localDates": ["2026-01-01", "2026-01-02"],
            "hourStarts": [
                day1,
                day1 + 3_600_000,
                day1 + 2 * 3_600_000,
                day2,
                day2 + 3_600_000,
                day2 + 2 * 3_600_000,
                day2 + 23 * 3_600_000
            ],
            "hourLabels": [
                "2026-01-01T00",
                "2026-01-01T01",
                "2026-01-01T03",
                "2026-01-02T00",
                "2026-01-02T01",
                "2026-01-02T02",
                "2026-01-02T23"
            ]
        })
    }

    fn input_with_day_only(file: &PathBuf, source: &str, day1: i64, day2: i64) -> Value {
        json!({
            "file": file.to_string_lossy(),
            "source": source,
            "range": "week",
            "since": day1,
            "until": day2 + 23 * 3_600_000,
            "starts": [day1, day2],
            "localDates": ["2026-01-01", "2026-01-02"]
        })
    }

    #[test]
    fn version_short_circuit_reads_zero_rows() {
        let path = temp_db_path();
        create_db(&path, false);
        let db = Connection::open(&path).unwrap();
        db.execute(
            "INSERT INTO usage_source_state(source,version,at) VALUES('claude',7,1)",
            [],
        )
        .unwrap();
        let day1 = 1_767_225_600_000i64;
        let day2 = day1 + 23 * 3_600_000;
        // Invalid JSON proves the matching-version path never parses a row.
        db.execute(
            "INSERT INTO usage(source,id,time,data) VALUES('claude','bad',?1,'not-json')",
            params![day1 as f64],
        )
        .unwrap();
        drop(db);
        let mut input = input_with_day_only(&path, "claude", day1, day2);
        input["version"] = json!(7);
        let result = run(&input).unwrap();
        assert_eq!(result, json!({"version": 7, "unchanged": true}));

        input["version"] = json!(6);
        assert!(run(&input).is_err(), "stale version must attempt the row read");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn query_plans_have_no_temp_btree() {
        let path = temp_db_path();
        create_db(&path, true);
        let db = Connection::open(&path).unwrap();
        for sql in [
            "SELECT time, data FROM usage WHERE source=?1 AND time>=?2 AND time<=?3",
            "SELECT time, data FROM usage_daily WHERE source=?1 AND time>=?2 AND time<=?3",
        ] {
            let mut stmt = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let details: Vec<String> = stmt
                .query_map(params!["claude", 0i64, 100i64], |row| row.get::<_, String>(3))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            assert!(
                details.iter().all(|detail| !detail.contains("TEMP B-TREE")),
                "unexpected plan: {details:?}"
            );
            if sql.contains("FROM usage ") {
                assert!(
                    details.iter().any(|detail| detail.contains("usage_source_page")),
                    "usage query must use usage_source_page: {details:?}"
                );
            }
        }
        drop(db);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn claude_and_grok_aggregate_with_session_dedup_and_daily_rows() {
        for source in ["claude", "grok"] {
            let path = temp_db_path();
            create_db(&path, true);
            let day1 = 1_767_225_600_000i64;
            let day2 = day1 + 23 * 3_600_000;
            let db = Connection::open(&path).unwrap();
            let t1 = day1 + 10 * 60_000;
            let t2 = day1 + 3_600_000 + 5 * 60_000;
            let t3 = day2 + 2 * 3_600_000 + 5 * 60_000;
            insert_row(
                &db,
                "usage",
                source,
                "u1",
                t1,
                json!({
                    "time": t1, "model": "claude-sonnet", "sessionId": "s1",
                    "input": 100, "output": 20, "cacheRead": 5, "cacheWrite": 2,
                    "reasoning": 1, "requests": 1, "turns": 2
                }),
            );
            insert_row(
                &db,
                "usage",
                source,
                "u2",
                t2,
                json!({
                    "time": t2, "model": "claude-sonnet", "sessionId": "s1",
                    "input": 50, "output": 10, "cacheRead": 0, "cacheWrite": 0,
                    "reasoning": 0, "requests": 1, "turns": 1
                }),
            );
            insert_row(
                &db,
                "usage",
                source,
                "u3",
                t3,
                json!({
                    "time": t3, "model": "claude-sonnet", "sessionId": "s2",
                    "input": 200, "output": 30, "cacheRead": 0, "cacheWrite": 0,
                    "reasoning": 0, "requests": 1, "turns": 3
                }),
            );
            insert_row(
                &db,
                "usage",
                source,
                "u4",
                t3 + 1,
                json!({
                    "time": t3 + 1, "model": "claude-opus", "sessionId": "s1",
                    "input": 400, "output": 50, "cacheRead": 0, "cacheWrite": 0,
                    "reasoning": 0, "requests": 1, "turns": 1
                }),
            );
            insert_row(
                &db,
                "usage_daily",
                source,
                "d1",
                day1 + 2 * 3_600_000,
                json!({
                    "daily": true, "time": day1 + 2 * 3_600_000, "model": "claude-sonnet",
                    "input": 10, "output": 2, "cacheRead": 0, "cacheWrite": 0,
                    "reasoning": 0, "requests": 0, "sessions": 3, "turns": 4
                }),
            );
            drop(db);

            let input = base_input(&path, source, day1, day2);
            let result = run(&input).unwrap();
            assert_eq!(result["meta"], json!({"usageRows": 4, "dailyRows": 1}));
            assert!(result.get("cost").is_none());
            let groups = result["groups"].as_array().unwrap();
            assert_eq!(groups.len(), 2);
            // claude-opus (450) sorts before claude-sonnet (410 + turns 10 = 420? compute: 100+50+200+10=360 input, 20+10+30+2=62 output, turns 2+1+3+4=10 => 432)
            assert_eq!(groups[0]["model"], "claude-opus");
            assert_eq!(groups[1]["model"], "claude-sonnet");
            assert_eq!(groups[1]["sessions"], 5); // daily 3 + unique model:sessionId {s1,s2}
            assert_eq!(groups[1]["input"], 360);
            assert_eq!(groups[1]["output"], 62);
            assert_eq!(groups[1]["turns"], 10);
            assert_eq!(groups[0]["sessions"], 1);
            // totals.sessions = sum of per-group sessions (1 + 5).
            assert_eq!(result["totals"]["sessions"], 6);
            assert_eq!(result["totals"]["input"], 760);
            // Explicit hour mapping: t2 at +1h map to labeled hour 01, daily row at +2h maps to label 03.
            let series = result["modelSeries"].as_array().unwrap();
            let hours: Vec<(String, String)> = series
                .iter()
                .map(|item| {
                    (
                        item["hour"].as_str().unwrap().to_string(),
                        item["model"].as_str().unwrap().to_string(),
                    )
                })
                .collect();
            assert!(hours.contains(&("2026-01-01T01".into(), "claude-sonnet".into())));
            assert!(hours.contains(&("2026-01-01T03".into(), "claude-sonnet".into())));
            assert!(hours.contains(&("2026-01-02T02".into(), "claude-sonnet".into())));
            let _ = std::fs::remove_file(&path);
        }
    }

    #[test]
    fn harness_pi_aggregation_sessions_daily_accumulation_and_cost_rules() {
        let path = temp_db_path();
        create_db(&path, true);
        let day1 = 1_767_225_600_000i64;
        let day2 = day1 + 23 * 3_600_000;
        let db = Connection::open(&path).unwrap();
        let t1 = day1 + 10 * 60_000;
        let t2 = day2 + 5 * 60_000;
        insert_row(
            &db,
            "usage",
            "pi",
            "u1",
            t1,
            json!({
                "time": t1, "model": "anthropic/Claude-X", "sessionId": "s1",
                "provider": "p1", "billingMode": "api",
                "input": 100, "output": 10, "cacheRead": 5, "cacheWrite": 1,
                "reasoning": 2, "requests": 1, "turns": 2,
                "cost": {"basis": "provider_reported", "usd": 0.5}
            }),
        );
        insert_row(
            &db,
            "usage",
            "pi",
            "u2",
            t2,
            json!({
                "time": t2, "model": "anthropic/claude-x", "sessionId": "s1",
                "provider": "p2", "billingMode": "sub",
                "input": 50, "output": 5, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 1, "requests": 1, "turns": 1,
                "cost": {"basis": "provider_reported", "usd": 0.25}
            }),
        );
        insert_row(
            &db,
            "usage",
            "pi",
            "u3",
            t2 + 1,
            json!({
                "time": t2 + 1, "model": "anthropic/claude-x", "sessionId": "s2",
                "provider": "p1", "billingMode": "api",
                "input": 25, "output": 5, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 1,
                "cost": {"basis": "unknown", "usd": null}
            }),
        );
        insert_row(
            &db,
            "usage_daily",
            "pi",
            "d1",
            day1 + 3_600_000,
            json!({
                "daily": true, "time": day1 + 3_600_000, "model": "anthropic/claude-x",
                "input": 10, "output": 1, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 0, "turns": 1,
                "sessions": 4, "daySessions": 4,
                "dailyCost": {
                    "usd": 2, "actualUsd": 0, "estimatedUsd": 2, "credits": 0,
                    "peakCredits": 0, "offPeakCredits": 0, "pricedRecords": 2,
                    "freeRecords": 0, "creditRecords": 0, "actualRecords": 0,
                    "estimatedRecords": 2, "includedRecords": 0, "unpricedRecords": 0,
                    "partialRecords": 0
                }
            }),
        );
        drop(db);

        let input = input_with_day_only(&path, "pi", day1, day2);
        let result = run(&input).unwrap();
        assert_eq!(result["meta"], json!({"usageRows": 3, "dailyRows": 1}));
        let groups = result["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        let group = &groups[0];
        assert_eq!(group["model"], "claude-x");
        // Sessions: daily 4 + unique non-daily session ids {s1,s2} = 6.
        assert_eq!(group["sessions"], 6);
        // Global totals.sessions = daily daySessions(4) + global unique sessions {s1,s2}=2.
        assert_eq!(result["totals"]["sessions"], 6);
        assert_eq!(group["input"], 185);
        assert_eq!(group["output"], 21);
        assert_eq!(group["turns"], 5);
        assert_eq!(group["provider"], "p1、p2");
        assert_eq!(group["billingMode"], Value::Null);
        assert_eq!(group["cost"]["usd"], 2.75);
        assert_eq!(group["cost"]["actualUsd"], 0.75);
        assert_eq!(group["cost"]["estimatedUsd"], 2);
        assert_eq!(group["usd"], 2.75);
        assert_eq!(result["cost"]["basis"], "native_and_reference");
        assert_eq!(result["cost"]["currency"], "USD");
        assert_eq!(result["cost"]["date"], Value::Null);
        assert_eq!(result["cost"]["sources"], json!([]));
        // hourly buckets only accumulate the six usage fields.
        for item in result["modelSeries"].as_array().unwrap() {
            assert_eq!(item["sessions"], 0);
            assert_eq!(item["turns"], 0);
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn harness_zcode_reference_quotes_glm_and_ecnu_credits() {
        let path = temp_db_path();
        create_db(&path, true);
        // Beijing 2026-12-08 12:00 = 2026-12-08 04:00 UTC (Tuesday, peak window).
        // Local day starts at Beijing midnight (16:00 UTC on the previous day).
        let peak_ms = 1_796_702_400_000i64;
        let day1 = peak_ms - 12 * 3_600_000;
        let day2 = day1 + 24 * 3_600_000;
        let db = Connection::open(&path).unwrap();
        insert_row(
            &db,
            "usage",
            "zcode",
            "u1",
            peak_ms,
            json!({
                "time": peak_ms, "model": "glm-5.3", "sessionId": "s1",
                "input": 1_000_000, "output": 0, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 0
            }),
        );
        insert_row(
            &db,
            "usage",
            "zcode",
            "u2",
            peak_ms + 1,
            json!({
                "time": peak_ms + 1, "model": "ecnu-max", "sessionId": "s2",
                "input": 1000, "output": 100, "cacheRead": 200, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 0
            }),
        );
        drop(db);
        let input = json!({
            "file": path.to_string_lossy(),
            "source": "zcode",
            "range": "custom",
            "since": day1,
            "until": day2,
            "dayStarts": [day1, day2],
            "localDates": ["2026-12-08", "2026-12-09"],
            "hourOffsetMinutes": 480 // UTC+8, keeps local hour label consistent with localDates
        });
        let result = run(&input).unwrap();
        let groups = result["groups"].as_array().unwrap();
        let glm = groups.iter().find(|g| g["model"] == "glm-5.3").unwrap();
        assert_eq!(glm["usd"], 1.4); // 1M input * $1.4
        assert_eq!(glm["cost"]["estimatedUsd"], 1.4);
        assert_eq!(glm["cost"]["actualRecords"], 0);
        let ecnu = groups.iter().find(|g| g["model"] == "ecnu-max").unwrap();
        // ((1000-200)*300 + 200*30 + 100*1200)/1e6*2 = 0.732 credits.
        assert_eq!(ecnu["cost"]["credits"], 0.732);
        assert_eq!(ecnu["cost"]["peakCredits"], 0.732);
        assert_eq!(ecnu["cost"]["offPeakCredits"], 0);
        assert_eq!(ecnu["usd"], 0); // pricedRecords counts credit rows; raw USD accumulator stays 0.
        assert_eq!(result["cost"]["currency"], "mixed");
        assert_eq!(result["cost"]["basis"], "native_and_reference");
        assert_eq!(result["cost"]["date"], PRICE_DATE);
        let sources = result["cost"]["sources"].as_array().unwrap();
        assert!(sources.contains(&json!(ECNU_PRICE_SOURCE)));
        assert!(sources.contains(&json!(GLM_PRICE_SOURCE)));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn empty_database_returns_zero_summary_and_daily_table_optional() {
        let path = temp_db_path();
        create_db(&path, false);
        let day1 = 1_767_225_600_000i64;
        let day2 = day1 + 23 * 3_600_000;
        let input = input_with_day_only(&path, "pi", day1, day2);
        let result = run(&input).unwrap();
        assert_eq!(result["meta"], json!({"usageRows": 0, "dailyRows": 0}));
        assert_eq!(result["groups"], json!([]));
        assert_eq!(result["modelSeries"], json!([]));
        assert_eq!(result["totals"]["input"], 0);
        assert_eq!(result["totals"]["sessions"], 0);
        assert_eq!(result["cost"]["usd"], Value::Null);
        assert_eq!(result["cost"]["credits"], Value::Null);
        assert_eq!(result["cost"]["basis"], "native_and_reference");
        assert_eq!(result["cost"]["currency"], "USD");
        assert_eq!(result["cost"]["sources"], json!([]));
        assert_eq!(result["coverage"], json!({"available": true, "historyOnly": true}));
        assert_eq!(result["version"], Value::Null);

        let claude_input = input_with_day_only(&path, "claude", day1, day2);
        let claude = run(&claude_input).unwrap();
        assert!(claude.get("cost").is_none());
        assert_eq!(claude["totals"]["sessions"], 0);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn usage_model_key_matches_js_gemini_rules() {
        assert_eq!(usage_model_key(Some("vendor/gemini-3.8-flash (High)")), "gemini-3.8-flash");
        assert_eq!(usage_model_key(Some("gemini 2.5 pro_low")), "gemini-2.5-pro");
        assert_eq!(usage_model_key(Some("foo::BAR/Model ") ), "model");
        assert_eq!(usage_model_key(None), "");
    }

    #[test]
    fn reference_quotes_deepseek_longcat_and_muse() {
        let path = temp_db_path();
        create_db(&path, false);
        let peak_ms = 1_796_702_400_000i64 - 2 * 3_600_000; // 2026-12-08 02:00 UTC (peak)
        let off_peak_ms = peak_ms + 10 * 3_600_000; // 12:00 UTC (off-peak)
        let day1 = 1_796_659_200_000i64; // 2026-12-07 16:00 UTC
        let day2 = day1 + 24 * 3_600_000;
        let db = Connection::open(&path).unwrap();
        insert_row(
            &db,
            "usage",
            "deepseek",
            "u1",
            peak_ms,
            json!({
                "time": peak_ms, "model": "deepseek-v4.1-flash-20261207", "sessionId": "s1",
                "input": 1_000_000, "output": 0, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 0
            }),
        );
        insert_row(
            &db,
            "usage",
            "deepseek",
            "u2",
            off_peak_ms,
            json!({
                "time": off_peak_ms, "model": "deepseek-v4.1-flash", "sessionId": "s2",
                "input": 1_000_000, "output": 0, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 0
            }),
        );
        insert_row(
            &db,
            "usage",
            "deepseek",
            "u3",
            off_peak_ms + 1,
            json!({
                "time": off_peak_ms + 1, "model": "longcat-2.5-free", "sessionId": "s3",
                "input": 1000, "output": 200, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 0
            }),
        );
        insert_row(
            &db,
            "usage",
            "deepseek",
            "u4",
            off_peak_ms + 2,
            json!({
                "time": off_peak_ms + 2, "model": "muse-spark-1.2", "sessionId": "s4",
                "input": 1_000_000, "output": 0, "cacheRead": 0, "cacheWrite": 0,
                "reasoning": 0, "requests": 1, "turns": 0
            }),
        );
        drop(db);
        let input = input_with_day_only(&path, "deepseek", day1, day2);
        let result = run(&input).unwrap();
        let groups = result["groups"].as_array().unwrap();
        let deepseek_peak = groups
            .iter()
            .find(|g| g["model"] == "deepseek-v4.1-flash-20261207")
            .unwrap();
        // -YYYYMMDD is stripped only by deepseekQuote, not by usageModelKey.
        assert_eq!(deepseek_peak["cost"]["estimatedUsd"], 0.3);
        let deepseek_off_peak = groups
            .iter()
            .find(|g| g["model"] == "deepseek-v4.1-flash")
            .unwrap();
        // Peak: 0.3 USD/M; off-peak: 0.15 USD/M.
        assert_eq!(deepseek_off_peak["cost"]["estimatedUsd"], 0.15);
        assert_eq!(result["cost"]["estimatedUsd"], 1.7); // 0.3 + 0.15 deepseek + 1.25 muse
        let longcat = groups
            .iter()
            .find(|g| g["model"] == "longcat-2.5-free")
            .unwrap();
        assert_eq!(longcat["cost"]["freeRecords"], 1);
        // A priced free quote still records an estimated USD amount of 0.
        assert_eq!(longcat["cost"]["usd"], 0);
        let muse = groups
            .iter()
            .find(|g| g["model"] == "muse-spark-1.2")
            .unwrap();
        assert_eq!(muse["usd"], 1.25);
        assert_eq!(result["cost"]["freeRecords"], 1);
        assert_eq!(result["cost"]["date"], PRICE_DATE);
        assert_eq!(
            result["cost"]["sources"],
            json!([DEEPSEEK_PRICE_SOURCE, DEEPSEEK_HOLIDAY_SOURCE])
        );
        let _ = std::fs::remove_file(&path);
    }
}
