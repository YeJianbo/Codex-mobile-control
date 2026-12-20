//! JS-value representation, serde parsing and JavaScript stringification.

use serde::de::{Error as DeError, MapAccess, SeqAccess, Visitor};
use std::fmt;


#[derive(Clone, Debug)]
pub(crate) enum JVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JVal>),
    Obj(Vec<(String, JVal)>),
}

impl JVal {
    pub(crate) fn get(&self, key: &str) -> Option<&JVal> {
        match self {
            JVal::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub(crate) fn get_path(&self, path: &[&str]) -> Option<&JVal> {
        let mut current = self;
        for key in path {
            current = current.get(key)?;
        }
        Some(current)
    }
    pub(crate) fn truthy(&self) -> bool {
        match self {
            JVal::Null => false,
            JVal::Bool(value) => *value,
            JVal::Num(value) => *value != 0.0,
            JVal::Str(value) => !value.is_empty(),
            JVal::Arr(_) | JVal::Obj(_) => true,
        }
    }
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            JVal::Str(value) => Some(value),
            _ => None,
        }
    }
    pub(crate) fn set_field(&mut self, key: &str, value: JVal) {
        if let JVal::Obj(entries) = self {
            if let Some(existing) = entries.iter_mut().find(|(k, _)| k == key) {
                existing.1 = value;
            } else {
                entries.push((key.to_string(), value));
            }
        }
    }
}

pub(crate) struct JValVisitor;

impl<'de> Visitor<'de> for JValVisitor {
    type Value = JVal;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("any JSON value")
    }
    fn visit_bool<E: DeError>(self, value: bool) -> Result<JVal, E> {
        Ok(JVal::Bool(value))
    }
    fn visit_i64<E: DeError>(self, value: i64) -> Result<JVal, E> {
        Ok(JVal::Num(value as f64))
    }
    fn visit_u64<E: DeError>(self, value: u64) -> Result<JVal, E> {
        Ok(JVal::Num(value as f64))
    }
    fn visit_f64<E: DeError>(self, value: f64) -> Result<JVal, E> {
        if value.is_finite() {
            Ok(JVal::Num(value))
        } else {
            Err(E::custom("non-finite number"))
        }
    }
    fn visit_str<E: DeError>(self, value: &str) -> Result<JVal, E> {
        Ok(JVal::Str(value.to_owned()))
    }
    fn visit_string<E: DeError>(self, value: String) -> Result<JVal, E> {
        Ok(JVal::Str(value))
    }
    fn visit_none<E: DeError>(self) -> Result<JVal, E> {
        Ok(JVal::Null)
    }
    fn visit_unit<E: DeError>(self) -> Result<JVal, E> {
        Ok(JVal::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<JVal, A::Error> {
        let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0));
        while let Some(value) = seq.next_element()? {
            items.push(value);
        }
        Ok(JVal::Arr(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<JVal, A::Error> {
        let mut entries: Vec<(String, JVal)> = Vec::with_capacity(map.size_hint().unwrap_or(0));
        while let Some(key) = map.next_key::<String>()? {
            let value = map.next_value::<JVal>()?;
            // JS objects keep a duplicate key's first position, last value.
            if let Some(existing) = entries.iter_mut().find(|(k, _)| *k == key) {
                existing.1 = value;
            } else {
                entries.push((key, value));
            }
        }
        // JS property order: canonical array-index keys come first, in
        // ascending numeric order; string keys keep insertion order. Tool
        // detail / tool-output stringification observes this order.
        fn array_index(key: &str) -> Option<u32> {
            if key.is_empty() || !key.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            if key.len() > 1 && key.starts_with('0') {
                return None;
            }
            match key.parse::<u64>() {
                Ok(number) if number <= 4_294_967_294 => Some(number as u32),
                _ => None,
            }
        }
        entries.sort_by_key(|(key, _)| match array_index(key) {
            Some(index) => (0u8, index),
            None => (1u8, 0u32),
        });
        Ok(JVal::Obj(entries))
    }
}

impl<'de> serde::Deserialize<'de> for JVal {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        deserializer.deserialize_any(JValVisitor)
    }
}

pub(crate) fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let negative = value < 0.0;
    let text = value.abs().to_string();
    let (int_part, frac_part) = match text.split_once('.') {
        Some((int_part, frac_part)) => (int_part, frac_part),
        None => (text.as_str(), ""),
    };
    let mut digits = format!("{int_part}{frac_part}");
    let frac_len = frac_part.len() as i64;
    let leading = digits.len() - digits.trim_start_matches('0').len();
    digits.drain(..leading);
    let trailing = digits.len() - digits.trim_end_matches('0').len();
    digits.truncate(digits.len() - trailing);
    if digits.is_empty() {
        return "0".to_string();
    }
    let k = digits.len() as i64;
    let n = trailing as i64 - frac_len + k;
    let mut out = String::new();
    if negative {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if n > 0 && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if n > -6 && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        let exponent = n - 1;
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        if exponent >= 0 {
            out.push('+');
        }
        out.push_str(&exponent.to_string());
    }
    out
}

pub(crate) fn write_json_string(text: &str, out: &mut String) {
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000c}' => out.push_str("\\f"),
            ch if (ch as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out.push('"');
}

// JSON.stringify: non-finite numbers become null, undefined fields never
// reach here (callers omit them), lone surrogates cannot occur in a String.
pub(crate) fn js_stringify(value: &JVal) -> String {
    let mut out = String::new();
    write_js_value(value, &mut out);
    out
}

pub(crate) fn write_js_value(value: &JVal, out: &mut String) {
    match value {
        JVal::Null => out.push_str("null"),
        JVal::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        JVal::Num(number) => {
            if number.is_finite() {
                out.push_str(&js_number_to_string(*number));
            } else {
                out.push_str("null");
            }
        }
        JVal::Str(text) => write_json_string(text, out),
        JVal::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_js_value(item, out);
            }
            out.push(']');
        }
        JVal::Obj(entries) => {
            out.push('{');
            for (index, (key, item)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json_string(key, out);
                out.push(':');
                write_js_value(item, out);
            }
            out.push('}');
        }
    }
}
