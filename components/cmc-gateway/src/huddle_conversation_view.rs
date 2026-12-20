//! Pure projection helpers for read-only Huddle conversations.
//! Zero external crate dependencies so the deterministic rules stay easy to verify.

const GEMINI_REMOTE_PREFIX: &str = "gemini-remote:";
const GEMINI_VIRTUAL_PEER_ID: &str = "gemini-peer";
const HOST_PEER_ID: &str = "host";

const VERB_PREFIXES: &[&str] = &[
    "修复",
    "修正",
    "修",
    "修改",
    "更新",
    "实现",
    "开发",
    "新增",
    "添加",
    "删除",
    "移除",
    "重构",
    "优化",
    "调查",
    "排查",
    "分析",
    "检查",
    "核查",
    "验证",
    "测试",
    "设计",
    "撰写",
    "编写",
    "创建",
    "处理",
    "解决",
    "补齐",
    "完善",
    "梳理",
    "整理",
    "生成",
    "制作",
    "部署",
    "发布",
    "调整",
    "替换",
    "迁移",
    "接入",
    "集成",
    "Fix",
    "fix",
    "Implement",
    "implement",
    "Update",
    "update",
    "Refactor",
    "refactor",
    "Add",
    "add",
    "Remove",
    "remove",
    "Investigate",
    "investigate",
    "Analyze",
    "analyse",
    "Debug",
    "debug",
    "Create",
    "create",
    "Build",
    "build",
    "Write",
    "write",
    "Review",
    "review",
    "Test",
    "test",
    "Handle",
    "handle",
    "Resolve",
    "resolve",
    "Optimize",
    "optimize",
    "Improve",
    "improve",
];

// ECMAScript \s (WhiteSpace + LineTerminator). Matches peer_preview.rs.
pub fn js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

fn collapse_js_space(s: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for ch in s.chars() {
        if js_space(ch) {
            gap = !out.is_empty();
            continue;
        }
        if gap {
            out.push(' ');
            gap = false;
        }
        out.push(ch);
    }
    out
}

pub fn is_gemini_remote(id: &str) -> bool {
    id.starts_with(GEMINI_REMOTE_PREFIX)
}

pub fn static_peer_name(peer_id: &str) -> Option<&'static str> {
    if peer_id == HOST_PEER_ID {
        Some("人类操作者")
    } else if peer_id == GEMINI_VIRTUAL_PEER_ID || is_gemini_remote(peer_id) {
        Some("Gemini 远端")
    } else {
        None
    }
}

/// Strip the exact legacy Gemini transport wrapper before preview collapsing
/// so the preamble never consumes the 120-character preview budget.
pub fn legacy_external_preview_input<'a>(peer_id: &str, text: &'a str, prefix: &str) -> &'a str {
    if !is_gemini_remote(peer_id) {
        return text;
    }
    text.strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('\n').or_else(|| rest.strip_prefix(' ')))
        .unwrap_or(text)
}

fn is_boilerplate_line(line: &str) -> bool {
    if line.contains('\u{2028}') || line.contains('\u{2029}') {
        return false;
    }
    if line.starts_with("项目目录：")
        || line.starts_with("本轮权限（父会话实际授予）：")
        || line.starts_with("继续同一子任务：")
        || line.starts_with("按分工执行")
        || line.starts_with("按约定格式回报")
        || line.starts_with("你是父会话派发的统一子代理")
        || line.starts_with("同批并行任务（网关分配")
        || line.starts_with("前置任务交接摘要")
    {
        return true;
    }
    if let Some(rest) = line.strip_prefix('-') {
        let rest = rest.trim_start_matches(js_space);
        return rest.starts_with("审批：")
            || rest.starts_with("写入：")
            || rest.starts_with("只读：");
    }
    false
}

fn contains_project_permission_pair(value: &str) -> bool {
    let mut rest = value;
    while let Some(pos) = rest.find("项目目录：") {
        let after = &rest[pos + "项目目录：".len()..];
        let end = after.find(['\n', '\r']).unwrap_or(after.len());
        if after[..end].contains("本轮权限（父会话实际授予）") {
            return true;
        }
        rest = &after[end..];
    }
    false
}

pub fn is_internal_task_text(value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    value.contains("本轮任务：")
        || value.contains("本轮权限（父会话实际授予）")
        || value.contains("继续同一子任务：沿用原子会话与模型")
        || value.contains("你是父会话派发的统一子代理")
        || contains_project_permission_pair(value)
}

fn find_line_task_marker(raw: &str, marker: &str) -> Option<usize> {
    if raw.starts_with(marker) {
        return Some(0);
    }
    let needle_offset = raw.find("\n本轮任务：")?;
    Some(needle_offset + 1)
}

fn split_lines_crlf(s: &str) -> impl Iterator<Item = &str> {
    s.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
}

fn task_text_body(raw: &str) -> String {
    if js_trim(raw).is_empty() {
        return String::new();
    }
    let marker = "本轮任务：";
    let mut body = raw;
    let mut sliced = false;
    if let Some(pos) = find_line_task_marker(raw, marker) {
        body = &raw[pos + marker.len()..];
        sliced = true;
    } else if raw.contains("本轮权限") {
        if let Some(pos) = raw.find(marker) {
            body = &raw[pos + marker.len()..];
            sliced = true;
        }
    }
    for tail in ["\n同批并行任务（", "\n前置任务交接摘要"] {
        if let Some(cut) = body.find(tail) {
            body = &body[..cut];
            sliced = true;
        }
    }
    if !sliced {
        let mut kept = Vec::new();
        for piece in split_lines_crlf(raw) {
            let line = js_trim(piece);
            if !line.is_empty() && !is_boilerplate_line(line) && !line.starts_with("```") {
                kept.push(line);
            }
        }
        return js_trim(&kept.join("\n")).to_owned();
    }
    js_trim(body).to_owned()
}

fn strip_line_prefix(mut line: &str) -> &str {
    // 1) /^#{1,6}\s*/
    let hashes = line.bytes().take(6).take_while(|b| *b == b'#').count();
    if hashes > 0 {
        line = line[hashes..].trim_start_matches(js_space);
    }
    // 2) /^[-*+]\s+/
    if let Some(first) = line.as_bytes().first().copied() {
        if matches!(first, b'-' | b'*' | b'+') {
            let after = &line[1..];
            let trimmed = after.trim_start_matches(js_space);
            if trimmed.len() < after.len() {
                line = trimmed;
            }
        }
    }
    // 3) /^>\s*/
    if let Some(after) = line.strip_prefix('>') {
        line = after.trim_start_matches(js_space);
    }
    // 4) /^\d+[.)、]\s*/
    let digits = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0 {
        let after_digits = &line[digits..];
        if let Some(ch) = after_digits.chars().next() {
            if matches!(ch, '.' | ')' | '、') {
                line = after_digits[ch.len_utf8()..].trim_start_matches(js_space);
            }
        }
    }
    line
}

fn is_placeholder_heading(line: &str) -> bool {
    let base = line
        .strip_suffix(':')
        .or_else(|| line.strip_suffix('：'))
        .unwrap_or(line);
    matches!(
        base,
        "任务" | "本任务" | "待办事项" | "请完成以下任务" | "任务如下" | "具体任务如下"
    )
}

fn split_sentences(line: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut iter = line.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        let end = idx + ch.len_utf8();
        if matches!(ch, '。' | '！' | '？' | '；' | ';') {
            parts.push(&line[start..end]);
            while let Some(&(_, next_ch)) = iter.peek() {
                if js_space(next_ch) {
                    iter.next();
                } else {
                    break;
                }
            }
            start = iter.peek().map_or(line.len(), |(next_idx, _)| *next_idx);
        } else if ch == '.' {
            let rest = &line[end..];
            let trimmed = rest.trim_start_matches(js_space);
            if trimmed.len() < rest.len()
                && trimmed
                    .chars()
                    .next()
                    .is_some_and(|next| next.is_ascii_uppercase() || next == '(')
            {
                parts.push(&line[start..end]);
                while let Some(&(_, next_ch)) = iter.peek() {
                    if js_space(next_ch) {
                        iter.next();
                    } else {
                        break;
                    }
                }
                start = iter.peek().map_or(line.len(), |(next_idx, _)| *next_idx);
            }
        }
    }
    if start < line.len() {
        parts.push(&line[start..]);
    }
    parts
}

fn has_verb_prefix(text: &str) -> bool {
    VERB_PREFIXES.iter().any(|prefix| text.starts_with(prefix))
}

pub fn derive_task_name(value: &str, limit: usize) -> String {
    let body = task_text_body(value);
    if body.is_empty() {
        return String::new();
    }
    let mut sentences = Vec::new();
    for piece in split_lines_crlf(&body) {
        let line = strip_line_prefix(js_trim(piece));
        if line.is_empty() || line.starts_with("```") || is_boilerplate_line(line) {
            continue;
        }
        if is_placeholder_heading(line) {
            continue;
        }
        for part in split_sentences(line) {
            let collapsed = collapse_js_space(part);
            let sentence = js_trim(
                collapsed.trim_end_matches(|c| matches!(c, '。' | '！' | '？' | '；' | ';')),
            );
            if !sentence.is_empty() && !is_boilerplate_line(sentence) {
                sentences.push(sentence.to_owned());
            }
        }
    }
    let Some(first) = sentences.first() else {
        return String::new();
    };
    let mut name = first.clone();
    if let Some(second) = sentences.get(1) {
        if first.chars().count() <= 12 && !has_verb_prefix(first) && has_verb_prefix(second) {
            name = format!("{first}：{second}");
        }
    }
    let capped = limit.max(1);
    let collapsed = collapse_js_space(&name);
    let clipped: String = collapsed.chars().take(capped).collect();
    js_trim(js_trim(&clipped).trim_end_matches(|c| {
        matches!(
            c,
            '，' | '。' | '！' | '？' | '；' | ';' | '：' | '、' | '.'
        )
    }))
    .to_owned()
}

pub fn clean_task_display_name(value: Option<&str>) -> Option<String> {
    let text = collapse_js_space(value?);
    if text.is_empty() {
        return None;
    }
    if is_internal_task_text(&text) {
        let derived = derive_task_name(&text, 80);
        return (!derived.is_empty()).then_some(derived);
    }
    let clipped: String = text.chars().take(240).collect();
    let trimmed = js_trim(&clipped);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub fn message_kind(kind: Option<&str>) -> &'static str {
    match kind {
        Some("ask") => "ask",
        Some("reply") => "reply",
        _ => "tell",
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if day > max_day {
        return None;
    }
    // Howard Hinnant's civil-from-days inverse.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

fn parse_digits(bytes: &[u8], start: usize, len: usize) -> Option<i64> {
    let slice = bytes.get(start..start + len)?;
    let mut val = 0i64;
    for &b in slice {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val * 10 + i64::from(b - b'0');
    }
    Some(val)
}

/// Parses ISO-8601 timestamps (`YYYY-MM-DD[T ]HH:MM:SS(.frac)?(Z|[+-]HH:?MM)?`)
/// into Unix epoch milliseconds.
pub fn parse_iso_ms(raw: &str) -> Option<i64> {
    let bytes = raw.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year = parse_digits(bytes, 0, 4)?;
    let month = parse_digits(bytes, 5, 2)?;
    let day = parse_digits(bytes, 8, 2)?;
    let hour = parse_digits(bytes, 11, 2)?;
    let minute = parse_digits(bytes, 14, 2)?;
    let second = parse_digits(bytes, 17, 2)?;
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let mut idx = 19;
    let mut millis = 0i64;
    if bytes.get(idx) == Some(&b'.') {
        idx += 1;
        let frac_start = idx;
        let mut scale = 100i64;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            if scale > 0 {
                millis += i64::from(bytes[idx] - b'0') * scale;
                scale /= 10;
            }
            idx += 1;
        }
        if idx == frac_start {
            return None;
        }
    }
    let offset_ms = if idx == bytes.len() || matches!(bytes[idx], b'Z' | b'z') {
        if idx < bytes.len() && idx + 1 != bytes.len() {
            return None;
        }
        0i64
    } else if matches!(bytes[idx], b'+' | b'-') {
        let sign = if bytes[idx] == b'+' { 1i64 } else { -1i64 };
        idx += 1;
        let off_h = parse_digits(bytes, idx, 2)?;
        idx += 2;
        if bytes.get(idx) == Some(&b':') {
            idx += 1;
        }
        let off_m = parse_digits(bytes, idx, 2)?;
        idx += 2;
        if idx != bytes.len() || off_h > 23 || off_m > 59 {
            return None;
        }
        sign * (off_h * 60 + off_m) * 60_000
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day)?;
    let base_ms = days
        .checked_mul(86_400_000)?
        .checked_add((hour * 3600 + minute * 60 + second) * 1000 + millis)?;
    base_ms.checked_sub(offset_ms)
}

pub fn is_expired(expires_at: Option<&str>, now: &str) -> bool {
    let Some(exp) = expires_at.filter(|s| !s.is_empty()) else {
        return false;
    };
    match (parse_iso_ms(exp), parse_iso_ms(now)) {
        (Some(exp_ms), Some(now_ms)) => exp_ms <= now_ms,
        (Some(_), None) => exp <= now,
        (None, _) => false,
    }
}

pub fn delivery_state<'a>(
    state: &'a str,
    replied_at: Option<&str>,
    processed_at: Option<&str>,
    injected_at: Option<&str>,
    expires_at: Option<&str>,
    now: &str,
) -> &'a str {
    if state == "failed" {
        "failed"
    } else if replied_at.is_some_and(|s| !s.is_empty()) {
        "replied"
    } else if processed_at.is_some_and(|s| !s.is_empty()) {
        "processed"
    } else if state == "read" {
        "read"
    } else if is_expired(expires_at, now) {
        "expired"
    } else if injected_at.is_some_and(|s| !s.is_empty()) {
        "injected"
    } else {
        state
    }
}
