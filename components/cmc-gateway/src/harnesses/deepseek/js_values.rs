//! JavaScript value coercion helpers for DeepSeek native rows.

use serde_json::{json, Map, Value};

pub(super) fn row_data(row: &Value) -> Option<&Map<String, Value>> {
    row.as_object()
        .and_then(|object| object.get("data"))
        .and_then(Value::as_object)
}

pub(super) fn obj_field<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value
        .and_then(Value::as_object)
        .and_then(|object| object.get(key))
}

pub(super) fn obj_str<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a str> {
    obj_field(value, key).and_then(Value::as_str)
}

pub(super) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().map(|v| v != 0.0).unwrap_or(false),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(super) fn js_number_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value == f64::INFINITY {
        return "Infinity".to_string();
    }
    if value == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    if value.fract() == 0.0 && value.abs() < 1e21 {
        return format!("{value:.0}");
    }
    format!("{value}")
}

pub(super) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => {
            if let Some(value) = number.as_i64() {
                value.to_string()
            } else if let Some(value) = number.as_u64() {
                value.to_string()
            } else {
                number
                    .as_f64()
                    .map(js_number_string)
                    .unwrap_or_else(|| number.to_string())
            }
        }
        Value::String(value) => value.clone(),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    js_string(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

pub(super) fn js_string_opt(value: Option<&Value>) -> String {
    value
        .map(js_string)
        .unwrap_or_else(|| "undefined".to_string())
}

pub(super) fn is_js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

pub(super) fn js_parse_number(value: &str) -> f64 {
    let trimmed = value.trim_matches(is_js_whitespace);
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        "NaN" | "+NaN" | "-NaN" => return f64::NAN,
        _ => {}
    }
    let radix = if let Some(rest) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        Some((rest, 16))
    } else if let Some(rest) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        Some((rest, 2))
    } else if let Some(rest) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        Some((rest, 8))
    } else {
        None
    };
    if let Some((digits, base)) = radix {
        if digits.is_empty() {
            return f64::NAN;
        }
        let mut total = 0.0;
        for ch in digits.chars() {
            let Some(digit) = ch.to_digit(base) else {
                return f64::NAN;
            };
            total = total * base as f64 + digit as f64;
        }
        return total;
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_digit() || matches!(ch, '+' | '-' | '.' | 'e' | 'E'))
    {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

pub(super) fn js_to_number(value: Option<&Value>) -> f64 {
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
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(value)) => js_parse_number(value),
        Some(Value::Array(values)) => js_parse_number(&js_string(&Value::Array(values.clone()))),
        Some(Value::Object(_)) => f64::NAN,
    }
}

pub(super) fn nonnegative_number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0),
        _ => None,
    }
}

pub(super) fn js_integer(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite() && value.fract() == 0.0),
        _ => None,
    }
}

pub(super) fn format_model_pair(provider: &str, model: &str) -> String {
    format!(
        "deepseek::{}",
        serde_json::to_string(&json!([provider, model])).unwrap_or_else(|_| "[]".to_string())
    )
}

pub(super) fn format_window_key(provider: &str, model: &str) -> String {
    serde_json::to_string(&json!([provider, model])).unwrap_or_else(|_| "[]".to_string())
}
