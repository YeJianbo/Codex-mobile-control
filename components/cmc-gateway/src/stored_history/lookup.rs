use super::*;
use super::fold::*;

struct LookupRecent {
    event_id: String,
    event_type: Option<String>,
    turn_id: Option<String>,
}

pub(super) struct OutputLookup {
    event_id: String,
    // None means the caller's recent list could not be represented exactly;
    // the request must fall back to the legacy full read.
    recent: Option<Vec<LookupRecent>>,
}

pub(super) fn parse_lookup(input: &Value) -> Result<Option<OutputLookup>, String> {
    let Some(value) = input.get("eventId") else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let event_id = value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| err("input.eventId must be a non-empty string"))?
        .to_owned();
    let recent = match input.get("recent") {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(Value::Array(items)) => {
            let mut list = Vec::with_capacity(items.len());
            let mut valid = true;
            for item in items {
                let Some(fields) = item.as_object() else {
                    valid = false;
                    break;
                };
                let Some(id) = fields
                    .get("eventId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                else {
                    valid = false;
                    break;
                };
                list.push(LookupRecent {
                    event_id: id.to_owned(),
                    event_type: fields
                        .get("type")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    turn_id: fields
                        .get("turnId")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned),
                });
            }
            if valid {
                Some(list)
            } else {
                None
            }
        }
        Some(_) => None,
    };
    Ok(Some(OutputLookup { event_id, recent }))
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 0,
    }
}

fn parse_digits(bytes: &[u8], start: usize, count: usize) -> Option<i64> {
    let slice = bytes.get(start..start + count)?;
    let mut value = 0i64;
    for byte in slice {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + i64::from(*byte - b'0');
    }
    Some(value)
}

// Only canonical ISO UTC timestamps (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`) whose
// JS Date.parse value is unambiguous are projected; other formats fall back.
fn parse_iso_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'T')
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
        || bytes.get(bytes.len() - 1) != Some(&b'Z')
    {
        return None;
    }
    if bytes.len() != 20 && bytes.len() != 24 {
        return None;
    }
    if bytes.len() == 24 && bytes.get(19) != Some(&b'.') {
        return None;
    }
    let year = parse_digits(bytes, 0, 4)?;
    let month = parse_digits(bytes, 5, 2)?;
    let day = parse_digits(bytes, 8, 2)?;
    let hour = parse_digits(bytes, 11, 2)?;
    let minute = parse_digits(bytes, 14, 2)?;
    let second = parse_digits(bytes, 17, 2)?;
    if !(1..=12).contains(&month)
        || !(1..=days_in_month(year, month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut millis = 0i64;
    if bytes.len() == 24 {
        let fraction = &bytes[20..23];
        if !fraction.iter().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let mut scale = 100i64;
        for byte in fraction {
            millis += i64::from(*byte - b'0') * scale;
            scale /= 10;
        }
    }
    let days = days_from_civil(year, month, day);
    Some(
        days * 86_400_000
            + hour * 3_600_000
            + minute * 60_000
            + second * 1_000
            + millis,
    )
}

fn js_created_at_ms(event: &Value) -> Option<i64> {
    match property(event, "createdAt") {
        None | Some(Value::Null) | Some(Value::Bool(_)) => Some(0),
        Some(Value::String(text)) => {
            if text.is_empty() {
                Some(0)
            } else {
                parse_iso_ms(text)
            }
        }
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => Some(0),
        _ => None,
    }
}

fn js_text_field(event: &Value, field: &str) -> Option<String> {
    match property(event, field) {
        None | Some(Value::Null) => Some(String::new()),
        Some(Value::Bool(false)) => Some(String::new()),
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => Some(String::new()),
        Some(Value::String(text)) => Some(text.clone()),
        _ => None,
    }
}

pub(super) enum LookupOutcome {
    Found(Value),
    Missing,
    Fallback,
}

// Mirrors `storedOutputMessage` over the sorted complete page. The caller has
// already proved no uncovered recent event can enter the merged list.
pub(super) fn resolve_output_lookup(events: &[Arc<Value>], lookup: &OutputLookup) -> LookupOutcome {
    let Some(recent) = lookup.recent.as_ref() else {
        return LookupOutcome::Fallback;
    };
    let mut complete_ids = HashSet::new();
    let mut diff_turns = HashSet::new();
    for event in events {
        let value = event.as_ref();
        if let Some(id) = property(value, "eventId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            complete_ids.insert(id);
        }
        if event_type(value) == Some("diff.updated") {
            if let Some(turn_id) = property(value, "turnId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                diff_turns.insert(turn_id);
            }
        }
    }
    for event in recent {
        if complete_ids.contains(event.event_id.as_str()) {
            continue;
        }
        if event.event_type.as_deref() == Some("diff.updated") {
            if let Some(turn_id) = event.turn_id.as_deref() {
                if diff_turns.contains(turn_id) {
                    continue;
                }
            }
        }
        return LookupOutcome::Fallback;
    }

    let mut times = Vec::with_capacity(events.len());
    for event in events {
        let Some(time) = js_created_at_ms(event.as_ref()) else {
            return LookupOutcome::Fallback;
        };
        times.push(time);
    }
    let mut order = (0..events.len()).collect::<Vec<_>>();
    order.sort_by(|left, right| {
        times[*left]
            .cmp(&times[*right])
            .then_with(|| left.cmp(right))
    });
    let Some(start) = order.iter().position(|index| {
        property(events[*index].as_ref(), "eventId").and_then(Value::as_str)
            == Some(lookup.event_id.as_str())
    }) else {
        return LookupOutcome::Missing;
    };
    let first = events[order[start]].as_ref();
    if event_type(first) != Some("message.delta") {
        return LookupOutcome::Found(first.clone());
    }
    let Some(mut text) = js_text_field(first, "text") else {
        return LookupOutcome::Fallback;
    };
    let first_item = property(first, "itemId");
    for index in &order[start + 1..] {
        let next = events[*index].as_ref();
        if event_type(next) != Some("message.delta")
            || !option_strict_eq(first_item, property(next, "itemId"))
        {
            break;
        }
        let Some(chunk) = js_text_field(next, "text") else {
            return LookupOutcome::Fallback;
        };
        if property_truthy(next, "textComplete") || property_truthy(next, "textSnapshot") {
            text = chunk;
        } else {
            text.push_str(&chunk);
        }
    }
    LookupOutcome::Found(json!({"type": "message.delta", "text": text}))
}

