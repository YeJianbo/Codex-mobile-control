use serde_json::Value;

pub(super) fn js_strict_eq(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => match (left, right) {
            (Value::Null, Value::Null) => true,
            (Value::Bool(left), Value::Bool(right)) => left == right,
            (Value::String(left), Value::String(right)) => left == right,
            (Value::Number(left), Value::Number(right)) => match (left.as_f64(), right.as_f64()) {
                (Some(left), Some(right)) => left == right,
                _ => false,
            },
            _ => false,
        },
        _ => false,
    }
}

pub(super) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value
            .as_f64()
            .is_some_and(|number| number != 0.0 && !number.is_nan()),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(super) fn js_truthy_opt(value: Option<&Value>) -> bool {
    value.is_some_and(js_truthy)
}

pub(super) fn js_number_option(value: Option<&Value>) -> f64 {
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
        Some(Value::String(value)) => js_string_to_number(value),
        Some(Value::Array(values)) => {
            if values.is_empty() {
                0.0
            } else {
                let joined = values
                    .iter()
                    .map(|value| match value {
                        Value::Null => String::new(),
                        _ => js_to_string(value),
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                js_string_to_number(&joined)
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn js_string_to_number(value: &str) -> f64 {
    let trimmed = value.trim_matches(super::super::js_whitespace);
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    let (sign, rest) = if let Some(rest) = trimmed.strip_prefix('+') {
        (1.0, rest)
    } else if let Some(rest) = trimmed.strip_prefix('-') {
        (-1.0, rest)
    } else {
        (1.0, trimmed)
    };
    let lower = rest.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix("0x") {
        if sign != 1.0 || hex.is_empty() {
            return f64::NAN;
        }
        return u128::from_str_radix(hex, 16)
            .map(|value| value as f64)
            .unwrap_or(f64::NAN);
    }
    if let Some(binary) = lower.strip_prefix("0b") {
        if sign != 1.0 || binary.is_empty() {
            return f64::NAN;
        }
        return u128::from_str_radix(binary, 2)
            .map(|value| value as f64)
            .unwrap_or(f64::NAN);
    }
    if let Some(octal) = lower.strip_prefix("0o") {
        if sign != 1.0 || octal.is_empty() {
            return f64::NAN;
        }
        return u128::from_str_radix(octal, 8)
            .map(|value| value as f64)
            .unwrap_or(f64::NAN);
    }
    if lower.contains("inf") || lower.contains("nan") {
        return f64::NAN;
    }
    sign * rest.parse::<f64>().unwrap_or(f64::NAN)
}

pub(super) fn js_number_or_zero(value: Option<&Value>) -> f64 {
    let number = js_number_option(value);
    if number.is_nan() || number == 0.0 {
        0.0
    } else {
        number
    }
}

pub(super) fn js_number_or_zero_truthy(value: Option<&Value>) -> f64 {
    if js_truthy_opt(value) {
        js_number_option(value)
    } else {
        0.0
    }
}

pub(super) fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    let absolute = value.abs();
    if value.fract() == 0.0 && absolute < 1e21 {
        return format!("{value:.0}");
    }
    if absolute >= 1e21 || absolute < 1e-6 {
        let mut text = format!("{value:e}");
        if let Some(position) = text.find('e') {
            let (mantissa, exponent) = text.split_at(position);
            let exponent = &exponent[1..];
            if !exponent.starts_with('-') && !exponent.starts_with('+') {
                text = format!("{mantissa}e+{exponent}");
            }
        }
        return text;
    }
    value.to_string()
}

pub(super) fn js_to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => js_number_to_string(value.as_f64().unwrap_or(f64::NAN)),
        Value::String(value) => value.clone(),
        Value::Array(values) => values
            .iter()
            .map(|value| match value {
                Value::Null => String::new(),
                _ => js_to_string(value),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

pub(super) fn js_template_string(value: Option<&Value>) -> String {
    match value {
        Some(value) => js_to_string(value),
        None => "undefined".to_string(),
    }
}

pub(super) fn js_nullish_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_to_string(value),
    }
}

pub(super) fn js_template_or_zero(value: Option<&Value>) -> String {
    match value {
        Some(value) if js_truthy(value) => js_to_string(value),
        _ => "0".to_string(),
    }
}

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let byte = *byte;
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(super) fn model_key(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if !value.is_object() {
        return None;
    }
    let provider = value.get("providerId")?;
    let model = value.get("modelId")?;
    if !js_truthy(provider) || !js_truthy(model) {
        return None;
    }
    Some(format!(
        "zcode::{}/{}",
        encode_uri_component(&js_to_string(provider)),
        encode_uri_component(&js_to_string(model))
    ))
}

pub(super) fn native_workflow_run_id(session_id: &str) -> Option<String> {
    let rest = session_id.strip_prefix("sess_dwf-")?;
    let run_id = rest.split("-actor_").next().unwrap_or(rest);
    if run_id.starts_with("dwfrun-") {
        Some(run_id.to_string())
    } else {
        None
    }
}

pub(super) fn js_date_iso_number(value: f64) -> Result<String, String> {
    if value.is_nan() || !value.is_finite() || value.abs() > 8.64e15 {
        return Err("Invalid time value".to_string());
    }
    format_iso_ms(value.trunc() as i64)
}

pub(super) fn js_date_iso(value: Option<&Value>) -> Result<String, String> {
    js_date_iso_number(js_number_option(value))
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    (year, month as u32, day as u32)
}

fn format_iso_ms(milliseconds: i64) -> Result<String, String> {
    const DAY_MS: i64 = 86_400_000;
    let days = milliseconds.div_euclid(DAY_MS);
    let remainder = milliseconds.rem_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    let hour = remainder / 3_600_000;
    let minute = (remainder % 3_600_000) / 60_000;
    let second = (remainder % 60_000) / 1000;
    let millis = remainder % 1000;
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    Ok(format!(
        "{year_text}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}
