#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportL2Packets, importL2ResultsFromJsonl } from './l2.mjs';
import {
  assertSafeAuditDbTarget,
  assertSafeTextExportTarget,
  assertWritableTargetSafe,
  collectProtectedSourceEntries,
} from './pathGuard.mjs';
import { renderMarkdownReport } from './report.mjs';
import { runL1Rules } from './rules.mjs';
import { inspectContinuationContext, loadAuditSources } from './sources.mjs';
import { AuditStore } from './store.mjs';

/**
 * Agent 轨迹离线审计 CLI（默认零模型调用、只读接入源库、独立 audit.sqlite）。
 * 写前对 --audit-db、--report、--out 全部执行路径冲突保护（含软/硬链接、别名与非审计数据库拒绝）。
 */

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { command: positionals[0] || 'help', flags };
}

function defaultDataDir() {
  return process.env.CODEX_MOBILE_CONTROL_HOME || path.join(os.homedir(), '.codex-mobile-control');
}

function printHelp() {
  process.stdout.write(`Agent 轨迹离线审计 CLI（只读旁路 / 默认零模型调用）

子命令:
  scan        只读扫描源数据库并写入独立 audit.sqlite，可选生成脱敏 Markdown 报告
  report      从已有 audit.sqlite 生成脱敏 Markdown 报告
  list        列出 audit.sqlite 中的候选记录
  review      写入人工复核记录（true_positive / false_positive / needs_more_evidence / accepted_risk）
  calibrate   基于人工复核计算 Precision 与已判定候选误报占比(FDR)并记录校准快照
  export-l2   导出脱敏 L2 证据包 JSONL（不含隐藏推理与凭据）
  import-l2   回导离线 L2 JSONL 归因结果（强制 schema 与 citedSourceRefs 校验）

扫描游标参数:
  --limit-events <n>          每个流式事件表（events / agent_history / codex_live_events）最大匹配行数
  --after-seq <n>             agent_history 游标起点 seq
  --events-after-seq <n>      events 游标起点 seq
  --codex-live-after-seq <n>  codex_live_events 游标起点 seq
  --resume-from <runId>       从指定已完成轮次安全续扫（校验来源指纹、过滤条件与各表游标）
  --exact-counts              显式执行全表 COUNT(*) 精确统计（默认关闭以免大表全扫）

范围参数:
  --run-id <id>               report / list / calibrate / export-l2 指定轮次
  --latest-run                list / calibrate 仅看最新轮次
  --all-runs                  report / export-l2 显式查看全库历史候选
`);
}

function requireFlag(flags, name) {
  const val = flags[name];
  if (!val || val === true) {
    throw new Error(`缺少必填参数: --${name}`);
  }
  return String(val);
}

/** 构造默认与显式保护的源库列表（用于 report / export-l2 等非 scan 子命令防误覆盖源库） */
function defaultProtectedEntries(extra = []) {
  return [
    ...collectProtectedSourceEntries({ dataDir: defaultDataDir() }),
    ...extra,
  ];
}

export function runCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);
  if (command === 'help' || command === '--help' || flags.help) {
    printHelp();
    return 0;
  }

  if (command === 'scan') {
    const l2Mode = flags.l2 ? String(flags.l2) : 'none';
    if (l2Mode !== 'none') {
      throw new Error(`scan 默认仅支持 --l2 none（零模型调用）；离线 L2 请使用 export-l2 / import-l2`);
    }
    const dataDir = flags['data-dir'] ? String(flags['data-dir']) : defaultDataDir();
    const auditDb = flags['audit-db'] ? String(flags['audit-db']) : path.join(process.cwd(), 'audit.sqlite');
    const reportOut = flags.report && flags.report !== true ? String(flags.report) : null;

    const sourceOptions = {
      dataDir,
      stateDb: flags['state-db'] ? String(flags['state-db']) : undefined,
      crossHarnessDb: flags['cross-db'] ? String(flags['cross-db']) : undefined,
      artifactsDb: flags['artifacts-db'] ? String(flags['artifacts-db']) : undefined,
      receiptsDb: flags['receipts-db'] ? String(flags['receipts-db']) : undefined,
      workflowDagDb: flags['dag-db'] ? String(flags['dag-db']) : undefined,
      rustSamplesPath: flags['rust-samples'] ? String(flags['rust-samples']) : undefined,
    };

    // 写前路径冲突保护：同时保护本次显式源路径与默认 dataDir 源路径，防止软/硬链与别名误写
    const protectedSources = [
      ...collectProtectedSourceEntries(sourceOptions),
      ...collectProtectedSourceEntries({ dataDir: defaultDataDir() }),
    ];
    assertWritableTargetSafe(auditDb, protectedSources, { label: '--audit-db', isSqlite: true });
    assertSafeAuditDbTarget(auditDb);
    if (reportOut) {
      assertSafeTextExportTarget(
        reportOut,
        [...protectedSources, { path: auditDb, label: '--audit-db', isSqlite: true }],
        { label: '--report' },
      );
    }

    const startedAt = new Date().toISOString();
    const resumeFrom = flags['resume-from'] && flags['resume-from'] !== true ? String(flags['resume-from']) : null;
    if (resumeFrom && !fs.existsSync(auditDb)) {
      throw new Error(`续扫失败：审计库不存在 (${auditDb})`);
    }
    let afterSeq = flags['after-seq'] ? Number(flags['after-seq']) : 0;
    let eventsAfterSeq = flags['events-after-seq'] ? Number(flags['events-after-seq']) : 0;
    let codexLiveAfterSeq = flags['codex-live-after-seq'] ? Number(flags['codex-live-after-seq']) : 0;
    const scanFilterOptions = {
      ...sourceOptions,
      since: flags.since ? String(flags.since) : undefined,
      until: flags.until ? String(flags.until) : undefined,
      threadId: flags.thread ? String(flags.thread) : undefined,
      includeCodexLive: !flags['no-codex-live'],
    };

    const store = new AuditStore(auditDb);
    try {
      if (resumeFrom) {
        const prevRun = store.getRun(resumeFrom);
        if (!prevRun) throw new Error(`续扫失败：未找到指定轮次 ${resumeFrom}`);
        if (prevRun.status !== 'completed') throw new Error(`续扫失败：轮次 ${resumeFrom} 状态为 ${prevRun.status}，仅允许接续 completed 轮次`);
        const cont = prevRun.provenance?.continuation;
        if (!cont || !cont.cursors || !cont.sourceFingerprint || !cont.filterSignature) {
          throw new Error(`续扫失败：轮次 ${resumeFrom} 缺少可验证续扫游标（疑似旧库迁移轮次），无法安全接续`);
        }
        const currentMeta = inspectContinuationContext(scanFilterOptions);
        if (cont.sourceFingerprint !== currentMeta.sourceFingerprint) {
          throw new Error(`续扫失败：源数据库集合或指纹与轮次 ${resumeFrom} 不一致，拒绝跨来源混用`);
        }
        if (cont.filterSignature !== currentMeta.filterSignature) {
          throw new Error(`续扫失败：过滤条件（--thread/--since/--until/--no-codex-live）与轮次 ${resumeFrom} 不一致，拒绝跨过滤条件混用`);
        }
        const checkManualCursor = (flagName, expected) => {
          if (flags[flagName] !== undefined && Number(flags[flagName]) !== expected) {
            throw new Error(`续扫失败：--${flagName}=${flags[flagName]} 与轮次 ${resumeFrom} 的游标 ${expected} 不一致，已拒绝（防跳行或重放污染）`);
          }
        };
        checkManualCursor('after-seq', cont.cursors.afterSeq ?? 0);
        checkManualCursor('events-after-seq', cont.cursors.eventsAfterSeq ?? 0);
        checkManualCursor('codex-live-after-seq', cont.cursors.codexLiveAfterSeq ?? 0);
        afterSeq = cont.cursors.afterSeq ?? 0;
        eventsAfterSeq = cont.cursors.eventsAfterSeq ?? 0;
        codexLiveAfterSeq = cont.cursors.codexLiveAfterSeq ?? 0;
      }

      const bundle = loadAuditSources({
        ...scanFilterOptions,
        limitEvents: flags['limit-events'] ? Number(flags['limit-events']) : 50000,
        afterSeq,
        eventsAfterSeq,
        codexLiveAfterSeq,
        exactCounts: flags['exact-counts'] === true,
        resumedFromRunId: resumeFrom,
      });

      const candidates = runL1Rules(bundle);
      const { runId } = store.persistRun(bundle, candidates, startedAt);
      const currentRun = store.getRun(runId);
      const runCandidates = store.listCandidates({ runId });
      const runCounts = store.countForRun(runId);
      const dbCounts = store.counts();

      if (reportOut) {
        fs.mkdirSync(path.dirname(path.resolve(reportOut)), { recursive: true });
        const md = renderMarkdownReport({
          run: currentRun,
          candidates: runCandidates,
          linksCount: runCounts.links,
          scope: 'run',
        });
        fs.writeFileSync(reportOut, md, 'utf8');
      }

      if (flags.format === 'md') {
        process.stdout.write(
          renderMarkdownReport({
            run: currentRun,
            candidates: runCandidates,
            linksCount: runCounts.links,
            scope: 'run',
          }),
        );
      } else {
        process.stdout.write(
          JSON.stringify(
            {
              runId,
              scope: 'run',
              resumedFromRunId: resumeFrom,
              continuation: currentRun.provenance?.continuation || null,
              auditDb,
              report: reportOut,
              stats: bundle.stats,
              gapsCount: bundle.gaps.length,
              candidatesFound: runCandidates.length,
              runCounts,
              storeCounts: runCounts,
              dbCounts,
              l2Mode: 'none',
            },
            null,
            2,
          ) + '\n',
        );
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === 'report') {
    const auditDb = requireFlag(flags, 'audit-db');
    assertSafeAuditDbTarget(auditDb);
    const outPath = flags.out && flags.out !== true ? String(flags.out) : null;
    if (outPath) {
      const extra = [{ path: auditDb, label: '--audit-db', isSqlite: true }];
      if (flags['data-dir']) extra.push(...collectProtectedSourceEntries({ dataDir: String(flags['data-dir']) }));
      assertSafeTextExportTarget(outPath, defaultProtectedEntries(extra), { label: '--out' });
    }
    const store = new AuditStore(auditDb);
    try {
      const allRuns = flags['all-runs'] === true;
      const run = flags['run-id'] ? store.getRun(String(flags['run-id'])) : store.getLatestRun();
      if (!run) throw new Error(flags['run-id'] ? `未找到指定运行: ${flags['run-id']}` : 'audit.sqlite 中尚无审计运行记录');
      const scope = allRuns ? 'all' : 'run';
      const candidates = allRuns ? store.listCandidates() : store.listCandidates({ runId: run.runId });
      const linksCount = allRuns ? store.counts().links : store.countForRun(run.runId).links;
      const reviewedInScope = candidates.some((c) => c.latestReview);
      const cal = reviewedInScope ? store.computeCalibration(run.runId, { scope }) : null;
      const md = renderMarkdownReport({ run, candidates, linksCount, calibration: cal, scope });
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(outPath, md, 'utf8');
      } else {
        process.stdout.write(md);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === 'list') {
    const auditDb = requireFlag(flags, 'audit-db');
    assertSafeAuditDbTarget(auditDb);
    const store = new AuditStore(auditDb);
    try {
      const runId = flags['run-id']
        ? String(flags['run-id'])
        : flags['latest-run'] === true
          ? store.getLatestRun()?.runId
          : undefined;
      if (flags['latest-run'] === true && !runId) throw new Error('audit.sqlite 中尚无审计运行记录');
      const items = store.listCandidates({
        runId,
        sessionId: flags.session ? String(flags.session) : undefined,
        severity: flags.severity ? String(flags.severity) : undefined,
        category: flags.category ? String(flags.category) : undefined,
        status: flags.status ? String(flags.status) : undefined,
      });
      if (flags.format === 'text') {
        for (const c of items) {
          process.stdout.write(`[${c.severity}] ${c.candidateId} ${c.ruleId} ${c.category} (${c.attribution}) status=${c.status} ${c.title}\n`);
        }
      } else {
        process.stdout.write(JSON.stringify(items, null, 2) + '\n');
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === 'review') {
    const auditDb = requireFlag(flags, 'audit-db');
    assertSafeAuditDbTarget(auditDb);
    const store = new AuditStore(auditDb);
    try {
      const saved = store.addReview({
        candidateId: requireFlag(flags, 'candidate'),
        verdict: requireFlag(flags, 'verdict'),
        correctedSeverity: flags.severity ? String(flags.severity) : null,
        correctedAttribution: flags.attribution ? String(flags.attribution) : null,
        reviewer: flags.reviewer ? String(flags.reviewer) : 'human',
        notes: flags.notes ? String(flags.notes) : '',
      });
      process.stdout.write(JSON.stringify(saved, null, 2) + '\n');
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === 'calibrate') {
    const auditDb = requireFlag(flags, 'audit-db');
    assertSafeAuditDbTarget(auditDb);
    const store = new AuditStore(auditDb);
    try {
      const targetRunId = flags['run-id']
        ? String(flags['run-id'])
        : flags['latest-run'] === true
          ? store.getLatestRun()?.runId
          : store.getLatestRun()?.runId || null;
      const scope = flags['run-id'] || flags['latest-run'] === true ? 'run' : 'all';
      const metrics = store.computeCalibration(targetRunId, { scope });
      if (flags.format === 'md') {
        process.stdout.write(
          `# 校准报告\n\n- 范围: ${scope === 'run' ? `run(${targetRunId})` : 'all-runs（全库历史）'}\n- 已复核: ${metrics.reviewed}/${metrics.totalCandidates}\n- TP=${metrics.truePositive} FP=${metrics.falsePositive} TN=未知 FN=未知 待补证=${metrics.needsMoreEvidence} 接受风险=${metrics.acceptedRisk}\n- precision=${metrics.precision ?? 'n/a'} falseDiscoveryRate(FDR=FP/(TP+FP))=${metrics.falseDiscoveryRate ?? 'n/a'} 真实FPR=无法计算 真实FNR=无法计算\n- 口径说明: ${metrics.rateLimitation}\n`,
        );
      } else {
        process.stdout.write(JSON.stringify(metrics, null, 2) + '\n');
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === 'export-l2') {
    const auditDb = requireFlag(flags, 'audit-db');
    const outPath = requireFlag(flags, 'out');
    assertSafeAuditDbTarget(auditDb);
    const extra = [{ path: auditDb, label: '--audit-db', isSqlite: true }];
    if (flags['data-dir']) extra.push(...collectProtectedSourceEntries({ dataDir: String(flags['data-dir']) }));
    assertSafeTextExportTarget(outPath, defaultProtectedEntries(extra), { label: '--out' });
    const store = new AuditStore(auditDb);
    try {
      const allRuns = flags['all-runs'] === true;
      const run = flags['run-id'] ? store.getRun(String(flags['run-id'])) : store.getLatestRun();
      if (!allRuns && !run) {
        throw new Error(flags['run-id'] ? `未找到指定运行: ${flags['run-id']}` : 'audit.sqlite 中尚无审计运行记录');
      }
      const candidates = allRuns ? store.listCandidates() : store.listCandidates({ runId: run.runId });
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      const res = exportL2Packets(candidates, outPath);
      process.stdout.write(JSON.stringify({ ...res, scope: allRuns ? 'all' : 'run', runId: allRuns ? null : run.runId }, null, 2) + '\n');
      return 0;
    } finally {
      store.close();
    }
  }

  if (command === 'import-l2') {
    const auditDb = requireFlag(flags, 'audit-db');
    const inPath = requireFlag(flags, 'in');
    assertSafeAuditDbTarget(auditDb);
    assertWritableTargetSafe(
      auditDb,
      defaultProtectedEntries([{ path: inPath, label: '--in', isSqlite: false }]),
      { label: '--audit-db', isSqlite: true },
    );
    const store = new AuditStore(auditDb);
    try {
      const candidates = store.listCandidates();
      const byId = new Map(candidates.map((c) => [c.candidateId, c]));
      const parsed = importL2ResultsFromJsonl(inPath, byId, {
        provider: flags.provider ? String(flags.provider) : 'jsonl-file',
        model: flags.model ? String(flags.model) : 'offline-external',
      });
      const saved = parsed.accepted.length ? store.saveL2Attributions(parsed.accepted) : 0;
      process.stdout.write(JSON.stringify({ total: parsed.total, saved, rejected: parsed.rejected }, null, 2) + '\n');
      return parsed.rejected.length > 0 ? 2 : 0;
    } finally {
      store.close();
    }
  }

  throw new Error(`未知子命令: ${command}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    process.stderr.write(`trajectory-audit 错误: ${err?.message || err}\n`);
    process.exitCode = 1;
  }
}
