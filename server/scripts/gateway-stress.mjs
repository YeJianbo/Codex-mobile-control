#!/usr/bin/env node
/**
 * gateway-stress.mjs — 网关断流压力测试驱动（DSH 侧）。
 *
 * 用法（仓库根，Node 必须 ≥22.5 以支持 node:sqlite；本机 D:/Program Files/nodejs/node.exe v24）：
 *   node server/scripts/gateway-stress.mjs --mode=mixed --duration=120 --out=artifacts/gateway-stress-20261109/dsh/runs/mixed-normal
 *
 * 模式：bench | mixed | reconnect | soak | negative
 *   bench     小档吞吐基线（WS 扇出 + SQLite 写入）。
 *   mixed     流式写入 + 并发读取；--stats=services 使用实际统计与父子用量聚合，默认 scan 保留全表扫描对照。
 *   reconnect 随机断开重连、聚焦切换、>1000 环长回复、live+history 合并校验。
 *   soak      长时间混合负载（默认 600s，--duration 秒可覆盖；本次验收用 600）。
 *   negative  负对照：注入缺片/错序/正文损坏/服务端异常断开，判定必须全部抓住并以非零码退出。
 *
 * 隔离：每次运行自建临时 CODEX_MOBILE_CONTROL_HOME（SQLite）、127.0.0.1 随机端口、
 * 自己的子资源（history worker 线程）。结束仅清理自己创建的进程资源与临时目录，
 * 绝不触碰生产网关进程、端口或数据库。负载全部由 seed PRNG 生成，不发任何真实模型请求。
 *
 * 退出码：0 通过；1 存在违规（含负对照成功抓到故障）；2 内部/环境错误；3 负对照未能抓到注入故障。
 * 完整边界声明见 gateway-stress-fixture.mjs 文件头（薄宿主 ≠ 完整生产网关 E2E；
 * 详细统计夹具路由 ≠ 真实 local-console 统计路由，真实路由需主线程实测）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {execFileSync, spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {
  makeTempHome, seedHistory, startFixtureGateway, buildEventPlan, createThreadPublisherRng,
  randomText, IntegrityLedger, StressClient, HttpLoadRunner, ResourceSampler, evaluateEventLoopStalls, summarize,
  backfillHistory, sleep, mulberry32, loadRealServices,
} from './gateway-stress-fixture.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

// ------------------------------------------------------------------ 参数与预设

const PRESETS = {
  // 本次任务的分档见 report.md；预设=正常压力档，小档用显式参数覆盖。
  bench: {duration: 30, threads: 2, rate: 50, chunk: 128, turnDeltas: 40, clients: 4, seedPairs: 10, http: 0, heartbeatMs: 25000, slowClient: 0, noPong: 0},
  mixed: {duration: 120, threads: 10, rate: 20, chunk: 1024, turnDeltas: 80, clients: 20, seedPairs: 5000, http: 10, heartbeatMs: 25000, slowClient: 1, noPong: 1},
  reconnect: {duration: 120, threads: 4, rate: 20, chunk: 1024, turnDeltas: 1300, clients: 4, seedPairs: 500, http: 4, heartbeatMs: 5000, slowClient: 0, noPong: 1, scaleHeartbeat: true},
  soak: {duration: 600, threads: 10, rate: 10, chunk: 512, turnDeltas: 40, clients: 10, seedPairs: 1000, http: 6, heartbeatMs: 25000, slowClient: 0, noPong: 0},
  negative: {duration: 45, threads: 2, rate: 10, chunk: 512, turnDeltas: 30, clients: 3, seedPairs: 10, http: 2, heartbeatMs: 3000, slowClient: 0, noPong: 0},
};

function parseArgs(argv) {
  const out = {};
  for (const item of argv) {
    if (!item.startsWith('--')) continue;
    const eq = item.indexOf('=');
    if (eq < 0) out[item.slice(2)] = true;
    else out[item.slice(2, eq)] = item.slice(eq + 1);
  }
  return out;
}
const num = (value, fallback) => value === undefined || value === '' || value === true ? fallback : Number(value);

const args = parseArgs(process.argv.slice(2));
const mode = String(args.mode ?? 'mixed');
const preset = PRESETS[mode];
if (!preset) { console.error(`unknown --mode ${mode} (bench|mixed|reconnect|soak|negative)`); process.exit(2); }

const cfg = {
  mode,
  durationMs: num(args.duration, preset.duration) * 1000,
  threads: num(args.threads, preset.threads),
  rate: num(args.rate, preset.rate),
  chunk: num(args.chunk, preset.chunk),
  turnDeltas: num(args.turnDeltas, preset.turnDeltas),
  clients: num(args.clients, preset.clients),
  seedPairs: num(args.seedPairs, preset.seedPairs),
  seedEventsPerThread: num(args.seedEventsPerThread, 8),
  stats: args.stats ?? 'scan',
  httpOn: args.http === undefined ? preset.http > 0 : args.http !== '0',
  httpEveryMs: num(args.httpEveryMs, 1000),
  heartbeatMs: num(args.heartbeatMs, preset.heartbeatMs),
  slowClient: args.slowClient === undefined ? preset.slowClient : num(args.slowClient, 0),
  noPong: args.noPong === undefined ? preset.noPong : num(args.noPong, 0),
  seed: num(args.seed, 20261109),
  rssLimitMb: num(args['rss-limit-mb'], 1536),
  maxRuntimeMs: num(args['max-runtime'], (num(args.duration, preset.duration) + 240)) * 1000,
  longTurnDeltas: num(args['long-turn-deltas'], 1300), // reconnect 模式：单 turn > 1000 环
  strict: args.strict !== '0',
};
if (!['scan', 'services'].includes(cfg.stats)) throw Error('--stats must be scan or services');
if (cfg.stats === 'services' && ![cfg.seedPairs, cfg.seedEventsPerThread].every(n => Number.isSafeInteger(n) && n > 0)) {
  throw Error('--stats=services requires positive integer seedPairs and seedEventsPerThread');
}
const runDir = path.resolve(String(args.out ?? path.join('artifacts', 'gateway-stress-20261109', 'dsh', 'runs', `${mode}-${Date.now()}`)));
fs.mkdirSync(runDir, {recursive: true});
try { fs.rmSync(path.join(runDir, 'fatal.txt'), {force: true}); } catch { /* ignore */ } // 清理目录复用时的旧 fatal 现场

function gitInfo() {
  const run = a => { try { return execFileSync('git', a, {cwd: REPO_ROOT, encoding: 'utf8', timeout: 10000}); } catch { return null; } };
  const head = run(['rev-parse', 'HEAD']);
  const status = run(['status', '--porcelain']);
  return {head: head?.trim() ?? 'unknown', dirtyFiles: status === null ? 'unknown' : status.split('\n').filter(Boolean).length};
}

const tag = `${mode.slice(0, 2)}${new Date().toISOString().slice(5, 19).replace(/[-:T]/g, '')}`;
const params = {
  generatedAt: new Date().toISOString(), mode, tag, argv: process.argv.slice(2), node: process.version,
  platform: `${process.platform} ${process.arch}`, git: gitInfo(), cfg,
  thresholds: {httpP95Ms: {health: 200, threads: 1000, approvals: 1000, usage: 1000, events: 1000, 'stats-hot': 2000}, e2eP95Ms: 500, generatorMaxLagMs: 2000, stallFailMs: 1500},
  boundaryNotes: [
    '薄 HTTP 测试宿主 + 真实 StateStore/EventHub/WS/SQLite/historyWorkers：非完整生产网关 E2E（无 SessionManager/CLI/云合并）。',
    cfg.stats === 'services'
      ? '合成 Pi 索引与父子账本；调用 HarnessAnalytics.activity（固定和变化日期范围）与 SessionTokenLedger.combineAsync，逐次核对总量。未覆盖原生会话同步与生产 HTTP 控制器。'
      : '独立 worker 对历史 JSON 全表扫描、聚合；非生产统计服务。',
    'appendEvent 仅计时 wrapper，不改变行为。',
    preset.scaleHeartbeat ? `心跳被缩放为 ${cfg.heartbeatMs}ms（生产默认 25000ms），另有 mixed 模式使用真实默认周期。` : '心跳使用生产默认 25000ms。',
  ],
};
fs.writeFileSync(path.join(runDir, 'params.json'), JSON.stringify(params, null, 2));
console.log(`[stress] mode=${mode} tag=${tag} dir=${runDir}`);

// ------------------------------------------------------------------ 生成器

function createGenerator({hub, tag, plan, faults, counters}) {
  const scheduleIndex = new Map();
  for (const item of plan.schedule) scheduleIndex.set(`${item.threadIdx}:${item.seq}`, item);
  const threadMeta = new Map(plan.perThread.map(t => [t.threadIdx, t]));
  const rngs = new Map();
  const consumed = new Set();
  let index = 0, stopped = false, timer = null, doneResolve;
  const done = new Promise(resolve => { doneResolve = resolve; });

  const eventFor = item => {
    const meta = threadMeta.get(item.threadIdx);
    const threadId = meta.threadId;
    const turnId = `${tag}-t${item.threadIdx}-turn${item.turnIdx}`;
    const itemId = `${tag}-t${item.threadIdx}-item${item.turnIdx}`;
    const eventId = `${tag}-t${item.threadIdx}-e${item.seq}`;
    switch (item.kind) {
      case 'turnstart': return {type: 'turn.started', threadId, turnId, eventId};
      case 'user': return {type: 'user.message', threadId, turnId, itemId, eventId, text: 'u'.repeat(Math.max(1, item.bytes))};
      case 'delta': {
        let rng = rngs.get(threadId);
        if (!rng) { rng = createThreadPublisherRng(tag, threadId); rngs.set(threadId, rng); }
        let text = randomText(rng, item.bytes);
        if (faults.corruptIds.has(eventId)) text = 'X'.repeat(text.length); // 正文损坏故障
        return {type: 'message.delta', threadId, turnId, itemId, eventId, text};
      }
      case 'toolout': return {type: 'tool.output', threadId, turnId, itemId, eventId, text: `tool|${item.seq}|${'t'.repeat(Math.max(1, item.bytes - 12))}`};
      case 'complete': return {type: 'turn.completed', threadId, turnId, eventId, status: 'completed'};
      default: throw new Error(`unknown kind ${item.kind}`);
    }
  };

  const publish = item => {
    const event = eventFor(item);
    const eventId = event.eventId;
    if (faults.dropIds.has(eventId)) { counters.dropped++; return; } // 缺片故障（负对照专用）
    const rmap = faults.reorderByThread.get(item.threadIdx);
    if (rmap?.has(item.seq)) {
      const other = scheduleIndex.get(`${item.threadIdx}:${rmap.get(item.seq)}`);
      if (other && !consumed.has(`${item.threadIdx}:${other.seq}`)) { // 错序故障：先发布后一条
        consumed.add(`${item.threadIdx}:${other.seq}`);
        hub.publish(eventFor(other));
        counters.sent++;
      }
    }
    hub.publish(event);
    counters.sent++;
  };

  function pump() {
    if (stopped) return;
    const now = performance.now();
    while (index < plan.schedule.length && plan.schedule[index].at <= now) {
      const item = plan.schedule[index++];
      counters.offered++;
      if (consumed.has(`${item.threadIdx}:${item.seq}`)) continue;
      publish(item);
      const lag = performance.now() - item.at;
      counters.lagMax = Math.max(counters.lagMax, lag);
      if (counters.lagSamples.length < 400000) counters.lagSamples.push(lag);
    }
    if (index >= plan.schedule.length) { counters.doneAt = performance.now(); doneResolve(); return; }
    timer = setTimeout(pump, Math.max(0, plan.schedule[index].at - performance.now()));
    timer.unref?.();
  }
  return {
    start() { pump(); },
    stop() { stopped = true; if (timer) clearTimeout(timer); doneResolve(); },
    done,
  };
}

// ------------------------------------------------------------------ 关闭分类与校验

function classifyCloses({clientsByName, diagnostics}) {
  const expectedInitiators = new Set(['client-teardown', 'client-planned', 'client-terminate-simulated-network-loss']);
  const causes = {};
  for (const record of diagnostics) if (record.event === 'closed') causes[record.cause] = (causes[record.cause] ?? 0) + 1;
  const unexpected = [];
  const byClient = {};
  for (const [name, client] of Object.entries(clientsByName)) {
    const rows = client.stats.closes.map(close => {
      let classification;
      if (expectedInitiators.has(close.initiated)) classification = close.initiated;
      else if (client.expectedClose === 'backpressure' && (close.code === 1013 || close.code === 1006)) classification = 'expected-slow-client-close';
      else if (client.expectedClose === 'heartbeat-timeout' && close.code === 1006) classification = 'expected-heartbeat-timeout';
      else if (close.code === 1000 || close.code === 1001) classification = 'clean-peer-close';
      else { classification = 'UNEXPECTED'; unexpected.push({name, code: close.code, reason: close.reason, atMs: close.atMs}); }
      return {...close, classification};
    });
    byClient[name] = rows;
  }
  return {causes, unexpected, byClient};
}

/** 实时台账侧正文哈希校验（覆盖 codex 线程早期 turn：SQLite 窗口只保留最后 turn）。 */
function verifyLedgerHashes({plan, ledger}) {
  const mismatches = [];
  for (const turn of plan.perTurn) {
    const st = ledger.state.get(turn.threadId);
    const h = st?.hashes.get(turn.turnId);
    if (!h) { if (turn.textBytes > 0) mismatches.push({turnId: turn.turnId, why: 'no-deltas-live'}); continue; }
    if (h.hash.digest('hex') !== turn.textHash || h.bytes !== turn.textBytes) mismatches.push({turnId: turn.turnId, why: 'live-hash-mismatch'});
  }
  return mismatches;
}

function httpThresholdFor(kind, table) {
  if (table[kind]) return table[kind];
  if (kind.startsWith('events')) return table.events;
  if (kind.startsWith('stats')) return table['stats-hot'];
  return undefined;
}

/**
 * agent 原始行核实：从隔离 tempHome 的 state.sqlite 只读读取 agent_history
 * （coalesceMessageDeltas 合并前每片一行），按 DB seq 写入行序核对计划内原始
 * eventId 全量/重复/顺序。只读打开，失败按缺失计（不放宽）；返回原始 ID 集合
 * 供与 API 合并视图做子集核对，读取失败返回 null。
 */
function verifyAgentRowsInSqlite({homeDir, thread, problems}) {
  const expectedId = seq => `${thread.eventIdPrefix}-e${seq}`;
  if (!homeDir) { problems.agentMissingIds.push(`${thread.threadId}: isolated state.sqlite path unavailable`); return null; }
  let rows;
  try {
    const db = new DatabaseSync(path.join(homeDir, 'state.sqlite'), {readOnly: true});
    try { rows = db.prepare('SELECT seq,event_key,payload FROM agent_history WHERE thread_id=? ORDER BY seq').all(thread.threadId); }
    finally { db.close(); }
  } catch (error) {
    problems.agentMissingIds.push(`${thread.threadId}: sqlite read failed: ${String(error?.message || error)}`);
    return null;
  }
  const rawIds = new Set();
  let outOfOrder = 0, previousEventSeq = -1;
  for (const row of rows) {
    let payloadEventId;
    try { payloadEventId = JSON.parse(row.payload)?.eventId; }
    catch { problems.agentMissingIds.push(`${thread.threadId}: sqlite payload parse failed at row ${row.seq}`); continue; }
    const id = typeof payloadEventId === 'string' ? payloadEventId : row.event_key;
    if (typeof id !== 'string' || !id.startsWith(`${thread.eventIdPrefix}-e`)) continue;
    const match = id.match(/-e(\d+)$/);
    if (!match) continue;
    const eventSeq = Number(match[1]);
    if (rawIds.has(id)) problems.agentDuplicateIds.push(id);
    if (eventSeq <= previousEventSeq) outOfOrder++;
    previousEventSeq = eventSeq;
    rawIds.add(id);
  }
  if (outOfOrder) problems.agentOrderErrors.push({threadId: thread.threadId, count: outOfOrder, source: 'sqlite-agent_history'});
  for (let seq = 0; seq < thread.seqCount; seq++) if (!rawIds.has(expectedId(seq))) problems.agentMissingIds.push(expectedId(seq));
  return rawIds;
}

/**
 * SQLite 层完整性：走真实历史读取路由（worker + ParsedEventHistory + merge），
 * agent（deepseek-*）线程校验全量事件集/顺序/每 turn 正文哈希；
 * codex 线程按生产窗口语义只校验最后一个 turn 的窗口（更早 turn 由 CLI rollout 承担，夹具未覆盖）。
 * API 视图经 coalesceMessageDeltas 只留每串 delta 的首片 eventId：非 delta 事件
 * 的 ID 完整性继续查 API 视图，delta 原始 ID 全量改查隔离 SQLite 的 agent_history
 * 原始行（verifyAgentRowsInSqlite），正文哈希仍由 API 合并视图重建。
 */
async function verifyPersistence({base, plan, ledger, homeDir}) {
  const problems = {agentMissingIds: [], agentDuplicateIds: [], agentOrderErrors: [], textMismatches: [], codexWindowProblems: []};
  const perThreadPlan = new Map(plan.perThread.map(t => [t.threadId, t]));
  const turnsByThread = new Map();
  for (const turn of plan.perTurn) {
    if (!turnsByThread.has(turn.threadId)) turnsByThread.set(turn.threadId, []);
    turnsByThread.get(turn.threadId).push(turn);
  }
  const nonDeltaSeqsByThread = new Map();
  for (const item of plan.schedule ?? []) {
    if (item.kind === 'delta') continue; // delta 原始 ID 由 SQLite 原始行核实，不查 API 合并视图
    const plannedThreadId = plan.perThread[item.threadIdx]?.threadId;
    if (!plannedThreadId) continue;
    if (!nonDeltaSeqsByThread.has(plannedThreadId)) nonDeltaSeqsByThread.set(plannedThreadId, []);
    nonDeltaSeqsByThread.get(plannedThreadId).push(item.seq);
  }
  for (const thread of plan.perThread) {
    const response = await fetch(`${base}/api/threads/${encodeURIComponent(thread.threadId)}/events`);
    if (!response.ok) { problems.agentMissingIds.push(`${thread.threadId}: history HTTP ${response.status}`); continue; }
    const body = await response.json();
    const byId = new Map();
    let outOfOrder = 0, previousSeq = -1;
    for (const event of body.events ?? []) {
      const id = event.eventId;
      if (typeof id !== 'string' || !id.startsWith(`${thread.eventIdPrefix}-e`)) continue;
      const seq = Number(id.match(/-e(\d+)$/)[1]);
      if (byId.has(id)) problems.agentDuplicateIds.push(id);
      if (seq <= previousSeq) outOfOrder++;
      previousSeq = seq;
      byId.set(id, event);
    }
    if (outOfOrder) problems.agentOrderErrors.push({threadId: thread.threadId, count: outOfOrder});
    const isAgent = thread.threadId.startsWith('deepseek-');
    if (isAgent) {
      // 非 delta 事件不会被合并，仍须在 API 视图全量出现；delta 原始 ID 全量由隔离 SQLite 核实。
      for (const seq of nonDeltaSeqsByThread.get(thread.threadId) ?? []) {
        if (!byId.has(`${thread.eventIdPrefix}-e${seq}`)) problems.agentMissingIds.push(`${thread.eventIdPrefix}-e${seq}`);
      }
      const rawIds = verifyAgentRowsInSqlite({homeDir, thread, problems});
      if (rawIds) for (const id of byId.keys()) if (!rawIds.has(id)) problems.agentMissingIds.push(id);
    }
    // 每 turn 正文滚动哈希（从磁盘历史重建，非 live 台账）
    const hashes = new Map();
    const orderedEvents = [...byId.entries()].sort((a, b) =>
      Number(a[0].match(/-e(\d+)$/)[1]) - Number(b[0].match(/-e(\d+)$/)[1])).map(([, event]) => event);
    for (const event of orderedEvents) {
      if (event.type !== 'message.delta' || typeof event.turnId !== 'string') continue;
      const h = hashes.get(event.turnId) ?? {hash: crypto.createHash('sha256'), bytes: 0};
      h.hash.update(String(event.text ?? '')); h.bytes += Buffer.byteLength(String(event.text ?? ''));
      hashes.set(event.turnId, h);
    }
    const turns = turnsByThread.get(thread.threadId) ?? [];
    const checkTurns = isAgent ? turns : turns.slice(-1); // codex：仅最后 turn
    for (const turn of checkTurns) {
      const h = hashes.get(turn.turnId);
      if (!h) { if (turn.textBytes > 0) problems.textMismatches.push({turnId: turn.turnId, why: 'no-deltas-in-history'}); continue; }
      const digest = h.hash.digest('hex');
      if (digest !== turn.textHash || h.bytes !== turn.textBytes) problems.textMismatches.push({turnId: turn.turnId, why: 'hash-or-bytes-mismatch'});
    }
    if (!isAgent) {
      const last = turns.at(-1);
      if (last) {
        const expected = last.lastSeq - last.firstSeq + 1;
        let present = 0;
        for (let seq = last.firstSeq; seq <= last.lastSeq; seq++) if (byId.has(`${thread.eventIdPrefix}-e${seq}`)) present++;
        if (present !== expected) problems.codexWindowProblems.push({threadId: thread.threadId, expectedWindow: expected, present});
      }
    }
  }
  problems.agentMissingIds = [...new Set(problems.agentMissingIds)];
  return problems;
}

function httpSummary(records) {
  const byKind = {};
  for (const record of records) {
    const bucket = byKind[record.kind] ??= {count: 0, errors: 0, non200: 0, latencies: [], bytes: 0};
    bucket.count++;
    bucket.bytes += record.bytes;
    if (record.error) bucket.errors++;
    else if (record.status !== 200) bucket.non200++;
    if (record.ms !== null) bucket.latencies.push(record.ms);
  }
  const out = {};
  for (const [kind, bucket] of Object.entries(byKind)) {
    const summary = summarize(bucket.latencies);
    out[kind] = {count: bucket.count, errors: bucket.errors, non200: bucket.non200, totalBytes: bucket.bytes, p50Ms: summary.p50, p95Ms: summary.p95, p99Ms: summary.p99, maxMs: summary.max};
  }
  return out;
}

// ------------------------------------------------------------------ 运行体

async function runStreamed({withReconnect = false, faults = null}) {
  const io = {rssExceeded: false};
  const tempHome = makeTempHome(`gwstress-${mode}-`);
  const token = `stress-token-${tag}`;
  let gateway = null, sampler = null, http = null, generator = null;
  const clients = [];
  const clientsByName = {};
  const httpRecords = [];
  const counters = {offered: 0, sent: 0, dropped: 0, lagMax: 0, lagSamples: []};
  const dbProbe = {samples: [], errors: []};
  const reconnectLog = [];
  const faultsLog = []; // 故障时间线：负对照注入动作（victim 服务端 terminate 等）的确定性记录
  let watchdogFired = false;

  try {
    // 1) 建 schema → 注入历史语料 → 重新加载（threads 经真实 loadSqliteState）
    const services = await loadRealServices({home: tempHome.dir, heartbeatMs: cfg.heartbeatMs});
    const bootstrap = new services.stateStoreModule.StateStore();
    await bootstrap.load();
    bootstrap.close();
    const seeded = cfg.seedPairs > 0
      ? seedHistory(tempHome.dir, {threadPairs: cfg.seedPairs, eventsPerThread: cfg.seedEventsPerThread, chunkBytes: Math.min(cfg.chunk, 256), seed: cfg.seed})
      : {threadPairs: 0, rows: 0, ms: 0};
    console.log(`[stress] seeded ${seeded.rows} rows / ${seeded.threadPairs * 2} threads in ${seeded.ms}ms`);
    const {resolveRustGatewayBinary} = await import('../dist/transport/rustGateway.js');
    const rustBinaryPath = resolveRustGatewayBinary();
    const transport = rustBinaryPath ? 'rust' : 'node';
    const activity = cfg.stats === 'services'
      ? {home:tempHome.dir, children:seeded.threadPairs, rows:seeded.rows / 2} : undefined;
    gateway = await startFixtureGateway({home: tempHome.dir, token, heartbeatMs: cfg.heartbeatMs, rustBinaryPath, activity});
    console.log(`[stress] fixture gateway on ${gateway.base} via ${transport}`);

    // 2) 流式线程：真实 upsertThread + thread.started
    const streamThreads = [];
    for (let i = 0; i < cfg.threads; i++) {
      const threadId = i % 2 === 0 ? `deepseek-${tag}-s${i}` : `${tag}-s${i}`; // 交替覆盖 agent_history / codex 窗口两条真实路径
      await gateway.store.upsertThread({id: threadId, title: `压测线程 ${threadId}`, status: 'running'});
      gateway.hub.publish({type: 'thread.started', threadId, eventId: `boot-${tag}-t${i}`}, false);
      streamThreads.push(threadId);
    }
    await gateway.store.upsertThread({id: 'stress-db-probe', title: 'DB 探针', status: 'idle'});

    // 3) 计划
    const startAt = performance.now() + 1200;
    const plan = buildEventPlan({tag, streamThreads, startAt, durationMs: cfg.durationMs, ratePerThread: cfg.rate, chunkBytes: cfg.chunk, turnDeltas: cfg.turnDeltas});
    console.log(`[stress] plan: ${plan.plannedCount} events, ${plan.perThread.length} threads, ${plan.perTurn.length} turns`);

    const trackerLedger = new IntegrityLedger(tag, plan.perThread);
    const perClientLedgers = new Map();

    // 4) 客户端
    const addClient = async def => {
      const client = new StressClient({...def, base: gateway.base, token});
      clients.push(client);
      clientsByName[def.name] = client;
      await client.connect();
      return client;
    };
    const fanout = Math.max(2, cfg.clients - (cfg.slowClient ? 1 : 0) - (cfg.noPong ? 1 : 0) - 1);
    // Launch together: serial connects hide admission failures on gateway restart.
    const connected = await Promise.allSettled([
      addClient({name: 'tracker', ledger: trackerLedger, appPingMs: 1000}),
      ...Array.from({length:fanout}, (_,i) => addClient({name: `fanout-${i}`, appPingMs: i < 2 ? 1000 : 0})),
    ]);
    const failed = connected.filter(result => result.status === 'rejected');
    if (failed.length) throw new Error(`${failed.length}/${connected.length} simultaneous connections failed: ${failed[0].reason}`);
    if (cfg.slowClient) {
      // One focused 20 KiB/s stream times out on heartbeat long before the
      // 8 MiB writer bound. Pause a full subscriber so backpressure wins.
      const slow = await addClient({name: 'slow-client'});
      slow.expectedClose = 'backpressure';
    }
    if (cfg.noPong) {
      const dead = await addClient({name: 'no-pong-client', autoPong: false});
      dead.expectedClose = 'heartbeat-timeout';
    }
    if (faults) await addClient({name: 'victim'}); // 负对照：稍后由服务器端 socket 异常断开

    // 5) HTTP 读取负载（混合场景：流式写入期间并发读，统计不得阻塞活跃流）
    const pickRng = mulberry32(cfg.seed + 99);
    const agentThreads = streamThreads.filter(t => t.startsWith('deepseek-'));
    const codexThreads = streamThreads.filter(t => !t.startsWith('deepseek-'));
    let coldOffset = 0;
    if (cfg.httpOn) {
      const every = Math.max(250, Math.round(cfg.httpEveryMs * (10 / Math.max(1, cfg.threads))));
      http = new HttpLoadRunner({
        base: gateway.base, token, collector: httpRecords,
        routes: [
          {kind: 'health', everyMs: 2 * every, build: b => `${b}/health`},
          {kind: 'threads', everyMs: every, build: b => `${b}/api/threads?limit=200`},
          {kind: 'approvals', everyMs: every, build: b => `${b}/api/approvals`},
          ...(args.noUsageRoute ? [] : [{kind: 'usage', everyMs: 2 * every, build: b => `${b}/api/usage-fixture?days=7`}]),
          {kind: 'events-agent', everyMs: 2 * every, build: b => `${b}/api/threads/${encodeURIComponent(agentThreads[Math.floor(pickRng() * agentThreads.length) % agentThreads.length] ?? streamThreads[0])}/events`},
          {kind: 'events-codex', everyMs: 2 * every, build: b => `${b}/api/threads/${encodeURIComponent(codexThreads[Math.floor(pickRng() * codexThreads.length) % codexThreads.length] ?? streamThreads[0])}/events`},
          // --noStatsRoutes=1：配对对照实验用（同参重跑仅去掉 stats 路由），判定夹具全表扫描是否主导延迟。
          ...(args.noStatsRoutes ? [] : [
          {kind: 'stats-hot', everyMs: 2 * every, build: b => `${b}/api/stats-detailed-fixture?model=gpt-5&day=2026-11-03`},
          {kind: 'stats-cold', everyMs: 2 * every, build: b => `${b}/api/stats-detailed-fixture?offset=${(coldOffset += activity ? 1 : 37)}&limit=50`},
          ]),
        ],
      });
    }

    // 6) 采样
    sampler = new ResourceSampler({
      hub: gateway.hub, store: gateway.store, workers: services.historyWorkersModule,
      extra: () => {
        const mem = process.memoryUsage();
        if (mem.rss / 1048576 > cfg.rssLimitMb) io.rssExceeded = true;
        return {generatorOffered: counters.offered, generatorSent: counters.sent, httpInflight: http?.inflight ?? 0};
      },
    });

    // 7) DB 提交探针（非批路径事件 → 同步 BEGIN/COMMIT 延迟）
    const deadline = performance.now() + cfg.durationMs;
    (async () => {
      while (performance.now() < deadline) {
        const t0 = performance.now();
        try {
          await gateway.store.appendEvent({type: 'thread.settings.updated', threadId: 'stress-db-probe', serviceTier: null, eventId: `probe-${Math.round(t0)}`, createdAt: new Date().toISOString()});
        } catch (error) { dbProbe.errors.push(String(error?.message || error)); }
        dbProbe.samples.push(performance.now() - t0);
        await sleep(2000);
      }
    })().catch(error => dbProbe.errors.push(`probe-loop:${String(error)}`));

    // 8) 负对照故障计划（确定性：在计划完成后挑选具体事件）
    if (faults) applyFaultPlan({faults, plan, tag});

    // 9) 启动负载
    generator = createGenerator({hub: gateway.hub, tag, plan, faults: faults ?? {dropIds: new Set(), corruptIds: new Set(), reorderByThread: new Map()}, counters});
    sampler.start();
    http?.start(cfg.durationMs);
    if (cfg.slowClient) setTimeout(() => clientsByName['slow-client']?.pauseReads(), 4000).unref?.();
    // 负对照异常断开：socketNames 是 服务器socket→客户端名 的反向映射，必须按值查找（此前 .get('victim') 永远落空）
    if (faults) setTimeout(() => {
      const entry = [...gateway.socketNames.entries()].find(([, name]) => name === 'victim');
      if (!entry) { faultsLog.push({atMs: Math.round(performance.now() - startAt), event: 'victim-socket-not-found'}); return; }
      faultsLog.push({atMs: Math.round(performance.now() - startAt), event: 'victim-server-terminate'});
      entry[0].terminate();
    }, Math.round(cfg.durationMs * 0.6)).unref?.();
    generator.start();

    const watchdog = setTimeout(() => { watchdogFired = true; console.error('[stress] WATCHDOG fired — forcing stop'); generator.stop(); }, cfg.maxRuntimeMs);
    watchdog.unref?.(); // 驱动自身句柄卫生：watchdog 不得成为进程不退出的原因（正常路径仍会 clearTimeout）

    // 10) reconnect 剧本：确定性断开/重连 + 聚焦切换 + live+history 合并
    let reconnectScript = Promise.resolve();
    if (withReconnect) reconnectScript = runReconnectScript({clientsByName, addClient, gateway, plan, trackerLedger, reconnectLog, tag});

    const progressTimer = setInterval(() => {
      const st = gateway.status();
      console.log(`[stress] t=${Math.round((performance.now() - startAt) / 1000)}s offered=${counters.offered}/${plan.plannedCount} sent=${counters.sent} lagMax=${Math.round(counters.lagMax)}ms conns=${st.hub.connections} buffered=${st.hub.bufferedBytes} hbDelay=${st.hub.heartbeatDelayMs} rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
    }, 10000);
    progressTimer.unref?.();

    // 退出纪律：race 兜底计时器必须可取消。generator.done 先完成时若不 clearTimeout，
    // 这个 maxRuntimeMs 的 ref'd Timeout 会把事件循环撑到 ~duration+240s（s3b/s3c observer
    // naturalExit=false 的确切根因；曾误判为 worker 泄露）。卡死保护由 watchdog 承担。
    let raceTimer = null;
    await Promise.race([generator.done, new Promise(resolve => { raceTimer = setTimeout(resolve, cfg.maxRuntimeMs); })]);
    if (raceTimer) clearTimeout(raceTimer);
    clearInterval(progressTimer);
    http?.stop();
    generator.stop();
    await reconnectScript;
    // A paused TCP reader cannot observe the close frame until it drains.
    clientsByName['slow-client']?.resumeReads();
    // 尾部批次落盘宽限
    await sleep(3000);
    clearTimeout(watchdog);

    // 11) 校验
    const mergedReports = [];
    if (withReconnect) {
      // 仅对全量流重连客户端（reconnect-1）判定合并覆盖率；agent 线程历史表全量保留，
      // codex 线程按生产语义只有最后 turn 窗口，不参与 missing 判定。
      const agentThreads = plan.perThread.filter(t => t.threadId.startsWith('deepseek-'));
      for (const [name, client] of Object.entries(clientsByName)) {
        if (!name.startsWith('reconnect-') || !client.finalLedger) continue;
        for (const {threadId} of agentThreads) await backfillHistory({base: gateway.base, threadId, ledger: client.finalLedger, plan});
        const report = client.finalLedger.perClient();
        // A completely absent thread has no ledger row, so every event is missing.
        const scoped = agentThreads.map(({threadId, seqCount}) =>
          report[threadId] ??= {expected: seqCount, received: 0, missing: seqCount, duplicates: 0});
        const missing = scoped.reduce((sum, r) => sum + r.missing, 0);
        const duplicates = scoped.reduce((sum, r) => sum + r.duplicates, 0);
        mergedReports.push({client: name, scope: 'agent threads (full-history tables)', missingAfterBackfill: missing, duplicatesAfterBackfill: duplicates, perThread: report});
      }
    }
    const closeAudit = classifyCloses({clientsByName, diagnostics: gateway.diagnostics});
    const persistence = await verifyPersistence({base: gateway.base, plan, ledger: trackerLedger, homeDir: tempHome.dir});
    const liveHashMismatches = verifyLedgerHashes({plan, ledger: trackerLedger});
    const ledgerReport = trackerLedger.perClient();
    const totals = Object.values(ledgerReport);
    const ledgerTotals = {
      expected: totals.reduce((s, r) => s + r.expected, 0),
      received: totals.reduce((s, r) => s + r.received, 0),
      missing: totals.reduce((s, r) => s + r.missing, 0),
      duplicates: totals.reduce((s, r) => s + r.duplicates, 0),
      gaps: totals.reduce((s, r) => s + r.gaps, 0),
      orderErrors: totals.reduce((s, r) => s + r.orderErrors, 0),
    };
    // 存活但无进度（修正 2026-11-09，主线程 cork-transport-120 实验实证的误报）：
    // 旧判定拿 verifyPersistence（逐 Worker 读历史，可耗时数十秒）之后的 endPerf 减 lastEventAt，
    // 计划输出已全部完成的线程必然"空闲"，被整片误报为 alive-no-progress。
    // 新判定：仅对仍有计划输出未收到（pending>0）的线程，以生成结束时刻（counters.doneAt）为参照；
    // 正常完成线程一律不计。已保存 generationEndAtMs 与每线程 expected/received（perThread 行内）。
    const noProgress = [];
    // Freeze the same samples for aggregate.json and samples.jsonl before
    // later asynchronous recovery checks can append another tick.
    sampler.stop();
    const endPerf = performance.now();
    const generationEndPerf = counters.doneAt ?? endPerf;
    const loadSamples = sampler.samples.filter(s => s.t >= startAt && s.t <= generationEndPerf);
    for (const [threadId, row] of Object.entries(ledgerReport)) {
      const pending = row.expected - row.received;
      if (pending <= 0) continue;
      const idleAtGenEnd = row.lastEventAt ? generationEndPerf - row.lastEventAt : null;
      if (idleAtGenEnd !== null && idleAtGenEnd > 10000) noProgress.push({threadId, pending, idleMsAtGenerationEnd: Math.round(idleAtGenEnd), lastEventAt: row.lastEventAt, received: row.received, expected: row.expected});
    }

    const httpAgg = httpSummary(httpRecords);
    // 长停顿统一判定：ResourceSampler 事件循环延迟与 heartbeat stall 合并为 incidents；
    // 无观测采样（loopDelayCount=0，旧样本为空直方图哨兵）不参与最大值、更不判卡顿，
    // 全体无观测时最大值保持 null 而不是实测 0。采样间隔为 ResourceSampler 默认 1000ms。
    const stallEval = evaluateEventLoopStalls({
      samples: sampler.samples, stalls: gateway.stalls,
      stallFailMs: params.thresholds.stallFailMs, sampleIntervalMs: 1000,
      timeOriginMs: performance.timeOrigin,
    });
    const resource = {
      sampleCount: sampler.samples.length, loadSampleCount: loadSamples.length,
      loadRssMaxMb: loadSamples.length ? Math.max(...loadSamples.map(s => s.rssMb)) : null,
      rssStartMb: sampler.samples[0]?.rssMb, rssEndMb: sampler.samples.at(-1)?.rssMb, rssMaxMb: Math.max(...sampler.samples.map(s => s.rssMb)),
      heapEndMb: sampler.samples.at(-1)?.heapMb, heapMaxMb: Math.max(...sampler.samples.map(s => s.heapMb)),
      activeResourcesEnd: sampler.samples.at(-1)?.activeResources, activeResourcesMax: Math.max(...sampler.samples.map(s => s.activeResources ?? 0)),
      loopDelayP99MaxMs: stallEval.loopDelayP99MaxMs,
      loopDelayMaxMs: stallEval.loopDelayMaxMs,
      loopDelayMaxAt: stallEval.loopDelayMaxAt,
      loopDelayMaxSampleTms: stallEval.loopDelayMaxTms,
      loopDelayObservedSamples: stallEval.loopDelayObservedSamples,
      loopDelayUnobservedSamples: stallEval.loopDelayUnobservedSamples,
      heartbeatObservedSamples: stallEval.heartbeatObservedSamples,
      heartbeatUnobservedSamples: stallEval.heartbeatUnobservedSamples,
      stallEvents: stallEval.incidents,
      maxHeartbeatDelayMs: stallEval.maxHeartbeatDelayMs,
      stalls: gateway.stalls,
      historyWorker: gateway.status().history,
      persistence: gateway.status().persistence,
      appendAck: summarize(gateway.appendLatencies.slice(0, 200000).filter(v => v < 60000)),
      dbProbeCommit: summarize(dbProbe.samples), dbProbeErrors: dbProbe.errors,
      ringLength: gateway.store.events.length,
    };

    // dist 版本戳：主线程会重编译 dist（如 EventSocketWriter 合并写入），每次运行必须记录实际加载的服务构建，
    // 让 mixed/reconnect 等结果可标注"新版/旧版 EventSocketWriter"，新旧对比不混淆。
    const distStamps = {};
    for (const f of ['eventHub.js', 'stateStore.js', 'historyWorkers.js', 'protocol.js', 'historyWorker.js']) {
      try {
        const p = path.join(REPO_ROOT, 'server', 'dist', 'services', f);
        const st = fs.statSync(p);
        distStamps[f] = {mtime: new Date(st.mtimeMs).toISOString(), sha256_16: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16)};
      } catch { distStamps[f] = 'missing'; }
    }
    const aggregate = {
      mode, tag, transport, simultaneousConnections:connected.length, seed: cfg.seed, durationMs: cfg.durationMs, actualRuntimeMs: Math.round(endPerf - startAt),
      plan: {planned: plan.plannedCount, threads: plan.perThread.length, turns: plan.perTurn.length, chunkBytes: cfg.chunk, ratePerThread: cfg.rate, heartbeatMs: cfg.heartbeatMs},
      generation: {
        offered: counters.offered, sent: counters.sent, droppedInjected: counters.dropped, backlog: counters.offered - counters.sent - counters.dropped,
        lagMaxMs: Math.round(counters.lagMax), lagP50Ms: Math.round(summarize(counters.lagSamples).p50 ?? 0), lagP95Ms: Math.round(summarize(counters.lagSamples).p95 ?? 0), lagP99Ms: Math.round(summarize(counters.lagSamples).p99 ?? 0),
        plannedEventsPerSec: Math.round(plan.plannedCount / (cfg.durationMs / 1000)), sentEventsPerSec: Math.round(counters.sent / ((endPerf - startAt) / 1000)),
      },
      e2e: summarize(trackerLedger.e2e),
      trackerLedger: ledgerTotals, perThread: ledgerReport,
      reconnectMerged: mergedReports, reconnectLog,
      http: httpAgg,
      closes: {causes: closeAudit.causes, unexpected: closeAudit.unexpected, byClient: closeAudit.byClient},
      persistence, liveTextMismatches: liveHashMismatches, noProgress, resource,
      watchdogFired, rssExceeded: io.rssExceeded,
      faultTimeline: faultsLog,
      generationEndAtMs: Math.round(generationEndPerf - startAt),
      distStamps,
    };

    // 12) 违规判定
    const violations = [];
    const add = (id, detail) => violations.push({id, detail});
    if (aggregate.generation.backlog !== 0) add('generator-backlog', `offered=${counters.offered} sent=${counters.sent} dropped=${counters.dropped}`);
    if (counters.lagMax > params.thresholds.generatorMaxLagMs) add('generator-lag', `lagMax=${Math.round(counters.lagMax)}ms > ${params.thresholds.generatorMaxLagMs}ms`);
    if (!faults?.expectsFailure) {
      // reconnect 合并校验（live + history 重叠按稳定 eventId/coverage 去重）：回填后仍缺片必须失败。
      // duplicatesAfterBackfill 是台账计到的重叠观测次数（live 已见、history 再回填），属预期重叠，
      // 不是合并视图的重复交付（旧 product-reconnect-120 为 missing=0、dup=4763），故不作失败条件；
      // 缺失按去重后的 coverage 判定。无报告（断言未执行）同样失败，不允许静默放行。
      if (withReconnect && !mergedReports.length) add('reconnect-merged-missing', 'reconnect mode produced no reconnectMerged report');
      for (const report of mergedReports) {
        if (report.missingAfterBackfill > 0) add('reconnect-merged-missing', `${report.client}: missing=${report.missingAfterBackfill} ${JSON.stringify(Object.entries(report.perThread).filter(([, r]) => r.missing > 0).slice(0, 5))}`);
      }
      if (ledgerTotals.missing > 0) add('event-loss', JSON.stringify(Object.entries(ledgerReport).filter(([, r]) => r.missing > 0)));
      if (ledgerTotals.duplicates > 0) add('event-duplicates', `dups=${ledgerTotals.duplicates}`);
      if (ledgerTotals.orderErrors > 0) add('event-order', JSON.stringify(Object.entries(ledgerReport).filter(([, r]) => r.orderErrors > 0)));
      if (persistence.agentMissingIds.length) add('persist-missing', `${persistence.agentMissingIds.length} ids missing from SQLite history (e.g. ${persistence.agentMissingIds[0]})`);
      if (persistence.agentDuplicateIds.length) add('persist-duplicates', String(persistence.agentDuplicateIds.length));
      if (persistence.agentOrderErrors.length) add('persist-order', JSON.stringify(persistence.agentOrderErrors));
      if (persistence.textMismatches.length) add('text-corruption', JSON.stringify(persistence.textMismatches.slice(0, 5)));
      if (liveHashMismatches.length) add('live-text-corruption', JSON.stringify(liveHashMismatches.slice(0, 5)));
      if (persistence.codexWindowProblems.length) add('codex-window-missing', JSON.stringify(persistence.codexWindowProblems));
      if (closeAudit.unexpected.length) add('unexpected-close', JSON.stringify(closeAudit.unexpected));
      if (aggregate.e2e.p95 !== undefined && aggregate.e2e.p95 > params.thresholds.e2eP95Ms) add('e2e-sla', `e2e p95=${aggregate.e2e.p95}ms`);
      for (const [kind, agg] of Object.entries(httpAgg)) {
        if (agg.errors || agg.non200) add('http-error', `${kind}: errors=${agg.errors} non200=${agg.non200}/${agg.count}`);
        const threshold = httpThresholdFor(kind, params.thresholds.httpP95Ms);
        if (kind !== 'stats-cold' && threshold && agg.p95Ms > threshold) add('http-sla', `${kind} p95=${agg.p95Ms}ms > ${threshold}ms`);
      }
      if (dbProbe.errors.length) add('db-probe-error', dbProbe.errors[0]);
      if (resource.persistence && !resource.persistence.ok) add('persistence-write-failure', String(resource.persistence.error));
      // 两路来源已在 stallEval 合并为 incidents：只产出一条违规（带时间/来源/原始延迟值），避免 heartbeat 与循环延迟双报。
      if (stallEval.incidents.length) add('event-loop-stall', JSON.stringify({thresholdMs: params.thresholds.stallFailMs, incidentCount: stallEval.incidents.length, incidents: stallEval.incidents.slice(0, 5)}));
      if (noProgress.length) add('alive-no-progress', JSON.stringify(noProgress.slice(0, 5)));
      if (io.rssExceeded) add('rss-limit', `rss > ${cfg.rssLimitMb}MB`);
      if (watchdogFired) add('watchdog-timeout', 'max runtime exceeded');
      if (aggregate.generation.droppedInjected > 0) add('unexpected-drop', 'drop injected outside negative mode');
      if (resource.historyWorker?.timeouts) add('history-worker-timeout', JSON.stringify(resource.historyWorker));
      // slow client：服务器必须显式 1013 关闭 + backpressure 诊断 + 历史可恢复。
      // 客户端侧可能观察到 1013，也可能因 close 帧排在 8MiB 积压之后而只看到 1006（terminate），
      // 因此以服务器端 EventSocketWriter 的 1013/backpressure 诊断为准。
      if (cfg.slowClient) {
        const slow = clientsByName['slow-client'];
        const closed = (slow?.stats.closes.length ?? 0) > 0;
        if (!closed) add('slow-client-not-closed', 'paused client was never closed');
        if (!(closeAudit.causes.backpressure >= 1)) add('slow-client-no-1013', 'no backpressure(1013) close recorded by server');
        for (const threadId of streamThreads.filter(t => t.startsWith('deepseek-'))) {
          const recovered = new IntegrityLedger(tag, plan.perThread);
          await backfillHistory({base: gateway.base, threadId, ledger: recovered, plan});
          const row = recovered.perClient()[threadId];
          if (!row || row.missing > 0) add('slow-client-history-incomplete', `missing=${row?.missing}`);
        }
      }
      if (cfg.noPong && !(closeAudit.causes.heartbeat_timeout >= 1)) add('heartbeat-timeout-missing', 'no-pong client was not reaped by heartbeat');
    }
    if (faults?.expectsFailure) {
      const detected = {
        drop: persistence.agentMissingIds.length > 0 || ledgerTotals.missing > 0,
        corrupt: persistence.textMismatches.length > 0 || liveHashMismatches.length > 0,
        reorder: ledgerTotals.orderErrors > 0,
        abnormalClose: closeAudit.unexpected.length > 0,
      };
      aggregate.negativeControl = {injected: faults.summary, detected};
      if (Object.values(detected).every(Boolean)) {
        add('negative-control-caught', `判定抓到全部注入故障：${JSON.stringify(detected)}（按设计非零退出）`);
      } else {
        add('negative-control-missed', `判定未能抓到：${JSON.stringify(detected)}`);
        aggregate.negativeControl.result = 'MISSED';
      }
    }
    aggregate.violations = violations;

    // 13) 落盘产物
    fs.writeFileSync(path.join(runDir, 'schedule.csv'), ['threadIdx,seq,at,type,turnIdx,bytes', ...plan.schedule.map(i => `${i.threadIdx},${i.seq},${Math.round(i.at)},${i.kind},${i.turnIdx},${i.bytes}`)].join('\n'));
    fs.writeFileSync(path.join(runDir, 'http.jsonl'), httpRecords.map(r => JSON.stringify(r)).join('\n'));
    fs.writeFileSync(path.join(runDir, 'samples.jsonl'), sampler.samples.map(s => JSON.stringify(s)).join('\n'));
    fs.writeFileSync(path.join(runDir, 'closes.jsonl'), gateway.diagnostics.map(d => JSON.stringify(d)).join('\n'));
    const clientStatsOut = {};
    for (const [name, c] of Object.entries(clientsByName)) {
      const rtt = summarize(c.stats.appRtt);
      clientStatsOut[name] = {...c.stats, appRttSummary: {count: rtt.count ?? 0, p50Ms: rtt.p50, p95Ms: rtt.p95, maxMs: rtt.max}, appRtt: undefined};
    }
    fs.writeFileSync(path.join(runDir, 'clients.json'), JSON.stringify(clientStatsOut, null, 2));
    fs.writeFileSync(path.join(runDir, 'aggregate.json'), JSON.stringify(aggregate, null, 2));
    writeSummaryMd(path.join(runDir, 'summary.md'), {aggregate, params, violations});

    let exitCode;
    if (faults?.expectsFailure) exitCode = aggregate.negativeControl.result === 'MISSED' ? 3 : 1;
    else exitCode = violations.length ? 1 : 0;
    return {exitCode, aggregate};
  } finally {
    try { sampler?.stop(); } catch { /* ignore */ }
    try { http?.stop(); } catch { /* ignore */ }
    try { generator?.stop(); } catch { /* ignore */ }
    for (const client of clients) { try { await client.close(); } catch { /* ignore */ } }
    try { await gateway?.stop(); } catch (error) { console.error('[stress] gateway stop error', error); }
    try { await tempHome.cleanup(); } catch (error) { console.error('[stress] temp cleanup error', error); }
  }
}

// ------------------------------------------------------------------ 负对照故障

function applyFaultPlan({faults, plan}) {
  const deltasByThread = new Map();
  for (const item of plan.schedule) {
    if (item.kind !== 'delta') continue;
    if (!deltasByThread.has(item.threadIdx)) deltasByThread.set(item.threadIdx, []);
    deltasByThread.get(item.threadIdx).push(item);
  }
  const threads = [...deltasByThread.keys()];
  const t0 = threads[0], t1 = threads[1] ?? threads[0];
  const d0 = deltasByThread.get(t0), d1 = deltasByThread.get(t1);
  // 缺片：线程0 第 3 个 delta
  faults.dropIds.add(`${tag}-t${t0}-e${d0[2].seq}`);
  // 错序：线程0 第 5/6 个 delta 交换发布顺序
  faults.reorderByThread.set(t0, new Map([[d0[4].seq, d0[5].seq]]));
  // 正文损坏：线程1 第 2 个 delta
  faults.corruptIds.add(`${tag}-t${t1}-e${d1[1].seq}`);
  faults.summary = {
    drop: `${tag}-t${t0}-e${d0[2].seq}`,
    reorder: `${tag}-t${t0}: e${d0[4].seq}<->e${d0[5].seq}`,
    corrupt: `${tag}-t${t1}-e${d1[1].seq}`,
    abnormalClose: 'victim client (server-side terminate at 60% runtime)',
  };
}

// ------------------------------------------------------------------ reconnect 剧本

async function runReconnectScript({clientsByName, addClient, gateway, plan, trackerLedger, reconnectLog, tag}) {
  const rng = mulberry32(4242);
  const streamIds = plan.perThread.map(t => t.threadId);
  const agents = streamIds.filter(t => t.startsWith('deepseek-'));
  const rc1Ledger = new IntegrityLedger(tag, plan.perThread);
  const rc2Ledger = new IntegrityLedger(tag, plan.perThread);
  const c1 = await addClient({name: 'reconnect-1', ledger: rc1Ledger});
  c1.finalLedger = rc1Ledger; // 仅全量流客户端参与合并覆盖判定
  const c2 = await addClient({name: 'reconnect-2', ledger: rc2Ledger, focus: agents[0] ?? streamIds[0]});
  const stopAt = performance.now() + cfg.durationMs - 9000;
  let focusStop = false;
  // 聚焦切换（前台/后台式）：reconnect-2 每 2s 在两个 agent 线程间切换，覆盖跨 turn snapshot。
  const focusLoop = (async () => {
    let i = 0;
    while (!focusStop && performance.now() < stopAt) {
      if (c2.socket && c2.socket.readyState === 1) await c2.focusOn(agents[i++ % Math.max(1, agents.length)] ?? streamIds[0]);
      await sleep(2000);
    }
  })();
  // 确定性断开计划：交替 断网 terminate / 干净 close(1000)（模拟前后台切换）。
  let step = 0;
  while (performance.now() < stopAt) {
    await sleep(9000 + Math.floor(rng() * 5000));
    for (const client of [c1, c2]) {
      if (performance.now() >= stopAt) break;
      const simulate = step % 2 === 0;
      const closeAt = performance.now();
      if (simulate) client.terminate(); else client.closeInitiated('client-planned');
      const delay = 800 + Math.floor(rng() * 2500);
      await sleep(delay);
      for (const threadId of agents) {
        if (!client.finalLedger) continue; // 聚焦客户端不回填（本就收不全）
        try { await backfillHistory({base: gateway.base, threadId, ledger: client.finalLedger}); } catch (error) { reconnectLog.push({client: client.name, error: String(error)}); }
      }
      const t0 = performance.now();
      try {
        await client.connect();
      } catch (error) { reconnectLog.push({client: client.name, error: `reconnect:${error}`}); continue; }
      reconnectLog.push({client: client.name, at: Math.round(t0), mode: simulate ? 'terminate' : 'clean-close', downtimeMs: Math.round(t0 - closeAt), reconnectOpenMs: Math.round(performance.now() - t0)});
      step++;
    }
  }
  focusStop = true;
  await focusLoop;
}

// ------------------------------------------------------------------ summary.md

function writeSummaryMd(file, {aggregate, params, violations}) {
  const lines = [];
  const g = aggregate.generation;
  lines.push(`# 网关压力测试 ${aggregate.mode} (${aggregate.tag})`);
  lines.push('');
  lines.push(`- 结论：**${violations.length ? `存在 ${violations.length} 项违规` : '通过'}**（退出码 ${violations.length ? '非零' : '0'}）`);
  lines.push(`- 参数：\`${JSON.stringify(params.argv)}\`；seed=${aggregate.seed}；node=${params.node}；git=${params.git.head?.slice(0, 10)} dirty=${params.git.dirtyFiles}`);
  lines.push(`- 计划事件 ${aggregate.plan.planned}（${aggregate.plan.threads} 线程 × ${aggregate.plan.ratePerThread}/s × ${Math.round(aggregate.durationMs / 1000)}s, chunk ${aggregate.plan.chunkBytes}B）；实际运行 ${(aggregate.actualRuntimeMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('## 生成速率（固定时钟计划）');
  lines.push(`- offered=${g.offered} sent=${g.sent} backlog=${g.backlog} injectedDrop=${g.droppedInjected}；planned=${g.plannedEventsPerSec}/s sent=${g.sentEventsPerSec}/s`);
  lines.push(`- 计划落后 lag p50=${g.lagP50Ms}ms p95=${g.lagP95Ms}ms p99=${g.lagP99Ms}ms max=${g.lagMaxMs}ms`);
  lines.push('');
  lines.push('## 事件完整性（tracker 实时台账，按稳定 eventId 去重）');
  lines.push(`- expected=${aggregate.trackerLedger.expected} received=${aggregate.trackerLedger.received} missing=${aggregate.trackerLedger.missing} duplicates=${aggregate.trackerLedger.duplicates} gaps=${aggregate.trackerLedger.gaps} orderErrors=${aggregate.trackerLedger.orderErrors}`);
  lines.push(`- SQLite/历史读取校验：missing=${aggregate.persistence.agentMissingIds.length} dup=${aggregate.persistence.agentDuplicateIds.length} orderErr=${aggregate.persistence.agentOrderErrors.length} textMismatch=${aggregate.persistence.textMismatches.length} codexWindow=${aggregate.persistence.codexWindowProblems.length}`);
  if (aggregate.reconnectMerged?.length) for (const r of aggregate.reconnectMerged) lines.push(`- ${r.client}: 回填后 missing=${r.missingAfterBackfill} dup=${r.duplicatesAfterBackfill}`);
  lines.push(`- 端到端延迟 p50=${aggregate.e2e.p50}ms p95=${aggregate.e2e.p95}ms p99=${aggregate.e2e.p99}ms max=${aggregate.e2e.max}ms`);
  lines.push('');
  lines.push('## HTTP（含夹具详细统计）');
  lines.push('| kind | count | err | non200 | p50 | p95 | p99 | max |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const [kind, r] of Object.entries(aggregate.http)) lines.push(`| ${kind} | ${r.count} | ${r.errors} | ${r.non200} | ${r.p50Ms ?? '-'} | ${r.p95Ms ?? '-'} | ${r.p99Ms ?? '-'} | ${r.maxMs ?? '-'} |`);
  lines.push('');
  lines.push('## 心跳/关闭');
  lines.push(`- 服务端诊断 cause=${JSON.stringify(aggregate.closes.causes)}；unexpected=${JSON.stringify(aggregate.closes.unexpected)}`);
  const loopMaxText = aggregate.resource.loopDelayMaxMs == null ? '无观测' : `${aggregate.resource.loopDelayMaxMs}ms (source=event-loop-delay, at=${aggregate.resource.loopDelayMaxAt ?? '-'}, sampleT=${aggregate.resource.loopDelayMaxSampleTms ?? '-'}ms)`;
  lines.push(`- 事件循环延迟：max=${loopMaxText}；p99Max=${aggregate.resource.loopDelayP99MaxMs == null ? '无观测' : `${aggregate.resource.loopDelayP99MaxMs}ms`}；observed=${aggregate.resource.loopDelayObservedSamples ?? '-'} unobserved=${aggregate.resource.loopDelayUnobservedSamples ?? '-'}；合并长停顿事件=${aggregate.resource.stallEvents?.length ?? 0} 条（门槛 stallFailMs=${params.thresholds.stallFailMs}ms）`);
  lines.push(`- 最大心跳调度延迟 ${aggregate.resource.maxHeartbeatDelayMs == null ? '无观测' : `${aggregate.resource.maxHeartbeatDelayMs}ms`}；stall 记录 ${aggregate.resource.stalls.length} 条`);
  for (const ev of (aggregate.resource.stallEvents ?? []).slice(0, 5)) lines.push(`  - 长停顿 source=${ev.sources.join('+')} delayMs=${ev.delayMs} at=${ev.at ?? '-'} sampleT=${ev.sampleTms ?? '-'}ms`);
  lines.push('');
  lines.push('## 资源与写入');
  lines.push(`- Node 夹具进程 RSS（含客户端与 Worker，不含 Rust 子进程）${aggregate.resource.rssStartMb}→${aggregate.resource.rssEndMb} MiB，发流期峰值 ${aggregate.resource.loadRssMaxMb ?? '无样本'} MiB，全程峰值 ${aggregate.resource.rssMaxMb} MiB；主线程 heap max ${aggregate.resource.heapMaxMb} MiB；activeResources max ${aggregate.resource.activeResourcesMax}`);
  lines.push(`- appendEvent 完成延迟 ack p50/p95/p99=${aggregate.resource.appendAck.p50}/${aggregate.resource.appendAck.p95}/${aggregate.resource.appendAck.p99}ms；DB 同步提交探针 p50/p95/p99/max=${aggregate.resource.dbProbeCommit.p50}/${aggregate.resource.dbProbeCommit.p95}/${aggregate.resource.dbProbeCommit.p99}/${aggregate.resource.dbProbeCommit.max}ms`);
  lines.push(`- history worker=${JSON.stringify(aggregate.resource.historyWorker)}`);
  lines.push(`- persistence.ok=${aggregate.resource.persistence?.ok}${aggregate.resource.persistence?.error ? ` error=${aggregate.resource.persistence.error}` : ''}`);
  lines.push('');
  if (aggregate.negativeControl) {
    lines.push('## 负对照');
    lines.push(`- 注入：${JSON.stringify(aggregate.negativeControl.injected)}`);
    lines.push(`- 检出：${JSON.stringify(aggregate.negativeControl.detected)} → ${aggregate.negativeControl.result ?? 'CAUGHT'}`);
    lines.push('');
  }
  lines.push('## 违规/判定');
  for (const v of violations) lines.push(`- **${v.id}**: ${v.detail}`);
  if (!violations.length) lines.push('- 无');
  lines.push('');
  lines.push('## 边界声明');
  for (const note of params.boundaryNotes) lines.push(`- ${note}`);
  fs.writeFileSync(file, lines.join('\n'));
}

// ------------------------------------------------------------------ 入口
//
// 退出纪律（2026-11-09 纠正后）：
// - 本进程从不调用 process.exit()：工件写完后事件循环自然清空、进程自然退出，
//   这本身就是清理正确性的判据。强制退出会掩盖真实清理失败。
// - getActiveResourcesInfo() 在清理末尾只做一次快照写入 exit-trace.json，仅作事后分类：
//   它同样枚举 unref 的句柄（piped stdio 的 PipeWrap 通常就是 stdout/stderr 管道句柄、
//   未触发的一次性 Timeout 也在内），计数本身不构成泄漏证据。
//   此前把 PipeWrap×2 + Timeout×1 定性为 history worker 泄露是错误归因，已撤回。
// - 自然退出的判定交给独立父进程：`--observe` 用子进程 spawn 运行真实压测，
//   stdout/stderr 原样落 child.stdout.log / child.stderr.log；
//   看到完成标记（[stress] exit= / FATAL）后 30s 内未退出，或全程超过 时长+480s，
//   先 SIGTERM（再 15s SIGKILL），observer.json 记 naturalExit=false，观察父进程退出码 124。
//   worker 残留 / 连接 keep-alive / 驱动自身句柄的区分，依据该真实观察与 exit-trace 快照，不靠猜测。

function runAsObserver(childArgs) {
  const scriptPath = fileURLToPath(import.meta.url);
  const hasOut = childArgs.some(a => a.startsWith('--out='));
  const finalArgs = (hasOut ? childArgs : [...childArgs, `--out=${runDir}`]).filter(a => a !== '--observe');
  const durationMs = num(args.duration, preset.duration) * 1000;
  const workDeadlineMs = durationMs + 480_000; // 生成 + 种子注入/校验/清理宽限；超此仍未见完成标记 = 卡死
  const exitGraceMs = 30_000; // 看到完成标记后允许的自然退出窗口
  const stdoutPath = path.join(runDir, 'child.stdout.log');
  const stderrPath = path.join(runDir, 'child.stderr.log');
  fs.mkdirSync(runDir, {recursive: true});
  const startedAt = Date.now();
  const child = spawn(process.execPath, [scriptPath, ...finalArgs], {stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout.pipe(fs.createWriteStream(stdoutPath));
  child.stderr.pipe(fs.createWriteStream(stderrPath));
  console.log(`[observe] child pid=${child.pid} out=${runDir} workDeadlineMs=${workDeadlineMs}`);
  return new Promise(resolve => {
    let done = false; let deadlineHit = false; let exitMarked = false;
    const observer = {startedAt: new Date(startedAt).toISOString(), childArgs: finalArgs, stdoutPath, stderrPath, exitGraceMs, workDeadlineMs};
    const finish = extra => {
      if (done) return;
      done = true;
      Object.assign(observer, extra, {waitedMs: Date.now() - startedAt, endedAt: new Date().toISOString()});
      try { fs.writeFileSync(path.join(runDir, 'observer.json'), JSON.stringify(observer, null, 2)); } catch (e) { console.error('[observe] write observer.json failed', e); }
      console.log(`[observe] ${JSON.stringify(observer)}`);
      resolve();
    };
    const killAfterGrace = reason => {
      deadlineHit = true;
      console.error(`[observe] ${reason} — SIGTERM pid=${child.pid}`);
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      const killTimer = setTimeout(() => {
        console.error('[observe] 15s after SIGTERM still alive — SIGKILL');
        try { child.kill('SIGKILL'); } catch { /* gone */ }
      }, 15_000);
      killTimer.unref?.();
    };
    const workTimer = setTimeout(() => killAfterGrace(`work deadline ${workDeadlineMs}ms passed without completion marker`), workDeadlineMs);
    const detectMarker = chunk => {
      if (exitMarked) return;
      const text = String(chunk);
      if (text.includes('[stress] exit=') || text.includes('[stress] FATAL')) {
        exitMarked = true;
        clearTimeout(workTimer);
        const grace = setTimeout(() => killAfterGrace(`completion marker seen but child still alive ${exitGraceMs}ms later`), exitGraceMs);
        grace.unref?.();
      }
    };
    child.stdout.on('data', detectMarker);
    child.stderr.on('data', detectMarker);
    child.once('exit', (code, signal) => {
      clearTimeout(workTimer);
      const naturalExit = !deadlineHit;
      process.exitCode = naturalExit && typeof code === 'number' ? code : 124;
      finish({naturalExit, exitCode: code, signal, exitMarked, passThroughCode: process.exitCode});
    });
    child.once('error', error => {
      clearTimeout(workTimer);
      process.exitCode = 124;
      finish({naturalExit: false, error: String(error)});
    });
  });
}

if (args.observe) {
  await runAsObserver(process.argv.slice(2));
} else {
  try {
    let result;
    if (mode === 'negative') {
      const faults = {dropIds: new Set(), corruptIds: new Set(), reorderByThread: new Map(), expectsFailure: true, summary: null};
      result = await runStreamed({withReconnect: false, faults});
    } else if (mode === 'reconnect') {
      result = await runStreamed({withReconnect: true});
    } else {
      result = await runStreamed({withReconnect: false});
    }
    console.log(`[stress] exit=${result.exitCode} violations=${result.aggregate.violations.length}`);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error('[stress] FATAL', error);
    try { fs.writeFileSync(path.join(runDir, 'fatal.txt'), `${new Date().toISOString()}\n${String(error?.stack || error)}`); } catch { /* ignore */ }
    process.exitCode = 2;
  }
  // 清理末尾资源快照（仅分类信息；不据此定性，也不据此强退，见文件头“退出纪律”）。
  // beforeExit 在事件循环真正清空时触发：exit-trace.json 出现 naturalDrainAt = 清理后自然退出成功。
  const exitTrace = {
    cleanupEndAt: new Date().toISOString(),
    exitCodeSetByRun: process.exitCode ?? null,
    resourceKindsAtCleanupEnd: (() => { const c = {}; for (const k of process.getActiveResourcesInfo()) c[k] = (c[k] ?? 0) + 1; return c; })(),
  };
  try { fs.writeFileSync(path.join(runDir, 'exit-trace.json'), JSON.stringify(exitTrace, null, 2)); } catch { /* runDir 不可写则放弃追踪 */ }
  process.on('beforeExit', () => {
    try { fs.writeFileSync(path.join(runDir, 'exit-trace.json'), JSON.stringify({...exitTrace, naturalDrainAt: new Date().toISOString()}, null, 2)); } catch { /* ignore */ }
  });
  // 诊断观察器（全部 unref，绝不自身续命）：每 2s 快照 _getActiveHandles 明细写 exit-trace.json。
  // Timeout 附带 _onTimeout 回调源码片段与 msecs/expiry，可精确归因到发起方（驱动/undici/服务），
  // 避免再靠 PipeWrap/Timeout 计数猜。事件循环清空后进程自然退出，观察器随循环消亡。
  let pollCount = 0;
  const poller = setInterval(() => {
    try {
      const handles = (process._getActiveHandles?.() ?? []).map(h => {
        const info = {ctor: h?.constructor?.name ?? typeof h};
        try { info.ref = typeof h?.hasRef === 'function' ? h.hasRef() : null; } catch { info.ref = null; }
        if (h?.fd !== undefined) info.fd = h.fd;
        if (h?._host) info.host = h._host;
        if (h?._port) info.port = h._port;
        if (info.ctor === 'Timeout') {
          info.msecs = h.msecs ?? null;
          info.expiryInMs = typeof h.expiry === 'number' ? Math.round(h.expiry - performance.timeOrigin - performance.now()) : null;
          info.cb = String(h._onTimeout?.name || (h._onTimeout ? String(h._onTimeout) : 'unknown')).slice(0, 200).replace(/\s+/g, ' ');
          if (h._onTimeout) { const m = String(h._onTimeout).match(/\[Function(?::? )?([^\]]+)\]/); if (m) info.cb = m[1]; }
        }
        return info;
      });
      const requests = (process._getActiveRequests?.() ?? []).map(r => r?.constructor?.name ?? typeof r);
      fs.writeFileSync(path.join(runDir, 'exit-trace.json'), JSON.stringify({...exitTrace, pollAt: new Date().toISOString(), pollCount, handles, requests}, null, 2));
    } catch { /* 诊断失败不影响运行 */ }
    if (++pollCount >= 45) clearInterval(poller);
  }, 2000);
  poller.unref?.();
  // 此处不调用 process.exit()：进程随事件循环清空自然退出，判定权在 --observe 父进程。
}
