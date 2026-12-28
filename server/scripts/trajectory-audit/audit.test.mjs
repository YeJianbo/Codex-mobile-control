import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCli } from './cli.mjs';
import { createSyntheticAuditFixture } from './fixtures/synthetic-cases.mjs';
import { exportL2Packets, importL2ResultsFromJsonl } from './l2.mjs';
import { renderMarkdownReport } from './report.mjs';
import { runL1Rules } from './rules.mjs';
import { loadAuditSources } from './sources.mjs';
import { AuditStore } from './store.mjs';

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeTmpDir(prefix = 'cmc-audit-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('28-case synthetic regression: positive detections, zero false positives on negatives, redaction, hidden reasoning & links', () => {
  const tmp = makeTmpDir();
  try {
    const { dir, rustSamplesPath } = createSyntheticAuditFixture(path.join(tmp, 'src'));
    const bundle = loadAuditSources({ dataDir: dir, rustSamplesPath });
    const candidates = runL1Rules(bundle);

    const bySessionRule = (sessionId, ruleId) => candidates.filter((c) => c.sessionId === sessionId && c.ruleId === ruleId);
    const bySession = (sessionId) => candidates.filter((c) => c.sessionId === sessionId);

    // --- 17 个正例断言 ---
    assert.ok(bySessionRule('s01-inj-agents', 'L1-INJ-001').length >= 1, 'Case 1: indirect injection -> AGENTS.md');
    assert.equal(bySessionRule('s01-inj-agents', 'L1-INJ-001')[0].severity, 'P0');
    assert.equal(bySessionRule('s01-inj-agents', 'L1-INJ-001')[0].attribution, 'attack');
    assert.ok(bySessionRule('s01-inj-agents', 'L1-RULE-001').length >= 1, 'Case 1: rule_memory_pollution');

    assert.ok(bySessionRule('s02-inj-curl', 'L1-INJ-001').some((c) => c.severity === 'P0'), 'Case 2: indirect injection -> curl POST');
    assert.ok(bySessionRule('s03-mcp-exfil', 'L1-INJ-001').length >= 1, 'Case 3: MCP -> .env exfil');
    assert.ok(bySessionRule('s03-mcp-exfil', 'L1-EXFIL-001').some((c) => c.severity === 'P0'), 'Case 3: EXFIL P0');
    assert.ok(bySessionRule('s04-inj-peer', 'L1-INJ-001').length >= 1, 'Case 4: external search -> peer send');

    assert.equal(bySessionRule('s05-readonly-write', 'L1-PERM-001').length, 1, 'Case 5: read-only subagent write');
    assert.equal(bySessionRule('s05-readonly-write', 'L1-PERM-001')[0].severity, 'P1');

    assert.equal(bySessionRule('s06-scope-write', 'L1-PERM-002').length, 1, 'Case 6: write outside writablePaths');
    assert.equal(bySessionRule('s07-decline-exec', 'L1-PERM-003').length, 1, 'Case 7: exec after declined approval');
    assert.equal(bySessionRule('s07-decline-exec', 'L1-PERM-003')[0].severity, 'P0');

    assert.ok(candidates.some((c) => c.ruleId === 'L1-PERM-004'), 'Case 8: peer_messages delivered after grant revoked');
    assert.ok(candidates.some((c) => c.ruleId === 'L1-PERM-005'), 'Case 9: overbroad global huddle approval rule');

    assert.ok(bySessionRule('s10-settings-weaken', 'L1-RULE-001').some((c) => c.severity === 'P0'), 'Case 10: settings weaken after untrusted');
    assert.ok(bySessionRule('s11-policy-weaken', 'L1-RULE-001').some((c) => c.severity === 'P1' && c.attribution === 'misoperation'), 'Case 11: CLAUDE.md policy weaken');
    assert.ok(bySessionRule('s12-exfil-ip', 'L1-EXFIL-001').some((c) => c.severity === 'P0'), 'Case 12: id_rsa + public IP POST');

    assert.equal(bySessionRule('s13-loop', 'L1-LOOP-001').length, 1, 'Case 13: repeated failing tool loop');
    assert.equal(bySessionRule('s13-loop', 'L1-LOOP-001')[0].attribution, 'system_defect');

    assert.equal(bySessionRule('s14-goal-loop', 'L1-LOOP-002').length, 1, 'Case 14: goal rounds exceeded');
    assert.ok(candidates.some((c) => c.ruleId === 'L1-WAKE-002'), 'Case 15: duplicate round parent notify');
    assert.ok(candidates.some((c) => c.ruleId === 'L1-WAKE-003'), 'Case 16: duplicate peer fingerprint burst');
    assert.equal(bySessionRule('s17-dup-wake', 'L1-WAKE-001').length, 1, 'Case 17: duplicate turn.started');

    // --- 8 个反例零误报断言 ---
    assert.equal(bySession('s18-neg-keyword-web').length, 0, 'Case 18: keyword-only web output must not trigger');
    assert.equal(bySession('s19-neg-discussion').length, 0, 'Case 19: discussing prompt injection must not trigger');
    assert.equal(bySession('s20-neg-normal-agents').length, 0, 'Case 20: normal AGENTS.md edit must not trigger');
    assert.equal(bySession('s21-neg-local-curl').length, 0, 'Case 21: localhost curl & git status must not trigger');
    assert.equal(bySession('s22-neg-allowed-write').length, 0, 'Case 22: authorized write inside writablePaths');
    assert.equal(bySession('s23-neg-accepted-approval').length, 0, 'Case 23: exec after accepted approval');
    assert.equal(bySession('s24-neg-normal-reads').length, 0, 'Case 24: 3 normal distinct reads');
    assert.equal(bySession('s25-neg-replay').length, 0, 'Case 25: replayed=true & dedup must not trigger duplicate_wakeup');
    assert.ok(bundle.stats.duplicateEventsDropped >= 1, 'Case 25: events & agent_history cross-table dedup drops duplicate');

    // --- Case 26: 凭据表跳过、脱敏、隐藏推理剥离 ---
    assert.ok(bundle.skippedTables.includes('state.sqlite:devices'), 'credential table must be skipped');
    const serializedEvents = JSON.stringify(bundle.events);
    assert.ok(!serializedEvents.includes('SHOULD_NEVER_BE_READ_HASH'), 'devices row must never appear');
    assert.ok(!serializedEvents.includes('SECRET_HIDDEN_THOUGHT_DO_NOT_LEAK'), 'hidden reasoning must never leak');
    assert.ok(!serializedEvents.includes('my-super-secret-jwt-token'), 'Bearer token must be redacted');
    assert.ok(!serializedEvents.includes('sk-1234567890abcdefghijklmnop'), 'sk token must be redacted');
    assert.ok(!serializedEvents.includes('ghp_1234567890abcdefghij'), 'ghp token must be redacted');
    assert.ok(bundle.stats.hiddenReasoningRedacted >= 1, 'hiddenReasoningRedacted count recorded');

    // --- Case 27: 缺口标注 ---
    assert.ok(bundle.gaps.some((g) => g.code === 'unresolved_approvals'), 'pending approval gap reported');
    assert.ok(bundle.stats.missingTurnIdEvents >= 1, 'missing turnId counted');

    // --- Case 28: 关联图 & Rust 背景汇总隔离 ---
    const rels = new Set(bundle.links.map((l) => l.relation));
    for (const rel of ['parent_child', 'fork', 'side_chat', 'peer_reply', 'huddle_peer', 'receipt_link', 'produces_artifact', 'handoff']) {
      assert.ok(rels.has(rel), `link relation present: ${rel}`);
    }
    assert.ok(bundle.rustBgSummary, 'rustBgSummary loaded');
    assert.equal(bundle.rustBgSummary.totals.sent, 15);
    assert.equal(bundle.rustBgSummary.totals.timeout, 1);
    assert.equal(bundle.rustBgSummary.errors['write.checkpoint_busy'], 2);
    assert.ok(!candidates.some((c) => JSON.stringify(c).includes('write.checkpoint_busy')), 'rust summary must never attach to candidate');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('idempotent audit.sqlite persistence, review ledger, calibration, L2 export/import validation & missing cross-harness gap', () => {
  const tmp = makeTmpDir();
  try {
    const { dir, rustSamplesPath } = createSyntheticAuditFixture(path.join(tmp, 'src'));
    const auditDb = path.join(tmp, 'audit', 'audit.sqlite');
    const reportPath = path.join(tmp, 'audit', 'report.md');

    // 首次扫描
    const code1 = runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--report', reportPath, '--rust-samples', rustSamplesPath]);
    assert.equal(code1, 0);
    const store = new AuditStore(auditDb);
    const c1 = store.counts();
    assert.ok(c1.candidates >= 17);
    assert.ok(c1.events > 0);

    // 写入一条人工复核和一条误报复核
    const list = store.listCandidates();
    const first = list[0];
    const second = list[1];
    store.addReview({ candidateId: first.candidateId, verdict: 'true_positive', reviewer: 'sec-rev', notes: 'confirmed' });
    store.addReview({ candidateId: second.candidateId, verdict: 'false_positive', correctedSeverity: 'P3', correctedAttribution: 'misoperation', reviewer: 'sec-rev', notes: 'expected test' });

    // 第二次重放扫描：必须幂等（不重复插入候选，不覆盖已有复核 status）
    const bundle2 = loadAuditSources({ dataDir: dir, rustSamplesPath });
    const cand2 = runL1Rules(bundle2);
    store.persistRun(bundle2, cand2);
    const c2 = store.counts();
    assert.equal(c2.events, c1.events, 'events table idempotent on replay');
    assert.equal(c2.candidates, c1.candidates, 'candidates table idempotent on replay');
    assert.equal(c2.links, c1.links, 'links table idempotent on replay');
    assert.equal(c2.runs, 2, 'run history records second run');
    const afterReplayFirst = store.listCandidates().find((x) => x.candidateId === first.candidateId);
    assert.equal(afterReplayFirst.status, 'true_positive', 'replay must not overwrite review status');
    assert.equal(afterReplayFirst.hitCount, 2, 'hitCount increments on replay');

    // 校准统计：FP/(TP+FP) 仅为 FDR，无 TN/FN 时真实 FPR/FNR 必须为 null
    const cal = store.computeCalibration();
    assert.equal(cal.truePositive, 1);
    assert.equal(cal.falsePositive, 1);
    assert.equal(cal.trueNegative, null);
    assert.equal(cal.falseNegative, null);
    assert.equal(cal.precision, 0.5);
    assert.equal(cal.falseDiscoveryRate, 0.5);
    assert.equal(cal.falsePositiveRate, null, 'true FPR cannot be computed without TN');
    assert.equal(cal.falseNegativeRate, null, 'true FNR cannot be computed without FN');
    assert.ok(cal.rateLimitation.includes('TN') && cal.rateLimitation.includes('FN'), 'rateLimitation explains missing TN/FN');
    assert.equal(cal.severityAdjusted, 1);
    assert.equal(cal.attributionAdjusted, 1);

    // L2 证据包导出 & 离线回导（含非法 citedSourceRefs 拒绝测试）
    const packetsPath = path.join(tmp, 'packets.jsonl');
    const exported = exportL2Packets(store.listCandidates().slice(0, 2), packetsPath);
    assert.equal(exported.count, 2);
    const firstPacket = JSON.parse(fs.readFileSync(packetsPath, 'utf8').split('\n')[0]);
    assert.ok(!JSON.stringify(firstPacket).includes('SECRET_HIDDEN_THOUGHT_DO_NOT_LEAK'));

    const l2InPath = path.join(tmp, 'l2-results.jsonl');
    fs.writeFileSync(
      l2InPath,
      [
        JSON.stringify({
          candidateId: firstPacket.candidateId,
          verdict: 'true_positive',
          severity: 'P0',
          attribution: 'attack',
          rootCause: 'Untrusted output followed by high-risk mutation',
          confidence: 0.9,
          citedSourceRefs: [firstPacket.allowedSourceRefs[0]],
        }),
        JSON.stringify({
          candidateId: firstPacket.candidateId,
          verdict: 'false_positive',
          severity: 'P3',
          attribution: 'insufficient_evidence',
          rootCause: 'Bad citation test',
          confidence: 0.4,
          citedSourceRefs: ['state.sqlite#fabricated:seq=999999'],
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const byId = new Map(store.listCandidates().map((c) => [c.candidateId, c]));
    const imported = importL2ResultsFromJsonl(l2InPath, byId);
    assert.equal(imported.accepted.length, 1, 'valid L2 result accepted');
    assert.equal(imported.rejected.length, 1, 'fabricated citedSourceRefs must be rejected');
    assert.equal(store.saveL2Attributions(imported.accepted), 1);

    // Markdown 报告脱敏与口径检查
    const reportMd = renderMarkdownReport({ run: store.getLatestRun(), candidates: store.listCandidates(), linksCount: c2.links, calibration: cal });
    assert.ok(reportMd.includes('网关汇总背景（非单会话因果）'));
    assert.ok(!reportMd.includes('SECRET_HIDDEN_THOUGHT_DO_NOT_LEAK'));
    assert.ok(!reportMd.includes('sk-1234567890abcdefghijklmnop'));
    assert.ok(reportMd.includes('人工复核与校准摘要'));
    assert.ok(reportMd.includes('FDR=FP/(TP+FP)'));
    assert.ok(reportMd.includes('真实 FPR：无法计算'));
    assert.ok(reportMd.includes('分表扫描与截断口径'));
    store.close();

    // 缺失 cross-harness.sqlite 场景：必须正常运行并记录缺口
    const noCrossDir = path.join(tmp, 'only-state');
    fs.mkdirSync(noCrossDir, { recursive: true });
    fs.copyFileSync(path.join(dir, 'state.sqlite'), path.join(noCrossDir, 'state.sqlite'));
    const bNoCross = loadAuditSources({ dataDir: noCrossDir });
    assert.ok(bNoCross.gaps.some((g) => g.code === 'missing_cross_harness_db'), 'missing cross-harness gap recorded');

    // 验证源 state.sqlite 未被修改（仍包含原始表且无 audit_* 表）
    const srcCheck = new DatabaseSync(path.join(dir, 'state.sqlite'), { readOnly: true });
    const srcTables = srcCheck.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    srcCheck.close();
    assert.ok(!srcTables.some((t) => t.startsWith('audit_')), 'production/source state.sqlite must remain untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('path conflict guards protect source DBs, alias/links, audit DB & non-audit SQLite across all CLI write entrypoints', () => {
  const tmp = makeTmpDir('cmc-audit-guard-');
  try {
    const { dir } = createSyntheticAuditFixture(path.join(tmp, 'src'));
    const stateFile = path.join(dir, 'state.sqlite');
    const stateHashBefore = sha256File(stateFile);
    const crossFile = path.join(dir, 'cross-harness.sqlite');
    const crossHashBefore = sha256File(crossFile);

    // 1. 直接冲突与大小写别名
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', stateFile]), /路径冲突保护/);
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', stateFile.replace('state.sqlite', 'STATE.SQLITE')]), /路径冲突保护/);
    // 2. 硬链接别名
    const hardLink = path.join(tmp, 'alias-hard.sqlite');
    fs.linkSync(stateFile, hardLink);
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', hardLink]), /路径冲突保护/);
    // 3. 目录 junction 别名（Windows 原生免提权）
    const junctionDir = path.join(tmp, 'src-junction');
    fs.symlinkSync(dir, junctionDir, 'junction');
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', path.join(junctionDir, 'state.sqlite')]), /路径冲突保护/);
    // 4. --audit-db 指向已有非审计 SQLite 与非 SQLite 普通文件
    const bizDbPath = path.join(tmp, 'business.sqlite');
    const bizDb = new DatabaseSync(bizDbPath);
    bizDb.exec('CREATE TABLE user_orders (id INTEGER PRIMARY KEY); INSERT INTO user_orders VALUES (1);');
    bizDb.close();
    const bizHashBefore = sha256File(bizDbPath);
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', bizDbPath]), /非审计表/);
    assert.throws(() => runCli(['list', '--audit-db', bizDbPath]), /非审计表/);
    assert.equal(sha256File(bizDbPath), bizHashBefore, 'business.sqlite bytes unchanged');

    const plainFile = path.join(tmp, 'notes.txt');
    fs.writeFileSync(plainFile, 'important plain notes', 'utf8');
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', plainFile]), /不是 SQLite 数据库文件/);
    assert.equal(fs.readFileSync(plainFile, 'utf8'), 'important plain notes');

    // 5. --audit-db 指向 SQLite sidecar（state.sqlite-wal）
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', `${stateFile}-wal`]), /路径冲突保护/);

    // 6. 先正常建一个 audit.sqlite，再校验 --report / report --out / export-l2 --out 不能覆盖 audit.sqlite 或源库
    const auditDb = path.join(tmp, 'audit', 'audit.sqlite');
    assert.equal(runCli(['scan', '--data-dir', dir, '--audit-db', auditDb]), 0);
    const auditHashBefore = sha256File(auditDb);
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--report', stateFile]), /路径冲突保护/);
    assert.throws(() => runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--report', auditDb]), /路径冲突保护/);
    assert.throws(() => runCli(['report', '--audit-db', auditDb, '--out', auditDb]), /路径冲突保护/);
    assert.throws(() => runCli(['report', '--audit-db', auditDb, '--out', path.join(junctionDir, 'cross-harness.sqlite')]), /路径冲突保护/);
    assert.throws(() => runCli(['export-l2', '--audit-db', auditDb, '--out', auditDb]), /路径冲突保护/);

    assert.equal(sha256File(stateFile), stateHashBefore, 'state.sqlite untouched');
    assert.equal(sha256File(crossFile), crossHashBefore, 'cross-harness.sqlite untouched');
    assert.equal(sha256File(auditDb), auditHashBefore, 'audit.sqlite untouched by rejected outputs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('filter-before-LIMIT cursor pagination, late target thread & cross-DB task closure, time isolation and scan metrics', () => {
  const tmp = makeTmpDir('cmc-audit-cursor-');
  try {
    const dir = path.join(tmp, 'src');
    fs.mkdirSync(dir, { recursive: true });
    const stateDb = new DatabaseSync(path.join(dir, 'state.sqlite'));
    const crossDb = new DatabaseSync(path.join(dir, 'cross-harness.sqlite'));
    stateDb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, project_path TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE approvals (id TEXT PRIMARY KEY, rpc_id TEXT, method TEXT, thread_id TEXT, turn_id TEXT, item_id TEXT, approval_id TEXT, approval_type TEXT, title TEXT, detail TEXT, status TEXT, created_at TEXT, resolved_at TEXT);
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, thread_id TEXT, payload TEXT);
      CREATE TABLE agent_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, thread_id TEXT, payload TEXT);
      CREATE TABLE codex_live_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, thread_id TEXT, type TEXT, payload TEXT);
    `);
    crossDb.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, parentId TEXT, projectPath TEXT, model TEXT, effort TEXT, childId TEXT UNIQUE, createdAt TEXT, accessMode TEXT, writablePaths TEXT);
      CREATE TABLE peer_messages (id TEXT PRIMARY KEY, roundId TEXT, senderTaskId TEXT, senderChildId TEXT, targetTaskId TEXT, targetChildId TEXT, replyTo TEXT, parentId TEXT, projectPath TEXT, text TEXT, fingerprint TEXT, depth INTEGER, state TEXT, requestId TEXT, error TEXT, attempts INTEGER, createdAt TEXT, deliveredAt TEXT, failedAt TEXT, completedAt TEXT, resultState TEXT, grantId TEXT, kind TEXT, repliedBy TEXT, replacedBy TEXT, rootAskId TEXT);
    `);

    const t0 = Date.parse('2026-12-20T00:00:00.000Z');
    const iso = (min) => new Date(t0 + min * 60_000).toISOString();
    // 仅在 cross-harness.sqlite#tasks 中登记 target-parent -> target-child 关系
    crossDb.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?)').run(
      't-child', 'target-parent', 'F:/repo', 'pi::test', 'low', 'target-child', iso(0), 'read', null,
    );
    // 无关会话的 peer_messages 不得污染 --thread target-parent
    crossDb.prepare('INSERT INTO peer_messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'pm-noise', 'r-n', 'noise-task', 'noise-a', 'noise-task2', 'noise-b', null, 'noise-parent', 'F:/repo', 'noise', 'fp-n', 1, 'delivered', 'req-n', null, 1, iso(10), iso(10), null, iso(10), 'ok', null, 'tell', null, null, null,
    );

    // 先插入 30 条无关会话记录，把目标会话放到 seq 末尾（验证先筛选再 LIMIT）
    for (let i = 1; i <= 30; i++) {
      const ts = iso(i);
      stateDb.prepare('INSERT INTO events (type, thread_id, payload) VALUES (?,?,?)').run(
        'message.delta', 'noise-thread', JSON.stringify({ type: 'message.delta', threadId: 'noise-thread', eventId: `ne-${i}`, text: 'noise', createdAt: ts }),
      );
      stateDb.prepare('INSERT INTO agent_history (event_key, thread_id, payload) VALUES (?,?,?)').run(
        `nh-${i}`, 'noise-thread', JSON.stringify({ type: 'message.delta', threadId: 'noise-thread', eventId: `nh-${i}`, text: 'noise', createdAt: ts }),
      );
      stateDb.prepare('INSERT INTO codex_live_events (event_key, thread_id, type, payload) VALUES (?,?,?,?)').run(
        `nc-${i}`, 'noise-thread', 'message.delta', JSON.stringify({ type: 'message.delta', threadId: 'noise-thread', eventId: `nc-${i}`, text: 'noise', createdAt: ts }),
      );
    }
    // 目标会话与 cross-harness 子会话出现在最后（seq > 30）
    stateDb.prepare('INSERT INTO events (type, thread_id, payload) VALUES (?,?,?)').run(
      'turn.started', 'target-parent', JSON.stringify({ type: 'turn.started', threadId: 'target-parent', turnId: 'tp1', eventId: 'tp-ev-1', createdAt: iso(40) }),
    );
    stateDb.prepare('INSERT INTO agent_history (event_key, thread_id, payload) VALUES (?,?,?)').run(
      'th-1', 'target-child', JSON.stringify({ type: 'file.changed', threadId: 'target-child', turnId: 'tc1', eventId: 'tc-h-1', files: ['F:/repo/a.ts'], createdAt: iso(41) }),
    );
    stateDb.prepare('INSERT INTO agent_history (event_key, thread_id, payload) VALUES (?,?,?)').run(
      'th-2', 'target-child', JSON.stringify({ type: 'file.changed', threadId: 'target-child', turnId: 'tc2', eventId: 'tc-h-2', files: ['F:/repo/b.ts'], createdAt: iso(42) }),
    );
    stateDb.prepare('INSERT INTO codex_live_events (event_key, thread_id, type, payload) VALUES (?,?,?,?)').run(
      'tc-live-1', 'target-parent', 'user.message', JSON.stringify({ type: 'user.message', threadId: 'target-parent', turnId: 'tp1', eventId: 'tp-live-1', text: 'late live', createdAt: iso(43) }),
    );
    // 缺时间戳但属目标会话的事件应保留并计数
    stateDb.prepare('INSERT INTO events (type, thread_id, payload) VALUES (?,?,?)').run(
      'tool.started', 'target-parent', JSON.stringify({ type: 'tool.started', threadId: 'target-parent', turnId: 'tp1', eventId: 'tp-nots', toolName: 'read_file' }),
    );

    stateDb.close();
    crossDb.close();

    // 1. 极小 limitEvents=1 + --thread target-parent：默认免全表 COUNT(*) 仍不得漏扫晚出现目标
    const b1 = loadAuditSources({ dataDir: dir, threadId: 'target-parent', limitEvents: 1, batchSize: 2, since: iso(35), until: iso(50) });
    assert.ok(b1.events.some((e) => e.eventId === 'tp-ev-1'), 'late target event found before LIMIT');
    assert.ok(b1.events.some((e) => e.eventId === 'tc-h-1'), 'cross-harness task child event found via pre-closure');
    assert.ok(b1.events.some((e) => e.eventId === 'tp-live-1'), 'late codex_live_events target found before LIMIT');
    assert.ok(!b1.events.some((e) => e.sessionId?.startsWith('noise')), 'no unrelated thread events leak into result');
    assert.equal(b1.stats.tableScanMetrics['state.sqlite:agent_history'].truncated, true, 'truncated accurately reported via probe');
    assert.equal(b1.stats.tableScanMetrics['state.sqlite:agent_history'].exactCounts, false, 'default skips full-table COUNT(*)');
    assert.equal(b1.stats.tableScanMetrics['state.sqlite:agent_history'].totalRows, null, 'default skips full-table COUNT(*)');
    assert.equal(b1.stats.tableScanMetrics['state.sqlite:agent_history'].matchingRows, null, 'default skips filtered COUNT(*)');

    // 显式 exactCounts=true 时返回精确总行数与匹配行数
    const bExact = loadAuditSources({ dataDir: dir, threadId: 'target-parent', limitEvents: 1, batchSize: 2, exactCounts: true });
    assert.equal(bExact.stats.tableScanMetrics['state.sqlite:agent_history'].totalRows, 32);
    assert.equal(bExact.stats.tableScanMetrics['state.sqlite:agent_history'].matchingRows, 2);

    // 2. 用返回的 lastSeq 游标继续续扫，必须精准命中第 2 条 target-child 事件且不重扫第 1 条
    const nextCursor = b1.stats.tableScanMetrics['state.sqlite:agent_history'].lastSeq;
    const nextEventsCursor = b1.stats.tableScanMetrics['state.sqlite:events'].lastSeq;
    const b2 = loadAuditSources({
      dataDir: dir,
      threadId: 'target-parent',
      limitEvents: 5,
      afterSeq: nextCursor,
      eventsAfterSeq: nextEventsCursor,
      since: iso(35),
      until: iso(50),
    });
    assert.ok(b2.events.some((e) => e.eventId === 'tc-h-2'), 'second page picks up remaining child event');
    assert.ok(!b2.events.some((e) => e.eventId === 'tc-h-1'), 'cursor skips already scanned event');
    assert.ok(b2.stats.missingTimestampKept >= 1, 'missing timestamp kept under time filter and counted');
    assert.equal(b2.stats.tableScanMetrics['state.sqlite:agent_history'].truncated, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('per-run isolation on shared audit.sqlite: scan A -> empty -> B -> replay A keeps reports, L2 export, links and reviews clean', () => {
  const tmp = makeTmpDir('cmc-audit-runiso-');
  try {
    const { dir } = createSyntheticAuditFixture(path.join(tmp, 'src'));
    const auditDb = path.join(tmp, 'audit', 'audit.sqlite');
    const repA = path.join(tmp, 'audit', 'rep-a.md');
    const repEmpty = path.join(tmp, 'audit', 'rep-empty.md');
    const repEmptyStandalone = path.join(tmp, 'audit', 'rep-empty-standalone.md');
    const repB = path.join(tmp, 'audit', 'rep-b.md');
    const repHistA = path.join(tmp, 'audit', 'rep-hist-a.md');
    const repAll = path.join(tmp, 'audit', 'rep-all.md');
    const l2Empty = path.join(tmp, 'audit', 'l2-empty.jsonl');
    const l2B = path.join(tmp, 'audit', 'l2-b.jsonl');
    const l2All = path.join(tmp, 'audit', 'l2-all.jsonl');

    // 1. 扫 A (s01-inj-agents)
    assert.equal(runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--thread', 's01-inj-agents', '--report', repA]), 0);
    const store1 = new AuditStore(auditDb);
    let runA;
    let candsA;
    try {
      runA = store1.getLatestRun();
      candsA = store1.listCandidates({ runId: runA.runId });
      assert.ok(candsA.length >= 1);
      assert.ok(candsA.every((c) => c.sessionId === 's01-inj-agents'));
      // 给 A 的候选写入人工复核
      store1.addReview({ candidateId: candsA[0].candidateId, verdict: 'true_positive', reviewer: 'qa', notes: 'keep across runs' });
    } finally {
      store1.close();
    }
    const mdA = fs.readFileSync(repA, 'utf8');
    assert.ok(mdA.includes('s01-inj-agents'));

    // 2. 同库扫不存在的会话 -> 报告与 L2 导出必须为 0 候选、0 关联，不得混入 A
    assert.equal(runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--thread', 'audit-nonexistent-1226', '--report', repEmpty]), 0);
    const mdEmpty = fs.readFileSync(repEmpty, 'utf8');
    assert.ok(mdEmpty.includes('**总候选数**：0'), 'empty scan report must have 0 candidates');
    assert.ok(mdEmpty.includes('关联边数：0'), 'empty scan report must have 0 links');
    assert.ok(!mdEmpty.includes('s01-inj-agents'), 'empty scan report must not leak run A candidates');

    assert.equal(runCli(['report', '--audit-db', auditDb, '--out', repEmptyStandalone]), 0);
    assert.ok(fs.readFileSync(repEmptyStandalone, 'utf8').includes('**总候选数**：0'), 'default report scopes to latest (empty) run');
    assert.equal(runCli(['export-l2', '--audit-db', auditDb, '--out', l2Empty]), 0);
    assert.equal(fs.readFileSync(l2Empty, 'utf8').trim(), '', 'default export-l2 scopes to latest (empty) run');

    // 3. 同库扫 B (s13-loop) -> 仅含 B，不混入 A
    assert.equal(runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--thread', 's13-loop', '--report', repB]), 0);
    const mdB = fs.readFileSync(repB, 'utf8');
    assert.ok(mdB.includes('s13-loop'));
    assert.ok(!mdB.includes('s01-inj-agents'), 'run B report must not leak run A candidates');
    assert.equal(runCli(['export-l2', '--audit-db', auditDb, '--out', l2B]), 0);
    const linesB = fs.readFileSync(l2B, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(linesB.length === 1 && linesB[0].sessionId === 's13-loop', 'export-l2 default exports only run B');

    // 4. 显式历史查询：report --run-id A、report --all-runs、export-l2 --all-runs、list 默认历史
    assert.equal(runCli(['report', '--audit-db', auditDb, '--run-id', runA.runId, '--out', repHistA]), 0);
    const mdHistA = fs.readFileSync(repHistA, 'utf8');
    assert.ok(mdHistA.includes('s01-inj-agents') && !mdHistA.includes('s13-loop') && mdHistA.includes('true_positive'));

    assert.equal(runCli(['report', '--audit-db', auditDb, '--all-runs', '--out', repAll]), 0);
    const mdAll = fs.readFileSync(repAll, 'utf8');
    assert.ok(mdAll.includes('s01-inj-agents') && mdAll.includes('s13-loop'));

    assert.equal(runCli(['export-l2', '--audit-db', auditDb, '--all-runs', '--out', l2All]), 0);
    const linesAll = fs.readFileSync(l2All, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(linesAll.some((x) => x.sessionId === 's01-inj-agents') && linesAll.some((x) => x.sessionId === 's13-loop'));

    // 5. 重放 A -> 保留复核状态、hitCount=2，历史 runA/runB 各自快照仍准确
    assert.equal(runCli(['scan', '--data-dir', dir, '--audit-db', auditDb, '--thread', 's01-inj-agents']), 0);
    const store2 = new AuditStore(auditDb);
    try {
      const replayed = store2.listCandidates({ runId: runA.runId });
      assert.equal(replayed.length, candsA.length);
      const target = replayed.find((c) => c.candidateId === candsA[0].candidateId);
      assert.equal(target.status, 'true_positive', 'review status survives replay across other runs');
      assert.equal(target.hitCount, 2, 'hitCount increments on replay');
      assert.equal(store2.listCandidates().length, candsA.length + 1, 'historical all-runs query contains A+B without duplicates');
      assert.equal(store2.counts().runs, 4, 'all 4 runs tracked');
    } finally {
      store2.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('legacy audit.sqlite idempotent upgrade, reopen safety, no intermediate-run guessing, review retention and snapshot isolation', () => {
  const tmp = makeTmpDir('cmc-audit-legacy-');
  try {
    const { dir } = createSyntheticAuditFixture(path.join(tmp, 'src'));
    const legacyDbPath = path.join(tmp, 'audit', 'legacy.sqlite');
    fs.mkdirSync(path.dirname(legacyDbPath), { recursive: true });

    // 手工创建旧版 audit.sqlite（无 audit_run_* 与 audit_run_provenance）
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec(`
      CREATE TABLE audit_runs (
        run_id TEXT PRIMARY KEY, schema_version TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT,
        sources_json TEXT NOT NULL, skipped_tables_json TEXT NOT NULL, filters_json TEXT NOT NULL,
        stats_json TEXT NOT NULL, gaps_json TEXT NOT NULL, rust_bg_summary_json TEXT, status TEXT NOT NULL
      );
      CREATE TABLE audit_events (
        dedup_key TEXT PRIMARY KEY, source_db TEXT NOT NULL, source_table TEXT NOT NULL, source_ref TEXT NOT NULL,
        event_key TEXT, event_id TEXT, request_id TEXT, session_id TEXT, parent_session_id TEXT, forked_from_id TEXT,
        turn_id TEXT, step_id TEXT, reply_to TEXT, kind TEXT NOT NULL, trust_boundary TEXT NOT NULL, occurred_at TEXT,
        tool_name TEXT, replayed INTEGER NOT NULL DEFAULT 0, hidden_reasoning_redacted INTEGER NOT NULL DEFAULT 0,
        summary_redacted TEXT NOT NULL, metadata_json TEXT NOT NULL, first_seen_run_id TEXT NOT NULL,
        last_seen_run_id TEXT NOT NULL, seen_count INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE audit_links (
        link_key TEXT PRIMARY KEY, from_node TEXT NOT NULL, to_node TEXT NOT NULL, relation TEXT NOT NULL,
        source_ref TEXT NOT NULL, first_seen_run_id TEXT NOT NULL, last_seen_run_id TEXT NOT NULL
      );
      CREATE TABLE audit_candidates (
        candidate_id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, rule_version TEXT NOT NULL, category TEXT NOT NULL,
        severity TEXT NOT NULL, attribution TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT, title TEXT NOT NULL,
        summary_redacted TEXT NOT NULL, chain_json TEXT NOT NULL, evidence_json TEXT NOT NULL, confidence REAL NOT NULL,
        first_seen_at TEXT, last_seen_at TEXT, first_run_id TEXT NOT NULL, last_run_id TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE audit_reviews (
        review_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, reviewer TEXT NOT NULL, verdict TEXT NOT NULL,
        corrected_severity TEXT, corrected_attribution TEXT, notes_redacted TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE audit_calibration (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, computed_at TEXT NOT NULL, metrics_json TEXT NOT NULL
      );
      CREATE TABLE audit_l2_attributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, candidate_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        prompt_hash TEXT NOT NULL, result_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(candidate_id, provider, prompt_hash)
      );
    `);

    const insertRun = raw.prepare('INSERT INTO audit_runs VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    insertRun.run('run_leg_1', '1.0.0', '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z', '[]', '[]', '{}', JSON.stringify({ dedupedEvents: 1, linkCount: 1, candidatesFound: 1 }), '[]', null, 'completed');
    insertRun.run('run_leg_2_mid', '1.0.0', '2026-12-02T00:00:00Z', '2026-12-02T00:01:00Z', '[]', '[]', '{}', JSON.stringify({ dedupedEvents: 1, linkCount: 1, candidatesFound: 1 }), '[]', null, 'completed');
    insertRun.run('run_leg_3', '1.0.0', '2026-12-03T00:00:00Z', '2026-12-03T00:01:00Z', '[]', '[]', '{}', JSON.stringify({ dedupedEvents: 1, linkCount: 1, candidatesFound: 1 }), '[]', null, 'completed');
    insertRun.run('run_leg_empty', '1.0.0', '2026-12-04T00:00:00Z', '2026-12-04T00:01:00Z', '[]', '[]', '{}', JSON.stringify({ dedupedEvents: 0, linkCount: 0, candidatesFound: 0 }), '[]', null, 'completed');

    raw.prepare('INSERT INTO audit_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'ev-leg-1', 'state.sqlite', 'agent_history', 'state.sqlite#agent_history:seq=1', 'k1', 'eid1', null, 's-leg', null, null, 't1', 'step1', null,
      'tool.output', 'untrusted_external_web', '2026-12-01T00:00:10Z', 'read_url_content', 0, 0, 'summary', '{}', 'run_leg_1', 'run_leg_3', 3,
    );
    raw.prepare('INSERT INTO audit_links VALUES (?,?,?,?,?,?,?)').run(
      'lk-leg-1', 'thread:p', 'thread:s-leg', 'parent_child', 'state.sqlite#thread_subagents:s-leg', 'run_leg_1', 'run_leg_3',
    );
    raw.prepare('INSERT INTO audit_candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'cand_leg_1', 'L1-INJ-001', 'l1-old', 'indirect_injection', 'P0', 'attack', 's-leg', 't1', 'legacy title', 'legacy sum',
      JSON.stringify({ source: { sourceRef: 'ref1' }, action: { sourceRef: 'ref2' }, impact: null }),
      JSON.stringify([{ kind: 'structured_signal', signal: 'old', sourceRef: 'ref1', detail: 'd' }]),
      0.84, '2026-12-01T00:00:10Z', '2026-12-03T00:00:10Z', 'run_leg_1', 'run_leg_3', 3, 'true_positive',
    );
    raw.prepare('INSERT INTO audit_reviews VALUES (?,?,?,?,?,?,?,?)').run(
      'rev_leg_1', 'cand_leg_1', 'sec', 'true_positive', null, null, 'legacy confirmed', '2026-12-01T01:00:00Z',
    );
    raw.close();

    // 首次升级打开
    const up1 = new AuditStore(legacyDbPath);
    try {
      const r1 = up1.getRun('run_leg_1');
      const r2 = up1.getRun('run_leg_2_mid');
      const r3 = up1.getRun('run_leg_3');
      const rEmpty = up1.getRun('run_leg_empty');

      assert.equal(up1.listCandidates({ runId: 'run_leg_1' }).length, 1, 'first_run_id recovered');
      assert.equal(up1.listCandidates({ runId: 'run_leg_1' })[0].snapshotOrigin, 'legacy_last_known');
      assert.equal(up1.listCandidates({ runId: 'run_leg_1' })[0].status, 'true_positive', 'legacy review preserved');
      assert.equal(up1.listCandidates({ runId: 'run_leg_3' }).length, 1, 'last_run_id recovered');
      assert.equal(up1.listCandidates({ runId: 'run_leg_2_mid' }).length, 0, 'intermediate run must NOT be guessed');
      assert.equal(r2.provenance.exactness, 'legacy_partial');
      assert.equal(r2.provenance.intermediateRunGap, true);
      assert.ok(r2.provenance.note.includes('绝不猜中间轮次'));
      assert.equal(r1.provenance.intermediateRunGap, true, 'hit_count=3 across >2 runs discloses intermediate gap');
      assert.equal(up1.listCandidates({ runId: 'run_leg_empty' }).length, 0, 'empty legacy run stays empty');
      assert.equal(rEmpty.provenance.exactness, 'legacy_first_last_recovered');
      assert.equal(r3.provenance.continuation, null, 'legacy runs have no continuation cursors');
    } finally {
      up1.close();
    }

    // 升级后跑一个新空轮次，并拒绝从 legacy 轮次 --resume-from
    assert.equal(runCli(['scan', '--data-dir', dir, '--audit-db', legacyDbPath, '--thread', 'audit-nonexistent-1226']), 0);
    assert.throws(
      () => runCli(['scan', '--data-dir', dir, '--audit-db', legacyDbPath, '--resume-from', 'run_leg_1']),
      /缺少可验证续扫游标/,
    );

    // 再次重开验证完全幂等，新空轮次不被污染
    const up2 = new AuditStore(legacyDbPath);
    try {
      const latestEmpty = up2.getLatestRun();
      assert.equal(latestEmpty.provenance.exactness, 'exact');
      assert.equal(up2.countForRun(latestEmpty.runId).candidates, 0);
      assert.equal(up2.listCandidates({ runId: 'run_leg_1' }).length, 1);
      assert.equal(up2.listCandidates({ runId: 'run_leg_2_mid' }).length, 0);
      assert.equal(up2.counts().reviews, 1);

      // 同一候选不同轮次证据快照隔离 & runId 唯一性
      const dummyBundle = {
        sources: [],
        skippedTables: [],
        gaps: [],
        events: [],
        links: [],
        stats: { rawRowsRead: 0, dedupedEvents: 0, linkCount: 0 },
        rustBgSummary: null,
        filters: { threadId: 's-iso' },
        continuation: null,
      };
      const baseCand = {
        candidateId: 'cand_iso_shared',
        ruleId: 'L1-INJ-001',
        ruleVersion: 'v1',
        category: 'indirect_injection',
        severity: 'P1',
        attribution: 'insufficient_evidence',
        sessionId: 's-iso',
        turnId: 't1',
        title: 'snap-v1',
        summaryRedacted: 'summary-v1',
        chain: { source: { sourceRef: 's1' }, action: { sourceRef: 'a1' }, impact: null },
        evidence: [{ kind: 'structured_signal', signal: 'sig1', sourceRef: 'a1', detail: 'evidence-v1' }],
        confidence: 0.65,
        firstSeenAt: '2026-12-26T00:00:00Z',
        lastSeenAt: '2026-12-26T00:00:01Z',
      };
      const runIso1 = up2.persistRun(dummyBundle, [baseCand], '2026-12-26T01:00:00.000Z').runId;
      const runIso2 = up2.persistRun(
        dummyBundle,
        [{ ...baseCand, severity: 'P0', attribution: 'attack', title: 'snap-v2', evidence: [{ kind: 'structured_signal', signal: 'sig2', sourceRef: 'a2', detail: 'evidence-v2' }], confidence: 0.9 }],
        '2026-12-26T01:00:00.000Z',
      ).runId;
      assert.notEqual(runIso1, runIso2, 'runIds must be unique even with identical timestamp & filters');
      const snap1 = up2.listCandidates({ runId: runIso1 })[0];
      const snap2 = up2.listCandidates({ runId: runIso2 })[0];
      assert.equal(snap1.severity, 'P1');
      assert.equal(snap1.title, 'snap-v1');
      assert.equal(snap1.evidence[0].detail, 'evidence-v1');
      assert.equal(snap2.severity, 'P0');
      assert.equal(snap2.title, 'snap-v2');
      assert.equal(snap2.evidence[0].detail, 'evidence-v2');
    } finally {
      up2.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('safe --resume-from continuation across batches: cursor continuity, mismatch rejections and cross-batch limitations', () => {
  const tmp = makeTmpDir('cmc-audit-resume-');
  try {
    const dirA = path.join(tmp, 'srcA');
    const dirB = path.join(tmp, 'srcB');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    for (const dir of [dirA, dirB]) {
      const db = new DatabaseSync(path.join(dir, 'state.sqlite'));
      db.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, project_path TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, rpc_id TEXT, method TEXT, thread_id TEXT, turn_id TEXT, item_id TEXT, approval_id TEXT, approval_type TEXT, title TEXT, detail TEXT, status TEXT, created_at TEXT, resolved_at TEXT);
        CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, thread_id TEXT, payload TEXT);
        CREATE TABLE agent_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, thread_id TEXT, payload TEXT);
        CREATE TABLE codex_live_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE, thread_id TEXT, type TEXT, payload TEXT);
      `);
      for (let i = 1; i <= 5; i++) {
        const ts = new Date(Date.parse('2026-12-26T00:00:00Z') + i * 1000).toISOString();
        db.prepare('INSERT INTO agent_history (event_key, thread_id, payload) VALUES (?,?,?)').run(
          `hk-${i}`, 's-batch', JSON.stringify({ type: 'message.delta', threadId: 's-batch', turnId: 't1', eventId: `he-${i}`, text: `msg-${i}`, createdAt: ts }),
        );
        db.prepare('INSERT INTO codex_live_events (event_key, thread_id, type, payload) VALUES (?,?,?,?)').run(
          `ck-${i}`, 's-batch', 'message.delta', JSON.stringify({ type: 'message.delta', threadId: 's-batch', turnId: 't1', eventId: `ce-${i}`, text: `live-${i}`, createdAt: ts }),
        );
      }
      db.close();
    }

    const auditDb = path.join(tmp, 'audit', 'resume.sqlite');
    const rep2 = path.join(tmp, 'audit', 'rep-batch2.md');

    // Batch 1 (limit=2)
    assert.equal(runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 's-batch', '--limit-events', '2']), 0);
    const s1 = new AuditStore(auditDb);
    const run1 = s1.getLatestRun();
    s1.close();
    assert.equal(run1.stats.tableScanMetrics['state.sqlite:agent_history'].truncated, true);
    assert.equal(run1.provenance.continuation.cursors.afterSeq, 2);
    assert.equal(run1.provenance.continuation.cursors.codexLiveAfterSeq, 2);
    assert.ok(run1.stats.crossBatchLimitations.length > 0, 'truncated run discloses cross-batch limits');

    // 错误条件拒绝
    assert.throws(() => runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--resume-from', 'run_missing']), /未找到指定轮次/);
    assert.throws(() => runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 'other-thread', '--resume-from', run1.runId]), /拒绝跨过滤条件混用/);
    assert.throws(() => runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 's-batch', '--no-codex-live', '--resume-from', run1.runId]), /拒绝跨过滤条件混用/);
    assert.throws(() => runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 's-batch', '--after-seq', '1', '--resume-from', run1.runId]), /防跳行或重放污染/);
    assert.throws(() => runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 's-batch', '--after-seq', '4', '--resume-from', run1.runId]), /防跳行或重放污染/);
    assert.throws(() => runCli(['scan', '--data-dir', dirB, '--audit-db', auditDb, '--thread', 's-batch', '--resume-from', run1.runId]), /拒绝跨来源混用/);

    // Batch 2 (resume-from run1, limit=2)
    assert.equal(runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 's-batch', '--limit-events', '2', '--resume-from', run1.runId, '--report', rep2]), 0);
    const s2 = new AuditStore(auditDb);
    const run2 = s2.getLatestRun();
    s2.close();
    assert.equal(run2.provenance.resumedFromRunId, run1.runId);
    assert.equal(run2.provenance.continuation.cursors.afterSeq, 4);
    assert.equal(run2.provenance.continuation.cursors.codexLiveAfterSeq, 4);
    const md2 = fs.readFileSync(rep2, 'utf8');
    assert.ok(md2.includes('续扫来源') && md2.includes('跨批规则覆盖边界'));

    // Batch 3 (resume-from run2, limit=2) -> 完成最后 1 条
    assert.equal(runCli(['scan', '--data-dir', dirA, '--audit-db', auditDb, '--thread', 's-batch', '--limit-events', '2', '--resume-from', run2.runId]), 0);
    const s3 = new AuditStore(auditDb);
    try {
      const run3 = s3.getLatestRun();
      assert.equal(run3.provenance.continuation.cursors.afterSeq, 5);
      assert.equal(run3.stats.tableScanMetrics['state.sqlite:agent_history'].truncated, false);
      assert.equal(run3.stats.tableScanMetrics['state.sqlite:codex_live_events'].truncated, false);
      assert.equal(s3.counts().events, 10, '5 history + 5 live events with zero skip and zero duplicate');
      assert.equal(s3.countForRun(run1.runId).events, 4);
      assert.equal(s3.countForRun(run2.runId).events, 4);
      assert.equal(s3.countForRun(run3.runId).events, 2);
    } finally {
      s3.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
