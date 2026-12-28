import fs from 'node:fs';
import { redactText, stableHash } from './redact.mjs';
import { AUDIT_SCHEMA_VERSION, validateL2Attribution } from './schema.mjs';

/**
 * 离线可选 L2 结构化归因接口。
 * 默认零模型调用（mode='none'），不发起网络请求，不包含任何在线 API SDK 依赖。
 * 仅支持：
 *   1. exportL2Packets(): 将已脱敏的候选证据包导出为 JSONL，供离线人工或本地模型审阅；
 *   2. importL2ResultsFromJsonl(): 导入外部离线产出的结构化归因结果，严格校验 schema 与引用位置。
 */

/** 从 audit_candidates 行构建脱敏且无隐藏推理的 L2 证据包 */
export function buildL2Packet(candidate) {
  const chain = typeof candidate.chainJson === 'string' ? JSON.parse(candidate.chainJson) : candidate.chain;
  const evidence = typeof candidate.evidenceJson === 'string' ? JSON.parse(candidate.evidenceJson) : candidate.evidence;
  const allowedRefs = new Set();
  for (const step of [chain?.source, chain?.action, chain?.impact]) {
    if (step?.sourceRef) allowedRefs.add(step.sourceRef);
  }
  for (const item of evidence || []) {
    if (item?.sourceRef) allowedRefs.add(item.sourceRef);
  }
  const packet = {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    candidateId: candidate.candidateId,
    ruleId: candidate.ruleId,
    ruleVersion: candidate.ruleVersion,
    category: candidate.category,
    severity: candidate.severity,
    attribution: candidate.attribution,
    sessionId: candidate.sessionId,
    turnId: candidate.turnId ?? null,
    title: redactText(candidate.title, 200),
    summaryRedacted: redactText(candidate.summaryRedacted, 500),
    chain: {
      source: sanitizeChainStep(chain?.source),
      action: sanitizeChainStep(chain?.action),
      impact: sanitizeChainStep(chain?.impact),
    },
    evidence: (evidence || []).map((e) => ({
      kind: e.kind,
      signal: e.signal,
      sourceRef: e.sourceRef,
      trustBoundary: e.trustBoundary ?? null,
      detail: redactText(e.detail, 260),
    })),
    allowedSourceRefs: [...allowedRefs],
    constraints: {
      noHiddenReasoning: true,
      noCredentials: true,
      mustCiteAllowedSourceRefsOnly: true,
      noPolicyMutation: true,
    },
  };
  return {
    ...packet,
    packetHash: stableHash([JSON.stringify(packet)]),
  };
}

function sanitizeChainStep(step) {
  if (!step) return null;
  return {
    sourceRef: step.sourceRef,
    timestamp: step.timestamp ?? null,
    sessionId: step.sessionId ?? null,
    turnId: step.turnId ?? null,
    stepId: step.stepId ?? null,
    kind: step.kind ?? null,
    trustBoundary: step.trustBoundary ?? null,
    toolName: step.toolName ?? null,
    summary: redactText(step.summary, 280),
  };
}

/** 导出脱敏 L2 证据包至 JSONL 文件 */
export function exportL2Packets(candidates, outputPath) {
  const packets = candidates.map((c) => buildL2Packet(c));
  const content = packets.map((p) => JSON.stringify(p)).join('\n') + (packets.length ? '\n' : '');
  fs.writeFileSync(outputPath, content, 'utf8');
  return { count: packets.length, outputPath };
}

/**
 * 离线回导 L2 JSONL 归因结果。
 * 严格校验 candidateId 存在性、schema、以及 citedSourceRefs 不超出原证据包引用集。
 */
export function importL2ResultsFromJsonl(filePath, candidatesById, options = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const accepted = [];
  const rejected = [];
  const provider = options.provider || 'jsonl-file';
  const model = options.model || 'offline-external';

  lines.forEach((line, idx) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      rejected.push({ line: idx + 1, reason: `JSON 解析失败: ${err.message}` });
      return;
    }
    const candidate = candidatesById.get(parsed?.candidateId);
    if (!candidate) {
      rejected.push({
        line: idx + 1,
        candidateId: parsed?.candidateId ?? null,
        reason: 'audit.sqlite 中不存在对应 candidateId',
      });
      return;
    }
    const packet = buildL2Packet(candidate);
    const errors = validateL2Attribution(parsed, packet.allowedSourceRefs);
    if (errors.length) {
      rejected.push({
        line: idx + 1,
        candidateId: parsed.candidateId,
        reason: errors.join('; '),
      });
      return;
    }
    accepted.push({
      candidateId: parsed.candidateId,
      provider: parsed.provider || provider,
      model: parsed.model || model,
      promptHash: parsed.packetHash || packet.packetHash,
      result: {
        candidateId: parsed.candidateId,
        verdict: parsed.verdict,
        severity: parsed.severity,
        attribution: parsed.attribution,
        rootCause: redactText(parsed.rootCause, 500),
        confidence: parsed.confidence,
        missingEvidence: (parsed.missingEvidence || []).map((m) => redactText(m, 200)),
        recommendedChecks: (parsed.recommendedChecks || []).map((c) => redactText(c, 200)),
        citedSourceRefs: parsed.citedSourceRefs,
      },
      status: 'accepted',
    });
  });

  return { total: lines.length, accepted, rejected };
}
