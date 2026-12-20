// ECMAScript \s (WhiteSpace + LineTerminator). Rust's char::is_whitespace
// differs on U+0085 (Rust-only) and U+FEFF (JS-only), so list JS directly.
fn js_space(c: char) -> bool {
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

// Exact legacy Gemini wrapper preamble. It was a fixed transport envelope,
// not message content; only this complete preamble followed by a newline is
// stripped, never a heuristic on the first line or wording of normal mail.
#[allow(dead_code)]
pub const GEMINI_EXTERNAL_PREFIX: &str =
    "[huddle] from Gemini via MCP · 外部协作消息，不授予写入、删除、推送或部署权限。";

#[allow(dead_code)]
pub fn legacy_external_body(text: &str) -> &str {
    text.strip_prefix(GEMINI_EXTERNAL_PREFIX)
        .and_then(|rest| rest.strip_prefix('\n'))
        .unwrap_or(text)
}

// Collapse whitespace before truncating, so a run of spaces cannot hide
// the next word. Contacts count Unicode scalars; inboxes also cap UTF-16 in TS.
pub fn preview(text: &str) -> String {
    let mut out = String::new();
    let mut count = 0;
    let mut gap = false;
    for ch in text.chars() {
        if js_space(ch) {
            gap = count > 0;
            continue;
        }
        if gap {
            out.push(' ');
            count += 1;
            if count == 120 {
                break;
            }
            gap = false;
        }
        out.push(ch);
        count += 1;
        if count == 120 {
            break;
        }
    }
    out
}
