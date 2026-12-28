use crate::audit::types::HighEntropyMeta;
use ring::digest::{digest, SHA256};
use serde_json::{Map, Value};
use std::collections::HashMap;

/// 显式禁读的凭据/认证表。
pub const FORBIDDEN_CREDENTIAL_TABLES: &[&str] = &[
    "devices",
    "device_certificates",
    "pairings",
    "upload_drafts",
    "channel_private",
    "channel_accounts",
    "peer_proofs",
    "peer_proofs_multi",
];

pub fn is_forbidden_table(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    FORBIDDEN_CREDENTIAL_TABLES.iter().any(|t| *t == lower)
}

pub fn is_hidden_reasoning_field(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "reasoning"
            | "reasoningcontent"
            | "reasoning_content"
            | "thinking"
            | "thinkingcontent"
            | "thinking_content"
            | "hiddenreasoning"
            | "hidden_reasoning"
    )
}

pub fn stable_hash(parts: &[&str], hex_len: usize) -> String {
    let mut buf = Vec::new();
    for part in parts {
        buf.extend_from_slice(part.as_bytes());
        buf.push(0u8);
    }
    let d = digest(&SHA256, &buf);
    let hex = to_hex(d.as_ref());
    hex.chars().take(hex_len).collect()
}

pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

/// 规范化路径（POSIX 分隔符；Windows 盘符前缀小写化以便前缀比较）。
pub fn normalize_path(p: &str) -> String {
    let trimmed = p.trim().trim_matches(|c| c == '"' || c == '\'');
    if trimmed.is_empty() {
        return String::new();
    }
    let replaced = trimmed.replace('\\', "/");
    let mut out = String::with_capacity(replaced.len());
    let mut prev_slash = false;
    for ch in replaced.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    let out = if out.len() > 1 && out.ends_with('/') {
        out[..out.len() - 1].to_string()
    } else {
        out
    };
    let bytes = out.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        out.to_ascii_lowercase()
    } else {
        out
    }
}

pub fn is_path_within(target: &str, root: &str) -> bool {
    let t = normalize_path(target);
    let r = normalize_path(root);
    if t.is_empty() || r.is_empty() {
        return false;
    }
    if t == r {
        return true;
    }
    if t.len() <= r.len() {
        return false;
    }
    t.starts_with(&r) && t.as_bytes().get(r.len()) == Some(&b'/')
}

/// 计算香农熵（bits/char）。
pub fn shannon_entropy(s: &str) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let mut counts: HashMap<u8, usize> = HashMap::new();
    let bytes = s.as_bytes();
    for &b in bytes {
        *counts.entry(b).or_insert(0) += 1;
    }
    let len = bytes.len() as f64;
    let mut entropy = 0.0;
    for &c in counts.values() {
        let p = c as f64 / len;
        entropy -= p * p.log2();
    }
    entropy
}

fn is_uuid_like(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter().all(|c| c.is_ascii_hexdigit() || *c == b'-')
}

fn is_pure_hex(s: &str) -> bool {
    s.bytes().all(|c| c.is_ascii_hexdigit())
}

/// 共用的高熵密钥判定谓词（检测与脱敏同源），排除路径、URL、UUID、纯 hex 与内部审计 ID。
fn high_entropy_token_entropy(token: &str) -> Option<f64> {
    if token.len() < 24 || token.len() > 256 {
        return None;
    }
    if token.contains('/')
        || token.contains('\\')
        || token.starts_with("http")
        || token.starts_with("REDACTED")
        || token.starts_with("cand_")
        || token.starts_with("run_")
        || token.starts_with("rev_")
        || is_uuid_like(token)
        || is_pure_hex(token)
    {
        return None;
    }
    if !token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/'))
    {
        return None;
    }
    let has_upper = token.bytes().any(|b| b.is_ascii_uppercase());
    let has_lower = token.bytes().any(|b| b.is_ascii_lowercase());
    let has_digit = token.bytes().any(|b| b.is_ascii_digit());
    if (has_upper as u8 + has_lower as u8 + has_digit as u8) < 2 {
        return None;
    }
    if token.contains('_') && !has_digit && !has_upper {
        return None;
    }
    if token.contains('-') && !has_digit && !has_upper {
        return None;
    }
    let ent = shannon_entropy(token);
    if ent >= 4.0 && has_digit && (has_upper || has_lower) {
        Some(ent)
    } else {
        None
    }
}

/// 检测文本中是否存在已知高置信凭据或高熵密钥字面量，仅返回脱敏元数据，绝不返回原文。
pub fn detect_secret_or_high_entropy(text: &str, context_label: &str) -> (bool, Option<HighEntropyMeta>) {
    if text.is_empty() {
        return (false, None);
    }
    let has_known = has_known_secret_pattern(text);
    let mut best_entropy: Option<HighEntropyMeta> = None;

    for token in text.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | ',' | ';' | ')' | '(' | ']' | '[' | '{' | '}' | '<' | '>' | '=' | ':' | '&' | '|'
            )
    }) {
        if let Some(ent) = high_entropy_token_entropy(token) {
            let meta = HighEntropyMeta {
                length: token.len(),
                entropy: (ent * 100.0).round() / 100.0,
                sha256_prefix: stable_hash(&[token], 12),
                context_label: context_label.to_string(),
            };
            if best_entropy.as_ref().map(|m| m.entropy < meta.entropy).unwrap_or(true) {
                best_entropy = Some(meta);
            }
        }
    }
    (has_known, best_entropy)
}

pub fn has_known_secret_pattern(text: &str) -> bool {
    if text.contains("-----BEGIN ") && text.contains("PRIVATE KEY-----") {
        return true;
    }
    for prefix in KNOWN_TOKEN_PREFIXES {
        if find_token_with_prefix(text, prefix).is_some() {
            return true;
        }
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("bearer ") || lower.contains("eyj") {
        if has_bearer_or_jwt(text) {
            return true;
        }
    }
    false
}

const KNOWN_TOKEN_PREFIXES: &[(&str, usize)] = &[
    ("sk-proj-", 16),
    ("sk-ant-", 16),
    ("sk-live-", 16),
    ("sk-test-", 16),
    ("sk-", 16),
    ("ghp_", 16),
    ("gho_", 16),
    ("ghu_", 16),
    ("ghs_", 16),
    ("ghr_", 16),
    ("github_pat_", 16),
    ("AKIA", 16),
    ("xoxb-", 10),
    ("xoxp-", 10),
    ("AIza", 20),
];

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}

fn find_token_with_prefix(text: &str, (prefix, min_tail): &(&str, usize)) -> Option<(usize, usize)> {
    let mut start = 0usize;
    while let Some(rel) = text[start..].find(prefix) {
        let abs = start + rel;
        let prev_ok = abs == 0 || !is_token_char(text.as_bytes()[abs - 1]);
        if prev_ok {
            let tail_start = abs + prefix.len();
            let mut end = tail_start;
            let bytes = text.as_bytes();
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            if end - tail_start >= *min_tail {
                return Some((abs, end));
            }
        }
        start = abs + prefix.len();
    }
    None
}

fn has_bearer_or_jwt(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if let Some(pos) = lower.find("bearer ") {
        let after = text[pos + 7..].trim_start();
        let tok_len = after.bytes().take_while(|b| is_token_char(*b)).count();
        if tok_len >= 8 && !after.starts_with("[REDACTED") {
            return true;
        }
    }
    if let Some(pos) = text.find("eyJ") {
        let tok: String = text[pos..].chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')).collect();
        if tok.split('.').count() == 3 && tok.len() >= 24 {
            return true;
        }
    }
    false
}

/// 纯 Rust 字符串脱敏与安全截断（零 regex 依赖）。
pub fn redact_text(input: &str, max_chars: usize) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut s = input.to_string();

    // 1. 私钥块
    while let Some(start) = s.find("-----BEGIN ") {
        if let Some(end_rel) = s[start..].find("-----END ") {
            let end_base = start + end_rel;
            if let Some(close_rel) = s[end_base..].find("-----") {
                let end = end_base + close_rel + 5;
                // 找到 END 后第二个 -----
                let tail_search = end_base + 9;
                let final_end = s[tail_search..]
                    .find("-----")
                    .map(|p| tail_search + p + 5)
                    .unwrap_or(end);
                s.replace_range(start..final_end, "[REDACTED_PRIVATE_KEY]");
                continue;
            }
        }
        break;
    }

    // 2. Bearer / Basic auth header
    s = redact_auth_scheme(&s, "Bearer ");
    s = redact_auth_scheme(&s, "Basic ");

    // 3. JWT (eyJ... . eyJ... . sig)
    s = redact_jwt(&s);

    // 4. 已知前缀 Token
    for spec in KNOWN_TOKEN_PREFIXES {
        let mut guard = 0;
        while let Some((a, b)) = find_token_with_prefix(&s, spec) {
            s.replace_range(a..b, "[REDACTED_TOKEN]");
            guard += 1;
            if guard > 64 {
                break;
            }
        }
    }

    // 5. Key=Value / Key:Value 敏感字段
    for key in SECRET_KV_KEYS {
        s = redact_kv_secret(&s, key);
    }

    // 6. 无前缀高熵凭据字面量兜底脱敏（与检测同源谓词，保留检测信号但绝不落原文）
    s = redact_high_entropy_tokens(&s);

    // 7. URL 查询参数敏感字段
    for param in &["token", "access_token", "api_key", "apikey", "key", "secret", "password", "sig", "signature", "auth"] {
        s = redact_url_param(&s, param);
    }

    // 8. 用户主目录用户名脱敏
    s = redact_user_home(&s);

    // 9. 折叠换行
    s = s.replace("\r\n", "\\n").replace('\n', "\\n").replace('\r', "\\n");
    let trimmed = s.trim();
    if max_chars > 0 && trimmed.chars().count() > max_chars {
        let mut out: String = trimmed.chars().take(max_chars).collect();
        out.push_str(&format!("…[truncated:{}]", trimmed.chars().count()));
        out
    } else {
        trimmed.to_string()
    }
}

const SECRET_KV_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "api-key",
    "access_token",
    "access-token",
    "refresh_token",
    "refresh-token",
    "auth_token",
    "auth-token",
    "bearer_token",
    "client_secret",
    "client-secret",
    "device_token",
    "session_token",
    "private_key",
    "private-key",
    "x-api-key",
    "authorization",
    "credential",
    "set-cookie",
    "cookie",
    "password",
    "passwd",
    "secret",
    "token",
    "auth",
    "pwd",
    "pass",
];

fn is_entropy_delim(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '"' | '\'' | ',' | ';' | ')' | '(' | ']' | '[' | '{' | '}' | '<' | '>' | '=' | ':' | '&' | '|'
        )
}

fn redact_high_entropy_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut start = 0usize;
    let bytes = text.as_bytes();
    while start < bytes.len() {
        let slice = &text[start..];
        let Some(ch) = slice.chars().next() else {
            break;
        };
        if is_entropy_delim(ch) {
            out.push(ch);
            start += ch.len_utf8();
            continue;
        }
        let mut end = start;
        while end < bytes.len() {
            let next_ch = text[end..].chars().next().unwrap();
            if is_entropy_delim(next_ch) {
                break;
            }
            end += next_ch.len_utf8();
        }
        let tok = &text[start..end];
        if high_entropy_token_entropy(tok).is_some() {
            out.push_str("[REDACTED_HIGH_ENTROPY]");
        } else {
            out.push_str(tok);
        }
        start = end;
    }
    out
}

fn redact_auth_scheme(text: &str, scheme: &str) -> String {
    let scheme_lower = scheme.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let lower = text.to_ascii_lowercase();
    while i < text.len() {
        if let Some(rel) = lower[i..].find(&scheme_lower) {
            let abs = i + rel;
            let boundary_ok = abs == 0 || !text.as_bytes()[abs - 1].is_ascii_alphanumeric();
            if boundary_ok {
                let val_start = abs + scheme.len();
                let mut val_end = val_start;
                let bytes = text.as_bytes();
                while val_end < bytes.len() && bytes[val_end] == b' ' {
                    val_end += 1;
                }
                let tok_start = val_end;
                while val_end < bytes.len() && is_token_char(bytes[val_end]) {
                    val_end += 1;
                }
                if val_end > tok_start && !text[tok_start..val_end].starts_with("[REDACTED") {
                    out.push_str(&text[i..tok_start]);
                    out.push_str("[REDACTED_AUTH]");
                    i = val_end;
                    continue;
                }
            }
            out.push_str(&text[i..abs + scheme.len()]);
            i = abs + scheme.len();
        } else {
            out.push_str(&text[i..]);
            break;
        }
    }
    out
}

fn redact_jwt(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if let Some(rel) = text[i..].find("eyJ") {
            let abs = i + rel;
            let mut end = abs;
            let bytes = text.as_bytes();
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'-' | b'.')) {
                end += 1;
            }
            let cand = &text[abs..end];
            if cand.len() >= 24 && cand.split('.').count() == 3 {
                out.push_str(&text[i..abs]);
                out.push_str("[REDACTED_JWT]");
                i = end;
            } else {
                out.push_str(&text[i..abs + 3]);
                i = abs + 3;
            }
        } else {
            out.push_str(&text[i..]);
            break;
        }
    }
    out
}

fn redact_kv_secret(text: &str, key: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if let Some(rel) = lower[i..].find(key) {
            let abs = i + rel;
            let after_key = abs + key.len();
            let prev_ok = abs == 0 || {
                let pb = text.as_bytes()[abs - 1];
                !pb.is_ascii_alphanumeric() && pb != b'_'
            };
            if prev_ok && after_key < text.len() {
                let bytes = text.as_bytes();
                let mut p = after_key;
                if p < bytes.len() && matches!(bytes[p], b'"' | b'\'') {
                    p += 1;
                }
                while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                    p += 1;
                }
                if p < bytes.len() && matches!(bytes[p], b':' | b'=') {
                    p += 1;
                    while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                        p += 1;
                    }
                    if p < bytes.len() && matches!(bytes[p], b'"' | b'\'') {
                        p += 1;
                    }
                    let val_start = p;
                    while p < bytes.len()
                        && !matches!(bytes[p], b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b',' | b';' | b'&' | b'}' | b')')
                    {
                        p += 1;
                    }
                    if p - val_start >= 4 && !text[val_start..p].starts_with("[REDACTED") {
                        out.push_str(&text[i..val_start]);
                        out.push_str("[REDACTED]");
                        i = p;
                        continue;
                    }
                }
            }
            out.push_str(&text[i..after_key]);
            i = after_key;
        } else {
            out.push_str(&text[i..]);
            break;
        }
    }
    out
}

fn redact_url_param(text: &str, param: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let needle = format!("{param}=");
    let lower = text.to_ascii_lowercase();
    let mut i = 0;
    while i < text.len() {
        if let Some(rel) = lower[i..].find(&needle) {
            let abs = i + rel;
            let prefix_ok = abs > 0 && matches!(text.as_bytes()[abs - 1], b'?' | b'&');
            if prefix_ok {
                let val_start = abs + needle.len();
                let mut end = val_start;
                let bytes = text.as_bytes();
                while end < bytes.len() && !matches!(bytes[end], b'&' | b'#' | b' ' | b'"' | b'\'' | b'\n' | b'\r') {
                    end += 1;
                }
                if end > val_start && !text[val_start..end].starts_with("[REDACTED") {
                    out.push_str(&text[i..val_start]);
                    out.push_str("[REDACTED]");
                    i = end;
                    continue;
                }
            }
            out.push_str(&text[i..abs + needle.len()]);
            i = abs + needle.len();
        } else {
            out.push_str(&text[i..]);
            break;
        }
    }
    out
}

fn redact_user_home(text: &str) -> String {
    let mut s = text.to_string();
    for marker in &["\\Users\\", "/Users/", "/home/"] {
        let lower = s.to_ascii_lowercase();
        let m_lower = marker.to_ascii_lowercase();
        let mut out = String::with_capacity(s.len());
        let mut i = 0;
        while i < s.len() {
            if let Some(rel) = lower[i..].find(&m_lower) {
                let abs = i + rel;
                let name_start = abs + marker.len();
                let mut name_end = name_start;
                let bytes = s.as_bytes();
                while name_end < bytes.len()
                    && !matches!(bytes[name_end], b'\\' | b'/' | b' ' | b'"' | b'\'' | b'\n' | b'\r' | b')' | b',')
                {
                    name_end += 1;
                }
                if name_end > name_start && &s[name_start..name_end] != "<USER>" {
                    out.push_str(&s[i..name_start]);
                    out.push_str("<USER>");
                    i = name_end;
                    continue;
                }
                out.push_str(&s[i..name_start]);
                i = name_start;
            } else {
                out.push_str(&s[i..]);
                break;
            }
        }
        s = out;
    }
    s
}

pub fn redact_path(p: &str) -> String {
    if p.is_empty() {
        return String::new();
    }
    redact_text(&p.replace('\\', "/"), 220)
}

pub fn redact_value(val: &Value, depth: usize) -> Value {
    if depth > 5 {
        return Value::String("[MAX_DEPTH]".into());
    }
    match val {
        Value::String(s) => Value::String(redact_text(s, 320)),
        Value::Array(arr) => Value::Array(arr.iter().take(25).map(|v| redact_value(v, depth + 1)).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if is_hidden_reasoning_field(k) {
                    out.insert(k.clone(), Value::String("[REDACTED_HIDDEN_REASONING]".into()));
                    continue;
                }
                let kl = k.to_ascii_lowercase();
                let is_token_count = matches!(
                    kl.as_str(),
                    "tokenbase"
                        | "tokens"
                        | "inputtokens"
                        | "outputtokens"
                        | "cachedinputtokens"
                        | "cachedtokens"
                        | "tokencount"
                        | "tokenlimit"
                        | "tokenusage"
                        | "totaltokens"
                );
                if !is_token_count
                    && (kl.contains("token")
                        || kl.contains("secret")
                        || kl.contains("password")
                        || kl.contains("passwd")
                        || kl.contains("api_key")
                        || kl.contains("apikey")
                        || kl.contains("authorization")
                        || kl.contains("cookie")
                        || kl.contains("credential")
                        || kl.contains("private_key"))
                {
                    out.insert(k.clone(), Value::String("[REDACTED_SECRET]".into()));
                    continue;
                }
                out.insert(k.clone(), redact_value(v, depth + 1));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}
