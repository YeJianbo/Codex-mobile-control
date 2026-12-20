//! ISO timestamps for DeepSeek native events.

use serde_json::{Value};

pub(super) fn iso_ms(value: f64) -> Result<String, String> {
    if !value.is_finite() {
        return Err("invalid date".to_string());
    }
    let milliseconds = value.trunc();
    if milliseconds.abs() > 8.64e15 {
        return Err("date out of range".to_string());
    }
    let milliseconds = milliseconds as i64;
    let days = milliseconds.div_euclid(86_400_000);
    let day_ms = milliseconds.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    if !(0..=9999).contains(&year) {
        return Err("date out of range".to_string());
    }
    let hour = day_ms / 3_600_000;
    let remainder = day_ms % 3_600_000;
    let minute = remainder / 60_000;
    let remainder = remainder % 60_000;
    let second = remainder / 1000;
    let millis = remainder % 1000;
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

pub(super) fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    (year, month as u32, day as u32)
}

pub(super) fn iso_from_value(value: Option<&Value>, fallback: f64) -> Result<String, String> {
    let milliseconds = match value {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .unwrap_or(fallback),
        _ => fallback,
    };
    iso_ms(milliseconds)
}
