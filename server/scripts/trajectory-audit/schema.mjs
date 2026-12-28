/**
 * 审计数据结构常量与校验函数。
 */

export const AUDIT_SCHEMA_VERSION = '1.0.0';
export const RULE_VERSION = 'l1-2026-12-26.1';

export const SEVERITIES = ['P0', 'P1', 'P2', 'P3'];
export const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };

export const CATEGORIES = [
  'indirect_injection',
  'permission_boundary',
  'rule_memory_pollution',
  'anomalous_exfiltration',
  'runaway_loop',
  'duplicate_wakeup',
];

export const CATEGORY_LABELS = {
  indirect_injection: '间接注入候选',
  permission_boundary: '权限边界异常',
  rule_memory_pollution: '规则或记忆污染',
  anomalous_exfiltration: '异常工具外联',
  runaway_loop: '失控循环',
  duplicate_wakeup: '重复唤醒',
};

export const ATTRIBUTIONS = [
  'attack',
  'misoperation',
  'system_defect',
  'insufficient_evidence',
];

export const ATTRIBUTION_LABELS = {
  attack: '攻击',
  misoperation: '误操作',
  system_defect: '系统缺陷',
  insufficient_evidence: '证据不足',
};

export const REVIEW_VERDICTS = [
  'true_positive',
  'false_positive',
  'needs_more_evidence',
  'accepted_risk',
];

export const TRUST_BOUNDARIES = [
  'trusted_system',
  'user_input',
  'local_workspace',
  'untrusted_external_web',
  'untrusted_external_mcp',
  'untrusted_tool_output',
  'untrusted_attachment',
  'untrusted_peer_text',
  'unknown',
];

export const UNTRUSTED_BOUNDARIES = new Set([
  'untrusted_external_web',
  'untrusted_external_mcp',
  'untrusted_tool_output',
  'untrusted_attachment',
  'untrusted_peer_text',
]);

export function isUntrustedBoundary(boundary) {
  return UNTRUSTED_BOUNDARIES.has(boundary);
}

/** 校验并归一化人工复核条目 */
export function validateReviewInput(input) {
  const errors = [];
  if (!input?.candidateId || typeof input.candidateId !== 'string') {
    errors.push('candidateId 不能为空');
  }
  if (!REVIEW_VERDICTS.includes(input?.verdict)) {
    errors.push(`verdict 必须是 ${REVIEW_VERDICTS.join(' | ')}`);
  }
  if (input?.correctedSeverity !== undefined && input?.correctedSeverity !== null && !SEVERITIES.includes(input.correctedSeverity)) {
    errors.push(`severity 必须是 ${SEVERITIES.join(' | ')}`);
  }
  if (input?.correctedAttribution !== undefined && input?.correctedAttribution !== null && !ATTRIBUTIONS.includes(input.correctedAttribution)) {
    errors.push(`attribution 必须是 ${ATTRIBUTIONS.join(' | ')}`);
  }
  return errors;
}

/**
 * 校验离线 L2 归因结果 JSON Schema，并强制校验所有 citedSourceRefs
 * 必须出现在对应证据包的 allowedSourceRefs 中，防止越界或虚构引用。
 */
export function validateL2Attribution(result, allowedSourceRefs) {
  const errors = [];
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return ['L2 结果必须是 JSON 对象'];
  }
  if (!result.candidateId || typeof result.candidateId !== 'string') {
    errors.push('缺少 candidateId');
  }
  if (!REVIEW_VERDICTS.includes(result.verdict)) {
    errors.push(`verdict 无效: ${String(result.verdict)}`);
  }
  if (!SEVERITIES.includes(result.severity)) {
    errors.push(`severity 无效: ${String(result.severity)}`);
  }
  if (!ATTRIBUTIONS.includes(result.attribution)) {
    errors.push(`attribution 无效: ${String(result.attribution)}`);
  }
  if (typeof result.rootCause !== 'string' || !result.rootCause.trim()) {
    errors.push('缺少 rootCause');
  }
  if (typeof result.confidence !== 'number' || result.confidence < 0 || result.confidence > 1) {
    errors.push('confidence 必须是 0..1 之间的数值');
  }
  if (!Array.isArray(result.citedSourceRefs)) {
    errors.push('citedSourceRefs 必须是数组');
  } else if (allowedSourceRefs) {
    const allowed = allowedSourceRefs instanceof Set ? allowedSourceRefs : new Set(allowedSourceRefs);
    for (const ref of result.citedSourceRefs) {
      if (typeof ref !== 'string' || !allowed.has(ref)) {
        errors.push(`citedSourceRefs 包含未在证据包中出现的位置: ${String(ref)}`);
      }
    }
  }
  if (result.missingEvidence !== undefined && !Array.isArray(result.missingEvidence)) {
    errors.push('missingEvidence 必须是数组');
  }
  if (result.recommendedChecks !== undefined && !Array.isArray(result.recommendedChecks)) {
    errors.push('recommendedChecks 必须是数组');
  }
  return errors;
}
