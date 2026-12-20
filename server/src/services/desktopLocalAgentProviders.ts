/**
 * `desktopLocalAgentTransport` 的默认原生来源 provider（独立服务文件）。
 *
 * 执行面仍归 AgentHost 宿主（唯一执行者）；这里只供给宿主账本之外的读面：
 * - ZCode 原生日志：`zcodeNativeSessions`（`~/.zcode/cli/db/db.sqlite`，
 *   desktop 与移动端共用同一原生会话库）。列表/历史与网关同源同合并规则
 *   （`mergeZcodeThreadEvents`），避免边车另造一套折叠口径。
 * - AGY 桌面/CLI 区分：两边同用 `antigravity-` 前缀。桌面会话的权威是
 *   `agyDesktopSessions.isDesktopSession`（桌面摘要行存在且无 CLI 轨迹文件），
 *   单会话判定直接委托它；列表过滤用同语义的批量快照（摘要集合 + CLI 目录
 *   名单，5 秒缓存，与网关删除快照同一节奏），避免逐行开 SQLite。
 *
 * 本文件不创建任何会话、不启动任何助手进程、不切换账号或模型选择：
 * 模型由调用方在 create 时显式传入并透传宿主。
 */
import os from 'node:os';
import path from 'node:path';
import { agyDesktopSessions } from './agyDesktopSessions.js';
import { mergeZcodeThreadEvents } from './mobileHistory.js';
import { appHome } from './paths.js';
import { readStoredThreadEvents } from './storedThreadHistory.js';
import { rustRead } from './rustRead.js';
import { zcodeNativeSessions } from './zcodeNativeSessions.js';
import type { GatewayEvent, ThreadRecord } from '../types.js';

export type DesktopNativeHistoryWindow = { turns: number } | { count: number };

/**
 * ZCode 别名表（原生 sessionId -> 网关 threadId）。
 * 网关在自己进程里用 `watchZcodeSessions` 的 setAliases 注册（源头是
 * agent_sessions meta.session）；边车是独立进程，不注册则原生列表用原生
 * id、存储行用网关 id，同一会话在列表里出现两次且原生历史按网关 id 查不到。
 * 边车不再同步扫全表：按已知网关 thread id 经 Rust `sidebar_meta` 投影增量
 * 填充（或由 transport 的 local_threads 快照同批播种，见 seedZcodeAliases），
 * 每个 id 5 秒内不重复查库（新建会话的 meta 由宿主写入，短TTL 后自动纳入）；
 * 状态库不可读时无别名，原生行按原生 id 出现，与网关冷启动前一致。
 */
const ALIAS_TTL_MS = 5000;
const aliasMap = new Map<string, string>();
const aliasThreadIds = new Set<string>();
const aliasCoveredAt = new Map<string, number>();
let aliasFlight: Promise<void> | undefined;
let aliasesRegistered = false;

function applyAliasEntries(entries: Map<string, string>, complete = false): void {
  // A complete snapshot (the transport's list read) is authoritative for
  // the whole alias universe: clear first so mappings whose thread is gone
  // do not linger and grow the map without bound across polls.
  if (complete) {
    aliasMap.clear();
    aliasCoveredAt.clear();
  }
  if (!entries.size) {
    aliasThreadIds.clear();
    for (const threadId of aliasMap.values()) aliasThreadIds.add(threadId);
    return;
  }
  const now = Date.now();
  for (const [nativeId, threadId] of aliasMap) if (entries.has(threadId)) aliasMap.delete(nativeId);
  for (const [threadId, session] of entries) {
    aliasMap.set(session, threadId);
    aliasCoveredAt.set(threadId, now);
  }
  aliasThreadIds.clear();
  for (const threadId of aliasMap.values()) aliasThreadIds.add(threadId);
}

/** Transport merges aliases read in the same local_threads snapshot; seeding
 * them here keeps every later read on this path to that one snapshot. */
export function seedZcodeAliases(pairs: Iterable<readonly [string, string]>, complete = false): void {
  ensureZcodeAliases();
  const entries = new Map<string, string>();
  for (const [threadId, session] of pairs) if (threadId.startsWith('zcode-') && session) entries.set(threadId, session);
  applyAliasEntries(entries, complete);
}

/** Drop one thread's alias mapping (its snapshot just reported none);
 * a later read must not resurrect the stale native session. */
export function revokeZcodeAlias(threadId: string): void {
  ensureZcodeAliases();
  for (const [nativeId, tid] of aliasMap) if (tid === threadId) aliasMap.delete(nativeId);
  aliasCoveredAt.delete(threadId);
  aliasThreadIds.clear();
  for (const tid of aliasMap.values()) aliasThreadIds.add(tid);
}

async function refreshZcodeAliases(threadIds: readonly string[]): Promise<void> {
  const wanted = [...new Set(threadIds.filter(id => id.startsWith('zcode-')))];
  for (;;) {
    const now = Date.now();
    const missing = wanted.filter(id => {
      const at = aliasCoveredAt.get(id);
      return at === undefined || now - at >= ALIAS_TTL_MS;
    });
    if (!missing.length) return;
    if (aliasFlight) {
      try { await aliasFlight; } catch { /* the owner already merged what it could */ }
      continue;
    }
    aliasFlight = (async () => {
      try {
        const file = path.join(appHome(), 'state.sqlite');
        const result = await rustRead<{ rows?: [string, { session?: unknown }][] }>('sidebar_meta', { file, ids: missing });
        const found = new Map<string, string>();
        for (const [id, fields] of result?.rows ?? []) {
          if (typeof fields?.session === 'string' && fields.session) found.set(id, fields.session);
        }
        applyAliasEntries(found);
        const coveredAt = Date.now();
        for (const id of missing) if (!found.has(id)) {
          // No alias projection: drop any stale entry and mark covered, so
          // an alias-free or unreadable store is not rescanned every poll.
          for (const [nativeId, threadId] of aliasMap) if (threadId === id) aliasMap.delete(nativeId);
          aliasCoveredAt.set(id, coveredAt);
        }
        aliasThreadIds.clear();
        for (const threadId of aliasMap.values()) aliasThreadIds.add(threadId);
      } catch {
        const coveredAt = Date.now();
        for (const id of missing) aliasCoveredAt.set(id, coveredAt);
      }
    })();
    try { await aliasFlight; } finally { aliasFlight = undefined; }
    return;
  }
}

function ensureZcodeAliases(): void {
  if (aliasesRegistered) return;
  aliasesRegistered = true;
  // Fresh copy per call: the session list caches the returned map and
  // compares contents to decide remapping, so returning the live map would
  // make every later comparison trivially equal and skip remaps.
  zcodeNativeSessions.setAliases(() => new Map(aliasMap));
}

/** ZCode 原生会话列表（桌面原生 + 网关经宿主创建的会话共用同一原生库）。 */
export async function listZcodeNativeThreads(threadIds: readonly string[] = []): Promise<ThreadRecord[]> {
  ensureZcodeAliases();
  await refreshZcodeAliases(threadIds);
  return (await zcodeNativeSessions.list()).map(session => session.thread);
}

/** Single native thread row through the Rust metadata find (no SQLite on
 * this process); the returned row keeps the requested thread id, matching
 * the old synchronous findThread contract. Missing/failed reads resolve
 * undefined exactly like the synchronous path did. */
export async function readZcodeNativeThread(threadId:string,sessionId?:string):Promise<ThreadRecord|undefined>{
  ensureZcodeAliases();
  await refreshZcodeAliases([threadId]);
  const session=await zcodeNativeSessions.find(threadId,sessionId).catch(()=>undefined);
  return session?{...session.thread,id:threadId}:undefined;
}

/** 仅当原生库里确有该会话时返回合并结果；无原生行返回 null，调用方回落存储账本。 */
export async function readZcodeNativeHistory(
  threadId: string,
  window: DesktopNativeHistoryWindow,
  owned = false,
): Promise<GatewayEvent[] | null> {
  ensureZcodeAliases();
  await refreshZcodeAliases([threadId]);
  const native = await zcodeNativeSessions.read(threadId, window).catch(() => null);
  if (!native) return null;
  const stored = await readStoredThreadEvents(threadId, true, undefined, false, window)
    .catch(() => [] as GatewayEvent[]);
  return mergeZcodeThreadEvents(native.events, stored, owned);
}

/** 网关线程行是否为另一原生会话的别名（原生列表权威时应剪除，见 codexSessions 合并规则）。 */
export function isZcodeAliasedThread(threadId: string): boolean {
  ensureZcodeAliases();
  try { return aliasThreadIds.has(threadId); } catch { return false; }
}

/**
 * 内存 peek（事件回调用，不做任何 I/O）：网关删除快照新鲜时给出确定值，
 * 否则 undefined 表示未知，调用方按乐观处理并异步纠正。
 */
export function knownAgyDesktopThread(threadId: string): boolean | undefined {
  if (!threadId.startsWith('antigravity-')) return false;
  try { return agyDesktopSessions.knownDesktopState(threadId); } catch { return undefined; }
}

/**
 * 异步单会话桌面判定（写门控用）：只走 Rust agy_desktop_summary 的可靠
 * 结果，不经任何同步 SQLite 回落。返回 undefined 表示判定失败/不确定，
 * 写门控必须据此拒绝，不得当作 CLI 会话放行。
 */
export async function isAgyDesktopThreadAsync(threadId: string): Promise<boolean | undefined> {
  if (!threadId.startsWith('antigravity-')) return false;
  try { return await agyDesktopSessions.isDesktopSessionRustAsync(threadId); } catch { return undefined; }
}

const agyIdPattern = /^[a-f0-9][a-f0-9-]{9,80}$/i;
const SNAPSHOT_TTL_MS = 5000;
let snapshotCache: { at: number; ids: Set<string>; stamp?: string } | undefined;

/**
 * 列表过滤用的桌面会话快照，与旧同步版同语义：桌面摘要行存在（含轨迹
 * 已被桌面剪除、只剩摘要的行）且 CLI 轨迹目录没有同名文件（CLI 同名
 * 优先）。经 Rust agy_desktop_index 的 idsOnly 模式读取摘要 id 与 CLI
 * 名单，stamp 未变时 Rust 直接回 unchanged。读取失败返回空集合且不
 * 缓存，单会话写门控仍走权威判定，列表最多多出几行不可打开的桌面行，
 * 不会误路由。
 */
export async function agyDesktopThreadIdSnapshotAsync(now = Date.now()): Promise<Set<string>> {
  if (snapshotCache && now - snapshotCache.at < SNAPSHOT_TTL_MS) return snapshotCache.ids;
  const root = process.env.USERPROFILE || os.homedir();
  const result = await rustRead<{ unchanged?: true; summaryIds?: string[] | null; cli?: string[]; stamp?: string | null }>(
    'agy_desktop_index',
    {
      summaries: path.join(root, '.gemini', 'antigravity', 'conversation_summaries.db'),
      cli: path.join(root, '.gemini', 'antigravity-cli', 'conversations'),
      desktop: path.join(root, '.gemini', 'antigravity', 'conversations'),
      idsOnly: true,
      previous: snapshotCache?.stamp,
    },
  );
  if (!result) return new Set();
  if (result.unchanged === true) {
    if (!snapshotCache) return new Set();
    snapshotCache = { ...snapshotCache, at: now };
    return snapshotCache.ids;
  }
  if (!Array.isArray(result.summaryIds)) return new Set();
  const cliNames = new Set((result.cli ?? []).filter((name): name is string => typeof name === 'string').map(name => name.toLowerCase()));
  const ids = new Set<string>();
  for (const threadId of result.summaryIds) {
    if (typeof threadId !== 'string' || !threadId.startsWith('antigravity-')) continue;
    const session = threadId.slice('antigravity-'.length);
    if (agyIdPattern.test(session) && !cliNames.has((session + '.db').toLowerCase())) ids.add(threadId);
  }
  snapshotCache = { at: now, ids, stamp: typeof result.stamp === 'string' ? result.stamp : undefined };
  return ids;
}
