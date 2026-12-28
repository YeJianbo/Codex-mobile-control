//! Research usage scan and OpenCode activity summary.
//!
//! Modes:
//! - `research`: mirrors `readResearchAgentUsage` in `agent-native-usage.mjs`.
//!   Input: `{mode:"research", dataDir, sinceMs?}`.
//!   Output: `{rows, coverage:{available,periodBasis:"native_requests",databases,errors}}`.
//! - `opencode_activity`: mirrors `collectOpenCodeActivity` +
//!   `openCodeActivitySummary` + `openCodeScope` over retained
//!   `external-history.sqlite`.
//!   Input: `{mode:"opencode_activity", file, since, until, dayStarts,
//!   localDates, version?, coverage?}`.
//!   Output: `openCodeActivitySummary` fields plus `version` (and `scope`).
//!
//! External rows are treated as untrusted data: no unwrap/panic on SQLite,
//! filesystem or JSON input. Read-only connections are used throughout.

use rusqlite::{types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Number, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SAFE_INT_MAX: f64 = 9_007_199_254_740_991.0;
const SAFE_INT_MAX_U64: u64 = 9_007_199_254_740_991;
const RESEARCH_SQL: &str = "SELECT seq,session_id,payload,created FROM agent_events \
    WHERE kind='usage' AND json_extract(payload,'$.scope')='request' \
    AND json_extract(payload,'$.source') LIKE 'api.%' \
    AND COALESCE(json_extract(payload,'$.cumulative'),0)=0";
const UNKNOWN_MODEL: &str = "未知模型";

pub fn run(input: &Value) -> Result<Value, String> {
    match input.get("mode").and_then(Value::as_str) {
        Some("research") => run_research(input),
        Some("opencode_activity") => run_open_code_activity(input),
        _ => Err("invalid mode".into()),
    }
}

// ---------------------------------------------------------------------------
// JS-compatible scalar helpers
// ---------------------------------------------------------------------------

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number
            .as_f64()
            .is_some_and(|value| value != 0.0 && !value.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn js_number(value: f64) -> Value {
    if !value.is_finite() {
        Value::Null
    } else if value == 0.0 {
        json!(0)
    } else if value.fract() == 0.0 && value.abs() <= SAFE_INT_MAX {
        json!(value as i64)
    } else {
        Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null)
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

fn js_string_value(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number
            .as_f64()
            .map(js_number_to_string)
            .unwrap_or_else(|| "NaN".into()),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string_value(Some(item))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn json_compact(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".into())
}

fn js_safe_nonneg_int(value: Option<&Value>) -> Option<f64> {
    let Some(Value::Number(number)) = value else {
        return None;
    };
    if let Some(integer) = number.as_i64() {
        if integer >= 0 && (integer as u64) <= SAFE_INT_MAX_U64 {
            return Some(integer as f64);
        }
        return None;
    }
    if let Some(unsigned) = number.as_u64() {
        if unsigned <= SAFE_INT_MAX_U64 {
            return Some(unsigned as f64);
        }
        return None;
    }
    let float = number.as_f64()?;
    if float.is_finite() && float >= 0.0 && float.fract() == 0.0 && float <= SAFE_INT_MAX {
        Some(float)
    } else {
        None
    }
}

// `count` in the JS usage modules.
fn js_count(value: Option<&Value>) -> f64 {
    js_safe_nonneg_int(value).unwrap_or(0.0)
}

fn js_metric_number(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

fn js_undefined_time_value(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number.as_f64().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn has_orchestrator_word(text: &str) -> bool {
    const WORD: &str = "orchestrator";
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut from = 0usize;
    while let Some(offset) = lower[from..].find(WORD) {
        let start = from + offset;
        let end = start + WORD.len();
        let before_word = start > 0 && {
            let ch = bytes[start - 1];
            ch.is_ascii_alphanumeric() || ch == b'_'
        };
        let after_word = end < bytes.len() && {
            let ch = bytes[end];
            ch.is_ascii_alphanumeric() || ch == b'_'
        };
        if !before_word && !after_word {
            return true;
        }
        from = start + 1;
        if from >= lower.len() {
            break;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Date.parse-compatible ISO timestamp parsing
// ---------------------------------------------------------------------------

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

// Match Date.parse for ISO calendar dates and timestamps with an explicit zone.
// Agent payloads store `created` as `...Z`; non-ISO/ambiguous local values are
// treated as non-finite, matching the JS reader's skip path.
fn parse_js_date_ms(text: &str) -> Option<i64> {
    let text = text.trim();
    let bytes = text.as_bytes();
    let digits = |from: usize, to: usize| -> Option<i64> {
        if to > bytes.len() || from > to {
            return None;
        }
        let mut value: i64 = 0;
        for &ch in &bytes[from..to] {
            if !ch.is_ascii_digit() {
                return None;
            }
            value = value * 10 + i64::from(ch - b'0');
        }
        Some(value)
    };
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = digits(0, 4)?;
    let month = digits(5, 7)?;
    let day = digits(8, 10)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Date.parse rolls calendar overflow (for example 2026-02-30 -> 2026-03-02).
    let days = days_from_civil(year, month, 1) + (day - 1);
    if bytes.len() == 10 {
        return Some(days * 86_400_000);
    }
    if bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ' {
        return None;
    }
    if bytes.len() < 16 || bytes[13] != b':' {
        return None;
    }
    let hour = digits(11, 13)?;
    let minute = digits(14, 16)?;
    if hour > 23 || minute > 59 {
        return None;
    }
    let mut pos = 16usize;
    let mut second: i64 = 0;
    let mut frac_ms: i64 = 0;
    if pos < bytes.len() && bytes[pos] == b':' {
        if bytes.len() < pos + 3 {
            return None;
        }
        second = digits(pos + 1, pos + 3)?;
        if second > 59 {
            return None;
        }
        pos += 3;
        if pos < bytes.len() && bytes[pos] == b'.' {
            pos += 1;
            let start = pos;
            while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                pos += 1;
            }
            if pos == start {
                return None;
            }
            let frac = &text[start..pos];
            let taken = &frac[..frac.len().min(3)];
            frac_ms = taken.parse::<i64>().ok()? * 10i64.pow((3 - taken.len()) as u32);
        }
    }
    if pos >= bytes.len() {
        return None;
    }
    let offset_sec: i64 = match bytes[pos] {
        b'Z' | b'z' => {
            if pos != bytes.len() - 1 {
                return None;
            }
            0
        }
        b'+' | b'-' => {
            let sign: i64 = if bytes[pos] == b'-' { -1 } else { 1 };
            let rest = &text[pos + 1..];
            if !rest.is_ascii() {
                return None;
            }
            let (oh, om) = if rest.len() == 4 && rest.bytes().all(|ch| ch.is_ascii_digit()) {
                (
                    rest[..2].parse::<i64>().ok()?,
                    rest[2..].parse::<i64>().ok()?,
                )
            } else if rest.len() == 5
                && rest.as_bytes()[2] == b':'
                && rest[..2].bytes().all(|ch| ch.is_ascii_digit())
                && rest[3..].bytes().all(|ch| ch.is_ascii_digit())
            {
                (
                    rest[..2].parse::<i64>().ok()?,
                    rest[3..].parse::<i64>().ok()?,
                )
            } else {
                return None;
            };
            if oh > 23 || om > 59 {
                return None;
            }
            sign * (oh * 3600 + om * 60)
        }
        _ => return None,
    };
    Some(
        ((days * 86_400 + hour * 3600 + minute * 60 + second - offset_sec) * 1000) + frac_ms,
    )
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as f64)
        .unwrap_or(0.0)
}

fn utc_date_from_ms(ms: f64) -> String {
    let whole = ms.trunc() as i64;
    let days = whole.div_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

// ---------------------------------------------------------------------------
// Node path.join-compatible path construction (Windows separates with `\`)
// ---------------------------------------------------------------------------

fn normalize_segments<I>(segments: I, absolute: bool, prefix: &str) -> String
where
    I: IntoIterator<Item = String>,
{
    let mut parts: Vec<String> = Vec::new();
    for segment in segments {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            if let Some(last) = parts.last() {
                if last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if !absolute {
                parts.push(segment);
            }
            continue;
        }
        parts.push(segment);
    }
    let joined = parts.join(std::path::MAIN_SEPARATOR_STR);
    if absolute {
        if prefix.is_empty() {
            let sep = std::path::MAIN_SEPARATOR_STR;
            if joined.is_empty() {
                sep.to_string()
            } else {
                format!("{sep}{joined}")
            }
        } else {
            format!("{prefix}{joined}")
        }
    } else if !prefix.is_empty() {
        format!("{prefix}{joined}")
    } else if joined.is_empty() {
        ".".to_string()
    } else {
        joined
    }
}

fn node_path_join(base: &str, parts: &[&str]) -> String {
    #[cfg(windows)]
    {
        let combined = std::iter::once(base)
            .chain(parts.iter().copied())
            .filter(|segment| !segment.is_empty())
            .collect::<Vec<_>>()
            .join("\\");
        let bytes = combined.as_bytes();
        let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
        let mut prefix = String::new();
        let mut rest_start = 0usize;
        let mut absolute = false;
        if drive {
            prefix.push(bytes[0] as char);
            prefix.push(':');
            rest_start = 2;
            if bytes.get(2) == Some(&b'\\') || bytes.get(2) == Some(&b'/') {
                absolute = true;
                prefix.push('\\');
                rest_start = 3;
            }
        } else if combined.starts_with("\\\\") {
            absolute = true;
            prefix.push_str("\\\\");
            rest_start = 2;
        } else if bytes.first() == Some(&b'\\') || bytes.first() == Some(&b'/') {
            absolute = true;
            prefix.push('\\');
            rest_start = 1;
        }
        let rest = &combined[rest_start..];
        let segments = rest
            .split(['\\', '/'])
            .map(|segment| segment.to_string());
        normalize_segments(segments, absolute, &prefix)
    }
    #[cfg(not(windows))]
    {
        let combined = std::iter::once(base)
            .chain(parts.iter().copied())
            .filter(|segment| !segment.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        let absolute = combined.starts_with('/');
        let segments = combined.split('/').map(|segment| segment.to_string());
        normalize_segments(segments, absolute, "")
    }
}

// ---------------------------------------------------------------------------
// Pricing (snapshot of agy-usage.mjs / token-pricing.mjs / model-prices.mjs)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Rate {
    input: f64,
    cached: f64,
    output: f64,
}

#[derive(Clone, Copy)]
struct AgyRate {
    input: f64,
    cached: f64,
    output: f64,
    long: Option<Rate>,
    write: Option<f64>,
}

fn scheduled_gemini_rate(key: &str, day: &str) -> Option<Rate> {
    match key {
        "gemini-4-hydrogen" => Some(Rate {
            input: 1.5,
            cached: 0.075,
            output: 7.5,
        }),
        "gemini-4-argon" => Some(if day >= "2026-12-01" {
            Rate {
                input: 4.0,
                cached: 0.2,
                output: 20.0,
            }
        } else {
            Rate {
                input: 2.0,
                cached: 0.1,
                output: 10.0,
            }
        }),
        "gemini-3.8-flash" => Some(if day >= "2027-01-01" {
            Rate {
                input: 1.5,
                cached: 0.15,
                output: 7.5,
            }
        } else {
            Rate {
                input: 0.75,
                cached: 0.075,
                output: 3.75,
            }
        }),
        _ => None,
    }
}

fn agy_lookup(key: &str, day: &str) -> Option<AgyRate> {
    if let Some(rate) = scheduled_gemini_rate(key, day) {
        return Some(AgyRate {
            input: rate.input,
            cached: rate.cached,
            output: rate.output,
            long: None,
            write: None,
        });
    }
    match key {
        "gemini-3.5-flash" => Some(AgyRate {
            input: 1.5,
            cached: 0.15,
            output: 9.0,
            long: None,
            write: None,
        }),
        "gemini-3.6-flash" => Some(AgyRate {
            input: 0.75,
            cached: 0.075,
            output: 3.75,
            long: None,
            write: None,
        }),
        "gemini-3.1-pro" => Some(AgyRate {
            input: 2.0,
            cached: 0.2,
            output: 12.0,
            long: Some(Rate {
                input: 4.0,
                cached: 0.4,
                output: 18.0,
            }),
            write: None,
        }),
        "claude-opus-4-6" => Some(AgyRate {
            input: 5.0,
            cached: 0.5,
            output: 25.0,
            long: None,
            write: Some(6.25),
        }),
        "claude-sonnet-4-6" | "claude-sonnet-4-5" => Some(AgyRate {
            input: 3.0,
            cached: 0.3,
            output: 15.0,
            long: None,
            write: Some(3.75),
        }),
        _ => None,
    }
}

fn token_lookup_base(key: &str) -> Option<Rate> {
    let rate = |input: f64, cached: f64, output: f64| Rate {
        input,
        cached,
        output,
    };
    match key {
        "gpt-6.2-astra" => Some(rate(8.0, 0.4, 40.0)),
        "gpt-6.2-sol" => Some(rate(2.0, 0.1, 10.0)),
        "gpt-6-astra" => Some(rate(10.0, 1.0, 50.0)),
        "gpt-6.1-sol" => Some(rate(2.0, 0.1, 10.0)),
        "gpt-6.1-terra" => Some(rate(1.0, 0.05, 5.0)),
        "gpt-6-sol" => Some(rate(2.0, 0.2, 10.0)),
        "gpt-6-luna" => Some(rate(0.1, 0.01, 0.5)),
        "gpt-5.6-sol" => Some(rate(5.0, 0.5, 30.0)),
        "gpt-5.6-terra" => Some(rate(2.0, 0.2, 12.0)),
        "gpt-5.6-luna" => Some(rate(0.2, 0.02, 1.2)),
        "gpt-5.5" => Some(rate(5.0, 0.5, 30.0)),
        "gpt-5.4" => Some(rate(2.5, 0.25, 15.0)),
        "gpt-5.4-mini" => Some(rate(0.75, 0.075, 4.5)),
        "gpt-5.2" => Some(rate(1.75, 0.175, 14.0)),
        "deepseek-flash" | "deepseek-v4.1-flash" | "deepseek-v4-flash" => {
            Some(rate(0.3, 0.006, 1.2))
        }
        "deepseek-v4-pro" => Some(rate(1.32, 0.044, 3.96)),
        "grok-4.7" | "grok-4.6" => Some(rate(2.0, 0.5, 6.0)),
        "grok-4.5" => Some(rate(2.0, 0.3, 6.0)),
        "glm-5.3" => Some(rate(1.4, 0.26, 4.4)),
        "glm-5.3-flash" => Some(rate(0.15, 0.03, 0.5)),
        "glm-5.3-flashx" => Some(rate(0.37, 0.075, 1.25)),
        "longcat-2.5-free" | "longcat-2.5-preview-free" | "longcat-2.0-free"
        | "hy4-flash-free" => Some(rate(0.0, 0.0, 0.0)),
        "longcat-2.5-preview" | "longcat-2.0" => Some(rate(0.3, 0.006, 1.2)),
        "muse-spark-1.1" | "muse-spark-1.2" | "muse-spark-1.3" | "muse-spark-open" => {
            Some(rate(1.25, 0.15, 4.25))
        }
        "muse-spark-1.2-contributor" | "muse-spark-1.3-contributor" => {
            Some(rate(0.1, 0.002, 0.2))
        }
        "muse-spark-1.2-contributor-free" | "muse-spark-1.3-contributor-free" => {
            Some(rate(0.0, 0.0, 0.0))
        }
        "muse-ember-1.1" => Some(rate(0.07, 0.002, 0.35)),
        "muse-ember-1.0" => Some(rate(0.1, 0.004, 0.5)),
        "muse-wonder-1.0" => Some(rate(4.0, 0.2, 20.0)),
        "ecnu-max" => Some(rate(0.3, 0.006, 1.2)),
        _ => None,
    }
}

fn token_lookup(key: &str, day: &str) -> Option<Rate> {
    token_lookup_base(key).or_else(|| scheduled_gemini_rate(key, day))
}

fn strip_effort_suffix(candidate: &str) -> String {
    const EFFORTS: [&str; 7] = [
        "minimal", "thinking", "medium", "xhigh", "high", "low", "max",
    ];
    let lower = candidate.to_ascii_lowercase();
    for effort in EFFORTS {
        let suffix = format!("-{effort}");
        if lower.ends_with(&suffix) && candidate.len() >= suffix.len() {
            return candidate[..candidate.len() - suffix.len()].to_string();
        }
    }
    candidate.to_string()
}

fn strip_date_suffix(candidate: &str) -> String {
    if let Some(pos) = candidate.rfind('-') {
        let tail = &candidate[pos + 1..];
        if (4..=8).contains(&tail.len()) && tail.bytes().all(|ch| ch.is_ascii_digit()) {
            return candidate[..pos].to_string();
        }
    }
    candidate.to_string()
}

fn display_model_key(base: &str) -> Option<String> {
    let mut text = base.trim().to_ascii_lowercase();
    let effort_suffixes = [
        "(low)",
        "(medium)",
        "(high)",
        "(xhigh)",
        "(max)",
        "(thinking)",
    ];
    for suffix in effort_suffixes {
        if let Some(before) = text.strip_suffix(suffix) {
            text = before.trim_end().to_string();
            break;
        }
    }
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() != 3 || parts[0] != "gemini" {
        return None;
    }
    match (parts[1], parts[2]) {
        ("4", "hydrogen") => Some("gemini-4-hydrogen".into()),
        ("4", "argon") => Some("gemini-4-argon".into()),
        ("3.5", "flash") | ("3.6", "flash") | ("3.8", "flash") => {
            Some(format!("gemini-{}-flash", parts[1]))
        }
        ("3.1", "pro") => Some("gemini-3.1-pro".into()),
        _ => None,
    }
}

fn match_rate<T: Copy>(
    lookup: &dyn Fn(&str, &str) -> Option<T>,
    raw_model: &str,
    day: &str,
) -> Option<(String, T)> {
    let trimmed = raw_model.trim();
    let base = trimmed.rsplit("::").next().unwrap_or("");
    if base.is_empty() || has_orchestrator_word(base) {
        return None;
    }
    let lower_base = base.to_ascii_lowercase();
    if lower_base == "unknown" || lower_base == "default" || base == UNKNOWN_MODEL {
        return None;
    }
    let canonical = if base == "gpt-5.6" {
        "gpt-5.6-sol"
    } else {
        base
    };
    if let Some(rate) = lookup(canonical, day) {
        return Some((canonical.to_string(), rate));
    }
    let lower = canonical.to_lowercase();
    if let Some(rate) = lookup(&lower, day) {
        return Some((lower, rate));
    }
    let mut candidate = lower;
    for _ in 0..3 {
        let after_effort = strip_effort_suffix(&candidate);
        let next = strip_date_suffix(&after_effort);
        if next == candidate {
            break;
        }
        candidate = next;
        if let Some(rate) = lookup(&candidate, day) {
            return Some((candidate, rate));
        }
    }
    if let Some(key) = display_model_key(base) {
        if let Some(rate) = lookup(&key, day) {
            return Some((key, rate));
        }
    }
    None
}

fn agy_price(model: &Value, input: f64, cached: f64, cache_write: f64, output: f64) -> Option<(f64, bool)> {
    let model_text = js_string_value(Some(model));
    let raw_model = model_text.trim();
    if has_orchestrator_word(raw_model) {
        return None;
    }
    let day = utc_date_from_ms(now_ms());
    let matched = match_rate(&|key, day| agy_lookup(key, day), &model_text, &day);
    let (_key, rate) = match matched {
        Some(found) => found,
        None => {
            // agyRateFor's legacy fallback: /^gemini-3\.1-pro/i against the
            // provider-stripped raw model id.
            let stripped = raw_model.rsplit("::").next().unwrap_or("").to_ascii_lowercase();
            if stripped.starts_with("gemini-3.1-pro") {
                let rate = agy_lookup("gemini-3.1-pro", &day)?;
                ("gemini-3.1-pro".to_string(), rate)
            } else {
                return None;
            }
        }
    };
    if !input.is_finite()
        || input < 0.0
        || !output.is_finite()
        || output < 0.0
        || !cached.is_finite()
        || cached < 0.0
        || !cache_write.is_finite()
        || cache_write < 0.0
    {
        return None;
    }
    let long = rate.long.is_some() && input + cached + cache_write > 200_000.0;
    let (rate_input, rate_cached, rate_output, rate_write) = if long {
        let long_rate = rate.long?;
        (long_rate.input, long_rate.cached, long_rate.output, None)
    } else {
        (rate.input, rate.cached, rate.output, rate.write)
    };
    let write_unknown = cache_write > 0.0 && rate_write.is_none();
    let usd = (input * rate_input
        + cached * rate_cached
        + output * rate_output
        + cache_write * rate_write.unwrap_or(0.0))
        / 1_000_000.0;
    Some((usd, write_unknown))
}

fn estimate_token_cost(model: &Value, input: f64, cached: f64, output: f64) -> Option<f64> {
    let model_text = js_string_value(Some(model));
    let day = utc_date_from_ms(now_ms());
    let (_key, rate) =
        match_rate(&|key, day| token_lookup(key, day), &model_text, &day)?;
    if cached > input {
        return None;
    }
    let input_usd = (input - cached) * rate.input * 1.0 * 1.0 / 1_000_000.0;
    let cached_usd = cached * rate.cached * 1.0 * 1.0 / 1_000_000.0;
    let output_usd = output * rate.output * 1.0 * 1.0 / 1_000_000.0;
    Some(input_usd + cached_usd + output_usd)
}

fn sqlite_value_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(integer) => json!(integer),
        ValueRef::Real(real) => js_number(real),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => {
            Value::Array(bytes.iter().map(|byte| json!(*byte)).collect())
        }
    }
}

// ---------------------------------------------------------------------------
// Research usage scan (readResearchAgentUsage)
// ---------------------------------------------------------------------------

fn run_research(input: &Value) -> Result<Value, String> {
    let data_dir = input
        .get("dataDir")
        .and_then(Value::as_str)
        .ok_or("missing dataDir")?;
    let since_ms = match input.get("sinceMs") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_f64()
                .filter(|value| value.is_finite())
                .ok_or("invalid sinceMs")?,
        ),
    };

    let primary = node_path_join(data_dir, &["agent", "agent.sqlite"]);
    let mut files = vec![primary];
    let disciplines = node_path_join(data_dir, &["disciplines"]);
    let disciplines_path = Path::new(&disciplines);
    if disciplines_path.exists() {
        let mut entries: Vec<String> = Vec::new();
        let read = fs::read_dir(disciplines_path).map_err(|error| error.to_string())?;
        for entry in read {
            let entry = entry.map_err(|error| error.to_string())?;
            let file_type = entry.file_type().map_err(|error| error.to_string())?;
            if file_type.is_dir() {
                entries.push(entry.file_name().to_string_lossy().into_owned());
            }
        }
        for name in entries {
            files.push(node_path_join(
                &disciplines,
                &[&name, "agent", "agent.sqlite"],
            ));
        }
    }

    // Preserve JS Map semantics: updating an existing key keeps its position.
    let mut rows: Vec<Value> = Vec::new();
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut databases: i64 = 0;
    let mut errors: i64 = 0;

    for file in files {
        if !Path::new(&file).exists() {
            continue;
        }
        let mut connection = match Connection::open_with_flags(
            &file,
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            Ok(connection) => connection,
            Err(_) => {
                errors += 1;
                continue;
            }
        };
        if connection
            .busy_timeout(Duration::from_millis(250))
            .is_err()
        {
            errors += 1;
            continue;
        }
        match scan_research_db(
            &connection,
            &file,
            since_ms,
            &mut rows,
            &mut positions,
        ) {
            Ok(()) => databases += 1,
            Err(_) => errors += 1,
        }
    }

    Ok(json!({
        "rows": rows,
        "coverage": {
            "available": databases > 0,
            "periodBasis": "native_requests",
            "databases": databases,
            "errors": errors
        }
    }))
}

fn scan_research_db(
    connection: &Connection,
    file: &str,
    since_ms: Option<f64>,
    rows: &mut Vec<Value>,
    positions: &mut HashMap<String, usize>,
) -> Result<(), String> {
    let mut statement = connection
        .prepare(RESEARCH_SQL)
        .map_err(|error| error.to_string())?;
    let mut cursor = statement.query([]).map_err(|error| error.to_string())?;
    loop {
        let event = match cursor.next().map_err(|error| error.to_string())? {
            Some(row) => row,
            None => break,
        };
        let seq = sqlite_value_to_json(event.get_ref(0).map_err(|error| error.to_string())?);
        let session_id = sqlite_value_to_json(
            event.get_ref(1).map_err(|error| error.to_string())?,
        );
        let payload = match event.get_ref(2).map_err(|error| error.to_string())? {
            ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned(),
            // Non-object JSON cannot carry usage fields once parsed; JSON.parse
            // of non-text values fails or yields a scalar the JS reader skips.
            _ => continue,
        };
        let created_ref = event.get_ref(3).map_err(|error| error.to_string())?;
        let created = match created_ref {
            ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
            _ => None,
        };

        if let Some(limit) = since_ms {
            if let Some(created_text) = created.as_deref() {
                if let Some(at) = parse_js_date_ms(created_text) {
                    if (at as f64) < limit {
                        continue;
                    }
                }
            }
        }

        let parsed: Value = match serde_json::from_str(&payload) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let Some(object) = parsed.as_object() else {
            // SQL already constrained the extracted fields to an object shape;
            // a non-object payload has no usable usage fields.
            continue;
        };
        if js_truthy(object.get("invalid")) {
            continue;
        }
        let Some(created_ms) = created.as_deref().and_then(parse_js_date_ms) else {
            continue;
        };
        let Some(input) = js_safe_nonneg_int(object.get("totalInputTokens")) else {
            continue;
        };
        let Some(output) = js_safe_nonneg_int(object.get("outputTokens")) else {
            continue;
        };
        let cache_read = js_count(object.get("cacheReadTokens"));
        let cache_write = js_count(object.get("cacheWriteTokens"));
        if cache_read + cache_write > input {
            continue;
        }

        let model = match object.get("model") {
            Some(value) if js_truthy(Some(value)) => value.clone(),
            _ => Value::String(UNKNOWN_MODEL.to_string()),
        };
        let provider = match object.get("backend") {
            Some(value) if js_truthy(Some(value)) => value.clone(),
            _ => Value::String(String::new()),
        };
        let source = object.get("source").cloned().unwrap_or(Value::Null);
        let request_part = match object.get("requestId") {
            Some(value) if js_truthy(Some(value)) => value.clone(),
            _ => seq,
        };
        let id_values = vec![
            Value::String("research".to_string()),
            Value::String(file.to_string()),
            session_id.clone(),
            source,
            request_part,
        ];
        let usage_id = json_compact(&Value::Array(id_values));
        let partial_usage = !object.contains_key("cacheReadTokens");

        let mut row = Map::new();
        row.insert("usageId".into(), Value::String(usage_id.clone()));
        row.insert("sessionId".into(), session_id);
        row.insert("time".into(), json!(created_ms));
        row.insert("model".into(), model.clone());
        row.insert("provider".into(), provider);
        row.insert("input".into(), js_number(input));
        row.insert("output".into(), js_number(output));
        row.insert("cacheRead".into(), js_number(cache_read));
        row.insert("cacheWrite".into(), js_number(cache_write));
        row.insert(
            "reasoning".into(),
            js_number(js_count(object.get("reasoningTokens"))),
        );
        row.insert("requests".into(), json!(1));
        row.insert("turns".into(), json!(0));
        if let Some(duration) = object.get("elapsedMs") {
            row.insert("durationMs".into(), duration.clone());
        }
        row.insert("partialUsage".into(), Value::Bool(partial_usage));

        if !partial_usage {
            let estimate = agy_price(
                &model,
                input - cache_read - cache_write,
                cache_read,
                cache_write,
                output,
            );
            let mut cost_usd = None;
            match estimate {
                Some((usd, false)) => cost_usd = Some(usd),
                _ => {
                    if cache_write == 0.0 {
                        if let Some(usd) = estimate_token_cost(&model, input, cache_read, output) {
                            cost_usd = Some(usd);
                        }
                    }
                }
            }
            if let Some(usd) = cost_usd {
                row.insert(
                    "cost".into(),
                    json!({"basis": "official_reference", "usd": js_number(usd)}),
                );
            }
        }

        let row_value = Value::Object(row);
        if let Some(&index) = positions.get(&usage_id) {
            rows[index] = row_value;
        } else {
            positions.insert(usage_id, rows.len());
            rows.push(row_value);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// OpenCode activity (collectOpenCodeActivity / openCodeActivitySummary / openCodeScope)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Default)]
struct ActivityMetrics {
    active_minutes: f64,
    active_sessions: f64,
    new_sessions: f64,
    input: f64,
    cached: f64,
    output: f64,
    reasoning: f64,
    reads: f64,
    writes: f64,
    commands: f64,
    other: f64,
}

impl ActivityMetrics {
    fn add(&mut self, other: &Self) {
        self.active_minutes += other.active_minutes;
        self.active_sessions += other.active_sessions;
        self.new_sessions += other.new_sessions;
        self.input += other.input;
        self.cached += other.cached;
        self.output += other.output;
        self.reasoning += other.reasoning;
        self.reads += other.reads;
        self.writes += other.writes;
        self.commands += other.commands;
        self.other += other.other;
    }

    fn to_map(&self) -> Map<String, Value> {
        let mut map = Map::new();
        map.insert("activeMinutes".into(), js_number(self.active_minutes));
        map.insert("activeSessions".into(), js_number(self.active_sessions));
        map.insert("newSessions".into(), js_number(self.new_sessions));
        map.insert("input".into(), js_number(self.input));
        map.insert("cached".into(), js_number(self.cached));
        map.insert("output".into(), js_number(self.output));
        map.insert("reasoning".into(), js_number(self.reasoning));
        map.insert("reads".into(), js_number(self.reads));
        map.insert("writes".into(), js_number(self.writes));
        map.insert("commands".into(), js_number(self.commands));
        map.insert("other".into(), js_number(self.other));
        map
    }
}

struct ToolEntry {
    fields: Map<String, Value>,
    count: f64,
}

struct ActivityItem {
    date: Option<String>,
    metrics: ActivityMetrics,
    sessions: HashSet<String>,
    tools: Vec<(String, ToolEntry)>,
    daily: bool,
}

fn json_number_or_nan(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

fn daily_metrics(value: Option<&Value>) -> ActivityMetrics {
    let Some(Value::Object(map)) = value else {
        return ActivityMetrics::default();
    };
    let number = |key: &str| map.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    ActivityMetrics {
        active_minutes: number("activeMinutes"),
        active_sessions: number("activeSessions"),
        new_sessions: number("newSessions"),
        input: number("input"),
        cached: number("cached"),
        output: number("output"),
        reasoning: number("reasoning"),
        reads: number("reads"),
        writes: number("writes"),
        commands: number("commands"),
        other: number("other"),
    }
}

// SameValueZero-like identity for Set members from JSON values.
fn js_identity(value: Option<&Value>) -> String {
    match value {
        None => "u".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(flag)) => format!("b:{flag}"),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(value) if !value.is_nan() => format!("n:{}", js_number_to_string(value)),
            _ => "n:NaN".to_string(),
        },
        Some(Value::String(text)) => format!("s:{text}"),
        Some(other) => format!("j:{}", json_compact(other)),
    }
}

fn js_map_key(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(value) => format!("\u{0}n:{}", js_number_to_string(value)),
            None => "\u{0}n:NaN".to_string(),
        },
        Some(Value::Bool(flag)) => format!("\u{0}b:{flag}"),
        Some(Value::Null) => "\u{0}null".to_string(),
        None => "\u{0}undefined".to_string(),
        Some(other) => format!("\u{0}j:{}", json_compact(other)),
    }
}

fn table_exists(tx: &rusqlite::Transaction<'_>, name: &str) -> Result<bool, String> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |row| row.get::<_, bool>(0),
    )
    .map_err(|error| error.to_string())
}

fn named_object_exists(tx: &rusqlite::Transaction<'_>, name: &str) -> Result<bool, String> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?1)",
        [name],
        |row| row.get::<_, bool>(0),
    )
    .map_err(|error| error.to_string())
}

fn load_json_rows(
    tx: &rusqlite::Transaction<'_>,
    table: &str,
    order: &str,
    source: &str,
    since: f64,
    until: f64,
) -> Result<Vec<Value>, String> {
    let sql = format!(
        "SELECT data FROM {table} WHERE source=?1 AND time>=?2 AND time<=?3 ORDER BY {order}"
    );
    let mut statement = tx.prepare(&sql).map_err(|error| error.to_string())?;
    let mut rows = statement
        .query(rusqlite::params![source, since, until])
        .map_err(|error| error.to_string())?;
    let mut parsed_rows = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let raw = row.get_ref(0).map_err(|error| error.to_string())?;
        let text = match raw {
            ValueRef::Text(bytes) => std::str::from_utf8(bytes).ok(),
            ValueRef::Null => Some("null"),
            _ => None,
        };
        let text = text.ok_or_else(|| format!("invalid {source} row"))?;
        let parsed: Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid {source} row: {error}"))?;
        parsed_rows.push(parsed);
    }
    Ok(parsed_rows)
}

fn rows_by_day(
    rows: &[Value],
    day_starts: &[f64],
    since: f64,
    until: f64,
) -> Vec<Vec<Value>> {
    let mut groups: Vec<Vec<Value>> = vec![Vec::new(); day_starts.len()];
    for row in rows {
        let Some(time) = row.get("time").and_then(Value::as_f64) else {
            continue;
        };
        if !time.is_finite() || time < since || time > until {
            continue;
        }
        let position = day_starts.partition_point(|&start| start <= time);
        if position == 0 {
            continue;
        }
        let index = (position - 1).min(day_starts.len() - 1);
        groups[index].push(row.clone());
    }
    groups
}

fn daily_tools(value: Option<&Value>) -> Vec<(String, ToolEntry)> {
    let mut tools: Vec<(String, ToolEntry)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let Some(Value::Array(pairs)) = value else {
        return tools;
    };
    for pair in pairs {
        let Value::Array(parts) = pair else {
            continue;
        };
        if parts.len() < 2 {
            continue;
        }
        let key = js_map_key(Some(&parts[0]));
        let (fields, count) = match &parts[1] {
            Value::Object(map) => {
                let count = map
                    .get("count")
                    .and_then(Value::as_f64)
                    .unwrap_or(f64::NAN);
                let mut fields = map.clone();
                fields.remove("count");
                (fields, count)
            }
            _ => (Map::new(), f64::NAN),
        };
        // new Map(pairs): a duplicate key replaces the value but keeps its slot.
        if let Some(&position) = index.get(&key) {
            tools[position].1 = ToolEntry { fields, count };
        } else {
            index.insert(key.clone(), tools.len());
            tools.push((key, ToolEntry { fields, count }));
        }
    }
    tools
}

fn collect_open_code_activity(events: &[Value], date: Option<String>) -> ActivityItem {
    let mut metrics = ActivityMetrics::default();
    let mut minutes: HashSet<String> = HashSet::new();
    let mut sessions: HashSet<String> = HashSet::new();
    let mut tools: Vec<(String, ToolEntry)> = Vec::new();
    let mut tool_index: HashMap<String, usize> = HashMap::new();
    for event in events {
        match event.get("kind").and_then(Value::as_str) {
            Some("session") => metrics.new_sessions += 1.0,
            Some("activity") => {
                minutes.insert(js_identity(event.get("time")));
                sessions.insert(js_identity(event.get("sessionId")));
            }
            Some("tool") => {
                let category = match event.get("category").and_then(Value::as_str) {
                    Some("read") => "read",
                    Some("write") => "write",
                    Some("command") => "command",
                    _ => "other",
                };
                match category {
                    "read" => metrics.reads += 1.0,
                    "write" => metrics.writes += 1.0,
                    "command" => metrics.commands += 1.0,
                    _ => metrics.other += 1.0,
                }
                let tool_value = event.get("tool");
                let key = json_compact(&Value::Array(vec![
                    tool_value.cloned().unwrap_or(Value::Null),
                    Value::String(category.to_string()),
                ]));
                if let Some(&position) = tool_index.get(&key) {
                    tools[position].1.count += 1.0;
                } else {
                    let mut fields = Map::new();
                    if let Some(name) = tool_value {
                        fields.insert("name".into(), name.clone());
                    }
                    fields.insert("category".into(), Value::String(category.to_string()));
                    tool_index.insert(key.clone(), tools.len());
                    tools.push((key, ToolEntry { fields, count: 1.0 }));
                }
            }
            _ => {}
        }
    }
    metrics.active_minutes = minutes.len() as f64;
    metrics.active_sessions = sessions.len() as f64;
    ActivityItem {
        date,
        metrics,
        sessions,
        tools,
        daily: false,
    }
}

fn parse_number_array(input: &Value, key: &str) -> Result<Vec<f64>, String> {
    let items = input
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("missing {key}"))?;
    if items.is_empty() {
        return Err(format!("invalid {key}"));
    }
    let mut values = Vec::with_capacity(items.len());
    for item in items {
        let value = item
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| format!("invalid {key}"))?;
        if let Some(last) = values.last() {
            if value <= *last {
                return Err(format!("invalid {key}"));
            }
        }
        values.push(value);
    }
    Ok(values)
}

fn parse_local_dates(input: &Value, expected: usize) -> Result<Vec<String>, String> {
    let items = input
        .get("localDates")
        .and_then(Value::as_array)
        .ok_or("missing localDates")?;
    if items.len() != expected {
        return Err("invalid localDates".into());
    }
    let mut dates = Vec::with_capacity(items.len());
    for item in items {
        let date = item.as_str().ok_or("invalid localDates")?;
        dates.push(date.to_string());
    }
    Ok(dates)
}

fn run_open_code_activity(input: &Value) -> Result<Value, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or("missing file")?;
    let since_value = input.get("since").ok_or("missing since")?;
    let until_value = input.get("until").ok_or("missing until")?;
    let since = since_value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or("invalid since")?;
    let until = until_value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or("invalid until")?;
    let day_starts = parse_number_array(input, "dayStarts")?;
    let local_dates = parse_local_dates(input, day_starts.len())?;
    let coverage = match input.get("coverage") {
        Some(Value::Null) | None => json!({"available": true}),
        Some(value) => value.clone(),
    };

    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| error.to_string())?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(|error| error.to_string())?;
    let tx = db.transaction().map_err(|error| error.to_string())?;

    let version: Option<i64> = if table_exists(&tx, "usage_source_state")? {
        tx.query_row(
            "SELECT version FROM usage_source_state WHERE source='opencode:activity'",
            [],
            |row| row.get::<_, Option<i64>>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .flatten()
    } else {
        None
    };
    let requested_version = input.get("version").and_then(Value::as_i64);
    if version.is_some() && version == requested_version {
        return Ok(json!({"version": version, "unchanged": true}));
    }

    let has_daily = named_object_exists(&tx, "usage_daily")?;
    let mut activity_events = load_json_rows(
        &tx,
        "usage",
        "time,id",
        "opencode:activity",
        since,
        until,
    )?;
    if has_daily {
        activity_events.extend(load_json_rows(
            &tx,
            "usage_daily",
            "time,model",
            "opencode:activity",
            since,
            until,
        )?);
    }
    let mut opencode_rows = load_json_rows(
        &tx,
        "usage",
        "time,id",
        "opencode",
        since,
        until,
    )?;
    if has_daily {
        opencode_rows.extend(load_json_rows(
            &tx,
            "usage_daily",
            "time,model",
            "opencode",
            since,
            until,
        )?);
    }

    let mut scope_sessions: f64 = tx
        .query_row(
            "SELECT count(DISTINCT json_extract(data,'$.sessionId')) FROM usage WHERE source='opencode:activity'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| error.to_string())? as f64;
    let mut scope_usage_records: f64 = tx
        .query_row(
            "SELECT count(*) FROM usage WHERE source='opencode'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| error.to_string())? as f64;
    if has_daily {
        let sessions_extra: Option<f64> = tx
            .query_row(
                "SELECT sum(json_extract(data,'$.sessions')) FROM usage_daily WHERE source='opencode:activity'",
                [],
                |row| row.get::<_, Option<f64>>(0),
            )
            .map_err(|error| error.to_string())?;
        scope_sessions += sessions_extra.unwrap_or(0.0);
        let records_extra: Option<f64> = tx
            .query_row(
                "SELECT sum(json_extract(data,'$.samples')) FROM usage_daily WHERE source='opencode'",
                [],
                |row| row.get::<_, Option<f64>>(0),
            )
            .map_err(|error| error.to_string())?;
        scope_usage_records += records_extra.unwrap_or(0.0);
    }

    let activity_groups = rows_by_day(&activity_events, &day_starts, since, until);
    let mut activity_items: Vec<ActivityItem> = Vec::new();
    for (index, group) in activity_groups.iter().enumerate() {
        if group.is_empty() {
            continue;
        }
        let date = local_dates[index].clone();
        let first = &group[0];
        if js_truthy(first.get("daily")) {
            activity_items.push(ActivityItem {
                date: Some(date),
                metrics: daily_metrics(first.get("metrics")),
                sessions: HashSet::new(),
                tools: daily_tools(first.get("tools")),
                daily: true,
            });
        } else {
            activity_items.push(collect_open_code_activity(group, Some(date)));
        }
    }

    let mut days: HashMap<String, ActivityMetrics> = HashMap::new();
    let mut global_sessions: HashSet<String> = HashSet::new();
    let mut merged_tools: Vec<(String, ToolEntry)> = Vec::new();
    let mut merged_tool_index: HashMap<String, usize> = HashMap::new();
    let mut archived_sessions: f64 = 0.0;
    for item in &activity_items {
        if item.daily {
            archived_sessions += item.metrics.active_sessions;
        }
        let Some(date) = &item.date else {
            continue;
        };
        days.insert(date.clone(), item.metrics);
        for session in &item.sessions {
            global_sessions.insert(session.clone());
        }
        for (key, row_tool) in &item.tools {
            if let Some(&position) = merged_tool_index.get(key) {
                merged_tools[position].1.count += row_tool.count;
            } else {
                merged_tool_index.insert(key.clone(), merged_tools.len());
                merged_tools.push((
                    key.clone(),
                    ToolEntry {
                        fields: row_tool.fields.clone(),
                        count: row_tool.count,
                    },
                ));
            }
        }
    }

    // harnessSummary('opencode') folds opencode token rows into modelSeries by
    // local day; openCodeActivitySummary only reads date/input/cacheRead/
    // output/reasoning from those rows.
    let model_groups = rows_by_day(&opencode_rows, &day_starts, since, until);
    for (index, group) in model_groups.iter().enumerate() {
        if group.is_empty() {
            continue;
        }
        let mut input = 0.0;
        let mut cached = 0.0;
        let mut output = 0.0;
        let mut reasoning = 0.0;
        for row in group {
            input += js_count(row.get("input"));
            cached += js_count(row.get("cacheRead"));
            output += js_count(row.get("output"));
            reasoning += js_count(row.get("reasoning"));
        }
        let day = days.entry(local_dates[index].clone()).or_default();
        day.input += input;
        day.cached += cached;
        day.output += output;
        day.reasoning += reasoning;
    }

    let mut series: Vec<Value> = Vec::with_capacity(local_dates.len());
    let mut totals = ActivityMetrics::default();
    let mut active_days: i64 = 0;
    for date in &local_dates {
        let metrics = days.get(date).copied().unwrap_or_default();
        if metrics.active_minutes > 0.0 {
            active_days += 1;
        }
        totals.add(&metrics);
        let mut day_map = Map::new();
        day_map.insert("date".into(), Value::String(date.clone()));
        for (key, value) in metrics.to_map() {
            day_map.insert(key, value);
        }
        series.push(Value::Object(day_map));
    }
    totals.active_sessions = global_sessions.len() as f64 + archived_sessions;
    let tool_calls = totals.reads + totals.writes + totals.commands + totals.other;
    let total_tokens = totals.input + totals.output;

    merged_tools.sort_by(|left, right| {
        right
            .1
            .count
            .partial_cmp(&left.1.count)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let tools: Vec<Value> = merged_tools
        .into_iter()
        .take(30)
        .map(|(_key, entry)| {
            let mut map = entry.fields;
            map.insert("count".into(), js_number(entry.count));
            Value::Object(map)
        })
        .collect();

    let mut totals_map = totals.to_map();
    totals_map.insert("activeDays".into(), js_number(active_days as f64));
    totals_map.insert("toolCalls".into(), js_number(tool_calls));
    totals_map.insert("totalTokens".into(), js_number(total_tokens));

    let scope = json!({
        "source": "opencode-native-sqlite",
        "sessions": js_number(scope_sessions),
        "usageRecords": js_number(scope_usage_records)
    });

    let mut output = Map::new();
    output.insert("source".into(), Value::String("opencode".into()));
    output.insert("since".into(), since_value.clone());
    output.insert("until".into(), until_value.clone());
    output.insert("totals".into(), Value::Object(totals_map));
    output.insert("series".into(), Value::Array(series));
    output.insert("tools".into(), Value::Array(tools));
    output.insert("scope".into(), scope);
    output.insert("coverage".into(), coverage);
    output.insert(
        "activityDefinition".into(),
        Value::String("原生消息、部件与工具时间点所在的分钟数（不是连续工作时长）".into()),
    );
    output.insert(
        "changeDefinition".into(),
        Value::String("原生工具调用分类".into()),
    );
    output.insert(
        "version".into(),
        version.map(|value| json!(value)).unwrap_or(Value::Null),
    );
    Ok(Value::Object(output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(label: &str) -> Self {
            let id = NEXT_DIR.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "roa-test-{}-{}-{}",
                std::process::id(),
                id,
                label
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create test dir");
            Self { path }
        }

        fn join(&self, parts: &[&str]) -> PathBuf {
            let mut path = self.path.clone();
            for part in parts {
                path.push(part);
            }
            path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn create_research_db(path: &Path, events: &[(i64, &str, &str, &str)]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create db parent");
        }
        let conn = Connection::open(path).expect("open research db");
        conn.execute_batch(
            "CREATE TABLE agent_events(seq INTEGER PRIMARY KEY, session_id TEXT, kind TEXT, payload TEXT, created TEXT);",
        )
        .expect("create agent_events");
        for (seq, session_id, kind, payload_created) in events {
            let (payload, created) = payload_created
                .split_once('\n')
                .expect("payload newline created");
            conn.execute(
                "INSERT INTO agent_events(seq,session_id,kind,payload,created) VALUES(?1,?2,?3,?4,?5)",
                rusqlite::params![*seq, *session_id, *kind, payload, created],
            )
            .expect("insert agent event");
        }
    }

    fn research_payload(overrides: Value) -> String {
        let mut base = json!({
            "scope": "request",
            "source": "api.chat",
            "model": "deepseek-flash",
            "backend": "api-deepseek",
            "totalInputTokens": 1000,
            "outputTokens": 100,
            "cacheReadTokens": 200,
            "cacheWriteTokens": 0,
            "reasoningTokens": 10,
            "cumulative": false,
            "requestId": "req-1"
        });
        if let (Some(target), Some(source)) = (base.as_object_mut(), overrides.as_object()) {
            for (key, value) in source {
                target.insert(key.clone(), value.clone());
            }
        }
        base.to_string()
    }

    #[test]
    fn research_scans_primary_and_disciplines_with_fields_and_costs() {
        let dir = TestDir::new("research-multi");
        let primary_events = [
            (
                1,
                "s1",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({})),
                    "2026-10-14T12:31:53.774Z"
                ),
            ),
            (
                2,
                "s1",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"source":"native","scope":"request"})),
                    "2026-10-14T12:32:00.000Z"
                ),
            ),
            (
                3,
                "s2",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"cumulative":true})),
                    "2026-10-14T12:33:00.000Z"
                ),
            ),
            (
                4,
                "s3",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"invalid":true})),
                    "2026-10-14T12:34:00.000Z"
                ),
            ),
            (
                5,
                "s4",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"totalInputTokens":-1})),
                    "2026-10-14T12:35:00.000Z"
                ),
            ),
            (
                6,
                "s5",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"cacheWriteTokens":900,"cacheReadTokens":200})),
                    "2026-10-14T12:36:00.000Z"
                ),
            ),
            (
                7,
                "s6",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"source":"api.other","requestId":"req-dup","model":"longcat-2.5-free","backend":"api-free","totalInputTokens":500,"cacheReadTokens":0})),
                    "2026-10-14T12:37:00.000Z"
                ),
            ),
            (
                8,
                "s6",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"source":"api.other","requestId":"req-dup","model":"longcat-2.5-free","backend":"api-free","totalInputTokens":700,"outputTokens":70,"cacheReadTokens":0,"elapsedMs":12})),
                    "2026-10-14T12:38:00.000Z"
                ),
            ),
            (
                9,
                "s7",
                "message",
                format!(
                    "{}\n{}",
                    research_payload(json!({"source":"api.chat","requestId":"other-kind"})),
                    "2026-10-14T12:39:00.000Z"
                ),
            ),
            (
                10,
                "s8",
                "usage",
                format!(
                    "{}\n{}",
                    research_payload(json!({"partial":true,"totalInputTokens":5,"outputTokens":1,"cacheReadTokens":1})),
                    "2026-10-14T12:40:00.000Z"
                ),
            ),
        ];
        let mut primary_ref: Vec<(i64, &str, &str, &str)> = Vec::new();
        for (seq, session, kind, combined) in &primary_events {
            primary_ref.push((*seq, *session, *kind, combined.as_str()));
        }
        create_research_db(&dir.join(&["agent", "agent.sqlite"]), &primary_ref);

        let alpha_payload = research_payload(json!({
            "model":"qwen3.8-flash","backend":"api-institution-ecnu",
            "source":"api.chat","requestId":"alpha-1",
            "totalInputTokens":19170,"outputTokens":1036,"cacheReadTokens":0,"cacheWriteTokens":0
        }));
        let alpha_combined = format!("{}\n{}", alpha_payload, "2026-10-30T08:03:32.276Z");
        create_research_db(
            &dir.join(&["disciplines", "alpha", "agent", "agent.sqlite"]),
            &[(1, "a1", "usage", alpha_combined.as_str())],
        );

        let out = run(&json!({
            "mode":"research",
            "dataDir": dir.path.to_string_lossy(),
        }))
        .expect("research result");
        let coverage = &out["coverage"];
        assert_eq!(coverage["available"], json!(true));
        assert_eq!(coverage["periodBasis"], json!("native_requests"));
        assert_eq!(coverage["databases"], json!(2));
        assert_eq!(coverage["errors"], json!(0));
        let rows = out["rows"].as_array().expect("rows array");
        // s1 valid request, s6 deduplicated (kept in first position), s8 partial, a1.
        assert_eq!(rows.len(), 4, "{rows:?}");
        assert_eq!(rows[0]["sessionId"], json!("s1"));
        assert_eq!(rows[0]["time"], json!(1_791_981_113_774i64));
        assert_eq!(rows[0]["model"], json!("deepseek-flash"));
        assert_eq!(rows[0]["provider"], json!("api-deepseek"));
        assert_eq!(rows[0]["input"], json!(1000));
        assert_eq!(rows[0]["output"], json!(100));
        assert_eq!(rows[0]["cacheRead"], json!(200));
        assert_eq!(rows[0]["cacheWrite"], json!(0));
        assert_eq!(rows[0]["reasoning"], json!(10));
        assert_eq!(rows[0]["requests"], json!(1));
        assert_eq!(rows[0]["turns"], json!(0));
        assert_eq!(rows[0]["partialUsage"], json!(false));
        assert_eq!(rows[0]["cost"]["basis"], json!("official_reference"));
        let expected_usd = (800.0 * 0.3 + 200.0 * 0.006 + 100.0 * 1.2) / 1_000_000.0;
        let actual_usd = rows[0]["cost"]["usd"].as_f64().expect("cost usd");
        assert!((actual_usd - expected_usd).abs() < 1e-12, "{actual_usd} vs {expected_usd}");
        let expected_id = json_compact(&json!([
            "research",
            dir.join(&["agent", "agent.sqlite"]).to_string_lossy(),
            "s1",
            "api.chat",
            "req-1"
        ]));
        assert_eq!(rows[0]["usageId"], json!(expected_id));

        // s6 duplicate replaced at index 1 with later values and elapsedMs.
        assert_eq!(rows[1]["sessionId"], json!("s6"));
        assert_eq!(rows[1]["input"], json!(700));
        assert_eq!(rows[1]["durationMs"], json!(12));
        assert_eq!(rows[1]["cost"]["usd"], json!(0));

        // s8 is partial because cacheReadTokens exists? It exists here so not
        // partial; cost is computed from its model.
        assert_eq!(rows[2]["partialUsage"], json!(false));
        assert_eq!(rows[3]["sessionId"], json!("a1"));
        assert!(rows[3].get("cost").is_none());
    }

    #[test]
    fn research_since_filter_and_missing_cache_field() {
        let dir = TestDir::new("research-since");
        let early = format!(
            "{}\n{}",
            research_payload(json!({"requestId":"early"})),
            "2026-10-14T12:00:00.000Z"
        );
        let mut partial_payload: Value = serde_json::from_str(&research_payload(json!({})))
            .expect("payload object");
        partial_payload
            .as_object_mut()
            .expect("object")
            .remove("cacheReadTokens");
        let partial = format!("{}\n{}", partial_payload, "2026-10-14T12:05:00.000Z");
        let invalid_date = format!(
            "{}\n{}",
            research_payload(json!({"requestId":"bad-date"})),
            "not-a-date"
        );
        let later = format!(
            "{}\n{}",
            research_payload(json!({"requestId":"later","outputTokens":50})),
            "2026-10-14T13:00:00.000Z"
        );
        create_research_db(
            &dir.join(&["agent", "agent.sqlite"]),
            &[
                (1, "s1", "usage", early.as_str()),
                (2, "s2", "usage", partial.as_str()),
                (3, "s3", "usage", invalid_date.as_str()),
                (4, "s4", "usage", later.as_str()),
            ],
        );
        let since = 1_791_981_300_000i64; // 12:35Z
        let out = run(&json!({
            "mode":"research",
            "dataDir": dir.path.to_string_lossy(),
            "sinceMs": since,
        }))
        .expect("research result");
        let rows = out["rows"].as_array().expect("rows");
        // early is excluded by sinceMs; bad-date is skipped; later is kept.
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["sessionId"], json!("s4"));

        let all = run(&json!({
            "mode":"research",
            "dataDir": dir.path.to_string_lossy(),
        }))
        .expect("research all");
        let all_rows = all["rows"].as_array().expect("rows");
        // early, partial (cacheReadTokens absent -> partialUsage true, no cost), later.
        assert_eq!(all_rows.len(), 3, "{all_rows:?}");
        let partial_row = all_rows
            .iter()
            .find(|row| row["sessionId"] == json!("s2"))
            .expect("partial row");
        assert_eq!(partial_row["partialUsage"], json!(true));
        assert!(partial_row.get("cost").is_none());
    }

    #[test]
    fn research_corrupt_payload_counts_error_and_keeps_other_db_rows() {
        let dir = TestDir::new("research-corrupt");
        create_research_db(
            &dir.join(&["agent", "agent.sqlite"]),
            &[(1, "ok", "usage", "{\"bad\":\n2026-10-14T12:00:00.000Z")],
        );
        let good = format!(
            "{}\n{}",
            research_payload(json!({"requestId":"good"})),
            "2026-10-14T12:10:00.000Z"
        );
        create_research_db(
            &dir.join(&["disciplines", "beta", "agent", "agent.sqlite"]),
            &[(1, "beta", "usage", good.as_str())],
        );
        let out = run(&json!({
            "mode":"research",
            "dataDir": dir.path.to_string_lossy(),
        }))
        .expect("research result");
        let coverage = &out["coverage"];
        assert_eq!(coverage["available"], json!(true));
        assert_eq!(coverage["databases"], json!(1));
        assert_eq!(coverage["errors"], json!(1));
        let rows = out["rows"].as_array().expect("rows");
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["sessionId"], json!("beta"));

        // Only the corrupt database: availability stays false, no panic.
        let bad_dir = TestDir::new("research-only-bad");
        create_research_db(
            &bad_dir.join(&["agent", "agent.sqlite"]),
            &[(1, "bad", "usage", "not-json\n2026-10-14T12:00:00.000Z")],
        );
        let bad = run(&json!({
            "mode":"research",
            "dataDir": bad_dir.path.to_string_lossy(),
        }))
        .expect("bad research result");
        assert_eq!(bad["rows"], json!([]));
        assert_eq!(bad["coverage"]["available"], json!(false));
        assert_eq!(bad["coverage"]["databases"], json!(0));
        assert_eq!(bad["coverage"]["errors"], json!(1));
    }

    fn open_history_db(path: &Path, with_daily: bool, with_state: bool) -> Connection {
        let conn = Connection::open(path).expect("open history db");
        conn.execute_batch(
            "CREATE TABLE usage(source TEXT, id TEXT, time INTEGER, data TEXT);
             CREATE TABLE IF NOT EXISTS usage_daily(source TEXT, date TEXT, model TEXT, time INTEGER, data TEXT);
             CREATE TABLE IF NOT EXISTS usage_source_state(source TEXT PRIMARY KEY, version INTEGER);",
        )
        .expect("create history schema");
        if !with_daily {
            conn.execute_batch("DROP TABLE usage_daily;").expect("drop daily");
        }
        if !with_state {
            conn.execute_batch("DROP TABLE usage_source_state;")
                .expect("drop state");
        }
        conn
    }

    fn insert_usage(conn: &Connection, source: &str, id: &str, data: &Value) {
        let time = data["time"].as_i64().unwrap_or(0);
        conn.execute(
            "INSERT INTO usage(source,id,time,data) VALUES(?1,?2,?3,?4)",
            rusqlite::params![source, id, time, data.to_string()],
        )
        .expect("insert usage");
    }

    fn insert_daily(conn: &Connection, source: &str, date: &str, model: &str, data: &Value) {
        let time = data["time"].as_i64().unwrap_or(0);
        conn.execute(
            "INSERT INTO usage_daily(source,date,model,time,data) VALUES(?1,?2,?3,?4,?5)",
            rusqlite::params![source, date, model, time, data.to_string()],
        )
        .expect("insert daily");
    }

    fn daily_activity_metrics() -> Value {
        json!({
            "activeMinutes": 7, "activeSessions": 5, "newSessions": 3,
            "input": 0, "cached": 0, "output": 0, "reasoning": 0,
            "reads": 0, "writes": 0, "commands": 0, "other": 0
        })
    }

    #[test]
    fn opencode_activity_reads_tables_summarizes_days_tools_models_and_scope() {
        const DAY: i64 = 86_400_000;
        const START0: i64 = 1_790_000_000_000;
        let start1 = START0 + DAY;
        let start2 = start1 + DAY;
        let start3 = start2 + DAY;
        let until = start2 + DAY / 2;
        let dir = TestDir::new("opencode-full");
        let file = dir.join(&["external-history.sqlite"]);
        {
            let conn = open_history_db(&file, true, true);
            conn.execute_batch(
                "INSERT INTO usage_source_state(source,version) VALUES('opencode:activity',42),('opencode',41);",
            )
            .expect("insert state");

            let activity_rows: Vec<(&str, Value)> = vec![
                ("a1", json!({"kind":"activity","sessionId":"s1","time":START0+1000})),
                ("a2", json!({"kind":"activity","sessionId":"s1","time":START0+2000})),
                ("a3", json!({"kind":"activity","sessionId":"s2","time":START0+2000})),
                ("a4", json!({"kind":"session","sessionId":"s3","time":START0+3000})),
                ("a5", json!({"kind":"tool","tool":"weird","category":"custom","time":START0+4000})),
                ("a6", json!({"kind":"tool","tool":"read","category":"read","time":START0+5000})),
                ("a7", json!({"kind":"tool","tool":"shell","category":"command","time":START0+6000})),
                ("a8", json!({"kind":"tool","tool":"shell","category":"command","time":START0+7000})),
                ("a9", json!({"kind":"activity","sessionId":"s1","time":start1+5000})),
                ("a10", json!({"kind":"tool","tool":"shell","category":"command","time":start1+6000})),
            ];
            for (id, data) in &activity_rows {
                insert_usage(&conn, "opencode:activity", id, data);
            }

            insert_usage(
                &conn,
                "opencode",
                "o1",
                &json!({"time":START0+1500,"model":"m1","input":100,"cacheRead":10,"cacheWrite":3,"output":20,"reasoning":5}),
            );
            insert_usage(
                &conn,
                "opencode",
                "o2",
                &json!({"time":START0+2500,"model":"m1","input":50,"cacheRead":5,"output":10,"reasoning":0}),
            );
            insert_usage(
                &conn,
                "opencode",
                "o3",
                &json!({"time":start1+1000,"model":"m1","input":1.5,"cacheRead":"x","output":-3,"reasoning":4.5}),
            );

            let daily_row = json!({
                "daily": true,
                "time": start2,
                "model": "",
                "metrics": daily_activity_metrics(),
                "tools": [
                    ["[\"read\",\"read\"]", {"name":"read","category":"read","count":2}],
                    ["[\"shell\",\"command\"]", {"name":"shell","category":"command","count":4}]
                ],
                "sessions": 5
            });
            insert_daily(&conn, "opencode:activity", "2026-09-23", "", &daily_row);
            insert_daily(
                &conn,
                "opencode",
                "2026-09-22",
                "m2",
                &json!({"daily":true,"time":start1,"model":"m2","input":200,"cacheRead":20,"cacheWrite":7,"output":40,"reasoning":8,"requests":1,"samples":7}),
            );
        }

        let input = json!({
            "mode": "opencode_activity",
            "file": file.to_string_lossy(),
            "since": START0,
            "until": until,
            "dayStarts": [START0, start1, start2, start3],
            "localDates": ["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24"],
        });
        let out = run(&input).expect("opencode activity");
        assert_eq!(out["source"], json!("opencode"));
        assert_eq!(out["since"], json!(START0));
        assert_eq!(out["until"], json!(until));
        assert_eq!(out["version"], json!(42));
        assert_eq!(out["coverage"], json!({"available": true}));
        assert_eq!(
            out["activityDefinition"],
            json!("原生消息、部件与工具时间点所在的分钟数（不是连续工作时长）")
        );
        assert_eq!(out["changeDefinition"], json!("原生工具调用分类"));

        let totals = &out["totals"];
        assert_eq!(totals["activeMinutes"], json!(10));
        assert_eq!(totals["activeSessions"], json!(7));
        assert_eq!(totals["newSessions"], json!(4));
        assert_eq!(totals["input"], json!(350));
        assert_eq!(totals["cached"], json!(35));
        assert_eq!(totals["output"], json!(70));
        assert_eq!(totals["reasoning"], json!(13));
        assert_eq!(totals["reads"], json!(1));
        assert_eq!(totals["writes"], json!(0));
        assert_eq!(totals["commands"], json!(3));
        assert_eq!(totals["other"], json!(1));
        assert_eq!(totals["activeDays"], json!(3));
        assert_eq!(totals["toolCalls"], json!(5));
        assert_eq!(totals["totalTokens"], json!(420));

        let series = out["series"].as_array().expect("series");
        assert_eq!(series.len(), 4);
        assert_eq!(series[0]["date"], json!("2026-09-21"));
        assert_eq!(series[0]["activeMinutes"], json!(2));
        assert_eq!(series[0]["activeSessions"], json!(2));
        assert_eq!(series[0]["newSessions"], json!(1));
        assert_eq!(series[0]["input"], json!(150));
        assert_eq!(series[0]["cached"], json!(15));
        assert_eq!(series[0]["output"], json!(30));
        assert_eq!(series[0]["reasoning"], json!(5));
        assert_eq!(series[0]["reads"], json!(1));
        assert_eq!(series[0]["writes"], json!(0));
        assert_eq!(series[0]["commands"], json!(2));
        assert_eq!(series[0]["other"], json!(1));

        assert_eq!(series[1]["date"], json!("2026-09-22"));
        assert_eq!(series[1]["activeMinutes"], json!(1));
        assert_eq!(series[1]["activeSessions"], json!(1));
        assert_eq!(series[1]["newSessions"], json!(0));
        assert_eq!(series[1]["input"], json!(200));
        assert_eq!(series[1]["cached"], json!(20));
        assert_eq!(series[1]["output"], json!(40));
        assert_eq!(series[1]["reasoning"], json!(8));
        assert_eq!(series[1]["commands"], json!(1));

        assert_eq!(series[2]["date"], json!("2026-09-23"));
        assert_eq!(series[2]["activeMinutes"], json!(7));
        assert_eq!(series[2]["activeSessions"], json!(5));
        assert_eq!(series[2]["newSessions"], json!(3));
        assert_eq!(series[2]["input"], json!(0));
        assert_eq!(series[2]["output"], json!(0));

        assert_eq!(series[3]["date"], json!("2026-09-24"));
        assert_eq!(series[3]["activeMinutes"], json!(0));
        assert_eq!(series[3]["input"], json!(0));

        let tools = out["tools"].as_array().expect("tools");
        assert_eq!(tools.len(), 3, "{tools:?}");
        assert_eq!(tools[0], json!({"name":"shell","category":"command","count":7}));
        assert_eq!(tools[1], json!({"name":"read","category":"read","count":3}));
        assert_eq!(tools[2], json!({"name":"weird","category":"other","count":1}));

        assert_eq!(
            out["scope"],
            json!({"source":"opencode-native-sqlite","sessions":8,"usageRecords":10})
        );
    }

    #[test]
    fn opencode_activity_version_short_circuit_and_no_daily_table() {
        let dir = TestDir::new("opencode-version");
        let file = dir.join(&["history.sqlite"]);
        {
            let conn = open_history_db(&file, false, true);
            conn.execute(
                "INSERT INTO usage_source_state(source,version) VALUES('opencode:activity',9)",
                [],
            )
            .expect("insert state");
            insert_usage(
                &conn,
                "opencode:activity",
                "a1",
                &json!({"kind":"activity","sessionId":"s1","time":1_000_000}),
            );
            insert_usage(
                &conn,
                "opencode",
                "o1",
                &json!({"time":1_000_100,"model":"m","input":10,"cacheRead":2,"output":3,"reasoning":1}),
            );
        }
        let base = json!({
            "mode": "opencode_activity",
            "file": file.to_string_lossy(),
            "since": 1_000_000,
            "until": 1_000_500,
            "dayStarts": [1_000_000],
            "localDates": ["2026-09-21"],
        });
        let mut unchanged_input = base.clone();
        unchanged_input["version"] = json!(9);
        assert_eq!(
            run(&unchanged_input).expect("unchanged"),
            json!({"version": 9, "unchanged": true})
        );

        let out = run(&base).expect("without daily table");
        assert_eq!(out["version"], json!(9));
        assert_eq!(out["scope"], json!({
            "source":"opencode-native-sqlite","sessions":1,"usageRecords":1
        }));
        assert_eq!(out["series"][0]["input"], json!(10));
        assert_eq!(out["series"][0]["cached"], json!(2));
        assert_eq!(out["series"][0]["output"], json!(3));
        assert_eq!(out["series"][0]["reasoning"], json!(1));
        assert_eq!(out["series"][0]["activeMinutes"], json!(1));

        // Without usage_source_state the version is null and reads proceed.
        let dir2 = TestDir::new("opencode-no-state");
        let file2 = dir2.join(&["history.sqlite"]);
        {
            let conn = open_history_db(&file2, false, false);
            insert_usage(
                &conn,
                "opencode:activity",
                "a1",
                &json!({"kind":"session","sessionId":"s1","time":2_000_000}),
            );
        }
        let mut custom_coverage = base.clone();
        custom_coverage["file"] = json!(file2.to_string_lossy());
        custom_coverage["since"] = json!(2_000_000);
        custom_coverage["until"] = json!(2_000_500);
        custom_coverage["dayStarts"] = json!([2_000_000]);
        custom_coverage["coverage"] = json!({"available":true,"historyOnly":true});
        let out2 = run(&custom_coverage).expect("without state");
        assert_eq!(out2["version"], Value::Null);
        assert_eq!(out2["coverage"], json!({"available":true,"historyOnly":true}));
        assert_eq!(out2["totals"]["newSessions"], json!(1));
        assert_eq!(out2["totals"]["activeMinutes"], json!(0));
        // No activity rows with sessionId; scope counts sessionId anyway.
        assert_eq!(out2["scope"], json!({
            "source":"opencode-native-sqlite","sessions":1,"usageRecords":0
        }));
    }

    #[test]
    fn opencode_activity_corrupt_rows_return_error_without_panic() {
        let dir = TestDir::new("opencode-corrupt");
        let file = dir.join(&["history.sqlite"]);
        {
            let conn = open_history_db(&file, false, true);
            conn.execute(
                "INSERT INTO usage_source_state(source,version) VALUES('opencode:activity',5)",
                [],
            )
            .expect("insert state");
            conn.execute(
                "INSERT INTO usage(source,id,time,data) VALUES('opencode:activity','bad',1000,'{broken')",
                [],
            )
            .expect("insert corrupt row");
        }
        let mut input = json!({
            "mode": "opencode_activity",
            "file": file.to_string_lossy(),
            "since": 0,
            "until": 5000,
            "dayStarts": [0],
            "localDates": ["2026-09-21"],
        });
        assert!(run(&input).is_err());
        // Matching version short-circuits before reading the corrupt row.
        input["version"] = json!(5);
        assert_eq!(
            run(&input).expect("short circuit"),
            json!({"version": 5, "unchanged": true})
        );
    }
}
