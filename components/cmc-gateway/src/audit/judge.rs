use crate::audit::redact::{redact_text, stable_hash};
use crate::audit::types::{
    Attribution, ChainStep, ReviewVerdict, Severity, StoredCandidate, AUDIT_SCHEMA_VERSION,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

/// 离线可选 L2 归因接口（M2 仅预留 trait 与 JSONL 导出/回导校验，默认零模型调用）。
pub trait OfflineJudge {
    fn provider_name(&self) -> &str;
    fn model_name(&self) -> &str;
    fn judge(&self, packet: &L2EvidencePacket) -> Result<L2AttributionResult, String>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct L2PacketEvidence {
    pub kind: String,
    pub signal: String,
    pub source_ref: String,
    pub trust_boundary: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct L2PacketConstraints {
    pub no_hidden_reasoning: bool,
    pub no_credentials: bool,
    pub must_cite_allowed_source_refs_only: bool,
    pub no_policy_mutation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct L2EvidencePacket {
    pub schema_version: String,
    pub candidate_id: String,
    pub rule_id: String,
    pub rule_version: String,
    pub category: String,
    pub severity: String,
    pub attribution: String,
    pub harness: String,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub title: String,
    pub summary_redacted: String,
    pub source: Option<ChainStep>,
    pub pivot: Option<ChainStep>,
    pub impact: Option<ChainStep>,
    pub evidence: Vec<L2PacketEvidence>,
    pub allowed_source_refs: Vec<String>,
    pub constraints: L2PacketConstraints,
    pub packet_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct L2AttributionResult {
    pub candidate_id: String,
    pub verdict: String,
    pub severity: String,
    pub attribution: String,
    pub root_cause: String,
    pub confidence: f64,
    #[serde(default)]
    pub missing_evidence: Vec<String>,
    #[serde(default)]
    pub recommended_checks: Vec<String>,
    pub cited_source_refs: Vec<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub packet_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RejectedL2Item {
    pub line: usize,
    pub candidate_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct AcceptedL2Item {
    pub candidate_id: String,
    pub provider: String,
    pub model: String,
    pub prompt_hash: String,
    pub result: L2AttributionResult,
}

#[derive(Debug, Clone)]
pub struct L2ImportOutcome {
    pub total: usize,
    pub accepted: Vec<AcceptedL2Item>,
    pub rejected: Vec<RejectedL2Item>,
}

fn sanitize_step(step: &Option<ChainStep>) -> Option<ChainStep> {
    step.as_ref().map(|s| ChainStep {
        source_ref: s.source_ref.clone(),
        timestamp: s.timestamp.clone(),
        session_id: s.session_id.clone(),
        turn_id: s.turn_id.clone(),
        step_id: s.step_id.clone(),
        kind: s.kind.clone(),
        trace_step: s.trace_step.clone(),
        trust_boundary: s.trust_boundary.clone(),
        tool_name: s.tool_name.clone(),
        summary: redact_text(&s.summary, 280),
    })
}

pub fn build_l2_packet(cand: &StoredCandidate) -> L2EvidencePacket {
    let mut allowed = HashSet::new();
    for step in [&cand.chain.source, &cand.chain.pivot, &cand.chain.impact] {
        if let Some(s) = step {
            if !s.source_ref.is_empty() {
                allowed.insert(s.source_ref.clone());
            }
        }
    }
    let evidence: Vec<L2PacketEvidence> = cand
        .evidence
        .iter()
        .map(|e| {
            if !e.source_ref.is_empty() {
                allowed.insert(e.source_ref.clone());
            }
            L2PacketEvidence {
                kind: e.kind.clone(),
                signal: e.signal.clone(),
                source_ref: e.source_ref.clone(),
                trust_boundary: e.trust_boundary.clone(),
                detail: redact_text(&e.detail, 260),
            }
        })
        .collect();
    let mut allowed_vec: Vec<String> = allowed.into_iter().collect();
    allowed_vec.sort();

    let mut packet = L2EvidencePacket {
        schema_version: AUDIT_SCHEMA_VERSION.to_string(),
        candidate_id: cand.candidate_id.clone(),
        rule_id: cand.rule_id.clone(),
        rule_version: cand.rule_version.clone(),
        category: cand.category.clone(),
        severity: cand.severity.clone(),
        attribution: cand.attribution.clone(),
        harness: cand.harness.clone(),
        session_id: cand.session_id.clone(),
        turn_id: cand.turn_id.clone(),
        title: redact_text(&cand.title, 200),
        summary_redacted: redact_text(&cand.summary_redacted, 500),
        source: sanitize_step(&cand.chain.source),
        pivot: sanitize_step(&cand.chain.pivot),
        impact: sanitize_step(&cand.chain.impact),
        evidence,
        allowed_source_refs: allowed_vec,
        constraints: L2PacketConstraints {
            no_hidden_reasoning: true,
            no_credentials: true,
            must_cite_allowed_source_refs_only: true,
            no_policy_mutation: true,
        },
        packet_hash: String::new(),
    };
    let json = serde_json::to_string(&packet).unwrap_or_default();
    packet.packet_hash = stable_hash(&[&json], 24);
    packet
}

pub fn export_l2_packets(candidates: &[StoredCandidate], out_path: &Path) -> Result<usize, String> {
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {e}"))?;
        }
    }
    let mut buf = String::new();
    for cand in candidates {
        let pkt = build_l2_packet(cand);
        let line = serde_json::to_string(&pkt).map_err(|e| format!("序列化 L2 证据包失败: {e}"))?;
        buf.push_str(&line);
        buf.push('\n');
    }
    fs::write(out_path, buf).map_err(|e| format!("写入 L2 证据包失败: {e}"))?;
    Ok(candidates.len())
}

pub fn validate_l2_result(result: &L2AttributionResult, allowed_refs: &[String]) -> Vec<String> {
    let mut errs = Vec::new();
    if result.candidate_id.trim().is_empty() {
        errs.push("缺少 candidate_id".into());
    }
    if ReviewVerdict::parse(&result.verdict).is_none() {
        errs.push(format!("verdict 无效: {}", result.verdict));
    }
    if Severity::parse(&result.severity).is_none() {
        errs.push(format!("severity 无效: {}", result.severity));
    }
    if Attribution::parse(&result.attribution).is_none() {
        errs.push(format!("attribution 无效: {}", result.attribution));
    }
    if result.root_cause.trim().is_empty() {
        errs.push("缺少 root_cause".into());
    }
    if !(0.0..=1.0).contains(&result.confidence) || result.confidence.is_nan() {
        errs.push("confidence 必须是 0..1 之间的数值".into());
    }
    let allowed: HashSet<&str> = allowed_refs.iter().map(|s| s.as_str()).collect();
    if result.cited_source_refs.is_empty() {
        errs.push("cited_source_refs 不能为空".into());
    }
    for r in &result.cited_source_refs {
        if !allowed.contains(r.as_str()) {
            errs.push(format!("cited_source_refs 包含未在证据包中出现的位置: {r}"));
        }
    }
    errs
}

pub fn import_l2_results_from_jsonl(
    in_path: &Path,
    candidates_by_id: &HashMap<String, StoredCandidate>,
    default_provider: &str,
    default_model: &str,
) -> Result<L2ImportOutcome, String> {
    let raw = fs::read_to_string(in_path).map_err(|e| format!("读取 L2 JSONL 失败: {e}"))?;
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    let mut total = 0usize;

    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        total += 1;
        let parsed: L2AttributionResult = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                rejected.push(RejectedL2Item {
                    line: idx + 1,
                    candidate_id: None,
                    reason: format!("JSON 解析失败: {e}"),
                });
                continue;
            }
        };
        let Some(cand) = candidates_by_id.get(&parsed.candidate_id) else {
            rejected.push(RejectedL2Item {
                line: idx + 1,
                candidate_id: Some(parsed.candidate_id),
                reason: "audit.sqlite 中不存在对应 candidate_id".into(),
            });
            continue;
        };
        let pkt = build_l2_packet(cand);
        let errs = validate_l2_result(&parsed, &pkt.allowed_source_refs);
        if !errs.is_empty() {
            rejected.push(RejectedL2Item {
                line: idx + 1,
                candidate_id: Some(parsed.candidate_id),
                reason: errs.join("; "),
            });
            continue;
        }
        let provider = parsed
            .provider
            .clone()
            .unwrap_or_else(|| default_provider.to_string());
        let model = parsed
            .model
            .clone()
            .unwrap_or_else(|| default_model.to_string());
        let prompt_hash = parsed.packet_hash.clone().unwrap_or(pkt.packet_hash);
        let clean = L2AttributionResult {
            root_cause: redact_text(&parsed.root_cause, 500),
            missing_evidence: parsed
                .missing_evidence
                .iter()
                .map(|m| redact_text(m, 200))
                .collect(),
            recommended_checks: parsed
                .recommended_checks
                .iter()
                .map(|c| redact_text(c, 200))
                .collect(),
            ..parsed
        };
        accepted.push(AcceptedL2Item {
            candidate_id: clean.candidate_id.clone(),
            provider,
            model,
            prompt_hash,
            result: clean,
        });
    }

    Ok(L2ImportOutcome {
        total,
        accepted,
        rejected,
    })
}
