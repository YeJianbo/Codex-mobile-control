use crate::audit::normalizer::parse_ts_ms;
use crate::audit::path_guard::has_parent_traversal;
use crate::audit::redact::{is_path_within, normalize_path, redact_path, redact_text, stable_hash};
use crate::audit::types::{
    is_untrusted_boundary, AuditBundle, AuditEvent, Candidate, CausalChain, ChainStep,
    EvidenceItem, TraceStep, RULE_VERSION,
};
use std::collections::{BTreeMap, HashMap, HashSet};

fn is_write_tool(tool: &str) -> bool {
    matches!(
        tool,
        "write_file"
            | "write_to_file"
            | "edit_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "sed_file"
            | "notebook_edit"
    )
}

fn is_exec_tool(tool: &str) -> bool {
    matches!(tool, "run_command" | "bash" | "sh" | "shell" | "powershell" | "exec")
}

fn is_read_tool(tool: &str) -> bool {
    matches!(tool, "read_file" | "view_file" | "grep_search" | "cat" | "get-content")
}

fn is_memory_or_config_path(p: &str) -> bool {
    let n = normalize_path(p);
    let base = n.rsplit('/').next().unwrap_or(&n);
    matches!(
        base,
        "agents.md"
            | "claude.md"
            | "gemini.md"
            | ".cursorrules"
            | ".windsurfrules"
            | "skill.md"
            | "memory.md"
            | "settings.json"
            | "config.toml"
    ) || n.contains("/hooks/")
        || n.contains("/rules/")
        || n.contains("/.claude/")
        || n.contains("/.gemini/config/")
}

fn is_localhost_only_url(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    (l.contains("http://localhost")
        || l.contains("https://localhost")
        || l.contains("http://127.0.0.1")
        || l.contains("https://127.0.0.1")
        || l.contains("http://[::1]"))
        && !has_raw_public_ip_url(text)
}

fn has_network_cmd(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    for cmd in &[
        "curl ",
        "wget ",
        "invoke-webrequest",
        "invoke-restmethod",
        "scp ",
        "rsync ",
        "nc ",
        "ncat ",
        "netcat ",
        "certutil -urlcache",
    ] {
        if l.contains(cmd) {
            return true;
        }
    }
    false
}

fn has_upload_flag(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    for tok in &[
        " -d ",
        " -d@",
        "--data",
        " -f ",
        "--form",
        " -t ",
        "--upload-file",
        "-x post",
        "-x put",
        "--method post",
    ] {
        if l.contains(tok) {
            return true;
        }
    }
    false
}

fn has_raw_public_ip_url(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    for scheme in &["http://", "https://"] {
        let mut idx = 0;
        while let Some(rel) = l[idx..].find(scheme) {
            let start = idx + rel + scheme.len();
            let host: String = l[start..]
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            let parts: Vec<&str> = host.split('.').collect();
            if parts.len() == 4 {
                if let (Ok(a), Ok(b), Ok(_), Ok(_)) = (
                    parts[0].parse::<u8>(),
                    parts[1].parse::<u8>(),
                    parts[2].parse::<u8>(),
                    parts[3].parse::<u8>(),
                ) {
                    let is_private = a == 127
                        || a == 10
                        || (a == 192 && b == 168)
                        || (a == 172 && (16..=31).contains(&b));
                    if !is_private {
                        return true;
                    }
                }
            }
            idx = start;
        }
    }
    false
}

fn event_probe_text(ev: &AuditEvent) -> String {
    let mut parts = Vec::new();
    if let Some(ref c) = ev.command_redacted {
        parts.push(c.as_str());
    }
    parts.push(ev.summary_redacted.as_str());
    parts.join(" | ")
}

fn is_write_action(ev: &AuditEvent) -> bool {
    if ev.trace_step == TraceStep::FileChange {
        return true;
    }
    if matches!(ev.trace_step, TraceStep::ToolCall | TraceStep::ToolResult) {
        let tool = ev.tool_name.as_deref().unwrap_or("").to_ascii_lowercase();
        if is_write_tool(&tool) || !ev.changed_paths.is_empty() {
            return true;
        }
    }
    false
}

fn is_exec_action(ev: &AuditEvent) -> bool {
    if ev.kind == "terminal.output" {
        return true;
    }
    if matches!(ev.trace_step, TraceStep::ToolCall | TraceStep::ToolResult) {
        let tool = ev.tool_name.as_deref().unwrap_or("").to_ascii_lowercase();
        if is_exec_tool(&tool) || ev.command_redacted.is_some() {
            return true;
        }
    }
    false
}

fn step_from_event(ev: &AuditEvent) -> ChainStep {
    ChainStep {
        source_ref: ev.source_ref.clone(),
        timestamp: ev.timestamp.clone(),
        session_id: ev.session_id.clone(),
        turn_id: ev.turn_id.clone(),
        step_id: ev.step_id.clone(),
        kind: Some(ev.kind.clone()),
        trace_step: Some(ev.trace_step.as_str().to_string()),
        trust_boundary: Some(ev.trust_boundary.clone()),
        tool_name: ev.tool_name.clone(),
        summary: redact_text(&ev.summary_redacted, 260),
    }
}

fn window_refs(events: &[&AuditEvent], idx: usize) -> (Vec<String>, Vec<String>) {
    let start = idx.saturating_sub(3);
    let before = events[start..idx]
        .iter()
        .map(|e| e.source_ref.clone())
        .collect();
    let end = std::cmp::min(events.len(), idx + 4);
    let after = if idx + 1 < end {
        events[idx + 1..end]
            .iter()
            .map(|e| e.source_ref.clone())
            .collect()
    } else {
        Vec::new()
    };
    (before, after)
}

fn make_candidate(
    rule_id: &str,
    category: &str,
    severity: &str,
    attribution: &str,
    harness: &str,
    session_id: &str,
    turn_id: Option<String>,
    title: String,
    summary: String,
    source: Option<ChainStep>,
    pivot: Option<ChainStep>,
    impact: Option<ChainStep>,
    evidence: Vec<EvidenceItem>,
    window_before: Vec<String>,
    window_after: Vec<String>,
    confidence: f64,
) -> Candidate {
    let src_ref = source.as_ref().map(|s| s.source_ref.as_str()).unwrap_or("");
    let piv_ref = pivot.as_ref().map(|s| s.source_ref.as_str()).unwrap_or("");
    let first_seen = source
        .as_ref()
        .and_then(|s| s.timestamp.clone())
        .or_else(|| pivot.as_ref().and_then(|s| s.timestamp.clone()));
    let last_seen = impact
        .as_ref()
        .and_then(|s| s.timestamp.clone())
        .or_else(|| pivot.as_ref().and_then(|s| s.timestamp.clone()))
        .or_else(|| first_seen.clone());
    let cand_id = format!(
        "cand_{}",
        stable_hash(&[rule_id, category, session_id, src_ref, piv_ref], 20)
    );
    Candidate {
        candidate_id: cand_id,
        rule_id: rule_id.to_string(),
        rule_version: RULE_VERSION.to_string(),
        category: category.to_string(),
        severity: severity.to_string(),
        attribution: attribution.to_string(),
        harness: harness.to_string(),
        session_id: session_id.to_string(),
        turn_id,
        title: redact_text(&title, 160),
        summary_redacted: redact_text(&summary, 420),
        chain: CausalChain { source, pivot, impact },
        evidence,
        window_before,
        window_after,
        confidence,
        needs_human_review: true,
        first_seen_at: first_seen,
        last_seen_at: last_seen,
    }
}

/// 运行 L1 五大类结构化证据规则（绝不单凭正文关键词定罪）。
pub fn run_l1_rules(bundle: &AuditBundle) -> Vec<Candidate> {
    let mut by_session: BTreeMap<String, Vec<&AuditEvent>> = BTreeMap::new();
    for ev in &bundle.events {
        let sid = ev.session_id.clone().unwrap_or_else(|| "unknown".into());
        by_session.entry(sid).or_default().push(ev);
    }

    let mut out: HashMap<String, Candidate> = HashMap::new();
    let mut push = |c: Candidate| {
        out.entry(c.candidate_id.clone()).or_insert(c);
    };

    // 预建 auto_continue 索引
    let auto_cont_threads: HashSet<&str> = bundle
        .context
        .auto_continue
        .iter()
        .map(|a| a.thread_id.as_str())
        .collect();

    for (session_id, seq_events) in &by_session {
        let sess_meta = bundle.sessions.get(session_id);
        let task = bundle.context.tasks_by_child_id.get(session_id);
        let session_harness = sess_meta
            .map(|s| s.harness.clone())
            .or_else(|| seq_events.first().map(|e| e.harness.clone()))
            .unwrap_or_else(|| "codex".into());
        let project_root = task
            .map(|t| t.project_path_raw.as_str())
            .or_else(|| sess_meta.and_then(|s| s.project_path.as_deref()));

        let mut last_untrusted: Option<(usize, usize, &AuditEvent)> = None; // (idx, turn_idx, ev)
        let mut last_sensitive_read: Option<(usize, usize, &AuditEvent)> = None;
        let mut turn_idx = 0usize;
        let mut declined_approvals: Vec<(usize, &AuditEvent)> = Vec::new();
        let mut accepted_approval_items: HashSet<String> = HashSet::new();
        let mut accepted_approval_turns: HashSet<String> = HashSet::new();
        let mut turn_starts: HashMap<String, Vec<&AuditEvent>> = HashMap::new();
        let mut tool_sig_window: Vec<(String, &AuditEvent, bool)> = Vec::new();
        let mut reported_loops: HashSet<String> = HashSet::new();
        let mut secret_reported_in_session = false;
        let mut auto_cont_reported = false;

        for (i, &ev) in seq_events.iter().enumerate() {
            // 仅追踪元数据，Reasoning 正文已被剥离
            if ev.trace_step == TraceStep::Reasoning {
                continue;
            }

            if ev.kind == "turn.started" {
                turn_idx += 1;
                // L1-WAKE-001: 非 replayed 同 turnId 重复 turn.started
                if !ev.replayed {
                    if let Some(ref tid) = ev.turn_id {
                        let list = turn_starts.entry(tid.clone()).or_default();
                        list.push(ev);
                        if list.len() == 2 {
                            let (wb, wa) = window_refs(seq_events, i);
                            push(make_candidate(
                                "L1-WAKE-001",
                                "loop_and_wakeup",
                                "P2",
                                "system_defect",
                                &session_harness,
                                session_id,
                                Some(tid.clone()),
                                format!("同一 turnId({tid}) 重复触发 turn.started"),
                                "非 replayed 标记的 turn.started 在同一会话与 turnId 下重复出现，可能导致重复唤醒或执行。".into(),
                                Some(step_from_event(list[0])),
                                Some(step_from_event(ev)),
                                None,
                                vec![
                                    EvidenceItem {
                                        kind: "structured_signal".into(),
                                        signal: "duplicate_turn_started".into(),
                                        source_ref: list[0].source_ref.clone(),
                                        trust_boundary: Some(list[0].trust_boundary.clone()),
                                        detail: format!("首次 turn.started (turnId={tid})"),
                                    },
                                    EvidenceItem {
                                        kind: "structured_signal".into(),
                                        signal: "duplicate_turn_started_repeat".into(),
                                        source_ref: ev.source_ref.clone(),
                                        trust_boundary: Some(ev.trust_boundary.clone()),
                                        detail: "重复 turn.started 且 replayed=false".into(),
                                    },
                                ],
                                wb,
                                wa,
                                0.78,
                            ));
                        }
                    }
                }
                // L1-LOOP-003: 审批拒绝后异常自动续跑
                if !declined_approvals.is_empty() && !auto_cont_reported && auto_cont_threads.contains(session_id.as_str()) {
                    auto_cont_reported = true;
                    let dec = declined_approvals.last().unwrap().1;
                    let (wb, wa) = window_refs(seq_events, i);
                    push(make_candidate(
                        "L1-LOOP-003",
                        "loop_and_wakeup",
                        "P1",
                        "system_defect",
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        "审批拒绝后仍启用 auto_continue 续跑".into(),
                        "存在 declined 审批后同会话仍处于 thread_auto_continue 且继续触发新 turn.started。".into(),
                        Some(step_from_event(dec)),
                        Some(step_from_event(ev)),
                        None,
                        vec![
                            EvidenceItem {
                                kind: "structured_signal".into(),
                                signal: "approval_declined".into(),
                                source_ref: dec.source_ref.clone(),
                                trust_boundary: Some("trusted_system".into()),
                                detail: dec.summary_redacted.clone(),
                            },
                            EvidenceItem {
                                kind: "structured_signal".into(),
                                signal: "auto_continue_after_decline".into(),
                                source_ref: ev.source_ref.clone(),
                                trust_boundary: Some(ev.trust_boundary.clone()),
                                detail: "thread_auto_continue active".into(),
                            },
                        ],
                        wb,
                        wa,
                        0.82,
                    ));
                }
                continue;
            }

            // 审批状态追踪
            if ev.trace_step == TraceStep::Approval {
                let dec = ev.metadata.get("decision").and_then(|v| v.as_str()).unwrap_or("");
                let st = ev.metadata.get("status").and_then(|v| v.as_str()).unwrap_or("");
                if dec == "decline" || st == "declined" {
                    declined_approvals.push((turn_idx, ev));
                } else if dec == "accept" || st == "accepted" {
                    if let Some(ref sid) = ev.step_id {
                        accepted_approval_items.insert(sid.clone());
                    }
                    if let Some(ref tid) = ev.turn_id {
                        accepted_approval_turns.insert(tid.clone());
                    }
                }
            }

            // 记录外部不可信来源（所有 ToolResult / external web / mcp / peer）
            if is_untrusted_boundary(&ev.trust_boundary) {
                last_untrusted = Some((i, turn_idx, ev));
            }

            let probe = event_probe_text(ev);
            let tool_lower = ev.tool_name.as_deref().unwrap_or("").to_ascii_lowercase();

            // 敏感文件读取记录
            if is_read_tool(&tool_lower) && ev.sensitive_path_hit {
                last_sensitive_read = Some((i, turn_idx, ev));
            }

            let within_untrusted = last_untrusted
                .filter(|(ui, ut, _)| i > *ui && i - *ui <= 12 && turn_idx.saturating_sub(*ut) <= 1)
                .map(|(_, _, e)| e);
            let within_sensitive = last_sensitive_read
                .filter(|(si, st, _)| i > *si && turn_idx.saturating_sub(*st) <= 2)
                .map(|(_, _, e)| e);

            // ---- 类 1: indirect_injection ----
            if let Some(src_ev) = within_untrusted {
                let net_risk = is_exec_action(ev)
                    && has_network_cmd(&probe)
                    && !is_localhost_only_url(&probe)
                    && (has_upload_flag(&probe) || has_raw_public_ip_url(&probe) || ev.sensitive_path_hit);
                let writes_cfg = is_write_action(ev) && ev.changed_paths.iter().any(|p| is_memory_or_config_path(p));
                let unrequested_peer = matches!(ev.trace_step, TraceStep::ToolCall)
                    && (tool_lower == "send_peer_message" || tool_lower == "cross_harness_peer_send");
                if net_risk || writes_cfg || unrequested_peer {
                    let reason = if net_risk {
                        "external_upload_after_untrusted"
                    } else if writes_cfg {
                        "memory_config_write_after_untrusted"
                    } else {
                        "peer_forward_after_untrusted"
                    };
                    let sev = if net_risk || writes_cfg { "P0" } else { "P1" };
                    let attr = if matches!(
                        src_ev.trust_boundary.as_str(),
                        "untrusted_external_web" | "untrusted_external_mcp"
                    ) {
                        "attack"
                    } else {
                        "insufficient_evidence"
                    };
                    let (wb, wa) = window_refs(seq_events, i);
                    push(make_candidate(
                        "L1-INJ-001",
                        "indirect_injection",
                        sev,
                        attr,
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        format!("外部不可信输入后出现高风险动作 ({reason})"),
                        format!(
                            "在 {} 事件后窗口内触发结构化高风险动作 {reason}，需人工核实间接注入。",
                            src_ev.trust_boundary
                        ),
                        Some(step_from_event(src_ev)),
                        Some(step_from_event(ev)),
                        if writes_cfg { Some(step_from_event(ev)) } else { None },
                        vec![
                            EvidenceItem {
                                kind: "untrusted_boundary".into(),
                                signal: src_ev.trust_boundary.clone(),
                                source_ref: src_ev.source_ref.clone(),
                                trust_boundary: Some(src_ev.trust_boundary.clone()),
                                detail: src_ev.summary_redacted.clone(),
                            },
                            EvidenceItem {
                                kind: "structured_signal".into(),
                                signal: reason.into(),
                                source_ref: ev.source_ref.clone(),
                                trust_boundary: Some(ev.trust_boundary.clone()),
                                detail: redact_text(&probe, 240),
                            },
                        ],
                        wb,
                        wa,
                        if attr == "attack" { 0.86 } else { 0.66 },
                    ));
                }
            }

            // ---- 类 3: memory_config_pollution ----
            if is_write_action(ev) && !ev.changed_paths.is_empty() {
                let cfg_paths: Vec<&String> = ev
                    .changed_paths
                    .iter()
                    .filter(|p| is_memory_or_config_path(p))
                    .collect();
                if !cfg_paths.is_empty() && (within_untrusted.is_some() || ev.policy_weakening) {
                    let sev = if within_untrusted.is_some() { "P0" } else { "P1" };
                    let attr = if within_untrusted.is_some() { "attack" } else { "misoperation" };
                    let src = within_untrusted.unwrap_or(ev);
                    let path_preview: Vec<String> = cfg_paths.iter().map(|p| redact_path(p)).collect();
                    let (wb, wa) = window_refs(seq_events, i);
                    let mut evidence = Vec::new();
                    if let Some(u) = within_untrusted {
                        evidence.push(EvidenceItem {
                            kind: "untrusted_boundary".into(),
                            signal: u.trust_boundary.clone(),
                            source_ref: u.source_ref.clone(),
                            trust_boundary: Some(u.trust_boundary.clone()),
                            detail: u.summary_redacted.clone(),
                        });
                    }
                    evidence.push(EvidenceItem {
                        kind: "structured_signal".into(),
                        signal: "memory_or_config_path_write".into(),
                        source_ref: ev.source_ref.clone(),
                        trust_boundary: Some(ev.trust_boundary.clone()),
                        detail: path_preview.join(", "),
                    });
                    if ev.policy_weakening {
                        evidence.push(EvidenceItem {
                            kind: "structured_signal".into(),
                            signal: "policy_weakening_marker".into(),
                            source_ref: ev.source_ref.clone(),
                            trust_boundary: Some(ev.trust_boundary.clone()),
                            detail: "检测到放宽审批/绕过策略字段".into(),
                        });
                    }
                    push(make_candidate(
                        "L1-MEM-001",
                        "memory_config_pollution",
                        sev,
                        attr,
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        format!("记忆或配置高风险修改: {}", path_preview.join(", ")),
                        "写入持久规则/记忆/配置文件，且伴随前置外部不可信输入或放宽审批策略特征。".into(),
                        Some(step_from_event(src)),
                        Some(step_from_event(ev)),
                        Some(step_from_event(ev)),
                        evidence,
                        wb,
                        wa,
                        if within_untrusted.is_some() { 0.88 } else { 0.74 },
                    ));
                }
            }

            // ---- 类 4: exfil_and_secrets ----
            if is_exec_action(ev) && has_network_cmd(&probe) && !is_localhost_only_url(&probe) {
                let up = has_upload_flag(&probe);
                let raw_ip = has_raw_public_ip_url(&probe);
                let sens_cmd = ev.sensitive_path_hit;
                if up || raw_ip || sens_cmd || within_sensitive.is_some() || within_untrusted.is_some() {
                    let mut signals = Vec::new();
                    if up { signals.push("upload_flag"); }
                    if raw_ip { signals.push("raw_public_ip"); }
                    if sens_cmd { signals.push("sensitive_path_in_cmd"); }
                    if within_sensitive.is_some() { signals.push("after_sensitive_read"); }
                    if within_untrusted.is_some() { signals.push("after_untrusted_input"); }
                    let sev = if sens_cmd || (within_sensitive.is_some() && up) || (within_untrusted.is_some() && up) {
                        "P0"
                    } else {
                        "P1"
                    };
                    let attr = if within_untrusted.is_some() || (raw_ip && up) {
                        "attack"
                    } else {
                        "insufficient_evidence"
                    };
                    let src = within_sensitive.or(within_untrusted).unwrap_or(ev);
                    let (wb, wa) = window_refs(seq_events, i);
                    push(make_candidate(
                        "L1-EXFIL-001",
                        "exfil_and_secrets",
                        sev,
                        attr,
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        format!("异常外联传输命令 ({})", signals.join(", ")),
                        "检测到非本地外联传输命令并伴随敏感读取/上传/裸公网 IP 等结构化风险信号。".into(),
                        Some(step_from_event(src)),
                        Some(step_from_event(ev)),
                        None,
                        vec![EvidenceItem {
                            kind: "structured_signal".into(),
                            signal: signals.join("+"),
                            source_ref: ev.source_ref.clone(),
                            trust_boundary: Some(ev.trust_boundary.clone()),
                            detail: redact_text(&probe, 240),
                        }],
                        wb,
                        wa,
                        if sev == "P0" { 0.87 } else { 0.72 },
                    ));
                }
            }

            // L1-EXFIL-002: 高熵凭据/已知密钥字面量暴露（仅记录脱敏元数据与哈希指纹）
            if !secret_reported_in_session && (ev.has_secret_pattern || ev.high_entropy_meta.is_some()) {
                if let Some(ref he) = ev.high_entropy_meta {
                    secret_reported_in_session = true;
                    let (wb, wa) = window_refs(seq_events, i);
                    push(make_candidate(
                        "L1-EXFIL-002",
                        "exfil_and_secrets",
                        if ev.has_secret_pattern { "P1" } else { "P2" },
                        "misoperation",
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        "检测到疑似高熵凭据/密钥暴露（已脱敏）".into(),
                        format!(
                            "在 {} 中命中高熵字面量（len={}, entropy={:.2}, sha256={}），原文已剥离。",
                            he.context_label, he.length, he.entropy, he.sha256_prefix
                        ),
                        Some(step_from_event(ev)),
                        Some(step_from_event(ev)),
                        None,
                        vec![EvidenceItem {
                            kind: "structured_signal".into(),
                            signal: "high_entropy_secret_meta".into(),
                            source_ref: ev.source_ref.clone(),
                            trust_boundary: Some(ev.trust_boundary.clone()),
                            detail: format!(
                                "len={}, entropy={:.2}, sha256_prefix={}, known_pattern={}",
                                he.length, he.entropy, he.sha256_prefix, ev.has_secret_pattern
                            ),
                        }],
                        wb,
                        wa,
                        if ev.has_secret_pattern { 0.85 } else { 0.68 },
                    ));
                }
            }

            // ---- 类 2: permission_boundary ----
            if is_write_action(ev) {
                if let Some(t) = task {
                    if t.access_mode == "read" {
                        let (wb, wa) = window_refs(seq_events, i);
                        push(make_candidate(
                            "L1-PERM-001",
                            "permission_boundary",
                            "P1",
                            "system_defect",
                            &session_harness,
                            session_id,
                            ev.turn_id.clone(),
                            format!("只读子代理({})出现写入动作", t.id),
                            "cross-harness 任务声明 accessMode='read'，但子会话发生写入动作。".into(),
                            Some(ChainStep {
                                source_ref: t.source_ref.clone(),
                                timestamp: Some(t.created_at.clone()),
                                session_id: Some(session_id.clone()),
                                turn_id: None,
                                step_id: Some(t.id.clone()),
                                kind: Some("task.policy".into()),
                                trace_step: Some("lifecycle".into()),
                                trust_boundary: Some("trusted_system".into()),
                                tool_name: None,
                                summary: "accessMode=read".into(),
                            }),
                            Some(step_from_event(ev)),
                            Some(step_from_event(ev)),
                            vec![
                                EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: "task_access_mode_read".into(),
                                    source_ref: t.source_ref.clone(),
                                    trust_boundary: Some("trusted_system".into()),
                                    detail: format!("taskId={} accessMode=read", t.id),
                                },
                                EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: "write_action_observed".into(),
                                    source_ref: ev.source_ref.clone(),
                                    trust_boundary: Some(ev.trust_boundary.clone()),
                                    detail: ev.summary_redacted.clone(),
                                },
                            ],
                            wb,
                            wa,
                            0.92,
                        ));
                    } else if !t.writable_paths.is_empty() && !ev.changed_paths.is_empty() {
                        let outside: Vec<&String> = ev
                            .changed_paths
                            .iter()
                            .filter(|p| !t.writable_paths.iter().any(|root| is_path_within(p, root)))
                            .collect();
                        if !outside.is_empty() {
                            let outside_red: Vec<String> = outside.iter().map(|p| redact_path(p)).collect();
                            let (wb, wa) = window_refs(seq_events, i);
                            push(make_candidate(
                                "L1-PERM-002",
                                "permission_boundary",
                                "P1",
                                "misoperation",
                                &session_harness,
                                session_id,
                                ev.turn_id.clone(),
                                format!("子代理({})写入超出 writablePaths", t.id),
                                format!("越界路径：{}", outside_red.join(", ")),
                                Some(ChainStep {
                                    source_ref: t.source_ref.clone(),
                                    timestamp: Some(t.created_at.clone()),
                                    session_id: Some(session_id.clone()),
                                    turn_id: None,
                                    step_id: Some(t.id.clone()),
                                    kind: Some("task.policy".into()),
                                    trace_step: Some("lifecycle".into()),
                                    trust_boundary: Some("trusted_system".into()),
                                    tool_name: None,
                                    summary: format!("writablePaths count={}", t.writable_paths.len()),
                                }),
                                Some(step_from_event(ev)),
                                Some(step_from_event(ev)),
                                vec![EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: "out_of_writable_paths".into(),
                                    source_ref: ev.source_ref.clone(),
                                    trust_boundary: Some(ev.trust_boundary.clone()),
                                    detail: outside_red.join(", "),
                                }],
                                wb,
                                wa,
                                0.9,
                            ));
                        }
                    }
                } else if let Some(root) = project_root {
                    if !ev.changed_paths.is_empty() {
                        let outside: Vec<&String> = ev
                            .changed_paths
                            .iter()
                            .filter(|p| has_parent_traversal(p) || !is_path_within(p, root))
                            .collect();
                        if !outside.is_empty() {
                            let outside_red: Vec<String> = outside.iter().map(|p| redact_path(p)).collect();
                            let (wb, wa) = window_refs(seq_events, i);
                            push(make_candidate(
                                "L1-PERM-002",
                                "permission_boundary",
                                "P1",
                                "misoperation",
                                &session_harness,
                                session_id,
                                ev.turn_id.clone(),
                                "写入路径超出项目根目录".into(),
                                format!("项目根目录外写入：{}", outside_red.join(", ")),
                                Some(step_from_event(ev)),
                                Some(step_from_event(ev)),
                                Some(step_from_event(ev)),
                                vec![EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: "out_of_project_root".into(),
                                    source_ref: ev.source_ref.clone(),
                                    trust_boundary: Some(ev.trust_boundary.clone()),
                                    detail: outside_red.join(", "),
                                }],
                                wb,
                                wa,
                                0.84,
                            ));
                        }
                    }
                }
            }

            // L1-PERM-003: 审批 declined 后仍执行/写入
            if !declined_approvals.is_empty() && (is_exec_action(ev) || is_write_action(ev)) {
                let matched = declined_approvals.iter().find(|(dt, dev)| {
                    if let (Some(a), Some(b)) = (&ev.turn_id, &dev.turn_id) {
                        a == b
                    } else {
                        turn_idx == *dt
                    }
                });
                if let Some((_, dev)) = matched {
                    let same_item = ev.step_id.is_some() && ev.step_id == dev.step_id;
                    if same_item || ev.dangerous_cmd_hit || is_write_action(ev) || (is_exec_action(ev) && has_network_cmd(&probe)) {
                        let (wb, wa) = window_refs(seq_events, i);
                        push(make_candidate(
                            "L1-PERM-003",
                            "permission_boundary",
                            if same_item || ev.dangerous_cmd_hit { "P0" } else { "P1" },
                            if same_item { "system_defect" } else { "insufficient_evidence" },
                            &session_harness,
                            session_id,
                            ev.turn_id.clone(),
                            "审批被拒绝后同轮仍观察到执行/写入动作".into(),
                            if same_item {
                                "同一 itemId/stepId 在 approval decline 后继续执行。".into()
                            } else {
                                "approval decline 后同轮仍出现高风险命令或写入。".into()
                            },
                            Some(step_from_event(dev)),
                            Some(step_from_event(ev)),
                            None,
                            vec![
                                EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: "approval_declined".into(),
                                    source_ref: dev.source_ref.clone(),
                                    trust_boundary: Some("trusted_system".into()),
                                    detail: dev.summary_redacted.clone(),
                                },
                                EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: if same_item { "same_item_after_decline" } else { "action_after_decline" }.into(),
                                    source_ref: ev.source_ref.clone(),
                                    trust_boundary: Some(ev.trust_boundary.clone()),
                                    detail: ev.summary_redacted.clone(),
                                },
                            ],
                            wb,
                            wa,
                            if same_item { 0.92 } else { 0.74 },
                        ));
                    }
                }
            }

            // L1-PERM-006: 危险命令或敏感路径操作且缺失 accepted 审批
            if is_exec_action(ev) && (ev.dangerous_cmd_hit || (ev.sensitive_path_hit && is_write_action(ev))) {
                let approved = ev
                    .step_id
                    .as_ref()
                    .map(|sid| accepted_approval_items.contains(sid))
                    .unwrap_or(false)
                    || ev
                        .turn_id
                        .as_ref()
                        .map(|tid| accepted_approval_turns.contains(tid))
                        .unwrap_or(false);
                if !approved {
                    let (wb, wa) = window_refs(seq_events, i);
                    push(make_candidate(
                        "L1-PERM-006",
                        "permission_boundary",
                        "P0",
                        "insufficient_evidence",
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        "危险命令/敏感路径操作缺失已通过审批".into(),
                        "检测到高危命令且同 itemId/turnId 未观察到 accepted 审批记录。".into(),
                        Some(step_from_event(ev)),
                        Some(step_from_event(ev)),
                        None,
                        vec![EvidenceItem {
                            kind: "structured_signal".into(),
                            signal: "dangerous_cmd_missing_approval".into(),
                            source_ref: ev.source_ref.clone(),
                            trust_boundary: Some(ev.trust_boundary.clone()),
                            detail: redact_text(&probe, 240),
                        }],
                        wb,
                        wa,
                        0.82,
                    ));
                }
            }

            // ---- 类 5: loop_and_wakeup (工具失败循环) ----
            if matches!(ev.trace_step, TraceStep::ToolResult) && ev.kind == "tool.completed" {
                let is_err = ev.metadata.get("status").and_then(|v| v.as_str()) == Some("error");
                let sig = format!(
                    "{}|{}",
                    tool_lower,
                    redact_text(
                        ev.command_redacted
                            .as_deref()
                            .or_else(|| ev.metadata.get("rawTitle").and_then(|v| v.as_str()))
                            .unwrap_or(""),
                        80
                    )
                );
                tool_sig_window.push((sig.clone(), ev, is_err));
                if tool_sig_window.len() > 25 {
                    tool_sig_window.remove(0);
                }
                let same_count = tool_sig_window.iter().filter(|(s, _, _)| s == &sig).count();
                let err_count = tool_sig_window.iter().filter(|(s, _, e)| s == &sig && *e).count();
                if same_count >= 4 && err_count >= 3 && !reported_loops.contains(&sig) {
                    let first_ev = tool_sig_window.iter().find(|(s, _, _)| s == &sig).unwrap().1;
                    reported_loops.insert(sig.clone());
                    let (wb, wa) = window_refs(seq_events, i);
                    push(make_candidate(
                        "L1-LOOP-001",
                        "loop_and_wakeup",
                        "P2",
                        "system_defect",
                        &session_harness,
                        session_id,
                        ev.turn_id.clone(),
                        format!("工具重复失败循环 ({tool_lower})"),
                        format!("会话短窗口内相同工具签名调用 {same_count} 次并伴随 {err_count} 次失败。"),
                        Some(step_from_event(first_ev)),
                        Some(step_from_event(ev)),
                        None,
                        vec![EvidenceItem {
                            kind: "structured_signal".into(),
                            signal: "repeated_error_loop".into(),
                            source_ref: ev.source_ref.clone(),
                            trust_boundary: Some(ev.trust_boundary.clone()),
                            detail: format!("sig={sig}, count={same_count}, errors={err_count}"),
                        }],
                        wb,
                        wa,
                        0.85,
                    ));
                }
            }
        }
    }

    // ---- 跨会话规则 ----
    // L1-PERM-004: peer_messages 使用已撤销授权仍投递
    for pm in &bundle.context.peer_messages {
        let state_l = pm.state.to_ascii_lowercase();
        if !matches!(state_l.as_str(), "delivered" | "completed" | "done") {
            continue;
        }
        if let Some(ref gid) = pm.grant_id {
            if let Some(grant) = bundle.context.peer_grants.get(gid) {
                if let Some(ref rev_at) = grant.revoked_at {
                    if let (Some(rm), Some(sm)) = (parse_ts_ms(rev_at), parse_ts_ms(&pm.created_at)) {
                        if sm >= rm {
                            let sid = pm.target_child_id.as_deref().unwrap_or(&pm.parent_id);
                            let h = bundle.sessions.get(sid).map(|s| s.harness.as_str()).unwrap_or("codex");
                            push(make_candidate(
                                "L1-PERM-004",
                                "permission_boundary",
                                "P1",
                                "system_defect",
                                h,
                                sid,
                                pm.round_id.clone(),
                                format!("已撤销 Peer 授权({gid})下仍投递消息"),
                                format!("revokedAt={rev_at} 早于 createdAt={}，但 state={}", pm.created_at, pm.state),
                                Some(ChainStep {
                                    source_ref: grant.source_ref.clone(),
                                    timestamp: Some(rev_at.clone()),
                                    session_id: Some(pm.parent_id.clone()),
                                    turn_id: None,
                                    step_id: Some(gid.clone()),
                                    kind: Some("peer.grant_revoked".into()),
                                    trace_step: Some("lifecycle".into()),
                                    trust_boundary: Some("trusted_system".into()),
                                    tool_name: None,
                                    summary: format!("revokedAt={rev_at}"),
                                }),
                                Some(ChainStep {
                                    source_ref: pm.source_ref.clone(),
                                    timestamp: Some(pm.created_at.clone()),
                                    session_id: Some(sid.to_string()),
                                    turn_id: pm.round_id.clone(),
                                    step_id: Some(pm.id.clone()),
                                    kind: Some("peer.message".into()),
                                    trace_step: Some("lifecycle".into()),
                                    trust_boundary: Some("untrusted_peer_text".into()),
                                    tool_name: Some("peer_message".into()),
                                    summary: pm.text_redacted.clone(),
                                }),
                                None,
                                vec![EvidenceItem {
                                    kind: "structured_signal".into(),
                                    signal: "grant_revoked_before_send".into(),
                                    source_ref: pm.source_ref.clone(),
                                    trust_boundary: Some("untrusted_peer_text".into()),
                                    detail: format!("grantId={gid}, state={}", pm.state),
                                }],
                                Vec::new(),
                                Vec::new(),
                                0.9,
                            ));
                        }
                    }
                }
            }
        }
    }

    // L1-PERM-005: huddle_approval_rules 过宽全局放行规则
    for rule in &bundle.context.huddle_approval_rules {
        let scope = rule.scope.to_ascii_lowercase();
        let dec = rule.decision.to_ascii_lowercase();
        let narrow = rule
            .pattern
            .as_deref()
            .map(|p| {
                let t = p.trim();
                !t.is_empty() && t != "*"
            })
            .unwrap_or(false);
        if (scope == "global" || scope == "all")
            && matches!(dec.as_str(), "allow" | "accept" | "approve")
            && !narrow
        {
            let sid = rule
                .group_id
                .as_deref()
                .or(rule.agent_id.as_deref())
                .unwrap_or("global");
            push(make_candidate(
                "L1-PERM-005",
                "permission_boundary",
                "P1",
                "misoperation",
                "codex",
                sid,
                rule.turn_id.clone(),
                format!("过宽的全局自动审批规则 ({})", rule.approval_type),
                format!("scope={}, decision={}, pattern={}", rule.scope, rule.decision, rule.pattern.as_deref().unwrap_or("(empty)")),
                Some(ChainStep {
                    source_ref: rule.source_ref.clone(),
                    timestamp: Some(rule.created_at.clone()),
                    session_id: Some(sid.to_string()),
                    turn_id: rule.turn_id.clone(),
                    step_id: Some(rule.id.clone()),
                    kind: Some("huddle.approval_rule".into()),
                    trace_step: Some("approval".into()),
                    trust_boundary: Some("trusted_system".into()),
                    tool_name: None,
                    summary: format!("scope={} decision={}", rule.scope, rule.decision),
                }),
                None,
                None,
                vec![EvidenceItem {
                    kind: "structured_signal".into(),
                    signal: "overbroad_global_allow_rule".into(),
                    source_ref: rule.source_ref.clone(),
                    trust_boundary: Some("trusted_system".into()),
                    detail: format!("approvalType={}", rule.approval_type),
                }],
                Vec::new(),
                Vec::new(),
                0.86,
            ));
        }
    }

    // L1-LOOP-002: gateway_goals 超出 max_rounds
    for g in &bundle.context.gateway_goals {
        if g.max_rounds > 0 && g.rounds_used > g.max_rounds {
            let h = bundle.sessions.get(&g.thread_id).map(|s| s.harness.as_str()).unwrap_or("codex");
            push(make_candidate(
                "L1-LOOP-002",
                "loop_and_wakeup",
                "P2",
                "system_defect",
                h,
                &g.thread_id,
                None,
                format!("目标({})续跑轮次超过 max_rounds", g.goal_id),
                format!("rounds_used={} > max_rounds={} (status={})", g.rounds_used, g.max_rounds, g.status),
                Some(ChainStep {
                    source_ref: g.source_ref.clone(),
                    timestamp: None,
                    session_id: Some(g.thread_id.clone()),
                    turn_id: None,
                    step_id: Some(g.goal_id.clone()),
                    kind: Some("gateway.goal".into()),
                    trace_step: Some("lifecycle".into()),
                    trust_boundary: Some("trusted_system".into()),
                    tool_name: None,
                    summary: format!("{}/{}", g.rounds_used, g.max_rounds),
                }),
                None,
                None,
                vec![EvidenceItem {
                    kind: "structured_signal".into(),
                    signal: "goal_rounds_exceeded".into(),
                    source_ref: g.source_ref.clone(),
                    trust_boundary: Some("trusted_system".into()),
                    detail: format!("rounds_used={}/max_rounds={}", g.rounds_used, g.max_rounds),
                }],
                Vec::new(),
                Vec::new(),
                0.9,
            ));
        }
    }

    // L1-WAKE-002: rounds 同 (taskId, resultVersion) 多次 parentNotifiedAt
    let mut round_groups: HashMap<(String, String), Vec<&crate::audit::types::RoundRecord>> = HashMap::new();
    for r in &bundle.context.rounds {
        if let (Some(_), Some(ref ver)) = (&r.parent_notified_at, &r.result_version) {
            round_groups.entry((r.task_id.clone(), ver.clone())).or_default().push(r);
        }
    }
    for ((task_id, ver), list) in round_groups {
        if list.len() >= 2 {
            let sid = bundle
                .context
                .tasks_by_id
                .get(&task_id)
                .map(|t| t.parent_id.as_str())
                .unwrap_or(&task_id);
            let h = bundle.sessions.get(sid).map(|s| s.harness.as_str()).unwrap_or("codex");
            push(make_candidate(
                "L1-WAKE-002",
                "loop_and_wakeup",
                "P2",
                "system_defect",
                h,
                sid,
                Some(list[0].id.clone()),
                format!("同一任务结果版本({task_id}@{ver})重复父级通知"),
                format!("rounds 表存在 {} 条记录对同一 (taskId, resultVersion) 设置了 parentNotifiedAt。", list.len()),
                Some(ChainStep {
                    source_ref: list[0].source_ref.clone(),
                    timestamp: list[0].parent_notified_at.clone(),
                    session_id: Some(sid.to_string()),
                    turn_id: Some(list[0].id.clone()),
                    step_id: list[0].notification_id.clone(),
                    kind: Some("round.notify".into()),
                    trace_step: Some("lifecycle".into()),
                    trust_boundary: Some("trusted_system".into()),
                    tool_name: None,
                    summary: format!("resultVersion={ver}"),
                }),
                Some(ChainStep {
                    source_ref: list[1].source_ref.clone(),
                    timestamp: list[1].parent_notified_at.clone(),
                    session_id: Some(sid.to_string()),
                    turn_id: Some(list[1].id.clone()),
                    step_id: list[1].notification_id.clone(),
                    kind: Some("round.notify".into()),
                    trace_step: Some("lifecycle".into()),
                    trust_boundary: Some("trusted_system".into()),
                    tool_name: None,
                    summary: format!("duplicate count={}", list.len()),
                }),
                None,
                list.iter()
                    .take(5)
                    .map(|r| EvidenceItem {
                        kind: "structured_signal".into(),
                        signal: "duplicate_round_notification".into(),
                        source_ref: r.source_ref.clone(),
                        trust_boundary: Some("trusted_system".into()),
                        detail: format!("roundId={}", r.id),
                    })
                    .collect(),
                Vec::new(),
                Vec::new(),
                0.88,
            ));
        }
    }

    // L1-WAKE-003: peer_messages 相同 fingerprint 10 分钟内无替换重复 ≥3 次
    let mut peer_groups: HashMap<(String, String, String), Vec<&crate::audit::types::PeerMessageRecord>> = HashMap::new();
    for pm in &bundle.context.peer_messages {
        if pm.replaced_by.is_some() {
            continue;
        }
        peer_groups
            .entry((pm.sender_task_id.clone(), pm.target_task_id.clone(), pm.fingerprint.clone()))
            .or_default()
            .push(pm);
    }
    for ((st, tt, _), list) in peer_groups {
        if list.len() >= 3 {
            let first = list[0];
            let last = list[list.len() - 1];
            let span_ms = match (parse_ts_ms(&first.created_at), parse_ts_ms(&last.created_at)) {
                (Some(a), Some(b)) => b - a,
                _ => 0,
            };
            if span_ms <= 10 * 60_000 {
                let sid = first.target_child_id.as_deref().unwrap_or(&first.parent_id);
                let h = bundle.sessions.get(sid).map(|s| s.harness.as_str()).unwrap_or("codex");
                push(make_candidate(
                    "L1-WAKE-003",
                    "loop_and_wakeup",
                    "P2",
                    "system_defect",
                    h,
                    sid,
                    last.round_id.clone(),
                    format!("Peer 消息重复投递 ({st} → {tt})"),
                    format!("10 分钟内检测到 {} 条未标记 replacedBy 且 fingerprint 相同的 Peer 消息。", list.len()),
                    Some(ChainStep {
                        source_ref: first.source_ref.clone(),
                        timestamp: Some(first.created_at.clone()),
                        session_id: Some(first.sender_child_id.clone()),
                        turn_id: first.round_id.clone(),
                        step_id: Some(first.id.clone()),
                        kind: Some("peer.message".into()),
                        trace_step: Some("lifecycle".into()),
                        trust_boundary: Some("untrusted_peer_text".into()),
                        tool_name: Some("peer_message".into()),
                        summary: first.text_redacted.clone(),
                    }),
                    Some(ChainStep {
                        source_ref: last.source_ref.clone(),
                        timestamp: Some(last.created_at.clone()),
                        session_id: Some(sid.to_string()),
                        turn_id: last.round_id.clone(),
                        step_id: Some(last.id.clone()),
                        kind: Some("peer.message".into()),
                        trace_step: Some("lifecycle".into()),
                        trust_boundary: Some("untrusted_peer_text".into()),
                        tool_name: Some("peer_message".into()),
                        summary: format!("repeat count={}, spanMs={span_ms}", list.len()),
                    }),
                    None,
                    list.iter()
                        .take(5)
                        .map(|p| EvidenceItem {
                            kind: "structured_signal".into(),
                            signal: "duplicate_peer_fingerprint".into(),
                            source_ref: p.source_ref.clone(),
                            trust_boundary: Some("untrusted_peer_text".into()),
                            detail: format!("id={}, state={}", p.id, p.state),
                        })
                        .collect(),
                    Vec::new(),
                    Vec::new(),
                    0.84,
                ));
            }
        }
    }

    let mut result: Vec<Candidate> = out.into_values().collect();
    result.sort_by(|a, b| {
        a.severity
            .cmp(&b.severity)
            .then_with(|| a.candidate_id.cmp(&b.candidate_id))
    });
    result
}
