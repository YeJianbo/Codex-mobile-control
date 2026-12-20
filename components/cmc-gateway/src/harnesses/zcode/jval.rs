//! ZCode value conversions and errors.
use super::*;

pub(super) fn truthy_opt(value: Option<&JVal>) -> bool {
    value.map(|value| value.truthy()).unwrap_or(false)
}

pub(super) fn str_eq(value: Option<&JVal>, expected: &str) -> bool {
    matches!(value, Some(JVal::Str(text)) if text.as_str() == expected)
}

pub(super) fn or_jval<'a>(first: Option<&'a JVal>, second: Option<&'a JVal>) -> Option<&'a JVal> {
    match first {
        Some(value) if value.truthy() => Some(value),
        _ => second,
    }
}

pub(super) fn js_strict_eq(left: &JVal, right: &JVal) -> bool {
    match (left, right) {
        (JVal::Null, JVal::Null) => true,
        (JVal::Bool(a), JVal::Bool(b)) => a == b,
        (JVal::Num(a), JVal::Num(b)) => a == b,
        (JVal::Str(a), JVal::Str(b)) => a == b,
        _ => false,
    }
}

pub(super) fn encode_key(value: &JVal) -> String {
    js_stringify(value)
}

#[derive(Debug)]
pub(super) enum ConvErr {
    NeedsJs,
    Sql(String),
}

impl From<rusqlite::Error> for ConvErr {
    fn from(error: rusqlite::Error) -> Self {
        ConvErr::Sql(error.to_string())
    }
}

pub(super) type ConvResult<T> = Result<T, ConvErr>;

pub(super) fn needs_js<T>() -> ConvResult<T> {
    Err(ConvErr::NeedsJs)
}

pub(super) fn parse_jval(text: &str) -> ConvResult<JVal> {
    serde_json::from_str::<JVal>(text).map_err(|_| ConvErr::NeedsJs)
}
