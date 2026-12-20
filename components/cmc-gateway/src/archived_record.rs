use serde_json::{Map, Value};

pub(crate) enum DirectArchivedFailure {
    State,
    Desktop,
    InvalidDate,
    Encode,
}

pub(crate) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_trim_char(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

fn truncate_utf16(text: &str, max: usize) -> String {
    let mut units = 0usize;
    let mut end = 0usize;
    for c in text.chars() {
        let width = c.len_utf16();
        if units + width > max {
            break;
        }
        units += width;
        end += c.len_utf8();
    }
    text[..end].to_owned()
}

fn clean_metadata_text(value: Option<&Value>, max: usize) -> Option<String> {
    let Some(Value::String(text)) = value else {
        return None;
    };
    let stripped: String = text
        .chars()
        .filter(|c| !('\u{0}'..='\u{1f}').contains(c))
        .collect();
    let trimmed = stripped.trim_matches(js_trim_char);
    Some(truncate_utf16(trimmed, max))
}

fn nullish_value<'a>(values: &[Option<&'a Value>]) -> Option<&'a Value> {
    for value in values {
        if let Some(value) = value {
            if !value.is_null() {
                return Some(value);
            }
        }
    }
    None
}

fn value_property<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    match value {
        Some(Value::Object(object)) => object.get(key),
        _ => None,
    }
}

fn subagent_metadata(row: &Value) -> Option<Value> {
    let object = row.as_object()?;
    let mut source = object.get("source").cloned();
    source = match source.take() {
        Some(Value::String(text)) => {
            Some(serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)))
        }
        other => other,
    };
    let agent = match source.as_ref() {
        Some(Value::Object(value)) => nullish_value(&[
            value.get("subagent"),
            value.get("subAgent"),
        ]),
        _ => None,
    };
    let agent_truthy = agent.is_some_and(js_truthy);
    let thread_source_subagent =
        object.get("thread_source").and_then(Value::as_str) == Some("subagent");
    let source_subagent = matches!(source.as_ref(), Some(Value::String(text)) if text == "subagent");
    if !agent_truthy && !thread_source_subagent && !source_subagent {
        return None;
    }
    let spawn = if agent_truthy && agent.is_some_and(Value::is_object) {
        nullish_value(&[
            value_property(agent, "thread_spawn"),
            value_property(agent, "threadSpawn"),
        ])
    } else {
        None
    };
    let parent = clean_metadata_text(
        nullish_value(&[
            value_property(spawn, "parent_thread_id"),
            value_property(spawn, "parentThreadId"),
        ]),
        256,
    );
    let task = clean_metadata_text(
        nullish_value(&[
            object.get("agent_path"),
            object.get("agentPath"),
            value_property(spawn, "agent_path"),
            value_property(spawn, "agentPath"),
        ]),
        128,
    )
    .and_then(|text| {
        text.split('/')
            .filter(|part| !part.is_empty())
            .last()
            .map(str::to_owned)
    });
    let nickname = clean_metadata_text(
        nullish_value(&[
            object.get("agent_nickname"),
            object.get("agentNickname"),
            value_property(spawn, "agent_nickname"),
            value_property(spawn, "agentNickname"),
        ]),
        128,
    );
    let role = clean_metadata_text(
        nullish_value(&[
            object.get("agent_role"),
            object.get("agentRole"),
            value_property(spawn, "agent_role"),
            value_property(spawn, "agentRole"),
        ]),
        64,
    );
    let mut metadata = Map::new();
    if let Some(parent) = parent.filter(|parent| !parent.is_empty()) {
        metadata.insert("parentThreadId".into(), Value::String(parent));
    }
    if let Some(nickname) = nickname {
        metadata.insert("nickname".into(), Value::String(nickname));
    }
    if let Some(role) = role {
        metadata.insert("role".into(), Value::String(role));
    }
    if let Some(task) = task {
        metadata.insert("task".into(), Value::String(task));
    }
    Some(Value::Object(metadata))
}

fn parse_js_radix(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() {
        return f64::NAN;
    }
    let mut total = 0.0f64;
    for c in digits.chars() {
        let Some(digit) = c.to_digit(radix) else {
            return f64::NAN;
        };
        total = total * radix as f64 + digit as f64;
    }
    total
}

fn valid_js_decimal(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
        index += 1;
    }
    let mut digits = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        digits += 1;
        index += 1;
    }
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            digits += 1;
            index += 1;
        }
    }
    if digits == 0 {
        return false;
    }
    if index < bytes.len() && (bytes[index] == b'e' || bytes[index] == b'E') {
        index += 1;
        if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
            index += 1;
        }
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return false;
        }
    }
    index == bytes.len()
}

fn js_string_to_number(text: &str) -> f64 {
    let trimmed = text.trim_matches(js_trim_char);
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    if let Some(digits) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        return parse_js_radix(digits, 16);
    }
    if let Some(digits) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        return parse_js_radix(digits, 2);
    }
    if let Some(digits) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        return parse_js_radix(digits, 8);
    }
    if !valid_js_decimal(trimmed) {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn js_number(value: Option<&Value>) -> f64 {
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
        Some(Value::String(text)) => js_string_to_number(text),
        Some(Value::Array(items)) => match items.len() {
            0 => 0.0,
            1 => match &items[0] {
                Value::Null => 0.0,
                Value::String(text) => js_string_to_number(text),
                Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
                _ => f64::NAN,
            },
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if month <= 2 { year + 1 } else { year },
        month as u32,
        day as u32,
    )
}

fn format_iso_ms(ms: i64) -> String {
    const DAY_MS: i64 = 86_400_000;
    let days = ms.div_euclid(DAY_MS);
    let rem = ms.rem_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1000;
    let millis = rem % 1000;
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{:06}", year)
    };
    format!(
        "{year_text}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    )
}

fn js_date_iso(value: Option<&Value>) -> Option<String> {
    let number = js_number(value);
    let time = if number.is_nan() || number == 0.0 {
        0.0
    } else {
        number
    };
    if !time.is_finite() || time.abs() > 8.64e15 {
        return None;
    }
    Some(format_iso_ms(time.trunc() as i64))
}

pub(crate) fn desktop_archived_record(row: &Value) -> Result<Value, DirectArchivedFailure> {
    let object = row.as_object().ok_or(DirectArchivedFailure::Desktop)?;
    let mut out = Map::new();
    if let Some(id) = object.get("id") {
        out.insert("id".into(), id.clone());
    }
    let title = object
        .get("name")
        .filter(|value| js_truthy(value))
        .or_else(|| object.get("title").filter(|value| js_truthy(value)))
        .cloned()
        .unwrap_or_else(|| Value::String("未命名会话".into()));
    out.insert("title".into(), title);
    if let Some(cwd) = object.get("cwd") {
        out.insert("projectPath".into(), cwd.clone());
    }
    out.insert("status".into(), Value::String("idle".into()));
    if let Some(subagent) = subagent_metadata(row) {
        out.insert("subagent".into(), subagent);
    }
    out.insert(
        "createdAt".into(),
        Value::String(
            js_date_iso(object.get("created_at_ms"))
                .ok_or(DirectArchivedFailure::InvalidDate)?,
        ),
    );
    out.insert(
        "updatedAt".into(),
        Value::String(
            js_date_iso(object.get("updated_at_ms"))
                .ok_or(DirectArchivedFailure::InvalidDate)?,
        ),
    );
    Ok(Value::Object(out))
}

