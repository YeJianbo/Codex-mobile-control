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

// Match Date.parse for calendar dates and timestamps with an explicit zone.
pub(crate) fn iso_ms(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    let digits = |from: usize, to: usize| -> Option<i64> {
        let mut value: i64 = 0;
        for &c in &b[from..to] {
            if !c.is_ascii_digit() {
                return None;
            }
            value = value * 10 + i64::from(c - b'0');
        }
        Some(value)
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let year = digits(0, 4)?;
    let month = digits(5, 7)?;
    let day = digits(8, 10)?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if b.len() == 10 {
        return Some(days * 86_400_000);
    }
    if b[10] != b'T' && b[10] != b't' {
        return None;
    }
    if b.len() < 16 || b[13] != b':' {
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
    if pos < b.len() && b[pos] == b':' {
        if b.len() < pos + 3 {
            return None;
        }
        second = digits(pos + 1, pos + 3)?;
        if second > 59 {
            return None;
        }
        pos += 3;
        if pos < b.len() && b[pos] == b'.' {
            pos += 1;
            let start = pos;
            while pos < b.len() && b[pos].is_ascii_digit() {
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
    if pos >= b.len() {
        return None;
    }
    let offset_sec: i64 = match b[pos] {
        b'Z' | b'z' => {
            if pos != b.len() - 1 {
                return None;
            }
            0
        }
        b'+' | b'-' => {
            let sign: i64 = if b[pos] == b'-' { -1 } else { 1 };
            let rest = &text[pos + 1..];
            if !rest.is_ascii() {
                return None;
            }
            let (oh, om) = if rest.len() == 4 && rest.bytes().all(|c| c.is_ascii_digit()) {
                (rest[..2].parse::<i64>().ok()?, rest[2..].parse::<i64>().ok()?)
            } else if rest.len() == 5
                && rest.as_bytes()[2] == b':'
                && rest[..2].bytes().all(|c| c.is_ascii_digit())
                && rest[3..].bytes().all(|c| c.is_ascii_digit())
            {
                (rest[..2].parse::<i64>().ok()?, rest[3..].parse::<i64>().ok()?)
            } else {
                return None;
            };
            if oh > 23 || om > 59 {
                return None;
            }
            sign * (oh * 3600 + om * 60)
        }
        _ => return None,
    };
    Some(((days * 86_400 + hour * 3600 + minute * 60 + second - offset_sec) * 1000) + frac_ms)
}
