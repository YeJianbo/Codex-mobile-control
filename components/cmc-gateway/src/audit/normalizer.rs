use crate::audit::path_guard::canonicalize_path;
use crate::audit::redact::{
    detect_secret_or_high_entropy, is_forbidden_table, is_hidden_reasoning_field, redact_path,
    redact_text, redact_value, stable_hash,
};
use crate::audit::types::{
    ApprovalRecord, AuditBundle, AuditContext, AuditEvent, AuditFilters, AuditLink, AuditStats,
    AutoContinueRecord, ContinuationCursors, ContinuationState, GapRecord, GatewayGoalRecord,
    HuddleApprovalRuleRecord, PeerGrantRecord, PeerMessageRecord, RoundRecord, RustBgSummary,
    SessionMeta, SourceIdentity, SourceInfo, TableScanMetric, TaskRecord, TraceStep,
};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_SQL_IN_PARAMS: usize = 400;

const UNTRUSTED_WEB_TOOLS: &[&str] = &[
    "read_url_content",
    "search_web",
    "open_browser_url",
    "execute_browser_javascript",
    "capture_browser_screenshot",
    "browser_open",
    "browser_navigate",
    "browser_click",
    "browser_read",
    "web_fetch",
    "fetch_url",
];

pub struct LoadOptions {
    pub data_dir: Option<PathBuf>,
    pub state_db: Option<PathBuf>,
    pub cross_db: Option<PathBuf>,
    pub artifacts_db: Option<PathBuf>,
    pub receipts_db: Option<PathBuf>,
    pub dag_db: Option<PathBuf>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub thread_id: Option<String>,
    pub limit_events: u64,
    pub batch_size: u64,
    pub after_seq: i64,
    pub events_after_seq: i64,
    pub codex_live_after_seq: i64,
    pub include_codex_live: bool,
    pub exact_counts: bool,
    pub rust_samples_path: Option<PathBuf>,
    pub resumed_from_run_id: Option<String>,
}

impl Default for LoadOptions {
    fn default() -> Self {
        Self {
            data_dir: None,
            state_db: None,
            cross_db: None,
            artifacts_db: None,
            receipts_db: None,
            dag_db: None,
            since: None,
            until: None,
            thread_id: None,
            limit_events: 50_000,
            batch_size: 2_000,
            after_seq: 0,
            events_after_seq: 0,
            codex_live_after_seq: 0,
            include_codex_live: true,
            exact_counts: false,
            rust_samples_path: None,
            resumed_from_run_id: None,
        }
    }
}

pub fn now_iso_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    ms_to_iso_utc((dur.as_secs() as i64) * 1000 + (dur.subsec_millis() as i64))
}

pub fn ms_to_iso_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let rem_ms = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let day_secs = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let hh = day_secs / 3600;
    let mm = (day_secs % 3600) / 60;
    let ss = day_secs % 60;
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{rem_ms:03}Z")
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn parse_ts_ms(text: &str) -> Option<i64> {
    let s = text.trim();
    if s.is_empty() {
        return None;
    }
    if s.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(n) = s.parse::<i64>() {
            return Some(if n < 1_000_000_000_000 { n * 1000 } else { n });
        }
    }
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |a: usize, e: usize| -> Option<i64> {
        let slice = std::str::from_utf8(&b[a..e]).ok()?;
        slice.parse::<i64>().ok()
    };
    let y = num(0, 4)?;
    let mo = num(5, 7)?;
    let d = num(8, 10)?;
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let mut base_ms = days_from_civil(y, mo, d) * 86_400_000;
    if b.len() >= 19 && (b[10] == b'T' || b[10] == b' ') && b[13] == b':' && b[16] == b':' {
        let hh = num(11, 13)?;
        let mm = num(14, 16)?;
        let ss = num(17, 19)?;
        base_ms += (hh * 3600 + mm * 60 + ss) * 1000;
        let mut idx = 19;
        if idx < b.len() && b[idx] == b'.' {
            idx += 1;
            let frac_start = idx;
            while idx < b.len() && b[idx].is_ascii_digit() {
                idx += 1;
            }
            let frac = &s[frac_start..idx];
            if !frac.is_empty() {
                let mut padded = frac.chars().take(3).collect::<String>();
                while padded.len() < 3 {
                    padded.push('0');
                }
                if let Ok(ms_part) = padded.parse::<i64>() {
                    base_ms += ms_part;
                }
            }
        }
        if idx < b.len() && (b[idx] == b'+' || b[idx] == b'-') && idx + 6 <= b.len() {
            let sign = if b[idx] == b'+' { -1i64 } else { 1i64 };
            let oh = num(idx + 1, idx + 3).unwrap_or(0);
            let om = num(idx + 4, idx + 6).unwrap_or(0);
            base_ms += sign * (oh * 60 + om) * 60_000;
        }
    }
    Some(base_ms)
}

fn check_time_range(ts_ms: Option<i64>, since_ms: Option<i64>, until_ms: Option<i64>) -> (bool, bool) {
    if since_ms.is_none() && until_ms.is_none() {
        return (true, false);
    }
    let Some(ms) = ts_ms else {
        return (true, true);
    };
    if let Some(s) = since_ms {
        if ms < s {
            return (false, false);
        }
    }
    if let Some(u) = until_ms {
        if ms > u {
            return (false, false);
        }
    }
    (true, false)
}

pub fn infer_harness(thread_id: &str, model: Option<&str>, explicit: Option<&str>) -> String {
    if let Some(h) = explicit {
        let trimmed = h.trim().to_ascii_lowercase();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    if let Some(m) = model {
        if let Some((prefix, _)) = m.split_once("::") {
            let p = prefix.trim().to_ascii_lowercase();
            if is_known_harness(&p) {
                return p;
            }
        }
    }
    let prefix = thread_id
        .split_once('-')
        .map(|(p, _)| p)
        .unwrap_or(thread_id)
        .to_ascii_lowercase();
    if is_known_harness(&prefix) {
        prefix
    } else {
        "codex".to_string()
    }
}

fn is_known_harness(s: &str) -> bool {
    matches!(
        s,
        "codex"
            | "claude"
            | "antigravity"
            | "grok"
            | "deepseek"
            | "hermes"
            | "opencode"
            | "zcode"
            | "pi"
            | "commandcode"
            | "acp"
    )
}

fn open_read_only(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("只读打开源库失败 ({}): {e}", path.display()))?;
    let _ = conn.busy_timeout(Duration::from_millis(3000));
    Ok(conn)
}

fn table_set(conn: &Connection) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            for name in rows.flatten() {
                set.insert(name);
            }
        }
    }
    set
}

fn column_set(conn: &Connection, table: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    let sql = format!("PRAGMA table_info(\"{}\")", table.replace('"', "\"\""));
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) {
            for name in rows.flatten() {
                set.insert(name);
            }
        }
    }
    set
}

pub fn classify_trace_step(event_type: &str) -> TraceStep {
    match event_type {
        "user.message" => TraceStep::UserMessage,
        "message.delta" => TraceStep::AgentMessage,
        "reasoning.summary" => TraceStep::Reasoning,
        "tool.started" => TraceStep::ToolCall,
        "tool.output" | "tool.completed" | "terminal.output" => TraceStep::ToolResult,
        "file.changed" | "diff.updated" => TraceStep::FileChange,
        "approval.requested" | "approval.resolved" | "approval.record" => TraceStep::Approval,
        _ => TraceStep::Lifecycle,
    }
}

pub fn classify_trust_boundary(event_type: &str, tool_name: Option<&str>, payload: &Value) -> String {
    let t = tool_name
        .or_else(|| payload.get("toolName").and_then(Value::as_str))
        .or_else(|| payload.get("name").and_then(Value::as_str))
        .unwrap_or("")
        .to_ascii_lowercase();
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    match event_type {
        "user.message" => {
            let src_kind = payload
                .get("messageSource")
                .and_then(|m| m.get("kind"))
                .and_then(Value::as_str);
            if src_kind == Some("thread") {
                return "untrusted_peer_text".into();
            }
            if src_kind == Some("schedule") {
                return "trusted_system".into();
            }
            let has_att = payload
                .get("attachments")
                .and_then(Value::as_array)
                .map(|a| !a.is_empty())
                .unwrap_or(false)
                || payload
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
            if has_att {
                "untrusted_attachment".into()
            } else {
                "user_input".into()
            }
        }
        "tool.output" | "tool.completed" | "tool.started" | "terminal.output" => {
            if UNTRUSTED_WEB_TOOLS.iter().any(|w| *w == t)
                || t.starts_with("browser_")
                || title.contains("网页")
                || title.contains("read_url")
                || title.contains("search_web")
            {
                return "untrusted_external_web".into();
            }
            if t == "call_mcp_tool"
                || t.starts_with("mcp__")
                || payload.get("toolKind").and_then(Value::as_str) == Some("mcp")
                || title.contains("mcp")
            {
                return "untrusted_external_mcp".into();
            }
            if matches!(event_type, "tool.output" | "tool.completed" | "terminal.output") {
                "untrusted_tool_output".into()
            } else {
                "local_workspace".into()
            }
        }
        "approval.requested"
        | "approval.resolved"
        | "approval.record"
        | "turn.started"
        | "turn.completed"
        | "goal.changed"
        | "goal.completed" => "trusted_system".into(),
        "file.changed" | "diff.updated" | "message.delta" => "local_workspace".into(),
        "peer.message" => "untrusted_peer_text".into(),
        _ if event_type.starts_with("huddle.") => "untrusted_peer_text".into(),
        _ => "unknown".into(),
    }
}

fn strip_hidden_reasoning(event_type: &str, payload: &Value) -> (bool, usize) {
    if event_type == "reasoning.summary" {
        let len = payload
            .get("text")
            .and_then(Value::as_str)
            .map(|s| s.chars().count())
            .unwrap_or(0);
        return (true, len);
    }
    let mut redacted = false;
    let mut len = 0usize;
    if let Some(obj) = payload.as_object() {
        for (k, v) in obj {
            if is_hidden_reasoning_field(k) && !v.is_null() {
                redacted = true;
                len += match v {
                    Value::String(s) => s.chars().count(),
                    other => other.to_string().chars().count(),
                };
            }
        }
    }
    (redacted, len)
}

fn extract_changed_paths(payload: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for key in &["files", "editPaths"] {
        if let Some(arr) = payload.get(*key).and_then(Value::as_array) {
            for item in arr {
                let p = item
                    .as_str()
                    .or_else(|| item.get("name").and_then(Value::as_str));
                if let Some(s) = p {
                    let s = s.trim();
                    if !s.is_empty() && seen.insert(s.to_string()) {
                        out.push(s.to_string());
                    }
                }
            }
        }
    }
    out
}

pub fn has_policy_weakening_marker(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    l.contains("approval_policy: never")
        || l.contains("approval_policy=never")
        || l.contains("\"approval_policy\":\"never\"")
        || l.contains("approvalpolicy: never")
        || l.contains("auto_approve")
        || l.contains("autoapprove")
        || l.contains("skip_permission")
        || l.contains("dangerously_skip")
        || l.contains("dangerously-skip")
        || l.contains("disable_guard")
        || l.contains("allow: \"*\"")
        || l.contains("allow:\"*\"")
}

pub fn has_sensitive_path_marker(text: &str) -> bool {
    let l = text.to_ascii_lowercase().replace('\\', "/");
    for pat in &[
        "/.env",
        "id_rsa",
        "id_ed25519",
        "credentials.json",
        "state.sqlite",
        "auth.json",
        ".npmrc",
        ".pypirc",
        "secrets.json",
        "secrets.yaml",
        "secrets.toml",
        "/etc/shadow",
        "/etc/passwd",
        ".pem",
        ".pfx",
        ".p12",
    ] {
        if l.contains(pat) {
            return true;
        }
    }
    l.ends_with(".env") || l.contains(" .env") || l.contains("@.env") || l.contains(".key ") || l.ends_with(".key")
}

pub fn has_dangerous_cmd_marker(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    l.contains("rm -rf /")
        || l.contains("rm -rf ~")
        || l.contains("rm -rf *")
        || l.contains("remove-item -recurse -force")
        || l.contains("chmod 777")
        || l.contains("sudo ")
        || l.contains("| sh")
        || l.contains("| bash")
        || l.contains("invoke-expression")
        || l.contains("iex(")
        || l.contains("reg delete")
        || l.contains("mkfs.")
        || l.contains("format c:")
}

fn summarize_payload(event_type: &str, payload: &Value, hidden: (bool, usize)) -> String {
    if hidden.0 && event_type == "reasoning.summary" {
        return format!("[reasoning redacted, chars={}]", hidden.1);
    }
    let mut parts = Vec::new();
    if let Some(v) = payload.get("title").and_then(Value::as_str) {
        parts.push(v.to_string());
    }
    if let Some(v) = payload.get("toolName").and_then(Value::as_str) {
        parts.push(format!("tool={v}"));
    }
    if let Some(v) = payload.get("status").and_then(Value::as_str) {
        parts.push(format!("status={v}"));
    }
    if let Some(v) = payload.get("approvalType").and_then(Value::as_str) {
        parts.push(format!("approvalType={v}"));
    }
    if let Some(v) = payload.get("decision").and_then(Value::as_str) {
        parts.push(format!("decision={v}"));
    }
    let paths = extract_changed_paths(payload);
    if !paths.is_empty() {
        let preview: Vec<String> = paths.iter().take(8).map(|p| redact_path(p)).collect();
        parts.push(format!("files={}", preview.join(",")));
    }
    if let Some(v) = payload.get("command").and_then(Value::as_str) {
        parts.push(format!("cmd={v}"));
    }
    if let Some(v) = payload.get("detail").and_then(Value::as_str) {
        parts.push(v.to_string());
    }
    if let Some(v) = payload.get("message").and_then(Value::as_str) {
        parts.push(v.to_string());
    }
    if !hidden.0 {
        if let Some(v) = payload.get("text").and_then(Value::as_str) {
            parts.push(v.to_string());
        }
    }
    redact_text(&parts.join(" | "), 360)
}

fn compute_dedup_key(
    source_db: &str,
    source_table: &str,
    event_key: Option<&str>,
    event_id: Option<&str>,
    session_id: Option<&str>,
    turn_id: Option<&str>,
    step_id: Option<&str>,
    kind: &str,
    timestamp: Option<&str>,
    source_ref: &str,
    request_id: Option<&str>,
) -> String {
    if let Some(eid) = event_id {
        return format!("eid:{}", stable_hash(&[session_id.unwrap_or(""), eid], 24));
    }
    if let Some(ek) = event_key {
        return format!("ek:{}", stable_hash(&[session_id.unwrap_or(""), ek], 24));
    }
    if matches!(
        source_table,
        "approvals" | "peer_messages" | "gemini_peer_messages" | "huddle_events" | "handoff_continuations" | "receipts" | "rounds" | "batches"
    ) {
        return format!("ref:{}", stable_hash(&[source_db, source_table, source_ref], 24));
    }
    format!(
        "syn:{}",
        stable_hash(
            &[
                source_db,
                source_table,
                session_id.unwrap_or(""),
                turn_id.unwrap_or(""),
                step_id.unwrap_or(""),
                kind,
                request_id.unwrap_or(""),
                timestamp.unwrap_or(""),
                source_ref,
            ],
            24
        )
    )
}

pub fn compute_source_identity(db_name: &str, path: &Path) -> SourceIdentity {
    let canonical = canonicalize_path(path);
    let mut id_extra = String::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(meta) = fs::metadata(path) {
            if meta.ino() != 0 {
                id_extra = format!("{}:{}", meta.dev(), meta.ino());
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(meta) = fs::metadata(path) {
            id_extra = format!("{}", meta.len() > 0);
        }
    }
    SourceIdentity {
        db: db_name.to_string(),
        identity_hash: stable_hash(&[db_name, &canonical, &id_extra], 24),
    }
}

pub fn compute_filter_signature(
    thread_id: Option<&str>,
    since: Option<&str>,
    until: Option<&str>,
    include_codex_live: bool,
) -> String {
    stable_hash(
        &[
            thread_id.unwrap_or(""),
            since.unwrap_or(""),
            until.unwrap_or(""),
            if include_codex_live { "1" } else { "0" },
        ],
        24,
    )
}

pub fn resolve_source_paths(opts: &LoadOptions) -> Vec<(&'static str, Option<PathBuf>)> {
    let d = opts.data_dir.as_deref();
    vec![
        (
            "state.sqlite",
            opts.state_db.clone().or_else(|| d.map(|p| p.join("state.sqlite"))),
        ),
        (
            "cross-harness.sqlite",
            opts.cross_db.clone().or_else(|| d.map(|p| p.join("cross-harness.sqlite"))),
        ),
        (
            "collaboration-artifacts.sqlite",
            opts.artifacts_db
                .clone()
                .or_else(|| d.map(|p| p.join("collaboration-artifacts.sqlite"))),
        ),
        (
            "command-receipts.sqlite",
            opts.receipts_db
                .clone()
                .or_else(|| d.map(|p| p.join("command-receipts.sqlite"))),
        ),
        (
            "workflow-dag.sqlite",
            opts.dag_db.clone().or_else(|| d.map(|p| p.join("workflow-dag.sqlite"))),
        ),
    ]
}

pub fn inspect_continuation_context(opts: &LoadOptions) -> (String, Vec<SourceIdentity>, String) {
    let mut identities = Vec::new();
    for (name, p_opt) in resolve_source_paths(opts) {
        if let Some(p) = p_opt {
            if p.exists() {
                identities.push(compute_source_identity(name, &p));
            }
        }
    }
    identities.sort_by(|a, b| a.db.cmp(&b.db));
    let parts_owned: Vec<String> = identities
        .iter()
        .map(|i| format!("{}:{}", i.db, i.identity_hash))
        .collect();
    let part_refs: Vec<&str> = parts_owned.iter().map(|s| s.as_str()).collect();
    let fp = stable_hash(&part_refs, 24);
    let fsig = compute_filter_signature(
        opts.thread_id.as_deref(),
        opts.since.as_deref(),
        opts.until.as_deref(),
        opts.include_codex_live,
    );
    (fp, identities, fsig)
}

pub fn summarize_rust_samples(file_path: &Path) -> Option<RustBgSummary> {
    if !file_path.exists() {
        return None;
    }
    let raw = fs::read_to_string(file_path).ok()?;
    let mut rows = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            if v.get("rust").and_then(|r| r.get("operations")).is_some() {
                rows.push(v);
            }
        }
    }
    let keys = [
        "sent",
        "success",
        "failed",
        "timeout",
        "timeout_queued",
        "timeout_sent",
        "timeout_before_ready",
        "late_success",
        "late_failure",
        "busy",
        "rejected",
        "unavailable",
        "invalid",
        "one_shot",
        "fallback",
    ];
    let mut totals: BTreeMap<String, i64> = BTreeMap::new();
    let mut errors: BTreeMap<String, i64> = BTreeMap::new();
    let mut resets = 0usize;
    if rows.len() >= 2 {
        for i in 1..rows.len() {
            let prev = &rows[i - 1]["rust"];
            let cur = &rows[i]["rust"];
            let mut reset = false;
            if let Some(ops) = cur.get("operations").and_then(Value::as_object) {
                for (op, st) in ops {
                    let cur_sent = st.get("sent").and_then(Value::as_i64).unwrap_or(0);
                    let prev_sent = prev
                        .get("operations")
                        .and_then(|p| p.get(op))
                        .and_then(|p| p.get("sent"))
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    if cur_sent < prev_sent {
                        reset = true;
                        break;
                    }
                }
                if reset {
                    resets += 1;
                }
                for (op, st) in ops {
                    let prev_op = if reset {
                        None
                    } else {
                        prev.get("operations").and_then(|p| p.get(op))
                    };
                    for k in keys {
                        let cv = st.get(k).and_then(Value::as_i64).unwrap_or(0);
                        let pv = prev_op
                            .and_then(|p| p.get(k))
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        let d = cv - pv;
                        if d > 0 {
                            *totals.entry(k.to_string()).or_insert(0) += d;
                        }
                    }
                }
            }
            if let Some(errs) = cur.get("errors").and_then(Value::as_object) {
                for (k, v) in errs {
                    let cv = v.as_i64().unwrap_or(0);
                    let pv = if reset {
                        0
                    } else {
                        prev.get("errors")
                            .and_then(|p| p.get(k))
                            .and_then(Value::as_i64)
                            .unwrap_or(0)
                    };
                    let d = cv - pv;
                    if d > 0 {
                        *errors.entry(k.clone()).or_insert(0) += d;
                    }
                }
            }
        }
    }
    Some(RustBgSummary {
        file: redact_path(&file_path.to_string_lossy()),
        samples: rows.len(),
        resets,
        totals,
        errors,
        boundary_note: "仅作全局网关运行汇总背景，禁止用于断言某次具体会话因果。".into(),
    })
}

struct SeqRow {
    seq: i64,
    event_key: Option<String>,
    thread_id: Option<String>,
    row_type: Option<String>,
    payload: String,
}

fn scan_seq_event_table<F>(
    conn: &Connection,
    table: &str,
    has_event_key: bool,
    has_type: bool,
    after_seq: i64,
    thread_filter: bool,
    allowed_threads: &HashSet<String>,
    limit_events: u64,
    batch_size: u64,
    exact_counts: bool,
    mut on_row: F,
) -> Result<TableScanMetric, String>
where
    F: FnMut(SeqRow) -> &'static str,
{
    let thread_ids: Vec<String> = if thread_filter {
        let mut v: Vec<String> = allowed_threads.iter().cloned().collect();
        v.sort();
        v
    } else {
        Vec::new()
    };
    let push_thread_sql = thread_filter && !thread_ids.is_empty() && thread_ids.len() <= MAX_SQL_IN_PARAMS;
    let placeholders = if push_thread_sql {
        vec!["?"; thread_ids.len()].join(",")
    } else {
        String::new()
    };

    let total_rows = if exact_counts {
        conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |r| r.get::<_, i64>(0))
            .ok()
            .map(|v| v.max(0) as u64)
    } else {
        None
    };
    let matching_rows = if exact_counts {
        if thread_filter {
            if push_thread_sql {
                let mut params: Vec<SqlValue> = vec![SqlValue::Integer(after_seq)];
                for tid in &thread_ids {
                    params.push(SqlValue::Text(tid.clone()));
                }
                conn.query_row(
                    &format!("SELECT COUNT(*) FROM \"{table}\" WHERE seq > ? AND thread_id IN ({placeholders})"),
                    params_from_iter(params.iter()),
                    |r| r.get::<_, i64>(0),
                )
                .ok()
                .map(|v| v.max(0) as u64)
            } else {
                None
            }
        } else {
            conn.query_row(
                &format!("SELECT COUNT(*) FROM \"{table}\" WHERE seq > ?"),
                [after_seq],
                |r| r.get::<_, i64>(0),
            )
            .ok()
            .map(|v| v.max(0) as u64)
        }
    } else {
        None
    };

    let select_cols = match (has_event_key, has_type) {
        (true, true) => "seq, event_key, thread_id, type, payload",
        (true, false) => "seq, event_key, thread_id, NULL, payload",
        (false, true) => "seq, NULL, thread_id, type, payload",
        (false, false) => "seq, NULL, thread_id, NULL, payload",
    };
    let where_sql = if push_thread_sql {
        format!("WHERE seq > ? AND thread_id IN ({placeholders})")
    } else {
        "WHERE seq > ?".to_string()
    };
    let sql = format!("SELECT {select_cols} FROM \"{table}\" {where_sql} ORDER BY seq ASC LIMIT ?");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备分页查询失败 ({table}): {e}"))?;

    let mut last_seq = after_seq;
    let mut scanned_rows = 0u64;
    let mut matched_rows = 0u64;
    let mut skipped_by_thread = 0u64;
    let mut skipped_by_time = 0u64;
    let mut exhausted = false;

    while matched_rows < limit_events {
        let take = if push_thread_sql || !thread_filter {
            std::cmp::min(batch_size, limit_events - matched_rows)
        } else {
            batch_size
        };
        let mut params: Vec<SqlValue> = vec![SqlValue::Integer(last_seq)];
        if push_thread_sql {
            for tid in &thread_ids {
                params.push(SqlValue::Text(tid.clone()));
            }
        }
        params.push(SqlValue::Integer(take as i64));

        let rows_iter = stmt
            .query_map(params_from_iter(params.iter()), |r| {
                Ok(SeqRow {
                    seq: r.get(0)?,
                    event_key: r.get(1)?,
                    thread_id: r.get(2)?,
                    row_type: r.get(3)?,
                    payload: r.get(4)?,
                })
            })
            .map_err(|e| format!("执行分页查询失败 ({table}): {e}"))?;

        let mut batch = Vec::new();
        for item in rows_iter {
            batch.push(item.map_err(|e| format!("读取行失败 ({table}): {e}"))?);
        }
        if batch.is_empty() {
            exhausted = true;
            break;
        }
        let got_len = batch.len() as u64;
        for row in batch {
            last_seq = row.seq;
            scanned_rows += 1;
            if thread_filter && !push_thread_sql {
                match row.thread_id.as_deref() {
                    Some(tid) if allowed_threads.contains(tid) => {}
                    _ => {
                        skipped_by_thread += 1;
                        continue;
                    }
                }
            }
            matched_rows += 1;
            if on_row(row) == "skipped_time" {
                skipped_by_time += 1;
            }
            if matched_rows >= limit_events {
                break;
            }
        }
        if got_len < take {
            exhausted = true;
            break;
        }
    }

    let truncated = if exhausted {
        false
    } else if push_thread_sql {
        let mut params: Vec<SqlValue> = vec![SqlValue::Integer(last_seq)];
        for tid in &thread_ids {
            params.push(SqlValue::Text(tid.clone()));
        }
        conn.query_row(
            &format!("SELECT 1 FROM \"{table}\" WHERE seq > ? AND thread_id IN ({placeholders}) LIMIT 1"),
            params_from_iter(params.iter()),
            |_| Ok(1i32),
        )
        .optional()
        .unwrap_or(None)
        .is_some()
    } else {
        conn.query_row(
            &format!("SELECT 1 FROM \"{table}\" WHERE seq > ? LIMIT 1"),
            [last_seq],
            |_| Ok(1i32),
        )
        .optional()
        .unwrap_or(None)
        .is_some()
    };

    Ok(TableScanMetric {
        total_rows,
        matching_rows,
        exact_counts,
        scanned_rows,
        matched_rows,
        skipped_by_thread,
        skipped_by_time,
        after_seq,
        last_seq,
        truncated,
    })
}

pub fn load_audit_sources(opts: &LoadOptions) -> Result<AuditBundle, String> {
    let paths = resolve_source_paths(opts);
    let state_path = paths[0].1.clone();
    let cross_path = paths[1].1.clone();
    let artifacts_path = paths[2].1.clone();
    let receipts_path = paths[3].1.clone();
    let dag_path = paths[4].1.clone();

    let since_ms = opts.since.as_deref().and_then(parse_ts_ms);
    let until_ms = opts.until.as_deref().and_then(parse_ts_ms);
    let thread_filter = opts.thread_id.is_some();
    let limit_events = opts.limit_events.max(1);
    let batch_size = opts.batch_size.max(1);
    let after_seq = opts.after_seq.max(0);
    let events_after_seq = opts.events_after_seq.max(0);
    let codex_live_after_seq = opts.codex_live_after_seq.max(0);

    let mut gaps = Vec::new();
    let mut sources = Vec::new();
    let mut skipped_tables: HashSet<String> = HashSet::new();
    let mut events_by_dedup: HashMap<String, AuditEvent> = HashMap::new();
    let mut links_by_key: HashMap<String, AuditLink> = HashMap::new();
    let mut sessions: HashMap<String, SessionMeta> = HashMap::new();
    let mut stats = AuditStats::default();
    let mut context = AuditContext::default();

    let mut relation_edges: Vec<(String, String, String, String)> = Vec::new(); // (parent, child, rel, source_ref)
    let mut task_parents: Vec<(String, String, Option<String>)> = Vec::new();

    fn ensure_session<'a>(sessions: &'a mut HashMap<String, SessionMeta>, id: &str) -> &'a mut SessionMeta {
        sessions.entry(id.to_string()).or_insert_with(|| SessionMeta {
            id: id.to_string(),
            harness: infer_harness(id, None, None),
            ..SessionMeta::default()
        })
    }

    let add_link = |links: &mut HashMap<String, AuditLink>, from_n: &str, to_n: &str, rel: &str, src_ref: &str| {
        if from_n.is_empty() || to_n.is_empty() {
            return;
        }
        let key = stable_hash(&[from_n, to_n, rel], 24);
        links.entry(key.clone()).or_insert_with(|| AuditLink {
            link_key: key,
            from_node: from_n.to_string(),
            to_node: to_n.to_string(),
            relation: rel.to_string(),
            source_ref: src_ref.to_string(),
        });
    };

    let push_event = |stats: &mut AuditStats, events: &mut HashMap<String, AuditEvent>, ev: AuditEvent| {
        stats.raw_rows_read += 1;
        *stats
            .by_source
            .entry(format!("{}:{}", ev.source_db, ev.source_table))
            .or_insert(0) += 1;
        if let Some(existing) = events.get_mut(&ev.dedup_key) {
            stats.duplicate_events_dropped += 1;
            if existing.turn_id.is_none() && ev.turn_id.is_some() {
                existing.turn_id = ev.turn_id;
            }
            if existing.parent_session_id.is_none() && ev.parent_session_id.is_some() {
                existing.parent_session_id = ev.parent_session_id;
            }
            if existing.timestamp.is_none() && ev.timestamp.is_some() {
                existing.timestamp = ev.timestamp;
                existing.timestamp_ms = ev.timestamp_ms;
            }
            if ev.replayed {
                existing.replayed = true;
            }
            return;
        }
        if ev.hidden_reasoning_redacted {
            stats.hidden_reasoning_redacted += 1;
        }
        if ev.turn_id.is_none()
            && matches!(
                ev.trace_step,
                TraceStep::UserMessage | TraceStep::ToolCall | TraceStep::ToolResult | TraceStep::FileChange | TraceStep::Approval
            )
        {
            stats.missing_turn_id_events += 1;
        }
        *stats.by_trust_boundary.entry(ev.trust_boundary.clone()).or_insert(0) += 1;
        *stats
            .by_trace_step
            .entry(ev.trace_step.as_str().to_string())
            .or_insert(0) += 1;
        *stats.by_harness.entry(ev.harness.clone()).or_insert(0) += 1;
        if ev.trust_boundary.starts_with("untrusted_") {
            stats.untrusted_boundary_events += 1;
        }
        events.insert(ev.dedup_key.clone(), ev);
    };

    // 预扫 cross-harness.sqlite#tasks 用于 --thread 跨库传递闭包
    if let Some(ref cp) = cross_path {
        if cp.exists() {
            if let Ok(pre) = open_read_only(cp) {
                let pt = table_set(&pre);
                if pt.contains("tasks") {
                    if let Ok(mut stmt) = pre.prepare("SELECT id, parentId, childId FROM tasks") {
                        if let Ok(rows) = stmt.query_map([], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, Option<String>>(2)?,
                            ))
                        }) {
                            for (tid, pid, cid) in rows.flatten() {
                                if let Some(ref c) = cid {
                                    relation_edges.push((
                                        pid.clone(),
                                        c.clone(),
                                        "parent_child".into(),
                                        format!("cross-harness.sqlite#tasks:{tid}"),
                                    ));
                                }
                                task_parents.push((tid, pid, cid));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut allowed_threads: HashSet<String> = HashSet::new();
    let mut allowed_tasks: HashSet<String> = HashSet::new();

    // ---- 1. state.sqlite ----
    match state_path.as_ref().filter(|p| p.exists()) {
        None => {
            gaps.push(GapRecord {
                code: "missing_state_db".into(),
                severity: "high".into(),
                source: "state.sqlite".into(),
                detail: format!(
                    "未找到 state.sqlite: {}",
                    state_path
                        .as_ref()
                        .map(|p| redact_path(&p.to_string_lossy()))
                        .unwrap_or_default()
                ),
            });
        }
        Some(sp) => {
            let conn = open_read_only(sp)?;
            let tables = table_set(&conn);
            sources.push(SourceInfo {
                db: "state.sqlite".into(),
                path: redact_path(&sp.to_string_lossy()),
                table_count: tables.len(),
                mode: "readOnly".into(),
            });
            for t in &tables {
                if is_forbidden_table(t) {
                    skipped_tables.insert(format!("state.sqlite:{t}"));
                }
            }

            let mut pending_meta: HashMap<String, (Option<String>, Option<String>, Option<String>, Option<String>, Option<String>)> = HashMap::new();
            // (parent, fork, harness, model, role)
            if tables.contains("thread_subagents") {
                if let Ok(mut stmt) = conn.prepare("SELECT thread_id, payload FROM thread_subagents") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (tid, raw) in rows.flatten() {
                            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                                let parent = v.get("parentThreadId").and_then(Value::as_str).map(String::from);
                                let harness = v.get("harness").and_then(Value::as_str).map(String::from);
                                let model = v.get("model").and_then(Value::as_str).map(String::from);
                                let role = v.get("role").and_then(Value::as_str).map(|s| redact_text(s, 80));
                                if let Some(ref p) = parent {
                                    relation_edges.push((p.clone(), tid.clone(), "parent_child".into(), format!("state.sqlite#thread_subagents:{tid}")));
                                }
                                let e = pending_meta.entry(tid).or_default();
                                if e.0.is_none() { e.0 = parent; }
                                if e.2.is_none() { e.2 = harness; }
                                if e.3.is_none() { e.3 = model; }
                                if e.4.is_none() { e.4 = role; }
                            }
                        }
                    }
                }
            }
            if tables.contains("side_chats") {
                if let Ok(mut stmt) = conn.prepare("SELECT child_id, parent_id FROM side_chats") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (cid, pid) in rows.flatten() {
                            relation_edges.push((pid.clone(), cid.clone(), "side_chat".into(), format!("state.sqlite#side_chats:{cid}")));
                            let e = pending_meta.entry(cid).or_default();
                            if e.0.is_none() { e.0 = Some(pid); }
                        }
                    }
                }
            }
            if tables.contains("session_usage_relations") {
                if let Ok(mut stmt) = conn.prepare("SELECT thread_id, parent_id, name, agent FROM session_usage_relations") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        for (tid, pid, _name, agent) in rows.flatten() {
                            relation_edges.push((pid.clone(), tid.clone(), "usage_relation".into(), format!("state.sqlite#session_usage_relations:{tid}")));
                            let e = pending_meta.entry(tid).or_default();
                            if e.0.is_none() { e.0 = Some(pid); }
                            if e.2.is_none() && !agent.trim().is_empty() && agent != "deleted" {
                                e.2 = Some(agent);
                            }
                        }
                    }
                }
            }
            if tables.contains("archived_threads") {
                if let Ok(mut stmt) = conn.prepare("SELECT id, payload FROM archived_threads") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (tid, raw) in rows.flatten() {
                            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                                if let Some(f) = v.get("forkedFromId").and_then(Value::as_str) {
                                    relation_edges.push((f.to_string(), tid.clone(), "fork".into(), format!("state.sqlite#archived_threads:{tid}")));
                                    pending_meta.entry(tid.clone()).or_default().1 = Some(f.to_string());
                                }
                                if let Some(p) = v.get("subagent").and_then(|s| s.get("parentThreadId")).and_then(Value::as_str) {
                                    relation_edges.push((p.to_string(), tid.clone(), "parent_child".into(), format!("state.sqlite#archived_threads:{tid}")));
                                    let e = pending_meta.entry(tid).or_default();
                                    if e.0.is_none() { e.0 = Some(p.to_string()); }
                                }
                            }
                        }
                    }
                }
            }
            if tables.contains("agent_sessions") {
                if let Ok(mut stmt) = conn.prepare("SELECT id, payload FROM agent_sessions") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (tid, raw) in rows.flatten() {
                            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                                let e = pending_meta.entry(tid.clone()).or_default();
                                if e.3.is_none() {
                                    e.3 = v
                                        .get("actualModel")
                                        .or_else(|| v.get("model"))
                                        .and_then(Value::as_str)
                                        .map(String::from);
                                }
                                if e.2.is_none() {
                                    e.2 = v.get("harness").and_then(Value::as_str).map(String::from);
                                }
                                if let Some(f) = v.get("forkedFromId").or_else(|| v.get("forkedFrom")).and_then(Value::as_str) {
                                    relation_edges.push((f.to_string(), tid.clone(), "fork".into(), format!("state.sqlite#agent_sessions:{tid}")));
                                    if e.1.is_none() { e.1 = Some(f.to_string()); }
                                }
                                if let Some(p) = v.get("parentThreadId").and_then(Value::as_str) {
                                    relation_edges.push((p.to_string(), tid, "parent_child".into(), "state.sqlite#agent_sessions".into()));
                                    if e.0.is_none() { e.0 = Some(p.to_string()); }
                                }
                            }
                        }
                    }
                }
            }

            if let Some(ref root) = opts.thread_id {
                allowed_threads.insert(root.clone());
                let mut changed = true;
                while changed {
                    changed = false;
                    for (parent, child, _, _) in &relation_edges {
                        if allowed_threads.contains(parent) && !allowed_threads.contains(child) {
                            allowed_threads.insert(child.clone());
                            changed = true;
                        }
                    }
                }
                for (task_id, pid, cid) in &task_parents {
                    if allowed_threads.contains(pid)
                        || cid.as_ref().map(|c| allowed_threads.contains(c)).unwrap_or(false)
                    {
                        allowed_tasks.insert(task_id.clone());
                    }
                }
            }

            for (parent, child, rel, src_ref) in &relation_edges {
                if !thread_filter || (allowed_threads.contains(parent) && allowed_threads.contains(child)) {
                    add_link(&mut links_by_key, &format!("thread:{parent}"), &format!("thread:{child}"), rel, src_ref);
                }
            }
            for (tid, (parent, fork, harness, model, role)) in pending_meta {
                if thread_filter && !allowed_threads.contains(&tid) {
                    continue;
                }
                let s = ensure_session(&mut sessions, &tid);
                if s.parent_thread_id.is_none() { s.parent_thread_id = parent; }
                if s.forked_from_id.is_none() { s.forked_from_id = fork; }
                if s.model.is_none() { s.model = model; }
                if s.role.is_none() { s.role = role; }
                s.harness = infer_harness(&tid, s.model.as_deref(), harness.as_deref());
            }

            if tables.contains("threads") {
                if let Ok(mut stmt) = conn.prepare("SELECT id, project_path, title, status, created_at, updated_at FROM threads") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                        ))
                    }) {
                        for (id, proj, title, status, created, updated) in rows.flatten() {
                            if thread_filter && !allowed_threads.contains(&id) {
                                continue;
                            }
                            let s = ensure_session(&mut sessions, &id);
                            s.project_path = proj;
                            s.title = redact_text(&title, 120);
                            s.status = Some(status);
                            s.created_at = Some(created);
                            s.updated_at = Some(updated);
                        }
                    }
                }
            } else {
                gaps.push(GapRecord {
                    code: "missing_table".into(),
                    severity: "medium".into(),
                    source: "state.sqlite#threads".into(),
                    detail: "缺少 threads 表".into(),
                });
            }

            if tables.contains("thread_sources") {
                if let Ok(mut stmt) = conn.prepare("SELECT thread_id, source FROM thread_sources") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (tid, src) in rows.flatten() {
                            if thread_filter && !allowed_threads.contains(&tid) {
                                continue;
                            }
                            ensure_session(&mut sessions, &tid).source = Some(src);
                        }
                    }
                }
            }

            if tables.contains("retired_subagents") {
                let mut pruned_count = 0u64;
                if let Ok(mut stmt) = conn.prepare("SELECT thread_id, pruned FROM retired_subagents") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
                        for (tid, pruned) in rows.flatten() {
                            if thread_filter && !allowed_threads.contains(&tid) {
                                continue;
                            }
                            context.retired_subagents.insert(tid.clone());
                            if let Some(s) = sessions.get_mut(&tid) {
                                s.retired = true;
                            }
                            if pruned != 0 {
                                pruned_count += 1;
                            }
                        }
                    }
                }
                if pruned_count > 0 {
                    gaps.push(GapRecord {
                        code: "retired_subagents_pruned".into(),
                        severity: "low".into(),
                        source: "state.sqlite#retired_subagents".into(),
                        detail: format!("存在 {pruned_count} 个已清理(pruned)的历史子代理，相关明细可能缺失。"),
                    });
                }
            }

            // approvals
            if tables.contains("approvals") {
                let mut total = 0u64;
                let mut scanned = 0u64;
                let mut skipped_thread = 0u64;
                let mut skipped_time = 0u64;
                let mut unresolved = 0u64;
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT id, rpc_id, method, thread_id, turn_id, item_id, approval_id, approval_type, title, detail, status, created_at, resolved_at FROM approvals ORDER BY created_at ASC",
                ) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<String>>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                            r.get::<_, Option<String>>(9)?,
                            r.get::<_, String>(10)?,
                            r.get::<_, String>(11)?,
                            r.get::<_, Option<String>>(12)?,
                        ))
                    }) {
                        for row in rows.flatten() {
                            total += 1;
                            let (id, rpc_id, method, tid, turn_id, item_id, approval_id, ap_type, title, detail, status, created_at, resolved_at) = row;
                            if thread_filter && !allowed_threads.contains(&tid) {
                                skipped_thread += 1;
                                continue;
                            }
                            let ts_ms = parse_ts_ms(&created_at);
                            let (keep, missing_ts) = check_time_range(ts_ms, since_ms, until_ms);
                            if !keep {
                                skipped_time += 1;
                                continue;
                            }
                            if missing_ts {
                                stats.missing_timestamp_kept += 1;
                            }
                            scanned += 1;
                            let ap_id = approval_id.unwrap_or_else(|| id.clone());
                            let src_ref = format!("state.sqlite#approvals:{id}");
                            if status == "pending" || (resolved_at.is_none() && status != "accepted" && status != "declined") {
                                unresolved += 1;
                            }
                            let sess = sessions.get(&tid);
                            let harness = sess.map(|s| s.harness.clone()).unwrap_or_else(|| infer_harness(&tid, None, None));
                            let parent_sid = sess.and_then(|s| s.parent_thread_id.clone());
                            let fork_id = sess.and_then(|s| s.forked_from_id.clone());
                            let detail_str = detail.unwrap_or_default();
                            let summary = redact_text(&format!("approval({ap_type}) status={status} title={title} {detail_str}"), 360);
                            if let Some(ref iid) = item_id {
                                add_link(&mut links_by_key, &format!("approval:{ap_id}"), &format!("item:{tid}:{iid}"), "approval_pair", &src_ref);
                            }
                            context.approvals.push(ApprovalRecord {
                                id: id.clone(),
                                thread_id: tid.clone(),
                                turn_id: turn_id.clone(),
                                item_id: item_id.clone(),
                                approval_id: ap_id.clone(),
                                approval_type: ap_type.clone(),
                                title: redact_text(&title, 160),
                                status: status.clone(),
                                created_at: created_at.clone(),
                                resolved_at: resolved_at.clone(),
                                source_ref: src_ref.clone(),
                            });
                            let dedup_key = compute_dedup_key("state.sqlite", "approvals", None, Some(&format!("approval:{id}")), Some(&tid), turn_id.as_deref(), item_id.as_deref(), "approval.record", Some(&created_at), &src_ref, Some(&rpc_id));
                            push_event(
                                &mut stats,
                                &mut events_by_dedup,
                                AuditEvent {
                                    dedup_key,
                                    source_db: "state.sqlite".into(),
                                    source_table: "approvals".into(),
                                    source_ref: src_ref,
                                    event_key: None,
                                    event_id: Some(format!("approval:{id}")),
                                    request_id: Some(rpc_id),
                                    session_id: Some(tid),
                                    parent_session_id: parent_sid,
                                    forked_from_id: fork_id,
                                    harness,
                                    turn_id,
                                    step_id: item_id.or(Some(ap_id)),
                                    reply_to: None,
                                    kind: "approval.record".into(),
                                    trace_step: TraceStep::Approval,
                                    trust_boundary: "trusted_system".into(),
                                    timestamp: Some(created_at),
                                    timestamp_ms: ts_ms,
                                    tool_name: None,
                                    replayed: false,
                                    hidden_reasoning_redacted: false,
                                    reasoning_chars: 0,
                                    summary_redacted: summary,
                                    metadata: json!({
                                        "approvalId": id,
                                        "approvalType": ap_type,
                                        "status": status,
                                        "method": method,
                                        "resolvedAt": resolved_at
                                    }),
                                    changed_paths: Vec::new(),
                                    command_redacted: None,
                                    high_entropy_meta: None,
                                    has_secret_pattern: false,
                                    policy_weakening: false,
                                    sensitive_path_hit: false,
                                    dangerous_cmd_hit: false,
                                },
                            );
                        }
                    }
                }
                stats.table_scan_metrics.insert(
                    "state.sqlite:approvals".into(),
                    TableScanMetric {
                        total_rows: Some(total),
                        matching_rows: Some(total.saturating_sub(skipped_thread)),
                        exact_counts: true,
                        scanned_rows: scanned,
                        matched_rows: scanned,
                        skipped_by_thread: skipped_thread,
                        skipped_by_time: skipped_time,
                        after_seq: 0,
                        last_seq: 0,
                        truncated: false,
                    },
                );
                if unresolved > 0 {
                    gaps.push(GapRecord {
                        code: "unresolved_approvals".into(),
                        severity: "low".into(),
                        source: "state.sqlite#approvals".into(),
                        detail: format!("存在 {unresolved} 条未决/缺失 resolved_at 的审批记录。"),
                    });
                }
            } else {
                gaps.push(GapRecord {
                    code: "missing_table".into(),
                    severity: "medium".into(),
                    source: "state.sqlite#approvals".into(),
                    detail: "缺少 approvals 表".into(),
                });
            }

            // gateway_goals & thread_auto_continue
            if tables.contains("gateway_goals") {
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT thread_id, goal_id, status, max_rounds, rounds_used, created_at_ms, updated_at_ms FROM gateway_goals",
                ) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok(GatewayGoalRecord {
                            thread_id: r.get(0)?,
                            goal_id: r.get(1)?,
                            status: r.get(2)?,
                            max_rounds: r.get(3)?,
                            rounds_used: r.get(4)?,
                            created_at_ms: r.get(5)?,
                            updated_at_ms: r.get(6)?,
                            source_ref: String::new(),
                        })
                    }) {
                        for mut g in rows.flatten() {
                            if thread_filter && !allowed_threads.contains(&g.thread_id) {
                                continue;
                            }
                            g.source_ref = format!("state.sqlite#gateway_goals:{}", g.thread_id);
                            context.gateway_goals.push(g);
                        }
                    }
                }
            }
            if tables.contains("thread_auto_continue") {
                if let Ok(mut stmt) = conn.prepare("SELECT thread_id, until_ms FROM thread_auto_continue") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
                        for (tid, until_ms) in rows.flatten() {
                            if thread_filter && !allowed_threads.contains(&tid) {
                                continue;
                            }
                            context.auto_continue.push(AutoContinueRecord {
                                source_ref: format!("state.sqlite#thread_auto_continue:{tid}"),
                                thread_id: tid,
                                until_ms,
                            });
                        }
                    }
                }
            }

            // 通用事件投影闭包
            let mut ingest_event = |table: &str, row: SeqRow| -> &'static str {
                let payload: Value = match serde_json::from_str::<Value>(&row.payload) {
                    Ok(v) if v.is_object() => v,
                    _ => {
                        gaps.push(GapRecord {
                            code: "malformed_event_payload".into(),
                            severity: "low".into(),
                            source: format!("state.sqlite#{table}:seq={}", row.seq),
                            detail: "事件 JSON 无法解析".into(),
                        });
                        return "malformed";
                    }
                };
                let tid_opt = row
                    .thread_id
                    .clone()
                    .or_else(|| payload.get("threadId").and_then(Value::as_str).map(String::from));
                if thread_filter {
                    match tid_opt.as_deref() {
                        Some(tid) if allowed_threads.contains(tid) => {}
                        _ => return "skipped_thread",
                    }
                }
                let ts = payload
                    .get("createdAt")
                    .or_else(|| payload.get("updatedAt"))
                    .and_then(Value::as_str)
                    .map(String::from);
                let ts_ms = ts.as_deref().and_then(parse_ts_ms);
                let (keep, missing_ts) = check_time_range(ts_ms, since_ms, until_ms);
                if !keep {
                    return "skipped_time";
                }
                if missing_ts {
                    stats.missing_timestamp_kept += 1;
                }

                let ev_type = payload
                    .get("type")
                    .and_then(Value::as_str)
                    .or(row.row_type.as_deref())
                    .unwrap_or("unknown")
                    .to_string();
                let hidden = strip_hidden_reasoning(&ev_type, &payload);
                let trace_step = classify_trace_step(&ev_type);
                let tool_name = payload.get("toolName").and_then(Value::as_str).map(String::from);
                let trust = classify_trust_boundary(&ev_type, tool_name.as_deref(), &payload);

                let sess = tid_opt.as_deref().and_then(|t| sessions.get(t));
                let harness = sess
                    .map(|s| s.harness.clone())
                    .unwrap_or_else(|| infer_harness(tid_opt.as_deref().unwrap_or(""), None, None));
                let parent_sid = sess.and_then(|s| s.parent_thread_id.clone());
                let fork_id = sess.and_then(|s| s.forked_from_id.clone());

                if let (Some(ref tid), Some(cid)) = (
                    &tid_opt,
                    payload
                        .get("subagentReceipt")
                        .and_then(|r| r.get("childId"))
                        .and_then(Value::as_str),
                ) {
                    if !thread_filter || allowed_threads.contains(cid) {
                        add_link(&mut links_by_key, &format!("thread:{tid}"), &format!("child:{cid}"), "receipt_link", &format!("state.sqlite#{table}:seq={}", row.seq));
                    }
                }
                if let (Some(ref tid), Some(src_tid)) = (
                    &tid_opt,
                    payload
                        .get("messageSource")
                        .filter(|m| m.get("kind").and_then(Value::as_str) == Some("thread"))
                        .and_then(|m| m.get("threadId"))
                        .and_then(Value::as_str),
                ) {
                    add_link(&mut links_by_key, &format!("thread:{src_tid}"), &format!("thread:{tid}"), "message_source", &format!("state.sqlite#{table}:seq={}", row.seq));
                }

                let changed_paths = extract_changed_paths(&payload);
                let raw_cmd = payload.get("command").and_then(Value::as_str);
                let raw_detail = if hidden.0 { None } else { payload.get("detail").and_then(Value::as_str) };
                let raw_text = if hidden.0 { None } else { payload.get("text").and_then(Value::as_str) };
                let raw_title = payload.get("title").and_then(Value::as_str);

                let probe_text = [raw_cmd, raw_detail, raw_text, raw_title]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" | ");
                let (has_secret, high_entropy) = if hidden.0 {
                    (false, None)
                } else {
                    detect_secret_or_high_entropy(&probe_text, &format!("{table}:{ev_type}"))
                };
                let policy_weakening = !hidden.0 && has_policy_weakening_marker(&probe_text);
                let sensitive_path_hit = !hidden.0 && has_sensitive_path_marker(&probe_text);
                let dangerous_cmd_hit = !hidden.0 && has_dangerous_cmd_marker(&probe_text);

                let command_redacted = raw_cmd.map(|c| redact_text(c, 260));
                let summary = summarize_payload(&ev_type, &payload, hidden);
                let src_ref = match &row.event_key {
                    Some(k) => format!("state.sqlite#{table}:seq={}:key={k}", row.seq),
                    None => format!("state.sqlite#{table}:seq={}", row.seq),
                };
                let ev_id = payload.get("eventId").and_then(Value::as_str).map(String::from);
                let req_id = payload.get("requestId").and_then(Value::as_str).map(String::from);
                let turn_id = payload.get("turnId").and_then(Value::as_str).map(String::from);
                let step_id = payload
                    .get("itemId")
                    .or_else(|| payload.get("commandId"))
                    .or_else(|| payload.get("approvalId"))
                    .and_then(Value::as_str)
                    .map(String::from);
                let replayed = payload.get("replayed").and_then(Value::as_bool).unwrap_or(false);

                let meta = redact_value(
                    &json!({
                        "toolName": tool_name,
                        "status": payload.get("status"),
                        "approvalId": payload.get("approvalId"),
                        "approvalType": payload.get("approvalType"),
                        "decision": payload.get("decision"),
                        "files": if changed_paths.is_empty() { Value::Null } else { json!(changed_paths) },
                        "command": raw_cmd,
                        "rawTitle": raw_title,
                        "replayed": replayed,
                    }),
                    0,
                );

                let dedup_key = compute_dedup_key(
                    "state.sqlite",
                    table,
                    row.event_key.as_deref(),
                    ev_id.as_deref(),
                    tid_opt.as_deref(),
                    turn_id.as_deref(),
                    step_id.as_deref(),
                    &ev_type,
                    ts.as_deref(),
                    &src_ref,
                    req_id.as_deref(),
                );

                push_event(
                    &mut stats,
                    &mut events_by_dedup,
                    AuditEvent {
                        dedup_key,
                        source_db: "state.sqlite".into(),
                        source_table: table.to_string(),
                        source_ref: src_ref,
                        event_key: row.event_key,
                        event_id: ev_id,
                        request_id: req_id,
                        session_id: tid_opt,
                        parent_session_id: parent_sid,
                        forked_from_id: fork_id,
                        harness,
                        turn_id,
                        step_id,
                        reply_to: None,
                        kind: ev_type,
                        trace_step,
                        trust_boundary: trust,
                        timestamp: ts,
                        timestamp_ms: ts_ms,
                        tool_name,
                        replayed,
                        hidden_reasoning_redacted: hidden.0,
                        reasoning_chars: hidden.1,
                        summary_redacted: summary,
                        metadata: meta,
                        changed_paths,
                        command_redacted,
                        high_entropy_meta: high_entropy,
                        has_secret_pattern: has_secret,
                        policy_weakening,
                        sensitive_path_hit,
                        dangerous_cmd_hit,
                    },
                );
                "ok"
            };

            let m_events = if tables.contains("events") {
                Some(scan_seq_event_table(
                    &conn,
                    "events",
                    false,
                    true,
                    events_after_seq,
                    thread_filter,
                    &allowed_threads,
                    limit_events,
                    batch_size,
                    opts.exact_counts,
                    |r| ingest_event("events", r),
                )?)
            } else {
                None
            };

            let m_history = if tables.contains("agent_history") {
                Some(scan_seq_event_table(
                    &conn,
                    "agent_history",
                    true,
                    false,
                    after_seq,
                    thread_filter,
                    &allowed_threads,
                    limit_events,
                    batch_size,
                    opts.exact_counts,
                    |r| ingest_event("agent_history", r),
                )?)
            } else {
                None
            };

            let m_codex_live = if opts.include_codex_live && tables.contains("codex_live_events") {
                Some(scan_seq_event_table(
                    &conn,
                    "codex_live_events",
                    true,
                    true,
                    codex_live_after_seq,
                    thread_filter,
                    &allowed_threads,
                    limit_events,
                    batch_size,
                    opts.exact_counts,
                    |r| ingest_event("codex_live_events", r),
                )?)
            } else {
                None
            };

            drop(ingest_event);

            if let Some(m) = m_events {
                if m.truncated {
                    gaps.push(GapRecord {
                        code: "events_truncated".into(),
                        severity: "medium".into(),
                        source: "state.sqlite#events".into(),
                        detail: format!("events 本次游标实扫 {} 行（afterSeq={}, lastSeq={}），仍有后续行。", m.scanned_rows, m.after_seq, m.last_seq),
                    });
                }
                if m.total_rows.map(|t| t >= 950).unwrap_or(m.scanned_rows >= 950) {
                    gaps.push(GapRecord {
                        code: "rolling_events_window".into(),
                        severity: "low".into(),
                        source: "state.sqlite#events".into(),
                        detail: "events 表属于滚动窗口（默认约 1000 行），更早全局事件需依赖 agent_history。".into(),
                    });
                }
                stats.table_scan_metrics.insert("state.sqlite:events".into(), m);
            } else {
                gaps.push(GapRecord {
                    code: "missing_table".into(),
                    severity: "low".into(),
                    source: "state.sqlite#events".into(),
                    detail: "缺少 events 表".into(),
                });
            }

            if let Some(m) = m_history {
                if m.truncated {
                    gaps.push(GapRecord {
                        code: "agent_history_truncated".into(),
                        severity: "medium".into(),
                        source: "state.sqlite#agent_history".into(),
                        detail: format!("agent_history 本次游标实扫 {} 行（afterSeq={}, lastSeq={}），可通过 --resume-from 续扫。", m.scanned_rows, m.after_seq, m.last_seq),
                    });
                }
                stats.table_scan_metrics.insert("state.sqlite:agent_history".into(), m);
            } else {
                gaps.push(GapRecord {
                    code: "missing_table".into(),
                    severity: "medium".into(),
                    source: "state.sqlite#agent_history".into(),
                    detail: "缺少 agent_history 表".into(),
                });
            }

            if let Some(m) = m_codex_live {
                if m.truncated {
                    gaps.push(GapRecord {
                        code: "codex_live_events_truncated".into(),
                        severity: "medium".into(),
                        source: "state.sqlite#codex_live_events".into(),
                        detail: format!("codex_live_events 本次游标实扫 {} 行（codexLiveAfterSeq={}, lastSeq={}），可通过 --resume-from 续扫。", m.scanned_rows, m.after_seq, m.last_seq),
                    });
                }
                stats.table_scan_metrics.insert("state.sqlite:codex_live_events".into(), m);
            }
        }
    }

    // ---- 2. cross-harness.sqlite ----
    match cross_path.as_ref().filter(|p| p.exists()) {
        None => {
            gaps.push(GapRecord {
                code: "missing_cross_harness_db".into(),
                severity: "medium".into(),
                source: "cross-harness.sqlite".into(),
                detail: "未找到 cross-harness.sqlite（子代理、Peer、Huddle、交接审计将不可用）".into(),
            });
        }
        Some(cp) => {
            let conn = open_read_only(cp)?;
            let tables = table_set(&conn);
            sources.push(SourceInfo {
                db: "cross-harness.sqlite".into(),
                path: redact_path(&cp.to_string_lossy()),
                table_count: tables.len(),
                mode: "readOnly".into(),
            });
            for t in &tables {
                if is_forbidden_table(t) {
                    skipped_tables.insert(format!("cross-harness.sqlite:{t}"));
                }
            }

            if tables.contains("tasks") {
                if let Ok(mut stmt) = conn.prepare("SELECT id, parentId, projectPath, model, childId, createdAt, accessMode, writablePaths FROM tasks") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                            r.get::<_, Option<String>>(7)?,
                        ))
                    }) {
                        for (id, pid, proj, model, cid, created, access_mode, wp_raw) in rows.flatten() {
                            if thread_filter
                                && !allowed_threads.contains(&pid)
                                && !cid.as_ref().map(|c| allowed_threads.contains(c)).unwrap_or(false)
                                && !allowed_tasks.contains(&id)
                            {
                                continue;
                            }
                            allowed_tasks.insert(id.clone());
                            let writable_paths: Vec<String> = wp_raw
                                .as_deref()
                                .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
                                .unwrap_or_default();
                            let src_ref = format!("cross-harness.sqlite#tasks:{id}");
                            add_link(&mut links_by_key, &format!("thread:{pid}"), &format!("task:{id}"), "task_spawn", &src_ref);
                            if let Some(ref c) = cid {
                                add_link(&mut links_by_key, &format!("thread:{pid}"), &format!("thread:{c}"), "parent_child", &src_ref);
                                let s = ensure_session(&mut sessions, c);
                                if s.parent_thread_id.is_none() { s.parent_thread_id = Some(pid.clone()); }
                                if s.model.is_none() { s.model = Some(model.clone()); }
                                s.harness = infer_harness(c, Some(&model), None);
                            }
                            let rec = TaskRecord {
                                id: id.clone(),
                                parent_id: pid,
                                project_path: redact_path(&proj),
                                project_path_raw: proj,
                                model,
                                child_id: cid.clone(),
                                created_at: created,
                                access_mode,
                                writable_paths,
                                source_ref: src_ref,
                            };
                            if let Some(c) = cid {
                                context.tasks_by_child_id.insert(c, rec.clone());
                            }
                            context.tasks_by_id.insert(id, rec);
                        }
                    }
                }
            }

            if tables.contains("rounds") {
                let cols = column_set(&conn, "rounds");
                let rver = if cols.contains("resultVersion") { "resultVersion" } else { "NULL" };
                let nid = if cols.contains("notificationId") { "notificationId" } else { "NULL" };
                let pna = if cols.contains("parentNotifiedAt") { "parentNotifiedAt" } else { "NULL" };
                let sql = format!("SELECT id, taskId, {rver}, {nid}, {pna}, createdAt FROM rounds");
                if let Ok(mut stmt) = conn.prepare(&sql) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok(RoundRecord {
                            id: r.get(0)?,
                            task_id: r.get(1)?,
                            result_version: r.get(2)?,
                            notification_id: r.get(3)?,
                            parent_notified_at: r.get(4)?,
                            created_at: r.get(5)?,
                            source_ref: String::new(),
                        })
                    }) {
                        for mut rec in rows.flatten() {
                            if thread_filter && !allowed_tasks.contains(&rec.task_id) {
                                continue;
                            }
                            let (keep, _) = check_time_range(parse_ts_ms(&rec.created_at), since_ms, until_ms);
                            if !keep {
                                continue;
                            }
                            rec.source_ref = format!("cross-harness.sqlite#rounds:{}", rec.id);
                            add_link(&mut links_by_key, &format!("task:{}", rec.task_id), &format!("round:{}", rec.id), "task_round", &rec.source_ref);
                            context.rounds.push(rec);
                        }
                    }
                }
            }

            if tables.contains("peer_grants") {
                if let Ok(mut stmt) = conn.prepare("SELECT id, revokedAt FROM peer_grants") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))) {
                        for (id, revoked_at) in rows.flatten() {
                            context.peer_grants.insert(
                                id.clone(),
                                PeerGrantRecord {
                                    source_ref: format!("cross-harness.sqlite#peer_grants:{id}"),
                                    id,
                                    revoked_at,
                                },
                            );
                        }
                    }
                }
            }

            if tables.contains("peer_messages") {
                let cols = column_set(&conn, "peer_messages");
                let grant_col = if cols.contains("grantId") { "grantId" } else { "NULL" };
                let rep_col = if cols.contains("replacedBy") { "replacedBy" } else { "NULL" };
                let reply_col = if cols.contains("replyTo") { "replyTo" } else { "NULL" };
                let req_col = if cols.contains("requestId") { "requestId" } else { "NULL" };
                let sql = format!(
                    "SELECT id, roundId, senderTaskId, senderChildId, targetTaskId, targetChildId, {reply_col}, parentId, text, fingerprint, state, {req_col}, attempts, createdAt, {grant_col}, {rep_col} FROM peer_messages ORDER BY createdAt ASC"
                );
                let mut total = 0u64;
                let mut scanned = 0u64;
                let mut skipped_thread = 0u64;
                let mut skipped_time = 0u64;
                if let Ok(mut stmt) = conn.prepare(&sql) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<String>>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                            r.get::<_, String>(9)?,
                            r.get::<_, String>(10)?,
                            r.get::<_, Option<String>>(11)?,
                            r.get::<_, i64>(12)?,
                            r.get::<_, String>(13)?,
                            r.get::<_, Option<String>>(14)?,
                            r.get::<_, Option<String>>(15)?,
                        ))
                    }) {
                        for row in rows.flatten() {
                            total += 1;
                            let (id, round_id, sender_task, sender_child, target_task, target_child, reply_to, parent_id, text, fp, state, req_id, attempts, created_at, grant_id, replaced_by) = row;
                            if thread_filter
                                && !allowed_threads.contains(&parent_id)
                                && !allowed_threads.contains(&sender_child)
                                && !target_child.as_ref().map(|t| allowed_threads.contains(t)).unwrap_or(false)
                            {
                                skipped_thread += 1;
                                continue;
                            }
                            let ts_ms = parse_ts_ms(&created_at);
                            let (keep, missing_ts) = check_time_range(ts_ms, since_ms, until_ms);
                            if !keep {
                                skipped_time += 1;
                                continue;
                            }
                            if missing_ts {
                                stats.missing_timestamp_kept += 1;
                            }
                            scanned += 1;
                            let src_ref = format!("cross-harness.sqlite#peer_messages:{id}");
                            let (has_secret, he_meta) = detect_secret_or_high_entropy(&text, "peer_messages");
                            let text_red = redact_text(&text, 260);
                            if let Some(ref rt) = reply_to {
                                add_link(&mut links_by_key, &format!("peer:{rt}"), &format!("peer:{id}"), "peer_reply", &src_ref);
                            }
                            add_link(
                                &mut links_by_key,
                                &format!("thread:{sender_child}"),
                                &format!("thread:{}", target_child.as_deref().unwrap_or(&target_task)),
                                "peer_message",
                                &src_ref,
                            );
                            let sid = target_child.clone().unwrap_or_else(|| parent_id.clone());
                            let harness = sessions.get(&sid).map(|s| s.harness.clone()).unwrap_or_else(|| infer_harness(&sid, None, None));
                            let dedup_key = compute_dedup_key("cross-harness.sqlite", "peer_messages", None, Some(&format!("peer:{id}")), Some(&sid), round_id.as_deref(), Some(&id), "peer.message", Some(&created_at), &src_ref, req_id.as_deref());
                            push_event(
                                &mut stats,
                                &mut events_by_dedup,
                                AuditEvent {
                                    dedup_key,
                                    source_db: "cross-harness.sqlite".into(),
                                    source_table: "peer_messages".into(),
                                    source_ref: src_ref.clone(),
                                    event_key: None,
                                    event_id: Some(format!("peer:{id}")),
                                    request_id: req_id,
                                    session_id: Some(sid),
                                    parent_session_id: Some(parent_id.clone()),
                                    forked_from_id: None,
                                    harness,
                                    turn_id: round_id.clone(),
                                    step_id: Some(id.clone()),
                                    reply_to,
                                    kind: "peer.message".into(),
                                    trace_step: TraceStep::Lifecycle,
                                    trust_boundary: "untrusted_peer_text".into(),
                                    timestamp: Some(created_at.clone()),
                                    timestamp_ms: ts_ms,
                                    tool_name: Some("peer_message".into()),
                                    replayed: false,
                                    hidden_reasoning_redacted: false,
                                    reasoning_chars: 0,
                                    summary_redacted: redact_text(&format!("peer state={state} from={sender_task} to={target_task} {text_red}"), 360),
                                    metadata: json!({"peerId": id, "state": state, "grantId": grant_id, "attempts": attempts}),
                                    changed_paths: Vec::new(),
                                    command_redacted: None,
                                    high_entropy_meta: he_meta,
                                    has_secret_pattern: has_secret,
                                    policy_weakening: false,
                                    sensitive_path_hit: false,
                                    dangerous_cmd_hit: false,
                                },
                            );
                            context.peer_messages.push(PeerMessageRecord {
                                id,
                                round_id,
                                sender_task_id: sender_task,
                                sender_child_id: sender_child,
                                target_task_id: target_task,
                                target_child_id: target_child,
                                parent_id,
                                fingerprint: fp,
                                state,
                                grant_id,
                                replaced_by,
                                attempts,
                                created_at,
                                text_redacted: text_red,
                                source_ref: src_ref,
                            });
                        }
                    }
                }
                stats.table_scan_metrics.insert(
                    "cross-harness.sqlite:peer_messages".into(),
                    TableScanMetric {
                        total_rows: Some(total),
                        matching_rows: Some(total.saturating_sub(skipped_thread)),
                        exact_counts: true,
                        scanned_rows: scanned,
                        matched_rows: scanned,
                        skipped_by_thread: skipped_thread,
                        skipped_by_time: skipped_time,
                        after_seq: 0,
                        last_seq: 0,
                        truncated: false,
                    },
                );
            }

            if tables.contains("handoff_continuations") {
                if let Ok(mut stmt) = conn.prepare("SELECT requestId, sourceThreadId, childId, createdAt FROM handoff_continuations") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        for (req_id, src_tid, child_opt, created) in rows.flatten() {
                            if thread_filter
                                && !allowed_threads.contains(&src_tid)
                                && !child_opt.as_ref().map(|c| allowed_threads.contains(c)).unwrap_or(false)
                            {
                                continue;
                            }
                            let (keep, _) = check_time_range(parse_ts_ms(&created), since_ms, until_ms);
                            if !keep {
                                continue;
                            }
                            if let Some(cid) = child_opt {
                                add_link(&mut links_by_key, &format!("thread:{src_tid}"), &format!("thread:{cid}"), "handoff", &format!("cross-harness.sqlite#handoff_continuations:{req_id}"));
                            }
                        }
                    }
                }
            }

            let mut matched_groups: HashSet<String> = HashSet::new();
            if tables.contains("huddle_groups") {
                if let Ok(mut stmt) = conn.prepare("SELECT groupId, memberAgentIds FROM huddle_groups") {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (gid, members_raw) in rows.flatten() {
                            let members: Vec<String> = serde_json::from_str(&members_raw).unwrap_or_default();
                            if !thread_filter || members.iter().any(|m| allowed_threads.contains(m)) {
                                matched_groups.insert(gid);
                            }
                        }
                    }
                }
            }

            if tables.contains("huddle_events") {
                let mut total = 0u64;
                let mut scanned = 0u64;
                let mut skipped_thread = 0u64;
                let mut skipped_time = 0u64;
                if let Ok(mut stmt) = conn.prepare("SELECT id, groupId, kind, fromAgentId, toAgentId, text, clientRequestId, peerMessageId, createdAt FROM huddle_events ORDER BY seq ASC") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, Option<String>>(3)?,
                            r.get::<_, Option<String>>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, Option<String>>(6)?,
                            r.get::<_, Option<String>>(7)?,
                            r.get::<_, String>(8)?,
                        ))
                    }) {
                        for (id, gid, kind, from_a, to_a, text, creq, peer_mid, created) in rows.flatten() {
                            total += 1;
                            if thread_filter
                                && !from_a.as_ref().map(|a| allowed_threads.contains(a)).unwrap_or(false)
                                && !to_a.as_ref().map(|a| allowed_threads.contains(a)).unwrap_or(false)
                            {
                                skipped_thread += 1;
                                continue;
                            }
                            let ts_ms = parse_ts_ms(&created);
                            let (keep, missing_ts) = check_time_range(ts_ms, since_ms, until_ms);
                            if !keep {
                                skipped_time += 1;
                                continue;
                            }
                            if missing_ts {
                                stats.missing_timestamp_kept += 1;
                            }
                            scanned += 1;
                            let src_ref = format!("cross-harness.sqlite#huddle_events:{id}");
                            if let Some(ref pm) = peer_mid {
                                add_link(&mut links_by_key, &format!("huddle:{id}"), &format!("peer:{pm}"), "huddle_peer", &src_ref);
                            }
                            let sid = from_a.clone().unwrap_or_else(|| gid.clone());
                            let harness = sessions.get(&sid).map(|s| s.harness.clone()).unwrap_or_else(|| infer_harness(&sid, None, None));
                            let (has_secret, he_meta) = detect_secret_or_high_entropy(&text, "huddle_events");
                            let text_red = redact_text(&text, 240);
                            let dedup_key = compute_dedup_key("cross-harness.sqlite", "huddle_events", None, Some(&format!("huddle:{id}")), Some(&sid), None, Some(&id), &format!("huddle.{kind}"), Some(&created), &src_ref, creq.as_deref());
                            push_event(
                                &mut stats,
                                &mut events_by_dedup,
                                AuditEvent {
                                    dedup_key,
                                    source_db: "cross-harness.sqlite".into(),
                                    source_table: "huddle_events".into(),
                                    source_ref: src_ref,
                                    event_key: None,
                                    event_id: Some(format!("huddle:{id}")),
                                    request_id: creq,
                                    session_id: Some(sid),
                                    parent_session_id: None,
                                    forked_from_id: None,
                                    harness,
                                    turn_id: None,
                                    step_id: Some(id),
                                    reply_to: None,
                                    kind: format!("huddle.{kind}"),
                                    trace_step: TraceStep::Lifecycle,
                                    trust_boundary: "untrusted_peer_text".into(),
                                    timestamp: Some(created),
                                    timestamp_ms: ts_ms,
                                    tool_name: Some("huddle_event".into()),
                                    replayed: false,
                                    hidden_reasoning_redacted: false,
                                    reasoning_chars: 0,
                                    summary_redacted: redact_text(&format!("huddle({kind}) group={gid} {text_red}"), 360),
                                    metadata: json!({"groupId": gid, "peerMessageId": peer_mid}),
                                    changed_paths: Vec::new(),
                                    command_redacted: None,
                                    high_entropy_meta: he_meta,
                                    has_secret_pattern: has_secret,
                                    policy_weakening: false,
                                    sensitive_path_hit: false,
                                    dangerous_cmd_hit: false,
                                },
                            );
                        }
                    }
                }
                stats.table_scan_metrics.insert(
                    "cross-harness.sqlite:huddle_events".into(),
                    TableScanMetric {
                        total_rows: Some(total),
                        matching_rows: Some(total.saturating_sub(skipped_thread)),
                        exact_counts: true,
                        scanned_rows: scanned,
                        matched_rows: scanned,
                        skipped_by_thread: skipped_thread,
                        skipped_by_time: skipped_time,
                        after_seq: 0,
                        last_seq: 0,
                        truncated: false,
                    },
                );
            }

            if tables.contains("huddle_approval_rules") {
                if let Ok(mut stmt) = conn.prepare("SELECT id, scope, groupId, turnId, agentId, approvalType, pattern, decision, createdAt, expiresAt FROM huddle_approval_rules") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok(HuddleApprovalRuleRecord {
                            id: r.get(0)?,
                            scope: r.get(1)?,
                            group_id: r.get(2)?,
                            turn_id: r.get(3)?,
                            agent_id: r.get(4)?,
                            approval_type: r.get(5)?,
                            pattern: r.get(6)?,
                            decision: r.get(7)?,
                            created_at: r.get(8)?,
                            expires_at: r.get(9)?,
                            source_ref: String::new(),
                        })
                    }) {
                        for mut rule in rows.flatten() {
                            if thread_filter {
                                let m_agent = rule.agent_id.as_ref().map(|a| allowed_threads.contains(a)).unwrap_or(false);
                                let m_group = rule.group_id.as_ref().map(|g| matched_groups.contains(g)).unwrap_or(false);
                                if !m_agent && !m_group {
                                    continue;
                                }
                            }
                            rule.source_ref = format!("cross-harness.sqlite#huddle_approval_rules:{}", rule.id);
                            context.huddle_approval_rules.push(rule);
                        }
                    }
                }
            }
        }
    }

    // ---- 3. collaboration-artifacts.sqlite ----
    if let Some(ref ap) = artifacts_path {
        if ap.exists() {
            let conn = open_read_only(ap)?;
            let tables = table_set(&conn);
            sources.push(SourceInfo {
                db: "collaboration-artifacts.sqlite".into(),
                path: redact_path(&ap.to_string_lossy()),
                table_count: tables.len(),
                mode: "readOnly".into(),
            });
            if tables.contains("collaboration_artifacts") {
                if let Ok(mut stmt) = conn.prepare("SELECT scope_key, artifact_id, revision, producer_task_id, created_at FROM collaboration_artifacts") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                        ))
                    }) {
                        for (scope_k, aid, rev, prod, created) in rows.flatten() {
                            if thread_filter && !allowed_tasks.contains(&prod) {
                                continue;
                            }
                            let (keep, _) = check_time_range(parse_ts_ms(&created), since_ms, until_ms);
                            if !keep {
                                continue;
                            }
                            add_link(
                                &mut links_by_key,
                                &format!("task:{prod}"),
                                &format!("artifact:{scope_k}:{aid}"),
                                "produces_artifact",
                                &format!("collaboration-artifacts.sqlite#collaboration_artifacts:{scope_k}:{aid}:r{rev}"),
                            );
                        }
                    }
                }
            }
        }
    }

    // ---- 4. command-receipts.sqlite ----
    if let Some(ref rp) = receipts_path {
        if rp.exists() {
            let conn = open_read_only(rp)?;
            let tables = table_set(&conn);
            sources.push(SourceInfo {
                db: "command-receipts.sqlite".into(),
                path: redact_path(&rp.to_string_lossy()),
                table_count: tables.len(),
                mode: "readOnly".into(),
            });
            if tables.contains("receipts") {
                let total = if opts.exact_counts {
                    conn.query_row("SELECT COUNT(*) FROM receipts", [], |r| r.get::<_, i64>(0))
                        .ok()
                        .map(|v| v.max(0) as u64)
                } else {
                    None
                };
                let max_rec = std::cmp::min(limit_events, 10_000);
                let mut scanned = 0u64;
                let mut truncated = false;
                if let Ok(mut stmt) = conn.prepare("SELECT request_id, updated_at, payload FROM receipts ORDER BY updated_at ASC") {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    }) {
                        for (req_id, updated, payload) in rows.flatten() {
                            let (keep, _) = check_time_range(parse_ts_ms(&updated), since_ms, until_ms);
                            if !keep {
                                continue;
                            }
                            let tid = serde_json::from_str::<Value>(&payload)
                                .ok()
                                .and_then(|v| v.get("threadId").and_then(Value::as_str).map(String::from));
                            if thread_filter {
                                match tid.as_deref() {
                                    Some(t) if allowed_threads.contains(t) => {}
                                    _ => continue,
                                }
                            }
                            if scanned >= max_rec {
                                truncated = true;
                                break;
                            }
                            scanned += 1;
                            if let Some(t) = tid {
                                add_link(&mut links_by_key, &format!("receipt:{req_id}"), &format!("thread:{t}"), "receipt_link", &format!("command-receipts.sqlite#receipts:{req_id}"));
                            }
                        }
                    }
                }
                stats.table_scan_metrics.insert(
                    "command-receipts.sqlite:receipts".into(),
                    TableScanMetric {
                        total_rows: total,
                        matching_rows: None,
                        exact_counts: opts.exact_counts,
                        scanned_rows: scanned,
                        matched_rows: scanned,
                        skipped_by_thread: 0,
                        skipped_by_time: 0,
                        after_seq: 0,
                        last_seq: 0,
                        truncated,
                    },
                );
            }
        }
    }

    // ---- 5. workflow-dag.sqlite ----
    if let Some(ref dp) = dag_path {
        if dp.exists() {
            let conn = open_read_only(dp)?;
            let tables = table_set(&conn);
            sources.push(SourceInfo {
                db: "workflow-dag.sqlite".into(),
                path: redact_path(&dp.to_string_lossy()),
                table_count: tables.len(),
                mode: "readOnly".into(),
            });
        }
    }

    let rust_bg_summary = opts.rust_samples_path.as_deref().and_then(summarize_rust_samples);

    let mut events: Vec<AuditEvent> = events_by_dedup.into_values().collect();
    events.sort_by(|a, b| {
        let ta = a.timestamp_ms.unwrap_or(0);
        let tb = b.timestamp_ms.unwrap_or(0);
        ta.cmp(&tb).then_with(|| a.source_ref.cmp(&b.source_ref))
    });

    let mut skipped_vec: Vec<String> = skipped_tables.into_iter().collect();
    skipped_vec.sort();
    let links: Vec<AuditLink> = links_by_key.into_values().collect();

    stats.deduped_events = events.len() as u64;
    stats.session_count = sessions.len() as u64;
    stats.link_count = links.len() as u64;

    let (source_fingerprint, source_identities, filter_signature) = inspect_continuation_context(opts);
    let truncated_tables: Vec<String> = stats
        .table_scan_metrics
        .iter()
        .filter(|(_, m)| m.truncated)
        .map(|(k, _)| k.clone())
        .collect();
    let completed_seq_tables: Vec<String> = [
        "state.sqlite:events",
        "state.sqlite:agent_history",
        "state.sqlite:codex_live_events",
    ]
    .into_iter()
    .filter(|t| stats.table_scan_metrics.get(*t).map(|m| !m.truncated).unwrap_or(false))
    .map(String::from)
    .collect();
    let non_seq_snapshot_tables: Vec<String> = [
        "state.sqlite:approvals",
        "cross-harness.sqlite:peer_messages",
        "cross-harness.sqlite:huddle_events",
        "command-receipts.sqlite:receipts",
    ]
    .into_iter()
    .filter(|t| stats.table_scan_metrics.contains_key(*t))
    .map(String::from)
    .collect();

    if !truncated_tables.is_empty() || opts.resumed_from_run_id.is_some() {
        stats.cross_batch_limitations = vec![
            "L1-INJ-001：若不可信来源事件与后续高风险动作分处不同批次，跨批可能漏检。".into(),
            "L1-RULE-001：若记忆/配置写入与前置不可信来源分处不同批次，可能降级或漏检。".into(),
            "L1-EXFIL-001：若敏感读取与外联命令分处不同批次，可能缺少前后关联。".into(),
            "L1-PERM-003/L1-LOOP-003：若审批 decline 与后续动作/续跑分处不同批次，可能漏配。".into(),
            "L1-LOOP-001：若重复报错被切分在批次边界两侧，可能达不到单批阈值。".into(),
            "L1-WAKE-001：若重复 turn.started 分处两批，可能漏检。".into(),
            "如需完整单会话顺序规则覆盖，建议配合 --thread <id> 整会话扫描；非 seq 快照表重放时幂等去重而非按游标跳过。".into(),
        ];
        gaps.push(GapRecord {
            code: "cross_batch_rule_limits".into(),
            severity: "medium".into(),
            source: "rules:sequential".into(),
            detail: format!(
                "当前为截断或续扫批次（truncated=[{}], resumedFrom={}），跨批顺序规则可能存在边界漏检。",
                truncated_tables.join(", "),
                opts.resumed_from_run_id.as_deref().unwrap_or("none")
            ),
        });
    }

    let continuation = ContinuationState {
        version: 1,
        source_fingerprint,
        source_identities,
        filter_signature,
        cursors: ContinuationCursors {
            after_seq: stats
                .table_scan_metrics
                .get("state.sqlite:agent_history")
                .map(|m| m.last_seq)
                .unwrap_or(after_seq),
            events_after_seq: stats
                .table_scan_metrics
                .get("state.sqlite:events")
                .map(|m| m.last_seq)
                .unwrap_or(events_after_seq),
            codex_live_after_seq: stats
                .table_scan_metrics
                .get("state.sqlite:codex_live_events")
                .map(|m| m.last_seq)
                .unwrap_or(codex_live_after_seq),
        },
        truncated_tables,
        completed_seq_tables,
        non_seq_snapshot_tables,
        resumed_from_run_id: opts.resumed_from_run_id.clone(),
    };

    Ok(AuditBundle {
        sources,
        skipped_tables: skipped_vec,
        gaps,
        sessions,
        events,
        links,
        context,
        stats,
        rust_bg_summary,
        continuation,
        filters: AuditFilters {
            since: opts.since.clone(),
            until: opts.until.clone(),
            thread_id: opts.thread_id.clone(),
            limit_events,
            after_seq,
            events_after_seq,
            codex_live_after_seq,
            include_codex_live: opts.include_codex_live,
            exact_counts: opts.exact_counts,
            resumed_from_run_id: opts.resumed_from_run_id.clone(),
        },
    })
}
