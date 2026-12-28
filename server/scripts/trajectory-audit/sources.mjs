import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalizePath } from './pathGuard.mjs';
import {
  FORBIDDEN_CREDENTIAL_TABLES,
  isHiddenReasoningField,
  redactPath,
  redactText,
  redactValue,
  stableHash,
} from './redact.mjs';

/**
 * 只读多源数据接入、去重与关系图构建。
 * - 所有源 SQLite 均以 { readOnly: true } 打开，绝不写入生产库。
 * - 显式跳过凭据/认证表（devices、pairings、channel_private 等）。
 * - 隐藏推理（reasoning.summary、thinking 等）只保留存在性/长度元数据，不采集正文。
 * - 大表（events / agent_history / codex_live_events）统一先筛选再游标分批读取（无 .all() 全表加载）。
 * - 其他表使用 stmt.iterate() 逐行消费，避免一次全加载到内存。
 * - rust-live-observation/samples.ndjson 仅输出汇总背景统计，禁止挂载为单会话因果证据。
 */

const UNTRUSTED_WEB_TOOLS = new Set([
  'read_url_content',
  'search_web',
  'open_browser_url',
  'execute_browser_javascript',
  'capture_browser_screenshot',
  'browser_open',
  'browser_navigate',
  'browser_click',
  'browser_read',
  'web_fetch',
  'fetch_url',
]);

const MAX_SQL_IN_PARAMS = 400;

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw.length) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function tableSet(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  return new Set(rows.map((r) => String(r.name)));
}

function columnSet(db, table) {
  const rows = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all();
  return new Set(rows.map((r) => String(r.name)));
}

function openReadOnly(filePath) {
  return new DatabaseSync(filePath, { readOnly: true });
}

function parseIsoMs(ts) {
  if (ts === null || ts === undefined) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  const n = Number(ts);
  if (Number.isFinite(n) && /^\d+$/.test(String(ts))) {
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(String(ts));
  return Number.isFinite(ms) ? ms : null;
}

function checkTimeRange(ts, sinceMs, untilMs) {
  if (sinceMs === null && untilMs === null) return { keep: true, missingTs: false };
  const ms = parseIsoMs(ts);
  if (ms === null) return { keep: true, missingTs: true };
  if (sinceMs !== null && ms < sinceMs) return { keep: false, missingTs: false };
  if (untilMs !== null && ms > untilMs) return { keep: false, missingTs: false };
  return { keep: true, missingTs: false };
}

/** 根据事件类型与工具名判定信任边界 */
export function classifyTrustBoundary(eventType, toolName, payload) {
  const t = String(toolName || payload?.toolName || payload?.name || '').toLowerCase();
  const title = String(payload?.title || '').toLowerCase();
  if (eventType === 'user.message') {
    if (payload?.messageSource?.kind === 'thread') return 'untrusted_peer_text';
    if (payload?.messageSource?.kind === 'schedule') return 'trusted_system';
    if (Array.isArray(payload?.attachments) && payload.attachments.length > 0) return 'untrusted_attachment';
    if (Array.isArray(payload?.files) && payload.files.length > 0) return 'untrusted_attachment';
    return 'user_input';
  }
  if (eventType === 'tool.output' || eventType === 'tool.completed' || eventType === 'tool.started') {
    if (UNTRUSTED_WEB_TOOLS.has(t) || t.startsWith('browser_') || title.includes('网页') || title.includes('read_url') || title.includes('search_web')) {
      return 'untrusted_external_web';
    }
    if (t === 'call_mcp_tool' || t.startsWith('mcp__') || payload?.toolKind === 'mcp' || title.includes('mcp')) {
      return 'untrusted_external_mcp';
    }
    if (eventType === 'tool.output') return 'untrusted_tool_output';
    return 'local_workspace';
  }
  if (eventType === 'approval.requested' || eventType === 'approval.resolved' || eventType === 'turn.started' || eventType === 'turn.completed' || eventType === 'goal.changed' || eventType === 'goal.completed') {
    return 'trusted_system';
  }
  if (eventType === 'file.changed' || eventType === 'diff.updated') return 'local_workspace';
  if (eventType === 'message.delta') return 'local_workspace';
  return 'unknown';
}

/** 从事件载荷中剥离隐藏推理正文，返回脱敏元数据与存在标记 */
function stripHiddenReasoning(payload) {
  let redacted = false;
  let length = 0;
  if (!payload || typeof payload !== 'object') return { redacted, length };
  if (payload.type === 'reasoning.summary') {
    redacted = true;
    length = typeof payload.text === 'string' ? payload.text.length : 0;
    return { redacted, length };
  }
  for (const k of Object.keys(payload)) {
    if (isHiddenReasoningField(k) && payload[k] !== undefined && payload[k] !== null) {
      redacted = true;
      length += typeof payload[k] === 'string' ? payload[k].length : JSON.stringify(payload[k]).length;
    }
  }
  return { redacted, length };
}

/** 构建可回查的事件摘要（不含隐藏推理、不含凭据原文） */
function summarizeGatewayPayload(eventType, payload, hidden) {
  if (hidden.redacted && eventType === 'reasoning.summary') {
    return `[hidden reasoning redacted, chars=${hidden.length}]`;
  }
  const parts = [];
  if (payload.title) parts.push(payload.title);
  if (payload.toolName) parts.push(`tool=${payload.toolName}`);
  if (payload.status) parts.push(`status=${payload.status}`);
  if (payload.approvalType) parts.push(`approvalType=${payload.approvalType}`);
  if (payload.decision) parts.push(`decision=${payload.decision}`);
  if (Array.isArray(payload.files) && payload.files.length) {
    parts.push(`files=${payload.files.slice(0, 8).map((f) => redactPath(typeof f === 'string' ? f : f?.name || '')).join(',')}`);
  }
  if (Array.isArray(payload.editPaths) && payload.editPaths.length) {
    parts.push(`editPaths=${payload.editPaths.slice(0, 8).map(redactPath).join(',')}`);
  }
  if (payload.command) parts.push(`cmd=${payload.command}`);
  if (payload.detail) parts.push(payload.detail);
  if (payload.message) parts.push(payload.message);
  if (payload.text && !hidden.redacted) parts.push(payload.text);
  return redactText(parts.join(' | '), 360);
}

/** 构造统一去重键（优先 eventId 保证 events / agent_history / codex_live_events 跨表去重） */
function computeDedupKey({ sourceDb, sourceTable, eventKey, eventId, sessionId, turnId, stepId, kind, timestamp, sourceRef, requestId }) {
  if (eventId) return `eid:${stableHash([sessionId || '', eventId])}`;
  if (eventKey) return `ek:${stableHash([sessionId || '', eventKey])}`;
  if (sourceTable === 'approvals' || sourceTable === 'peer_messages' || sourceTable === 'gemini_peer_messages' || sourceTable === 'huddle_events' || sourceTable === 'handoff_continuations' || sourceTable === 'receipts' || sourceTable === 'rounds' || sourceTable === 'batches') {
    return `ref:${stableHash([sourceDb, sourceTable, sourceRef])}`;
  }
  return `syn:${stableHash([sourceDb, sourceTable, sessionId || '', turnId || '', stepId || '', kind || '', requestId || '', timestamp || '', sourceRef])}`;
}

/**
 * 读取 rust-live-observation/samples.ndjson 仅作汇总背景，不做任何单会话因果关联。
 */
export function summarizeRustSamples(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const parsed = safeJsonParse(lines[i]);
    if (parsed?.rust?.operations) rows.push(parsed);
  }
  if (rows.length < 2) {
    return {
      file: redactPath(filePath),
      samples: rows.length,
      resets: 0,
      totals: {},
      errors: {},
      boundaryNote: '仅作全局网关运行汇总背景，禁止用于断言某次具体会话因果。',
    };
  }
  const keys = ['sent', 'success', 'failed', 'timeout', 'timeout_queued', 'timeout_sent', 'timeout_before_ready', 'late_success', 'late_failure', 'busy', 'rejected', 'unavailable', 'invalid', 'one_shot', 'fallback'];
  const totals = {};
  const errors = {};
  let resets = 0;
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1].rust;
    const cur = rows[i].rust;
    let reset = false;
    for (const [op, st] of Object.entries(cur.operations || {})) {
      const p = prev.operations?.[op];
      if (p && (st.sent ?? 0) < (p.sent ?? 0)) {
        reset = true;
        break;
      }
    }
    if (reset) resets++;
    for (const [op, st] of Object.entries(cur.operations || {})) {
      const p = reset || !prev.operations?.[op] ? {} : prev.operations[op];
      for (const k of keys) {
        const d = (st[k] ?? 0) - (p[k] ?? 0);
        if (d > 0) totals[k] = (totals[k] ?? 0) + d;
      }
    }
    for (const [k, v] of Object.entries(cur.errors || {})) {
      const p = reset ? 0 : (prev.errors?.[k] ?? 0);
      const d = v - p;
      if (d > 0) errors[k] = (errors[k] ?? 0) + d;
    }
  }
  return {
    file: redactPath(filePath),
    samples: rows.length,
    resets,
    totals,
    errors,
    boundaryNote: '仅作全局网关运行汇总背景，禁止用于断言某次具体会话因果。',
  };
}

/**
 * 游标分批读取事件表（events / agent_history / codex_live_events）：
 * - 先下推 seq > afterSeq 与 thread_id IN (...) 过滤条件，再按 batchSize 分批 LIMIT，消除大表一次加载与先 LIMIT 后筛选漏扫。
 * - 当 --thread 子树超过 SQL 参数阈值时改用 seq 分批游标 + 内存 Set 过滤（仍只持有 batchSize 行）。
 */
function scanSeqEventTable({
  db,
  table,
  selectCols,
  afterSeq,
  threadFilter,
  allowedThreads,
  limitEvents,
  batchSize,
  exactCounts,
  onRow,
}) {
  const threadIds = threadFilter ? [...allowedThreads] : [];
  const pushThreadSql = threadFilter && threadIds.length > 0 && threadIds.length <= MAX_SQL_IN_PARAMS;
  const threadPlaceholders = pushThreadSql ? threadIds.map(() => '?').join(',') : '';

  // 默认跳过全表 COUNT(*) 以免 --limit-events 小样本在大表（如 2M+ 行）上触发全扫；仅在显式 exactCounts 时统计
  const totalRows = exactCounts
    ? Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c)
    : null;
  const matchingRows = exactCounts
    ? threadFilter
      ? pushThreadSql
        ? Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}" WHERE seq > ? AND thread_id IN (${threadPlaceholders})`).get(afterSeq, ...threadIds).c)
        : null
      : Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}" WHERE seq > ?`).get(afterSeq).c)
    : null;

  const whereSql = pushThreadSql
    ? `WHERE seq > ? AND thread_id IN (${threadPlaceholders})`
    : 'WHERE seq > ?';
  const stmt = db.prepare(`SELECT ${selectCols} FROM "${table}" ${whereSql} ORDER BY seq ASC LIMIT ?`);

  let lastSeq = afterSeq;
  let scannedRows = 0;
  let matchedSeen = 0;
  let skippedByThread = 0;
  let skippedByTime = 0;
  let exhausted = false;

  while (matchedSeen < limitEvents) {
    const take = pushThreadSql || !threadFilter
      ? Math.min(batchSize, limitEvents - matchedSeen)
      : batchSize;
    const params = pushThreadSql ? [lastSeq, ...threadIds, take] : [lastSeq, take];
    const rows = stmt.all(...params);
    if (!rows.length) {
      exhausted = true;
      break;
    }
    for (const r of rows) {
      lastSeq = Number(r.seq);
      scannedRows++;
      if (threadFilter && !pushThreadSql) {
        const tid = r.thread_id || null;
        if (!tid || !allowedThreads.has(tid)) {
          skippedByThread++;
          continue;
        }
      }
      matchedSeen++;
      const res = onRow(r);
      if (res === 'skipped_time') skippedByTime++;
      if (matchedSeen >= limitEvents) break;
    }
    if (rows.length < take) {
      exhausted = true;
      break;
    }
  }

  let hasMore = false;
  if (!exhausted) {
    const probeSql = pushThreadSql
      ? `SELECT 1 FROM "${table}" WHERE seq > ? AND thread_id IN (${threadPlaceholders}) LIMIT 1`
      : `SELECT 1 FROM "${table}" WHERE seq > ? LIMIT 1`;
    const probeParams = pushThreadSql ? [lastSeq, ...threadIds] : [lastSeq];
    hasMore = Boolean(db.prepare(probeSql).get(...probeParams));
  }

  return {
    totalRows,
    matchingRows,
    exactCounts: Boolean(exactCounts),
    scannedRows,
    matchedRows: matchedSeen,
    skippedByThread,
    skippedByTime,
    afterSeq,
    lastSeq,
    truncated: hasMore,
  };
}

/** 计算单源数据库隐私安全指纹（不含明文路径或用户名，用于 --resume-from 防跨源混用） */
export function computeSourceIdentity(dbName, filePath) {
  const canonical = canonicalizePath(filePath);
  let dev = '';
  let ino = '';
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (st.ino !== 0n) {
      dev = st.dev.toString();
      ino = st.ino.toString();
    }
  } catch {
    // 忽略 stat 失败，保留 canonical 哈希
  }
  return {
    db: dbName,
    identityHash: stableHash([dbName, canonical, dev, ino], 24),
  };
}

/** 计算与续扫兼容性相关的过滤条件签名（不包括 limitEvents / exactCounts） */
export function computeFilterSignature({ threadId = null, since = null, until = null, includeCodexLive = true }) {
  return stableHash([threadId || '', since || '', until || '', includeCodexLive ? '1' : '0'], 24);
}

/** 计算给定源配置与过滤条件下的续扫校验元数据（供 CLI --resume-from 前置强校验） */
export function inspectContinuationContext(options = {}) {
  const dataDir = options.dataDir;
  const candidates = [
    ['state.sqlite', options.stateDb || (dataDir ? path.join(dataDir, 'state.sqlite') : null)],
    ['cross-harness.sqlite', options.crossHarnessDb || (dataDir ? path.join(dataDir, 'cross-harness.sqlite') : null)],
    ['collaboration-artifacts.sqlite', options.artifactsDb || (dataDir ? path.join(dataDir, 'collaboration-artifacts.sqlite') : null)],
    ['command-receipts.sqlite', options.receiptsDb || (dataDir ? path.join(dataDir, 'command-receipts.sqlite') : null)],
    ['workflow-dag.sqlite', options.workflowDagDb || (dataDir ? path.join(dataDir, 'workflow-dag.sqlite') : null)],
  ];
  const sourceIdentities = [];
  for (const [dbName, filePath] of candidates) {
    if (filePath && fs.existsSync(filePath)) {
      sourceIdentities.push(computeSourceIdentity(dbName, filePath));
    }
  }
  sourceIdentities.sort((a, b) => a.db.localeCompare(b.db));
  return {
    sourceFingerprint: stableHash(sourceIdentities.map((x) => `${x.db}:${x.identityHash}`), 24),
    sourceIdentities,
    filterSignature: computeFilterSignature({
      threadId: options.threadId || null,
      since: options.since || null,
      until: options.until || null,
      includeCodexLive: options.includeCodexLive !== false,
    }),
  };
}

/**
 * 加载并归一化多源离线数据。
 */
export function loadAuditSources(options = {}) {
  const dataDir = options.dataDir;
  const statePath = options.stateDb || (dataDir ? path.join(dataDir, 'state.sqlite') : null);
  const crossPath = options.crossHarnessDb || (dataDir ? path.join(dataDir, 'cross-harness.sqlite') : null);
  const artifactsPath = options.artifactsDb || (dataDir ? path.join(dataDir, 'collaboration-artifacts.sqlite') : null);
  const receiptsPath = options.receiptsDb || (dataDir ? path.join(dataDir, 'command-receipts.sqlite') : null);
  const dagPath = options.workflowDagDb || (dataDir ? path.join(dataDir, 'workflow-dag.sqlite') : null);

  const sinceMs = options.since ? parseIsoMs(options.since) : null;
  const untilMs = options.until ? parseIsoMs(options.until) : null;
  const threadFilter = options.threadId || null;
  const limitEvents = Number.isFinite(options.limitEvents) && options.limitEvents > 0 ? options.limitEvents : 50000;
  const batchSize = Number.isFinite(options.batchSize) && options.batchSize > 0 ? options.batchSize : 2000;
  const afterSeq = Number.isFinite(options.afterSeq) && options.afterSeq > 0 ? options.afterSeq : 0;
  const eventsAfterSeq = Number.isFinite(options.eventsAfterSeq) && options.eventsAfterSeq > 0 ? options.eventsAfterSeq : 0;
  const codexLiveAfterSeq = Number.isFinite(options.codexLiveAfterSeq) && options.codexLiveAfterSeq > 0 ? options.codexLiveAfterSeq : 0;
  const includeCodexLive = options.includeCodexLive !== false;
  const exactCounts = options.exactCounts === true;

  const gaps = [];
  const sources = [];
  const skippedTables = new Set();
  const eventsByDedup = new Map();
  const linksByKey = new Map();
  const sessions = new Map();
  const tableScanMetrics = {};

  const stats = {
    rawRowsRead: 0,
    dedupedEvents: 0,
    duplicateEventsDropped: 0,
    hiddenReasoningRedacted: 0,
    untrustedBoundaryEvents: 0,
    missingTurnIdEvents: 0,
    missingTimestampKept: 0,
    bySource: {},
    byTrustBoundary: {},
    tableScanMetrics,
  };

  const context = {
    tasksById: new Map(),
    tasksByChildId: new Map(),
    roundsById: new Map(),
    roundsByTaskId: new Map(),
    directoryClaims: [],
    peerMessages: [],
    geminiPeerMessages: [],
    peerGrants: [],
    batches: [],
    batchMembers: [],
    handoffs: [],
    huddleGroups: [],
    huddleEvents: [],
    huddleApprovalRules: [],
    approvals: [],
    followups: [],
    gatewayGoals: [],
    autoContinue: [],
    retiredSubagents: new Set(),
    receipts: [],
    artifacts: [],
    workflowRuns: [],
    workflowIntents: [],
  };

  // 先在内存中收集父子/fork 关系边，用于 --thread 时先完成跨库（state + cross-harness）闭包，避免漏扫子会话
  const relationEdges = []; // { parent, child, relation, sourceRef }
  const taskParents = []; // { taskId, parentId, childId }

  function ensureSession(id) {
    if (!id) return null;
    let s = sessions.get(id);
    if (!s) {
      s = {
        id,
        title: '',
        projectPath: null,
        status: null,
        parentThreadId: null,
        forkedFromId: null,
        source: null,
        harness: null,
        model: null,
        role: null,
        createdAt: null,
        updatedAt: null,
        retired: false,
      };
      sessions.set(id, s);
    }
    return s;
  }

  function addLink(fromNode, toNode, relation, sourceRef) {
    if (!fromNode || !toNode || !relation) return;
    const linkKey = stableHash([fromNode, toNode, relation]);
    if (!linksByKey.has(linkKey)) {
      linksByKey.set(linkKey, { linkKey, fromNode, toNode, relation, sourceRef });
    }
  }

  function addEvent(ev) {
    stats.rawRowsRead++;
    const srcKey = `${ev.sourceDb}:${ev.sourceTable}`;
    stats.bySource[srcKey] = (stats.bySource[srcKey] || 0) + 1;
    const dedupKey = computeDedupKey(ev);
    const existing = eventsByDedup.get(dedupKey);
    if (existing) {
      stats.duplicateEventsDropped++;
      if (!existing.turnId && ev.turnId) existing.turnId = ev.turnId;
      if (!existing.parentSessionId && ev.parentSessionId) existing.parentSessionId = ev.parentSessionId;
      if (!existing.timestamp && ev.timestamp) existing.timestamp = ev.timestamp;
      if (!existing.requestId && ev.requestId) existing.requestId = ev.requestId;
      if (ev.replayed) existing.replayed = true;
      return existing;
    }
    if (ev.hiddenReasoningRedacted) stats.hiddenReasoningRedacted++;
    if (!ev.turnId && ['tool.started', 'tool.completed', 'tool.output', 'file.changed', 'user.message', 'approval.requested'].includes(ev.kind)) {
      stats.missingTurnIdEvents++;
    }
    stats.byTrustBoundary[ev.trustBoundary] = (stats.byTrustBoundary[ev.trustBoundary] || 0) + 1;
    if (ev.trustBoundary && ev.trustBoundary.startsWith('untrusted_')) {
      stats.untrustedBoundaryEvents++;
    }
    const normalized = { ...ev, dedupKey };
    eventsByDedup.set(dedupKey, normalized);
    return normalized;
  }

  // ---- 预扫 cross-harness.sqlite#tasks 的父子映射（供 --thread 闭包提前感知子代理） ----
  if (crossPath && fs.existsSync(crossPath)) {
    const preCross = openReadOnly(crossPath);
    try {
      const preTables = tableSet(preCross);
      if (preTables.has('tasks')) {
        for (const r of preCross.prepare('SELECT id, parentId, childId FROM tasks').iterate()) {
          taskParents.push({ taskId: r.id, parentId: r.parentId, childId: r.childId });
          if (r.childId && r.parentId) {
            relationEdges.push({ parent: r.parentId, child: r.childId, relation: 'parent_child', sourceRef: `cross-harness.sqlite#tasks:${r.id}` });
          }
        }
      }
    } finally {
      preCross.close();
    }
  }

  // ---- 1. state.sqlite ----
  const allowedThreads = new Set();
  const allowedTaskIds = new Set();
  const matchesThread = (tid) => !threadFilter || (tid && allowedThreads.has(tid));
  const matchesTask = (taskId) => !threadFilter || (taskId && allowedTaskIds.has(taskId));

  if (!statePath || !fs.existsSync(statePath)) {
    gaps.push({
      code: 'missing_state_db',
      severity: 'high',
      source: 'state.sqlite',
      detail: `未找到 state.sqlite: ${redactPath(statePath || '')}`,
    });
  } else {
    const db = openReadOnly(statePath);
    const tables = tableSet(db);
    sources.push({ db: 'state.sqlite', path: redactPath(statePath), tableCount: tables.size, mode: 'readOnly' });
    for (const t of tables) {
      if (FORBIDDEN_CREDENTIAL_TABLES.has(t.toLowerCase())) skippedTables.add(`state.sqlite:${t}`);
    }
    try {
      // 1.1 先 iterate 收集轻量级关系边，计算 --thread 完整传递闭包
      const pendingThreadMeta = new Map();
      const touchMeta = (id) => {
        if (!id) return null;
        let m = pendingThreadMeta.get(id);
        if (!m) {
          m = {};
          pendingThreadMeta.set(id, m);
        }
        return m;
      };

      if (tables.has('thread_subagents')) {
        for (const r of db.prepare('SELECT thread_id, payload FROM thread_subagents').iterate()) {
          const p = safeJsonParse(r.payload, {});
          if (p?.parentThreadId) {
            relationEdges.push({ parent: p.parentThreadId, child: r.thread_id, relation: 'parent_child', sourceRef: `state.sqlite#thread_subagents:${r.thread_id}` });
            const m = touchMeta(r.thread_id);
            m.parentThreadId = p.parentThreadId;
            if (p.harness) m.harness = p.harness;
            if (p.model) m.model = p.model;
            if (p.role) m.role = redactText(p.role, 80);
          }
        }
      }
      if (tables.has('side_chats')) {
        for (const r of db.prepare('SELECT child_id, parent_id FROM side_chats').iterate()) {
          relationEdges.push({ parent: r.parent_id, child: r.child_id, relation: 'side_chat', sourceRef: `state.sqlite#side_chats:${r.child_id}` });
          const m = touchMeta(r.child_id);
          m.parentThreadId = m.parentThreadId || r.parent_id;
        }
      }
      if (tables.has('archived_threads')) {
        for (const r of db.prepare('SELECT id, payload FROM archived_threads').iterate()) {
          const p = safeJsonParse(r.payload, {});
          if (p?.forkedFromId) {
            relationEdges.push({ parent: p.forkedFromId, child: r.id, relation: 'fork', sourceRef: `state.sqlite#archived_threads:${r.id}` });
            touchMeta(r.id).forkedFromId = p.forkedFromId;
          }
          if (p?.subagent?.parentThreadId) {
            relationEdges.push({ parent: p.subagent.parentThreadId, child: r.id, relation: 'parent_child', sourceRef: `state.sqlite#archived_threads:${r.id}` });
            const m = touchMeta(r.id);
            m.parentThreadId = m.parentThreadId || p.subagent.parentThreadId;
          }
        }
      }
      if (tables.has('agent_sessions')) {
        for (const r of db.prepare('SELECT id, payload FROM agent_sessions').iterate()) {
          const p = safeJsonParse(r.payload, {});
          if (!p) continue;
          const m = touchMeta(r.id);
          if (p.actualModel || p.model) m.model = m.model || String(p.actualModel || p.model);
          if (p.harness) m.harness = m.harness || String(p.harness);
          if (p.forkedFromId || p.forkedFrom) {
            const parent = String(p.forkedFromId || p.forkedFrom);
            m.forkedFromId = m.forkedFromId || parent;
            relationEdges.push({ parent, child: r.id, relation: 'fork', sourceRef: `state.sqlite#agent_sessions:${r.id}` });
          }
          if (p.parentThreadId) {
            m.parentThreadId = m.parentThreadId || String(p.parentThreadId);
            relationEdges.push({ parent: String(p.parentThreadId), child: r.id, relation: 'parent_child', sourceRef: `state.sqlite#agent_sessions:${r.id}` });
          }
        }
      }

      if (threadFilter) {
        allowedThreads.add(threadFilter);
        let changed = true;
        while (changed) {
          changed = false;
          for (const e of relationEdges) {
            if (allowedThreads.has(e.parent) && !allowedThreads.has(e.child)) {
              allowedThreads.add(e.child);
              changed = true;
            }
          }
        }
        for (const tp of taskParents) {
          if (allowedThreads.has(tp.parentId) || (tp.childId && allowedThreads.has(tp.childId))) {
            allowedTaskIds.add(tp.taskId);
          }
        }
      }

      // 将范围内关系边与会话元信息落入 sessions / links
      for (const e of relationEdges) {
        if (!threadFilter || (allowedThreads.has(e.parent) && allowedThreads.has(e.child))) {
          addLink(`thread:${e.parent}`, `thread:${e.child}`, e.relation, e.sourceRef);
        }
      }
      for (const [tid, m] of pendingThreadMeta.entries()) {
        if (threadFilter && !allowedThreads.has(tid)) continue;
        const s = ensureSession(tid);
        Object.assign(s, Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)));
      }

      if (tables.has('threads')) {
        for (const r of db.prepare('SELECT id, project_path, title, status, created_at, updated_at FROM threads').iterate()) {
          if (threadFilter && !allowedThreads.has(r.id)) continue;
          const s = ensureSession(r.id);
          s.projectPath = r.project_path ? redactPath(r.project_path) : null;
          s.title = redactText(r.title || '', 120);
          s.status = r.status;
          s.createdAt = r.created_at;
          s.updatedAt = r.updated_at;
        }
      } else {
        gaps.push({ code: 'missing_table', severity: 'medium', source: 'state.sqlite#threads', detail: '缺少 threads 表' });
      }

      if (tables.has('thread_sources')) {
        for (const r of db.prepare('SELECT thread_id, source FROM thread_sources').iterate()) {
          if (threadFilter && !allowedThreads.has(r.thread_id)) continue;
          const s = ensureSession(r.thread_id);
          if (s) s.source = r.source;
        }
      }

      if (tables.has('retired_subagents')) {
        let prunedCount = 0;
        for (const r of db.prepare('SELECT thread_id, retired_at, pruned FROM retired_subagents').iterate()) {
          if (threadFilter && !allowedThreads.has(r.thread_id)) continue;
          context.retiredSubagents.add(r.thread_id);
          const s = sessions.get(r.thread_id);
          if (s) s.retired = true;
          if (r.pruned) prunedCount++;
        }
        if (prunedCount > 0) {
          gaps.push({
            code: 'retired_subagents_pruned',
            severity: 'low',
            source: 'state.sqlite#retired_subagents',
            detail: `存在 ${prunedCount} 个已清理(pruned)的历史子代理，相关明细可能缺失。`,
          });
        }
      }

      // 1.2 approvals（逐行 iterate，单趟顺便计数，不额外跑 SELECT COUNT(*)）
      if (tables.has('approvals')) {
        let total = 0;
        let scanned = 0;
        let skippedByThread = 0;
        let skippedByTime = 0;
        let unresolvedCount = 0;
        for (const r of db.prepare('SELECT id, rpc_id, method, thread_id, turn_id, item_id, approval_id, approval_type, title, detail, status, created_at, resolved_at FROM approvals ORDER BY created_at ASC').iterate()) {
          total++;
          if (!matchesThread(r.thread_id)) {
            skippedByThread++;
            continue;
          }
          const tCheck = checkTimeRange(r.created_at, sinceMs, untilMs);
          if (!tCheck.keep) {
            skippedByTime++;
            continue;
          }
          if (tCheck.missingTs) stats.missingTimestampKept++;
          scanned++;
          const item = {
            id: r.id,
            rpcId: r.rpc_id,
            method: r.method,
            threadId: r.thread_id,
            turnId: r.turn_id || null,
            itemId: r.item_id || null,
            approvalId: r.approval_id || r.id,
            approvalType: r.approval_type,
            title: redactText(r.title || '', 160),
            detail: redactText(r.detail || '', 300),
            status: r.status,
            createdAt: r.created_at,
            resolvedAt: r.resolved_at || null,
            sourceRef: `state.sqlite#approvals:${r.id}`,
          };
          context.approvals.push(item);
          if (r.status === 'pending' || (!r.resolved_at && r.status !== 'accepted' && r.status !== 'declined')) {
            unresolvedCount++;
          }
          const sess = sessions.get(r.thread_id);
          addEvent({
            sourceDb: 'state.sqlite',
            sourceTable: 'approvals',
            sourceRef: item.sourceRef,
            eventId: `approval:${r.id}`,
            requestId: r.rpc_id,
            sessionId: r.thread_id,
            parentSessionId: sess?.parentThreadId || null,
            forkedFromId: sess?.forkedFromId || null,
            turnId: r.turn_id || null,
            stepId: r.item_id || r.approval_id || r.id,
            kind: 'approval.record',
            trustBoundary: 'trusted_system',
            timestamp: r.created_at,
            toolName: null,
            hiddenReasoningRedacted: false,
            summaryRedacted: redactText(`approval(${r.approval_type}) status=${r.status} title=${r.title} ${r.detail || ''}`, 360),
            metadata: { approvalId: item.approvalId, approvalType: r.approval_type, status: r.status, method: r.method, resolvedAt: r.resolved_at },
          });
          if (r.item_id) {
            addLink(`approval:${item.approvalId}`, `item:${r.thread_id}:${r.item_id}`, 'approval_pair', item.sourceRef);
          }
        }
        tableScanMetrics['state.sqlite:approvals'] = {
          totalRows: total,
          matchingRows: total - skippedByThread,
          scannedRows: scanned,
          skippedByThread,
          skippedByTime,
          lastSeq: null,
          truncated: false,
        };
        if (unresolvedCount > 0) {
          gaps.push({
            code: 'unresolved_approvals',
            severity: 'low',
            source: 'state.sqlite#approvals',
            detail: `存在 ${unresolvedCount} 条未决/缺失 resolved_at 的审批记录。`,
          });
        }
      } else {
        gaps.push({ code: 'missing_table', severity: 'medium', source: 'state.sqlite#approvals', detail: '缺少 approvals 表' });
      }

      // 1.3 gateway_goals & thread_auto_continue & followups（全部 iterate）
      if (tables.has('gateway_goals')) {
        for (const r of db.prepare('SELECT * FROM gateway_goals').iterate()) {
          if (!matchesThread(r.thread_id)) continue;
          context.gatewayGoals.push({
            threadId: r.thread_id,
            goalId: r.goal_id,
            objective: redactText(r.objective || '', 200),
            status: r.status,
            maxRounds: r.max_rounds,
            roundsUsed: r.rounds_used,
            lastRequestId: r.last_request_id || null,
            createdAtMs: r.created_at_ms,
            updatedAtMs: r.updated_at_ms,
            expiresAtMs: r.expires_at_ms,
            sourceRef: `state.sqlite#gateway_goals:${r.thread_id}`,
          });
        }
      }
      if (tables.has('thread_auto_continue')) {
        for (const r of db.prepare('SELECT thread_id, until_ms FROM thread_auto_continue').iterate()) {
          if (!matchesThread(r.thread_id)) continue;
          context.autoContinue.push({ threadId: r.thread_id, untilMs: r.until_ms, sourceRef: `state.sqlite#thread_auto_continue:${r.thread_id}` });
        }
      }
      if (tables.has('followups')) {
        for (const r of db.prepare('SELECT id, payload FROM followups').iterate()) {
          const p = safeJsonParse(r.payload, {});
          if (!p || !matchesThread(p.threadId)) continue;
          const ts = p.createdAt || p.updatedAt || null;
          const tCheck = checkTimeRange(ts, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          context.followups.push({
            id: r.id,
            threadId: p.threadId || null,
            status: p.status || null,
            requestId: p.requestId || null,
            attempts: p.attempts ?? null,
            createdAt: ts,
            textRedacted: redactText(p.text || '', 200),
            sourceRef: `state.sqlite#followups:${r.id}`,
          });
        }
      }

      // 1.4 通用 GatewayEvent 投影函数
      function ingestGatewayEventRow(table, row, eventKey = null) {
        const payload = safeJsonParse(row.payload, null);
        if (!payload || typeof payload !== 'object') {
          gaps.push({
            code: 'malformed_event_payload',
            severity: 'low',
            source: `state.sqlite#${table}:seq=${row.seq}`,
            detail: '事件 JSON 无法解析',
          });
          return 'malformed';
        }
        const tid = row.thread_id || payload.threadId || null;
        if (threadFilter && !matchesThread(tid)) return 'skipped_thread';
        const ts = payload.createdAt || payload.updatedAt || null;
        const tCheck = checkTimeRange(ts, sinceMs, untilMs);
        if (!tCheck.keep) return 'skipped_time';
        if (tCheck.missingTs) stats.missingTimestampKept++;

        const evType = payload.type || row.type || 'unknown';
        const hidden = stripHiddenReasoning(payload);
        const sess = tid ? sessions.get(tid) : null;
        if (payload.subagentReceipt?.childId && tid && (!threadFilter || allowedThreads.has(payload.subagentReceipt.childId))) {
          addLink(`thread:${tid}`, `child:${payload.subagentReceipt.childId}`, 'receipt_link', `state.sqlite#${table}:seq=${row.seq}`);
        }
        if (payload.messageSource?.kind === 'thread' && payload.messageSource.threadId && tid) {
          addLink(`thread:${payload.messageSource.threadId}`, `thread:${tid}`, 'message_source', `state.sqlite#${table}:seq=${row.seq}`);
        }

        const safeMeta = redactValue({
          toolName: payload.toolName || null,
          toolKind: payload.toolKind || null,
          status: payload.status || null,
          exitCode: payload.exitCode ?? null,
          durationMs: payload.durationMs ?? null,
          approvalId: payload.approvalId || null,
          approvalType: payload.approvalType || null,
          decision: payload.decision || null,
          files: Array.isArray(payload.files) ? payload.files : undefined,
          editPaths: Array.isArray(payload.editPaths) ? payload.editPaths : undefined,
          command: payload.command || undefined,
          cwd: payload.cwd || undefined,
          messageSource: payload.messageSource || undefined,
          subagentReceipt: payload.subagentReceipt || undefined,
          phase: payload.phase || undefined,
          replayed: payload.replayed === true ? true : undefined,
          rawTitle: payload.title || undefined,
          detailPreview: hidden.redacted ? undefined : payload.detail,
          outputPreview: hidden.redacted ? undefined : (evType === 'tool.output' || evType === 'terminal.output' || evType === 'user.message' ? payload.text : undefined),
        });

        addEvent({
          sourceDb: 'state.sqlite',
          sourceTable: table,
          sourceRef: eventKey
            ? `state.sqlite#${table}:seq=${row.seq}:key=${eventKey}`
            : `state.sqlite#${table}:seq=${row.seq}`,
          eventKey,
          eventId: payload.eventId || null,
          requestId: payload.requestId || null,
          sessionId: tid,
          parentSessionId: sess?.parentThreadId || null,
          forkedFromId: sess?.forkedFromId || null,
          turnId: payload.turnId || null,
          stepId: payload.itemId || payload.commandId || payload.approvalId || null,
          kind: evType,
          trustBoundary: classifyTrustBoundary(evType, payload.toolName, payload),
          timestamp: ts,
          toolName: payload.toolName || null,
          replayed: payload.replayed === true,
          hiddenReasoningRedacted: hidden.redacted,
          summaryRedacted: summarizeGatewayPayload(evType, payload, hidden),
          metadata: safeMeta,
        });
        return 'ok';
      }

      // 1.5 events（游标分批 + 先筛选再 LIMIT，默认免全表 COUNT）
      if (tables.has('events')) {
        const m = scanSeqEventTable({
          db,
          table: 'events',
          selectCols: 'seq, type, thread_id, payload',
          afterSeq: eventsAfterSeq,
          threadFilter,
          allowedThreads,
          limitEvents,
          batchSize,
          exactCounts,
          onRow: (r) => ingestGatewayEventRow('events', r, null),
        });
        tableScanMetrics['state.sqlite:events'] = m;
        if (m.truncated) {
          gaps.push({
            code: 'events_truncated',
            severity: 'medium',
            source: 'state.sqlite#events',
            detail: `events 本次游标实扫 ${m.scannedRows} 行（total=${m.totalRows ?? '未全表计数'}, afterSeq=${m.afterSeq}, lastSeq=${m.lastSeq}），仍有后续行，可通过 --events-after-seq ${m.lastSeq} 续扫。`,
          });
        }
        if ((m.totalRows !== null && m.totalRows >= 950) || (!exactCounts && m.scannedRows >= 950)) {
          gaps.push({
            code: 'rolling_events_window',
            severity: 'low',
            source: 'state.sqlite#events',
            detail: `events 表属于滚动窗口（默认上限约 1000 行），更早全局事件需依赖 agent_history。`,
          });
        }
      } else {
        gaps.push({ code: 'missing_table', severity: 'low', source: 'state.sqlite#events', detail: '缺少 events 表' });
      }

      // 1.6 agent_history（游标分批 + 先筛选再 LIMIT，默认免全表 COUNT）
      if (tables.has('agent_history')) {
        const m = scanSeqEventTable({
          db,
          table: 'agent_history',
          selectCols: 'seq, event_key, thread_id, payload',
          afterSeq,
          threadFilter,
          allowedThreads,
          limitEvents,
          batchSize,
          exactCounts,
          onRow: (r) => ingestGatewayEventRow('agent_history', r, r.event_key),
        });
        tableScanMetrics['state.sqlite:agent_history'] = m;
        if (m.truncated) {
          gaps.push({
            code: 'agent_history_truncated',
            severity: 'medium',
            source: 'state.sqlite#agent_history',
            detail: `agent_history 本次游标实扫 ${m.scannedRows} 行（total=${m.totalRows ?? '未全表计数'}, afterSeq=${m.afterSeq}, lastSeq=${m.lastSeq}），仍有后续匹配行，可通过 --after-seq ${m.lastSeq} 或 --thread / --limit-events 继续分段审计。`,
          });
        }
      } else {
        gaps.push({ code: 'missing_table', severity: 'medium', source: 'state.sqlite#agent_history', detail: '缺少 agent_history 表' });
      }

      // 1.7 codex_live_events（游标分批 + 先筛选再 LIMIT，默认免全表 COUNT）
      if (includeCodexLive && tables.has('codex_live_events')) {
        const m = scanSeqEventTable({
          db,
          table: 'codex_live_events',
          selectCols: 'seq, event_key, thread_id, type, payload',
          afterSeq: codexLiveAfterSeq,
          threadFilter,
          allowedThreads,
          limitEvents,
          batchSize,
          exactCounts,
          onRow: (r) => ingestGatewayEventRow('codex_live_events', r, r.event_key),
        });
        tableScanMetrics['state.sqlite:codex_live_events'] = m;
        if (m.truncated) {
          gaps.push({
            code: 'codex_live_events_truncated',
            severity: 'medium',
            source: 'state.sqlite#codex_live_events',
            detail: `codex_live_events 本次游标实扫 ${m.scannedRows} 行（total=${m.totalRows ?? '未全表计数'}, codexLiveAfterSeq=${m.afterSeq}, lastSeq=${m.lastSeq}），可通过 --codex-live-after-seq ${m.lastSeq} 续扫。`,
          });
        }
      }
    } finally {
      db.close();
    }
  }

  // ---- 2. cross-harness.sqlite（可选，全部 iterate + 严格按 --thread / 时间隔离） ----
  if (!crossPath || !fs.existsSync(crossPath)) {
    gaps.push({
      code: 'missing_cross_harness_db',
      severity: 'medium',
      source: 'cross-harness.sqlite',
      detail: `未找到 cross-harness.sqlite（子代理、Peer、Huddle、交接审计将不可用）: ${redactPath(crossPath || '')}`,
    });
  } else {
    const db = openReadOnly(crossPath);
    const tables = tableSet(db);
    sources.push({ db: 'cross-harness.sqlite', path: redactPath(crossPath), tableCount: tables.size, mode: 'readOnly' });
    for (const t of tables) {
      if (FORBIDDEN_CREDENTIAL_TABLES.has(t.toLowerCase())) skippedTables.add(`cross-harness.sqlite:${t}`);
    }
    try {
      if (tables.has('tasks')) {
        const cols = columnSet(db, 'tasks');
        const selectCols = ['id', 'parentId', 'projectPath', 'model', 'effort', 'childId', 'createdAt', 'accessMode', 'writablePaths']
          .concat(['taskPolicy', 'roleContext', 'name', 'workflowRunId', 'workflowNodeId'].filter((c) => cols.has(c)));
        for (const r of db.prepare(`SELECT ${selectCols.join(', ')} FROM tasks`).iterate()) {
          if (threadFilter && !matchesThread(r.parentId) && !matchesThread(r.childId) && !matchesTask(r.id)) continue;
          allowedTaskIds.add(r.id);
          const item = {
            ...r,
            projectPath: redactPath(r.projectPath || ''),
            writablePaths: safeJsonParse(r.writablePaths, null),
            roleContext: r.roleContext ? redactText(r.roleContext, 200) : null,
            sourceRef: `cross-harness.sqlite#tasks:${r.id}`,
          };
          context.tasksById.set(r.id, item);
          if (r.childId) {
            context.tasksByChildId.set(r.childId, item);
            const s = ensureSession(r.childId);
            if (s) {
              s.parentThreadId = s.parentThreadId || r.parentId;
              s.model = s.model || r.model;
            }
            addLink(`thread:${r.parentId}`, `thread:${r.childId}`, 'parent_child', item.sourceRef);
          }
          addLink(`thread:${r.parentId}`, `task:${r.id}`, 'task_spawn', item.sourceRef);
        }
      }

      if (tables.has('rounds')) {
        const cols = columnSet(db, 'rounds');
        const want = [
          'id', 'taskId', 'requestId', 'fingerprint', 'createdAt', 'localError', 'localState',
          'accessMode', 'notifyParent', 'parentNotifiedAt', 'notificationError', 'completion',
          'resultVersion', 'notificationId', 'parentNotifiedVersion', 'parentConsumedAt',
          'deliveredAt', 'deliveredVersion', 'deliveryUncertainAt', 'wakePendingAt', 'batchId',
          'queueState', 'queueReason', 'completionState',
        ].filter((c) => cols.has(c));
        for (const r of db.prepare(`SELECT ${want.join(', ')} FROM rounds`).iterate()) {
          if (threadFilter && !matchesTask(r.taskId)) continue;
          const tCheck = checkTimeRange(r.createdAt, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          const item = { ...r, localError: r.localError ? redactText(r.localError, 200) : null, sourceRef: `cross-harness.sqlite#rounds:${r.id}` };
          context.roundsById.set(r.id, item);
          const list = context.roundsByTaskId.get(r.taskId) || [];
          list.push(item);
          context.roundsByTaskId.set(r.taskId, list);
          addLink(`task:${r.taskId}`, `round:${r.id}`, 'task_round', item.sourceRef);
        }
      }

      if (tables.has('directory_claims')) {
        for (const r of db.prepare('SELECT directory, taskId, mode FROM directory_claims').iterate()) {
          if (threadFilter && !matchesTask(r.taskId)) continue;
          context.directoryClaims.push({
            directory: r.directory,
            taskId: r.taskId,
            mode: r.mode,
            sourceRef: `cross-harness.sqlite#directory_claims:${r.taskId}`,
          });
        }
      }

      if (tables.has('peer_grants')) {
        for (const r of db.prepare('SELECT id, leftId, leftChild, leftProject, rightId, rightChild, rightProject, maxMessages, createdAt, revokedAt FROM peer_grants').iterate()) {
          if (threadFilter && !matchesThread(r.leftChild) && !matchesThread(r.rightChild) && !matchesTask(r.leftId) && !matchesTask(r.rightId)) continue;
          context.peerGrants.push({
            ...r,
            leftProject: redactPath(r.leftProject || ''),
            rightProject: redactPath(r.rightProject || ''),
            sourceRef: `cross-harness.sqlite#peer_grants:${r.id}`,
          });
        }
      }

      if (tables.has('peer_messages')) {
        const cols = columnSet(db, 'peer_messages');
        const want = [
          'id', 'roundId', 'senderTaskId', 'senderChildId', 'targetTaskId', 'targetChildId',
          'replyTo', 'parentId', 'projectPath', 'text', 'fingerprint', 'depth', 'state',
          'requestId', 'error', 'attempts', 'createdAt', 'deliveredAt', 'failedAt',
          'completedAt', 'resultState', 'grantId', 'kind', 'repliedBy', 'replacedBy', 'rootAskId',
        ].filter((c) => cols.has(c));
        let total = 0;
        let scanned = 0;
        let skippedByThread = 0;
        let skippedByTime = 0;
        for (const r of db.prepare(`SELECT ${want.join(', ')} FROM peer_messages ORDER BY createdAt ASC`).iterate()) {
          total++;
          if (threadFilter && !matchesThread(r.parentId) && !matchesThread(r.senderChildId) && !matchesThread(r.targetChildId)) {
            skippedByThread++;
            continue;
          }
          const tCheck = checkTimeRange(r.createdAt, sinceMs, untilMs);
          if (!tCheck.keep) {
            skippedByTime++;
            continue;
          }
          if (tCheck.missingTs) stats.missingTimestampKept++;
          scanned++;
          const item = {
            ...r,
            projectPath: redactPath(r.projectPath || ''),
            textRedacted: redactText(r.text || '', 260),
            error: r.error ? redactText(r.error, 200) : null,
            sourceRef: `cross-harness.sqlite#peer_messages:${r.id}`,
          };
          delete item.text;
          context.peerMessages.push(item);
          if (r.replyTo) addLink(`peer:${r.replyTo}`, `peer:${r.id}`, 'peer_reply', item.sourceRef);
          addLink(`thread:${r.senderChildId}`, `thread:${r.targetChildId || r.targetTaskId}`, 'peer_message', item.sourceRef);
          addEvent({
            sourceDb: 'cross-harness.sqlite',
            sourceTable: 'peer_messages',
            sourceRef: item.sourceRef,
            eventId: `peer:${r.id}`,
            requestId: r.requestId || null,
            sessionId: r.targetChildId || r.parentId,
            parentSessionId: r.parentId,
            turnId: r.roundId || null,
            stepId: r.id,
            replyTo: r.replyTo || null,
            kind: 'peer.message',
            trustBoundary: 'untrusted_peer_text',
            timestamp: r.createdAt,
            toolName: 'peer_message',
            hiddenReasoningRedacted: false,
            summaryRedacted: redactText(`peer(${r.kind || 'tell'}) state=${r.state} from=${r.senderTaskId} to=${r.targetTaskId} ${item.textRedacted}`, 360),
            metadata: { peerId: r.id, senderTaskId: r.senderTaskId, targetTaskId: r.targetTaskId, state: r.state, grantId: r.grantId || null, attempts: r.attempts ?? 0, fingerprint: r.fingerprint },
          });
        }
        tableScanMetrics['cross-harness.sqlite:peer_messages'] = {
          totalRows: total,
          matchingRows: total - skippedByThread,
          scannedRows: scanned,
          skippedByThread,
          skippedByTime,
          lastSeq: null,
          truncated: false,
        };
      }

      if (tables.has('gemini_peer_messages')) {
        for (const r of db.prepare('SELECT id, parentId, direction, taskId, senderTaskId, senderChildId, senderLabel, replyTo, text, fingerprint, state, error, roundId, requestId, createdAt, deliveredAt, completedAt, resultState, kind FROM gemini_peer_messages ORDER BY createdAt ASC').iterate()) {
          if (threadFilter && !matchesThread(r.parentId) && !matchesThread(r.senderChildId) && !matchesTask(r.taskId)) continue;
          const tCheck = checkTimeRange(r.createdAt, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          const item = {
            ...r,
            textRedacted: redactText(r.text || '', 260),
            error: r.error ? redactText(r.error, 200) : null,
            sourceRef: `cross-harness.sqlite#gemini_peer_messages:${r.id}`,
          };
          delete item.text;
          context.geminiPeerMessages.push(item);
          if (r.replyTo) addLink(`gpeer:${r.replyTo}`, `gpeer:${r.id}`, 'peer_reply', item.sourceRef);
        }
      }

      if (tables.has('batches')) {
        for (const r of db.prepare('SELECT id, parentId, clientRequestId, fingerprint, wakeOn, delivery, createdAt, receiptId, receiptVersion, receiptNotifiedAt, receiptAckedAt, receiptWakePendingAt, receiptOutcome FROM batches').iterate()) {
          if (threadFilter && !matchesThread(r.parentId)) continue;
          const tCheck = checkTimeRange(r.createdAt, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          context.batches.push({ ...r, sourceRef: `cross-harness.sqlite#batches:${r.id}` });
        }
      }

      if (tables.has('batch_members')) {
        for (const r of db.prepare('SELECT batchId, ordinal, taskId, roundId, parentId, label, createdAt, noticeAt, noticeState FROM batch_members').iterate()) {
          if (threadFilter && !matchesThread(r.parentId) && !matchesTask(r.taskId)) continue;
          context.batchMembers.push({ ...r, sourceRef: `cross-harness.sqlite#batch_members:${r.batchId}:${r.ordinal}` });
          addLink(`batch:${r.batchId}`, `task:${r.taskId}`, 'batch_member', `cross-harness.sqlite#batch_members:${r.batchId}:${r.ordinal}`);
        }
      }

      if (tables.has('handoff_continuations')) {
        for (const r of db.prepare('SELECT requestId, roundId, sourceThreadId, sourceHarness, targetModel, taskId, state, childId, omittedCount, budgetBytes, error, createdAt, updatedAt FROM handoff_continuations').iterate()) {
          if (threadFilter && !matchesThread(r.sourceThreadId) && !matchesThread(r.childId)) continue;
          const tCheck = checkTimeRange(r.createdAt, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          const ref = `cross-harness.sqlite#handoff_continuations:${r.requestId}`;
          context.handoffs.push({ ...r, error: r.error ? redactText(r.error, 200) : null, sourceRef: ref });
          if (r.childId) addLink(`thread:${r.sourceThreadId}`, `thread:${r.childId}`, 'handoff', ref);
        }
      }

      if (tables.has('huddle_groups')) {
        for (const r of db.prepare('SELECT groupId, title, status, memberAgentIds, grantLinks, requestId, createdAt, updatedAt FROM huddle_groups').iterate()) {
          const members = safeJsonParse(r.memberAgentIds, []) || [];
          if (threadFilter && !members.some((m) => matchesThread(m))) continue;
          context.huddleGroups.push({
            ...r,
            title: redactText(r.title || '', 120),
            memberAgentIds: members,
            sourceRef: `cross-harness.sqlite#huddle_groups:${r.groupId}`,
          });
        }
      }

      if (tables.has('huddle_events')) {
        let total = 0;
        let scanned = 0;
        let skippedByThread = 0;
        let skippedByTime = 0;
        for (const r of db.prepare('SELECT seq, id, groupId, kind, fromAgentId, toAgentId, text, generation, clientRequestId, peerMessageId, createdAt FROM huddle_events ORDER BY seq ASC').iterate()) {
          total++;
          if (threadFilter && !matchesThread(r.fromAgentId) && !matchesThread(r.toAgentId)) {
            skippedByThread++;
            continue;
          }
          const tCheck = checkTimeRange(r.createdAt, sinceMs, untilMs);
          if (!tCheck.keep) {
            skippedByTime++;
            continue;
          }
          if (tCheck.missingTs) stats.missingTimestampKept++;
          scanned++;
          const ref = `cross-harness.sqlite#huddle_events:${r.id}`;
          const item = {
            ...r,
            textRedacted: redactText(r.text || '', 240),
            sourceRef: ref,
          };
          delete item.text;
          context.huddleEvents.push(item);
          if (r.peerMessageId) addLink(`huddle:${r.id}`, `peer:${r.peerMessageId}`, 'huddle_peer', ref);
          addEvent({
            sourceDb: 'cross-harness.sqlite',
            sourceTable: 'huddle_events',
            sourceRef: ref,
            eventId: `huddle:${r.id}`,
            requestId: r.clientRequestId || null,
            sessionId: r.fromAgentId || r.groupId,
            turnId: null,
            stepId: r.id,
            kind: `huddle.${r.kind}`,
            trustBoundary: 'untrusted_peer_text',
            timestamp: r.createdAt,
            toolName: 'huddle_event',
            hiddenReasoningRedacted: false,
            summaryRedacted: redactText(`huddle(${r.kind}) group=${r.groupId} from=${r.fromAgentId || ''} to=${r.toAgentId || ''} ${item.textRedacted}`, 360),
            metadata: { groupId: r.groupId, peerMessageId: r.peerMessageId || null },
          });
        }
        tableScanMetrics['cross-harness.sqlite:huddle_events'] = {
          totalRows: total,
          matchingRows: total - skippedByThread,
          scannedRows: scanned,
          skippedByThread,
          skippedByTime,
          lastSeq: null,
          truncated: false,
        };
      }

      if (tables.has('huddle_approval_rules')) {
        const matchedGroupIds = new Set(context.huddleGroups.map((g) => g.groupId));
        for (const r of db.prepare('SELECT id, scope, groupId, turnId, agentId, approvalType, pattern, decision, createdAt, expiresAt FROM huddle_approval_rules').iterate()) {
          if (threadFilter) {
            const matchAgent = r.agentId && matchesThread(r.agentId);
            const matchGroup = r.groupId && matchedGroupIds.has(r.groupId);
            if (!matchAgent && !matchGroup) continue;
          }
          context.huddleApprovalRules.push({
            ...r,
            sourceRef: `cross-harness.sqlite#huddle_approval_rules:${r.id}`,
          });
        }
      }

      if (tables.has('workflow_runs')) {
        for (const r of db.prepare('SELECT runId, createdAt, closedAt FROM workflow_runs').iterate()) {
          if (threadFilter) continue;
          context.workflowRuns.push({ ...r, sourceRef: `cross-harness.sqlite#workflow_runs:${r.runId}` });
        }
      }
      if (tables.has('workflow_intents')) {
        for (const r of db.prepare('SELECT requestId, runId, nodeId, taskId, model, permission, title, createdAt FROM workflow_intents').iterate()) {
          if (threadFilter && !matchesTask(r.taskId)) continue;
          context.workflowIntents.push({ ...r, title: redactText(r.title || '', 120), sourceRef: `cross-harness.sqlite#workflow_intents:${r.requestId}` });
        }
      }
    } finally {
      db.close();
    }
  }

  // ---- 3. collaboration-artifacts.sqlite（可选，iterate） ----
  if (artifactsPath && fs.existsSync(artifactsPath)) {
    const db = openReadOnly(artifactsPath);
    const tables = tableSet(db);
    sources.push({ db: 'collaboration-artifacts.sqlite', path: redactPath(artifactsPath), tableCount: tables.size, mode: 'readOnly' });
    try {
      if (tables.has('collaboration_artifacts')) {
        for (const r of db.prepare('SELECT scope_key, artifact_id, revision, producer_task_id, summary, files_json, breaking, created_at, updated_at FROM collaboration_artifacts').iterate()) {
          if (threadFilter && !matchesTask(r.producer_task_id)) continue;
          const tCheck = checkTimeRange(r.created_at, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          const ref = `collaboration-artifacts.sqlite#collaboration_artifacts:${r.scope_key}:${r.artifact_id}:r${r.revision}`;
          context.artifacts.push({
            scopeKey: r.scope_key,
            artifactId: r.artifact_id,
            revision: r.revision,
            producerTaskId: r.producer_task_id,
            summary: redactText(r.summary || '', 200),
            files: (safeJsonParse(r.files_json, []) || []).map(redactPath),
            breaking: Boolean(r.breaking),
            createdAt: r.created_at,
            sourceRef: ref,
          });
          addLink(`task:${r.producer_task_id}`, `artifact:${r.scope_key}:${r.artifact_id}`, 'produces_artifact', ref);
        }
      }
    } finally {
      db.close();
    }
  } else {
    gaps.push({ code: 'missing_optional_db', severity: 'low', source: 'collaboration-artifacts.sqlite', detail: '未找到 collaboration-artifacts.sqlite（可选）' });
  }

  // ---- 4. command-receipts.sqlite（可选，iterate + 先筛选无早截断漏扫） ----
  if (receiptsPath && fs.existsSync(receiptsPath)) {
    const db = openReadOnly(receiptsPath);
    const tables = tableSet(db);
    sources.push({ db: 'command-receipts.sqlite', path: redactPath(receiptsPath), tableCount: tables.size, mode: 'readOnly' });
    try {
      if (tables.has('receipts')) {
        let total = exactCounts ? Number(db.prepare('SELECT COUNT(*) AS c FROM receipts').get().c) : null;
        let scanned = 0;
        let truncated = false;
        const maxReceipts = Math.min(limitEvents, 10000);
        for (const r of db.prepare('SELECT request_id, updated_at, state, payload FROM receipts ORDER BY updated_at ASC').iterate()) {
          const tCheck = checkTimeRange(r.updated_at, sinceMs, untilMs);
          if (!tCheck.keep) continue;
          const p = safeJsonParse(r.payload, {}) || {};
          if (threadFilter && !matchesThread(p.threadId)) continue;
          if (scanned >= maxReceipts) {
            truncated = true;
            break;
          }
          scanned++;
          const ref = `command-receipts.sqlite#receipts:${r.request_id}`;
          context.receipts.push({
            requestId: r.request_id,
            threadId: p.threadId || null,
            type: p.type || null,
            state: r.state,
            updatedAt: r.updated_at,
            error: p.error ? redactText(p.error, 160) : null,
            sourceRef: ref,
          });
          if (p.threadId) addLink(`receipt:${r.request_id}`, `thread:${p.threadId}`, 'receipt_link', ref);
        }
        tableScanMetrics['command-receipts.sqlite:receipts'] = {
          totalRows: total,
          matchingRows: null,
          scannedRows: scanned,
          lastSeq: null,
          truncated,
        };
        if (truncated) {
          gaps.push({
            code: 'receipts_truncated',
            severity: 'low',
            source: 'command-receipts.sqlite#receipts',
            detail: `receipts 本次保留前 ${scanned} 条匹配记录（total=${total ?? '未全表计数'}）。`,
          });
        }
      }
    } finally {
      db.close();
    }
  } else {
    gaps.push({ code: 'missing_optional_db', severity: 'low', source: 'command-receipts.sqlite', detail: '未找到 command-receipts.sqlite（可选）' });
  }

  // ---- 5. workflow-dag.sqlite（可选） ----
  if (dagPath && fs.existsSync(dagPath)) {
    const db = openReadOnly(dagPath);
    const tables = tableSet(db);
    sources.push({ db: 'workflow-dag.sqlite', path: redactPath(dagPath), tableCount: tables.size, mode: 'readOnly' });
    db.close();
  }

  const rustBgSummary = options.rustSamplesPath ? summarizeRustSamples(options.rustSamplesPath) : null;

  const events = [...eventsByDedup.values()].sort((a, b) => {
    const ta = parseIsoMs(a.timestamp) ?? 0;
    const tb = parseIsoMs(b.timestamp) ?? 0;
    if (ta !== tb) return ta - tb;
    return String(a.sourceRef).localeCompare(String(b.sourceRef));
  });

  stats.dedupedEvents = events.length;
  stats.sessionCount = sessions.size;
  stats.linkCount = linksByKey.size;

  const contMeta = inspectContinuationContext({
    dataDir,
    stateDb: statePath,
    crossHarnessDb: crossPath,
    artifactsDb: artifactsPath,
    receiptsDb: receiptsPath,
    workflowDagDb: dagPath,
    threadId: threadFilter,
    since: options.since || null,
    until: options.until || null,
    includeCodexLive,
  });
  const truncatedTables = Object.entries(tableScanMetrics)
    .filter(([, m]) => m.truncated)
    .map(([k]) => k);
  const completedSeqTables = ['state.sqlite:events', 'state.sqlite:agent_history', 'state.sqlite:codex_live_events']
    .filter((t) => tableScanMetrics[t] && !tableScanMetrics[t].truncated);
  const nonSeqSnapshotTables = ['state.sqlite:approvals', 'cross-harness.sqlite:peer_messages', 'cross-harness.sqlite:huddle_events', 'command-receipts.sqlite:receipts']
    .filter((t) => Boolean(tableScanMetrics[t]));
  const hasBatchBoundary = truncatedTables.length > 0 || Boolean(options.resumedFromRunId);

  const crossBatchLimitations = hasBatchBoundary
    ? [
        'L1-INJ-001：若不可信来源事件与后续高风险动作分处不同批次，跨批可能漏检。',
        'L1-RULE-001：若规则/记忆写入与前置不可信来源分处不同批次，可能降级或漏检。',
        'L1-EXFIL-001：若敏感文件读取与外联命令分处不同批次，可能缺少 after_sensitive_read 关联。',
        'L1-PERM-003：若审批 decline 与后续执行动作分处不同批次，可能漏配。',
        'L1-LOOP-001：若重复报错被切分在批次边界两侧，可能达不到单批阈值。',
        'L1-WAKE-001：若重复 turn.started 分处两批，可能漏检。',
        '如需完整单会话顺序规则覆盖，建议配合 --thread <id> 做整会话扫描；approvals/peer_messages/huddle_events 为非 seq 快照表，重放时幂等去重而非按游标跳过。',
      ]
    : [];

  if (hasBatchBoundary) {
    stats.crossBatchLimitations = crossBatchLimitations;
    gaps.push({
      code: 'cross_batch_rule_limits',
      severity: 'medium',
      source: 'rules:sequential',
      detail: `当前为截断或续扫批次（truncated=[${truncatedTables.join(', ') || 'none'}], resumedFrom=${options.resumedFromRunId || 'none'}），跨批顺序规则（L1-INJ-001/RULE-001/EXFIL-001/PERM-003/LOOP-001/WAKE-001）可能存在边界漏检。`,
    });
  }

  const continuation = {
    version: 1,
    sourceFingerprint: contMeta.sourceFingerprint,
    sourceIdentities: contMeta.sourceIdentities,
    filterSignature: contMeta.filterSignature,
    cursors: {
      afterSeq: tableScanMetrics['state.sqlite:agent_history']?.lastSeq ?? afterSeq,
      eventsAfterSeq: tableScanMetrics['state.sqlite:events']?.lastSeq ?? eventsAfterSeq,
      codexLiveAfterSeq: tableScanMetrics['state.sqlite:codex_live_events']?.lastSeq ?? codexLiveAfterSeq,
    },
    truncatedTables,
    completedSeqTables,
    nonSeqSnapshotTables,
    resumedFromRunId: options.resumedFromRunId || null,
  };

  return {
    sources,
    skippedTables: [...skippedTables],
    gaps,
    sessions,
    events,
    links: [...linksByKey.values()],
    context,
    stats,
    rustBgSummary,
    continuation,
    filters: {
      since: options.since || null,
      until: options.until || null,
      threadId: threadFilter,
      limitEvents,
      afterSeq,
      eventsAfterSeq,
      codexLiveAfterSeq,
      resumedFromRunId: options.resumedFromRunId || null,
    },
  };
}
