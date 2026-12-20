//! ECMAScript string conversion for ZCode native values.

use super::*;

// String(value) / template-literal coercion for JSON-shaped values.
pub(super) fn js_to_string(value: &JVal) -> String {
    match value {
        JVal::Null => "null".to_string(),
        JVal::Bool(flag) => flag.to_string(),
        JVal::Num(number) => js_number_to_string(*number),
        JVal::Str(text) => text.clone(),
        JVal::Arr(items) => items
            .iter()
            .map(|item| {
                if matches!(item, JVal::Null) {
                    String::new()
                } else {
                    js_to_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        JVal::Obj(_) => "[object Object]".to_string(),
    }
}

pub(super) fn js_to_string_opt(value: Option<&JVal>) -> String {
    match value {
        Some(value) => js_to_string(value),
        None => "undefined".to_string(),
    }
}

pub(super) fn js_whitespace(ch: char) -> bool {
    matches!(
        ch,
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

pub(super) fn js_trim(text: &str) -> &str {
    let mut lo = 0usize;
    let mut hi = text.len();
    while lo < hi {
        let ch = text[lo..].chars().next().expect("lo is a char boundary");
        if js_whitespace(ch) {
            lo += ch.len_utf8();
        } else {
            break;
        }
    }
    while hi > lo {
        let ch = text[..hi].chars().next_back().expect("hi is a char boundary");
        if js_whitespace(ch) {
            hi -= ch.len_utf8();
        } else {
            break;
        }
    }
    &text[lo..hi]
}

// String.prototype.slice(0, limit) counts UTF-16 code units. Cutting an
// astral character in half leaves a lone surrogate in JS, which a Rust
// String cannot hold; decline to the JS path in that case.
pub(super) fn js_slice(text: &str, limit: usize) -> ConvResult<String> {
    let mut used = 0usize;
    for (index, ch) in text.char_indices() {
        let width = ch.len_utf16();
        if used + width > limit {
            if used < limit {
                return needs_js();
            }
            return Ok(text[..index].to_string());
        }
        used += width;
    }
    Ok(text.to_string())
}

// text.replace(/\s*\r?\n\s*/g, ' '): a whitespace run containing a newline
// collapses to one space; other whitespace runs pass through unchanged.
pub(super) fn replace_newline_runs(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if js_whitespace(ch) {
            let mut run = String::new();
            run.push(ch);
            let mut has_newline = ch == '\n';
            while let Some(&next) = chars.peek() {
                if js_whitespace(next) {
                    run.push(next);
                    has_newline |= next == '\n';
                    chars.next();
                } else {
                    break;
                }
            }
            if has_newline {
                out.push(' ');
            } else {
                out.push_str(&run);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub(super) fn find_ascii_ci(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() || from > haystack.len() - needle.len() {
        return None;
    }
    let mut index = from;
    while index + needle.len() <= haystack.len() {
        if haystack[index..index + needle.len()]
            .iter()
            .zip(needle)
            .all(|(byte, want)| byte.to_ascii_lowercase() == *want)
        {
            return Some(index);
        }
        index += 1;
    }
    None
}

// /^<cmc-session-instructions>\s*[\s\S]*?<\/cmc-session-instructions>\s*/i
pub(super) fn strip_session_instruction_prefix(text: &str) -> String {
    const OPEN: &[u8] = b"<cmc-session-instructions>";
    const CLOSE: &[u8] = b"</cmc-session-instructions>";
    let bytes = text.as_bytes();
    if find_ascii_ci(bytes, OPEN, 0) != Some(0) {
        return text.to_string();
    }
    let Some(close_start) = find_ascii_ci(bytes, CLOSE, OPEN.len()) else {
        return text.to_string();
    };
    let mut index = close_start + CLOSE.len();
    while index < text.len() {
        let ch = text[index..].chars().next().expect("index is a char boundary");
        if js_whitespace(ch) {
            index += ch.len_utf8();
        } else {
            break;
        }
    }
    text[index..].to_string()
}
