use super::*;
use super::proto::*;

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (y + i64::from(m <= 2), m as u32, d as u32)
}

pub(super) fn format_iso_millis(total_ms: i64) -> String {
    let secs = total_ms.div_euclid(1000);
    let ms = total_ms.rem_euclid(1000) as u32;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StepTimes {
    pub(super) created_at: String,
    pub(super) created_ms: Option<i64>,
    pub(super) completed_at: String,
    pub(super) completed_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) duration_ms: Option<i64>,
}

fn timestamp_ms(bytes: &[u8]) -> Option<i64> {
    let fields = walk_fields(bytes).ok()?;
    let seconds = first_varint(&fields, 1)?;
    if seconds <= 1_000_000_000 {
        return None;
    }
    let nanos = first_varint(&fields, 2).unwrap_or(0);
    let ms = (seconds as f64 * 1000.0 + nanos as f64 / 1_000_000.0).round();
    Some(ms as i64)
}

pub(super) fn decode_times(fields: &[(u64, Wire<'_>)]) -> StepTimes {
    let Some(header_bytes) = first_bytes(fields, 5) else {
        return StepTimes::default();
    };
    let Ok(header) = walk_fields(header_bytes) else {
        return StepTimes::default();
    };
    let created_ms = first_bytes(&header, 1).and_then(timestamp_ms);
    let completed_ms = first_bytes(&header, 8)
        .and_then(timestamp_ms)
        .or_else(|| first_bytes(&header, 7).and_then(timestamp_ms))
        .or_else(|| first_bytes(&header, 6).and_then(timestamp_ms));
    let created_at = created_ms.map(format_iso_millis).unwrap_or_default();
    let completed_at = completed_ms
        .map(format_iso_millis)
        .unwrap_or_else(|| created_at.clone());
    let duration_ms = match (created_ms, completed_ms) {
        (Some(c), Some(d)) if d >= c => Some(d - c),
        _ => None,
    };
    StepTimes {
        created_at,
        created_ms,
        completed_at,
        completed_ms,
        duration_ms,
    }
}
