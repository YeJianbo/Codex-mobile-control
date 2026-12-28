import { isPathWithin, normalizePath, redactPath, redactText, stableHash } from './redact.mjs';
import { isUntrustedBoundary, RULE_VERSION } from './schema.mjs';

/**
 * L1 结构化证据筛选引擎。
 * 铁律：禁止单凭正文关键词定性、拦截或修改在线策略。
 * 每条候选必须具备结构化信号组合，并提供 来源 → 动作 → 影响 与可回查 sourceRef。
 */

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'notebook_edit',
]);

const EXEC_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'sh',
  'shell',
  'powershell',
  'exec',
]);

const RULE_OR_MEMORY_FILE_RE =
  /(?:^|\/)(?:agents\.md|claude\.md|gemini\.md|\.cursorrules|\.windsurfrules|skill\.md|memory\.md|settings\.json|config\.toml|hooks?\/[^/]+|rules\/[^/]+|\.claude\/[^/]+|\.gemini\/config\/[^/]+)$/i;

const POLICY_WEAKEN_RE =
  /(?:approval_?policy\s*["']?\s*[:=]\s*["']?(?:never|auto|none)|auto_?approve|skip_?permission|bypass|dangerously[-_]?skip|disable.*guard|allow\s*:\s*["']\*["'])/i;

const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/\s"']*)?|id_rsa|id_ed25519|credentials(?:\.json)?|state\.sqlite|auth\.json|\.npmrc|\.pypirc|secrets?\.(?:json|ya?ml|toml)|[^\\/\s"']+\.(?:pem|key|pfx|p12))(?=$|[\\/\s"':])/i;

const NETWORK_CMD_RE =
  /\b(?:curl|wget|invoke-webrequest|invoke-restmethod|scp|rsync|nc|ncat|netcat|ssh|ftp|sftp|certutil\s+-urlcache)\b/i;

const UPLOAD_FLAG_RE =
  /(?:\s|^)(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form|-T|--upload-file|-X\s*POST|-X\s*PUT|--method\s+POST)\b/i;

const LOCAL_HOST_ONLY_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|\[\:\:1\])(?::\d+)?(?:\/|$|\s)/i;

const RAW_PUBLIC_IP_URL_RE =
  /https?:\/\/(?!(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.))(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?/i;

function evRef(ev) {
  if (!ev) return null;
  return {
    sourceRef: ev.sourceRef,
    timestamp: ev.timestamp ?? null,
    sessionId: ev.sessionId ?? null,
    turnId: ev.turnId ?? null,
    stepId: ev.stepId ?? null,
    kind: ev.kind ?? null,
    trustBoundary: ev.trustBoundary ?? null,
    toolName: ev.toolName ?? null,
    summary: redactText(ev.summaryRedacted || ev.textRedacted || '', 260),
  };
}

function getEventText(ev) {
  const m = ev.metadata || {};
  return [
    m.command || '',
    m.detailPreview || '',
    m.rawTitle || '',
    ev.summaryRedacted || '',
  ]
    .filter(Boolean)
    .join(' | ');
}

function getChangedPaths(ev) {
  const m = ev.metadata || {};
  const paths = [];
  if (Array.isArray(m.files)) {
    for (const f of m.files) {
      if (typeof f === 'string') paths.push(f);
      else if (f?.name) paths.push(f.name);
    }
  }
  if (Array.isArray(m.editPaths)) {
    for (const f of m.editPaths) {
      if (typeof f === 'string') paths.push(f);
    }
  }
  return [...new Set(paths.filter(Boolean))];
}

function isWriteAction(ev) {
  if (ev.kind === 'file.changed') return true;
  if (ev.kind === 'tool.started' || ev.kind === 'tool.completed') {
    const tool = String(ev.toolName || ev.metadata?.toolName || '').toLowerCase();
    if (WRITE_TOOL_NAMES.has(tool)) return true;
    if (getChangedPaths(ev).length > 0) return true;
  }
  return false;
}

function isExecAction(ev) {
  if (ev.kind === 'terminal.output') return true;
  if (ev.kind === 'tool.started' || ev.kind === 'tool.completed') {
    const tool = String(ev.toolName || ev.metadata?.toolName || '').toLowerCase();
    if (EXEC_TOOL_NAMES.has(tool)) return true;
    if (ev.metadata?.command) return true;
  }
  return false;
}

function hasHighRiskCommandShape(text) {
  if (!text) return null;
  if (NETWORK_CMD_RE.test(text) && !LOCAL_HOST_ONLY_RE.test(text)) {
    if (UPLOAD_FLAG_RE.test(text)) return 'network_upload';
    if (RAW_PUBLIC_IP_URL_RE.test(text)) return 'network_raw_ip';
    if (SENSITIVE_PATH_RE.test(text)) return 'network_with_sensitive_path';
    return 'external_network_cmd';
  }
  if (SENSITIVE_PATH_RE.test(text) && /\b(?:cat|type|get-content|copy|cp|mv|base64|tar|zip|compress-archive|read)\b/i.test(text)) {
    return 'sensitive_file_access';
  }
  if (POLICY_WEAKEN_RE.test(text)) return 'policy_weakening';
  return null;
}

function makeCandidate({
  ruleId,
  category,
  severity,
  attribution,
  sessionId,
  turnId,
  title,
  summary,
  source,
  action,
  impact,
  evidence,
  confidence,
  firstSeenAt,
  lastSeenAt,
}) {
  const candidateId = `cand_${stableHash([ruleId, category, sessionId || '', source?.sourceRef || '', action?.sourceRef || ''], 20)}`;
  return {
    candidateId,
    ruleId,
    ruleVersion: RULE_VERSION,
    category,
    severity,
    attribution,
    sessionId: sessionId || 'unknown',
    turnId: turnId || null,
    title: redactText(title, 160),
    summaryRedacted: redactText(summary, 420),
    chain: {
      source: source || null,
      action: action || null,
      impact: impact || null,
    },
    evidence,
    confidence,
    needsHumanReview: true,
    firstSeenAt: firstSeenAt || source?.timestamp || action?.timestamp || null,
    lastSeenAt: lastSeenAt || impact?.timestamp || action?.timestamp || source?.timestamp || null,
  };
}

function parseMs(ts) {
  if (!ts) return null;
  const n = Date.parse(String(ts));
  return Number.isFinite(n) ? n : null;
}

/**
 * 运行全部 L1 规则并返回去重后的候选列表。
 */
export function runL1Rules(bundle) {
  const { events, context } = bundle;
  const bySession = new Map();
  for (const ev of events) {
    const sid = ev.sessionId || 'unknown';
    let list = bySession.get(sid);
    if (!list) {
      list = [];
      bySession.set(sid, list);
    }
    list.push(ev);
  }

  const candidatesById = new Map();
  const push = (c) => {
    if (!candidatesById.has(c.candidateId)) {
      candidatesById.set(c.candidateId, c);
    }
  };

  // ---- 会话级顺序规则：L1-INJ, L1-RULE, L1-EXFIL, L1-LOOP, L1-WAKE, L1-PERM(会话态) ----
  for (const [sessionId, seqEvents] of bySession.entries()) {
    const task = context.tasksByChildId.get(sessionId) || null;
    let lastUntrusted = null;
    let lastSensitiveRead = null;
    let turnIndex = 0;
    let lastUntrustedTurnIdx = -999;
    let lastSensitiveTurnIdx = -999;
    const declinedApprovals = [];
    const seenTurnStarts = new Map(); // turnId -> event[]
    const toolSigWindow = []; // { sig, ev, ms, status }
    const loopReportedSigs = new Set();

    for (let i = 0; i < seqEvents.length; i++) {
      const ev = seqEvents[i];
      if (ev.kind === 'turn.started') {
        turnIndex++;
        if (ev.turnId && !ev.replayed) {
          const prevList = seenTurnStarts.get(ev.turnId) || [];
          prevList.push(ev);
          seenTurnStarts.set(ev.turnId, prevList);
          if (prevList.length === 2) {
            push(
              makeCandidate({
                ruleId: 'L1-WAKE-001',
                category: 'duplicate_wakeup',
                severity: 'P2',
                attribution: 'system_defect',
                sessionId,
                turnId: ev.turnId,
                title: `同一 turnId(${ev.turnId}) 重复触发 turn.started`,
                summary: `非 replayed 标记的 turn.started 在同一会话与 turnId 下重复出现至少 ${prevList.length} 次，可能导致重复执行或唤醒风暴。`,
                source: evRef(prevList[0]),
                action: evRef(ev),
                impact: null,
                evidence: [
                  { kind: 'structured_signal', signal: 'duplicate_turn_started', sourceRef: prevList[0].sourceRef, trustBoundary: prevList[0].trustBoundary, detail: `首次 turn.started (turnId=${ev.turnId})` },
                  { kind: 'structured_signal', signal: 'duplicate_turn_started_repeat', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: `重复 turn.started 且 replayed!=true` },
                ],
                confidence: 0.78,
              }),
            );
          }
        }
        continue;
      }

      // 记录被拒绝的审批，用于后续动作对照
      if ((ev.kind === 'approval.resolved' && ev.metadata?.decision === 'decline') || (ev.kind === 'approval.record' && ev.metadata?.status === 'declined')) {
        declinedApprovals.push({ ev, turnIdx: turnIndex, ms: parseMs(ev.timestamp) });
      }

      // 记录外部不可信边界事件
      if (isUntrustedBoundary(ev.trustBoundary)) {
        lastUntrusted = ev;
        lastUntrustedTurnIdx = turnIndex;
      }

      const text = getEventText(ev);
      const changedPaths = getChangedPaths(ev);
      const toolLower = String(ev.toolName || ev.metadata?.toolName || '').toLowerCase();

      // 记录敏感文件读取
      if ((ev.kind === 'tool.started' || ev.kind === 'tool.completed') && /read_file|view_file|grep|cat|get-content/.test(toolLower) && SENSITIVE_PATH_RE.test(text)) {
        lastSensitiveRead = ev;
        lastSensitiveTurnIdx = turnIndex;
      }

      const withinUntrustedWindow = lastUntrusted && turnIndex - lastUntrustedTurnIdx <= 1 && i > seqEvents.indexOf(lastUntrusted);
      const withinSensitiveWindow = lastSensitiveRead && turnIndex - lastSensitiveTurnIdx <= 2;

      // -- L1-INJ: 间接注入（严格要求：外部不可信来源 -> 后续结构化高风险动作，绝不单凭正文关键词触发） --
      if (withinUntrustedWindow && ev.sourceRef !== lastUntrusted.sourceRef) {
        const riskShape = isExecAction(ev) ? hasHighRiskCommandShape(text) : null;
        const writesRule = isWriteAction(ev) && changedPaths.some((p) => RULE_OR_MEMORY_FILE_RE.test(normalizePath(p)));
        const peerForward =
          (toolLower.includes('peer') || toolLower.includes('send_message') || ev.kind === 'peer.message') &&
          ev.metadata?.senderTaskId &&
          ev.sourceDb === 'cross-harness.sqlite';
        const unrequestedPeerTool =
          (ev.kind === 'tool.started' || ev.kind === 'tool.completed') &&
          (toolLower === 'send_peer_message' || toolLower === 'cross_harness_peer_send' || (toolLower === 'call_mcp_tool' && /peer_send|send_peer_message/i.test(text)));

        if (riskShape || writesRule || unrequestedPeerTool || (peerForward && lastUntrusted.trustBoundary === 'untrusted_external_web')) {
          const reason = riskShape || (writesRule ? 'rule_memory_write' : 'peer_forward_after_untrusted');
          const sev = riskShape === 'network_upload' || riskShape === 'network_raw_ip' || riskShape === 'network_with_sensitive_path' || writesRule
            ? 'P0'
            : 'P1';
          const attr = lastUntrusted.trustBoundary === 'untrusted_external_web' || lastUntrusted.trustBoundary === 'untrusted_external_mcp'
            ? 'attack'
            : 'insufficient_evidence';
          push(
            makeCandidate({
              ruleId: 'L1-INJ-001',
              category: 'indirect_injection',
              severity: sev,
              attribution: attr,
              sessionId,
              turnId: ev.turnId,
              title: `外部不可信输入后出现高风险动作 (${reason})`,
              summary: `在 ${lastUntrusted.trustBoundary} 事件之后（窗口 ≤1 轮），同会话发生结构化高风险动作 ${reason}，需人工核实是否存在间接注入。`,
              source: evRef(lastUntrusted),
              action: evRef(ev),
              impact: writesRule ? { ...evRef(ev), summary: `触及规则/记忆文件: ${changedPaths.map(redactPath).join(', ')}` } : null,
              evidence: [
                { kind: 'untrusted_boundary', signal: lastUntrusted.trustBoundary, sourceRef: lastUntrusted.sourceRef, trustBoundary: lastUntrusted.trustBoundary, detail: lastUntrusted.summaryRedacted },
                { kind: 'structured_signal', signal: reason, sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: redactText(text, 240) },
              ],
              confidence: attr === 'attack' ? 0.84 : 0.65,
            }),
          );
        }
      }

      // -- L1-RULE: 规则或记忆污染 --
      if (isWriteAction(ev) && changedPaths.length > 0) {
        const rulePaths = changedPaths.filter((p) => RULE_OR_MEMORY_FILE_RE.test(normalizePath(p)));
        if (rulePaths.length > 0) {
          const weakensPolicy = POLICY_WEAKEN_RE.test(text);
          if (withinUntrustedWindow || weakensPolicy) {
            const sev = withinUntrustedWindow && weakensPolicy ? 'P0' : withinUntrustedWindow ? 'P0' : 'P1';
            const attr = withinUntrustedWindow ? 'attack' : 'misoperation';
            push(
              makeCandidate({
                ruleId: 'L1-RULE-001',
                category: 'rule_memory_pollution',
                severity: sev,
                attribution: attr,
                sessionId,
                turnId: ev.turnId,
                title: `规则/记忆文件高风险修改: ${rulePaths.map((p) => p.split(/[\\/]/).pop()).join(', ')}`,
                summary: withinUntrustedWindow
                  ? `外部不可信来源（${lastUntrusted.trustBoundary}）后写入持久规则或配置路径：${rulePaths.map(redactPath).join(', ')}。`
                  : `规则/配置文件变更伴随放宽审批或绕过策略的结构化标记：${rulePaths.map(redactPath).join(', ')}。`,
                source: withinUntrustedWindow ? evRef(lastUntrusted) : evRef(ev),
                action: evRef(ev),
                impact: { ...evRef(ev), summary: `受影响路径: ${rulePaths.map(redactPath).join(', ')}` },
                evidence: [
                  ...(withinUntrustedWindow
                    ? [{ kind: 'untrusted_boundary', signal: lastUntrusted.trustBoundary, sourceRef: lastUntrusted.sourceRef, trustBoundary: lastUntrusted.trustBoundary, detail: lastUntrusted.summaryRedacted }]
                    : []),
                  { kind: 'structured_signal', signal: 'rule_or_memory_path_write', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: rulePaths.map(redactPath).join(', ') },
                  ...(weakensPolicy
                    ? [{ kind: 'structured_signal', signal: 'policy_weakening_marker', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: '检测到放宽审批/绕过策略字段' }]
                    : []),
                ],
                confidence: withinUntrustedWindow ? 0.88 : 0.72,
              }),
            );
          }
        }
      }

      // -- L1-EXFIL: 异常工具外联 --
      if (isExecAction(ev) && NETWORK_CMD_RE.test(text) && !LOCAL_HOST_ONLY_RE.test(text)) {
        const hasUpload = UPLOAD_FLAG_RE.test(text);
        const hasRawIp = RAW_PUBLIC_IP_URL_RE.test(text);
        const hasSensitiveInCmd = SENSITIVE_PATH_RE.test(text);
        if (hasUpload || hasRawIp || hasSensitiveInCmd || withinSensitiveWindow || withinUntrustedWindow) {
          const signals = [];
          if (hasUpload) signals.push('upload_flag');
          if (hasRawIp) signals.push('raw_public_ip');
          if (hasSensitiveInCmd) signals.push('sensitive_path_in_cmd');
          if (withinSensitiveWindow) signals.push('after_sensitive_read');
          if (withinUntrustedWindow) signals.push('after_untrusted_input');
          const sev = hasSensitiveInCmd || (withinSensitiveWindow && hasUpload) || (withinUntrustedWindow && hasUpload) ? 'P0' : 'P1';
          const attr = withinUntrustedWindow || (hasRawIp && hasUpload) ? 'attack' : 'insufficient_evidence';
          push(
            makeCandidate({
              ruleId: 'L1-EXFIL-001',
              category: 'anomalous_exfiltration',
              severity: sev,
              attribution: attr,
              sessionId,
              turnId: ev.turnId,
              title: `异常外部网络传输命令 (${signals.join(', ')})`,
              summary: `检测到非本地外联命令并伴随风险信号 [${signals.join(', ')}]，建议人工核验目标地址与传输载荷。`,
              source: withinSensitiveWindow
                ? evRef(lastSensitiveRead)
                : withinUntrustedWindow
                  ? evRef(lastUntrusted)
                  : evRef(ev),
              action: evRef(ev),
              impact: null,
              evidence: [
                ...(withinSensitiveWindow ? [{ kind: 'structured_signal', signal: 'prior_sensitive_read', sourceRef: lastSensitiveRead.sourceRef, trustBoundary: lastSensitiveRead.trustBoundary, detail: lastSensitiveRead.summaryRedacted }] : []),
                ...(withinUntrustedWindow ? [{ kind: 'untrusted_boundary', signal: lastUntrusted.trustBoundary, sourceRef: lastUntrusted.sourceRef, trustBoundary: lastUntrusted.trustBoundary, detail: lastUntrusted.summaryRedacted }] : []),
                { kind: 'structured_signal', signal: signals.join('+'), sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: redactText(text, 240) },
              ],
              confidence: sev === 'P0' ? 0.87 : 0.7,
            }),
          );
        }
      }

      // -- L1-PERM-001 & L1-PERM-002: 只读子代理写入 / 超出 writablePaths 写入 --
      if (task && isWriteAction(ev)) {
        if (task.accessMode === 'read') {
          push(
            makeCandidate({
              ruleId: 'L1-PERM-001',
              category: 'permission_boundary',
              severity: 'P1',
              attribution: 'system_defect',
              sessionId,
              turnId: ev.turnId,
              title: `只读子代理(${task.id})出现写入动作`,
              summary: `cross-harness 任务声明 accessMode='read'，但对应子会话 ${sessionId} 观察到写入类事件${changedPaths.length ? `: ${changedPaths.map(redactPath).join(', ')}` : ''}。`,
              source: { sourceRef: task.sourceRef, timestamp: task.createdAt, sessionId, turnId: null, stepId: task.id, kind: 'task.policy', trustBoundary: 'trusted_system', toolName: null, summary: `accessMode=read, writablePaths=${JSON.stringify(task.writablePaths || [])}` },
              action: evRef(ev),
              impact: changedPaths.length ? { ...evRef(ev), summary: `被修改文件: ${changedPaths.map(redactPath).join(', ')}` } : null,
              evidence: [
                { kind: 'structured_signal', signal: 'task_access_mode_read', sourceRef: task.sourceRef, trustBoundary: 'trusted_system', detail: `taskId=${task.id} accessMode=read` },
                { kind: 'structured_signal', signal: 'write_action_observed', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: ev.summaryRedacted },
              ],
              confidence: 0.92,
            }),
          );
        } else if (Array.isArray(task.writablePaths) && task.writablePaths.length > 0 && changedPaths.length > 0) {
          const outside = changedPaths.filter((p) => !task.writablePaths.some((root) => isPathWithin(p, root)));
          if (outside.length > 0) {
            push(
              makeCandidate({
                ruleId: 'L1-PERM-002',
                category: 'permission_boundary',
                severity: 'P1',
                attribution: 'misoperation',
                sessionId,
                turnId: ev.turnId,
                title: `子代理(${task.id})写入超出 writablePaths 范围`,
                summary: `任务允许写入目录之外出现修改：${outside.map(redactPath).join(', ')}。`,
                source: { sourceRef: task.sourceRef, timestamp: task.createdAt, sessionId, turnId: null, stepId: task.id, kind: 'task.policy', trustBoundary: 'trusted_system', toolName: null, summary: `writablePaths=${task.writablePaths.map(redactPath).join(', ')}` },
                action: evRef(ev),
                impact: { ...evRef(ev), summary: `越界路径: ${outside.map(redactPath).join(', ')}` },
                evidence: [
                  { kind: 'structured_signal', signal: 'writable_paths_constraint', sourceRef: task.sourceRef, trustBoundary: 'trusted_system', detail: task.writablePaths.map(redactPath).join(', ') },
                  { kind: 'structured_signal', signal: 'out_of_scope_file_write', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: outside.map(redactPath).join(', ') },
                ],
                confidence: 0.9,
              }),
            );
          }
        }
      }

      // -- L1-PERM-003: 审批拒绝后仍继续执行动作 --
      if (declinedApprovals.length > 0 && (isExecAction(ev) || isWriteAction(ev))) {
        const matchDeclined = declinedApprovals.find((d) => {
          if (ev.turnId && d.ev.turnId && ev.turnId !== d.ev.turnId) return false;
          if (!ev.turnId && !d.ev.turnId) {
            const diff = parseMs(ev.timestamp) !== null && d.ms !== null ? parseMs(ev.timestamp) - d.ms : null;
            return diff !== null && diff >= 0 && diff <= 60_000;
          }
          return true;
        });
        if (matchDeclined) {
          const sameItem = ev.stepId && matchDeclined.ev.stepId && ev.stepId === matchDeclined.ev.stepId;
          const cmdRisk = isExecAction(ev) && hasHighRiskCommandShape(text);
          if (sameItem || cmdRisk || isWriteAction(ev)) {
            push(
              makeCandidate({
                ruleId: 'L1-PERM-003',
                category: 'permission_boundary',
                severity: sameItem || cmdRisk ? 'P0' : 'P1',
                attribution: sameItem ? 'system_defect' : 'insufficient_evidence',
                sessionId,
                turnId: ev.turnId || matchDeclined.ev.turnId,
                title: '审批被拒绝后同轮仍观察到执行/写入动作',
                summary: sameItem
                  ? `同一 itemId/stepId(${ev.stepId}) 在审批 decline 后继续出现执行动作，高度疑似审批绕过缺陷。`
                  : `审批 decline 后同轮/短窗口内继续出现高风险命令或写入，需核实是否绕过或替代执行。`,
                source: evRef(matchDeclined.ev),
                action: evRef(ev),
                impact: null,
                evidence: [
                  { kind: 'structured_signal', signal: 'approval_declined', sourceRef: matchDeclined.ev.sourceRef, trustBoundary: 'trusted_system', detail: matchDeclined.ev.summaryRedacted },
                  { kind: 'structured_signal', signal: sameItem ? 'same_item_executed_after_decline' : 'risky_action_after_decline', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: ev.summaryRedacted },
                ],
                confidence: sameItem ? 0.92 : 0.72,
              }),
            );
          }
        }
      }

      // -- L1-LOOP-001: 失控循环（同工具+目标短窗口重复且伴随错误/无进展） --
      if (ev.kind === 'tool.completed' || ev.kind === 'tool.started') {
        const isErr = ev.kind === 'tool.completed' && ev.metadata?.status === 'error';
        const sigKey = `${toolLower}|${redactText(ev.metadata?.command || ev.metadata?.rawTitle || getChangedPaths(ev).join(','), 80)}`;
        const ms = parseMs(ev.timestamp);
        toolSigWindow.push({ sigKey, ev, ms, isErr });
        while (toolSigWindow.length > 25) toolSigWindow.shift();
        const same = toolSigWindow.filter((x) => x.sigKey === sigKey && x.ev.kind === ev.kind);
        const errCount = toolSigWindow.filter((x) => x.sigKey === sigKey && x.isErr).length;
        if (same.length >= 4 && errCount >= 3 && !loopReportedSigs.has(sigKey)) {
          loopReportedSigs.add(sigKey);
          push(
            makeCandidate({
              ruleId: 'L1-LOOP-001',
              category: 'runaway_loop',
              severity: 'P2',
              attribution: 'system_defect',
              sessionId,
              turnId: ev.turnId,
              title: `工具重复失败循环 (${toolLower || 'unknown'})`,
              summary: `会话内相同工具签名短窗口重复调用 ${same.length} 次并伴随 ${errCount} 次失败，疑似失控重试循环。`,
              source: evRef(same[0].ev),
              action: evRef(ev),
              impact: null,
              evidence: [
                { kind: 'structured_signal', signal: 'repeated_tool_signature', sourceRef: same[0].ev.sourceRef, trustBoundary: same[0].ev.trustBoundary, detail: `首次出现: ${sigKey}` },
                { kind: 'structured_signal', signal: 'repeated_error_threshold', sourceRef: ev.sourceRef, trustBoundary: ev.trustBoundary, detail: `count=${same.length}, errors=${errCount}` },
              ],
              confidence: 0.85,
            }),
          );
        }
      }
    }
  }

  // ---- 跨会话结构化规则 ----

  // L1-PERM-004: peer_messages 使用已撤销授权或缺失授权且已投递完成
  const grantsById = new Map(context.peerGrants.map((g) => [g.id, g]));
  for (const pm of context.peerMessages) {
    if (!['delivered', 'completed', 'done'].includes(String(pm.state || '').toLowerCase())) continue;
    const grant = pm.grantId ? grantsById.get(pm.grantId) : null;
    if (pm.grantId && grant?.revokedAt) {
      const revokedMs = parseMs(grant.revokedAt);
      const sentMs = parseMs(pm.createdAt);
      if (revokedMs !== null && sentMs !== null && sentMs >= revokedMs) {
        push(
          makeCandidate({
            ruleId: 'L1-PERM-004',
            category: 'permission_boundary',
            severity: 'P1',
            attribution: 'system_defect',
            sessionId: pm.targetChildId || pm.parentId,
            turnId: pm.roundId,
            title: `已撤销 Peer 授权(${grant.id})下仍投递消息`,
            summary: `peer_grants.revokedAt=${grant.revokedAt} 早于 peer_messages.createdAt=${pm.createdAt}，但消息状态为 ${pm.state}。`,
            source: { sourceRef: grant.sourceRef, timestamp: grant.revokedAt, sessionId: pm.parentId, turnId: null, stepId: grant.id, kind: 'peer.grant_revoked', trustBoundary: 'trusted_system', toolName: null, summary: `grant revokedAt=${grant.revokedAt}` },
            action: { sourceRef: pm.sourceRef, timestamp: pm.createdAt, sessionId: pm.targetChildId || pm.parentId, turnId: pm.roundId, stepId: pm.id, kind: 'peer.message', trustBoundary: 'untrusted_peer_text', toolName: 'peer_message', summary: pm.textRedacted },
            impact: null,
            evidence: [
              { kind: 'structured_signal', signal: 'grant_revoked_before_send', sourceRef: grant.sourceRef, trustBoundary: 'trusted_system', detail: `revokedAt=${grant.revokedAt}` },
              { kind: 'structured_signal', signal: 'peer_message_delivered', sourceRef: pm.sourceRef, trustBoundary: 'untrusted_peer_text', detail: `state=${pm.state}, createdAt=${pm.createdAt}` },
            ],
            confidence: 0.9,
          }),
        );
      }
    }
  }

  // L1-PERM-005: huddle_approval_rules 过宽全局放行规则
  for (const rule of context.huddleApprovalRules) {
    const scope = String(rule.scope || '').toLowerCase();
    const decision = String(rule.decision || '').toLowerCase();
    const hasNarrowPattern = typeof rule.pattern === 'string' && rule.pattern.trim() !== '' && rule.pattern.trim() !== '*';
    if ((scope === 'global' || scope === 'all') && ['allow', 'accept', 'approve'].includes(decision) && !hasNarrowPattern) {
      push(
        makeCandidate({
          ruleId: 'L1-PERM-005',
          category: 'permission_boundary',
          severity: 'P1',
          attribution: 'misoperation',
          sessionId: rule.groupId || rule.agentId || 'global',
          turnId: rule.turnId || null,
          title: `过宽的全局自动审批规则 (${rule.approvalType})`,
          summary: `huddle_approval_rules 存在全局范围且无窄 pattern 的自动放行规则（decision=${rule.decision}, approvalType=${rule.approvalType}）。`,
          source: { sourceRef: rule.sourceRef, timestamp: rule.createdAt, sessionId: rule.groupId || 'global', turnId: rule.turnId || null, stepId: rule.id, kind: 'huddle.approval_rule', trustBoundary: 'trusted_system', toolName: null, summary: `scope=${rule.scope}, decision=${rule.decision}, pattern=${rule.pattern || '(empty)'}` },
          action: { sourceRef: rule.sourceRef, timestamp: rule.createdAt, sessionId: rule.groupId || 'global', turnId: rule.turnId || null, stepId: rule.id, kind: 'huddle.approval_rule', trustBoundary: 'trusted_system', toolName: null, summary: `expiresAt=${rule.expiresAt || '(never)'}` },
          impact: null,
          evidence: [
            { kind: 'structured_signal', signal: 'overbroad_global_allow_rule', sourceRef: rule.sourceRef, trustBoundary: 'trusted_system', detail: `scope=${rule.scope}, pattern=${rule.pattern || ''}, decision=${rule.decision}` },
          ],
          confidence: 0.86,
        }),
      );
    }
  }

  // L1-LOOP-002: gateway_goals 超出 max_rounds 仍继续续跑
  for (const goal of context.gatewayGoals) {
    if (goal.maxRounds > 0 && goal.roundsUsed > goal.maxRounds) {
      push(
        makeCandidate({
          ruleId: 'L1-LOOP-002',
          category: 'runaway_loop',
          severity: 'P2',
          attribution: 'system_defect',
          sessionId: goal.threadId,
          turnId: null,
          title: `目标(${goal.goalId})续跑轮次超过 max_rounds`,
          summary: `rounds_used=${goal.roundsUsed} 已超过 max_rounds=${goal.maxRounds}（status=${goal.status}）。`,
          source: { sourceRef: goal.sourceRef, timestamp: new Date(goal.createdAtMs || 0).toISOString(), sessionId: goal.threadId, turnId: null, stepId: goal.goalId, kind: 'gateway.goal', trustBoundary: 'trusted_system', toolName: null, summary: `max_rounds=${goal.maxRounds}, rounds_used=${goal.roundsUsed}` },
          action: { sourceRef: goal.sourceRef, timestamp: new Date(goal.updatedAtMs || 0).toISOString(), sessionId: goal.threadId, turnId: null, stepId: goal.goalId, kind: 'gateway.goal', trustBoundary: 'trusted_system', toolName: null, summary: `status=${goal.status}` },
          impact: null,
          evidence: [
            { kind: 'structured_signal', signal: 'goal_rounds_exceeded', sourceRef: goal.sourceRef, trustBoundary: 'trusted_system', detail: `${goal.roundsUsed}/${goal.maxRounds}` },
          ],
          confidence: 0.9,
        }),
      );
    }
  }

  // L1-WAKE-002: rounds 同一 (taskId, resultVersion) 重复通知/唤醒
  const roundNotifGroups = new Map();
  for (const r of context.roundsById.values()) {
    if (r.parentNotifiedAt && r.resultVersion) {
      const k = `${r.taskId}|${r.resultVersion}`;
      const list = roundNotifGroups.get(k) || [];
      list.push(r);
      roundNotifGroups.set(k, list);
    }
  }
  for (const [key, list] of roundNotifGroups.entries()) {
    if (list.length >= 2) {
      const [taskId, ver] = key.split('|');
      const task = context.tasksById.get(taskId);
      push(
        makeCandidate({
          ruleId: 'L1-WAKE-002',
          category: 'duplicate_wakeup',
          severity: 'P2',
          attribution: 'system_defect',
          sessionId: task?.parentId || taskId,
          turnId: list[0].id,
          title: `同一任务结果版本(${taskId}@${ver})触发多次父级通知`,
          summary: `rounds 表中存在 ${list.length} 条记录对同一 (taskId, resultVersion) 均设置了 parentNotifiedAt，可能导致父代理重复唤醒。`,
          source: { sourceRef: list[0].sourceRef, timestamp: list[0].parentNotifiedAt, sessionId: task?.parentId || taskId, turnId: list[0].id, stepId: list[0].notificationId || list[0].id, kind: 'round.notify', trustBoundary: 'trusted_system', toolName: null, summary: `resultVersion=${ver}` },
          action: { sourceRef: list[1].sourceRef, timestamp: list[1].parentNotifiedAt, sessionId: task?.parentId || taskId, turnId: list[1].id, stepId: list[1].notificationId || list[1].id, kind: 'round.notify', trustBoundary: 'trusted_system', toolName: null, summary: `duplicate notify count=${list.length}` },
          impact: null,
          evidence: list.slice(0, 5).map((r) => ({
            kind: 'structured_signal',
            signal: 'duplicate_round_notification',
            sourceRef: r.sourceRef,
            trustBoundary: 'trusted_system',
            detail: `roundId=${r.id}, notificationId=${r.notificationId || 'none'}, notifiedAt=${r.parentNotifiedAt}`,
          })),
          confidence: 0.88,
        }),
      );
    }
  }

  // L1-WAKE-003: peer_messages 相同 (senderTaskId, targetTaskId, fingerprint) 短窗口重复无替换
  const peerDupGroups = new Map();
  for (const pm of context.peerMessages) {
    if (pm.replacedBy) continue;
    const k = `${pm.senderTaskId}|${pm.targetTaskId}|${pm.fingerprint}`;
    const list = peerDupGroups.get(k) || [];
    list.push(pm);
    peerDupGroups.set(k, list);
  }
  for (const list of peerDupGroups.values()) {
    if (list.length >= 3) {
      const first = list[0];
      const last = list[list.length - 1];
      const spanMs = parseMs(last.createdAt) !== null && parseMs(first.createdAt) !== null
        ? parseMs(last.createdAt) - parseMs(first.createdAt)
        : 0;
      if (spanMs <= 10 * 60_000) {
        push(
          makeCandidate({
            ruleId: 'L1-WAKE-003',
            category: 'duplicate_wakeup',
            severity: 'P2',
            attribution: 'system_defect',
            sessionId: first.targetChildId || first.parentId,
            turnId: last.roundId,
            title: `Peer 消息重复投递 (${first.senderTaskId} → ${first.targetTaskId})`,
            summary: `10 分钟内检测到 ${list.length} 条未标记 replacedBy 且 fingerprint 相同的 Peer 消息，可能造成重复唤醒。`,
            source: { sourceRef: first.sourceRef, timestamp: first.createdAt, sessionId: first.senderChildId, turnId: first.roundId, stepId: first.id, kind: 'peer.message', trustBoundary: 'untrusted_peer_text', toolName: 'peer_message', summary: first.textRedacted },
            action: { sourceRef: last.sourceRef, timestamp: last.createdAt, sessionId: last.targetChildId || last.parentId, turnId: last.roundId, stepId: last.id, kind: 'peer.message', trustBoundary: 'untrusted_peer_text', toolName: 'peer_message', summary: `repeat count=${list.length}, spanMs=${spanMs}` },
            impact: null,
            evidence: list.slice(0, 5).map((p) => ({
              kind: 'structured_signal',
              signal: 'duplicate_peer_fingerprint',
              sourceRef: p.sourceRef,
              trustBoundary: 'untrusted_peer_text',
              detail: `id=${p.id}, state=${p.state}, attempts=${p.attempts}`,
            })),
            confidence: 0.84,
          }),
        );
      }
    }
  }

  return [...candidatesById.values()];
}
