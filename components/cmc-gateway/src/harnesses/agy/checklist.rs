//! AGY desktop checklist and JS text helpers.

use serde_json::{Map, Value};

pub(super) fn command_detail(command: &str, cwd: &str) -> String {
    let mut map = Map::new();
    map.insert("command".into(), Value::String(command.to_owned()));
    if !cwd.is_empty() {
        map.insert("cwd".into(), Value::String(cwd.to_owned()));
    }
    serde_json::to_string(&Value::Object(map)).unwrap_or_default()
}

pub(super) fn safe_json_object(raw: &str) -> Option<Value> {
    if raw.is_empty() {
        return None;
    }
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_object)
}

pub(super) fn string_param(params: Option<&Map<String, Value>>, primary: &str, secondary: &str) -> String {
    let Some(map) = params else {
        return String::new();
    };
    match map.get(primary) {
        Some(Value::String(value)) => return value.clone(),
        _ => {}
    }
    match map.get(secondary) {
        Some(Value::String(value)) => value.clone(),
        _ => String::new(),
    }
}

pub(super) fn steps_checklist_from_params(params: Option<&Map<String, Value>>) -> String {
    let Some(Value::Array(steps)) = params.and_then(|map| map.get("steps")) else {
        return String::new();
    };
    steps
        .iter()
        .map(|step| {
            let status = step.get("status").and_then(Value::as_str).unwrap_or("");
            let mark = match status {
                "done" => "✓",
                "in_progress" => "进行中",
                "skipped" => "跳过",
                "failed" => "失败",
                _ => "待开始",
            };
            let title_value = step.get("title");
            let title = if js_truthy(title_value) {
                match title_value {
                    Some(Value::String(value)) => value.clone(),
                    Some(Value::Bool(_)) => "true".to_owned(),
                    Some(Value::Number(value)) => value.to_string(),
                    _ => String::new(),
                }
            } else {
                String::new()
            };
            format!("{mark} {title}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn normalize_checklist_text(markdown: &str) -> String {
    markdown
        .split('\n')
        .map(trim_js)
        .filter(|line| !line.is_empty())
        .map(|line| {
            if let Some(content) = checklist_content(line, &['x', 'X'], 1) {
                return format!("✓ {}", trim_js(content));
            }
            if let Some(content) = checklist_content(line, &['/', '~'], 1) {
                return format!("进行中 {}", trim_js(content));
            }
            if let Some(content) = pending_checklist_content(line) {
                return format!("待开始 {}", trim_js(content));
            }
            line.to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn trim_js(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

pub(super) fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

pub(super) fn bullet_tail(line: &str) -> Option<&str> {
    let mut chars = line.chars();
    let first = chars.next()?;
    if first != '-' && first != '*' {
        return None;
    }
    let rest = &line[first.len_utf8()..];
    Some(rest.trim_start_matches(is_js_space))
}

pub(super) fn checklist_content<'a>(line: &'a str, marks: &[char], _count: usize) -> Option<&'a str> {
    let rest = bullet_tail(line)?;
    let rest = rest.strip_prefix('[')?;
    let mut chars = rest.chars();
    let mark = chars.next()?;
    if !marks.contains(&mark) {
        return None;
    }
    let rest = chars.as_str().strip_prefix(']')?;
    let rest = rest.trim_start_matches(is_js_space);
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

pub(super) fn pending_checklist_content(line: &str) -> Option<&str> {
    let rest = bullet_tail(line)?;
    let rest = rest.strip_prefix('[')?;
    let mut chars = rest.chars();
    let space = chars.next()?;
    if !is_js_space(space) {
        return None;
    }
    let rest = chars.as_str().strip_prefix(']')?;
    let rest = rest.trim_start_matches(is_js_space);
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

pub(super) fn replace_step_count(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut index = 0usize;
    while index < chars.len() {
        if chars[index].is_ascii_digit() {
            let mut digits_end = index;
            while digits_end < chars.len() && chars[digits_end].is_ascii_digit() {
                digits_end += 1;
            }
            let mut after_space = digits_end;
            while after_space < chars.len() && is_js_space(chars[after_space]) {
                after_space += 1;
            }
            if after_space + 4 <= chars.len()
                && chars[after_space..after_space + 4]
                    .iter()
                    .zip("step".chars())
                    .all(|(a, b)| a.eq_ignore_ascii_case(&b))
            {
                let mut end = after_space + 4;
                if end < chars.len() && (chars[end] == 's' || chars[end] == 'S') {
                    end += 1;
                }
                let mut out = String::new();
                out.extend(chars[..index].iter());
                out.extend(chars[index..digits_end].iter());
                out.push_str(" 步");
                out.extend(chars[end..].iter());
                return out;
            }
        }
        index += 1;
    }
    input.to_owned()
}

pub(super) fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value
            .as_f64()
            .map(|number| number != 0.0 && !number.is_nan())
            .unwrap_or(false),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

pub(super) fn js_utf16_prefix(value: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut out = String::new();
    for c in value.chars() {
        let len = c.len_utf16();
        if units + len > max_units {
            break;
        }
        out.push(c);
        units += len;
    }
    out
}

pub(super) fn compact_line_str(value: &str, limit: usize) -> String {
    let first = value
        .split('\n')
        .map(trim_js)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if first.encode_utf16().count() > limit {
        format!("{}…", js_utf16_prefix(first, limit.saturating_sub(1)))
    } else {
        first.to_owned()
    }
}

pub(super) fn compact_line_value(value: Option<&Value>, limit: usize) -> String {
    match value {
        Some(Value::String(text)) => compact_line_str(text, limit),
        _ => String::new(),
    }
}

pub(super) fn pick_nullish<'a>(map: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for key in keys {
        if let Some(value) = map.get(*key) {
            if !value.is_null() {
                return Some(value);
            }
        }
    }
    None
}

pub(super) fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(value)) => value.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            let trimmed = trim_js(text);
            if trimmed.is_empty() {
                return 0.0;
            }
            if trimmed == "Infinity" || trimmed == "+Infinity" {
                return f64::INFINITY;
            }
            if trimmed == "-Infinity" {
                return f64::NEG_INFINITY;
            }
            trimmed.parse::<f64>().unwrap_or(f64::NAN)
        }
        Some(Value::Array(items)) => {
            if items.is_empty() {
                0.0
            } else if items.len() == 1 {
                js_number(Some(&items[0]))
            } else {
                f64::NAN
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

pub(super) fn js_number_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    if value == f64::INFINITY {
        return "Infinity".to_owned();
    }
    if value == f64::NEG_INFINITY {
        return "-Infinity".to_owned();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        return format!("{}", value as i64);
    }
    format!("{value}")
}
