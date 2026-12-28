use rusqlite::{params, Connection, OpenFlags, Transaction};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

const SCOPE_LABEL: &str = "本机已采集历史；删除会话后保留计量记录";
const ACTIVITY_DEFINITION: &str = "含日志事件的分钟数（估算，不是连续工作时长）";
const CHANGE_DEFINITION: &str = "可识别读写与执行调用，不是 Git 变更行数";
const SKILL_DEFINITION: &str = "可识别的 SKILL.md 读取请求；不代表执行成功，未重复读取的后续使用无法识别";
const PRICE_DATE: &str = "2026-12-07";
const OPENAI_PRICE_SOURCE: &str = "https://developers.openai.com/api/docs/pricing";
const CODEX_PRICE_SOURCE: &str =
    "https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing";

pub fn run(input: &Value) -> Result<Value, String> {
    let parsed = ParsedInput::from_value(input)?;
    let mut conn = Connection::open_with_flags(&parsed.file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_millis(250))
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA mmap_size=268435456")
        .map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    run_in_tx(&tx, input, &parsed)
}

struct ParsedInput {
    file: String,
    range: String,
    since: i64,
    until: i64,
    raw_view: Option<Value>,
    raw_filters: Map<String, Value>,
    buckets: DayBuckets,
    price_day: String,
}

impl ParsedInput {
    fn from_value(input: &Value) -> Result<Self, String> {
        let file = input
            .get("file")
            .and_then(Value::as_str)
            .ok_or("missing file")?
            .to_string();
        let range = input
            .get("range")
            .and_then(Value::as_str)
            .ok_or("missing range")?
            .to_string();
        let since = input
            .get("since")
            .and_then(Value::as_i64)
            .ok_or("missing since")?;
        let until = input
            .get("until")
            .and_then(Value::as_i64)
            .ok_or("missing until")?;
        if since > until {
            return Err("开始日期不能晚于结束日期或今天".into());
        }
        let raw_view = input.get("view").cloned();
        let mut raw_filters = Map::new();
        for key in ["view", "model", "tier", "effort", "pricing"] {
            if let Some(value) = input.get(key) {
                raw_filters.insert(key.to_string(), value.clone());
            }
        }
        let buckets = DayBuckets::from_input(input, since, until)?;
        let price_day = match input.get("now") {
            Some(Value::String(value)) if is_date_string(value) => value.clone(),
            Some(Value::Number(number)) => {
                let ms = number
                    .as_i64()
                    .or_else(|| number.as_f64().map(|v| v.trunc() as i64))
                    .ok_or("invalid now")?;
                utc_date_from_ms(ms)
            }
            Some(Value::Null) | None => utc_date_from_ms(until),
            Some(_) => return Err("invalid now".into()),
        };
        Ok(Self {
            file,
            range,
            since,
            until,
            raw_view,
            raw_filters,
            buckets,
            price_day,
        })
    }
}

fn is_date_string(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit)
}

fn utc_date_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

fn utc_ymdh(ms: i64) -> (i64, i64, i64, i64) {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    (year, month, day, rem / 3_600_000)
}

// ---------------------------------------------------------------------------
// Local-day / local-hour buckets
// ---------------------------------------------------------------------------

enum HourMode {
    Explicit {
        starts: Vec<i64>,
        labels: Vec<String>,
    },
    OffsetMinutes(f64),
    DayElapsed,
}

struct DayBuckets {
    day_starts: Vec<i64>,
    local_dates: Vec<String>,
    hour_mode: HourMode,
    since: i64,
    until: i64,
}

struct DayBucket {
    index: usize,
    date: String,
    start: i64,
    end: i64,
}

impl DayBuckets {
    fn from_input(input: &Value, since: i64, until: i64) -> Result<Self, String> {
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
            since,
            until,
        })
    }

    fn day_index(&self, ms: i64) -> Result<usize, String> {
        let pos = self.day_starts.partition_point(|&start| start <= ms);
        if pos == 0 {
            return Err(format!("row time {ms} is before the first day boundary"));
        }
        Ok(pos - 1)
    }

    fn hour_label(&self, ms: i64) -> Result<String, String> {
        match &self.hour_mode {
            HourMode::Explicit { starts, labels } => {
                let pos = starts.partition_point(|&start| start <= ms);
                if pos == 0 {
                    return Err(format!("row time {ms} is before the first hour boundary"));
                }
                labels
                    .get(pos - 1)
                    .cloned()
                    .ok_or_else(|| "invalid hour boundaries".to_string())
            }
            HourMode::OffsetMinutes(offset) => {
                let shifted = ms.saturating_add((*offset * 60_000.0) as i64);
                let (year, month, day, hour) = utc_ymdh(shifted);
                Ok(format!(
                    "{year:04}-{month:02}-{day:02}T{hour:02}"
                ))
            }
            HourMode::DayElapsed => {
                let idx = self.day_index(ms)?;
                let date = self
                    .local_dates
                    .get(idx)
                    .cloned()
                    .ok_or_else(|| "invalid day boundaries".to_string())?;
                let elapsed = ms.saturating_sub(self.day_starts[idx]);
                let hour = ((elapsed as f64) / 3_600_000.0).floor().clamp(0.0, 23.0) as i64;
                Ok(format!("{date}T{hour:02}"))
            }
        }
    }

    fn buckets_in_range(&self) -> Vec<DayBucket> {
        let mut out = Vec::new();
        for (index, &day_start) in self.day_starts.iter().enumerate() {
            let next_end = self
                .day_starts
                .get(index + 1)
                .map(|&next| next.saturating_sub(1))
                .unwrap_or(self.until);
            let start = day_start.max(self.since);
            let end = next_end.min(self.until);
            if start <= end && start <= self.until && end >= self.since {
                if let Some(date) = self.local_dates.get(index) {
                    out.push(DayBucket {
                        index,
                        date: date.clone(),
                        start,
                        end,
                    });
                }
            }
        }
        out
    }
}

fn parse_i64_array(value: &Value, name: &str) -> Result<Vec<i64>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| format!("invalid {name}"))?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(item.as_i64().ok_or_else(|| format!("invalid {name}"))?);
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

// ---------------------------------------------------------------------------
// JS-compatible helpers
// ---------------------------------------------------------------------------

fn js_number(value: f64) -> Value {
    if !value.is_finite() {
        Value::Null
    } else if value == 0.0 {
        json!(0)
    } else if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        json!(value as i64)
    } else {
        serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn cmp_opt_str(a: &Option<String>, b: &Option<String>) -> Ordering {
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(x), Some(y)) => x.as_bytes().cmp(y.as_bytes()),
    }
}

fn cmp_opt_i64(a: Option<i64>, b: Option<i64>) -> Ordering {
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(x), Some(y)) => x.cmp(&y),
    }
}

fn opt_str_value(value: &Option<String>) -> Value {
    match value {
        Some(v) => Value::String(v.clone()),
        None => Value::Null,
    }
}

fn add_opt_i64(slot: &mut Option<i64>, value: Option<i64>) {
    if let Some(v) = value {
        *slot = Some(slot.unwrap_or(0).saturating_add(v));
    }
}

fn add_i64(slot: &mut i64, value: Option<i64>) {
    if let Some(v) = value {
        *slot = slot.saturating_add(v);
    }
}

fn split_model_slug(value: &str) -> (Option<String>, Option<String>) {
    if value.is_empty() {
        return (None, None);
    }
    let chars: Vec<char> = value.chars().collect();
    let mut at = None;
    let mut i = 0;
    while i + 1 < chars.len() {
        if chars[i] == ':' && chars[i + 1] == ':' {
            at = Some(i);
            break;
        }
        i += 1;
    }
    if let Some(at) = at {
        if at > 0 && at + 2 < chars.len() {
            let provider: String = chars[..at].iter().collect();
            let model: String = chars[at + 2..].iter().collect();
            return (Some(model), Some(provider));
        }
    }
    (Some(value.to_string()), None)
}

fn apply_present(row: &mut Map<String, Value>) {
    let raw = row
        .get("model")
        .and_then(Value::as_str)
        .map(|value| split_model_slug(value));
    let (model, provider) = match raw {
        Some((model, provider)) => (model, provider),
        None => split_model_slug(""),
    };
    row.insert("model".into(), opt_str_value(&model));
    row.insert("provider".into(), opt_str_value(&provider));
}

// ---------------------------------------------------------------------------
// SQLite helpers / db state
// ---------------------------------------------------------------------------

fn table_exists(tx: &Transaction<'_>, name: &str) -> Result<bool, String> {
    let exists: i64 = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [name],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(exists != 0)
}

struct FileStats {
    count: i64,
    sessions: HashSet<String>,
    bytes: i64,
    skipped_sum: i64,
    pending_bytes: i64,
    unknown_files: Option<i64>,
    new_by_day: HashMap<usize, HashSet<String>>,
    full_hash: u64,
}

impl FileStats {
    fn scope_full(&self) -> Value {
        json!({
            "files": self.count,
            "sessions": self.sessions.len() as i64,
            "bytes": self.bytes,
            "skippedRecords": self.skipped_sum,
            "pendingBytes": self.pending_bytes,
            "unknownFiles": self.unknown_files,
        })
    }

    fn scope_min(&self) -> Value {
        json!({
            "files": self.count,
            "skippedRecords": self.skipped_sum,
        })
    }
}

fn load_file_stats(
    tx: &Transaction<'_>,
    buckets: &DayBuckets,
    has_files: bool,
) -> Result<FileStats, String> {
    let mut hasher = Fnv64::new();
    hasher.tag(if has_files { 1 } else { 0 });
    let mut stats = FileStats {
        count: 0,
        sessions: HashSet::new(),
        bytes: 0,
        skipped_sum: 0,
        pending_bytes: 0,
        unknown_files: None,
        new_by_day: HashMap::new(),
        full_hash: 0,
    };
    if has_files {
        let mut stmt = tx
            .prepare("SELECT path,size,offset,skipped,created,session FROM files")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut unknown_count: i64 = 0;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let path: Option<String> = row.get(0).map_err(|e| e.to_string())?;
            let size: Option<i64> = row.get(1).map_err(|e| e.to_string())?;
            let offset: Option<i64> = row.get(2).map_err(|e| e.to_string())?;
            let skipped: Option<i64> = row.get(3).map_err(|e| e.to_string())?;
            let created: Option<i64> = row.get(4).map_err(|e| e.to_string())?;
            let session: Option<String> = row.get(5).map_err(|e| e.to_string())?;
            stats.count = stats.count.saturating_add(1);
            if let Some(size) = size {
                stats.bytes = stats.bytes.saturating_add(size);
                if let Some(offset) = offset {
                    stats.pending_bytes =
                        stats.pending_bytes.saturating_add(size.saturating_sub(offset));
                }
            }
            if let Some(skipped) = skipped {
                stats.skipped_sum = stats.skipped_sum.saturating_add(skipped);
            }
            if let Some(session) = &session {
                stats.sessions.insert(session.clone());
            } else {
                unknown_count = unknown_count.saturating_add(1);
            }
            if let Some(created) = created {
                if created >= buckets.since && created <= buckets.until {
                    if let Ok(idx) = buckets.day_index(created) {
                        if let Some(session) = &session {
                            stats
                                .new_by_day
                                .entry(idx)
                                .or_default()
                                .insert(session.clone());
                        }
                    }
                }
            }
            hasher.str(path.as_deref().unwrap_or(""));
            hasher.opt_i64(size);
            hasher.opt_i64(offset);
            hasher.opt_i64(skipped);
            hasher.opt_i64(created);
            hasher.opt_str(session.as_deref());
        }
        if stats.count > 0 {
            stats.unknown_files = Some(unknown_count);
        }
    }
    stats.full_hash = hasher.finish();
    Ok(stats)
}

struct SkillCoverage {
    files: i64,
    completed: Option<i64>,
}

fn load_skill_coverage(tx: &Transaction<'_>, has_files: bool) -> Result<SkillCoverage, String> {
    if !has_files {
        return Ok(SkillCoverage {
            files: 0,
            completed: None,
        });
    }
    let (files, completed): (i64, Option<i64>) = tx
        .query_row(
            "SELECT COUNT(*) files,SUM(CASE WHEN json_extract(state,'$.skillVersion')=1 AND json_extract(state,'$.complete')=1 THEN 1 ELSE 0 END) completed FROM files",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    Ok(SkillCoverage { files, completed })
}

fn load_revisions(tx: &Transaction<'_>, has_revisions: bool) -> Result<BTreeMap<String, i64>, String> {
    let mut map = BTreeMap::new();
    for kind in ["activity", "skill", "token", "tool"] {
        map.insert(kind.to_string(), 0i64);
    }
    if has_revisions {
        let mut stmt = tx
            .prepare("SELECT kind,revision FROM event_revisions")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let kind: Option<String> = row.get(0).map_err(|e| e.to_string())?;
            let revision: Option<i64> = row.get(1).map_err(|e| e.to_string())?;
            if let Some(kind) = kind {
                map.insert(kind, revision.unwrap_or(0));
            }
        }
    }
    Ok(map)
}

struct Fnv64(u64);

impl Fnv64 {
    fn new() -> Self {
        Self(14_695_981_039_346_656_037)
    }
    fn tag(&mut self, value: u8) {
        self.0 ^= value as u64;
        self.0 = self.0.wrapping_mul(1_099_511_628_211);
    }
    fn bytes(&mut self, value: &[u8]) {
        for byte in value {
            self.0 ^= *byte as u64;
            self.0 = self.0.wrapping_mul(1_099_511_628_211);
        }
    }
    fn str(&mut self, value: &str) {
        self.tag(1);
        self.bytes(&(value.len() as u64).to_le_bytes());
        self.bytes(value.as_bytes());
    }
    fn opt_str(&mut self, value: Option<&str>) {
        match value {
            Some(value) => {
                self.tag(2);
                self.str(value);
            }
            None => self.tag(3),
        }
    }
    fn i64(&mut self, value: i64) {
        self.tag(4);
        self.bytes(&value.to_le_bytes());
    }
    fn opt_i64(&mut self, value: Option<i64>) {
        match value {
            Some(value) => {
                self.tag(5);
                self.i64(value);
            }
            None => self.tag(6),
        }
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

fn version_matches(input: &Value, version: i64) -> bool {
    match input.get("version") {
        Some(Value::Number(number)) => number
            .as_i64()
            .map(|v| v == version)
            .unwrap_or(false)
            || number
                .as_f64()
                .map(|v| v.fract() == 0.0 && v == version as f64)
                .unwrap_or(false),
        Some(Value::String(value)) => value
            .parse::<i64>()
            .map(|v| v == version)
            .unwrap_or(false),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// View dispatch / version
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Branch {
    Activity,
    Calendar,
    Tokens,
    ToolsChangesSkills,
    All,
}

fn branch_of(raw_view: Option<&str>) -> Branch {
    match raw_view {
        Some("activity") => Branch::Activity,
        Some("calendar") => Branch::Calendar,
        Some("tokens") => Branch::Tokens,
        Some("tools") | Some("changes") | Some("skills") => Branch::ToolsChangesSkills,
        _ => Branch::All,
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number
            .as_f64()
            .map(|v| v != 0.0 && !v.is_nan())
            .unwrap_or(false),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn view_kinds(raw_view: Option<&str>) -> Vec<&'static str> {
    let normalized = if raw_view == Some("changes") {
        Some("tools")
    } else {
        raw_view
    };
    match normalized {
        Some("activity") => vec!["activity"],
        Some("calendar") | Some("tokens") => vec!["token"],
        Some("tools") => vec!["tool"],
        Some("skills") => vec!["skill"],
        _ => vec!["activity", "skill", "token", "tool"],
    }
}

fn run_in_tx(
    tx: &Transaction<'_>,
    input: &Value,
    parsed: &ParsedInput,
) -> Result<Value, String> {
    let has_files = table_exists(tx, "files")?;
    let has_events = table_exists(tx, "events")?;
    let has_revisions = table_exists(tx, "event_revisions")?;
    let has_rollups = table_exists(tx, "token_rollups")?;
    let has_closed = table_exists(tx, "closed_usage_days")?;

    let raw_view_str = parsed.raw_view.as_ref().and_then(Value::as_str);
    let branch = branch_of(raw_view_str);
    let raw_view_truthy = parsed
        .raw_view
        .as_ref()
        .map(js_truthy)
        .unwrap_or(false);
    let skills_in_all = !raw_view_truthy
        || matches!(raw_view_str, Some("all") | Some("skills"));
    let tokens_in_all = !raw_view_truthy || raw_view_str == Some("all");
    let needs_skill_coverage = match branch {
        Branch::All => skills_in_all,
        Branch::ToolsChangesSkills => raw_view_str == Some("skills"),
        _ => false,
    };

    let revisions = load_revisions(tx, has_revisions)?;
    let files = load_file_stats(tx, &parsed.buckets, has_files)?;
    let skill_coverage = if needs_skill_coverage {
        Some(load_skill_coverage(tx, has_files)?)
    } else {
        None
    };

    let version = compute_version(
        tx,
        input,
        parsed,
        raw_view_str,
        &revisions,
        &files,
        skill_coverage.as_ref(),
        branch,
    )?;
    if version_matches(input, version) {
        return Ok(json!({"version": version, "unchanged": true}));
    }

    let meta = json!({
        "version": version,
        "files": files.count,
        "days": parsed.buckets.local_dates.len(),
    });

    match branch {
        Branch::Activity => {
            run_activity(tx, parsed, has_events, has_closed, &files, version, meta)
        }
        Branch::Calendar => run_calendar(tx, parsed, has_events, has_rollups, has_closed, &files, version, meta),
        Branch::Tokens => run_tokens_view(tx, parsed, has_events, has_rollups, &files, version, meta),
        Branch::ToolsChangesSkills => run_tools_view(
            tx,
            parsed,
            raw_view_str,
            has_events,
            has_files,
            &files,
            skill_coverage.as_ref(),
            version,
            meta,
        ),
        Branch::All => run_all(
            tx,
            parsed,
            has_events,
            has_rollups,
            has_files,
            &files,
            skill_coverage.as_ref(),
            skills_in_all,
            tokens_in_all,
            version,
            meta,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_version(
    tx: &Transaction<'_>,
    input: &Value,
    parsed: &ParsedInput,
    raw_view_str: Option<&str>,
    revisions: &BTreeMap<String, i64>,
    files: &FileStats,
    skill_coverage: Option<&SkillCoverage>,
    branch: Branch,
) -> Result<i64, String> {
    let mut hasher = Fnv64::new();
    hasher.str("codex_analytics_summary_v1");
    hasher.str(&parsed.file);
    hasher.str(&parsed.range);
    hasher.i64(parsed.since);
    let rolling = matches!(parsed.range.as_str(), "today" | "week" | "month" | "year")
        && input.get("rolling").and_then(Value::as_bool).unwrap_or(false);
    if !rolling {
        hasher.i64(parsed.until);
    }
    hasher.str(&parsed.price_day);
    for key in [
        "view",
        "model",
        "tier",
        "effort",
        "pricing",
        "dayStarts",
        "localDates",
        "hourStarts",
        "hourLabels",
        "hourOffsetMinutes",
        "hourOffset",
    ] {
        match input.get(key) {
            Some(value) => {
                hasher.tag(7);
                let text = serde_json::to_string(value).unwrap_or_default();
                hasher.str(&text);
            }
            None => hasher.tag(8),
        }
    }
    let schema_version: i64 = tx
        .query_row("PRAGMA schema_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    hasher.i64(schema_version);
    let mut kinds = view_kinds(raw_view_str);
    kinds.sort_unstable();
    for kind in kinds {
        hasher.str(kind);
        hasher.i64(*revisions.get(kind).unwrap_or(&0));
    }
    match branch {
        Branch::Activity => {
            hasher.str("files_full");
            hasher.i64(files.full_hash as i64);
        }
        Branch::All => {
            hasher.str("files_full");
            hasher.i64(files.full_hash as i64);
            if let Some(coverage) = skill_coverage {
                hasher.str("skill_coverage");
                hasher.i64(coverage.files);
                hasher.opt_i64(coverage.completed);
            }
        }
        Branch::Calendar | Branch::Tokens => {
            hasher.str("files_scope_min");
            hasher.i64(files.count);
            hasher.i64(files.skipped_sum);
        }
        Branch::ToolsChangesSkills => {
            if raw_view_str == Some("skills") {
                hasher.str("skills_scope");
                hasher.i64(files.count);
                hasher.i64(files.skipped_sum);
                if let Some(coverage) = skill_coverage {
                    hasher.i64(coverage.files);
                    hasher.opt_i64(coverage.completed);
                }
            } else {
                hasher.str("files_scope_min");
                hasher.i64(files.count);
                hasher.i64(files.skipped_sum);
            }
        }
    }
    Ok((hasher.finish() & ((1u64 << 53) - 1)) as i64)
}

// ---------------------------------------------------------------------------
// Activity view
// ---------------------------------------------------------------------------

fn run_activity(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    has_closed: bool,
    files: &FileStats,
    version: i64,
    meta: Value,
) -> Result<Value, String> {
    let buckets = parsed.buckets.buckets_in_range();
    let mut cached: HashMap<i64, (i64, String)> = HashMap::new();
    if has_closed {
        let mut stmt = tx
            .prepare(
                "SELECT start,end,data FROM closed_usage_days WHERE kind='activity' AND start>=? AND end<=?",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![parsed.since, parsed.until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let start: i64 = row.get(0).map_err(|e| e.to_string())?;
            let end: i64 = row.get(1).map_err(|e| e.to_string())?;
            let data: String = row.get(2).map_err(|e| e.to_string())?;
            cached.insert(start, (end, data));
        }
    }
    let mut day_stmt = if has_events {
        Some(
            tx.prepare("SELECT time,session FROM events INDEXED BY events_token_summary WHERE kind='activity' AND time>=? AND time<=?")
                .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    let mut daily: Vec<(String, i64, i64)> = Vec::new();
    let mut all_sessions: HashSet<String> = HashSet::new();
    for bucket in &buckets {
        let mut minutes: i64 = 0;
        let mut sessions: Vec<String> = Vec::new();
        let mut from_cache = false;
        if let Some((cached_end, data)) = cached.get(&bucket.start) {
            if *cached_end == bucket.end {
                let value: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
                minutes = value
                    .get("minutes")
                    .and_then(Value::as_i64)
                    .or_else(|| {
                        value
                            .get("minutes")
                            .and_then(Value::as_f64)
                            .map(|v| v.trunc() as i64)
                    })
                    .unwrap_or(0);
                if let Some(array) = value.get("sessions").and_then(Value::as_array) {
                    for item in array {
                        match item {
                            Value::String(s) => sessions.push(s.clone()),
                            Value::Null => {}
                            other => sessions.push(other.to_string()),
                        }
                    }
                }
                from_cache = true;
            }
        }
        if !from_cache {
            if let Some(stmt) = day_stmt.as_mut() {
                let mut rows = stmt
                    .query(params![bucket.start, bucket.end])
                    .map_err(|e| e.to_string())?;
                let mut times: HashSet<i64> = HashSet::new();
                let mut day_sessions: HashSet<String> = HashSet::new();
                while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                    let time: Option<i64> = row.get(0).map_err(|e| e.to_string())?;
                    let session: Option<String> = row.get(1).map_err(|e| e.to_string())?;
                    if let Some(time) = time {
                        times.insert(time);
                    }
                    if let Some(session) = session {
                        if day_sessions.insert(session.clone()) {
                            sessions.push(session);
                        }
                    }
                }
                minutes = times.len() as i64;
            }
        }
        for session in &sessions {
            all_sessions.insert(session.clone());
        }
        if minutes != 0 {
            daily.push((bucket.date.clone(), minutes, sessions.len() as i64));
        }
    }
    let by_day: HashMap<String, (i64, i64)> = daily
        .iter()
        .map(|(date, minutes, sessions)| (date.clone(), (*minutes, *sessions)))
        .collect();
    let mut series = Vec::new();
    let mut total_minutes: i64 = 0;
    let mut active_days: i64 = 0;
    for bucket in &buckets {
        let (minutes, sessions) = by_day
            .get(&bucket.date)
            .copied()
            .unwrap_or((0, 0));
        total_minutes = total_minutes.saturating_add(minutes);
        if minutes > 0 {
            active_days = active_days.saturating_add(1);
        }
        series.push(json!({
            "date": bucket.date,
            "activeSessions": sessions,
            "activeMinutes": minutes,
        }));
    }
    Ok(json!({
        "range": parsed.range,
        "since": parsed.since,
        "until": parsed.until,
        "series": series,
        "totals": {
            "activeMinutes": total_minutes,
            "activeDays": active_days,
            "activeSessions": all_sessions.len() as i64,
        },
        "scope": files.scope_full(),
        "tools": [],
        "retention": {"enabled": true, "refreshSeconds": 300},
        "scopeLabel": SCOPE_LABEL,
        "activityDefinition": ACTIVITY_DEFINITION,
        "version": version,
        "meta": meta,
    }))
}

// ---------------------------------------------------------------------------
// Calendar view
// ---------------------------------------------------------------------------

fn run_calendar(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    has_rollups: bool,
    has_closed: bool,
    files: &FileStats,
    version: i64,
    meta: Value,
) -> Result<Value, String> {
    let buckets = parsed.buckets.buckets_in_range();
    let mut cached: HashMap<i64, (i64, String)> = HashMap::new();
    if has_closed {
        let mut stmt = tx
            .prepare(
                "SELECT start,end,data FROM closed_usage_days WHERE kind='token' AND start>=? AND end<=?",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![parsed.since, parsed.until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let start: i64 = row.get(0).map_err(|e| e.to_string())?;
            let end: i64 = row.get(1).map_err(|e| e.to_string())?;
            let data: String = row.get(2).map_err(|e| e.to_string())?;
            cached.insert(start, (end, data));
        }
    }
    let mut need_live = false;
    for bucket in &buckets {
        let hit = cached
            .get(&bucket.start)
            .map(|(end, _)| *end == bucket.end)
            .unwrap_or(false);
        if !hit {
            need_live = true;
            break;
        }
    }
    let mut live: HashMap<usize, HashMap<Option<String>, (Option<i64>, Option<i64>)>> = HashMap::new();
    if need_live && (has_events || has_rollups) {
        if has_events {
            let mut stmt = tx
                .prepare("SELECT time,model,input,output FROM events INDEXED BY events_token_summary WHERE kind='token' AND time>=? AND time<=?")
                .map_err(|e| e.to_string())?;
            let mut rows = stmt
                .query(params![parsed.since, parsed.until])
                .map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let time: i64 = row.get(0).map_err(|e| e.to_string())?;
                let model: Option<String> = row.get(1).map_err(|e| e.to_string())?;
                let input: Option<i64> = row.get(2).map_err(|e| e.to_string())?;
                let output: Option<i64> = row.get(3).map_err(|e| e.to_string())?;
                let idx = parsed.buckets.day_index(time)?;
                let map = live.entry(idx).or_default();
                let entry = map.entry(model).or_insert((None, None));
                add_opt_i64(&mut entry.0, input);
                add_opt_i64(&mut entry.1, output);
            }
        }
        if has_rollups {
            let mut stmt = tx
                .prepare("SELECT time,model,input,output FROM token_rollups WHERE time>=? AND time<=?")
                .map_err(|e| e.to_string())?;
            let mut rows = stmt
                .query(params![parsed.since, parsed.until])
                .map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let time: i64 = row.get(0).map_err(|e| e.to_string())?;
                let model: Option<String> = row.get(1).map_err(|e| e.to_string())?;
                let input: Option<i64> = row.get(2).map_err(|e| e.to_string())?;
                let output: Option<i64> = row.get(3).map_err(|e| e.to_string())?;
                let idx = parsed.buckets.day_index(time)?;
                let map = live.entry(idx).or_default();
                let entry = map.entry(model).or_insert((None, None));
                add_opt_i64(&mut entry.0, input);
                add_opt_i64(&mut entry.1, output);
            }
        }
    }
    let mut model_series = Vec::new();
    for bucket in &buckets {
        if let Some((cached_end, data)) = cached.get(&bucket.start) {
            if *cached_end == bucket.end {
                let value: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
                let array = value
                    .as_array()
                    .ok_or_else(|| "invalid closed day data".to_string())?;
                for row in array {
                    let mut item = Map::new();
                    item.insert("date".into(), Value::String(bucket.date.clone()));
                    if let Some(obj) = row.as_object() {
                        for key in ["model", "input", "output"] {
                            if let Some(value) = obj.get(key) {
                                item.insert(key.to_string(), value.clone());
                            }
                        }
                    }
                    model_series.push(Value::Object(item));
                }
                continue;
            }
        }
        if let Some(map) = live.get(&bucket.index) {
            let mut entries: Vec<(&Option<String>, &(Option<i64>, Option<i64>))> =
                map.iter().collect();
            entries.sort_by(|a, b| cmp_opt_str(a.0, b.0));
            for (model, (input, output)) in entries {
                model_series.push(json!({
                    "date": bucket.date,
                    "model": opt_str_value(model),
                    "input": match input { Some(v) => js_number(*v as f64), None => Value::Null },
                    "output": match output { Some(v) => js_number(*v as f64), None => Value::Null },
                }));
            }
        }
    }
    Ok(json!({
        "range": parsed.range,
        "since": parsed.since,
        "until": parsed.until,
        "tokens": {"modelSeries": model_series},
        "series": [],
        "totals": {},
        "tools": [],
        "scope": files.scope_min(),
        "retention": {"enabled": true, "refreshSeconds": 300},
        "version": version,
        "meta": meta,
    }))
}

// ---------------------------------------------------------------------------
// Token filters / pricing
// ---------------------------------------------------------------------------

enum FilterSpec {
    All,
    Missing,
    Pending,
    Value(String),
}

struct TokenFilters {
    model: FilterSpec,
    tier: FilterSpec,
    effort: FilterSpec,
    filtered: bool,
    basis: String,
}

fn parse_filter_spec(input: &Value, key: &str) -> Result<FilterSpec, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(FilterSpec::All),
        Some(Value::String(value)) => {
            if value == "all" || value.is_empty() {
                return Ok(FilterSpec::All);
            }
            if value.encode_utf16().count() > 500 {
                return Err("Token 筛选值无效".into());
            }
            if value == "missing" {
                Ok(FilterSpec::Missing)
            } else if value == "pending" {
                Ok(FilterSpec::Pending)
            } else if let Some(rest) = value.strip_prefix("v:") {
                Ok(FilterSpec::Value(rest.to_string()))
            } else {
                Err("Token 筛选值无效".into())
            }
        }
        Some(_) => Err("Token 筛选值无效".into()),
    }
}

fn parse_token_filters(input: &Value) -> Result<TokenFilters, String> {
    let model = parse_filter_spec(input, "model")?;
    let tier = parse_filter_spec(input, "tier")?;
    let effort = parse_filter_spec(input, "effort")?;
    let filtered = !matches!(model, FilterSpec::All)
        || !matches!(tier, FilterSpec::All)
        || !matches!(effort, FilterSpec::All);
    let basis = match input.get("pricing") {
        None | Some(Value::Null) => "codex".to_string(),
        Some(Value::String(value)) if value.is_empty() => "codex".to_string(),
        Some(Value::String(value)) if value == "codex" || value == "api" => value.clone(),
        Some(Value::Bool(false)) => "codex".to_string(),
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => "codex".to_string(),
        Some(_) => return Err("计价口径无效".into()),
    };
    Ok(TokenFilters {
        model,
        tier,
        effort,
        filtered,
        basis,
    })
}

fn filter_matches(
    spec: &FilterSpec,
    dim_version: Option<i64>,
    value: &Option<String>,
) -> bool {
    match spec {
        FilterSpec::All => true,
        FilterSpec::Missing => matches!(dim_version, Some(v) if v >= 2) && value.is_none(),
        FilterSpec::Pending => matches!(dim_version, Some(v) if v < 2),
        FilterSpec::Value(expected) => {
            matches!(dim_version, Some(v) if v >= 2)
                && value.as_deref() == Some(expected.as_str())
        }
    }
}

fn dim_state(dim_version: Option<i64>) -> i64 {
    match dim_version {
        Some(v) if v >= 2 => 2,
        Some(_) => 1,
        None => 0,
    }
}

impl TokenFilters {
    fn matches(
        &self,
        dim_version: Option<i64>,
        model: &Option<String>,
        tier: &Option<String>,
        effort: &Option<String>,
    ) -> bool {
        filter_matches(&self.model, dim_version, model)
            && filter_matches(&self.tier, dim_version, tier)
            && filter_matches(&self.effort, dim_version, effort)
    }
}

#[derive(Clone, Copy)]
struct Rate {
    input: f64,
    cached: f64,
    output: f64,
    fast: Option<f64>,
    session_long: bool,
}

#[derive(Clone)]
struct RateEntry {
    model: String,
    rate: Rate,
}

fn push_rate(
    out: &mut Vec<RateEntry>,
    model: &str,
    input: f64,
    cached: f64,
    output: f64,
    fast: Option<f64>,
    session_long: bool,
) {
    out.push(RateEntry {
        model: model.to_string(),
        rate: Rate {
            input,
            cached,
            output,
            fast,
            session_long,
        },
    });
}

fn push_scheduled_rate(
    out: &mut Vec<RateEntry>,
    model: &str,
    day: &str,
    schedule: &[(&str, f64, f64, f64)],
) {
    let mut picked = schedule
        .first()
        .copied()
        .unwrap_or(("0000-01-01", 0.0, 0.0, 0.0));
    for stage in schedule {
        if day >= stage.0 {
            picked = *stage;
        }
    }
    let _ = picked.0;
    out.push(RateEntry {
        model: model.to_string(),
        rate: Rate {
            input: picked.1,
            cached: picked.2,
            output: picked.3,
            fast: None,
            session_long: false,
        },
    });
}

fn token_price_entries(day: &str) -> Vec<RateEntry> {
    let mut out = Vec::new();
    push_rate(&mut out, "gpt-6.2-astra", 8.0, 0.4, 40.0, Some(2.0), false);
    push_rate(&mut out, "gpt-6.2-sol", 2.0, 0.1, 10.0, Some(2.0), false);
    push_rate(&mut out, "gpt-6-astra", 10.0, 1.0, 50.0, Some(2.0), false);
    push_rate(&mut out, "gpt-6.1-sol", 2.0, 0.1, 10.0, Some(2.0), false);
    push_rate(&mut out, "gpt-6.1-terra", 1.0, 0.05, 5.0, Some(2.0), false);
    push_rate(&mut out, "gpt-6-sol", 2.0, 0.2, 10.0, Some(2.0), false);
    push_rate(&mut out, "gpt-6-luna", 0.1, 0.01, 0.5, Some(2.0), false);
    push_rate(&mut out, "gpt-5.6-sol", 5.0, 0.5, 30.0, Some(2.0), false);
    push_rate(&mut out, "gpt-5.6-terra", 2.0, 0.2, 12.0, Some(2.0), false);
    push_rate(&mut out, "gpt-5.6-luna", 0.2, 0.02, 1.2, Some(2.0), false);
    push_rate(&mut out, "gpt-5.5", 5.0, 0.5, 30.0, None, true);
    push_rate(&mut out, "gpt-5.4", 2.5, 0.25, 15.0, None, true);
    push_rate(&mut out, "gpt-5.4-mini", 0.75, 0.075, 4.5, None, false);
    push_rate(&mut out, "gpt-5.2", 1.75, 0.175, 14.0, None, false);
    push_rate(&mut out, "deepseek-flash", 0.3, 0.006, 1.2, None, false);
    push_rate(&mut out, "deepseek-v4.1-flash", 0.3, 0.006, 1.2, None, false);
    push_rate(&mut out, "deepseek-v4-flash", 0.3, 0.006, 1.2, None, false);
    push_rate(&mut out, "deepseek-v4-pro", 1.32, 0.044, 3.96, None, false);
    push_rate(&mut out, "grok-4.7", 2.0, 0.5, 6.0, None, false);
    push_rate(&mut out, "grok-4.6", 2.0, 0.5, 6.0, None, false);
    push_rate(&mut out, "grok-4.5", 2.0, 0.3, 6.0, None, false);
    push_rate(&mut out, "glm-5.3", 1.4, 0.26, 4.4, None, false);
    push_rate(&mut out, "glm-5.3-flash", 0.15, 0.03, 0.5, None, false);
    push_rate(&mut out, "glm-5.3-flashx", 0.37, 0.075, 1.25, None, false);
    push_rate(&mut out, "longcat-2.5-free", 0.0, 0.0, 0.0, None, false);
    push_rate(&mut out, "longcat-2.5-preview-free", 0.0, 0.0, 0.0, None, false);
    push_rate(&mut out, "longcat-2.0-free", 0.0, 0.0, 0.0, None, false);
    push_rate(&mut out, "longcat-2.5-preview", 0.3, 0.006, 1.2, None, false);
    push_rate(&mut out, "longcat-2.0", 0.3, 0.006, 1.2, None, false);
    push_rate(&mut out, "hy4-flash-free", 0.0, 0.0, 0.0, None, false);
    push_rate(&mut out, "muse-spark-1.1", 1.25, 0.15, 4.25, None, false);
    push_rate(&mut out, "muse-spark-1.2", 1.25, 0.15, 4.25, None, false);
    push_rate(&mut out, "muse-spark-1.3", 1.25, 0.15, 4.25, None, false);
    push_rate(&mut out, "muse-spark-open", 1.25, 0.15, 4.25, None, false);
    push_rate(&mut out, "muse-spark-1.2-contributor", 0.1, 0.002, 0.2, None, false);
    push_rate(&mut out, "muse-spark-1.3-contributor", 0.1, 0.002, 0.2, None, false);
    push_rate(&mut out, "muse-spark-1.2-contributor-free", 0.0, 0.0, 0.0, None, false);
    push_rate(&mut out, "muse-spark-1.3-contributor-free", 0.0, 0.0, 0.0, None, false);
    push_rate(&mut out, "muse-ember-1.1", 0.07, 0.002, 0.35, None, false);
    push_rate(&mut out, "muse-ember-1.0", 0.1, 0.004, 0.5, None, false);
    push_rate(&mut out, "muse-wonder-1.0", 4.0, 0.2, 20.0, None, false);
    push_rate(&mut out, "ecnu-max", 0.3, 0.006, 1.2, None, false);
    push_scheduled_rate(
        &mut out,
        "gemini-4-hydrogen",
        day,
        &[("0000-01-01", 1.5, 0.075, 7.5)],
    );
    push_scheduled_rate(
        &mut out,
        "gemini-4-argon",
        day,
        &[
            ("0000-01-01", 2.0, 0.1, 10.0),
            ("2026-12-01", 4.0, 0.2, 20.0),
        ],
    );
    push_scheduled_rate(
        &mut out,
        "gemini-3.8-flash",
        day,
        &[
            ("0000-01-01", 0.75, 0.075, 3.75),
            ("2027-01-01", 1.5, 0.15, 7.5),
        ],
    );
    out
}

fn rates_map(entries: &[RateEntry]) -> HashMap<String, Rate> {
    let mut map = HashMap::new();
    for entry in entries {
        map.insert(entry.model.clone(), entry.rate);
    }
    map
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn has_orchestrator(base: &str) -> bool {
    let lower = base.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = b"orchestrator";
    if bytes.len() < needle.len() {
        return false;
    }
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let before_word = i > 0 && is_word_byte(bytes[i - 1]);
            let after = i + needle.len();
            let after_word = after < bytes.len() && is_word_byte(bytes[after]);
            if !before_word && !after_word {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn strip_effort_suffix(value: &str) -> Option<String> {
    for token in ["low", "medium", "high", "xhigh", "max", "minimal", "thinking"] {
        let suffix = format!("-{token}");
        if let Some(prefix) = value.strip_suffix(&suffix) {
            return Some(prefix.to_string());
        }
    }
    None
}

fn strip_date_suffix(value: &str) -> Option<String> {
    let dash = value.rfind('-')?;
    let digits = &value[dash + 1..];
    if digits.len() >= 4 && digits.len() <= 8 && digits.bytes().all(|b| b.is_ascii_digit()) {
        Some(value[..dash].to_string())
    } else {
        None
    }
}

fn match_display_gemini(base: &str) -> Option<String> {
    let lower = base.to_ascii_lowercase();
    let mut main = lower.as_str();
    if let Some(open) = lower.find('(') {
        if !lower.ends_with(')') || open + 1 >= lower.len() {
            return None;
        }
        let inner = &lower[open + 1..lower.len() - 1];
        if inner.contains('(') || inner.contains(')') {
            return None;
        }
        if !["low", "medium", "high", "xhigh", "max", "thinking"].contains(&inner) {
            return None;
        }
        main = lower[..open].trim_end();
    } else if lower.contains('(') || lower.contains(')') {
        return None;
    }
    let parts: Vec<&str> = main.split_whitespace().collect();
    if parts.len() != 3 || parts[0] != "gemini" {
        return None;
    }
    match (parts[1], parts[2]) {
        ("4", "hydrogen") => Some("gemini-4-hydrogen".to_string()),
        ("4", "argon") => Some("gemini-4-argon".to_string()),
        ("3.5", "flash") | ("3.6", "flash") | ("3.8", "flash") => {
            Some(format!("gemini-{}-flash", parts[1]))
        }
        ("3.1", "pro") => Some("gemini-3.1-pro".to_string()),
        _ => None,
    }
}

fn price_rate(model: Option<&str>, rates: &HashMap<String, Rate>) -> Option<(String, Rate)> {
    let raw = model.unwrap_or("");
    let trimmed = raw.trim();
    let base = trimmed.rsplit("::").next().unwrap_or("");
    if base.is_empty() {
        return None;
    }
    if has_orchestrator(base) {
        return None;
    }
    let base_lower = base.to_lowercase();
    if base_lower == "unknown" || base_lower == "default" || base == "未知模型" {
        return None;
    }
    let canonical = if base == "gpt-5.6" {
        "gpt-5.6-sol"
    } else {
        base
    };
    if let Some(rate) = rates.get(canonical) {
        return Some((canonical.to_string(), *rate));
    }
    let lower = canonical.to_lowercase();
    if let Some(rate) = rates.get(&lower) {
        return Some((lower, *rate));
    }
    let mut candidate = lower;
    for _ in 0..3 {
        let mut next = strip_effort_suffix(&candidate).unwrap_or_else(|| candidate.clone());
        next = strip_date_suffix(&next).unwrap_or(next);
        if next == candidate {
            break;
        }
        candidate = next;
        if let Some(rate) = rates.get(&candidate) {
            return Some((candidate.clone(), *rate));
        }
    }
    if let Some(key) = match_display_gemini(base) {
        if let Some(rate) = rates.get(&key) {
            return Some((key, *rate));
        }
    }
    None
}

fn is_gpt6_family(model: &str) -> bool {
    match model.strip_prefix("gpt-6") {
        Some(rest) => rest.is_empty() || rest.starts_with('.') || rest.starts_with('-'),
        None => false,
    }
}

struct CostEstimate {
    usd: f64,
    input_usd: f64,
    cached_usd: f64,
    output_usd: f64,
    assumed_standard: bool,
    long_context: bool,
    pricing_model: String,
    codex: bool,
    exemption: bool,
}

#[allow(clippy::too_many_arguments)]
fn estimate_token_cost(
    row_model: &Option<String>,
    row_tier: &Option<String>,
    pending: bool,
    invalid: bool,
    long_context: bool,
    input: f64,
    cached: f64,
    output: f64,
    priced: &Option<(String, Rate)>,
    basis: &str,
) -> Option<CostEstimate> {
    let (model, rate) = match priced {
        Some((model, rate)) => (model, rate),
        None => return None,
    };
    let cached_tokens = cached;
    if pending || invalid || cached_tokens > input {
        return None;
    }
    let has_provider = row_model
        .as_deref()
        .map(|value| value.contains("::"))
        .unwrap_or(false);
    let codex = basis == "codex" && !has_provider;
    let mut multiplier = 1.0;
    if let Some(tier) = row_tier.as_deref() {
        if tier == "fast" || tier == "priority" {
            if codex {
                multiplier = if model == "gpt-5.4" { 2.0 } else { 2.5 };
            } else {
                match rate.fast {
                    Some(value) if value != 0.0 => multiplier = value,
                    _ => return None,
                }
            }
        } else if tier == "flex" || tier == "batch" {
            if codex {
                return None;
            }
            multiplier = 0.5;
        } else if !tier.is_empty() && !matches!(tier, "standard" | "default" | "auto") {
            return None;
        }
    }
    let exemption = codex
        && (model == "gpt-6-astra" || model == "gpt-6.1-sol")
        && long_context;
    let no_long_gemini = matches!(
        model.as_str(),
        "gemini-4-hydrogen" | "gemini-4-argon" | "gemini-3.8-flash"
    );
    let long = long_context && !exemption && !no_long_gemini;
    let im = if long { 2.0 } else { 1.0 };
    let om = if long { 1.5 } else { 1.0 };
    let cache_multiplier = if codex && is_gpt6_family(model) {
        2.0
    } else {
        1.0
    };
    let input_usd = ((input - cached_tokens) * rate.input * im * multiplier) / 1_000_000.0;
    let cached_usd =
        (cached_tokens * rate.cached * cache_multiplier * im * multiplier) / 1_000_000.0;
    let output_usd = (output * rate.output * om * multiplier) / 1_000_000.0;
    Some(CostEstimate {
        usd: input_usd + cached_usd + output_usd,
        input_usd,
        cached_usd,
        output_usd,
        assumed_standard: row_tier
            .as_deref()
            .map(|tier| tier.is_empty() || tier == "auto")
            .unwrap_or(true),
        long_context: long,
        pricing_model: model.clone(),
        codex,
        exemption,
    })
}

fn build_rates(entries: &[RateEntry], basis: &str) -> Value {
    let mut rates = Vec::new();
    for entry in entries {
        let mut map = Map::new();
        map.insert("model".into(), Value::String(entry.model.clone()));
        map.insert("input".into(), js_number(entry.rate.input));
        let cached = if basis == "codex" && is_gpt6_family(&entry.model) {
            entry.rate.cached * 2.0
        } else {
            entry.rate.cached
        };
        map.insert("cached".into(), js_number(cached));
        map.insert("output".into(), js_number(entry.rate.output));
        if let Some(fast) = entry.rate.fast {
            map.insert("fast".into(), js_number(fast));
        }
        if entry.rate.session_long {
            map.insert("sessionLong".into(), Value::Bool(true));
        }
        rates.push(Value::Object(map));
    }
    Value::Array(rates)
}

#[derive(Default, Clone)]
struct CostAccum {
    usd: f64,
    input_usd: f64,
    cached_usd: f64,
    output_usd: f64,
    priced_samples: i64,
    unpriced_samples: i64,
    priced_tokens: i64,
    unpriced_tokens: i64,
    assumed_standard_samples: i64,
    long_context_samples: i64,
    astra_exempt_samples: i64,
    sol_exempt_samples: i64,
    codex_samples: i64,
    api_samples: i64,
}

fn cost_value(accum: &CostAccum) -> Value {
    let mut map = Map::new();
    if accum.priced_samples == 0 {
        map.insert("usd".into(), Value::Null);
    } else {
        map.insert("usd".into(), js_number(accum.usd));
    }
    map.insert("inputUsd".into(), js_number(accum.input_usd));
    map.insert("cachedUsd".into(), js_number(accum.cached_usd));
    map.insert("outputUsd".into(), js_number(accum.output_usd));
    map.insert("pricedSamples".into(), json!(accum.priced_samples));
    map.insert("unpricedSamples".into(), json!(accum.unpriced_samples));
    map.insert("pricedTokens".into(), json!(accum.priced_tokens));
    map.insert("unpricedTokens".into(), json!(accum.unpriced_tokens));
    map.insert(
        "assumedStandardSamples".into(),
        json!(accum.assumed_standard_samples),
    );
    map.insert(
        "longContextSamples".into(),
        json!(accum.long_context_samples),
    );
    map.insert(
        "astraExemptSamples".into(),
        json!(accum.astra_exempt_samples),
    );
    map.insert("solExemptSamples".into(), json!(accum.sol_exempt_samples));
    map.insert("codexSamples".into(), json!(accum.codex_samples));
    map.insert("apiSamples".into(), json!(accum.api_samples));
    Value::Object(map)
}

fn accumulate_cost(
    target: &mut CostAccum,
    estimate: Option<&CostEstimate>,
    samples: i64,
    tokens: i64,
) {
    let estimate = match estimate {
        Some(estimate) => estimate,
        None => {
            target.unpriced_samples = target.unpriced_samples.saturating_add(samples);
            target.unpriced_tokens = target.unpriced_tokens.saturating_add(tokens);
            return;
        }
    };
    target.usd += estimate.usd;
    target.input_usd += estimate.input_usd;
    target.cached_usd += estimate.cached_usd;
    target.output_usd += estimate.output_usd;
    target.priced_samples = target.priced_samples.saturating_add(samples);
    target.priced_tokens = target.priced_tokens.saturating_add(tokens);
    if estimate.assumed_standard {
        target.assumed_standard_samples = target.assumed_standard_samples.saturating_add(samples);
    }
    if estimate.long_context {
        target.long_context_samples = target.long_context_samples.saturating_add(samples);
    }
    if estimate.exemption {
        if estimate.pricing_model == "gpt-6-astra" {
            target.astra_exempt_samples = target.astra_exempt_samples.saturating_add(samples);
        } else if estimate.pricing_model == "gpt-6.1-sol" {
            target.sol_exempt_samples = target.sol_exempt_samples.saturating_add(samples);
        }
    }
    if estimate.codex {
        target.codex_samples = target.codex_samples.saturating_add(samples);
    } else {
        target.api_samples = target.api_samples.saturating_add(samples);
    }
}

// ---------------------------------------------------------------------------
// Token scan / analytics
// ---------------------------------------------------------------------------

#[derive(Default, Clone)]
struct DailyAgg {
    active_times: HashSet<i64>,
    active_sessions: HashSet<String>,
    input: i64,
    cached: i64,
    output: i64,
    reasoning: i64,
}

#[derive(Default, Clone)]
struct TokenRowAgg {
    samples: Option<i64>,
    input: Option<i64>,
    cached: Option<i64>,
    output: Option<i64>,
    reasoning: Option<i64>,
    count_input: i64,
    count_output: i64,
}

#[derive(Hash, Eq, PartialEq, Clone)]
struct TokenRowKey {
    hour: Option<String>,
    model: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    dim_state: i64,
}

#[derive(Default, Clone)]
struct CostRowAgg {
    samples: Option<i64>,
    input: Option<i64>,
    cached: Option<i64>,
    output: Option<i64>,
}

#[derive(Hash, Eq, PartialEq, Clone)]
struct CostRowKey {
    session: Option<String>,
    model: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    pending: i64,
    long_context: Option<i64>,
    invalid: Option<i64>,
}

#[derive(Hash, Eq, PartialEq, Clone)]
struct MetaKey {
    model: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
}

#[derive(Default, Clone)]
struct MetaAgg {
    samples: i64,
    enriched: i64,
}

struct TokenScan<'a> {
    buckets: &'a DayBuckets,
    filters: Option<&'a TokenFilters>,
    want_analytics: bool,
    daily: Option<&'a mut Vec<DailyAgg>>,
    row_groups: HashMap<TokenRowKey, TokenRowAgg>,
    cost_rows: HashMap<CostRowKey, CostRowAgg>,
    meta_groups: HashMap<MetaKey, MetaAgg>,
}

struct TokenSourceRow {
    time: i64,
    session: Option<String>,
    model: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    dim_version: Option<i64>,
    long_context: Option<i64>,
    invalid: Option<i64>,
    samples: Option<i64>,
    input: Option<i64>,
    cached: Option<i64>,
    output: Option<i64>,
    reasoning: Option<i64>,
}

impl<'a> TokenScan<'a> {
    fn new(
        buckets: &'a DayBuckets,
        filters: Option<&'a TokenFilters>,
        want_analytics: bool,
        daily: Option<&'a mut Vec<DailyAgg>>,
    ) -> Self {
        Self {
            buckets,
            filters,
            want_analytics,
            daily,
            row_groups: HashMap::new(),
            cost_rows: HashMap::new(),
            meta_groups: HashMap::new(),
        }
    }

    fn push(&mut self, row: TokenSourceRow) -> Result<(), String> {
        if let Some(daily) = self.daily.as_mut() {
            let idx = self.buckets.day_index(row.time)?;
            if let Some(day) = daily.get_mut(idx) {
                add_i64(&mut day.input, row.input);
                add_i64(&mut day.cached, row.cached);
                add_i64(&mut day.output, row.output);
                add_i64(&mut day.reasoning, row.reasoning);
            }
        }
        if !self.want_analytics {
            return Ok(());
        }
        let filters = match self.filters {
            Some(filters) => filters,
            None => return Ok(()),
        };
        let matched = filters.matches(row.dim_version, &row.model, &row.tier, &row.effort);
        if matched {
            let hour = self.buckets.hour_label(row.time)?;
            let state = dim_state(row.dim_version);
            let key = TokenRowKey {
                hour: Some(hour),
                model: row.model.clone(),
                tier: row.tier.clone(),
                effort: row.effort.clone(),
                dim_state: state,
            };
            let agg = self.row_groups.entry(key).or_default();
            add_opt_i64(&mut agg.samples, row.samples);
            add_opt_i64(&mut agg.input, row.input);
            add_opt_i64(&mut agg.cached, row.cached);
            add_opt_i64(&mut agg.output, row.output);
            add_opt_i64(&mut agg.reasoning, row.reasoning);
            if row.input.is_some() {
                agg.count_input = agg.count_input.saturating_add(1);
            }
            if row.output.is_some() {
                agg.count_output = agg.count_output.saturating_add(1);
            }
            let pending = if row.dim_version.map(|v| v < 2).unwrap_or(false) {
                1
            } else {
                0
            };
            let cost_key = CostRowKey {
                session: row.session.clone(),
                model: row.model.clone(),
                tier: row.tier.clone(),
                effort: row.effort.clone(),
                pending,
                long_context: row.long_context,
                invalid: row.invalid,
            };
            let cost = self.cost_rows.entry(cost_key).or_default();
            add_opt_i64(&mut cost.samples, row.samples);
            add_opt_i64(&mut cost.input, row.input);
            add_opt_i64(&mut cost.cached, row.cached);
            add_opt_i64(&mut cost.output, row.output);
        }
        if filters.filtered {
            let key = MetaKey {
                model: row.model.clone(),
                tier: row.tier.clone(),
                effort: row.effort.clone(),
            };
            let agg = self.meta_groups.entry(key).or_default();
            agg.samples = agg.samples.saturating_add(row.samples.unwrap_or(0));
            if row.dim_version.map(|v| v >= 2).unwrap_or(false) {
                agg.enriched = agg.enriched.saturating_add(row.samples.unwrap_or(0));
            }
        }
        Ok(())
    }
}

fn scan_token_events(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    scan: &mut TokenScan<'_>,
) -> Result<(), String> {
    if !has_events {
        return Ok(());
    }
    let mut stmt = tx
        .prepare(
            "SELECT time,model,tier,effort,dim_version,session,input,cached,output,reasoning FROM events INDEXED BY events_token_summary WHERE kind='token' AND time>=? AND time<=?",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![parsed.since, parsed.until])
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let time: i64 = row.get(0).map_err(|e| e.to_string())?;
        let model: Option<String> = row.get(1).map_err(|e| e.to_string())?;
        let tier: Option<String> = row.get(2).map_err(|e| e.to_string())?;
        let effort: Option<String> = row.get(3).map_err(|e| e.to_string())?;
        let dim_version: Option<i64> = row.get(4).map_err(|e| e.to_string())?;
        let session: Option<String> = row.get(5).map_err(|e| e.to_string())?;
        let input: Option<i64> = row.get(6).map_err(|e| e.to_string())?;
        let cached: Option<i64> = row.get(7).map_err(|e| e.to_string())?;
        let output: Option<i64> = row.get(8).map_err(|e| e.to_string())?;
        let reasoning: Option<i64> = row.get(9).map_err(|e| e.to_string())?;
        let long_context = Some(if input.map(|v| v > 272_000).unwrap_or(false) {
            1
        } else {
            0
        });
        let invalid = Some(
            if cached.map(|c| input.map(|i| c > i).unwrap_or(false)).unwrap_or(false) {
                1
            } else {
                0
            },
        );
        scan.push(TokenSourceRow {
            time,
            session,
            model,
            tier,
            effort,
            dim_version,
            long_context,
            invalid,
            samples: Some(1),
            input,
            cached,
            output,
            reasoning,
        })?;
    }
    Ok(())
}

fn scan_token_rollups(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_rollups: bool,
    scan: &mut TokenScan<'_>,
) -> Result<(), String> {
    if !has_rollups {
        return Ok(());
    }
    let mut stmt = tx
        .prepare(
            "SELECT time,session,model,tier,effort,dim_version,long_context,invalid,samples,input,cached,output,reasoning FROM token_rollups WHERE time>=? AND time<=?",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![parsed.since, parsed.until])
        .map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let time: i64 = row.get(0).map_err(|e| e.to_string())?;
        let session: Option<String> = row.get(1).map_err(|e| e.to_string())?;
        let model: Option<String> = row.get(2).map_err(|e| e.to_string())?;
        let tier: Option<String> = row.get(3).map_err(|e| e.to_string())?;
        let effort: Option<String> = row.get(4).map_err(|e| e.to_string())?;
        let dim_version: Option<i64> = row.get(5).map_err(|e| e.to_string())?;
        let long_context: Option<i64> = row.get(6).map_err(|e| e.to_string())?;
        let invalid: Option<i64> = row.get(7).map_err(|e| e.to_string())?;
        let samples: Option<i64> = row.get(8).map_err(|e| e.to_string())?;
        let input: Option<i64> = row.get(9).map_err(|e| e.to_string())?;
        let cached: Option<i64> = row.get(10).map_err(|e| e.to_string())?;
        let output: Option<i64> = row.get(11).map_err(|e| e.to_string())?;
        let reasoning: Option<i64> = row.get(12).map_err(|e| e.to_string())?;
        scan.push(TokenSourceRow {
            time,
            session,
            model,
            tier,
            effort,
            dim_version,
            long_context,
            invalid,
            samples,
            input,
            cached,
            output,
            reasoning,
        })?;
    }
    Ok(())
}

#[derive(Default, Clone)]
struct StatFields {
    samples: i64,
    input: i64,
    cached: i64,
    output: i64,
    reasoning: i64,
    count_input: i64,
    count_output: i64,
}

impl StatFields {
    fn add(&mut self, other: &StatFields) {
        self.samples = self.samples.saturating_add(other.samples);
        self.input = self.input.saturating_add(other.input);
        self.cached = self.cached.saturating_add(other.cached);
        self.output = self.output.saturating_add(other.output);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
        self.count_input = self.count_input.saturating_add(other.count_input);
        self.count_output = self.count_output.saturating_add(other.count_output);
    }
    fn order_tokens(&self) -> Option<i64> {
        if self.count_input != 0 && self.count_output != 0 {
            Some(self.input.saturating_add(self.output))
        } else {
            None
        }
    }
}

struct DateEntry {
    date: Option<String>,
    fields: StatFields,
}

struct HourEntry {
    date: Option<String>,
    hour: Option<String>,
    model: Option<String>,
    fields: StatFields,
}

struct GroupEntry {
    model: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    pending: i64,
    fields: StatFields,
}

struct ModelEntry {
    model: Option<String>,
    pending: i64,
    fields: StatFields,
}

#[derive(Hash, Eq, PartialEq, Clone)]
struct PriceGroupKey {
    model: Option<String>,
    tier: Option<String>,
    effort: Option<String>,
    pending: i64,
}

#[derive(Default, Clone)]
struct ModelCost {
    usd: f64,
    priced_samples: i64,
    unpriced_samples: i64,
}

fn insert_stat_fields(map: &mut Map<String, Value>, fields: &StatFields) {
    map.insert("samples".into(), json!(fields.samples));
    map.insert("input".into(), json!(fields.input));
    map.insert("cached".into(), json!(fields.cached));
    map.insert("output".into(), json!(fields.output));
    map.insert("reasoning".into(), json!(fields.reasoning));
    map.insert(
        "total".into(),
        json!(fields.input.saturating_add(fields.output)),
    );
    if fields.cached <= fields.input {
        map.insert(
            "uncached".into(),
            json!(fields.input.saturating_sub(fields.cached)),
        );
    } else {
        map.insert("uncached".into(), Value::Null);
    }
    if fields.input > 0 && fields.cached <= fields.input {
        map.insert(
            "cacheHitRate".into(),
            js_number(fields.cached as f64 / fields.input as f64),
        );
    } else {
        map.insert("cacheHitRate".into(), Value::Null);
    }
    if fields.output > 0 && fields.reasoning <= fields.output {
        map.insert(
            "reasoningShare".into(),
            js_number(fields.reasoning as f64 / fields.output as f64),
        );
    } else {
        map.insert("reasoningShare".into(), Value::Null);
    }
    map.insert("cacheAnomaly".into(), Value::Bool(fields.cached > fields.input));
}

fn load_old_long(
    tx: &Transaction<'_>,
    has_events: bool,
    has_rollups: bool,
) -> Result<HashSet<(Option<String>, Option<String>)>, String> {
    let mut set = HashSet::new();
    if has_events {
        let mut stmt = tx
            .prepare("SELECT session,model FROM events INDEXED BY events_token_summary WHERE kind='token' AND input>272000 AND (model LIKE '%gpt-5.4' OR model LIKE '%gpt-5.5')")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let session: Option<String> = row.get(0).map_err(|e| e.to_string())?;
            let model: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            set.insert((session, model));
        }
    }
    if has_rollups {
        let mut stmt = tx
            .prepare("SELECT session,model FROM token_rollups WHERE long_context=1 AND (model LIKE '%gpt-5.4' OR model LIKE '%gpt-5.5')")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let session: Option<String> = row.get(0).map_err(|e| e.to_string())?;
            let model: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            set.insert((session, model));
        }
    }
    Ok(set)
}

fn cmp_cost_key(a: &CostRowKey, b: &CostRowKey) -> Ordering {
    cmp_opt_str(&a.session, &b.session)
        .then_with(|| cmp_opt_str(&a.model, &b.model))
        .then_with(|| cmp_opt_str(&a.tier, &b.tier))
        .then_with(|| cmp_opt_str(&a.effort, &b.effort))
        .then_with(|| a.pending.cmp(&b.pending))
        .then_with(|| cmp_opt_i64(a.long_context, b.long_context))
        .then_with(|| cmp_opt_i64(a.invalid, b.invalid))
}

#[allow(clippy::too_many_arguments)]
fn token_summary(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    has_rollups: bool,
    want_analytics: bool,
    filters: Option<&TokenFilters>,
    daily: Option<&mut Vec<DailyAgg>>,
) -> Result<Option<Value>, String> {
    let mut scan = TokenScan::new(&parsed.buckets, filters, want_analytics, daily);
    scan_token_events(tx, parsed, has_events, &mut scan)?;
    scan_token_rollups(tx, parsed, has_rollups, &mut scan)?;
    if !want_analytics {
        return Ok(None);
    }
    let filters = match filters {
        Some(filters) => filters,
        None => return Ok(None),
    };
    let basis = filters.basis.as_str();
    if basis != "codex" && basis != "api" {
        return Err("计价口径无效".into());
    }
    let prices = token_price_entries(&parsed.price_day);
    let rates = rates_map(&prices);

    let mut totals_parts = StatFields::default();
    let mut dates_map: HashMap<Option<String>, DateEntry> = HashMap::new();
    let mut hours_map: HashMap<(Option<String>, Option<String>), HourEntry> = HashMap::new();
    let mut groups_map: HashMap<(Option<String>, Option<String>, Option<String>, i64), GroupEntry> =
        HashMap::new();
    let mut models_map: HashMap<(Option<String>, i64), ModelEntry> = HashMap::new();
    let mut option_models: HashSet<Option<String>> = HashSet::new();
    let mut option_tiers: HashSet<Option<String>> = HashSet::new();
    let mut option_efforts: HashSet<Option<String>> = HashSet::new();
    let mut enriched_samples: i64 = 0;

    for (key, agg) in &scan.row_groups {
        let fields = StatFields {
            samples: agg.samples.unwrap_or(0),
            input: agg.input.unwrap_or(0),
            cached: agg.cached.unwrap_or(0),
            output: agg.output.unwrap_or(0),
            reasoning: agg.reasoning.unwrap_or(0),
            count_input: agg.count_input,
            count_output: agg.count_output,
        };
        totals_parts.add(&fields);
        let date = key
            .hour
            .as_deref()
            .map(|hour| hour.chars().take(10).collect::<String>());
        let date_entry = dates_map
            .entry(date.clone())
            .or_insert_with(|| DateEntry {
                date: date.clone(),
                fields: StatFields::default(),
            });
        date_entry.fields.add(&fields);
        let hour_key = (key.hour.clone(), key.model.clone());
        let hour_entry = hours_map
            .entry(hour_key)
            .or_insert_with(|| HourEntry {
                date: date.clone(),
                hour: key.hour.clone(),
                model: key.model.clone(),
                fields: StatFields::default(),
            });
        hour_entry.fields.add(&fields);
        let pending = if key.dim_state == 1 { 1 } else { 0 };
        let group_key = (
            key.model.clone(),
            key.tier.clone(),
            key.effort.clone(),
            pending,
        );
        let group_entry = groups_map
            .entry(group_key)
            .or_insert_with(|| GroupEntry {
                model: key.model.clone(),
                tier: key.tier.clone(),
                effort: key.effort.clone(),
                pending,
                fields: StatFields::default(),
            });
        group_entry.fields.add(&fields);
        let model_key = (key.model.clone(), pending);
        let model_entry = models_map
            .entry(model_key)
            .or_insert_with(|| ModelEntry {
                model: key.model.clone(),
                pending,
                fields: StatFields::default(),
            });
        model_entry.fields.add(&fields);
        if key.dim_state == 2 {
            enriched_samples = enriched_samples.saturating_add(fields.samples);
            option_models.insert(key.model.clone());
            option_tiers.insert(key.tier.clone());
            option_efforts.insert(key.effort.clone());
        }
    }

    let mut totals_map = Map::new();
    insert_stat_fields(&mut totals_map, &totals_parts);

    let mut coverage_samples: i64 = 0;
    let mut coverage_enriched: i64 = 0;
    if filters.filtered {
        for (key, agg) in &scan.meta_groups {
            coverage_samples = coverage_samples.saturating_add(agg.samples);
            coverage_enriched = coverage_enriched.saturating_add(agg.enriched);
            if agg.enriched > 0 {
                option_models.insert(key.model.clone());
                option_tiers.insert(key.tier.clone());
                option_efforts.insert(key.effort.clone());
            }
        }
    } else {
        coverage_samples = totals_parts.samples;
        coverage_enriched = enriched_samples;
    }

    let mut dates: Vec<&DateEntry> = dates_map.values().collect();
    dates.sort_by(|a, b| cmp_opt_str(&a.date, &b.date));
    let mut series_values = Vec::new();
    for entry in dates {
        let mut map = Map::new();
        map.insert("date".into(), opt_str_value(&entry.date));
        insert_stat_fields(&mut map, &entry.fields);
        series_values.push(Value::Object(map));
    }

    let mut hours: Vec<&HourEntry> = hours_map.values().collect();
    hours.sort_by(|a, b| {
        cmp_opt_str(&a.hour, &b.hour).then_with(|| cmp_opt_str(&a.model, &b.model))
    });
    let mut model_series_values = Vec::new();
    for entry in hours {
        let mut map = Map::new();
        map.insert("date".into(), opt_str_value(&entry.date));
        map.insert("hour".into(), opt_str_value(&entry.hour));
        map.insert("model".into(), opt_str_value(&entry.model));
        insert_stat_fields(&mut map, &entry.fields);
        apply_present(&mut map);
        model_series_values.push(Value::Object(map));
    }

    let mut groups: Vec<&GroupEntry> = groups_map.values().collect();
    groups.sort_by(|a, b| {
        let tokens_order = match (a.fields.order_tokens(), b.fields.order_tokens()) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(x), Some(y)) => y.cmp(&x),
        };
        tokens_order
            .then_with(|| cmp_opt_str(&a.model, &b.model))
            .then_with(|| cmp_opt_str(&a.tier, &b.tier))
            .then_with(|| cmp_opt_str(&a.effort, &b.effort))
            .then_with(|| a.pending.cmp(&b.pending))
    });
    let groups_truncated = groups.len() > 100;

    let mut model_groups: Vec<&ModelEntry> = models_map.values().collect();
    model_groups.sort_by(|a, b| {
        let tokens_order = match (a.fields.order_tokens(), b.fields.order_tokens()) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(x), Some(y)) => y.cmp(&x),
        };
        tokens_order
            .then_with(|| cmp_opt_str(&a.model, &b.model))
            .then_with(|| a.pending.cmp(&b.pending))
    });

    // tokenCosts() aggregation in SQLite GROUP BY order.
    let mut cost_keys: Vec<CostRowKey> = scan.cost_rows.keys().cloned().collect();
    cost_keys.sort_by(cmp_cost_key);
    let mut need_old_long = false;
    for key in &cost_keys {
        if let Some((_, rate)) = price_rate(key.model.as_deref(), &rates) {
            if rate.session_long {
                need_old_long = true;
                break;
            }
        }
    }
    let old_long = if need_old_long {
        Some(load_old_long(tx, has_events, has_rollups)?)
    } else {
        None
    };
    let mut cost_total = CostAccum::default();
    let mut cost_groups_map: HashMap<PriceGroupKey, CostAccum> = HashMap::new();
    let mut cost_group_order: Vec<PriceGroupKey> = Vec::new();
    for key in &cost_keys {
        let agg = match scan.cost_rows.get(key) {
            Some(agg) => agg,
            None => continue,
        };
        let priced = price_rate(key.model.as_deref(), &rates);
        let session_long = priced
            .as_ref()
            .map(|(_, rate)| rate.session_long)
            .unwrap_or(false);
        let effective_long = if session_long {
            old_long
                .as_ref()
                .map(|set| set.contains(&(key.session.clone(), key.model.clone())))
                .unwrap_or(false)
        } else {
            matches!(key.long_context, Some(value) if value != 0)
        };
        let invalid_bool = matches!(key.invalid, Some(value) if value != 0);
        let pending_bool = key.pending != 0;
        let samples = agg.samples.unwrap_or(0);
        let input = agg.input.unwrap_or(0);
        let cached = agg.cached.unwrap_or(0);
        let output = agg.output.unwrap_or(0);
        let tokens = input.saturating_add(output);
        let estimate = estimate_token_cost(
            &key.model,
            &key.tier,
            pending_bool,
            invalid_bool,
            effective_long,
            input as f64,
            cached as f64,
            output as f64,
            &priced,
            basis,
        );
        accumulate_cost(&mut cost_total, estimate.as_ref(), samples, tokens);
        let pg_key = PriceGroupKey {
            model: key.model.clone(),
            tier: key.tier.clone(),
            effort: key.effort.clone(),
            pending: key.pending,
        };
        if !cost_groups_map.contains_key(&pg_key) {
            cost_group_order.push(pg_key.clone());
        }
        let group = cost_groups_map.entry(pg_key).or_default();
        accumulate_cost(group, estimate.as_ref(), samples, tokens);
    }

    let mut model_costs: HashMap<(Option<String>, i64), ModelCost> = HashMap::new();
    for pg_key in &cost_group_order {
        if let Some(group) = cost_groups_map.get(pg_key) {
            let entry = model_costs
                .entry((pg_key.model.clone(), pg_key.pending))
                .or_default();
            entry.usd += group.usd;
            entry.priced_samples = entry.priced_samples.saturating_add(group.priced_samples);
            entry.unpriced_samples = entry.unpriced_samples.saturating_add(group.unpriced_samples);
        }
    }

    let mut group_values = Vec::new();
    for (idx, entry) in groups.iter().enumerate() {
        let mut map = Map::new();
        map.insert("model".into(), opt_str_value(&entry.model));
        map.insert("tier".into(), opt_str_value(&entry.tier));
        map.insert("effort".into(), opt_str_value(&entry.effort));
        map.insert("pending".into(), json!(entry.pending));
        insert_stat_fields(&mut map, &entry.fields);
        let pg_key = PriceGroupKey {
            model: entry.model.clone(),
            tier: entry.tier.clone(),
            effort: entry.effort.clone(),
            pending: entry.pending,
        };
        if let Some(cost) = cost_groups_map.get(&pg_key) {
            map.insert("cost".into(), cost_value(cost));
        }
        apply_present(&mut map);
        if idx < 100 {
            group_values.push(Value::Object(map));
        }
    }

    let mut model_group_values = Vec::new();
    for entry in model_groups {
        let mut map = Map::new();
        map.insert("model".into(), opt_str_value(&entry.model));
        map.insert("pending".into(), json!(entry.pending));
        insert_stat_fields(&mut map, &entry.fields);
        if let Some(cost) = model_costs.get(&(entry.model.clone(), entry.pending)) {
            map.insert(
                "cost".into(),
                json!({
                    "usd": if cost.priced_samples != 0 { js_number(cost.usd) } else { Value::Null },
                    "pricedSamples": cost.priced_samples,
                    "unpricedSamples": cost.unpriced_samples,
                }),
            );
        } else {
            map.insert("cost".into(), Value::Null);
        }
        apply_present(&mut map);
        model_group_values.push(Value::Object(map));
    }

    fn options_for(values: HashSet<Option<String>>, pending: bool) -> Value {
        let mut sorted: Vec<Option<String>> = values.into_iter().collect();
        sorted.sort_by(cmp_opt_str);
        let mut out = Vec::new();
        for value in sorted {
            match value {
                None => out.push(json!({"value": "missing", "label": "未记录"})),
                Some(raw) => {
                    let (model, _) = split_model_slug(&raw);
                    let label = model.unwrap_or_else(|| raw.clone());
                    out.push(json!({"value": format!("v:{raw}"), "label": label}));
                }
            }
        }
        if pending {
            out.push(json!({"value": "pending", "label": "待回填"}));
        }
        Value::Array(out)
    }
    let pending_option = coverage_enriched < coverage_samples;
    let options = json!({
        "model": options_for(option_models, pending_option),
        "tier": options_for(option_tiers, pending_option),
        "effort": options_for(option_efforts, pending_option),
    });

    let mut cost_top = match cost_value(&cost_total) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    cost_top.insert("basis".into(), Value::String(basis.to_string()));
    cost_top.insert("date".into(), Value::String(PRICE_DATE.to_string()));
    cost_top.insert(
        "source".into(),
        Value::String(
            if basis == "codex" {
                CODEX_PRICE_SOURCE
            } else {
                OPENAI_PRICE_SOURCE
            }
            .to_string(),
        ),
    );
    cost_top.insert("currency".into(), Value::String("USD".to_string()));
    cost_top.insert("rates".into(), build_rates(&prices, basis));

    let mut filters_out = Map::new();
    for (key, value) in &parsed.raw_filters {
        filters_out.insert(key.clone(), value.clone());
    }

    Ok(Some(json!({
        "cost": Value::Object(cost_top),
        "totals": Value::Object(totals_map),
        "series": series_values,
        "modelSeries": model_series_values,
        "groups": group_values,
        "groupsTruncated": groups_truncated,
        "modelGroups": model_group_values,
        "options": options,
        "coverage": {"samples": coverage_samples, "enriched": coverage_enriched},
        "filters": Value::Object(filters_out),
    })))
}

// ---------------------------------------------------------------------------
// Tools / skills scans
// ---------------------------------------------------------------------------

#[derive(Default, Clone)]
struct ToolDay {
    writes: i64,
    reads: i64,
    commands: i64,
    other: i64,
    tool_calls: i64,
}

struct ToolScan {
    days: Vec<ToolDay>,
    tools: Vec<Value>,
}

fn scan_tools(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
) -> Result<ToolScan, String> {
    let day_len = parsed.buckets.day_starts.len();
    let mut days = vec![ToolDay::default(); day_len];
    let mut counts: HashMap<(Option<String>, Option<String>), i64> = HashMap::new();
    if has_events {
        let mut stmt = tx
            .prepare("SELECT time,tool,category FROM events INDEXED BY events_tool_summary WHERE kind='tool' AND time>=? AND time<=?")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![parsed.since, parsed.until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let time: i64 = row.get(0).map_err(|e| e.to_string())?;
            let tool: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            let category: Option<String> = row.get(2).map_err(|e| e.to_string())?;
            let idx = parsed.buckets.day_index(time)?;
            if let Some(day) = days.get_mut(idx) {
                day.tool_calls = day.tool_calls.saturating_add(1);
                match category.as_deref() {
                    Some("write") => day.writes = day.writes.saturating_add(1),
                    Some("read") => day.reads = day.reads.saturating_add(1),
                    Some("command") => day.commands = day.commands.saturating_add(1),
                    Some("other") => day.other = day.other.saturating_add(1),
                    _ => {}
                }
            }
            let entry = counts.entry((tool, category)).or_insert(0);
            *entry = entry.saturating_add(1);
        }
    }
    let mut list: Vec<((Option<String>, Option<String>), i64)> = counts.into_iter().collect();
    list.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| cmp_opt_str(&a.0 .0, &b.0 .0))
            .then_with(|| cmp_opt_str(&a.0 .1, &b.0 .1))
    });
    let mut tools = Vec::new();
    for ((name, category), count) in list.into_iter().take(30) {
        tools.push(json!({
            "name": opt_str_value(&name),
            "category": opt_str_value(&category),
            "count": count,
        }));
    }
    Ok(ToolScan { days, tools })
}

fn tools_series(
    parsed: &ParsedInput,
    tool_scan: &ToolScan,
) -> (Vec<Value>, Map<String, Value>) {
    let buckets = parsed.buckets.buckets_in_range();
    let mut series = Vec::new();
    let mut total_reads: i64 = 0;
    let mut total_writes: i64 = 0;
    let mut total_commands: i64 = 0;
    let mut total_other: i64 = 0;
    let mut total_calls: i64 = 0;
    for bucket in &buckets {
        let day = tool_scan
            .days
            .get(bucket.index)
            .cloned()
            .unwrap_or_default();
        total_reads = total_reads.saturating_add(day.reads);
        total_writes = total_writes.saturating_add(day.writes);
        total_commands = total_commands.saturating_add(day.commands);
        total_other = total_other.saturating_add(day.other);
        total_calls = total_calls.saturating_add(day.tool_calls);
        series.push(json!({
            "date": bucket.date,
            "reads": day.reads,
            "writes": day.writes,
            "commands": day.commands,
            "other": day.other,
            "toolCalls": day.tool_calls,
        }));
    }
    let mut totals = Map::new();
    totals.insert("reads".into(), json!(total_reads));
    totals.insert("writes".into(), json!(total_writes));
    totals.insert("commands".into(), json!(total_commands));
    totals.insert("other".into(), json!(total_other));
    totals.insert("toolCalls".into(), json!(total_calls));
    (series, totals)
}

fn skill_summary(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    has_files: bool,
    coverage: Option<&SkillCoverage>,
) -> Result<Value, String> {
    let mut rows: Vec<(Option<String>, Option<i64>, Option<String>, i64)> = Vec::new();
    if has_events {
        let mut stmt = tx
            .prepare("SELECT time,tool,session,rowid FROM events INDEXED BY events_skill_summary WHERE kind='skill' AND time>=? AND time<=?")
            .map_err(|e| e.to_string())?;
        let mut query = stmt
            .query(params![parsed.since, parsed.until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = query.next().map_err(|e| e.to_string())? {
            let time: Option<i64> = row.get(0).map_err(|e| e.to_string())?;
            let tool: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            let session: Option<String> = row.get(2).map_err(|e| e.to_string())?;
            let rowid: i64 = row.get(3).map_err(|e| e.to_string())?;
            rows.push((tool, time, session, rowid));
        }
    }
    let reads = rows.len() as i64;
    let mut skill_names: HashSet<String> = HashSet::new();
    let mut sessions: HashSet<String> = HashSet::new();
    let mut ranking_map: HashMap<Option<String>, (i64, HashSet<String>, Option<i64>)> =
        HashMap::new();
    for (tool, time, session, _) in &rows {
        if let Some(tool) = tool {
            skill_names.insert(tool.clone());
        }
        if let Some(session) = session {
            sessions.insert(session.clone());
        }
        let entry = ranking_map
            .entry(tool.clone())
            .or_insert_with(|| (0, HashSet::new(), None));
        entry.0 = entry.0.saturating_add(1);
        if let Some(session) = session {
            entry.1.insert(session.clone());
        }
        if let Some(time) = time {
            entry.2 = Some(match entry.2 {
                Some(prev) => prev.max(*time),
                None => *time,
            });
        }
    }
    let mut ranking_list: Vec<(Option<String>, i64, i64, Option<i64>)> = ranking_map
        .into_iter()
        .map(|(name, (reads, sessions, last_read))| {
            (name, reads, sessions.len() as i64, last_read)
        })
        .collect();
    ranking_list.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| cmp_opt_str(&a.0, &b.0))
    });
    let mut ranking = Vec::new();
    for (name, reads, sessions, last_read) in ranking_list.into_iter().take(50) {
        ranking.push(json!({
            "name": opt_str_value(&name),
            "reads": reads,
            "sessions": sessions,
            "lastRead": match last_read { Some(v) => json!(v), None => Value::Null },
        }));
    }
    let mut recent_rows = rows.clone();
    recent_rows.sort_by(|a, b| {
        let ta = a.1;
        let tb = b.1;
        match (ta, tb) {
            (Some(x), Some(y)) => y.cmp(&x),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        }
        // events_kind_time is scanned backwards for ORDER BY time DESC;
        // equal timestamps therefore arrive in descending rowid order.
        .then_with(|| b.3.cmp(&a.3))
    });
    let mut recent = Vec::new();
    for (tool, time, session, _) in recent_rows.into_iter().take(100) {
        recent.push(json!({
            "name": opt_str_value(&tool),
            "time": match time { Some(v) => json!(v), None => Value::Null },
            "session": opt_str_value(&session),
        }));
    }
    let coverage_value = match coverage {
        Some(coverage) => json!({
            "files": coverage.files,
            "completed": coverage.completed,
        }),
        None => {
            let computed = load_skill_coverage(tx, has_files)?;
            json!({
                "files": computed.files,
                "completed": computed.completed,
            })
        }
    };
    Ok(json!({
        "totals": {
            "reads": reads,
            "skills": skill_names.len() as i64,
            "sessions": sessions.len() as i64,
        },
        "ranking": ranking,
        "recent": recent,
        "coverage": coverage_value,
        "definition": SKILL_DEFINITION,
    }))
}

// ---------------------------------------------------------------------------
// Branch outputs
// ---------------------------------------------------------------------------

fn run_tokens_view(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    has_rollups: bool,
    files: &FileStats,
    version: i64,
    meta: Value,
) -> Result<Value, String> {
    let filters = parse_token_filters_from_parsed(parsed)?;
    let tokens = token_summary(
        tx,
        parsed,
        has_events,
        has_rollups,
        true,
        Some(&filters),
        None,
    )?
    .unwrap_or(Value::Null);
    Ok(json!({
        "range": parsed.range,
        "since": parsed.since,
        "until": parsed.until,
        "tokens": tokens,
        "series": [],
        "totals": {},
        "tools": [],
        "scope": files.scope_min(),
        "retention": {"enabled": true, "refreshSeconds": 300},
        "version": version,
        "meta": meta,
    }))
}

fn parse_token_filters_from_parsed(parsed: &ParsedInput) -> Result<TokenFilters, String> {
    let mut map = Map::new();
    for (key, value) in &parsed.raw_filters {
        map.insert(key.clone(), value.clone());
    }
    parse_token_filters(&Value::Object(map))
}

#[allow(clippy::too_many_arguments)]
fn run_tools_view(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    raw_view: Option<&str>,
    has_events: bool,
    has_files: bool,
    files: &FileStats,
    skill_coverage: Option<&SkillCoverage>,
    version: i64,
    meta: Value,
) -> Result<Value, String> {
    let is_skills = raw_view == Some("skills");
    let (series, tools, totals) = if is_skills {
        (Vec::new(), Vec::new(), Map::new())
    } else {
        let scan = scan_tools(tx, parsed, has_events)?;
        let (series, totals) = tools_series(parsed, &scan);
        (series, scan.tools, totals)
    };
    let mut result = Map::new();
    result.insert("range".into(), Value::String(parsed.range.clone()));
    result.insert("since".into(), json!(parsed.since));
    result.insert("until".into(), json!(parsed.until));
    result.insert("series".into(), Value::Array(series));
    result.insert("tools".into(), Value::Array(tools));
    result.insert("totals".into(), Value::Object(totals));
    result.insert("scope".into(), files.scope_min());
    if is_skills {
        result.insert(
            "skills".into(),
            skill_summary(tx, parsed, has_events, has_files, skill_coverage)?,
        );
    }
    result.insert(
        "retention".into(),
        json!({"enabled": true, "refreshSeconds": 300}),
    );
    result.insert("changeDefinition".into(), Value::String(CHANGE_DEFINITION.into()));
    result.insert("version".into(), json!(version));
    result.insert("meta".into(), meta);
    Ok(Value::Object(result))
}

#[allow(clippy::too_many_arguments)]
fn run_all(
    tx: &Transaction<'_>,
    parsed: &ParsedInput,
    has_events: bool,
    has_rollups: bool,
    has_files: bool,
    files: &FileStats,
    skill_coverage: Option<&SkillCoverage>,
    skills_included: bool,
    tokens_included: bool,
    version: i64,
    meta: Value,
) -> Result<Value, String> {
    let day_len = parsed.buckets.day_starts.len();
    let mut daily: Vec<DailyAgg> = (0..day_len).map(|_| DailyAgg::default()).collect();
    let mut all_activity_sessions: HashSet<String> = HashSet::new();
    if has_events {
        let mut stmt = tx
            .prepare("SELECT time,session FROM events INDEXED BY events_token_summary WHERE kind='activity' AND time>=? AND time<=?")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![parsed.since, parsed.until])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let time: i64 = row.get(0).map_err(|e| e.to_string())?;
            let session: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            let idx = parsed.buckets.day_index(time)?;
            if let Some(day) = daily.get_mut(idx) {
                day.active_times.insert(time);
                if let Some(session) = session {
                    day.active_sessions.insert(session.clone());
                    all_activity_sessions.insert(session);
                }
            }
        }
    }
    let tool_scan = scan_tools(tx, parsed, has_events)?;

    let tokens_filters = if tokens_included {
        Some(parse_token_filters_from_parsed(parsed)?)
    } else {
        None
    };
    let tokens_value = token_summary(
        tx,
        parsed,
        has_events,
        has_rollups,
        tokens_included,
        tokens_filters.as_ref(),
        Some(&mut daily),
    )?;

    let buckets = parsed.buckets.buckets_in_range();
    let mut series = Vec::new();
    let mut total_active_minutes: i64 = 0;
    let mut total_input: i64 = 0;
    let mut total_cached: i64 = 0;
    let mut total_output: i64 = 0;
    let mut total_reasoning: i64 = 0;
    let mut total_writes: i64 = 0;
    let mut total_reads: i64 = 0;
    let mut total_commands: i64 = 0;
    let mut total_other: i64 = 0;
    let mut total_new_sessions: i64 = 0;
    let mut active_days: i64 = 0;
    for bucket in &buckets {
        let idx = bucket.index;
        let day = daily.get(idx).cloned().unwrap_or_default();
        let tool_day = tool_scan
            .days
            .get(idx)
            .cloned()
            .unwrap_or_default();
        let active_minutes = day.active_times.len() as i64;
        let active_sessions = day.active_sessions.len() as i64;
        let new_sessions = files
            .new_by_day
            .get(&idx)
            .map(|set| set.len() as i64)
            .unwrap_or(0);
        total_active_minutes = total_active_minutes.saturating_add(active_minutes);
        total_input = total_input.saturating_add(day.input);
        total_cached = total_cached.saturating_add(day.cached);
        total_output = total_output.saturating_add(day.output);
        total_reasoning = total_reasoning.saturating_add(day.reasoning);
        total_writes = total_writes.saturating_add(tool_day.writes);
        total_reads = total_reads.saturating_add(tool_day.reads);
        total_commands = total_commands.saturating_add(tool_day.commands);
        total_other = total_other.saturating_add(tool_day.other);
        total_new_sessions = total_new_sessions.saturating_add(new_sessions);
        if active_minutes > 0 {
            active_days = active_days.saturating_add(1);
        }
        series.push(json!({
            "date": bucket.date,
            "activeSessions": active_sessions,
            "activeMinutes": active_minutes,
            "input": day.input,
            "cached": day.cached,
            "output": day.output,
            "reasoning": day.reasoning,
            "writes": tool_day.writes,
            "reads": tool_day.reads,
            "commands": tool_day.commands,
            "other": tool_day.other,
            "newSessions": new_sessions,
        }));
    }
    let total_tool_calls = total_writes
        .saturating_add(total_reads)
        .saturating_add(total_commands)
        .saturating_add(total_other);
    let totals = json!({
        "activeMinutes": total_active_minutes,
        "input": total_input,
        "cached": total_cached,
        "output": total_output,
        "reasoning": total_reasoning,
        "writes": total_writes,
        "reads": total_reads,
        "commands": total_commands,
        "other": total_other,
        "newSessions": total_new_sessions,
        "totalTokens": total_input.saturating_add(total_output),
        "toolCalls": total_tool_calls,
        "activeDays": active_days,
        "activeSessions": all_activity_sessions.len() as i64,
    });

    let mut result = Map::new();
    result.insert("range".into(), Value::String(parsed.range.clone()));
    result.insert("since".into(), json!(parsed.since));
    result.insert("until".into(), json!(parsed.until));
    result.insert("series".into(), Value::Array(series));
    result.insert("tools".into(), Value::Array(tool_scan.tools));
    result.insert("totals".into(), totals);
    result.insert("scope".into(), files.scope_full());
    if skills_included {
        result.insert(
            "skills".into(),
            skill_summary(tx, parsed, has_events, has_files, skill_coverage)?,
        );
    }
    if tokens_included {
        if let Some(tokens) = tokens_value {
            result.insert("tokens".into(), tokens);
        }
    }
    result.insert(
        "retention".into(),
        json!({"enabled": true, "refreshSeconds": 300}),
    );
    result.insert("scopeLabel".into(), Value::String(SCOPE_LABEL.into()));
    result.insert(
        "activityDefinition".into(),
        Value::String(ACTIVITY_DEFINITION.into()),
    );
    result.insert(
        "changeDefinition".into(),
        Value::String(CHANGE_DEFINITION.into()),
    );
    result.insert("version".into(), json!(version));
    result.insert("meta".into(), meta);
    Ok(Value::Object(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static NEXT_DB: AtomicU64 = AtomicU64::new(1);

    fn temp_db_path(name: &str) -> PathBuf {
        let n = NEXT_DB.fetch_add(1, AtomicOrdering::SeqCst);
        std::env::temp_dir().join(format!(
            "cmc-codex-analytics-{}-{}-{}.sqlite",
            std::process::id(),
            name,
            n
        ))
    }

    const SCHEMA: &str = r#"
CREATE TABLE files(path TEXT PRIMARY KEY,identity TEXT,size INTEGER,mtime REAL,offset INTEGER DEFAULT 0,state TEXT,session TEXT,created INTEGER,skipped INTEGER DEFAULT 0,archived INTEGER DEFAULT 0);
CREATE TABLE events(key TEXT PRIMARY KEY,kind TEXT,time INTEGER,session TEXT,input INTEGER DEFAULT 0,cached INTEGER DEFAULT 0,output INTEGER DEFAULT 0,reasoning INTEGER DEFAULT 0,tool TEXT,category TEXT,model TEXT,effort TEXT,tier TEXT,credit_meter TEXT,dim_version INTEGER DEFAULT 0);
CREATE INDEX events_time ON events(time);
CREATE INDEX events_kind_time ON events(kind,time);
CREATE INDEX events_tool_summary ON events(time,tool,category) WHERE kind='tool';
CREATE INDEX events_skill_summary ON events(time,tool,session) WHERE kind='skill';
CREATE INDEX events_token_summary ON events(kind,time,model,tier,effort,dim_version,session,input,cached,output,reasoning);
CREATE TABLE event_revisions(kind TEXT PRIMARY KEY,revision INTEGER NOT NULL);
INSERT INTO event_revisions VALUES('activity',0),('tool',0),('skill',0),('token',0);
CREATE TABLE closed_usage_days(kind TEXT,start INTEGER,end INTEGER,data TEXT,PRIMARY KEY(kind,start));
CREATE TABLE token_rollups(time INTEGER NOT NULL,session TEXT,model TEXT,tier TEXT,effort TEXT,dim_version INTEGER,long_context INTEGER,invalid INTEGER,samples INTEGER,input INTEGER,cached INTEGER,output INTEGER,reasoning INTEGER);
CREATE UNIQUE INDEX token_rollups_bucket ON token_rollups(time,json_array(session,model,tier,effort,dim_version,long_context,invalid));
CREATE TABLE analytics_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
"#;

    const DAY1: i64 = 1_767_225_600_000;
    const DAY2: i64 = DAY1 + 86_400_000;
    const UNTIL: i64 = DAY2 + 86_400_000 - 1;

    fn create_schema(path: &PathBuf) {
        let db = Connection::open(path).unwrap();
        db.execute_batch(SCHEMA).unwrap();
    }

    fn base_input(file: &PathBuf, view: &str) -> Value {
        json!({
            "file": file.to_string_lossy(),
            "range": "month",
            "since": DAY1,
            "until": UNTIL,
            "view": view,
            "model": "all",
            "tier": "all",
            "effort": "all",
            "pricing": "codex",
            "dayStarts": [DAY1, DAY2],
            "localDates": ["2026-01-01", "2026-01-02"],
            "now": DAY2
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_event(
        db: &Connection,
        key: &str,
        kind: &str,
        time: i64,
        session: Option<&str>,
        tool: Option<&str>,
        category: Option<&str>,
        model: Option<&str>,
        tier: Option<&str>,
        effort: Option<&str>,
        dim_version: Option<i64>,
        input: i64,
        cached: i64,
        output: i64,
        reasoning: i64,
    ) {
        db.execute(
            "INSERT INTO events(key,kind,time,session,input,cached,output,reasoning,tool,category,model,effort,tier,dim_version) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![
                key, kind, time, session, input, cached, output, reasoning, tool, category, model,
                effort, tier, dim_version
            ],
        )
        .unwrap();
    }

    fn seed(db: &Connection) {
        db.execute(
            "INSERT INTO files(path,identity,size,mtime,offset,state,session,created,skipped) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params!["f1", "id1", 100i64, 1.0, 40i64, "{\"skillVersion\":1,\"complete\":true}", Some("s1"), DAY1 + 600_000, 1i64],
        )
        .unwrap();
        db.execute(
            "INSERT INTO files(path,identity,size,mtime,offset,state,session,created,skipped) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params!["f2", "id2", 50i64, 1.0, 0i64, "{\"skillVersion\":1,\"complete\":true}", Some("s2"), DAY2 + 600_000, 0i64],
        )
        .unwrap();
        db.execute(
            "INSERT INTO files(path,identity,size,mtime,offset,state,session,created,skipped) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params!["f3", "id3", 20i64, 1.0, 20i64, "{\"skillVersion\":1}", None::<String>, DAY2 + 1_200_000, 2i64],
        )
        .unwrap();

        let t1 = DAY1 + 3_600_000 + 300_000;
        let t1b = DAY1 + 3_600_000 + 360_000;
        let t2 = DAY1 + 7_200_000;
        let t3 = DAY2 + 10_800_000;
        insert_event(db, "a1", "activity", t1, Some("s1"), None, None, None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "a2", "activity", t1, Some("s2"), None, None, None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "a3", "activity", t2, Some("s1"), None, None, None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "a4", "activity", t3, Some("s1"), None, None, None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "a5", "activity", t3, None, None, None, None, None, None, None, 0, 0, 0, 0);

        insert_event(db, "tl1", "tool", t1, Some("s1"), Some("apply_patch"), Some("write"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "tl2", "tool", t1, Some("s1"), Some("apply_patch"), Some("write"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "tl3", "tool", t2, Some("s1"), Some("read_file"), Some("read"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "tl4", "tool", t2, Some("s1"), Some("exec_command"), Some("command"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "tl5", "tool", t2, Some("s1"), Some("weird"), Some("other"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "tl6", "tool", t3, Some("s1"), Some("read_file"), Some("read"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "tl7", "tool", t3, Some("s2"), Some("unknown_cat"), Some("weird"), None, None, None, None, 0, 0, 0, 0);

        insert_event(db, "sk1", "skill", t2, Some("s2"), Some("alpha"), Some("entry-read"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "sk2", "skill", t1, Some("s1"), Some("beta"), Some("entry-read"), None, None, None, None, 0, 0, 0, 0);
        insert_event(db, "sk3", "skill", t1b, Some("s1"), Some("alpha"), Some("entry-read"), None, None, None, None, 0, 0, 0, 0);

        insert_event(db, "te1", "token", t1, Some("s1"), None, None, Some("gpt-6.1-sol"), Some("standard"), Some("high"), Some(3), 1000, 200, 500, 100);
        insert_event(db, "te2", "token", t2, Some("s1"), None, None, Some("provider::gpt-6.1-sol"), Some("fast"), Some("low"), Some(3), 400, 50, 100, 0);
        insert_event(db, "te3", "token", t3, Some("s2"), None, None, Some("gpt-5.4-mini"), None, None, Some(1), 100, 0, 50, 10);
        db.execute(
            "INSERT INTO token_rollups(time,session,model,tier,effort,dim_version,long_context,invalid,samples,input,cached,output,reasoning) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![DAY2 + 18_000_000i64, Some("s2"), Some("gpt-6.1-sol"), Some("standard"), Some("high"), Some(3i64), Some(0i64), Some(0i64), 2i64, 50i64, 5i64, 25i64, 5i64],
        )
        .unwrap();
    }

    fn approx(value: &Value, expected: f64) {
        let actual = value.as_f64().unwrap();
        assert!(
            (actual - expected).abs() < 1e-9,
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn empty_schema_all_view_and_zero_byte_db() {
        let path = temp_db_path("empty");
        create_schema(&path);
        let result = run(&base_input(&path, "all")).unwrap();
        assert_eq!(result["range"], "month");
        assert_eq!(result["series"].as_array().unwrap().len(), 2);
        assert_eq!(result["series"][0]["activeMinutes"], 0);
        assert_eq!(result["tools"].as_array().unwrap().len(), 0);
        assert_eq!(result["totals"]["totalTokens"], 0);
        assert_eq!(result["scope"]["files"], 0);
        assert_eq!(result["scope"]["unknownFiles"], Value::Null);
        assert_eq!(result["skills"]["totals"]["reads"], 0);
        assert_eq!(result["skills"]["coverage"]["completed"], Value::Null);
        assert_eq!(result["tokens"]["totals"]["samples"], 0);
        assert_eq!(result["tokens"]["cost"]["usd"], Value::Null);
        assert_eq!(result["tokens"]["cost"]["pricedSamples"], 0);
        assert!(result["version"].is_i64());
        assert!(result["meta"]["days"].is_i64());
        let _ = fs::remove_file(&path);

        let empty_path = temp_db_path("zero");
        fs::write(&empty_path, []).unwrap();
        let empty = run(&base_input(&empty_path, "all")).unwrap();
        assert_eq!(empty["scope"]["files"], 0);
        assert_eq!(empty["tokens"]["totals"]["samples"], 0);
        let _ = fs::remove_file(&empty_path);
    }

    #[test]
    fn all_view_aggregates_and_version_short_circuit() {
        let path = temp_db_path("all");
        create_schema(&path);
        {
            let db = Connection::open(&path).unwrap();
            seed(&db);
        }
        let input = base_input(&path, "all");
        let result = run(&input).unwrap();
        assert_eq!(result["scope"], json!({
            "files": 3,
            "sessions": 2,
            "bytes": 170,
            "skippedRecords": 3,
            "pendingBytes": 110,
            "unknownFiles": 1
        }));
        assert_eq!(result["series"].as_array().unwrap().len(), 2);
        let day1 = &result["series"][0];
        assert_eq!(day1["date"], "2026-01-01");
        assert_eq!(day1["activeSessions"], 2);
        assert_eq!(day1["activeMinutes"], 2);
        assert_eq!(day1["input"], 1400);
        assert_eq!(day1["cached"], 250);
        assert_eq!(day1["output"], 600);
        assert_eq!(day1["reasoning"], 100);
        assert_eq!(day1["writes"], 2);
        assert_eq!(day1["reads"], 1);
        assert_eq!(day1["commands"], 1);
        assert_eq!(day1["other"], 1);
        assert_eq!(day1["newSessions"], 1);
        let day2 = &result["series"][1];
        assert_eq!(day2["activeSessions"], 1);
        assert_eq!(day2["activeMinutes"], 1);
        assert_eq!(day2["input"], 150);
        assert_eq!(day2["cached"], 5);
        assert_eq!(day2["output"], 75);
        assert_eq!(day2["reasoning"], 15);
        assert_eq!(day2["writes"], 0);
        assert_eq!(day2["reads"], 1);
        assert_eq!(day2["commands"], 0);
        assert_eq!(day2["other"], 0);
        assert_eq!(day2["newSessions"], 1);
        assert_eq!(result["totals"]["activeMinutes"], 3);
        assert_eq!(result["totals"]["input"], 1550);
        assert_eq!(result["totals"]["output"], 675);
        assert_eq!(result["totals"]["totalTokens"], 2225);
        assert_eq!(result["totals"]["toolCalls"], 6);
        assert_eq!(result["totals"]["activeDays"], 2);
        assert_eq!(result["totals"]["activeSessions"], 2);
        assert_eq!(result["totals"]["newSessions"], 2);
        let tools = result["tools"].as_array().unwrap();
        assert_eq!(tools[0]["name"], "apply_patch");
        assert_eq!(tools[0]["count"], 2);
        assert_eq!(tools[1]["name"], "read_file");
        assert_eq!(tools[1]["count"], 2);
        assert_eq!(result["skills"]["totals"], json!({"reads": 3, "skills": 2, "sessions": 2}));
        assert_eq!(result["skills"]["coverage"], json!({"files": 3, "completed": 2}));
        assert_eq!(result["skills"]["ranking"][0]["name"], "alpha");
        assert_eq!(result["skills"]["ranking"][0]["reads"], 2);
        assert_eq!(result["skills"]["ranking"][0]["lastRead"], DAY1 + 7_200_000);
        assert_eq!(result["skills"]["ranking"][1]["name"], "beta");
        assert_eq!(result["skills"]["recent"][0]["name"], "alpha");
        assert_eq!(result["skills"]["recent"][0]["session"], "s2");

        let tokens = &result["tokens"];
        assert_eq!(tokens["totals"]["samples"], 5);
        assert_eq!(tokens["totals"]["input"], 1550);
        assert_eq!(tokens["totals"]["cached"], 255);
        assert_eq!(tokens["totals"]["output"], 675);
        assert_eq!(tokens["totals"]["reasoning"], 115);
        assert_eq!(tokens["totals"]["total"], 2225);
        assert_eq!(tokens["totals"]["uncached"], 1295);
        assert_eq!(tokens["totals"]["cacheAnomaly"], false);
        assert_eq!(tokens["series"].as_array().unwrap().len(), 2);
        assert_eq!(tokens["series"][0]["date"], "2026-01-01");
        assert_eq!(tokens["series"][0]["samples"], 2);
        assert_eq!(tokens["series"][1]["date"], "2026-01-02");
        assert_eq!(tokens["series"][1]["samples"], 3);
        assert_eq!(tokens["modelSeries"].as_array().unwrap().len(), 4);
        assert_eq!(tokens["groups"].as_array().unwrap().len(), 3);
        assert_eq!(tokens["groupsTruncated"], false);
        assert_eq!(tokens["coverage"], json!({"samples": 5, "enriched": 4}));
        assert_eq!(tokens["filters"]["view"], "all");
        let options = &tokens["options"];
        assert!(options["model"].as_array().unwrap().iter().any(|v| v["value"] == "v:gpt-6.1-sol"));
        assert!(options["model"].as_array().unwrap().iter().any(|v| v["value"] == "pending"));
        let model_groups = tokens["modelGroups"].as_array().unwrap();
        let provider_group = model_groups
            .iter()
            .find(|row| row["model"] == "gpt-6.1-sol" && row["provider"] == "provider")
            .unwrap();
        assert_eq!(provider_group["pending"], 0);
        assert_eq!(provider_group["cost"]["pricedSamples"], 1);
        approx(&provider_group["cost"]["usd"], 0.00341);
        let pending_group = model_groups
            .iter()
            .find(|row| row["model"] == "gpt-5.4-mini")
            .unwrap();
        assert_eq!(pending_group["pending"], 1);
        assert_eq!(pending_group["cost"]["usd"], Value::Null);
        assert_eq!(pending_group["cost"]["pricedSamples"], 0);
        assert_eq!(pending_group["cost"]["unpricedSamples"], 1);
        assert_eq!(tokens["cost"]["pricedSamples"], 4);
        assert_eq!(tokens["cost"]["unpricedSamples"], 1);
        approx(&tokens["cost"]["usd"], 0.010391);
        approx(&tokens["cost"]["inputUsd"], 0.0016 + 0.0014 + 0.00009);
        approx(&tokens["cost"]["cachedUsd"], 0.00004 + 0.00001 + 0.000001);
        approx(&tokens["cost"]["outputUsd"], 0.005 + 0.002 + 0.00025);
        assert_eq!(tokens["cost"]["basis"], "codex");
        assert_eq!(tokens["cost"]["currency"], "USD");
        assert!(tokens["cost"]["rates"].as_array().unwrap().iter().any(|r| {
            r["model"] == "gpt-6.1-sol" && r["cached"] == 0.2
        }));

        let version = result["version"].as_i64().unwrap();
        let mut cached_input = input.clone();
        cached_input["version"] = json!(version);
        let unchanged = run(&cached_input).unwrap();
        assert_eq!(unchanged, json!({"version": version, "unchanged": true}));

        let tools_input = base_input(&path, "tools");
        let tools_result = run(&tools_input).unwrap();
        let tools_version = tools_result["version"].as_i64().unwrap();
        assert_eq!(tools_result["series"].as_array().unwrap().len(), 2);
        assert_eq!(tools_result["series"][0]["toolCalls"], 5);
        assert_eq!(tools_result["series"][1]["toolCalls"], 2);
        assert_eq!(tools_result["totals"], json!({"reads": 2, "writes": 2, "commands": 1, "other": 1, "toolCalls": 7}));
        assert_eq!(tools_result["scope"], json!({"files": 3, "skippedRecords": 3}));
        assert_eq!(tools_result["changeDefinition"], CHANGE_DEFINITION);

        {
            let db = Connection::open(&path).unwrap();
            db.execute("UPDATE event_revisions SET revision=revision+1 WHERE kind='token'", [])
                .unwrap();
        }
        let mut stale_tools = tools_input.clone();
        stale_tools["version"] = json!(tools_version);
        let refreshed = run(&stale_tools).unwrap();
        assert_eq!(refreshed, json!({"version": tools_version, "unchanged": true}));
        let mut stale_all = input.clone();
        stale_all["version"] = json!(version);
        let refreshed_all = run(&stale_all).unwrap();
        assert_eq!(refreshed_all.get("unchanged"), None);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn views_filters_activity_and_calendar() {
        let path = temp_db_path("views");
        create_schema(&path);
        {
            let db = Connection::open(&path).unwrap();
            seed(&db);
            db.execute(
                "INSERT INTO closed_usage_days VALUES('token',?1,?2,?3)",
                params![
                    DAY2,
                    DAY2 + 86_399_999i64,
                    "[{\"model\":\"cached::model\",\"input\":7,\"output\":3}]"
                ],
            )
            .unwrap();
        }
        let activity = run(&base_input(&path, "activity")).unwrap();
        assert_eq!(activity["series"][0]["activeMinutes"], 2);
        assert_eq!(activity["series"][0]["activeSessions"], 2);
        assert_eq!(activity["series"][1]["activeMinutes"], 1);
        assert_eq!(activity["series"][1]["activeSessions"], 1);
        assert_eq!(activity["totals"], json!({"activeMinutes": 3, "activeDays": 2, "activeSessions": 2}));
        assert_eq!(activity["scope"]["unknownFiles"], 1);
        assert_eq!(activity["tools"], json!([]));
        assert_eq!(activity["scopeLabel"], SCOPE_LABEL);
        assert_eq!(activity["activityDefinition"], ACTIVITY_DEFINITION);

        let skills = run(&base_input(&path, "skills")).unwrap();
        assert_eq!(skills["series"], json!([]));
        assert_eq!(skills["tools"], json!([]));
        assert_eq!(skills["totals"], json!({}));
        assert_eq!(skills["skills"]["totals"], json!({"reads": 3, "skills": 2, "sessions": 2}));
        assert_eq!(skills["scope"], json!({"files": 3, "skippedRecords": 3}));
        assert_eq!(skills["changeDefinition"], CHANGE_DEFINITION);

        let calendar = run(&base_input(&path, "calendar")).unwrap();
        let model_series = calendar["tokens"]["modelSeries"].as_array().unwrap();
        assert_eq!(model_series.len(), 3);
        assert_eq!(model_series[0], json!({"date": "2026-01-01", "model": "gpt-6.1-sol", "input": 1000, "output": 500}));
        assert_eq!(model_series[1], json!({"date": "2026-01-01", "model": "provider::gpt-6.1-sol", "input": 400, "output": 100}));
        // The closed-day cache replaces the whole second day.
        assert_eq!(model_series[2], json!({"date": "2026-01-02", "model": "cached::model", "input": 7, "output": 3}));
        assert_eq!(calendar["series"], json!([]));
        assert_eq!(calendar["scope"], json!({"files": 3, "skippedRecords": 3}));

        let mut filtered_input = base_input(&path, "tokens");
        filtered_input["model"] = json!("v:provider::gpt-6.1-sol");
        let filtered = run(&filtered_input).unwrap();
        let tokens = &filtered["tokens"];
        assert_eq!(tokens["totals"]["samples"], 1);
        assert_eq!(tokens["totals"]["input"], 400);
        assert_eq!(tokens["coverage"], json!({"samples": 5, "enriched": 4}));
        assert_eq!(tokens["filters"]["model"], "v:provider::gpt-6.1-sol");
        assert_eq!(tokens["modelSeries"].as_array().unwrap().len(), 1);
        assert_eq!(tokens["modelSeries"][0]["model"], "gpt-6.1-sol");
        assert_eq!(tokens["modelSeries"][0]["provider"], "provider");
        assert!(tokens["options"]["model"].as_array().unwrap().iter().any(|v| v["value"] == "pending"));
        assert!(tokens["options"]["tier"].as_array().unwrap().iter().any(|v| v["value"] == "v:fast"));

        let mut pending_input = base_input(&path, "tokens");
        pending_input["model"] = json!("pending");
        let pending = run(&pending_input).unwrap();
        assert_eq!(pending["tokens"]["totals"]["samples"], 1);
        assert_eq!(pending["tokens"]["totals"]["input"], 100);
        assert_eq!(pending["tokens"]["groups"][0]["pending"], 1);
        assert_eq!(pending["tokens"]["cost"]["unpricedSamples"], 1);
        assert_eq!(pending["tokens"]["cost"]["usd"], Value::Null);

        let mut invalid_input = base_input(&path, "tokens");
        invalid_input["model"] = json!("bad-filter");
        assert_eq!(run(&invalid_input).unwrap_err(), "Token 筛选值无效");
        let mut bad_pricing = base_input(&path, "tokens");
        bad_pricing["pricing"] = json!("other");
        assert_eq!(run(&bad_pricing).unwrap_err(), "计价口径无效");
        let mut ignored = base_input(&path, "tools");
        ignored["model"] = json!("bad-filter");
        ignored["pricing"] = json!("other");
        assert!(run(&ignored).is_ok());

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn activity_closed_cache_and_query_plans() {
        let path = temp_db_path("cache");
        create_schema(&path);
        {
            let db = Connection::open(&path).unwrap();
            db.execute(
                "INSERT INTO closed_usage_days VALUES('activity',?1,?2,?3)",
                params![DAY1, DAY1 + 86_399_999i64, "{\"minutes\":5,\"sessions\":[\"cached\"]}"],
            )
            .unwrap();
            let rows = [
                "SELECT time,session FROM events INDEXED BY events_token_summary WHERE kind='activity' AND time>=? AND time<=?",
                "SELECT time,tool,category FROM events INDEXED BY events_tool_summary WHERE kind='tool' AND time>=? AND time<=?",
                "SELECT time,tool,session,rowid FROM events INDEXED BY events_skill_summary WHERE kind='skill' AND time>=? AND time<=?",
                "SELECT time,model,tier,effort,dim_version,session,input,cached,output,reasoning FROM events INDEXED BY events_token_summary WHERE kind='token' AND time>=? AND time<=?",
            ];
            for sql in rows {
                let mut stmt = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
                let details: Vec<String> = stmt
                    .query_map(params![DAY1, UNTIL], |row| row.get::<_, String>(3))
                    .unwrap()
                    .map(|row| row.unwrap())
                    .collect();
                assert!(
                    details.iter().all(|d| !d.contains("TEMP B-TREE")),
                    "unexpected plan for {sql}: {details:?}"
                );
                assert!(
                    details.iter().any(|d| d.contains("COVERING INDEX")),
                    "expected covering index for {sql}: {details:?}"
                );
            }
            let mut stmt = db
                .prepare("EXPLAIN QUERY PLAN SELECT time,session,model,tier,effort,dim_version,long_context,invalid,samples,input,cached,output,reasoning FROM token_rollups WHERE time>=? AND time<=?")
                .unwrap();
            let details: Vec<String> = stmt
                .query_map(params![DAY1, UNTIL], |row| row.get::<_, String>(3))
                .unwrap()
                .map(|row| row.unwrap())
                .collect();
            assert!(details.iter().all(|d| !d.contains("TEMP B-TREE")), "{details:?}");
        }
        let input = base_input(&path, "activity");
        let result = run(&input).unwrap();
        assert_eq!(result["series"][0]["activeMinutes"], 5);
        assert_eq!(result["series"][0]["activeSessions"], 1);
        assert_eq!(result["series"][1]["activeMinutes"], 0);
        assert_eq!(result["totals"], json!({"activeMinutes": 5, "activeDays": 1, "activeSessions": 1}));
        let _ = fs::remove_file(&path);
    }
}
