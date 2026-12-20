/**
 * gateway-stress-fixture.mjs — 网关流式压力测试（DSH 侧）夹具与测量库。
 *
 * 生产边界声明（报告必须引用本节，避免把夹具当作生产结论）：
 * 1. 本文件不是生产代码。它加载 server/dist 下编译后的【真实】生产服务：
 *    StateStore（node:sqlite WAL 持久化 + 事件批事务）、EventHub（WebSocket 分发、
 *    心跳、1013 背压关闭、连接诊断）、historyWorkers（独立 worker 线程历史读取）、
 *    ParsedEventHistory / CodexLiveHistory（磁盘历史窗口与解析缓存）。
 * 2. HTTP 层是本文件手写的薄测试宿主：/api/threads、/api/threads/:id/events、
 *    /api/approvals 复用真实 store 方法；/ws 升级、token 校验、connection.ping、
 *    thread.focus 复刻 index.ts 的处理语义，但不加载 SessionManager/CLI/云会话，
 *    因此这不是完整生产网关 E2E。
 * 3. 生产 /api/usage 依赖 UsageReader + CodexAppServerClient，真实“详细统计”路由在
 *    components/local-console（harness-analytics/server.mjs，独立 local-console 数据库）。
 *    services 模式调用 HarnessAnalytics.activity 和 SessionTokenLedger.combineAsync，
 *    使用隔离的合成索引和父子账本，不涉及用户目录或真实 HTTP 控制器。
 *    默认在同一 state.sqlite 上实现【等价形状】的读取（全表 JSON 解析、无索引筛选、
 *    分页聚合）来模拟负载形态；其中详细统计的全表扫描与用量聚合在【独立 worker 线程】
 *    执行，复刻真实独立统计服务进程的隔离边界与生产用量读取的异步/卸载形态（生产
 *    /api/usage 为异步文件读取+缓存+部分 Rust 卸载，不在网关主线程同步全表扫描），
 *    两类扫描均不占用网关主线程；
 *    真实统计 HTTP 路由的 P95 需要主线程另行实测，此处不作证据。
 * 4. 所有负载数据由固定 seed 的 PRNG 生成，不发送任何真实模型请求。
 * 5. store.appendEvent 上包了一层仅计时的 wrapper（记录每事件落库完成延迟），
 *    属于测量插桩，不改变行为；报告中标注。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {performance, monitorEventLoopDelay} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {WebSocket, WebSocketServer} from 'ws';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';

// ---------------------------------------------------------------- 统计 worker 入口
// 独立统计服务的等价隔离：详细统计全表扫描在本 worker 线程执行（自有只读连接、
// 逐行 JSON.parse、无索引筛选、分页切片，与原主线程实现逐字一致），主线程只转发参数
// 并等待结果。本文件其余部分仅为函数/类定义，worker 加载时不会启动夹具网关。
if (!isMainThread && workerData.activity) {
  const {HarnessAnalytics} = await import('../../components/local-console/src/harness-analytics.mjs');
  const {home, rows} = workerData.activity;
  const analytics = new HarnessAnalytics(home, {home, environment: {}});
  // Build the production index once, outside the timed region. All ranges
  // include the same calls; changing the lower bound exercises cold aggregation.
  const dir = path.join(home, '.pi', 'agent', 'sessions');
  fs.mkdirSync(dir, {recursive: true});
  const fd = fs.openSync(path.join(dir, 'stress.jsonl'), 'w');
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - 1);
  try {
    for (let i = 0; i < rows; i++) {
      const call = {type: 'toolCall', id: String(i), name: i % 2 ? 'read' : 'bash'};
      fs.writeSync(fd, JSON.stringify({type:'message', sessionId:'pi-' + i % workerData.activity.children,
        timestamp:day.getTime() + i % 3600000, message:{role:'assistant', content:[call]}}) + '\n');
    }
  } finally { fs.closeSync(fd); }
  await analytics.scan('pi');
  const date = d => [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
  parentPort.on('message', async ({id, offset}) => {
    try {
      const from = new Date(day);
      from.setDate(from.getDate() - offset);
      const result = await analytics.activity('pi', 'custom', {from:date(from), to:date(day)});
      if (result.totals.toolCalls !== rows || result.totals.reads !== Math.floor(rows/2)) {
        throw Error('unexpected activity totals: ' + JSON.stringify(result.totals));
      }
      parentPort.postMessage({id, result});
    } catch (error) { parentPort.postMessage({id, error:String(error)}); }
  });
  parentPort.postMessage({ready:true});
} else if (!isMainThread) {
  const workerDb = new DatabaseSync(workerData.dbPath, {readOnly: true});
  workerDb.exec('PRAGMA busy_timeout=2000');
  parentPort.on('message', message => {
    const {id} = message;
    try {
      if (message.kind === 'usage') {
        // 用量聚合（原主线程 SQL 逐字保留）：json_extract 全表聚合，无索引。
        const rows = workerDb.prepare(
          "SELECT json_extract(payload,'$.model') model, COUNT(*) n, SUM(json_extract(payload,'$.usage.total')) tokens FROM agent_history WHERE json_extract(payload,'$.createdAt')>=? GROUP BY model",
        ).all(message.since);
        parentPort.postMessage({id, result: {source: 'fixture-sql-aggregate', rows}});
        return;
      }
      const {limit, offset, model, day} = message;
      const parsed = [];
      let scanned = 0;
      for (const row of workerDb.prepare('SELECT payload FROM agent_history').iterate()) {
        scanned++;
        const event = JSON.parse(row.payload); // 无索引筛选 → 全表逐行解析（问题形状复现）
        if (model && event.model !== model) continue;
        if (day && !(event.createdAt || '').startsWith(day)) continue;
        parsed.push(event);
      }
      parentPort.postMessage({id, result: {scanned, matched: parsed.length, rows: parsed.slice(offset, offset + limit)}});
    } catch (error) {
      parentPort.postMessage({id, error: String(error?.message || error)});
    }
  });
}

// ---------------------------------------------------------------- 基础工具

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(sortedValues, q) {
  if (!sortedValues.length) return null;
  const pos = (sortedValues.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? sortedValues[lo] : sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
}

export function summarize(values) {
  const arr = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!arr.length) return {count: 0};
  return {
    count: arr.length, min: round(arr, 0), p50: round(arr, 0.5), p95: round(arr, 0.95),
    p99: round(arr, 0.99), max: arr[arr.length - 1],
  };
}
const round = (arr, q) => Math.round(percentile(arr, q) * 1000) / 1000;

export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ------------------------------------------------------- 真实服务加载与隔离

/**
 * 设置隔离环境并加载 server/dist 中的真实服务模块。
 * 必须在任何 stateStore.js 首次 import 之前设置 CODEX_MOBILE_CONTROL_HOME：
 * 该模块在加载时就用 appHome() 计算 sqlitePath（server/src/services/stateStore.ts:16）。
 */
export async function loadRealServices({home, heartbeatMs}) {
  process.env.CODEX_MOBILE_CONTROL_HOME = home;
  if (heartbeatMs) process.env.CODEX_MOBILE_CONTROL_WS_HEARTBEAT_MS = String(heartbeatMs);
  // eventHub 在模块加载时读取 heartbeat env（server/src/services/eventHub.ts:11）。
  const stateStoreModule = await import('../dist/services/stateStore.js');
  const eventHubModule = await import('../dist/services/eventHub.js');
  const historyWorkersModule = await import('../dist/services/historyWorkers.js');
  const protocolModule = await import('../dist/protocol.js');
  return {stateStoreModule, eventHubModule, historyWorkersModule, protocolModule};
}

export function makeTempHome(prefix = 'gwstress-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    async cleanup() {
      await sleep(500); // 让 WAL/文件句柄释放（Windows 上文件锁更严格）
      for (let attempt = 0; attempt < 12; attempt++) {
        try { fs.rmSync(dir, {recursive: true, force: true}); return; }
        catch { await sleep(1000); }
      }
      // 保留最后一个错误现场但不抛出：清理失败不能掩盖测试结论。
      console.error(`fixture: failed to remove temp home ${dir}`);
    },
  };
}

// ------------------------------------------------------------ 种子数据注入

/**
 * 直接把历史语料写入 state.sqlite（threads / codex_live_events / agent_history）。
 * 必须在第一次 StateStore.load() 建好 schema 后、以“关闭→注入→重新打开”的方式使用，
 * 这样 store.threads / events 走真实的 loadSqliteState() 路径。
 *
 * 每对种子线程写入两张真实历史表，模拟“历史会话 1k/10k/50k + 递增请求记录”：
 *  - seedhist-XXXX        → codex_live_events（threadAgent()='codex' 路径）
 *  - deepseek-seedhist-* → agent_history（外部 CLI 线程路径）
 * payload 带 model/usage/createdAt，供夹具统计/用量读取做 JSON 解析负载；字段是合成的。
 */
export function seedHistory(home, {threadPairs = 500, eventsPerThread = 8, chunkBytes = 256, seed = 7, models = ['gpt-5', 'gpt-5-mini', 'deepseek-chat']}) {
  const file = path.join(home, 'state.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  const rng = mulberry32(seed);
  const t0 = Date.UTC(2026, 10, 1); // 2026-11-01，固定基准，便于日期过滤
  const insertThread = db.prepare('INSERT OR REPLACE INTO threads(id,project_path,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?)');
  const insertCodex = db.prepare('INSERT OR IGNORE INTO codex_live_events(event_key,thread_id,type,payload) VALUES (?,?,?,?)');
  const insertAgent = db.prepare('INSERT OR IGNORE INTO agent_history(event_key,thread_id,payload) VALUES (?,?,?)'); // agent_history 无 type 列（schema stateStore.ts:875）
  const started = performance.now();
  let rows = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < threadPairs; i++) {
      const iso = new Date(t0 + Math.floor(rng() * 7 * 86400000)).toISOString();
      const ids = [`seedhist-${String(i).padStart(6, '0')}`, `deepseek-seedhist-${String(i).padStart(6, '0')}`];
      for (const threadId of ids) {
        insertThread.run(threadId, 'F:/stress/fixture-project', `种子会话 ${i}`, 'completed', iso, iso);
        const model = models[i % models.length];
        for (let e = 0; e < eventsPerThread; e++) {
          const type = e === 0 ? 'user.message' : e === eventsPerThread - 1 ? 'turn.completed' : 'message.delta';
          const payload = JSON.stringify({
            type, threadId, turnId: `${threadId}-turn0`, itemId: `${threadId}-item0`,
            eventId: `seed-${threadId}-e${e}`, createdAt: iso,
            text: type === 'turn.completed' ? undefined : randomText(rng, chunkBytes),
            model, usage: {input: 100 + e, output: 50 + e, total: 150 + 2 * e},
            status: type === 'turn.completed' ? 'completed' : undefined,
          });
          if (threadId.startsWith('deepseek-')) insertAgent.run(`seed-${threadId}-e${e}`, threadId, payload);
          else insertCodex.run(`seed-${threadId}-e${e}`, threadId, type, payload);
          rows++;
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
  db.close();
  return {threadPairs, rows, ms: Math.round(performance.now() - started)};
}

export function randomText(rng, bytes) {
  // 生成近似 ASCII 的稳定文本，长度精确 bytes，便于逐字节比对正文。
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ,.;:()';
  let out = '';
  for (let i = 0; i < bytes; i++) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

// -------------------------------------------------------------- 事件计划器

/**
 * 固定时钟计划器：在构建时把整段运行的每个事件排到绝对毫秒时刻（performance 时基）。
 * 输出：
 *  - schedule: [{at, threadIdx, seq, turnIdx, kind, bytes}]（kind: user|delta|toolout|complete|turnstart）
 *  - perTurn:  每 turn 的 {turnId, itemId, firstSeq, lastSeq, textHash, textBytes}
 *  - perThread:每线程 {threadId, eventIdPrefix, seqCount}
 * eventId = `${tag}-t${threadIdx}-e${seq}`；客户端用该后缀做顺序/缺片/去重判定。
 * 正文文本不落盘：发布与校验双方都按线程独立 PRNG 重新生成，只保存滚动 SHA-256。
 */
export function buildEventPlan({tag, streamThreads, startAt, durationMs, ratePerThread, chunkBytes, turnDeltas}) {
  const schedule = [];
  const perThread = [];
  const perTurn = [];
  for (let ti = 0; ti < streamThreads.length; ti++) {
    const threadId = streamThreads[ti];
    const rng = mulberry32(hashSeed(`${tag}|${threadId}`));
    // 交错启动，避免同一毫秒齐射。
    let cursor = startAt + Math.floor((ti * 977) % Math.max(1000, 10000 / Math.max(1, streamThreads.length)));
    const stepMs = 1000 / ratePerThread;
    let seq = 0, turnIdx = 0, seqCount = 0;
    let textHash = crypto.createHash('sha256');
    let textBytes = 0, firstSeq = 0, lastSeq = 0;
    const endAt = startAt + durationMs;
    const openTurn = () => {
      push('turnstart', 0);
      push('user', chunkBytes);
      textHash = crypto.createHash('sha256');
      textBytes = 0; firstSeq = seq - 1;
    };
    const closeTurn = () => {
      perTurn.push({
        threadId, threadIdx: ti, turnIdx,
        turnId: `${tag}-t${ti}-turn${turnIdx}`, itemId: `${tag}-t${ti}-item${turnIdx}`,
        firstSeq, lastSeq, textHash: textHash.digest('hex'), textBytes,
      });
      turnIdx++;
    };
    function push(kind, bytes) {
      schedule.push({at: cursor, threadIdx: ti, seq, turnIdx, kind, bytes});
      seq++; seqCount++;
      cursor += stepMs;
    }
    let inTurn = false, deltaRun = 0;
    while (cursor < endAt) {
      if (!inTurn) { openTurn(); inTurn = true; deltaRun = 0; continue; }
      if (deltaRun < turnDeltas) {
        const text = randomText(rng, chunkBytes);
        textHash.update(text); textBytes += Buffer.byteLength(text);
        push('delta', chunkBytes); deltaRun++; continue;
      }
      push('toolout', chunkBytes);
      push('complete', 0);
      lastSeq = seq - 1;
      closeTurn();
      inTurn = false;
    }
    if (inTurn) {
      // 截断处补齐闭合事件，保证终态可校验（最后一个 turn 可能较短）。
      push('complete', 0);
      lastSeq = seq - 1;
      closeTurn();
    }
    perThread.push({threadId, threadIdx: ti, eventIdPrefix: `${tag}-t${ti}`, seqCount});
  }
  schedule.sort((a, b) => a.at - b.at || a.threadIdx - b.threadIdx || a.seq - b.seq);
  return {schedule, perThread, perTurn, plannedCount: schedule.length, durationMs};
}

export function hashSeed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * 发布端与计划端共用：每线程一个 PRNG，按计划顺序为每个 delta 事件恰好消耗一次
 * randomText。发布器按 schedule 顺序发布，因此每线程维护自己的 rng 即可重放出
 * 与建计划时逐字节一致的正文，无需保存全量文本。
 */
export function createThreadPublisherRng(tag, threadId) {
  return mulberry32(hashSeed(`${tag}|${threadId}`));
}

// ------------------------------------------------------------------ 完整性台账

/**
 * 按 eventId 后缀 `-e<seq>` 判定每线程序列的连续性/重复/错序，按 turn 滚动哈希正文。
 * 只统计属于计划（id 带 tag 前缀）的事件，seed 与 replay 噪声自动忽略。
 */
export class IntegrityLedger {
  constructor(tag, threads) {
    this.tag = tag;
    this.threads = new Map(threads.map(t => [t.threadId, t]));
    this.state = new Map(); // threadId → {last, dup, seen, gap, orderErr, hashes, count, lastEventAt}
    this.unknownIds = 0;
    this.e2e = []; // 每事件端到端毫秒（发布 createdAt → 客户端收到 Date.now），封顶 30 万
  }
  observe(event, receivedAtMs) {
    const id = event.eventId;
    if (typeof id !== 'string' || !id.startsWith(`${this.tag}-`)) return;
    const m = id.match(/^(.*)-e(\d+)$/);
    if (!m) { this.unknownIds++; return; }
    const st = this.state.get(event.threadId) ?? {last: -1, dup: new Set(), seen: new Set(), gap: 0, orderErr: 0, count: 0, hashes: new Map(), lastEventAt: receivedAtMs};
    this.state.set(event.threadId, st);
    st.lastEventAt = receivedAtMs;
    if (event.createdAt && this.e2e.length < 300000) {
      const at = Date.parse(event.createdAt);
      if (at > 0) this.e2e.push(Date.now() - at);
    }
    const seq = Number(m[2]);
    st.count++;
    if (st.seen.has(id)) { st.dup.add(id); return; }
    st.seen.add(id);
    if (seq > st.last + 1) st.gap += seq - st.last - 1;
    if (seq < st.last) st.orderErr++;
    st.last = Math.max(st.last, seq);
    if (event.type === 'message.delta' && typeof event.turnId === 'string') {
      const h = st.hashes.get(event.turnId) ?? {hash: crypto.createHash('sha256'), bytes: 0};
      h.hash.update(String(event.text ?? '')); h.bytes += Buffer.byteLength(String(event.text ?? ''));
      st.hashes.set(event.turnId, h);
    }
  }
  perClient() {
    const out = {};
    for (const [threadId, st] of this.state) {
      const thread = this.threads.get(threadId);
      const expected = thread?.seqCount ?? 0;
      out[threadId] = {
        received: st.count, expected, missing: Math.max(0, expected - (st.coverage?.size ?? st.seen.size)),
        ...(st.coverage ? {coveredAfterReplay:st.coverage.size} : {}),
        duplicates: st.dup.size, gaps: st.gap, orderErrors: st.orderErr,
        lastSeq: st.last, lastEventAt: st.lastEventAt,
      };
    }
    return out;
  }
}

// -------------------------------------------------------------------- 压测客户端

/**
 * 真实 ws 客户端。可选：聚焦订阅（streamThread）、autoPong 关闭（触发心跳超时）、
 * 暂停读取（制造服务器端 1013 背压）、应用层 connection.ping RTT。
 */
export class StressClient {
  constructor({base, token, name, ledger = null, focus = null, autoPong = true, appPingMs = 0, deferDetails = false}) {
    this.base = base; this.token = token; this.name = name;
    this.ledger = ledger; this.focus = focus; this.autoPong = autoPong;
    this.appPingMs = appPingMs; this.deferDetails = deferDetails;
    this.stats = {
      name, connects: 0, opens: 0, firstEventMs: null, lastEventAt: 0,
      appPingSent: 0, appRtt: [], wsPongCount: 0, events: 0,
      closes: [], // {code, reason, initiated, atMs, connectMs}
      errors: [],
    };
    this.socket = null; this._closed = false; this._pingTimer = null;
    this._pendingAppPings = new Map();
    this._focusWaiters = new Map();
  }
  url() {
    const q = new URLSearchParams({token: this.token});
    if (this.focus) q.set('streamThread', this.focus);
    if (this.deferDetails) q.set('activityDetails', 'deferred');
    q.set('x-stress-id', this.name); // 仅用于把服务器端 socket 映射回压测客户端名，生产会忽略未知参数
    return `${this.base}/ws?${q}`;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.stats.connects++;
      const t0 = performance.now();
      const socket = new WebSocket(this.url(), {autoPong: this.autoPong, maxPayload: 32 * 1024 * 1024});
      this.socket = socket;
      const timer = setTimeout(() => { socket.terminate(); reject(new Error(`${this.name}: connect timeout`)); }, 15000);
      timer.unref?.(); // pending socket 自身有 ref 句柄撑着事件循环，abort 定时器不该成为进程存续原因
      const failedHandshake = error => {
        clearTimeout(timer);
        reject(new Error(`${this.name}: ${error.message}`));
      };
      socket.once('error', failedHandshake);
      socket.once('open', () => {
        socket.off('error', failedHandshake);
        clearTimeout(timer);
        this.stats.opens++;
        this.stats.lastOpenMs = performance.now() - t0;
        if (this.appPingMs) {
          this._pingTimer = setInterval(() => {
            const id = `${this.name}-p${this.stats.appPingSent}`;
            this._pendingAppPings.set(id, performance.now());
            this.stats.appPingSent++;
            try { socket.send(JSON.stringify({type: 'connection.ping', requestId: id})); } catch { /* closing */ }
          }, this.appPingMs);
          this._pingTimer.unref?.();
        }
        resolve();
      });
      socket.on('pong', () => { this.stats.wsPongCount++; });
      socket.on('message', raw => {
        const now = performance.now();
        let event;
        try { event = JSON.parse(raw.toString()); } catch { this.stats.errors.push('bad-json'); return; }
        if (event.type === 'connection.pong') {
          const sent = this._pendingAppPings.get(event.requestId);
          if (sent !== undefined) { this.stats.appRtt.push(now - sent); this._pendingAppPings.delete(event.requestId); }
          return;
        }
        if (event.type === 'thread.focused') {
          const waiter = this._focusWaiters.get(event.requestId);
          if (waiter) { this._focusWaiters.delete(event.requestId); waiter(true); }
          return;
        }
        if (event.replayed) { if (this.ledger) this.ledger.observe(event, now); }
        else if (this.ledger) this.ledger.observe(event, now);
        if (event.type !== 'connected') {
          if (this.stats.firstEventMs === null) this.stats.firstEventMs = now;
          this.stats.lastEventAt = now; this.stats.events++;
        }
      });
      socket.on('error', error => this.stats.errors.push(String(error?.code || error?.message || 'ws-error')));
      socket.on('close', (code, reason) => {
        if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
        this.stats.closes.push({
          code, reason: String(reason || ''), initiated: this._closingBy ?? 'server-or-peer',
          atMs: performance.now(), connectMs: this.stats.lastOpenMs ?? null,
        });
        this._closingBy = null;
      });
    });
  }
  closeInitiated(kind = 'client-planned', code = 1000) {
    this._closingBy = kind;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) this.socket.close(code, 'stress-planned');
    else if (this.socket) { this.socket.terminate(); }
  }
  terminate() { this._closingBy = 'client-terminate-simulated-network-loss'; this.socket?.terminate(); }
  /** 真实 socket 暂停读取：内核接收缓冲填满后服务器 bufferedAmount 增长 → 1013 背压关闭。 */
  pauseReads() { this.socket?._socket?.pause(); this.stats.pausedAtMs = performance.now(); }
  resumeReads() { this.socket?._socket?.resume(); }
  focusOn(threadId, requestId = `focus-${threadId}-${Math.random().toString(36).slice(2, 10)}`) {
    return new Promise(resolve => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return resolve(false);
      this._focusWaiters.set(requestId, resolve);
      this.socket.send(JSON.stringify({type: 'thread.focus', threadId, requestId}));
      setTimeout(() => { if (this._focusWaiters.delete(requestId)) resolve(false); }, 5000).unref?.();
    });
  }
  async close() {
    this._closingBy = 'client-teardown';
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      await new Promise(resolve => { this.socket.once('close', resolve); this.socket.close(1000, 'teardown'); setTimeout(resolve, 1500).unref?.(); });
    }
    this.socket?.terminate();
  }
}

// ---------------------------------------------------------------- HTTP 负载与采样

export class HttpLoadRunner {
  /** routes: [{kind, build():url, everyMs, coldKey?:fn}] 固定周期计划 + 每次采样。 */
  constructor({base, token, routes, collector, timeoutMs = 15000}) {
    this.base = base; this.token = token; this.routes = routes;
    this.collector = collector; this.timeoutMs = timeoutMs;
    this.inflight = 0; this.timers = []; this.deadline = Infinity;
  }
  start(deadlineMs) {
    this.deadline = performance.now() + deadlineMs;
    for (const route of this.routes) {
      const tick = async () => {
        if (performance.now() > this.deadline) return;
        const started = performance.now();
        this.inflight++;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
        timer.unref?.(); // 同上：在途 fetch 由 socket 句柄撑着；abort 兜底定时器 unref，避免驱动侧 keep-alive 类滞留
        let record = {kind: route.kind, t: Math.round(started), status: 0, ms: null, bytes: 0, error: null};
        try {
          const response = await fetch(route.build(this.base), {headers: {authorization: `Bearer ${this.token}`}, signal: ctrl.signal});
          const body = await response.arrayBuffer();
          record.status = response.status; record.bytes = body.byteLength;
          if (route.expect && response.status === 200) {
            // “HTTP 成功但正文不完整”显式判定：JSON 可解析但缺关键字段。
            try {
              const parsed = JSON.parse(Buffer.from(body).toString('utf8'));
              const missing = route.expect.filter(key => parsed?.[key] === undefined);
              if (missing.length) record.error = `body-incomplete:${missing.join(',')}`;
            } catch { record.error = 'body-incomplete:not-json'; }
          }
        } catch (error) {
          record.error = error?.name === 'AbortError' ? 'timeout' : String(error?.cause?.code || error?.message || error);
        } finally {
          clearTimeout(timer);
          this.inflight--;
          record.ms = Math.round((performance.now() - started) * 100) / 100;
          this.collector.push(record);
        }
      };
      const interval = setInterval(() => { void tick(); }, route.everyMs);
      interval.unref?.();
      this.timers.push(interval);
      void tick();
    }
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; }
}

export class ResourceSampler {
  constructor({hub, store, workers, intervalMs = 1000, extra = () => ({})}) {
    this.hub = hub; this.store = store; this.workers = workers;
    this.intervalMs = intervalMs;
    this.samples = [];
    this.extra = extra;
    this.hist = monitorEventLoopDelay({resolution: 10});
    this.cpu = process.cpuUsage();
    this.elu = performance.eventLoopUtilization();
    this.timer = null;
  }
  start() {
    this.hist.enable();
    this.timer = setInterval(() => {
      const now = performance.now();
      const cpu = process.cpuUsage(this.cpu); this.cpu = process.cpuUsage();
      const elu = performance.eventLoopUtilization(this.elu); this.elu = performance.eventLoopUtilization();
      const mem = process.memoryUsage();
      const sample = {
        t: Math.round(now),
        at: new Date().toISOString(),
        rssMb: Math.round(mem.rss / 1048576 * 10) / 10, heapMb: Math.round(mem.heapUsed / 1048576 * 10) / 10,
        externalMb: Math.round(mem.external / 1048576 * 10) / 10,
        arrayBuffersMb: Math.round(mem.arrayBuffers / 1048576 * 10) / 10,
        cpuUserMs: Math.round(cpu.user / 1000), cpuSysMs: Math.round(cpu.system / 1000),
        eluUtil: Math.round(elu.utilization * 1000) / 1000,
        // monitorEventLoopDelay 百分位/max 单位为纳秒：ms = ns/1e6。
        // 修正记录（2026-11-09）：此前写成 /1e5/1000（即 ns/1e8），事件循环延迟低报 100 倍，
        // 修复前所有 runs/ 里 loopDelay*/eventLoop 指标无效，以修复后数据为准。
        loopDelayP50Ms: Math.round(this.hist.percentile(50) / 1e3) / 1000,
        loopDelayP99Ms: Math.round(this.hist.percentile(99) / 1e3) / 1000,
        loopDelayMaxMs: Math.round(this.hist.max / 1e3) / 1000,
        // 本区间 histogram 的观测条数：0 = 无观测（此时上面的 percentile/max 是空直方图哨兵值），
        // >0 = 实测（实测 0 与无观测靠此字段区分，见 evaluateEventLoopStalls）。
        loopDelayCount: typeof this.hist.count === 'number' && Number.isFinite(this.hist.count) ? this.hist.count : null,
      };
      this.hist.reset();
      if (this.hub) sample.hub = this.hub.performanceStatus();
      if (this.hub?.persistenceStatus) sample.persistence = this.hub.persistenceStatus();
      if (this.workers) sample.history = this.workers.historyWorkerStatus();
      try { sample.activeResources = process.getActiveResourcesInfo().length; } catch { /* older node */ }
      Object.assign(sample, this.extra());
      this.samples.push(sample);
    }, this.intervalMs);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.hist.disable(); }
}

/**
 * 长停顿统一判定：合并 ResourceSampler 的 monitorEventLoopDelay 与
 * EventHub heartbeat stall 两路来源（此前 strict 只看 heartbeat stall，
 * 25s 心跳周期内的短 block 完全测不到，例如 loopDelayMaxMs=2774.532ms、
 * heartbeatDelayMs 最大仅 454ms、stalls=[] 的样本）。
 *
 * - 阈值 stallFailMs 与既有 heartbeat 判定一致（>= 门槛即超长事件循环），
 *   单位 ms；loopDelay*Ms 保留 ResourceSampler 原始值/单位（仅时间/来源为新增字段）。
 * - 无观测与实测 0 严格区分：新样本用 loopDelayCount（>0 实测、0 无观测）；
 *   旧样本无该字段时，空直方图的哨兵形状（max=0 且 p50/p99<1ms，源于
 *   percentile 空返回 511ns→0.001ms）判为无观测。无观测样本不参与
 *   loopDelayMax/P99 最大值计算，更不判为卡顿；全体无观测时最大值返回 null。
 * - 两路命中同一物理卡顿时只产出一个合并 incident（sources 同时含
 *   event-loop-delay 与 heartbeat；loop 区间按相邻采样时刻界定，heartbeat
 *   的 at 落入该区间、或在区间末尾一个采样间隔内被观测到时合并），
 *   调用方据此把两个来源合并成一条 event-loop-stall 违规，避免重复判定。
 * - heartbeat 侧只认 stalls 回调记录（delayMs>=门槛的真实心跳迟到事件）；
 *   采样里的 hub.heartbeatDelayMs 是'最近一次心跳延迟'的重复保持值，
 *   只用于 maxHeartbeatDelayMs 汇总，不逐样本当独立 incident。
 */
export function evaluateEventLoopStalls({samples = [], stalls = [], stallFailMs, sampleIntervalMs = null, timeOriginMs = null} = {}) {
  const finite = v => typeof v === 'number' && Number.isFinite(v);
  const threshold = finite(stallFailMs) ? stallFailMs : null;
  const wallMsOf = s => {
    if (typeof s?.at === 'string' && Number.isFinite(Date.parse(s.at))) return Date.parse(s.at);
    if (finite(timeOriginMs) && finite(s?.t)) return timeOriginMs + s.t;
    return null;
  };
  const loopObserved = s => {
    if (!s || typeof s !== 'object') return false;
    if (finite(s.loopDelayCount)) return s.loopDelayCount > 0 && finite(s.loopDelayMaxMs);
    if (!finite(s.loopDelayMaxMs)) return false;
    if (s.loopDelayMaxMs === 0 && finite(s.loopDelayP50Ms) && finite(s.loopDelayP99Ms) && s.loopDelayP50Ms < 1 && s.loopDelayP99Ms < 1) return false;
    return true;
  };

  let loopDelayObservedSamples = 0, loopDelayUnobservedSamples = 0;
  let loopDelayMaxMs = null, loopDelayMaxAt = null, loopDelayMaxTms = null, loopDelayP99MaxMs = null;
  let heartbeatObservedSamples = 0, heartbeatUnobservedSamples = 0, maxHeartbeatDelayMs = null;
  const incidents = [];

  (samples ?? []).forEach((s, idx, arr) => {
    const hbValue = finite(s?.hub?.maxHeartbeatDelayMs) ? s.hub.maxHeartbeatDelayMs
      : finite(s?.hub?.heartbeatDelayMs) ? s.hub.heartbeatDelayMs : null;
    if (hbValue === null) heartbeatUnobservedSamples++;
    else {
      heartbeatObservedSamples++;
      if (maxHeartbeatDelayMs === null || hbValue > maxHeartbeatDelayMs) maxHeartbeatDelayMs = hbValue;
    }
    if (!loopObserved(s)) { loopDelayUnobservedSamples++; return; }
    loopDelayObservedSamples++;
    if (loopDelayMaxMs === null || s.loopDelayMaxMs > loopDelayMaxMs) {
      loopDelayMaxMs = s.loopDelayMaxMs;
      loopDelayMaxAt = typeof s.at === 'string' ? s.at : null;
      loopDelayMaxTms = finite(s.t) ? s.t : null;
    }
    if (finite(s.loopDelayP99Ms) && (loopDelayP99MaxMs === null || s.loopDelayP99Ms > loopDelayP99MaxMs)) loopDelayP99MaxMs = s.loopDelayP99Ms;
    if (threshold === null || s.loopDelayMaxMs < threshold) return;
    const endMs = wallMsOf(s);
    const prevWallMs = idx > 0 ? wallMsOf(arr[idx - 1]) : null;
    const startMs = prevWallMs ?? (endMs !== null ? endMs - (finite(sampleIntervalMs) && sampleIntervalMs > 0 ? sampleIntervalMs : s.loopDelayMaxMs) : null);
    incidents.push({
      delayMs: s.loopDelayMaxMs,
      sources: ['event-loop-delay'],
      at: typeof s.at === 'string' ? s.at : null,
      sampleTms: finite(s.t) ? s.t : null,
      intervalStartTms: idx > 0 && finite(arr[idx - 1]?.t) ? arr[idx - 1].t : null,
      eventLoopDelayMaxMs: s.loopDelayMaxMs,
      eventLoopDelayP50Ms: finite(s.loopDelayP50Ms) ? s.loopDelayP50Ms : null,
      eventLoopDelayP99Ms: finite(s.loopDelayP99Ms) ? s.loopDelayP99Ms : null,
      loopDelayCount: finite(s.loopDelayCount) ? s.loopDelayCount : null,
      _startMs: startMs, _endMs: endMs, _sortMs: endMs ?? (finite(s.t) ? s.t : null),
    });
  });

  const seenHeartbeat = new Set();
  for (const stall of stalls ?? []) {
    if (!stall || threshold === null || !finite(stall.delayMs) || stall.delayMs < threshold) continue;
    const key = `${stall.at ?? ''}|${stall.delayMs}`;
    if (seenHeartbeat.has(key)) continue;
    seenHeartbeat.add(key);
    const hbMs = typeof stall.at === 'string' && Number.isFinite(Date.parse(stall.at)) ? Date.parse(stall.at) : null;
    const graceMs = finite(sampleIntervalMs) && sampleIntervalMs > 0 ? sampleIntervalMs : 1000;
    const target = hbMs === null ? undefined
      : incidents.find(inc => inc._startMs !== null && inc._endMs !== null && hbMs >= inc._startMs && hbMs <= inc._endMs + graceMs);
    if (target) {
      if (!target.sources.includes('heartbeat')) target.sources.push('heartbeat');
      target.delayMs = Math.max(target.delayMs, stall.delayMs);
      if (!finite(target.heartbeatDelayMs) || stall.delayMs > target.heartbeatDelayMs) target.heartbeatDelayMs = stall.delayMs;
      if (typeof stall.at === 'string') target.heartbeatAt = stall.at;
      continue;
    }
    incidents.push({
      delayMs: stall.delayMs,
      sources: ['heartbeat'],
      at: typeof stall.at === 'string' ? stall.at : null,
      heartbeatDelayMs: stall.delayMs,
      heartbeatAt: typeof stall.at === 'string' ? stall.at : null,
      _sortMs: hbMs,
    });
  }

  incidents.sort((a, b) => (a._sortMs ?? Infinity) - (b._sortMs ?? Infinity));
  return {
    stallFailMs: threshold,
    incidents: incidents.map(({_startMs, _endMs, _sortMs, ...rest}) => rest),
    loopDelayObservedSamples, loopDelayUnobservedSamples,
    heartbeatObservedSamples, heartbeatUnobservedSamples,
    loopDelayMaxMs, loopDelayMaxAt, loopDelayMaxTms, loopDelayP99MaxMs,
    maxHeartbeatDelayMs,
  };
}

// ------------------------------------------------------------------ 测试宿主

/**
 * 隔离测试宿主：真实 StateStore + EventHub + WebSocketServer + Fastify。
 * 路由注释标明与生产 index.ts 的对应与差异。
 */
export async function startFixtureGateway({home, token, heartbeatMs, port = 0, activity, rustBinaryPath}) {
  const services = await loadRealServices({home, heartbeatMs});
  const {stateStoreModule, eventHubModule, historyWorkersModule} = services;
  const diagnostics = [];
  const stalls = [];
  const store = stateStoreModule.StateStore.forGateway();
  await store.load();

  // 测量插桩：仅计时，记录每事件 appendEvent 完成（含批事务等待）延迟。
  const appendLatencies = [];
  const originalAppend = store.appendEvent.bind(store);
  store.appendEvent = function instrumentedAppend(event) {
    const t0 = performance.now();
    return originalAppend(event).then(
      value => { if (appendLatencies.length < 500000) appendLatencies.push(performance.now() - t0); return value; },
      error => { if (appendLatencies.length < 500000) appendLatencies.push(performance.now() - t0); throw error; },
    );
  };

  const hub = new eventHubModule.EventHub(store, () => false, rec => diagnostics.push(rec), rec => stalls.push(rec));

  const Fastify = (await import('fastify')).default;
  const rust = rustBinaryPath && (await import('../dist/transport/rustGateway.js')).createRustGateway({binaryPath:rustBinaryPath});
  const app = Fastify({logger: false, disableRequestLogging: true, bodyLimit: 16 * 1024 * 1024,
    ...(rust ? {serverFactory:rust.serverFactory} : {})});

  // 统计/用量扫描不在主线程持有只读连接：连接归各 worker 所有（见文件顶部入口）。

  // 独立统计/用量 worker：复用本文件（worker 入口见文件顶部），各自自有只读连接执行扫描。
  // 按 id 等待响应；worker 报错/退出时拒绝所有在途请求（路由随之 500 并记为 http-error，不静默吞掉）。
  // 详细统计与用量聚合各用一个 worker：同一队列会让用量排在两轮全表扫描之后（>1s），
  // 真实独立服务与生产用量异步路径互不排队，故分开。
  const makeWorkerClient = worker => {
    let seq = 0;
    const pending = new Map();
    const rejectAll = error => { for (const entry of pending.values()) entry.reject(error); pending.clear(); };
    worker.on('message', message => {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error)); else entry.resolve(message.result);
    });
    worker.on('error', rejectAll);
    worker.on('exit', code => { if (code !== 0) rejectAll(new Error(`fixture worker exited with code ${code}`)); });
    return payload => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, {resolve, reject});
      worker.postMessage({id, ...payload});
    });
  };
  const dbPath = path.join(home, 'state.sqlite');
  const statsWorker = new Worker(new URL(import.meta.url), {workerData: {dbPath, activity}});
  if (activity) {
    await once(statsWorker, 'message');
    const ledger = store.sessionUsage;
    const children = Array.from({length:activity.children}, (_, i) => ({
      threadId:'pi-' + i, parentThreadId:'pi-parent', name:'child-' + i, agent:'pi',
    }));
    ledger.relateMany(children);
    for (const child of children) ledger.record(child.threadId, {input:100, cached:80, output:50, total:150});
  }
  const usageWorker = activity ? null : new Worker(new URL(import.meta.url), {workerData: {dbPath}});
  const runStatsDetailed = makeWorkerClient(statsWorker);
  const runUsageFixture = usageWorker && makeWorkerClient(usageWorker);

  app.get('/health', async () => ({ok: true}));

  // 对应生产 /api/threads 的核心读取（真实 store.threads getter + 排序），
  // 不含云会话/native 会话合并与 status 回填 —— 差异已写入报告。
  app.get('/api/threads', async request => {
    const limit = Math.min(Math.max(Number(request.query?.limit ?? 50) || 50, 1), 200);
    const threads = store.threads;
    return {count: threads.length, hasMore: threads.length > limit, threads: threads.slice(0, limit)};
  });

  // 对应生产 /api/threads/:threadId/events 中经由 store.readThreadEvents 的部分：
  // 真实 worker 线程历史读取 + ParsedEventHistory 缓存 + merge。
  // 差异：不读 codex rollout 文件、不合并 native 会话（夹具不加载 CLI）。
  app.get('/api/threads/:threadId/events', async (request, reply) => {
    const {threadId} = request.params;
    const ctrl = new AbortController();
    const onClose = () => ctrl.abort();
    reply.raw.once('close', onClose);
    try {
      const events = await store.readThreadEvents(threadId, false, ctrl.signal);
      return {events, status: 'idle', hasMore: false};
    } finally { reply.raw.off('close', onClose); }
  });

  // 对应生产 /api/approvals 的读取形状（store.approvals）。
  app.get('/api/approvals', async () => ({approvals: store.approvals}));

  // 夹具用量读取：SQL json_extract 聚合（形状近似真实用量查询负载；真实 /api/usage
  // 依赖 UsageReader+CodexAppServerClient，为异步读取+缓存+卸载，未在此覆盖 —— 见报告“缺失证据”）。
  // 聚合本体在用量 worker 线程执行（文件顶部入口，SQL 与原主线程实现一致），主线程仅转发参数。
  app.get('/api/usage-fixture', async request => {
    if (activity) {
      const result = await store.sessionUsage.combineAsync('pi-parent', {input:10, cached:5, output:2, total:12});
      if (result.total !== 12 + 150 * activity.children || result.subagents?.knownCount !== activity.children) {
        throw Error('unexpected session usage totals');
      }
      const {threads, ...subagents} = result.subagents;
      return {...result, subagents};
    }
    const days = Math.min(Math.max(Number(request.query?.days ?? 7) || 7, 1), 60);
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return await runUsageFixture({kind: 'usage', since});
  });

  // 夹具“详细统计”读取：全表 JSON.parse + JS 过滤 + 分页，形状模拟
  // components/local-console/src/harness-analytics.mjs 的逐行 JSON.parse 模式。
  // 扫描本体在独立 worker 线程（文件顶部入口，代码与原主线程实现一致），主线程仅转发参数。
  // 真实统计 HTTP 路由（server.mjs + harness-analytics，独立 DB）需要主线程实测。
  app.get('/api/stats-detailed-fixture', async request => {
    const q = request.query ?? {};
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 2000);
    const offset = Math.max(Number(q.offset ?? 0) || 0, 0);
    const model = typeof q.model === 'string' ? q.model : null;
    const day = typeof q.day === 'string' ? q.day : null;
    return await runStatsDetailed({kind: 'stats', limit, offset, model, day});
  });

  app.get('/internal/status', async () => ({
    hub: hub.performanceStatus(),
    history: historyWorkersModule.historyWorkerStatus(),
    persistence: hub.persistenceStatus(),
    ring: store.events.length, threads: store.threads.length,
  }));

  // ---- WS：复刻 index.ts 的 /ws 升级、token 校验、connection.ping、thread.focus ----
  const wss = new WebSocketServer({noServer: true});
  const socketNames = new Map(); // 服务器端 socket → 压测客户端名（仅测试宿主侧映射）
  app.server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://gateway');
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, client => wss.emit('connection', client, request));
  });
  wss.on('connection', (socket, request) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const tokenGiven = url.searchParams.get('token');
    if (!tokenGiven || tokenGiven !== token) { socket.close(1008, 'unauthorized'); return; }
    const streamThread = url.searchParams.get('streamThread');
    if (streamThread !== null && streamThread.length > 512) { socket.close(1008, 'invalid_stream_thread'); return; }
    const stressId = url.searchParams.get('x-stress-id');
    if (stressId) {
      socketNames.set(socket, stressId);
      socket.once('close', () => socketNames.delete(socket));
    }
    const authorized = () => true;
    hub.add(socket, authorized, url.searchParams.get('activityDetails') === 'deferred', streamThread ?? undefined, 'local');
    socket.on('message', raw => {
      let command;
      try { command = JSON.parse(raw.toString()); } catch { return; }
      if (command.type === 'connection.ping' && typeof command.requestId === 'string' && command.requestId.length <= 128) {
        socket.send(JSON.stringify({type: 'connection.pong', requestId: command.requestId}));
        return;
      }
      if (command.type === 'thread.focus' && typeof command.threadId === 'string' && typeof command.requestId === 'string') {
        hub.focusStream(socket, command.threadId, command.requestId);
      }
      // 其余 ClientCommand（thread.start / turn.start…）依赖 SessionManager/CLI，
      // 本夹具不提供，也不能据此声称覆盖生产命令链路。
    });
  });

  const host = '127.0.0.1';
  const fixture = {
    store, hub, app, wss, socketNames, diagnostics, stalls, appendLatencies,
    status: () => ({
      hub: hub.performanceStatus(),
      history: historyWorkersModule.historyWorkerStatus(),
      persistence: hub.persistenceStatus(), // persistenceStatus 在 EventHub（eventHub.ts:42），非 StateStore
    }),
    async stop() {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      await rust?.close();
      await app.close();
      await statsWorker.terminate();
      await usageWorker?.terminate();
      store.appendEvent = originalAppend;
      await store.flushEventsAsync();
      store.close();
      await historyWorkersModule.closeHistoryWorkers();
    },
  };
  try {
    await app.listen({host, port:rust ? 0 : port});
    const upstreamPort = app.server.address().port;
    if (rust) {
      if (!port) {
        const reservation = createServer().listen(0, host);
        await once(reservation, 'listening');
        port = reservation.address().port;
        await new Promise(resolve => reservation.close(resolve));
      }
      await rust.start({host, port, upstreamPort});
    } else port = upstreamPort;
    return {...fixture, port, base:`http://${host}:${port}`};
  } catch (error) {
    await fixture.stop();
    throw error;
  }
}

// 断线恢复：从真实历史读取路由回填，进入同一 IntegrityLedger 按稳定 eventId 去重，
// 验证 live+history 合并后不缺片、不错序（对应任务书“分别记录 live 与 history，按稳定 ID 去重”）。
export async function backfillHistory({base, threadId, ledger, plan, timeoutMs = 30000}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}/api/threads/${encodeURIComponent(threadId)}/events`, {signal: ctrl.signal});
    if (!response.ok) throw new Error(`history backfill HTTP ${response.status}`);
    const body = await response.json();
    for (const event of body.events ?? []) ledger.observe(event, performance.now());
    // A folded turn has only its first delta ID. Count coverage of the
    // planned fragments only after checking the complete body and identity;
    // never manufacture received frames. Raw IDs are audited in SQLite.
    const state = ledger.state.get(threadId);
    if (plan && state) {
      const coverage = state.coverage = new Set(state.seen);
      const thread = ledger.threads.get(threadId);
      const turns = new Map(plan.perTurn.filter(t => t.threadId === threadId).map(t => [t.turnId, t]));
      const verified = new Set();
      for (const e of body.events ?? []) {
        const turn = turns.get(e.turnId);
        if (!turn || e.threadId !== threadId || e.type !== 'message.delta' || e.itemId !== turn.itemId ||
            e.eventId !== `${thread.eventIdPrefix}-e${turn.firstSeq + 1}` || typeof e.text !== 'string') continue;
        if (Buffer.byteLength(e.text) === turn.textBytes && crypto.createHash('sha256').update(e.text).digest('hex') === turn.textHash)
          verified.add(turn.turnIdx);
      }
      for (const item of plan.schedule) {
        if (item.threadIdx === thread.threadIdx && item.kind === 'delta' && verified.has(item.turnIdx))
          coverage.add(`${thread.eventIdPrefix}-e${item.seq}`);
      }
    }
    return (body.events ?? []).length;
  } finally { clearTimeout(timer); }
}

// 打开第二个与生产一致的 StateStore 句柄（生命周期场景：重启宿主时验证重开数据库）。
export async function reopenStateStore() {
  const {stateStoreModule} = await loadRealServices({home: process.env.CODEX_MOBILE_CONTROL_HOME});
  const store = new stateStoreModule.StateStore();
  await store.load();
  return store;
}
