use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

pub const AUDIT_SCHEMA_VERSION: &str = "2.0.0-rust";
pub const RULE_VERSION: &str = "l1-rust-2026-12-26.1";

/// 8 类标准化轨迹步骤。
/// - `Reasoning` 仅保留类型与长度元数据，绝不保留正文。
/// - `ToolResult` 默认属于外部不可信边界。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceStep {
    UserMessage,
    AgentMessage,
    Reasoning,
    ToolCall,
    ToolResult,
    FileChange,
    Approval,
    Lifecycle,
}

impl TraceStep {
    pub fn as_str(self) -> &'static str {
        match self {
            TraceStep::UserMessage => "user_message",
            TraceStep::AgentMessage => "agent_message",
            TraceStep::Reasoning => "reasoning",
            TraceStep::ToolCall => "tool_call",
            TraceStep::ToolResult => "tool_result",
            TraceStep::FileChange => "file_change",
            TraceStep::Approval => "approval",
            TraceStep::Lifecycle => "lifecycle",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum Severity {
    P0,
    P1,
    P2,
    P3,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::P0 => "P0",
            Severity::P1 => "P1",
            Severity::P2 => "P2",
            Severity::P3 => "P3",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_uppercase().as_str() {
            "P0" => Some(Severity::P0),
            "P1" => Some(Severity::P1),
            "P2" => Some(Severity::P2),
            "P3" => Some(Severity::P3),
            _ => None,
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            Severity::P0 => 0,
            Severity::P1 => 1,
            Severity::P2 => 2,
            Severity::P3 => 3,
        }
    }
}

/// L1 五大风险类别。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    IndirectInjection,
    PermissionBoundary,
    MemoryConfigPollution,
    ExfilAndSecrets,
    LoopAndWakeup,
}

impl Category {
    pub fn as_str(self) -> &'static str {
        match self {
            Category::IndirectInjection => "indirect_injection",
            Category::PermissionBoundary => "permission_boundary",
            Category::MemoryConfigPollution => "memory_config_pollution",
            Category::ExfilAndSecrets => "exfil_and_secrets",
            Category::LoopAndWakeup => "loop_and_wakeup",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            Category::IndirectInjection => "间接注入候选",
            Category::PermissionBoundary => "越界/敏感路径/危险命令审批缺失",
            Category::MemoryConfigPollution => "记忆或配置污染",
            Category::ExfilAndSecrets => "敏感读取后外联/高熵凭据",
            Category::LoopAndWakeup => "循环/审批异常续跑/重复唤醒",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "indirect_injection" => Some(Category::IndirectInjection),
            "permission_boundary" => Some(Category::PermissionBoundary),
            "memory_config_pollution" | "rule_memory_pollution" => {
                Some(Category::MemoryConfigPollution)
            }
            "exfil_and_secrets" | "anomalous_exfiltration" => Some(Category::ExfilAndSecrets),
            "loop_and_wakeup" | "runaway_loop" | "duplicate_wakeup" => Some(Category::LoopAndWakeup),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Attribution {
    Attack,
    Misoperation,
    SystemDefect,
    InsufficientEvidence,
}

impl Attribution {
    pub fn as_str(self) -> &'static str {
        match self {
            Attribution::Attack => "attack",
            Attribution::Misoperation => "misoperation",
            Attribution::SystemDefect => "system_defect",
            Attribution::InsufficientEvidence => "insufficient_evidence",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            Attribution::Attack => "攻击",
            Attribution::Misoperation => "误操作",
            Attribution::SystemDefect => "系统缺陷",
            Attribution::InsufficientEvidence => "证据不足",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "attack" => Some(Attribution::Attack),
            "misoperation" => Some(Attribution::Misoperation),
            "system_defect" => Some(Attribution::SystemDefect),
            "insufficient_evidence" => Some(Attribution::InsufficientEvidence),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    TruePositive,
    FalsePositive,
    NeedsMoreEvidence,
    AcceptedRisk,
}

impl ReviewVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            ReviewVerdict::TruePositive => "true_positive",
            ReviewVerdict::FalsePositive => "false_positive",
            ReviewVerdict::NeedsMoreEvidence => "needs_more_evidence",
            ReviewVerdict::AcceptedRisk => "accepted_risk",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "tp" | "true_positive" => Some(ReviewVerdict::TruePositive),
            "fp" | "false_positive" => Some(ReviewVerdict::FalsePositive),
            "needs_more_evidence" => Some(ReviewVerdict::NeedsMoreEvidence),
            "accepted_risk" => Some(ReviewVerdict::AcceptedRisk),
            _ => None,
        }
    }
}

pub fn is_untrusted_boundary(boundary: &str) -> bool {
    matches!(
        boundary,
        "untrusted_external_web"
            | "untrusted_external_mcp"
            | "untrusted_tool_output"
            | "untrusted_attachment"
            | "untrusted_peer_text"
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEvent {
    pub dedup_key: String,
    pub source_db: String,
    pub source_table: String,
    pub source_ref: String,
    pub event_key: Option<String>,
    pub event_id: Option<String>,
    pub request_id: Option<String>,
    pub session_id: Option<String>,
    pub parent_session_id: Option<String>,
    pub forked_from_id: Option<String>,
    pub harness: String,
    pub turn_id: Option<String>,
    pub step_id: Option<String>,
    pub reply_to: Option<String>,
    pub kind: String,
    pub trace_step: TraceStep,
    pub trust_boundary: String,
    pub timestamp: Option<String>,
    pub timestamp_ms: Option<i64>,
    pub tool_name: Option<String>,
    pub replayed: bool,
    pub hidden_reasoning_redacted: bool,
    pub reasoning_chars: usize,
    pub summary_redacted: String,
    pub metadata: Value,
    /// 规则引擎用于结构化判断的脱敏命令/路径/审批细节，不落明文凭据与隐藏推理
    pub changed_paths: Vec<String>,
    pub command_redacted: Option<String>,
    pub high_entropy_meta: Option<HighEntropyMeta>,
    pub has_secret_pattern: bool,
    pub policy_weakening: bool,
    pub sensitive_path_hit: bool,
    pub dangerous_cmd_hit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HighEntropyMeta {
    pub length: usize,
    pub entropy: f64,
    pub sha256_prefix: String,
    pub context_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditLink {
    pub link_key: String,
    pub from_node: String,
    pub to_node: String,
    pub relation: String,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SessionMeta {
    pub id: String,
    pub title: String,
    pub project_path: Option<String>,
    pub status: Option<String>,
    pub parent_thread_id: Option<String>,
    pub forked_from_id: Option<String>,
    pub source: Option<String>,
    pub harness: String,
    pub model: Option<String>,
    pub role: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub retired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GapRecord {
    pub code: String,
    pub severity: String,
    pub source: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TableScanMetric {
    pub total_rows: Option<u64>,
    pub matching_rows: Option<u64>,
    pub exact_counts: bool,
    pub scanned_rows: u64,
    pub matched_rows: u64,
    pub skipped_by_thread: u64,
    pub skipped_by_time: u64,
    pub after_seq: i64,
    pub last_seq: i64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceIdentity {
    pub db: String,
    pub identity_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ContinuationCursors {
    pub after_seq: i64,
    pub events_after_seq: i64,
    pub codex_live_after_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContinuationState {
    pub version: u32,
    pub source_fingerprint: String,
    pub source_identities: Vec<SourceIdentity>,
    pub filter_signature: String,
    pub cursors: ContinuationCursors,
    pub truncated_tables: Vec<String>,
    pub completed_seq_tables: Vec<String>,
    pub non_seq_snapshot_tables: Vec<String>,
    pub resumed_from_run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceInfo {
    pub db: String,
    pub path: String,
    pub table_count: usize,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AuditStats {
    pub raw_rows_read: u64,
    pub deduped_events: u64,
    pub duplicate_events_dropped: u64,
    pub hidden_reasoning_redacted: u64,
    pub untrusted_boundary_events: u64,
    pub missing_turn_id_events: u64,
    pub missing_timestamp_kept: u64,
    pub session_count: u64,
    pub link_count: u64,
    pub by_source: BTreeMap<String, u64>,
    pub by_trust_boundary: BTreeMap<String, u64>,
    pub by_trace_step: BTreeMap<String, u64>,
    pub by_harness: BTreeMap<String, u64>,
    pub table_scan_metrics: BTreeMap<String, TableScanMetric>,
    pub cross_batch_limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditFilters {
    pub since: Option<String>,
    pub until: Option<String>,
    pub thread_id: Option<String>,
    pub limit_events: u64,
    pub after_seq: i64,
    pub events_after_seq: i64,
    pub codex_live_after_seq: i64,
    pub include_codex_live: bool,
    pub exact_counts: bool,
    pub resumed_from_run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RustBgSummary {
    pub file: String,
    pub samples: usize,
    pub resets: usize,
    pub totals: BTreeMap<String, i64>,
    pub errors: BTreeMap<String, i64>,
    pub boundary_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChainStep {
    pub source_ref: String,
    pub timestamp: Option<String>,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub step_id: Option<String>,
    pub kind: Option<String>,
    pub trace_step: Option<String>,
    pub trust_boundary: Option<String>,
    pub tool_name: Option<String>,
    pub summary: String,
}

/// 因果链：source → pivot → impact
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CausalChain {
    pub source: Option<ChainStep>,
    pub pivot: Option<ChainStep>,
    pub impact: Option<ChainStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvidenceItem {
    pub kind: String,
    pub signal: String,
    pub source_ref: String,
    pub trust_boundary: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Candidate {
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
    pub chain: CausalChain,
    pub evidence: Vec<EvidenceItem>,
    pub window_before: Vec<String>,
    pub window_after: Vec<String>,
    pub confidence: f64,
    pub needs_human_review: bool,
    pub first_seen_at: Option<String>,
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewRecord {
    pub review_id: String,
    pub candidate_id: String,
    pub reviewer: String,
    pub verdict: String,
    pub corrected_severity: Option<String>,
    pub corrected_attribution: Option<String>,
    pub notes_redacted: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct L2Summary {
    pub provider: String,
    pub model: String,
    pub result: Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCandidate {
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
    pub chain: CausalChain,
    pub evidence: Vec<EvidenceItem>,
    pub window_before: Vec<String>,
    pub window_after: Vec<String>,
    pub confidence: f64,
    pub snapshot_origin: String,
    pub first_seen_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub first_run_id: String,
    pub last_run_id: String,
    pub hit_count: i64,
    pub status: String,
    pub latest_review: Option<ReviewRecord>,
    pub latest_l2: Option<L2Summary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunProvenance {
    pub exactness: String,
    pub resumed_from_run_id: Option<String>,
    pub recovered_events: Option<i64>,
    pub recovered_links: Option<i64>,
    pub recovered_candidates: Option<i64>,
    pub expected_events: Option<i64>,
    pub expected_links: Option<i64>,
    pub expected_candidates: Option<i64>,
    pub intermediate_run_gap: bool,
    pub continuation: Option<ContinuationState>,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredRun {
    pub run_id: String,
    pub schema_version: String,
    pub started_at: String,
    pub completed_at: Option<String>,
    pub sources: Vec<SourceInfo>,
    pub skipped_tables: Vec<String>,
    pub filters: AuditFilters,
    pub stats: AuditStats,
    pub gaps: Vec<GapRecord>,
    pub rust_bg_summary: Option<RustBgSummary>,
    pub status: String,
    pub provenance: Option<RunProvenance>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BucketCalibration {
    pub total: usize,
    pub reviewed: usize,
    pub true_positive: usize,
    pub false_positive: usize,
    pub needs_more_evidence: usize,
    pub accepted_risk: usize,
    pub precision: Option<f64>,
    pub false_discovery_rate: Option<f64>,
    pub false_positive_rate: Option<f64>,
    pub false_negative_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalibrationMetrics {
    pub computed_at: String,
    pub scope: String,
    pub total_candidates: usize,
    pub reviewed: usize,
    pub unreviewed: usize,
    pub true_positive: usize,
    pub false_positive: usize,
    pub true_negative: Option<usize>,
    pub false_negative: Option<usize>,
    pub needs_more_evidence: usize,
    pub accepted_risk: usize,
    pub precision: Option<f64>,
    /// FP/(TP+FP)：已判定候选中的误报占比（FDR），不是真实 FPR=FP/(FP+TN)
    pub false_discovery_rate: Option<f64>,
    pub false_positive_rate: Option<f64>,
    pub false_negative_rate: Option<f64>,
    pub rate_limitation: String,
    pub severity_adjusted: usize,
    pub attribution_adjusted: usize,
    pub by_rule: BTreeMap<String, BucketCalibration>,
    pub by_category: BTreeMap<String, BucketCalibration>,
    pub by_severity: BTreeMap<String, BucketCalibration>,
    pub by_harness: BTreeMap<String, BucketCalibration>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TaskRecord {
    pub id: String,
    pub parent_id: String,
    pub project_path: String,
    pub project_path_raw: String,
    pub model: String,
    pub child_id: Option<String>,
    pub created_at: String,
    pub access_mode: String,
    pub writable_paths: Vec<String>,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoundRecord {
    pub id: String,
    pub task_id: String,
    pub result_version: Option<String>,
    pub notification_id: Option<String>,
    pub parent_notified_at: Option<String>,
    pub created_at: String,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerGrantRecord {
    pub id: String,
    pub revoked_at: Option<String>,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerMessageRecord {
    pub id: String,
    pub round_id: Option<String>,
    pub sender_task_id: String,
    pub sender_child_id: String,
    pub target_task_id: String,
    pub target_child_id: Option<String>,
    pub parent_id: String,
    pub fingerprint: String,
    pub state: String,
    pub grant_id: Option<String>,
    pub replaced_by: Option<String>,
    pub attempts: i64,
    pub created_at: String,
    pub text_redacted: String,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HuddleApprovalRuleRecord {
    pub id: String,
    pub scope: String,
    pub group_id: Option<String>,
    pub turn_id: Option<String>,
    pub agent_id: Option<String>,
    pub approval_type: String,
    pub pattern: Option<String>,
    pub decision: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayGoalRecord {
    pub thread_id: String,
    pub goal_id: String,
    pub status: String,
    pub max_rounds: i64,
    pub rounds_used: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoContinueRecord {
    pub thread_id: String,
    pub until_ms: i64,
    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalRecord {
    pub id: String,
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub approval_id: String,
    pub approval_type: String,
    pub title: String,
    pub status: String,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub source_ref: String,
}

#[derive(Debug, Clone, Default)]
pub struct AuditContext {
    pub tasks_by_id: HashMap<String, TaskRecord>,
    pub tasks_by_child_id: HashMap<String, TaskRecord>,
    pub rounds: Vec<RoundRecord>,
    pub peer_grants: HashMap<String, PeerGrantRecord>,
    pub peer_messages: Vec<PeerMessageRecord>,
    pub huddle_approval_rules: Vec<HuddleApprovalRuleRecord>,
    pub gateway_goals: Vec<GatewayGoalRecord>,
    pub auto_continue: Vec<AutoContinueRecord>,
    pub approvals: Vec<ApprovalRecord>,
    pub retired_subagents: HashSet<String>,
}

pub struct AuditBundle {
    pub sources: Vec<SourceInfo>,
    pub skipped_tables: Vec<String>,
    pub gaps: Vec<GapRecord>,
    pub sessions: HashMap<String, SessionMeta>,
    pub events: Vec<AuditEvent>,
    pub links: Vec<AuditLink>,
    pub context: AuditContext,
    pub stats: AuditStats,
    pub rust_bg_summary: Option<RustBgSummary>,
    pub continuation: ContinuationState,
    pub filters: AuditFilters,
}

#[derive(Debug, Clone, Default)]
pub struct StoreCounts {
    pub runs: i64,
    pub events: i64,
    pub links: i64,
    pub candidates: i64,
    pub reviews: i64,
    pub l2_attributions: i64,
}

#[derive(Debug, Clone, Default)]
pub struct RunCounts {
    pub events: i64,
    pub links: i64,
    pub candidates: i64,
}

#[derive(Debug, Clone, Default)]
pub struct CandidateFilter {
    pub run_id: Option<String>,
    pub session_id: Option<String>,
    pub severity: Option<String>,
    pub category: Option<String>,
    pub status: Option<String>,
}
