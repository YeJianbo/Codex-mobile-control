//! External harness usage scans backing the JS readers:
//! - `pi`: `readPiUsage` in `agent-native-usage.mjs`
//! - `grok`: `records('grok')` activity/metering branch in `external-usage.mjs`
//! - `hermes`: `readHermesUsage` in `harness-usage.mjs`
//! - `deepseek`: `readDeepSeekUsage` in `harness-usage.mjs`
//!
//! Input: `{source, root|home, sinceMs?}` where `source` is one of
//! `pi` / `grok` / `hermes` / `deepseek`. `pi` and `grok` take `root`
//! (the sessions directory); `hermes` and `deepseek` take `home`.
//!
//! `run` returns `{rows: [...], coverage: {...}}`.
//! `stream` invokes `emit` once per row in the same order and returns
//! `{rows: [], coverage: {...}}`.
//!
//! Untrusted files are parsed defensively: malformed JSON lines and
//! unreadable files are skipped/counted where the JS readers count them, and
//! no parser unwraps or panics on external data.

use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{json, Map, Number, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Cursor, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

const MAX_WALK_DEPTH: usize = 8;
const MAX_LINE_UTF16: usize = 1024 * 1024;
const LINE_CAP: usize = 3 * MAX_LINE_UTF16 + 2;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const PRICE_DATE: &str = "2026-12-07";
const ECNU_PRICE_SOURCE: &str = "https://developer.ecnu.edu.cn/vitepress/llm/limit.html";
const DEEPSEEK_PRICE_SOURCE: &str = "https://api-docs.deepseek.com/quick_start/pricing/";
const UNKNOWN_MODEL: &str = "未知模型";
const UNKNOWN_PROVIDER: &str = "未知供应商";

fn err(message: &str) -> String {
    format!("external_usage_scan: {message}")
}

pub fn run(input: &Value) -> Result<Value, String> {
    let mut rows = Vec::new();
    let coverage = scan(input, &mut |row| {
        rows.push(row);
        Ok(())
    })?;
    Ok(json!({"rows": rows, "coverage": coverage}))
}

pub fn stream(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let coverage = scan(input, emit)?;
    Ok(json!({"rows": [], "coverage": coverage}))
}

fn scan(
    input: &Value,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let source = input
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| err("input.source must be one of pi, grok, hermes, deepseek"))?;
    let since_ms = match input.get("sinceMs") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_f64()
                .filter(|value| value.is_finite())
                .ok_or_else(|| err("input.sinceMs must be a finite number"))?,
        ),
    };
    match source {
        "pi" => {
            let root = input
                .get("root")
                .and_then(Value::as_str)
                .filter(|root| !root.is_empty())
                .ok_or_else(|| err("input.root must be a non-empty string"))?;
            scan_pi(Path::new(root), since_ms, emit)
        }
        "grok" => {
            let root = input
                .get("root")
                .and_then(Value::as_str)
                .filter(|root| !root.is_empty())
                .ok_or_else(|| err("input.root must be a non-empty string"))?;
            scan_grok(Path::new(root), since_ms, emit)
        }
        "hermes" => {
            let home = input
                .get("home")
                .and_then(Value::as_str)
                .filter(|home| !home.is_empty())
                .ok_or_else(|| err("input.home must be a non-empty string"))?;
            scan_hermes(Path::new(home), since_ms, emit)
        }
        "deepseek" => {
            let home = input
                .get("home")
                .and_then(Value::as_str)
                .filter(|home| !home.is_empty())
                .ok_or_else(|| err("input.home must be a non-empty string"))?;
            scan_deepseek(Path::new(home), since_ms, emit)
        }
        _ => Err(err("input.source must be one of pi, grok, hermes, deepseek")),
    }
}

// ---------------------------------------------------------------------------
// JS-compatible scalar helpers
// ---------------------------------------------------------------------------

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|v| v != 0.0 && !v.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn coalesce<'a>(first: Option<&'a Value>, second: Option<&'a Value>) -> Option<&'a Value> {
    match first {
        Some(value) if !value.is_null() => Some(value),
        _ => match second {
            Some(value) if !value.is_null() => Some(value),
            _ => None,
        },
    }
}

fn json_num(value: f64) -> Value {
    if !value.is_finite() {
        Value::Null
    } else if value == 0.0 {
        Value::Number(0u64.into())
    } else if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        Value::Number((value as i64).into())
    } else {
        Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

fn json_int(value: i64) -> Value {
    Value::Number(value.into())
}

fn js_number_to_string(value: f64) -> String {
    if value.is_nan() || value.is_infinite() {
        return "null".to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        return (value as i64).to_string();
    }
    let abs = value.abs();
    if abs >= 1e21 || abs < 1e-6 {
        let s = format!("{:e}", value);
        if let Some((mantissa, exp)) = s.split_once('e') {
            let exp_num: i32 = exp.parse().unwrap_or(0);
            let m = if mantissa.contains('.') {
                mantissa.trim_end_matches('0').trim_end_matches('.')
            } else {
                mantissa
            };
            return if exp_num >= 0 {
                format!("{m}e+{exp_num}")
            } else {
                format!("{m}e{exp_num}")
            };
        }
    }
    format!("{value}")
}

fn js_quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

fn js_json_stringify(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(flag) => {
            if *flag {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        Value::Number(number) => number
            .as_f64()
            .map(js_number_to_string)
            .unwrap_or_else(|| "null".to_string()),
        Value::String(text) => js_quote(text),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(js_json_stringify).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let parts: Vec<String> = map
                .iter()
                .map(|(key, item)| format!("{}:{}", js_quote(key), js_json_stringify(item)))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn js_array_id(parts: &[String]) -> String {
    format!("[{}]", parts.join(","))
}

fn js_strict_eq(first: Option<&Value>, second: Option<&Value>) -> bool {
    match (first, second) {
        (None, None) => true,
        (None, Some(_)) | (Some(_), None) => false,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => {
            matches!((a.as_f64(), b.as_f64()), (Some(x), Some(y)) if x == y)
        }
        (Some(Value::String(a)), Some(Value::String(b))) => a == b,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        // Parsed JSON objects/arrays are distinct references across lines.
        _ => false,
    }
}

fn js_string_to_number(text: &str) -> f64 {
    let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix("0x") {
        return u128::from_str_radix(hex, 16)
            .map(|value| value as f64)
            .unwrap_or(f64::NAN);
    }
    if let Some(bin) = lower.strip_prefix("0b") {
        return u128::from_str_radix(bin, 2)
            .map(|value| value as f64)
            .unwrap_or(f64::NAN);
    }
    if let Some(oct) = lower.strip_prefix("0o") {
        return u128::from_str_radix(oct, 8)
            .map(|value| value as f64)
            .unwrap_or(f64::NAN);
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn js_to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(true) => "true".to_string(),
        Value::Bool(false) => "false".to_string(),
        Value::Number(number) => number
            .as_f64()
            .map(js_number_to_string)
            .unwrap_or_else(|| "NaN".to_string()),
        Value::String(text) => text.clone(),
        Value::Array(_) => js_array_join(value),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn js_array_join(value: &Value) -> String {
    let Value::Array(items) = value else {
        return String::new();
    };
    let parts: Vec<String> = items
        .iter()
        .map(|item| match item {
            Value::Null => String::new(),
            Value::Array(_) => js_array_join(item),
            _ => js_to_string(item),
        })
        .collect();
    parts.join(",")
}

fn js_number_coerce(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(true)) => 1.0,
        Some(Value::Bool(false)) => 0.0,
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => js_string_to_number(text),
        // Number(array) is Number(Array.prototype.join.call(array, ',')).
        Some(Value::Array(_)) => {
            js_string_to_number(&js_array_join(value.unwrap_or(&Value::Null)))
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn valid_count(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => {
            let raw = number.as_f64()?;
            if raw.is_finite()
                && raw >= 0.0
                && raw.fract() == 0.0
                && raw <= MAX_SAFE_INTEGER
            {
                Some(raw as i64)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn count(value: Option<&Value>) -> i64 {
    valid_count(value).unwrap_or(0)
}

fn safe_integer(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => {
            let raw = number.as_f64()?;
            if raw.is_finite() && raw.fract() == 0.0 && raw.abs() <= MAX_SAFE_INTEGER {
                Some(raw as i64)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number.as_f64().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn amount(value: Option<&Value>) -> Option<f64> {
    finite_number(value).filter(|value| *value >= 0.0)
}

// ---------------------------------------------------------------------------
// Dates / times
// ---------------------------------------------------------------------------

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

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

/// UTC calendar parts (year, month, day, hour, minute, second, weekday).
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

fn iso_date(ms: i64) -> String {
    let (year, month, day, _, _, _, _) = utc_parts(ms);
    format!("{year:04}-{month:02}-{day:02}")
}

fn parse_iso_ms(text: &str) -> Option<i64> {
    let text = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let bytes = text.as_bytes();
    let digits = |from: usize, to: usize| -> Option<i64> {
        let mut value: i64 = 0;
        for &byte in &bytes[from..to] {
            if !byte.is_ascii_digit() {
                return None;
            }
            value = value * 10 + i64::from(byte - b'0');
        }
        Some(value)
    };
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = digits(0, 4)?;
    let month = digits(5, 7)?;
    let day = digits(8, 10)?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let days = days_from_civil(year, month, day);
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
    let mut pos = 16;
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
    let offset_sec: i64 = if pos == bytes.len() {
        // JS Date.parse treats a zone-less timestamp as local time. The
        // readers only emit explicit-zone ISO strings; treat zone-less input
        // as UTC rather than guessing the host offset.
        0
    } else {
        match bytes[pos] {
            b'Z' | b'z' => {
                if pos + 1 != bytes.len() {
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
                let (oh, om) = if rest.len() == 2 && rest.bytes().all(|c| c.is_ascii_digit()) {
                    (rest.parse::<i64>().ok()?, 0)
                } else if rest.len() == 4 && rest.bytes().all(|c| c.is_ascii_digit()) {
                    (
                        rest[..2].parse::<i64>().ok()?,
                        rest[2..].parse::<i64>().ok()?,
                    )
                } else if rest.len() == 5
                    && rest.as_bytes()[2] == b':'
                    && rest[..2].bytes().all(|c| c.is_ascii_digit())
                    && rest[3..].bytes().all(|c| c.is_ascii_digit())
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
        }
    };
    Some(((days * 86_400 + hour * 3600 + minute * 60 + second - offset_sec) * 1000) + frac_ms)
}

fn date_parse_value(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::String(text)) => parse_iso_ms(text).map(|value| value as f64),
        Some(Value::Number(number)) => {
            let text = js_number_to_string(number.as_f64()?);
            parse_iso_ms(&text).map(|value| value as f64)
        }
        _ => None,
    }
}

fn js_time(value: Option<&Value>) -> Option<f64> {
    let raw = match value {
        Some(Value::String(text)) => parse_iso_ms(text).map(|value| value as f64)?,
        Some(other) => js_number_coerce(Some(other)),
        None => return None,
    };
    if raw.is_finite() && raw > 0.0 {
        Some(if raw < 1e11 { raw * 1000.0 } else { raw })
    } else {
        None
    }
}

fn sql_time(value: Option<&Value>) -> Option<f64> {
    js_time(value)
}

fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => {
            let mut out = String::new();
            let mut units = 0usize;
            for ch in text.chars() {
                if ('\u{0000}'..='\u{001f}').contains(&ch) {
                    continue;
                }
                let width = ch.len_utf16();
                if units + width > 256 {
                    break;
                }
                out.push(ch);
                units += width;
            }
            out
        }
        _ => String::new(),
    }
}

fn sql_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(integer) => json_int(integer),
        ValueRef::Real(real) => json_num(real),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        // node:sqlite returns BLOBs as Uint8Array; keep them non-strings so the
        // JS helpers treat them like the JS reader does.
        ValueRef::Blob(bytes) => {
            Value::Array(bytes.iter().map(|byte| json_int(i64::from(*byte))).collect())
        }
    }
}

fn mtime_ms(meta: &fs::Metadata) -> Option<f64> {
    let modified = meta.modified().ok()?;
    Some(match modified.duration_since(UNIX_EPOCH) {
        Ok(elapsed) => {
            elapsed.as_secs() as f64 * 1000.0 + elapsed.subsec_nanos() as f64 / 1e6
        }
        Err(error) => -(error.duration().as_secs_f64() * 1000.0),
    })
}

// ---------------------------------------------------------------------------
// File walking / JSONL helper
// ---------------------------------------------------------------------------

fn walk_dir(
    dir: &Path,
    depth: usize,
    accept: &dyn Fn(&str) -> bool,
    out: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if depth > MAX_WALK_DEPTH {
        return Ok(());
    }
    let iterator =
        fs::read_dir(dir).map_err(|_| err(&format!("cannot read directory {}", dir.display())))?;
    let mut entries = Vec::new();
    for entry in iterator {
        let entry = entry.map_err(|_| err(&format!("cannot read directory {}", dir.display())))?;
        entries.push(entry);
    }
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            walk_dir(&entry.path(), depth + 1, accept, out)?;
        } else if file_type.is_file() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if accept(&name) {
                out.push(entry.path());
            }
        }
    }
    Ok(())
}

fn walk_files(root: &Path, accept: &dyn Fn(&str) -> bool) -> Result<Vec<PathBuf>, String> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    walk_dir(root, 0, accept, &mut out)?;
    out.sort();
    Ok(out)
}

fn append_capped(buffer: &mut Vec<u8>, overlong: &mut bool, segment: &[u8]) {
    if *overlong {
        return;
    }
    if buffer.len() + segment.len() > LINE_CAP {
        buffer.extend_from_slice(&segment[..LINE_CAP - buffer.len()]);
        *overlong = true;
    } else {
        buffer.extend_from_slice(segment);
    }
}

/// Next line without its `\n`; `overlong` marks a line past the byte cap,
/// whose remainder is consumed and discarded instead of buffered.
fn next_line(reader: &mut impl BufRead) -> Result<Option<(Vec<u8>, bool)>, String> {
    let mut buffer = Vec::with_capacity(4096);
    let mut overlong = false;
    let mut saw_any = false;
    loop {
        let chunk = reader
            .fill_buf()
            .map_err(|_| err("read failed"))?;
        if chunk.is_empty() {
            break;
        }
        saw_any = true;
        match memchr::memchr(b'\n', chunk) {
            Some(end) => {
                append_capped(&mut buffer, &mut overlong, &chunk[..end]);
                reader.consume(end + 1);
                return Ok(Some((buffer, overlong)));
            }
            None => {
                let len = chunk.len();
                append_capped(&mut buffer, &mut overlong, chunk);
                reader.consume(len);
            }
        }
    }
    Ok(saw_any.then_some((buffer, overlong)))
}

fn jsonl_line_text(line: &[u8]) -> Option<String> {
    let line = if line.last() == Some(&b'\r') {
        &line[..line.len() - 1]
    } else {
        line
    };
    if line.len() > MAX_LINE_UTF16 && line.iter().filter(|byte| **byte >= 0x80).count() > 0 {
        let text = String::from_utf8_lossy(line);
        if text.encode_utf16().count() > MAX_LINE_UTF16 {
            return None;
        }
        return Some(text.into_owned());
    }
    let text = String::from_utf8_lossy(line);
    if text.encode_utf16().count() > MAX_LINE_UTF16 {
        return None;
    }
    Some(text.into_owned())
}

// ---------------------------------------------------------------------------
// Pi
// ---------------------------------------------------------------------------

fn scan_pi(
    root: &Path,
    since_ms: Option<f64>,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let files = walk_files(root, &|name| name.ends_with(".jsonl"))?;
    let mut skipped_files = 0usize;
    for file in files {
        if let Some(since) = since_ms {
            match fs::metadata(&file).ok().and_then(|meta| mtime_ms(&meta)) {
                Some(mtime) if mtime < since => continue,
                None => continue,
                Some(_) => {}
            }
        }
        match read_pi_file(&file, emit) {
            Ok(true) => {}
            Ok(false) => skipped_files += 1,
            Err(error) => return Err(error),
        }
    }
    Ok(json!({
        "available": root.exists(),
        "periodBasis": "native_events",
        "skippedFiles": skipped_files,
    }))
}

/// Returns `Ok(false)` for file-level failures the JS reader catches.
fn read_pi_file(
    file: &Path,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<bool, String> {
    let handle = match File::open(file) {
        Ok(handle) => handle,
        Err(_) => return Ok(false),
    };
    let mut reader = BufReader::with_capacity(64 * 1024, handle);
    let file_string = file.to_string_lossy().into_owned();
    let mut session_id = Value::String(file_string.clone());
    let mut thinking_level: Option<Value> = None;
    let mut selected_model: Option<Value> = None;
    let mut selected_provider: Option<Value> = None;
    let mut selected_api: Option<Value> = None;
    loop {
        let (line, overlong) = match next_line(&mut reader) {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(_) => return Ok(false),
        };
        if overlong {
            continue;
        }
        let Some(text) = jsonl_line_text(&line) else {
            continue;
        };
        let entry: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if entry.is_null() {
            // `entry.type` on null throws inside the JS try/catch.
            return Ok(false);
        }
        let entry_type = entry.get("type").and_then(Value::as_str);
        if entry_type == Some("session") {
            session_id = match entry.get("id") {
                Some(id) if js_truthy(Some(id)) => id.clone(),
                _ => Value::String(file_string.clone()),
            };
            thinking_level = None;
            continue;
        }
        if entry_type == Some("thinking_level_change") {
            thinking_level = entry.get("thinkingLevel").cloned();
            continue;
        }
        if entry_type == Some("model_change") {
            let model_id = entry.get("modelId");
            let provider = entry.get("provider");
            if !js_strict_eq(model_id, selected_model.as_ref())
                || !js_strict_eq(provider, selected_provider.as_ref())
            {
                selected_api = None;
            }
            selected_model = model_id.cloned();
            selected_provider = provider.cloned();
            continue;
        }
        let message = if entry_type == Some("message")
            && entry
                .get("message")
                .and_then(|message| message.get("role"))
                .and_then(Value::as_str)
                == Some("assistant")
        {
            entry.get("message")
        } else {
            None
        };
        if let Some(message) = message {
            selected_model = message.get("model").cloned();
            selected_provider = message.get("provider").cloned();
            selected_api = message.get("api").cloned();
        }
        let summary = matches!(entry_type, Some("compaction") | Some("branch_summary"));
        let entry_usage = if entry_type == Some("usage") || summary {
            entry.get("usage")
        } else {
            None
        };
        let usage = match message.and_then(|message| message.get("usage")) {
            Some(value) if !value.is_null() => Some(value),
            _ => entry_usage,
        };
        let model = coalesce(
            message.and_then(|message| message.get("model")),
            coalesce(
                entry.get("model"),
                if summary {
                    selected_model.as_ref()
                } else {
                    None
                },
            ),
        );
        let provider = coalesce(
            message.and_then(|message| message.get("provider")),
            coalesce(
                entry.get("provider"),
                if summary {
                    selected_provider.as_ref()
                } else {
                    None
                },
            ),
        );
        let at = date_parse_value(entry.get("timestamp"));
        if !js_truthy(usage) || !js_truthy(model) || at.is_none() || !js_truthy(entry.get("id")) {
            continue;
        }
        let usage = usage.unwrap_or(&Value::Null);
        let fresh = count(usage.get("input"));
        let cache_read = count(usage.get("cacheRead"));
        let cache_write = count(usage.get("cacheWrite"));
        let output = count(usage.get("output"));
        if fresh == 0 && cache_read == 0 && cache_write == 0 && output == 0 {
            continue;
        }
        let duration_ms = message
            .and_then(|message| message.get("durationMs"))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map(|value| value.round());
        let api = coalesce(
            message.and_then(|message| message.get("api")),
            coalesce(
                entry.get("api"),
                if summary {
                    selected_api.as_ref()
                } else {
                    None
                },
            ),
        );
        let effort = coalesce(
            message.and_then(|message| message.get("thinkingLevel")),
            coalesce(entry.get("thinkingLevel"), thinking_level.as_ref()),
        );
        let entry_id = entry.get("id").cloned().unwrap_or(Value::Null);
        let usage_id = js_array_id(&[
            js_quote("pi"),
            js_json_stringify(&session_id),
            js_json_stringify(&entry_id),
        ]);
        let mut row = Map::new();
        row.insert("usageId".into(), Value::String(usage_id));
        row.insert("sessionId".into(), session_id.clone());
        row.insert("time".into(), json_num(at.unwrap_or(0.0)));
        row.insert("model".into(), model.cloned().unwrap_or(Value::Null));
        row.insert(
            "provider".into(),
            if js_truthy(provider) {
                provider.cloned().unwrap_or(Value::Null)
            } else {
                Value::String(String::new())
            },
        );
        row.insert("input".into(), json_int(fresh + cache_read + cache_write));
        row.insert("cacheRead".into(), json_int(cache_read));
        row.insert("cacheWrite".into(), json_int(cache_write));
        row.insert("output".into(), json_int(output));
        row.insert(
            "reasoning".into(),
            json_int(count(usage.get("reasoning"))),
        );
        row.insert("requests".into(), json_int(1));
        row.insert("turns".into(), json_int(0));
        if let Some(Value::String(api_text)) = api {
            row.insert("api".into(), Value::String(api_text.clone()));
        }
        if let Some(Value::String(effort_text)) = effort {
            row.insert("effort".into(), Value::String(effort_text.clone()));
        }
        if summary {
            row.insert(
                "purpose".into(),
                Value::String(
                    if entry_type == Some("compaction") {
                        "compact"
                    } else {
                        "branch-summary"
                    }
                    .to_string(),
                ),
            );
        }
        if let Some(duration) = duration_ms {
            for key in ["firstTextMs", "firstOutputMs"] {
                if let Some(value) = message
                    .and_then(|message| message.get(key))
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && *value >= 0.0 && *value <= duration)
                {
                    row.insert(key.into(), json_num(value));
                }
            }
            row.insert("durationMs".into(), json_num(duration));
            row.insert("timingBasis".into(), Value::String("native-recorded".into()));
        }
        if let Some(total) = usage
            .get("cost")
            .and_then(|cost| cost.get("total"))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
        {
            row.insert(
                "cost".into(),
                json!({"basis": "native_estimate", "usd": json_num(total)}),
            );
        }
        emit(Value::Object(row))?;
    }
    Ok(true)
}

// ---------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------

fn dir_basename(path: &Path) -> String {
    path.parent()
        .and_then(|parent| parent.file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn js_key(value: Option<&Value>) -> String {
    match value {
        Some(value) => js_json_stringify(value),
        None => "null".to_string(),
    }
}

fn grok_number(value: Option<&Value>) -> f64 {
    let number = js_number_coerce(value);
    if number.is_finite() {
        number.max(0.0)
    } else {
        0.0
    }
}

fn scan_grok(
    root: &Path,
    since_ms: Option<f64>,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let files = walk_files(root, &|name| name == "events.jsonl" || name == "usage.json")?;
    let mut selected = Vec::new();
    for file in files {
        if let Some(since) = since_ms {
            match fs::metadata(&file).ok().and_then(|meta| mtime_ms(&meta)) {
                Some(mtime) if mtime < since => continue,
                None => continue,
                Some(_) => {}
            }
        }
        selected.push(file);
    }
    let mut metered: HashSet<String> = HashSet::new();
    let mut activity: HashSet<String> = HashSet::new();
    let mut rows: Vec<Value> = Vec::new();

    for file in selected
        .iter()
        .filter(|file| file.file_name().and_then(|name| name.to_str()) == Some("usage.json"))
    {
        let Ok(meta) = fs::metadata(file) else {
            continue;
        };
        if meta.len() > 4 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = fs::read(file) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        let Ok(usage) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let Value::Object(usage_map) = &usage else {
            continue;
        };
        let id = match usage_map.get("sessionId") {
            Some(value) if js_truthy(Some(value)) => value.clone(),
            _ => Value::String(dir_basename(file)),
        };
        let Some(Value::Array(turns)) = usage_map.get("turns") else {
            continue;
        };
        metered.insert(js_json_stringify(&id));
        let updated_at = usage_map.get("updatedAt");
        'turns: for turn in turns {
            if turn.is_null() {
                break;
            }
            let ended_at = turn.get("endedAt");
            let time_value = if js_truthy(ended_at) {
                ended_at
            } else {
                updated_at
            };
            let Some(at) = date_parse_value(time_value) else {
                continue;
            };
            let primary = turn.get("primaryModelId");
            let models: Vec<(Value, &Value)> = match turn.get("modelUsage") {
                Some(Value::Object(model_usage)) if !model_usage.is_empty() => model_usage
                    .iter()
                    .map(|(key, value)| (Value::String(key.clone()), value))
                    .collect(),
                Some(Value::Array(items)) if !items.is_empty() => items
                    .iter()
                    .enumerate()
                    .map(|(index, value)| (Value::String(index.to_string()), value))
                    .collect(),
                _ => {
                    let model = match primary {
                        Some(value) if js_truthy(Some(value)) => value.clone(),
                        _ => Value::String(UNKNOWN_MODEL.to_string()),
                    };
                    vec![(model, turn)]
                }
            };
            for (model, value) in models {
                if value.is_null() {
                    break 'turns;
                }
                let turns_flag = if js_strict_eq(Some(&model), primary) {
                    1
                } else {
                    0
                };
                let mut row = Map::new();
                row.insert("time".into(), json_num(at));
                row.insert("model".into(), model);
                row.insert("sessionId".into(), id.clone());
                row.insert("input".into(), json_num(grok_number(value.get("inputTokens"))));
                row.insert("output".into(), json_num(grok_number(value.get("outputTokens"))));
                row.insert(
                    "cacheRead".into(),
                    json_num(grok_number(value.get("cachedReadTokens"))),
                );
                row.insert(
                    "cacheWrite".into(),
                    json_num(grok_number(value.get("cacheCreationTokens"))),
                );
                row.insert(
                    "reasoning".into(),
                    json_num(grok_number(value.get("reasoningTokens"))),
                );
                row.insert(
                    "requests".into(),
                    json_num(grok_number(value.get("modelCalls"))),
                );
                row.insert("turns".into(), json_int(turns_flag));
                rows.push(Value::Object(row));
            }
        }
    }

    for file in selected
        .iter()
        .filter(|file| file.file_name().and_then(|name| name.to_str()) == Some("events.jsonl"))
    {
        let handle = File::open(file).map_err(|_| err("cannot read events.jsonl"))?;
        let mut reader = BufReader::with_capacity(64 * 1024, handle);
        let mut model = Value::String(UNKNOWN_MODEL.to_string());
        loop {
            let (line, overlong) = match next_line(&mut reader) {
                Ok(Some(line)) => line,
                Ok(None) => break,
                Err(error) => return Err(error),
            };
            if overlong {
                continue;
            }
            let Some(text) = jsonl_line_text(&line) else {
                continue;
            };
            let record: Value = match serde_json::from_str(&text) {
                Ok(value) => value,
                Err(_) => continue,
            };
            if record.is_null() {
                continue;
            }
            if record.get("type").and_then(Value::as_str) != Some("turn_started") {
                continue;
            }
            let Some(at) = date_parse_value(record.get("ts")) else {
                continue;
            };
            let id = match record.get("session_id") {
                Some(value) if js_truthy(Some(value)) => value.clone(),
                _ => Value::String(dir_basename(file)),
            };
            if metered.contains(&js_json_stringify(&id)) {
                continue;
            }
            if let Some(model_id) = record.get("model_id") {
                if js_truthy(Some(model_id)) {
                    model = model_id.clone();
                }
            }
            activity.insert(js_json_stringify(&id));
            rows.push(json!({"time": json_num(at), "model": model, "sessionId": id, "turns": 1}));
        }
    }

    if let Some(since) = since_ms {
        rows.retain(|row| {
            row.get("time")
                .and_then(Value::as_f64)
                .is_some_and(|time| time >= since)
        });
    }
    for row in rows {
        emit(row)?;
    }
    Ok(json!({
        "available": root.exists(),
        "meteredSessions": metered.len(),
        "activityOnlySessions": activity.len(),
    }))
}

// ---------------------------------------------------------------------------
// Hermes
// ---------------------------------------------------------------------------

const HERMES_FIELDS: [&str; 14] = [
    "model",
    "billing_provider",
    "billing_base_url",
    "billing_mode",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "api_call_count",
    "estimated_cost_usd",
    "actual_cost_usd",
    "cost_status",
    "cost_source",
];

#[derive(Default, Clone)]
struct HermesItem {
    native_id: Option<Value>,
    session_id: Option<Value>,
    first_seen: Option<Value>,
    last_seen: Option<Value>,
    model: Option<Value>,
    billing_provider: Option<Value>,
    billing_base_url: Option<Value>,
    billing_mode: Option<Value>,
    input_tokens: Option<Value>,
    output_tokens: Option<Value>,
    cache_read_tokens: Option<Value>,
    cache_write_tokens: Option<Value>,
    reasoning_tokens: Option<Value>,
    api_call_count: Option<Value>,
    estimated_cost_usd: Option<Value>,
    actual_cost_usd: Option<Value>,
    cost_status: Option<Value>,
    cost_source: Option<Value>,
}

fn sql_err(error: rusqlite::Error) -> String {
    format!("external_usage_scan: {error}")
}

fn read_sql_opt(row: &rusqlite::Row<'_>, index: usize) -> Result<Option<Value>, String> {
    let raw = row.get_ref(index).map_err(sql_err)?;
    let value = sql_to_json(raw);
    Ok(if value.is_null() { None } else { Some(value) })
}

fn hermes_columns(db: &Connection, table: &str) -> Result<HashSet<String>, String> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = db.prepare(&sql).map_err(sql_err)?;
    let mut rows = stmt.query([]).map_err(sql_err)?;
    let mut columns = HashSet::new();
    while let Some(row) = rows.next().map_err(sql_err)? {
        let name: String = row.get(1).map_err(sql_err)?;
        columns.insert(name);
    }
    Ok(columns)
}

fn hermes_select(columns: &HashSet<String>, fields: &[&str]) -> String {
    fields
        .iter()
        .map(|field| {
            if columns.contains(*field) {
                (*field).to_string()
            } else {
                format!("NULL AS {field}")
            }
        })
        .collect::<Vec<_>>()
        .join(",")
}

fn hermes_item_from_fields(
    row: &rusqlite::Row<'_>,
    offset: usize,
    native_id: Option<Value>,
    session_id: Option<Value>,
    first_seen: Option<Value>,
    last_seen: Option<Value>,
) -> Result<HermesItem, String> {
    Ok(HermesItem {
        native_id,
        session_id,
        first_seen,
        last_seen,
        model: read_sql_opt(row, offset)?,
        billing_provider: read_sql_opt(row, offset + 1)?,
        billing_base_url: read_sql_opt(row, offset + 2)?,
        billing_mode: read_sql_opt(row, offset + 3)?,
        input_tokens: read_sql_opt(row, offset + 4)?,
        output_tokens: read_sql_opt(row, offset + 5)?,
        cache_read_tokens: read_sql_opt(row, offset + 6)?,
        cache_write_tokens: read_sql_opt(row, offset + 7)?,
        reasoning_tokens: read_sql_opt(row, offset + 8)?,
        api_call_count: read_sql_opt(row, offset + 9)?,
        estimated_cost_usd: read_sql_opt(row, offset + 10)?,
        actual_cost_usd: read_sql_opt(row, offset + 11)?,
        cost_status: read_sql_opt(row, offset + 12)?,
        cost_source: read_sql_opt(row, offset + 13)?,
    })
}

fn scan_hermes(
    home: &Path,
    since_ms: Option<f64>,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let file = home.join("state.db");
    if !file.exists() {
        return Ok(json!({
            "available": false,
            "periodBasis": "session_last_seen",
        }));
    }
    let db = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sql_err)?;
    db.busy_timeout(Duration::from_millis(250)).map_err(sql_err)?;
    let _ = db.execute_batch("PRAGMA query_only=ON");

    let mut tables = HashSet::new();
    {
        let mut stmt = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .map_err(sql_err)?;
        let mut rows = stmt.query([]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            if let Ok(name) = row.get::<_, String>(0) {
                tables.insert(name);
            }
        }
    }

    let mut items: Vec<HermesItem> = Vec::new();
    let mut attributed: HashSet<String> = HashSet::new();
    let mut all_fields: Vec<&str> = HERMES_FIELDS.to_vec();
    all_fields.push("task");

    if tables.contains("session_model_usage") {
        let columns = hermes_columns(&db, "session_model_usage")?;
        let expression = hermes_select(&columns, &all_fields);
        let sql = format!(
            "SELECT rowid AS native_id,session_id,first_seen,last_seen,{expression} FROM session_model_usage"
        );
        let mut stmt = db.prepare(&sql).map_err(sql_err)?;
        let mut rows = stmt.query([]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            let native_id = read_sql_opt(row, 0)?;
            let session_id = read_sql_opt(row, 1)?;
            let first_seen = read_sql_opt(row, 2)?;
            let last_seen = read_sql_opt(row, 3)?;
            let item = hermes_item_from_fields(
                row,
                4,
                native_id,
                session_id,
                first_seen,
                last_seen,
            )?;
            attributed.insert(js_key(item.session_id.as_ref()));
            items.push(item);
        }
    }

    if tables.contains("sessions") {
        let columns = hermes_columns(&db, "sessions")?;
        let expression = hermes_select(&columns, &HERMES_FIELDS);
        let sql = format!(
            "SELECT id,started_at,last_activity_at,ended_at,{expression} FROM sessions"
        );
        let mut stmt = db.prepare(&sql).map_err(sql_err)?;
        let mut rows = stmt.query([]).map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            let id = read_sql_opt(row, 0)?;
            let started_at = read_sql_opt(row, 1)?;
            let last_activity_at = read_sql_opt(row, 2)?;
            let ended_at = read_sql_opt(row, 3)?;
            if attributed.contains(&js_key(id.as_ref())) {
                continue;
            }
            let last_seen = if js_truthy(ended_at.as_ref()) {
                ended_at.clone()
            } else if js_truthy(last_activity_at.as_ref()) {
                last_activity_at.clone()
            } else {
                started_at.clone()
            };
            let item =
                hermes_item_from_fields(row, 4, None, id, started_at, last_seen)?;
            items.push(item);
        }
    }

    let file_string = file.to_string_lossy().into_owned();
    let mut activity_only = 0usize;
    for item in items {
        if count(item.api_call_count.as_ref()) == 0
            && count(item.input_tokens.as_ref()) == 0
            && count(item.output_tokens.as_ref()) == 0
        {
            activity_only += 1;
            continue;
        }
        let at = sql_time(item.last_seen.as_ref());
        let first = sql_time(item.first_seen.as_ref());
        let Some(at) = at else {
            continue;
        };
        if let Some(since) = since_ms {
            if at < since {
                continue;
            }
        }
        let cache_read = count(item.cache_read_tokens.as_ref());
        let cache_write = count(item.cache_write_tokens.as_ref());
        let provider = text_of(item.billing_provider.as_ref());
        let billing_mode = text_of(item.billing_mode.as_ref());
        let status = text_of(item.cost_status.as_ref());
        let session_id_text = text_of(item.session_id.as_ref());
        let model_text = text_of(item.model.as_ref());
        let model = if model_text.is_empty() {
            UNKNOWN_MODEL.to_string()
        } else {
            model_text
        };
        let native_id = match item.native_id.as_ref() {
            Some(value) if !value.is_null() => js_json_stringify(value),
            _ => js_quote("legacy"),
        };
        let first_json = first.map(json_num).unwrap_or(Value::Null);
        let usage_id = js_array_id(&[
            js_quote("hermes"),
            js_quote(&file_string),
            js_key(item.session_id.as_ref()),
            native_id,
            js_json_stringify(&first_json),
        ]);
        let mut row = Map::new();
        row.insert("usageId".into(), Value::String(usage_id));
        row.insert("time".into(), json_num(at));
        row.insert("firstTime".into(), first_json);
        row.insert("model".into(), Value::String(model));
        row.insert("provider".into(), Value::String(provider));
        row.insert("billingMode".into(), Value::String(billing_mode.clone()));
        row.insert("sessionId".into(), Value::String(session_id_text));
        row.insert(
            "input".into(),
            json_int(count(item.input_tokens.as_ref()) + cache_read + cache_write),
        );
        row.insert("cacheRead".into(), json_int(cache_read));
        row.insert("cacheWrite".into(), json_int(cache_write));
        row.insert("output".into(), json_int(count(item.output_tokens.as_ref())));
        row.insert(
            "reasoning".into(),
            json_int(count(item.reasoning_tokens.as_ref())),
        );
        row.insert(
            "requests".into(),
            json_int(count(item.api_call_count.as_ref())),
        );
        row.insert("turns".into(), json_int(0));
        let cost = if status == "included" || billing_mode == "subscription_included" {
            json!({"basis": "subscription_included", "usd": null})
        } else if status == "actual" && amount(item.actual_cost_usd.as_ref()).is_some() {
            json!({"basis": "provider_reported", "usd": json_num(amount(item.actual_cost_usd.as_ref()).unwrap_or(0.0))})
        } else if status == "estimated" && amount(item.estimated_cost_usd.as_ref()).is_some() {
            json!({"basis": "native_estimate", "usd": json_num(amount(item.estimated_cost_usd.as_ref()).unwrap_or(0.0))})
        } else {
            json!({"basis": "unknown", "usd": null})
        };
        row.insert("cost".into(), cost);
        row.insert(
            "costSource".into(),
            Value::String(text_of(item.cost_source.as_ref())),
        );
        row.insert(
            "endpoint".into(),
            Value::String(endpoint_value(item.billing_base_url.as_ref())),
        );
        emit(Value::Object(row))?;
    }

    Ok(json!({
        "available": true,
        "periodBasis": "session_last_seen",
        "activityOnlySessions": activity_only,
    }))
}

fn endpoint_value(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => endpoint(text),
        _ => String::new(),
    }
}

fn endpoint(text: &str) -> String {
    let cleaned = text
        .trim_matches(|ch: char| ch <= '\u{0020}')
        .replace(['\t', '\n', '\r'], "");
    let Some(colon) = cleaned.find(':') else {
        return String::new();
    };
    let scheme = &cleaned[..colon];
    let mut scheme_chars = scheme.chars();
    let Some(first) = scheme_chars.next() else {
        return String::new();
    };
    if !first.is_ascii_alphabetic()
        || !scheme_chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
    {
        return String::new();
    }
    let protocol = format!("{}:", scheme.to_ascii_lowercase());
    let special = matches!(protocol.as_str(), "http:" | "https:" | "ws:" | "wss:" | "ftp:");
    let rest = &cleaned[colon + 1..];
    let (host, raw_path) = if let Some(after) = rest.strip_prefix("//") {
        let end = after
            .find(|ch| matches!(ch, '/' | '?' | '#'))
            .unwrap_or(after.len());
        let authority = &after[..end];
        let tail = &after[end..];
        let host_port = match authority.rfind('@') {
            Some(index) => &authority[index + 1..],
            None => authority,
        };
        let (raw_host, raw_port) = if let Some(stripped) = host_port.strip_prefix('[') {
            match stripped.find(']') {
                Some(close) => {
                    let host = &stripped[..=close];
                    let remainder = &stripped[close + 1..];
                    let port = remainder.strip_prefix(':');
                    (host, port)
                }
                None => return String::new(),
            }
        } else {
            match host_port.rfind(':') {
                Some(index) => (&host_port[..index], Some(&host_port[index + 1..])),
                None => (host_port, None),
            }
        };
        let host_lower = raw_host.to_ascii_lowercase();
        if special && host_lower.is_empty() && protocol != "file:" {
            return String::new();
        }
        let mut port_suffix = String::new();
        if let Some(port_text) = raw_port {
            if !port_text.is_empty() {
                if !port_text.bytes().all(|byte| byte.is_ascii_digit()) {
                    return String::new();
                }
                let port: u32 = port_text.parse().unwrap_or(u32::MAX);
                if port > 65535 {
                    return String::new();
                }
                let default_port = match protocol.as_str() {
                    "http:" | "ws:" => Some(80),
                    "https:" | "wss:" => Some(443),
                    "ftp:" => Some(21),
                    _ => None,
                };
                if Some(port) != default_port {
                    port_suffix = format!(":{port}");
                }
            }
        }
        let path_end = tail.find(|ch| matches!(ch, '?' | '#')).unwrap_or(tail.len());
        (
            format!("{host_lower}{port_suffix}"),
            normalize_url_path(&tail[..path_end]),
        )
    } else if special {
        return String::new();
    } else {
        let path_end = rest.find(|ch| matches!(ch, '?' | '#')).unwrap_or(rest.len());
        (String::new(), normalize_url_path(&rest[..path_end]))
    };
    let path = raw_path.trim_end_matches('/');
    format!("{protocol}//{host}{path}")
}

fn normalize_url_path(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let leading = path.starts_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "." => {}
            ".." => {
                segments.pop();
            }
            _ => segments.push(segment),
        }
    }
    let mut joined = segments.join("/");
    if leading && !joined.starts_with('/') {
        joined.insert(0, '/');
    }
    joined
}

// ---------------------------------------------------------------------------
// DeepSeek
// ---------------------------------------------------------------------------

const DS_MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const DS_MAX_DECODED_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone)]
struct DsHeader {
    kind: Option<Value>,
    version: Option<Value>,
    created_at: Option<Value>,
    is_seeded: Option<Value>,
}

#[derive(Default, Clone)]
struct DsTiming {
    first_chunk: Option<f64>,
    first_text: Option<f64>,
}

#[derive(Clone)]
struct DsSource {
    model: Option<Value>,
    provider: Option<Value>,
    api: String,
}

#[derive(Clone)]
struct DsUsage {
    input_tokens: Option<Value>,
    output_tokens: Option<Value>,
    total_tokens: Option<Value>,
    cache_read_tokens: Option<Value>,
    cache_write_tokens: Option<Value>,
    reasoning_tokens: Option<Value>,
}

enum DsData {
    Context {
        model: Option<Value>,
        provider: Option<Value>,
    },
    HeaderConfig {
        model: Option<Value>,
        provider: Option<Value>,
        reasoning_effort: Option<Value>,
    },
    EndSeed {
        inherited: Option<Value>,
    },
    Assistant {
        turn: Option<Value>,
        step: Option<Value>,
        source: Option<DsSource>,
        usage: Option<DsUsage>,
        timing: DsTiming,
    },
    Default {
        turn: Option<Value>,
        step: Option<Value>,
    },
}

struct DsEvent {
    kind: Option<String>,
    seq: Option<Value>,
    time: Option<Value>,
    data: Option<DsData>,
}

fn stream_usage(stream: Option<&Value>) -> Option<&Value> {
    let Some(Value::Array(items)) = stream else {
        return None;
    };
    for record in items.iter().rev() {
        if record.get("type").and_then(Value::as_str) != Some("chunk") {
            continue;
        }
        let Some(chunk) = record.get("chunk") else {
            continue;
        };
        if chunk.get("type").and_then(Value::as_str) != Some("usage") {
            continue;
        }
        return chunk.get("usage");
    }
    None
}

fn stream_timing(stream: Option<&Value>) -> DsTiming {
    let Some(Value::Array(items)) = stream else {
        return DsTiming::default();
    };
    let mut timing = DsTiming::default();
    for record in items {
        let at = js_time(record.get("time")).or_else(|| js_time(record.get("time0")));
        let Some(at) = at else {
            continue;
        };
        if timing.first_chunk.is_none_or(|current| at < current) {
            timing.first_chunk = Some(at);
        }
        let kind_value = record.get("type");
        let kind = if js_truthy(kind_value) {
            kind_value
        } else {
            record.get("chunk").and_then(|chunk| chunk.get("type"))
        };
        if kind.and_then(Value::as_str) == Some("text-chunks")
            && timing.first_text.is_none_or(|current| at < current)
        {
            timing.first_text = Some(at);
        }
    }
    timing
}

fn deepseek_meter_event(record: &Value) -> DsEvent {
    let kind = record
        .get("type")
        .and_then(Value::as_str)
        .map(str::to_string);
    let seq = record.get("seq").cloned();
    let time = record.get("time").cloned();
    let Some(kind_name) = kind.as_deref() else {
        return DsEvent {
            kind,
            seq,
            time,
            data: None,
        };
    };
    let Some(data) = record
        .get("data")
        .filter(|value| js_truthy(Some(value)))
    else {
        return DsEvent {
            kind,
            seq,
            time,
            data: None,
        };
    };
    let transformed = match kind_name {
        "request/context" => DsData::Context {
            model: data.get("model").cloned(),
            provider: data.get("provider").cloned(),
        },
        "request/header" => {
            let config = data.get("header").and_then(|header| header.get("config"));
            DsData::HeaderConfig {
                model: config.and_then(|config| config.get("model")).cloned(),
                provider: config.and_then(|config| config.get("provider")).cloned(),
                reasoning_effort: config
                    .and_then(|config| config.get("reasoningEffort"))
                    .cloned(),
            }
        }
        "session/end-seed" => DsData::EndSeed {
            inherited: data.get("inherited").cloned(),
        },
        "assistant/message" | "assistant/attempt" => {
            let source = data.get("message").and_then(|message| message.get("source"));
            let replay = source
                .and_then(|source| source.get("replayState"))
                .and_then(|state| state.get("response"));
            let api = match replay {
                Some(value) if js_truthy(value.get("api")) => text_of(value.get("api")),
                Some(value)
                    if value.get("kind").and_then(Value::as_str)
                        == Some("deepseek-messages") =>
                {
                    "anthropic-messages".to_string()
                }
                _ => String::new(),
            };
            let source = match source {
                Some(value) if js_truthy(Some(value)) => Some(DsSource {
                    model: value.get("model").cloned(),
                    provider: value.get("provider").cloned(),
                    api,
                }),
                _ => None,
            };
            let raw_usage = match data.get("usage") {
                Some(value) if !value.is_null() => Some(value),
                _ => stream_usage(data.get("stream")),
            };
            let usage = match raw_usage {
                Some(value) if js_truthy(Some(value)) => Some(DsUsage {
                    input_tokens: value.get("inputTokens").cloned(),
                    output_tokens: value.get("outputTokens").cloned(),
                    total_tokens: value.get("totalTokens").cloned(),
                    cache_read_tokens: value.get("cacheReadTokens").cloned(),
                    cache_write_tokens: value.get("cacheWriteTokens").cloned(),
                    reasoning_tokens: value.get("reasoningTokens").cloned(),
                }),
                _ => None,
            };
            DsData::Assistant {
                turn: data.get("turn").cloned(),
                step: data.get("step").cloned(),
                source,
                usage,
                timing: stream_timing(data.get("stream")),
            }
        }
        _ => DsData::Default {
            turn: data.get("turn").cloned(),
            step: data.get("step").cloned(),
        },
    };
    DsEvent {
        kind,
        seq,
        time,
        data: Some(transformed),
    }
}

struct DsVisit<'a> {
    header: Option<DsHeader>,
    events: Vec<DsEvent>,
    invalid: bool,
    skipped_files: &'a mut usize,
}

impl DsVisit<'_> {
    fn visit_line(&mut self, line: &[u8]) {
        if self.invalid {
            return;
        }
        let text = String::from_utf8_lossy(line);
        if text
            .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
            .is_empty()
        {
            return;
        }
        let record: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => {
                *self.skipped_files += 1;
                self.invalid = true;
                return;
            }
        };
        // `JSON.parse("null")` parses, then reading a property (or
        // destructuring it in deepseekMeterEvent) throws inside the JS try.
        if record.is_null() {
            *self.skipped_files += 1;
            self.invalid = true;
            return;
        }
        if self.header.is_none() {
            self.header = Some(DsHeader {
                kind: record.get("type").cloned(),
                version: record.get("version").cloned(),
                created_at: record.get("createdAt").cloned(),
                is_seeded: record.get("isSeeded").cloned(),
            });
        } else {
            self.events.push(deepseek_meter_event(&record));
        }
    }
}

fn consume_ds_chunk(line: &mut Vec<u8>, chunk: &[u8], visit: &mut DsVisit<'_>) {
    let mut at = 0usize;
    while at < chunk.len() {
        match memchr::memchr(b'\n', &chunk[at..]) {
            Some(relative) => {
                let end = at + relative;
                if end > at {
                    line.extend_from_slice(&chunk[at..end]);
                }
                if !line.is_empty() {
                    visit.visit_line(line);
                    line.clear();
                }
                at = end + 1;
            }
            None => {
                line.extend_from_slice(&chunk[at..]);
                break;
            }
        }
    }
}

fn decode_deepseek_frames(
    raw: &[u8],
    consume: &mut dyn FnMut(&[u8]),
) -> Result<bool, ()> {
    let mut offset = 0usize;
    let mut total = 0usize;
    let mut torn = false;
    while offset < raw.len() {
        let start = offset;
        if raw.len() - offset < 5 {
            torn = true;
            break;
        }
        let magic = u32::from_le_bytes([
            raw[offset],
            raw[offset + 1],
            raw[offset + 2],
            raw[offset + 3],
        ]);
        if magic != 0xfd2f_b528 {
            return Err(());
        }
        offset += 4;
        let descriptor = raw[offset];
        offset += 1;
        if descriptor & 24 != 0 {
            return Err(());
        }
        let flag = descriptor >> 6;
        let single = descriptor & 32 != 0;
        let dict = descriptor & 3;
        let extra = (if single { 0usize } else { 1 })
            + (if dict == 3 { 4 } else { dict as usize })
            + (if flag == 0 {
                if single {
                    1
                } else {
                    0
                }
            } else {
                1usize << flag
            });
        offset = match offset.checked_add(extra) {
            Some(value) => value,
            None => {
                torn = true;
                break;
            }
        };
        if offset > raw.len() {
            torn = true;
            break;
        }
        let mut complete = false;
        while offset + 3 <= raw.len() {
            let block = u32::from(raw[offset])
                | (u32::from(raw[offset + 1]) << 8)
                | (u32::from(raw[offset + 2]) << 16);
            offset += 3;
            let block_type = (block >> 1) & 3;
            if block_type == 3 {
                return Err(());
            }
            let size = if block_type == 1 { 1 } else { block >> 3 };
            offset = match offset.checked_add(size as usize) {
                Some(value) => value,
                None => break,
            };
            if offset > raw.len() {
                break;
            }
            if block & 1 != 0 {
                complete = true;
                break;
            }
        }
        if !complete {
            torn = true;
            break;
        }
        if descriptor & 4 != 0 {
            offset = match offset.checked_add(4) {
                Some(value) => value,
                None => {
                    torn = true;
                    break;
                }
            };
        }
        if offset > raw.len() {
            torn = true;
            break;
        }
        let frame = &raw[start..offset];
        let mut decoder =
            zstd::stream::read::Decoder::new(Cursor::new(frame)).map_err(|_| ())?;
        decoder.window_log_max(27).map_err(|_| ())?;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = decoder.read(&mut buffer).map_err(|_| ())?;
            if read == 0 {
                break;
            }
            total = total.checked_add(read).ok_or(())?;
            if total > DS_MAX_DECODED_BYTES {
                return Err(());
            }
            consume(&buffer[..read]);
        }
    }
    Ok(torn)
}

fn scan_deepseek_lines(file: &Path, visit: &mut DsVisit<'_>) -> Result<bool, ()> {
    let raw = fs::read(file).map_err(|_| ())?;
    let mut line = Vec::new();
    let torn = if file.to_string_lossy().ends_with(".zstd") {
        decode_deepseek_frames(&raw, &mut |chunk| {
            consume_ds_chunk(&mut line, chunk, visit);
        })?
    } else {
        consume_ds_chunk(&mut line, &raw, visit);
        false
    };
    if !line.is_empty() {
        visit.visit_line(&line);
    }
    Ok(torn)
}

fn deepseek_session_version(name: &str) -> Option<f64> {
    let rest = name.strip_prefix("session.v")?;
    let digits_end = rest.find(|ch: char| !ch.is_ascii_digit())?;
    if digits_end == 0 {
        return None;
    }
    let tail = &rest[digits_end..];
    if tail != ".jsonl" && tail != ".jsonl.zstd" {
        return None;
    }
    Some(rest[..digits_end].parse::<f64>().unwrap_or(f64::INFINITY))
}

struct SelectedDsFile {
    file: PathBuf,
    version: f64,
}

fn scan_deepseek(
    home: &Path,
    since_ms: Option<f64>,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let root = home.join("sessions");
    let files = walk_files(&root, &|_| true)?;
    let mut selected: Vec<SelectedDsFile> = Vec::new();
    let mut selected_by_dir: HashMap<PathBuf, usize> = HashMap::new();
    for file in files {
        let Some(name) = file.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(version) = deepseek_session_version(name) else {
            continue;
        };
        let Some(parent) = file.parent() else {
            continue;
        };
        let key = parent.to_path_buf();
        let replace = match selected_by_dir.get(&key) {
            None => true,
            Some(&index) => {
                let previous = &selected[index];
                if version > previous.version {
                    true
                } else if version == previous.version {
                    let new_mtime = fs::metadata(&file)
                        .ok()
                        .and_then(|meta| mtime_ms(&meta))
                        .ok_or_else(|| err("cannot stat DeepSeek session"))?;
                    let old_mtime = fs::metadata(&previous.file)
                        .ok()
                        .and_then(|meta| mtime_ms(&meta))
                        .ok_or_else(|| err("cannot stat DeepSeek session"))?;
                    new_mtime > old_mtime
                } else {
                    false
                }
            }
        };
        if replace {
            match selected_by_dir.get(&key) {
                Some(&index) => {
                    selected[index] = SelectedDsFile { file, version };
                }
                None => {
                    selected_by_dir.insert(key, selected.len());
                    selected.push(SelectedDsFile { file, version });
                }
            }
        }
    }

    let mut skipped_files = 0usize;
    for item in selected {
        let Ok(meta) = fs::metadata(&item.file) else {
            skipped_files += 1;
            continue;
        };
        if let Some(since) = since_ms {
            if mtime_ms(&meta).is_some_and(|mtime| mtime < since) {
                continue;
            }
        }
        if meta.len() > DS_MAX_FILE_BYTES {
            skipped_files += 1;
            continue;
        }
        let session_id = item
            .file
            .parent()
            .and_then(|parent| parent.file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let outcome: Result<(Option<DsHeader>, Vec<DsEvent>, bool), ()> = {
            let mut visit = DsVisit {
                header: None,
                events: Vec::new(),
                invalid: false,
                skipped_files: &mut skipped_files,
            };
            match scan_deepseek_lines(&item.file, &mut visit) {
                Ok(torn) => Ok((visit.header.take(), std::mem::take(&mut visit.events), torn)),
                Err(()) => Err(()),
            }
        };
        let (header, events, torn) = match outcome {
            Ok(value) => value,
            Err(()) => {
                skipped_files += 1;
                continue;
            }
        };
        if torn {
            skipped_files += 1;
        }
        match deepseek_meter_rows(header, events, &session_id) {
            Err(()) => skipped_files += 1,
            Ok(rows) => {
                for row in rows {
                    emit(row)?;
                }
            }
        }
    }

    Ok(json!({
        "available": root.exists(),
        "periodBasis": "native_events",
        "skippedFiles": skipped_files,
    }))
}

struct DsSlot {
    row: Map<String, Value>,
    time: Option<f64>,
    step_key: String,
    first_chunk_at: Option<f64>,
    first_text_at: Option<f64>,
}

fn js_array_element(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "null".to_string(),
        Some(value) => js_json_stringify(value),
    }
}

fn ds_step_key(turn: Option<&Value>, step: Option<&Value>) -> String {
    format!("[{},{}]", js_array_element(turn), js_array_element(step))
}

fn js_math_max(first: f64, second: f64) -> f64 {
    if first.is_nan() || second.is_nan() {
        f64::NAN
    } else if second > first {
        second
    } else {
        first
    }
}

fn is_china_holiday(date: &str) -> bool {
    if !date.starts_with("2026-") {
        return false;
    }
    let Some(mmdd) = date.get(5..10) else {
        return false;
    };
    const RANGES: [(&str, &str); 7] = [
        ("01-01", "01-03"),
        ("02-15", "02-23"),
        ("04-04", "04-06"),
        ("05-01", "05-05"),
        ("06-19", "06-21"),
        ("09-25", "09-27"),
        ("10-01", "10-07"),
    ];
    RANGES
        .iter()
        .any(|(from, to)| mmdd >= *from && mmdd <= *to)
}

fn ecnu_peak(time_ms: f64) -> bool {
    let local_ms = (time_ms + 8.0 * 3_600_000.0) as i64;
    let (_, _, _, hour, _, _, weekday) = utc_parts(local_ms);
    if weekday == 0 || weekday == 6 || hour < 8 {
        return false;
    }
    let date = iso_date(local_ms);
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

fn ecnu_quote(
    model: &str,
    partial_usage: bool,
    time: Option<f64>,
    input: f64,
    cache_read: f64,
    cache_write: f64,
    output: f64,
) -> Option<Value> {
    if partial_usage {
        return None;
    }
    let time = time.filter(|value| value.is_finite())?;
    let model_key = model
        .split("::")
        .last()
        .unwrap_or("")
        .split('/')
        .last()
        .unwrap_or("")
        .to_lowercase();
    let (miss_rate, hit_rate, output_rate) = match model_key.as_str() {
        "ecnu-max" => (300.0, 30.0, 1200.0),
        "ecnu-plus" => (80.0, 8.0, 320.0),
        _ => return None,
    };
    let input = if input > 0.0 { input } else { 0.0 };
    let cached = (if cache_read > 0.0 { cache_read } else { 0.0 })
        + (if cache_write > 0.0 { cache_write } else { 0.0 });
    let output = if output > 0.0 { output } else { 0.0 };
    let total = if cached > input { input + cached } else { input };
    let hit_tokens = total.min(cached);
    let peak = ecnu_peak(time);
    let credits = ((total - hit_tokens) * miss_rate
        + hit_tokens * hit_rate
        + output * output_rate)
        / 1e6
        * if peak { 2.0 } else { 1.0 };
    Some(json!({
        "credits": json_num(credits),
        "window": if peak { "peak" } else { "off_peak" },
        "basis": "official_reference",
        "date": PRICE_DATE,
        "priceModel": model_key,
        "currency": "credits",
        "source": ECNU_PRICE_SOURCE,
    }))
}

fn strip_deepseek_date_suffix(model: &str) -> String {
    if let Some((head, tail)) = model.rsplit_once('-') {
        if (4..=8).contains(&tail.len()) && tail.bytes().all(|byte| byte.is_ascii_digit()) {
            return head.to_string();
        }
    }
    model.to_string()
}

fn deepseek_reference(
    model: &str,
    partial_usage: bool,
    time: Option<f64>,
    input: f64,
    cache_read: f64,
    output: f64,
) -> Option<Value> {
    if partial_usage {
        return None;
    }
    let time = time.filter(|value| value.is_finite())?;
    let raw_key = model
        .split("::")
        .last()
        .unwrap_or("")
        .split('/')
        .last()
        .unwrap_or("")
        .to_lowercase();
    let key = strip_deepseek_date_suffix(&raw_key);
    let flash = matches!(
        key.as_str(),
        "deepseek-flash"
            | "deepseek-v4.1-flash"
            | "deepseek-v4-flash"
            | "deepseek-v4-flash-vision-exp"
            | "ecnu-max"
    );
    let pro = key == "deepseek-v4-pro";
    if !flash && !pro {
        return None;
    }
    let local_ms = (time + 8.0 * 3_600_000.0) as i64;
    let china_date = iso_date(local_ms);
    if !china_date.starts_with("2026-") {
        return None;
    }
    let (_, _, _, utc_hour, utc_minute, _, weekday) = utc_parts(time as i64);
    let hour = utc_hour as f64 + utc_minute as f64 / 60.0;
    let holiday = is_china_holiday(&china_date);
    let peak = !holiday
        && (1..=5).contains(&weekday)
        && ((1.0..4.0).contains(&hour) || (6.0..10.0).contains(&hour));
    let (input_rate, cached_rate, output_rate) = if flash {
        (0.3, 0.006, 1.2)
    } else {
        (1.32, 0.044, 3.96)
    };
    let multiplier = if peak { 1.0 } else { 0.5 };
    let input = if input > 0.0 { input } else { 0.0 };
    let cache_read = if cache_read > 0.0 { cache_read } else { 0.0 };
    let miss = if cache_read > input {
        input
    } else {
        input - cache_read
    };
    let usd = (miss * input_rate + cache_read * cached_rate + output * output_rate)
        * multiplier
        / 1e6;
    Some(json!({
        "usd": json_num(usd),
        "window": if peak { "peak" } else { "off_peak" },
        "basis": "official_reference",
        "date": PRICE_DATE,
        "currency": "USD",
        "source": DEEPSEEK_PRICE_SOURCE,
    }))
}

fn deepseek_meter_rows(
    header: Option<DsHeader>,
    events: Vec<DsEvent>,
    session_id: &str,
) -> Result<Vec<Value>, ()> {
    let Some(header) = header else {
        return Err(());
    };
    let is_session = matches!(
        header.kind.as_ref(),
        Some(Value::String(kind)) if kind == "session"
    );
    let is_version_four = header.version.as_ref().and_then(Value::as_f64) == Some(4.0);
    if !is_session || !is_version_four {
        return Err(());
    }
    let seeded = js_truthy(header.is_seeded.as_ref());
    let mut inherited = -1.0f64;
    if seeded {
        for event in &events {
            if event.kind.as_deref() != Some("session/end-seed") {
                continue;
            }
            if let Some(DsData::EndSeed {
                inherited: Some(value),
            }) = &event.data
            {
                if matches!(value, Value::Bool(true)) {
                    let seq_number = js_number_coerce(event.seq.as_ref());
                    inherited = js_math_max(inherited, seq_number);
                }
            }
        }
        if inherited < 0.0 {
            return Err(());
        }
    }

    let mut slots: Vec<DsSlot> = Vec::new();
    let mut slot_index: HashMap<String, usize> = HashMap::new();
    let mut attempts: HashMap<String, i64> = HashMap::new();
    let mut step_starts: HashMap<String, f64> = HashMap::new();
    let mut step_ends: HashMap<String, f64> = HashMap::new();
    let mut at: Option<f64> = js_time(header.created_at.as_ref());
    let mut model = String::new();
    let mut provider = String::new();
    let mut effort = String::new();

    for event in events {
        let Some(kind) = event.kind.as_deref() else {
            continue;
        };
        let Some(data) = event.data.as_ref() else {
            continue;
        };
        if let Some(seq) = finite_number(event.seq.as_ref()) {
            if seq <= inherited {
                continue;
            }
        }
        if let Some(time) = js_time(event.time.as_ref()) {
            at = Some(time);
        }
        match data {
            DsData::Context {
                model: context_model,
                provider: context_provider,
            } => {
                model = text_of(context_model.as_ref());
                provider = text_of(context_provider.as_ref());
                continue;
            }
            DsData::HeaderConfig {
                model: config_model,
                provider: config_provider,
                reasoning_effort,
            } => {
                let next_model = text_of(config_model.as_ref());
                if !next_model.is_empty() {
                    model = next_model;
                }
                let next_provider = text_of(config_provider.as_ref());
                if !next_provider.is_empty() {
                    provider = next_provider;
                }
                let next_effort = text_of(reasoning_effort.as_ref());
                if !next_effort.is_empty() {
                    effort = next_effort;
                }
                continue;
            }
            _ => {}
        }
        match kind {
            "step/start" => {
                if let DsData::Default { turn, step } = data {
                    let key = ds_step_key(turn.as_ref(), step.as_ref());
                    if let Some(time) = js_time(event.time.as_ref()) {
                        step_starts.insert(key, time);
                    }
                }
                continue;
            }
            "step/end" => {
                if let DsData::Default { turn, step } = data {
                    let key = ds_step_key(turn.as_ref(), step.as_ref());
                    if let Some(time) = js_time(event.time.as_ref()) {
                        step_ends.insert(key, time);
                    }
                }
                continue;
            }
            "llm/retry-started" => {
                if let DsData::Default { turn, step } = data {
                    let key = ds_step_key(turn.as_ref(), step.as_ref());
                    *attempts.entry(key).or_insert(0) += 1;
                }
                continue;
            }
            "assistant/message" | "assistant/attempt" => {}
            _ => continue,
        }
        let DsData::Assistant {
            turn,
            step,
            source,
            usage,
            timing,
        } = data
        else {
            continue;
        };
        let step_key = ds_step_key(turn.as_ref(), step.as_ref());
        let api = match source {
            Some(source) => {
                model = text_of(source.model.as_ref());
                provider = text_of(source.provider.as_ref());
                Some(source.api.as_str())
            }
            None => None,
        };
        let Some(usage) = usage.as_ref() else {
            continue;
        };
        let Some(input_tokens) = valid_count(usage.input_tokens.as_ref()) else {
            continue;
        };
        let Some(output_tokens) = valid_count(usage.output_tokens.as_ref()) else {
            continue;
        };
        let (Some(turn_i), Some(step_i)) =
            (safe_integer(turn.as_ref()), safe_integer(step.as_ref()))
        else {
            continue;
        };
        let cache_read = count(usage.cache_read_tokens.as_ref());
        let cache_write = count(usage.cache_write_tokens.as_ref());
        let known = input_tokens + cache_read + cache_write;
        let exact = valid_count(usage.total_tokens.as_ref())
            .map(|total_tokens| total_tokens - output_tokens);
        if let Some(exact_value) = exact {
            if exact_value < known {
                continue;
            }
        }
        let partial_usage = exact.is_some_and(|value| value != known);
        let row_input = exact.unwrap_or(known);
        let attempts_count = attempts.get(&step_key).copied().unwrap_or(0);
        let usage_id = js_array_id(&[
            js_quote("deepseek"),
            js_quote(session_id),
            turn_i.to_string(),
            step_i.to_string(),
            attempts_count.to_string(),
        ]);
        let model_display = if model.is_empty() {
            UNKNOWN_MODEL.to_string()
        } else {
            model.clone()
        };
        let provider_display = if provider.is_empty() {
            UNKNOWN_PROVIDER.to_string()
        } else {
            provider.clone()
        };
        let mut row = Map::new();
        row.insert("usageId".into(), Value::String(usage_id.clone()));
        row.insert("sessionId".into(), Value::String(session_id.to_string()));
        row.insert("time".into(), at.map(json_num).unwrap_or(Value::Null));
        row.insert("model".into(), Value::String(model_display.clone()));
        row.insert(
            "provider".into(),
            Value::String(provider_display.clone()),
        );
        if let Some(api) = api {
            if !api.is_empty() {
                row.insert("api".into(), Value::String(api.to_string()));
            }
        }
        if !effort.is_empty() {
            row.insert("effort".into(), Value::String(effort.clone()));
        }
        row.insert("billingMode".into(), Value::String("api".to_string()));
        row.insert("input".into(), json_int(row_input));
        row.insert("cacheRead".into(), json_int(cache_read));
        row.insert("cacheWrite".into(), json_int(cache_write));
        row.insert("output".into(), json_int(output_tokens));
        row.insert(
            "reasoning".into(),
            json_int(count(usage.reasoning_tokens.as_ref())),
        );
        row.insert("requests".into(), json_int(1));
        row.insert("turns".into(), json_int(0));
        row.insert("partialUsage".into(), Value::Bool(partial_usage));

        let cost = ecnu_quote(
            &model_display,
            partial_usage,
            at,
            row_input as f64,
            cache_read as f64,
            cache_write as f64,
            output_tokens as f64,
        )
        .or_else(|| {
            if provider == "deepseek-official"
                || model_display.to_ascii_lowercase().contains("deepseek")
            {
                deepseek_reference(
                    &model_display,
                    partial_usage,
                    at,
                    row_input as f64,
                    cache_read as f64,
                    output_tokens as f64,
                )
            } else {
                None
            }
        })
        .unwrap_or_else(|| json!({"usd": null, "basis": "unknown"}));
        row.insert("cost".into(), cost);

        let slot = DsSlot {
            row,
            time: at,
            step_key,
            first_chunk_at: timing.first_chunk,
            first_text_at: timing.first_text,
        };
        match slot_index.get(&usage_id) {
            Some(&index) => slots[index] = slot,
            None => {
                slot_index.insert(usage_id, slots.len());
                slots.push(slot);
            }
        }
    }

    let mut rows = Vec::new();
    for slot in slots {
        if slot.time.is_none() {
            continue;
        }
        let started = step_starts.get(&slot.step_key).copied();
        let ended = step_ends.get(&slot.step_key).copied();
        let duration = match (started, ended) {
            (Some(start), Some(end)) if end >= start => Some(end - start),
            _ => None,
        };
        let offset = |value: Option<f64>| -> Option<f64> {
            match (duration, started, ended, value) {
                (Some(_), Some(start), Some(end), Some(value))
                    if value >= start && value <= end =>
                {
                    Some(value - start)
                }
                _ => None,
            }
        };
        let first_output_ms = offset(slot.first_chunk_at);
        let first_text_ms = offset(slot.first_text_at);
        let mut row = slot.row;
        if let Some(duration) = duration {
            row.insert("durationMs".into(), json_num(duration));
            row.insert(
                "timingBasis".into(),
                Value::String("native-recorded".to_string()),
            );
        }
        if let Some(value) = first_output_ms {
            row.insert("firstOutputMs".into(), json_num(value));
        }
        if let Some(value) = first_text_ms {
            row.insert("firstTextMs".into(), json_num(value));
        }
        rows.push(Value::Object(row));
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::SystemTime;

    static TEMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let count = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "cmc-external-usage-{tag}-{}-{count}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            TempDir { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn write_file(path: &Path, content: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, content).expect("write fixture");
    }

    fn set_mtime(path: &Path, unix_secs: u64) {
        let file = File::options()
            .write(true)
            .open(path)
            .expect("open fixture");
        file.set_modified(UNIX_EPOCH + Duration::from_secs(unix_secs))
            .expect("set mtime");
    }

    fn ms(iso: &str) -> f64 {
        parse_iso_ms(iso).expect("valid iso time") as f64
    }

    fn path_text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn assert_close(actual: &Value, expected: f64) {
        let actual = actual.as_f64().unwrap_or_else(|| panic!("not a number: {actual}"));
        assert!(
            (actual - expected).abs() <= 1e-12 * expected.abs().max(1.0),
            "expected {expected}, got {actual}"
        );
    }

    fn row_by_id<'a>(rows: &'a [Value], id: &str) -> &'a Value {
        rows.iter()
            .find(|row| row.get("usageId").and_then(Value::as_str) == Some(id))
            .unwrap_or_else(|| panic!("missing row {id}: {rows:?}"))
    }

    #[test]
    fn rejects_invalid_input() {
        assert!(run(&json!({"source": "unknown", "root": "x"})).is_err());
        assert!(run(&json!({"source": "pi"})).is_err());
        assert!(run(&json!({"source": "pi", "root": ""})).is_err());
        assert!(run(&json!({"source": "pi", "root": "x", "sinceMs": "soon"})).is_err());
        assert!(run(&json!({"source": "hermes", "home": 1})).is_err());
    }

    #[test]
    fn pi_scans_events_and_filters_files_by_since_ms() {
        let temp = TempDir::new("pi");
        let root = temp.path().join("sessions");
        let active = root.join("project").join("active.jsonl");
        let lines = [
            r#"{"type":"session","id":"sess-1"}"#,
            r#"{"type":"thinking_level_change","thinkingLevel":"medium"}"#,
            r#"{"type":"model_change","modelId":"m1","provider":"p1"}"#,
            r#"{"type":"message","id":"e1","timestamp":"2026-12-01T02:00:00Z","message":{"role":"assistant","model":"gpt-x","provider":"prov","api":"openai-completions","thinkingLevel":"high","usage":{"input":100,"cacheRead":20,"cacheWrite":5,"output":30,"reasoning":7,"cost":{"total":0.012}},"durationMs":1500,"firstTextMs":200,"firstOutputMs":100}}"#,
            r#"{this is not json"#,
            r#"{"type":"compaction","id":"e2","timestamp":"2026-12-01T03:00:00Z","usage":{"input":10,"output":5}}"#,
            r#"{"type":"branch_summary","id":"e3","timestamp":"2026-12-01T04:00:00Z","model":"override-model","usage":{"input":1,"output":2}}"#,
        ];
        write_file(&active, (lines.join("\n") + "\n").as_bytes());
        let old = root.join("old.jsonl");
        write_file(
            &old,
            br#"{"type":"usage","id":"old","timestamp":"2025-01-01T00:00:00Z","model":"m","provider":"p","usage":{"input":1,"output":1}}"#,
        );
        set_mtime(&old, 1_735_689_600); // 2025-01-01T00:00:00Z

        let result = run(&json!({
            "source": "pi",
            "root": path_text(&root),
            "sinceMs": ms("2026-06-01T00:00:00Z"),
        }))
        .expect("pi run");
        let rows = result["rows"].as_array().expect("rows array");
        assert_eq!(rows.len(), 3, "old file excluded, three active rows: {rows:?}");
        assert_eq!(
            result["coverage"],
            json!({"available": true, "periodBasis": "native_events", "skippedFiles": 0})
        );
        assert_eq!(
            rows[0],
            json!({
                "usageId": "[\"pi\",\"sess-1\",\"e1\"]",
                "sessionId": "sess-1",
                "time": json_num(ms("2026-12-01T02:00:00Z")),
                "model": "gpt-x",
                "provider": "prov",
                "input": 125,
                "cacheRead": 20,
                "cacheWrite": 5,
                "output": 30,
                "reasoning": 7,
                "requests": 1,
                "turns": 0,
                "api": "openai-completions",
                "effort": "high",
                "firstTextMs": 200,
                "firstOutputMs": 100,
                "durationMs": 1500,
                "timingBasis": "native-recorded",
                "cost": {"basis": "native_estimate", "usd": 0.012},
            })
        );
        assert_eq!(
            rows[1],
            json!({
                "usageId": "[\"pi\",\"sess-1\",\"e2\"]",
                "sessionId": "sess-1",
                "time": json_num(ms("2026-12-01T03:00:00Z")),
                "model": "gpt-x",
                "provider": "prov",
                "input": 10,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 5,
                "reasoning": 0,
                "requests": 1,
                "turns": 0,
                "api": "openai-completions",
                "effort": "medium",
                "purpose": "compact",
            })
        );
        assert_eq!(
            rows[2],
            json!({
                "usageId": "[\"pi\",\"sess-1\",\"e3\"]",
                "sessionId": "sess-1",
                "time": json_num(ms("2026-12-01T04:00:00Z")),
                "model": "override-model",
                "provider": "prov",
                "input": 1,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 2,
                "reasoning": 0,
                "requests": 1,
                "turns": 0,
                "api": "openai-completions",
                "effort": "medium",
                "purpose": "branch-summary",
            })
        );

        // A `null` line aborts its file (JS catches the TypeError), keeping rows
        // already emitted and counting the file once.
        let null_file = root.join("null.jsonl");
        write_file(
            &null_file,
            concat!(
                r#"{"type":"usage","id":"n1","timestamp":"2026-12-01T05:00:00Z","model":"m","provider":"p","usage":{"input":1,"output":1}}"#,
                "\n",
                "null\n",
                r#"{"type":"usage","id":"n2","timestamp":"2026-12-01T06:00:00Z","model":"m","provider":"p","usage":{"input":2,"output":2}}"#,
                "\n"
            )
            .as_bytes(),
        );
        let result = run(&json!({"source": "pi", "root": path_text(&root)})).expect("pi run");
        let rows = result["rows"].as_array().expect("rows array");
        assert_eq!(rows.len(), 5, "rows: {rows:?}");
        assert_eq!(result["coverage"]["skippedFiles"], 1);
        let n1 = rows
            .iter()
            .find(|row| {
                row["usageId"]
                    .as_str()
                    .is_some_and(|id| id.ends_with("\"n1\"]"))
            })
            .unwrap_or_else(|| panic!("missing n1 row: {rows:?}"));
        assert_eq!(n1["output"], 1);
        assert!(!rows.iter().any(|row| {
            row["usageId"].as_str().is_some_and(|id| id.contains("\"n2\""))
        }));

        let mut emitted = Vec::new();
        let streamed = stream(&json!({"source": "pi", "root": path_text(&root)}), &mut |row| {
            emitted.push(row);
            Ok(())
        })
        .expect("pi stream");
        assert_eq!(streamed["rows"], json!([]));
        assert_eq!(streamed["coverage"], result["coverage"]);
        assert_eq!(Value::Array(emitted), result["rows"]);
    }

    #[test]
    fn grok_scans_metered_usage_and_activity() {
        let temp = TempDir::new("grok");
        let root = temp.path().join("sessions");
        write_file(
            &root.join("a").join("usage.json"),
            br#"{
                "sessionId": "s1",
                "updatedAt": "2026-12-01T02:00:00Z",
                "turns": [
                    {
                        "endedAt": "2026-12-01T01:00:00Z",
                        "primaryModelId": "grok-4.7",
                        "modelUsage": {
                            "grok-4.7": {"inputTokens": 100, "outputTokens": 20, "cachedReadTokens": 10, "cacheCreationTokens": 5, "reasoningTokens": 3, "modelCalls": 2},
                            "grok-4.6": {"inputTokens": 50, "outputTokens": 10}
                        }
                    },
                    {
                        "endedAt": "2026-12-01T01:30:00Z",
                        "primaryModelId": "grok-4.7",
                        "inputTokens": 7,
                        "outputTokens": 8,
                        "cachedReadTokens": 1,
                        "cacheCreationTokens": 0,
                        "reasoningTokens": 0,
                        "modelCalls": 1
                    }
                ]
            }"#,
        );
        write_file(
            &root.join("a").join("events.jsonl"),
            concat!(
                r#"{"type":"turn_started","ts":"2026-12-01T02:00:00Z","session_id":"s1","model_id":"metered-should-not-leak"}"#,
                "\nnot json\nnull\n",
                r#"{"type":"turn_started","ts":"2026-12-01T03:00:00Z","session_id":"s2","model_id":"grok-x"}"#,
                "\n",
                r#"{"type":"turn_started","ts":"2026-12-01T04:00:00Z","session_id":"s3"}"#,
                "\n"
            )
            .as_bytes(),
        );
        write_file(&root.join("b").join("usage.json"), b"{broken");
        write_file(
            &root.join("b").join("events.jsonl"),
            concat!(
                "not json\nnull\n",
                r#"{"type":"turn_started","ts":"2026-12-01T05:00:00Z"}"#,
                "\n"
            )
            .as_bytes(),
        );

        let result = run(&json!({"source": "grok", "root": path_text(&root)})).expect("grok run");
        let rows = result["rows"].as_array().expect("rows array");
        assert_eq!(rows.len(), 6, "rows: {rows:?}");
        assert_eq!(
            result["coverage"],
            json!({"available": true, "meteredSessions": 1, "activityOnlySessions": 3})
        );
        let t1 = json_num(ms("2026-12-01T01:00:00Z"));
        let primary = rows
            .iter()
            .find(|row| row["model"] == "grok-4.7" && row["time"] == t1)
            .unwrap_or_else(|| panic!("missing primary usage row: {rows:?}"));
        assert_eq!(
            primary,
            &json!({
                "time": json_num(ms("2026-12-01T01:00:00Z")),
                "model": "grok-4.7",
                "sessionId": "s1",
                "input": 100,
                "output": 20,
                "cacheRead": 10,
                "cacheWrite": 5,
                "reasoning": 3,
                "requests": 2,
                "turns": 1,
            })
        );
        let secondary = rows
            .iter()
            .find(|row| row["model"] == "grok-4.6" && row["time"] == t1)
            .unwrap_or_else(|| panic!("missing secondary usage row: {rows:?}"));
        assert_eq!(
            secondary,
            &json!({
                "time": json_num(ms("2026-12-01T01:00:00Z")),
                "model": "grok-4.6",
                "sessionId": "s1",
                "input": 50,
                "output": 10,
                "cacheRead": 0,
                "cacheWrite": 0,
                "reasoning": 0,
                "requests": 0,
                "turns": 0,
            })
        );
        let fallback = rows
            .iter()
            .find(|row| row["time"] == json_num(ms("2026-12-01T01:30:00Z")))
            .unwrap_or_else(|| panic!("missing fallback usage row: {rows:?}"));
        assert_eq!(
            fallback,
            &json!({
                "time": json_num(ms("2026-12-01T01:30:00Z")),
                "model": "grok-4.7",
                "sessionId": "s1",
                "input": 7,
                "output": 8,
                "cacheRead": 1,
                "cacheWrite": 0,
                "reasoning": 0,
                "requests": 1,
                "turns": 1,
            })
        );
        assert_eq!(
            rows[3],
            json!({
                "time": json_num(ms("2026-12-01T03:00:00Z")),
                "model": "grok-x",
                "sessionId": "s2",
                "turns": 1,
            })
        );
        assert_eq!(
            rows[4],
            json!({
                "time": json_num(ms("2026-12-01T04:00:00Z")),
                "model": "grok-x",
                "sessionId": "s3",
                "turns": 1,
            })
        );
        assert_eq!(
            rows[5],
            json!({
                "time": json_num(ms("2026-12-01T05:00:00Z")),
                "model": "未知模型",
                "sessionId": "b",
                "turns": 1,
            })
        );

        let filtered = run(&json!({
            "source": "grok",
            "root": path_text(&root),
            "sinceMs": ms("2026-12-01T02:30:00Z"),
        }))
        .expect("grok since run");
        let filtered_rows = filtered["rows"].as_array().expect("rows array");
        assert_eq!(filtered_rows.len(), 3, "rows: {filtered_rows:?}");
        assert!(filtered_rows.iter().all(|row| row["time"].as_f64().unwrap() >= ms("2026-12-01T02:30:00Z")));
        assert_eq!(
            filtered["coverage"],
            json!({"available": true, "meteredSessions": 1, "activityOnlySessions": 3})
        );

        // Files older than sinceMs are not parsed at all.
        let old_root = temp.path().join("old-sessions");
        write_file(
            &old_root.join("old").join("usage.json"),
            br#"{"sessionId":"s-old","updatedAt":"2025-01-01T00:00:00Z","turns":[{"primaryModelId":"m","inputTokens":1,"modelCalls":1}]}"#,
        );
        write_file(
            &old_root.join("old").join("events.jsonl"),
            br#"{"type":"turn_started","ts":"2025-01-01T00:00:00Z","session_id":"s-old"}"#,
        );
        set_mtime(&old_root.join("old").join("usage.json"), 1_735_689_600);
        set_mtime(&old_root.join("old").join("events.jsonl"), 1_735_689_600);
        let skipped = run(&json!({
            "source": "grok",
            "root": path_text(&old_root),
            "sinceMs": ms("2026-06-01T00:00:00Z"),
        }))
        .expect("grok old run");
        assert_eq!(skipped["rows"], json!([]));
        assert_eq!(
            skipped["coverage"],
            json!({"available": true, "meteredSessions": 0, "activityOnlySessions": 0})
        );
    }

    #[test]
    fn hermes_reads_sqlite_usage() {
        let temp = TempDir::new("hermes");
        let home = temp.path().join("hermes");
        fs::create_dir_all(&home).expect("create home");
        let db_path = home.join("state.db");
        {
            let db = Connection::open(&db_path).expect("open fixture db");
            db.execute_batch(
                "CREATE TABLE session_model_usage (
                    session_id TEXT, first_seen TEXT, last_seen TEXT, model TEXT,
                    billing_provider TEXT, billing_base_url TEXT, billing_mode TEXT,
                    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
                    cache_write_tokens INTEGER, reasoning_tokens INTEGER, api_call_count INTEGER,
                    estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, cost_source TEXT
                );
                CREATE TABLE sessions (
                    id TEXT, started_at TEXT, last_activity_at TEXT, ended_at TEXT,
                    model TEXT, billing_provider TEXT, billing_mode TEXT,
                    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
                    cache_write_tokens INTEGER, reasoning_tokens INTEGER, api_call_count INTEGER,
                    estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, cost_source TEXT
                );",
            )
            .expect("create tables");
            let usage_insert = "INSERT INTO session_model_usage (
                session_id, first_seen, last_seen, model, billing_provider, billing_base_url,
                billing_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, api_call_count, estimated_cost_usd, actual_cost_usd,
                cost_status, cost_source
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)";
            db.execute(
                usage_insert,
                params![
                    "sess-1",
                    "2026-12-01T01:00:00Z",
                    "2026-12-01T02:00:00Z",
                    "ecnu-max",
                    "ecnu",
                    "https://API.ECNU.edu.cn:443/v1//",
                    "api",
                    1000_i64,
                    200_i64,
                    100_i64,
                    50_i64,
                    30_i64,
                    3_i64,
                    1.5_f64,
                    2.5_f64,
                    "actual",
                    "provider-receipt"
                ],
            )
            .expect("insert usage 1");
            db.execute(
                usage_insert,
                params![
                    "sess-2",
                    "2026-12-01T03:00:00Z",
                    "2026-12-01T03:00:00Z",
                    Option::<&str>::None,
                    "ecnu",
                    Option::<&str>::None,
                    "subscription_included",
                    0_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    Option::<f64>::None,
                    Option::<f64>::None,
                    "included",
                    Option::<&str>::None
                ],
            )
            .expect("insert usage 2");
            db.execute(
                usage_insert,
                params![
                    "sess-3",
                    "2026-12-01T04:00:00Z",
                    "2026-12-01T04:00:00Z",
                    "deepseek-v4-pro",
                    "deepseek-official",
                    "https://api.deepseek.com/v1/chat",
                    "api",
                    500_i64,
                    100_i64,
                    0_i64,
                    0_i64,
                    10_i64,
                    1_i64,
                    0.75_f64,
                    Option::<f64>::None,
                    "estimated",
                    "native"
                ],
            )
            .expect("insert usage 3");
            let session_insert = "INSERT INTO sessions (
                id, started_at, last_activity_at, ended_at, model, billing_provider,
                billing_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, api_call_count, estimated_cost_usd, actual_cost_usd,
                cost_status, cost_source
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)";
            db.execute(
                session_insert,
                params![
                    "legacy-1",
                    "2026-12-01T05:00:00Z",
                    "2026-12-01T06:00:00Z",
                    Option::<&str>::None,
                    "glm-5.3",
                    "provider",
                    "api",
                    10_i64,
                    5_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    1_i64,
                    Option::<f64>::None,
                    Option::<f64>::None,
                    "estimated",
                    "native"
                ],
            )
            .expect("insert session 1");
            db.execute(
                session_insert,
                params![
                    "sess-1",
                    "2026-12-03T00:00:00Z",
                    "2026-12-03T00:00:00Z",
                    "2026-12-03T00:00:00Z",
                    "should-not-appear",
                    "provider",
                    "api",
                    99_i64,
                    99_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    1_i64,
                    Option::<f64>::None,
                    Option::<f64>::None,
                    "unknown",
                    Option::<&str>::None
                ],
            )
            .expect("insert attributed session");
            db.execute(
                session_insert,
                params![
                    "legacy-2",
                    "2026-12-02T01:00:00Z",
                    "2026-12-02T02:00:00Z",
                    "2026-12-02T03:00:00Z",
                    "some-model",
                    "provider",
                    "subscription_included",
                    1_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    0_i64,
                    Option::<f64>::None,
                    Option::<f64>::None,
                    "included",
                    Option::<&str>::None
                ],
            )
            .expect("insert session 2");
        }

        let file_string = path_text(&db_path);
        let usage_id = |session: &str, native_json: &str, first_ms: f64| -> String {
            format!(
                "[\"hermes\",{},{},{},{}]",
                js_quote(&file_string),
                js_quote(session),
                native_json,
                first_ms as i64
            )
        };

        let result = run(&json!({"source": "hermes", "home": path_text(&home)})).expect("hermes run");
        let rows = result["rows"].as_array().expect("rows array");
        assert_eq!(rows.len(), 4, "rows: {rows:?}");
        assert_eq!(
            result["coverage"],
            json!({"available": true, "periodBasis": "session_last_seen", "activityOnlySessions": 1})
        );

        let first = row_by_id(rows, &usage_id("sess-1", "1", ms("2026-12-01T01:00:00Z")));
        assert_eq!(
            first,
            &json!({
                "usageId": usage_id("sess-1", "1", ms("2026-12-01T01:00:00Z")),
                "time": json_num(ms("2026-12-01T02:00:00Z")),
                "firstTime": json_num(ms("2026-12-01T01:00:00Z")),
                "model": "ecnu-max",
                "provider": "ecnu",
                "billingMode": "api",
                "sessionId": "sess-1",
                "input": 1150,
                "cacheRead": 100,
                "cacheWrite": 50,
                "output": 200,
                "reasoning": 30,
                "requests": 3,
                "turns": 0,
                "cost": {"basis": "provider_reported", "usd": 2.5},
                "costSource": "provider-receipt",
                "endpoint": "https://api.ecnu.edu.cn/v1",
            })
        );

        let estimated = row_by_id(rows, &usage_id("sess-3", "3", ms("2026-12-01T04:00:00Z")));
        assert_eq!(
            estimated,
            &json!({
                "usageId": usage_id("sess-3", "3", ms("2026-12-01T04:00:00Z")),
                "time": json_num(ms("2026-12-01T04:00:00Z")),
                "firstTime": json_num(ms("2026-12-01T04:00:00Z")),
                "model": "deepseek-v4-pro",
                "provider": "deepseek-official",
                "billingMode": "api",
                "sessionId": "sess-3",
                "input": 500,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 100,
                "reasoning": 10,
                "requests": 1,
                "turns": 0,
                "cost": {"basis": "native_estimate", "usd": 0.75},
                "costSource": "native",
                "endpoint": "https://api.deepseek.com/v1/chat",
            })
        );

        let legacy = row_by_id(rows, &usage_id("legacy-1", "\"legacy\"", ms("2026-12-01T05:00:00Z")));
        assert_eq!(
            legacy,
            &json!({
                "usageId": usage_id("legacy-1", "\"legacy\"", ms("2026-12-01T05:00:00Z")),
                "time": json_num(ms("2026-12-01T06:00:00Z")),
                "firstTime": json_num(ms("2026-12-01T05:00:00Z")),
                "model": "glm-5.3",
                "provider": "provider",
                "billingMode": "api",
                "sessionId": "legacy-1",
                "input": 10,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 5,
                "reasoning": 0,
                "requests": 1,
                "turns": 0,
                "cost": {"basis": "unknown", "usd": null},
                "costSource": "native",
                "endpoint": "",
            })
        );
        let legacy2 = row_by_id(rows, &usage_id("legacy-2", "\"legacy\"", ms("2026-12-02T01:00:00Z")));
        assert_eq!(
            legacy2,
            &json!({
                "usageId": usage_id("legacy-2", "\"legacy\"", ms("2026-12-02T01:00:00Z")),
                "time": json_num(ms("2026-12-02T03:00:00Z")),
                "firstTime": json_num(ms("2026-12-02T01:00:00Z")),
                "model": "some-model",
                "provider": "provider",
                "billingMode": "subscription_included",
                "sessionId": "legacy-2",
                "input": 1,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 0,
                "reasoning": 0,
                "requests": 0,
                "turns": 0,
                "cost": {"basis": "subscription_included", "usd": null},
                "costSource": "",
                "endpoint": "",
            })
        );

        let filtered = run(&json!({
            "source": "hermes",
            "home": path_text(&home),
            "sinceMs": ms("2026-12-01T03:30:00Z"),
        }))
        .expect("hermes since run");
        let filtered_rows = filtered["rows"].as_array().expect("rows array");
        assert_eq!(filtered_rows.len(), 3, "rows: {filtered_rows:?}");
        assert!(filtered_rows
            .iter()
            .all(|row| row["sessionId"] != "sess-1"));
        assert_eq!(
            filtered["coverage"],
            json!({"available": true, "periodBasis": "session_last_seen", "activityOnlySessions": 1})
        );

        let empty_home = temp.path().join("empty-hermes");
        fs::create_dir_all(&empty_home).expect("create empty home");
        let missing = run(&json!({"source": "hermes", "home": path_text(&empty_home)}))
            .expect("hermes missing db");
        assert_eq!(missing["rows"], json!([]));
        assert_eq!(
            missing["coverage"],
            json!({"available": false, "periodBasis": "session_last_seen"})
        );
    }

    fn zstd_frames(lines: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        for line in lines {
            let bytes = format!("{line}\n");
            let frame = zstd::stream::encode_all(Cursor::new(bytes.as_bytes()), 0)
                .expect("encode zstd frame");
            out.extend_from_slice(&frame);
        }
        out
    }

    #[test]
    fn deepseek_scans_jsonl_and_zstd() {
        let temp = TempDir::new("deepseek");
        let home = temp.path().join("dsh");
        let sessions = home.join("sessions");

        let sess_a = [
            r#"{"type":"session","version":4,"createdAt":"2026-12-01T02:00:00Z"}"#,
            r#"{"type":"request/context","time":"2026-12-01T02:00:00Z","data":{"model":"deepseek-v4.1-flash","provider":"deepseek-official"}}"#,
            r#"{"type":"request/header","time":"2026-12-01T02:00:00Z","data":{"header":{"config":{"model":"deepseek-v4.1-flash","provider":"deepseek-official","reasoningEffort":"high"}}}}"#,
            r#"{"type":"step/start","time":"2026-12-01T02:00:00Z","data":{"turn":1,"step":1}}"#,
            r#"{"type":"llm/retry-started","data":{"turn":1,"step":1}}"#,
            r#"{"type":"assistant/message","time":"2026-12-01T02:00:01Z","data":{"turn":1,"step":1,"message":{"source":{"model":"deepseek-v4.1-flash","provider":"deepseek-official"}},"usage":{"inputTokens":1000,"outputTokens":200,"totalTokens":1300,"cacheReadTokens":100,"cacheWriteTokens":0,"reasoningTokens":50},"stream":[{"type":"chunk","time":"2026-12-01T02:00:00.100Z","chunk":{"type":"usage","usage":{"inputTokens":1}}},{"type":"text-chunks","time":"2026-12-01T02:00:00.200Z"}]}}"#,
            r#"{"type":"step/end","time":"2026-12-01T02:00:01.500Z","data":{"turn":1,"step":1}}"#,
        ];
        write_file(
            &sessions.join("sess-A").join("session.v1.jsonl"),
            (sess_a.join("\n") + "\n").as_bytes(),
        );

        let sess_b = [
            r#"{"type":"session","version":4,"createdAt":"2026-12-01T03:00:00Z"}"#,
            r#"{"type":"request/context","time":"2026-12-01T03:00:00Z","data":{"model":"ecnu-max","provider":"ecnu"}}"#,
            r#"{"type":"step/start","time":"2026-12-01T03:00:00Z","data":{"turn":2,"step":1}}"#,
            r#"{"type":"assistant/attempt","time":"2026-12-01T03:00:00Z","data":{"turn":2,"step":1,"message":{"source":{"model":"ecnu-max","provider":"ecnu","replayState":{"response":{"kind":"deepseek-messages"}}}},"stream":[{"type":"text-chunks","time":"2026-12-01T03:00:00.100Z"},{"type":"chunk","time":"2026-12-01T03:00:00.200Z","chunk":{"type":"usage","usage":{"inputTokens":10,"outputTokens":5}}}]}}"#,
            r#"{"type":"step/end","time":"2026-12-01T03:00:00.500Z","data":{"turn":2,"step":1}}"#,
        ];
        write_file(
            &sessions.join("sess-B").join("session.v1.jsonl.zstd"),
            &zstd_frames(&sess_b),
        );

        let sess_c = [
            r#"{"type":"session","version":4,"createdAt":"2026-12-01T06:00:00Z"}"#,
            r#"{"type":"request/context","time":"2026-12-01T06:00:00Z","data":{"model":"deepseek-v4-pro","provider":"deepseek-official"}}"#,
            r#"{"type":"assistant/message","time":"2026-12-01T06:00:00Z","data":{"turn":1,"step":1,"message":{"source":{"model":"deepseek-v4-pro","provider":"deepseek-official"}},"usage":{"inputTokens":100,"outputTokens":10}}}"#,
            r#"{this is broken"#,
            r#"{"type":"assistant/message","time":"2026-12-01T06:00:05Z","data":{"turn":1,"step":2,"message":{"source":{"model":"deepseek-v4-pro","provider":"deepseek-official"}},"usage":{"inputTokens":999,"outputTokens":999}}}"#,
        ];
        write_file(
            &sessions.join("sess-C").join("session.v1.jsonl"),
            (sess_c.join("\n") + "\n").as_bytes(),
        );

        let sess_d = [
            r#"{"type":"session","version":3,"createdAt":"2026-12-01T06:00:00Z"}"#,
            r#"{"type":"step/start","data":{"turn":1,"step":1}}"#,
        ];
        write_file(
            &sessions.join("sess-D").join("session.v1.jsonl"),
            (sess_d.join("\n") + "\n").as_bytes(),
        );

        let sess_e = [
            r#"{"type":"session","version":4,"createdAt":"2026-12-01T07:00:00Z","isSeeded":true}"#,
            r#"{"type":"session/end-seed","seq":5,"data":{"inherited":true}}"#,
            r#"{"type":"request/context","seq":6,"time":"2026-12-01T07:00:00Z","data":{"model":"ecnu-plus","provider":"ecnu"}}"#,
            r#"{"type":"assistant/message","seq":3,"time":"2026-12-01T07:00:01Z","data":{"turn":0,"step":0,"message":{"source":{"model":"ignored","provider":"ignored"}},"usage":{"inputTokens":999,"outputTokens":999}}}"#,
            r#"{"type":"assistant/message","seq":7,"time":"2026-12-01T07:00:02Z","data":{"turn":0,"step":0,"message":{"source":{"model":"ecnu-plus","provider":"ecnu"}},"usage":{"inputTokens":100,"outputTokens":10}}}"#,
        ];
        write_file(
            &sessions.join("sess-E").join("session.v1.jsonl"),
            (sess_e.join("\n") + "\n").as_bytes(),
        );

        let session_version_line = r#"{"type":"session","version":4,"createdAt":"2026-12-01T08:00:00Z"}"#;
        let file_f_v1 = [
            session_version_line,
            r#"{"type":"request/context","time":"2026-12-01T08:00:00Z","data":{"model":"old-model","provider":"p"}}"#,
            r#"{"type":"assistant/message","time":"2026-12-01T08:00:00Z","data":{"turn":1,"step":1,"message":{"source":{"model":"old-model","provider":"p"}},"usage":{"inputTokens":1,"outputTokens":1}}}"#,
        ];
        let file_f_v2 = [
            session_version_line,
            r#"{"type":"request/context","time":"2026-12-01T08:00:00Z","data":{"model":"new-model","provider":"p"}}"#,
            r#"{"type":"assistant/message","time":"2026-12-01T08:00:00Z","data":{"turn":1,"step":1,"message":{"source":{"model":"new-model","provider":"p"}},"usage":{"inputTokens":2,"outputTokens":2}}}"#,
        ];
        write_file(
            &sessions.join("sess-F").join("session.v1.jsonl"),
            (file_f_v1.join("\n") + "\n").as_bytes(),
        );
        write_file(
            &sessions.join("sess-F").join("session.v2.jsonl"),
            (file_f_v2.join("\n") + "\n").as_bytes(),
        );

        let sess_g = [
            r#"{"type":"session","version":4,"createdAt":"2026-12-01T09:00:00Z"}"#,
            r#"{"type":"request/context","time":"2026-12-01T09:00:00Z","data":{"model":"old-session-model","provider":"p"}}"#,
            r#"{"type":"assistant/message","time":"2026-12-01T09:00:00Z","data":{"turn":1,"step":1,"message":{"source":{"model":"old-session-model","provider":"p"}},"usage":{"inputTokens":5,"outputTokens":5}}}"#,
        ];
        let sess_g_path = sessions.join("sess-G").join("session.v1.jsonl");
        write_file(
            &sess_g_path,
            (sess_g.join("\n") + "\n").as_bytes(),
        );
        set_mtime(&sess_g_path, 1_735_689_600);

        let sess_h = [
            r#"{"type":"session","version":4,"createdAt":"2026-12-01T10:00:00Z"}"#,
            r#"{"type":"request/context","time":"2026-12-01T10:00:00Z","data":{"model":"torn-model","provider":"p"}}"#,
            r#"{"type":"assistant/message","time":"2026-12-01T10:00:00Z","data":{"turn":1,"step":1,"message":{"source":{"model":"torn-model","provider":"p"}},"usage":{"inputTokens":5,"outputTokens":5}}}"#,
        ];
        let mut torn_bytes = zstd_frames(&sess_h);
        torn_bytes.extend_from_slice(&[0x28, 0xb5, 0x2f]);
        write_file(
            &sessions.join("sess-H").join("session.v1.jsonl.zstd"),
            &torn_bytes,
        );

        let result = run(&json!({"source": "deepseek", "home": path_text(&home)})).expect("deepseek run");
        let rows = result["rows"].as_array().expect("rows array");
        assert_eq!(rows.len(), 7, "rows: {rows:?}");
        assert_eq!(
            result["coverage"],
            json!({"available": true, "periodBasis": "native_events", "skippedFiles": 3})
        );

        let row_a = &rows[0];
        assert_eq!(row_a["usageId"], "[\"deepseek\",\"sess-A\",1,1,1]");
        assert_eq!(row_a["sessionId"], "sess-A");
        assert_eq!(row_a["time"], json_num(ms("2026-12-01T02:00:01Z")));
        assert_eq!(row_a["model"], "deepseek-v4.1-flash");
        assert_eq!(row_a["provider"], "deepseek-official");
        assert_eq!(row_a["effort"], "high");
        assert_eq!(row_a["billingMode"], "api");
        assert_eq!(row_a["input"], 1100);
        assert_eq!(row_a["cacheRead"], 100);
        assert_eq!(row_a["cacheWrite"], 0);
        assert_eq!(row_a["output"], 200);
        assert_eq!(row_a["reasoning"], 50);
        assert_eq!(row_a["requests"], 1);
        assert_eq!(row_a["turns"], 0);
        assert_eq!(row_a["partialUsage"], false);
        assert!(row_a.get("api").is_none());
        assert_eq!(row_a["cost"]["basis"], "official_reference");
        assert_eq!(row_a["cost"]["window"], "peak");
        assert_eq!(row_a["cost"]["currency"], "USD");
        assert_eq!(row_a["cost"]["date"], PRICE_DATE);
        assert_eq!(row_a["cost"]["source"], DEEPSEEK_PRICE_SOURCE);
        assert_close(&row_a["cost"]["usd"], 0.0005406);
        assert_eq!(row_a["durationMs"], 1500);
        assert_eq!(row_a["timingBasis"], "native-recorded");
        assert_eq!(row_a["firstOutputMs"], 100);
        assert_eq!(row_a["firstTextMs"], 200);

        let row_b = &rows[1];
        assert_eq!(row_b["usageId"], "[\"deepseek\",\"sess-B\",2,1,0]");
        assert_eq!(row_b["sessionId"], "sess-B");
        assert_eq!(row_b["time"], json_num(ms("2026-12-01T03:00:00Z")));
        assert_eq!(row_b["model"], "ecnu-max");
        assert_eq!(row_b["provider"], "ecnu");
        assert_eq!(row_b["api"], "anthropic-messages");
        assert_eq!(row_b["input"], 10);
        assert_eq!(row_b["output"], 5);
        assert_eq!(row_b["partialUsage"], false);
        assert_eq!(row_b["cost"]["basis"], "official_reference");
        assert_eq!(row_b["cost"]["window"], "peak");
        assert_eq!(row_b["cost"]["priceModel"], "ecnu-max");
        assert_eq!(row_b["cost"]["currency"], "credits");
        assert_eq!(row_b["cost"]["source"], ECNU_PRICE_SOURCE);
        assert_eq!(row_b["cost"]["date"], PRICE_DATE);
        assert_close(&row_b["cost"]["credits"], 0.018);
        assert_eq!(row_b["durationMs"], 500);
        assert_eq!(row_b["timingBasis"], "native-recorded");
        assert_eq!(row_b["firstOutputMs"], 100);
        assert_eq!(row_b["firstTextMs"], 100);

        let row_c = &rows[2];
        assert_eq!(row_c["usageId"], "[\"deepseek\",\"sess-C\",1,1,0]");
        assert_eq!(row_c["sessionId"], "sess-C");
        assert_eq!(row_c["model"], "deepseek-v4-pro");
        assert_eq!(row_c["input"], 100);
        assert_eq!(row_c["output"], 10);
        assert_eq!(row_c["cost"]["basis"], "official_reference");
        assert_eq!(row_c["cost"]["window"], "peak");
        assert_eq!(row_c["cost"]["currency"], "USD");
        assert_close(&row_c["cost"]["usd"], 0.0001716);

        let row_e = &rows[3];
        assert_eq!(row_e["usageId"], "[\"deepseek\",\"sess-E\",0,0,0]");
        assert_eq!(row_e["sessionId"], "sess-E");
        assert_eq!(row_e["time"], json_num(ms("2026-12-01T07:00:02Z")));
        assert_eq!(row_e["model"], "ecnu-plus");
        assert_eq!(row_e["provider"], "ecnu");
        assert_eq!(row_e["input"], 100);
        assert_eq!(row_e["output"], 10);
        assert_eq!(row_e["cost"]["priceModel"], "ecnu-plus");
        assert_eq!(row_e["cost"]["window"], "peak");
        assert_eq!(row_e["cost"]["currency"], "credits");
        assert_close(&row_e["cost"]["credits"], 0.0224);
        assert!(row_e.get("durationMs").is_none());

        let row_f = &rows[4];
        assert_eq!(row_f["usageId"], "[\"deepseek\",\"sess-F\",1,1,0]");
        assert_eq!(row_f["sessionId"], "sess-F");
        assert_eq!(row_f["model"], "new-model");
        assert_eq!(row_f["input"], 2);
        assert_eq!(row_f["output"], 2);
        assert_eq!(row_f["cost"], json!({"usd": null, "basis": "unknown"}));

        let row_g = &rows[5];
        assert_eq!(row_g["sessionId"], "sess-G");
        assert_eq!(row_g["model"], "old-session-model");
        assert_eq!(row_g["input"], 5);

        let row_h = &rows[6];
        assert_eq!(row_h["usageId"], "[\"deepseek\",\"sess-H\",1,1,0]");
        assert_eq!(row_h["sessionId"], "sess-H");
        assert_eq!(row_h["time"], json_num(ms("2026-12-01T10:00:00Z")));
        assert_eq!(row_h["model"], "torn-model");
        assert_eq!(row_h["input"], 5);

        let filtered = run(&json!({
            "source": "deepseek",
            "home": path_text(&home),
            "sinceMs": ms("2026-12-02T00:00:00Z"),
        }))
        .expect("deepseek since run");
        let filtered_rows = filtered["rows"].as_array().expect("rows array");
        assert_eq!(filtered_rows.len(), 6, "rows: {filtered_rows:?}");
        assert!(!filtered_rows
            .iter()
            .any(|row| row["sessionId"] == "sess-G"));
        // DeepSeek filters files by mtime only; row windows are applied by callers.
        assert!(filtered_rows
            .iter()
            .any(|row| row["sessionId"] == "sess-A"));
        assert_eq!(
            filtered["coverage"],
            json!({"available": true, "periodBasis": "native_events", "skippedFiles": 3})
        );

        let empty_home = temp.path().join("empty-dsh");
        fs::create_dir_all(&empty_home).expect("create empty home");
        let missing = run(&json!({"source": "deepseek", "home": path_text(&empty_home)}))
            .expect("deepseek missing root");
        assert_eq!(missing["rows"], json!([]));
        assert_eq!(
            missing["coverage"],
            json!({"available": false, "periodBasis": "native_events", "skippedFiles": 0})
        );
    }
}
