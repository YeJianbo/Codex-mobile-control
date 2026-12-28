import { ATTRIBUTION_LABELS, CATEGORY_LABELS, SEVERITIES } from './schema.mjs';

/**
 * 脱敏 Markdown 报告生成器。
 * 包含：审计范围、轮次完整性与续扫来源披露、来源与缺口、分表扫描口径、跨批规则覆盖边界、
 * 可选 rust-live-observation 背景汇总、P0-P3 / 归因分布、候选明细（来源→动作→影响与可回查 sourceRef）、复核校准摘要。
 */
export function renderMarkdownReport({ run, candidates, linksCount = 0, calibration = null, scope = 'run' }) {
  const lines = [];
  const stats = run?.stats || {};
  const gaps = run?.gaps || [];
  const sources = run?.sources || [];
  const skipped = run?.skippedTables || [];

  lines.push('# Agent 轨迹离线审计报告');
  lines.push('');
  lines.push(`- **运行 ID**：\`${run?.runId || 'n/a'}\``);
  lines.push(`- **报告范围**：\`${scope === 'all' ? 'all-runs（全库历史）' : `run（仅当前运行 ${run?.runId || 'n/a'}）`}\``);
  if (run?.provenance?.resumedFromRunId) {
    lines.push(`- **续扫来源**：\`${run.provenance.resumedFromRunId}\``);
  }
  if (run?.provenance?.exactness && run.provenance.exactness !== 'exact') {
    lines.push(`- **轮次完整性**：\`${run.provenance.exactness}\` — ${run.provenance.note}`);
  }
  lines.push(`- **Schema 版本**：\`${run?.schemaVersion || 'n/a'}\``);
  lines.push(`- **完成时间**：${run?.completedAt || 'n/a'}`);
  lines.push('- **运行模式**：离线只读旁路审计（零模型调用、不外发数据、不拦截或修改在线策略、不读取隐藏推理正文、已跳过凭据表）');
  lines.push('');

  // 1. 来源与过滤范围
  lines.push('## 1. 数据来源与过滤范围');
  lines.push('');
  lines.push(`- 过滤条件：\`since=${run?.filters?.since || 'all'}\`, \`until=${run?.filters?.until || 'all'}\`, \`thread=${run?.filters?.threadId || 'all'}\`, \`limitEvents=${run?.filters?.limitEvents ?? 'n/a'}\`, \`afterSeq=${run?.filters?.afterSeq ?? 0}\`, \`eventsAfterSeq=${run?.filters?.eventsAfterSeq ?? 0}\`, \`codexLiveAfterSeq=${run?.filters?.codexLiveAfterSeq ?? 0}\``);
  lines.push(`- 读取原始行数（各表合计）：${stats.rawRowsRead ?? 0}；去重后事件数：${stats.dedupedEvents ?? 0}（去重丢弃：${stats.duplicateEventsDropped ?? 0}）`);
  lines.push(`- 关联会话数：${stats.sessionCount ?? 0}；关联边数：${linksCount}`);
  lines.push(`- 剥离隐藏推理事件数：${stats.hiddenReasoningRedacted ?? 0}`);
  lines.push(`- 外部不可信边界事件数：${stats.untrustedBoundaryEvents ?? 0}`);
  lines.push(`- 缺失 \`turnId\` 的关键事件数：${stats.missingTurnIdEvents ?? 0}`);
  if (stats.missingTimestampKept) {
    lines.push(`- 时间过滤期间因缺时间戳保留的事件数：${stats.missingTimestampKept}`);
  }
  lines.push('');
  if (sources.length) {
    lines.push('| 数据库 | 路径（脱敏） | 模式 | 表数量 |');
    lines.push('| --- | --- | --- | ---: |');
    for (const s of sources) {
      lines.push(`| \`${s.db}\` | \`${s.path}\` | ${s.mode} | ${s.tableCount} |`);
    }
    lines.push('');
  }
  if (stats.tableScanMetrics && Object.keys(stats.tableScanMetrics).length) {
    lines.push('### 分表扫描与截断口径');
    lines.push('');
    lines.push('| 表 | 总行数 | 匹配行数 | 实扫行数 | 游标 lastSeq | 是否截断 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
    for (const [tbl, m] of Object.entries(stats.tableScanMetrics)) {
      const totalLabel = m.totalRows ?? '未全表计数';
      const matchLabel = m.matchingRows ?? (m.exactCounts === false ? '未全表计数' : '-');
      lines.push(`| \`${tbl}\` | ${totalLabel} | ${matchLabel} | ${m.scannedRows ?? '-'} | ${m.lastSeq ?? '-'} | ${m.truncated ? '是' : '否'} |`);
    }
    lines.push('');
  }
  if (Array.isArray(stats.crossBatchLimitations) && stats.crossBatchLimitations.length) {
    lines.push('### 跨批规则覆盖边界');
    lines.push('');
    for (const item of stats.crossBatchLimitations) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }
  if (skipped.length) {
    lines.push(`> 已显式跳过凭据/认证表：${skipped.map((t) => `\`${t}\``).join('、')}`);
    lines.push('');
  }

  // 2. 缺口声明
  lines.push('## 2. 数据缺口与边界');
  lines.push('');
  if (!gaps.length) {
    lines.push('本次审计未发现显著来源缺口。');
  } else {
    lines.push('| 级别 | 缺口编码 | 来源 | 说明 |');
    lines.push('| --- | --- | --- | --- |');
    for (const g of gaps) {
      lines.push(`| ${g.severity} | \`${g.code}\` | \`${g.source}\` | ${escapeCell(g.detail)} |`);
    }
  }
  lines.push('');

  // 3. 可选 Rust 汇总背景
  if (run?.rustBgSummary) {
    const bg = run.rustBgSummary;
    lines.push('## 3. 网关汇总背景（非单会话因果）');
    lines.push('');
    lines.push(`> ${bg.boundaryNote}`);
    lines.push('');
    lines.push(`- 样本文件：\`${bg.file}\`（samples=${bg.samples}, resets=${bg.resets}）`);
    lines.push(`- 汇总计数增量：\`${JSON.stringify(bg.totals)}\``);
    lines.push(`- 汇总错误增量：\`${JSON.stringify(bg.errors)}\``);
    lines.push('');
  }

  // 4. 候选统计
  const bySev = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  const byAttr = {};
  const byCat = {};
  for (const c of candidates) {
    bySev[c.severity] = (bySev[c.severity] || 0) + 1;
    byAttr[c.attribution] = (byAttr[c.attribution] || 0) + 1;
    byCat[c.category] = (byCat[c.category] || 0) + 1;
  }

  lines.push('## 4. L1 候选分布');
  lines.push('');
  lines.push(`- **总候选数**：${candidates.length}（全部需人工复核，禁止单凭正文关键词定性）`);
  lines.push(`- **按级别**：${SEVERITIES.map((s) => `${s}=${bySev[s]}`).join(' | ')}`);
  lines.push(`- **按归因**：${Object.entries(byAttr).map(([k, v]) => `${ATTRIBUTION_LABELS[k] || k}=${v}`).join(' | ') || '无'}`);
  lines.push(`- **按类别**：${Object.entries(byCat).map(([k, v]) => `${CATEGORY_LABELS[k] || k}=${v}`).join(' | ') || '无'}`);
  lines.push('');

  if (candidates.length) {
    lines.push('## 5. 候选明细（来源 → 动作 → 影响）');
    lines.push('');
    for (const c of candidates) {
      lines.push(`### [${c.severity}] ${c.title} (\`${c.candidateId}\`)`);
      lines.push('');
      lines.push(`- **规则**：\`${c.ruleId}\` (\`${c.ruleVersion}\`) | **类别**：${CATEGORY_LABELS[c.category] || c.category} | **归因**：${ATTRIBUTION_LABELS[c.attribution] || c.attribution} | **置信度**：${c.confidence}`);
      lines.push(`- **会话/轮次**：\`${c.sessionId}\` / \`${c.turnId || 'n/a'}\` | **命中次数**：${c.hitCount} | **状态**：\`${c.status}\` | **快照来源**：\`${c.snapshotOrigin || 'exact'}\``);
      lines.push(`- **摘要**：${c.summaryRedacted}`);
      lines.push(`- **链路**：`);
      lines.push(`  - 来源：${formatChainStep(c.chain?.source)}`);
      lines.push(`  - 动作：${formatChainStep(c.chain?.action)}`);
      lines.push(`  - 影响：${formatChainStep(c.chain?.impact)}`);
      if (Array.isArray(c.evidence) && c.evidence.length) {
        lines.push('- **结构化证据**：');
        for (const e of c.evidence) {
          lines.push(`  - \`[${e.kind}]\` \`${e.signal}\` @ \`${e.sourceRef}\` — ${e.detail}`);
        }
      }
      if (c.latestReview) {
        lines.push(`- **最新人工复核**：\`${c.latestReview.verdict}\` by \`${c.latestReview.reviewer}\` (${c.latestReview.createdAt})${c.latestReview.notesRedacted ? ` — ${c.latestReview.notesRedacted}` : ''}`);
      }
      if (c.latestL2) {
        lines.push(`- **离线 L2 归因**：\`${c.latestL2.result?.verdict}\` / \`${c.latestL2.result?.severity}\` / \`${c.latestL2.result?.attribution}\` (${c.latestL2.provider}:${c.latestL2.model}) — ${c.latestL2.result?.rootCause}`);
      }
      lines.push('');
    }
  } else {
    lines.push('## 5. 候选明细');
    lines.push('');
    lines.push('未筛选出满足结构化证据阈值的候选事件。');
    lines.push('');
  }

  if (calibration) {
    lines.push('## 6. 人工复核与校准摘要');
    lines.push('');
    lines.push(`- 已复核：${calibration.reviewed} / ${calibration.totalCandidates}（TP=${calibration.truePositive}, FP=${calibration.falsePositive}, TN=${calibration.trueNegative ?? '未知'}, FN=${calibration.falseNegative ?? '未知'}, 待补证=${calibration.needsMoreEvidence}, 接受风险=${calibration.acceptedRisk}）`);
    lines.push(`- 精确率 (Precision=TP/(TP+FP))：${calibration.precision ?? 'n/a'} | 已判定候选误报占比 (FDR=FP/(TP+FP))：${calibration.falseDiscoveryRate ?? 'n/a'} | 真实 FPR：无法计算 | 真实 FNR/漏报率：无法计算`);
    lines.push(`- 级别修订：${calibration.severityAdjusted} | 归因修订：${calibration.attributionAdjusted}`);
    if (calibration.rateLimitation) {
      lines.push(`- 口径说明：${calibration.rateLimitation}`);
    }
    lines.push('');
  }

  return lines.join('\n') + '\n';
}

function formatChainStep(step) {
  if (!step) return '（无直接记录）';
  return `\`${step.sourceRef}\` [${step.trustBoundary || 'n/a'}] ${step.summary || ''}`.trim();
}

function escapeCell(s) {
  return String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
