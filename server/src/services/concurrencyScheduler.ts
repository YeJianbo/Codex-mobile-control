import {gatewayPolicy} from './gatewayPolicy.js';

/**
 * Multi-dimensional concurrency scheduling for cross-harness subagent tasks
 * (Batch D / P0-4).
 *
 * Pure, dependency-free policy math: given a resolved policy and the set of
 * currently running tasks, decide whether one more task may start, which
 * dimension blocks it, and which queued tasks fit the freed capacity. The
 * durable queue itself lives in CrossHarnessTasks (SQLite); this module only
 * owns normalization, validation, counting and the shared-quota-group matching
 * rules so the same decisions can be unit-tested without a database.
 *
 * Dimensions (all must have room for a task to start):
 *   - globalMax     unified gateway-wide cap (default 10)
 *   - perParentMax  cap per parent session (default 5)
 *   - perHarness    per-harness caps, e.g. {pi: 2} (default 5 per harness)
 *   - perModel      per-model caps keyed either by the full `harness::model`
 *                   id or by the bare model name (matched across harnesses)
 *   - sharedGroups  several harnesses/models drawing on ONE shared slot
 *                   budget, for upstreams shared across harness front-ends
 *                   (e.g. pi::shared-x and zcode::shared-x both count against
 *                   a single `max`).
 */

export interface SharedConcurrencyGroupInput {
  name?: string;
  max: number;
  /** Full `harness::model` ids or bare model names belonging to the group. */
  models?: readonly string[];
  /** Harness names (pi, zcode, opencode, ...) belonging to the group. */
  harnesses?: readonly string[];
  /** Mixed members: a harness name, a full id, or a bare model name. */
  members?: readonly string[];
}

export interface SharedConcurrencyGroup {
  name: string;
  max: number;
  models: string[];
  harnesses: string[];
  members: string[];
}

export interface ConcurrencyPolicyInput {
  globalMax?: number;
  perParentMax?: number;
  /** Per-harness caps; harnesses not listed use defaultPerHarness. */
  perHarness?: Record<string, number>;
  defaultPerHarness?: number;
  /** Keys are full `harness::model` ids or bare model names. */
  perModel?: Record<string, number>;
  sharedGroups?:
    | SharedConcurrencyGroupInput[]
    | Record<string, Omit<SharedConcurrencyGroupInput, 'name'> & {name?: string}>;
  /** Maximum number of durably queued tasks; beyond it admission rejects. */
  maxQueue?: number;
}

export interface ResolvedConcurrencyPolicy {
  globalMax: number;
  perParentMax: number;
  perHarness: Record<string, number>;
  defaultPerHarness: number;
  perModel: Record<string, number>;
  sharedGroups: SharedConcurrencyGroup[];
  maxQueue: number;
}

export interface ActiveTaskRef {
  childId?: string|null;
  taskId?: string;
  parentId: string;
  model: string;
  harness?: string;
}

export interface QueuedTaskRef extends ActiveTaskRef {
  roundId?: string;
  queueReason?: string | null;
  queuedAt?: string | null;
}

export interface ConcurrencyBlock {
  dimension: 'global' | 'perParent' | 'perHarness' | 'perModel' | 'sharedGroup';
  limit: number;
  active: number;
  key?: string;
  group?: string;
}

export interface ConcurrencyDecision {
  admitted: boolean;
  /** Human-readable blocking reasons (empty when admitted). */
  reasons: string[];
  blocks: ConcurrencyBlock[];
  sharedGroups: string[];
}

export interface ConcurrencyStatus {
  policy: ResolvedConcurrencyPolicy;
  activeCount: number;
  queuedCount: number;
  active: {total: number; byParent: Record<string, number>; byHarness: Record<string, number>; byModel: Record<string, number>; bySharedGroup: Record<string, number>};
  queued: {total: number; byParent: Record<string, number>; byHarness: Record<string, number>; byModel: Record<string, number>; bySharedGroup: Record<string, number>};
  queue: Array<{taskId?: string; roundId?: string; parentId: string; model: string; harness: string; queueReason: string | null; queuePosition: number; queuedAt: string | null}>;
  sampledAt: string;
}

export interface ModelConcurrencyInfo {
  harness: string;
  model: string;
  globalMax: number;
  perParentMax: number;
  perHarnessMax: number;
  perModelMax: number | null;
  sharedGroups: Array<{name: string; max: number; active: number; queued: number}>;
  activeByHarness: number;
  queuedByHarness: number;
  activeByModel: number;
  queuedByModel: number;
}

const KNOWN_HARNESSES = new Set(['codex', 'claude', 'antigravity', 'grok', 'deepseek', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp']);

/** Mirror of agentProtocol.modelAgent without importing the protocol layer. */
export function harnessOfModel(model: string): string {
  const prefix = String(model ?? '').split('::')[0];
  return KNOWN_HARNESSES.has(prefix) && prefix !== 'codex' ? prefix : 'codex';
}

/** The model name without its harness prefix (`pi::x/y` -> `x/y`). */
export function bareModelName(model: string): string {
  const text = String(model ?? '');
  const separator = text.indexOf('::');
  if (separator > 0 && KNOWN_HARNESSES.has(text.slice(0, separator))) return text.slice(separator + 2);
  return text;
}

export const DEFAULT_GLOBAL_MAX = 10;
export const DEFAULT_PER_PARENT_MAX = 5;
const PI_PER_PARENT_MAX = 3;
export const DEFAULT_PER_HARNESS_MAX = 5;
export const DEFAULT_MAX_QUEUE = 64;

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw Error(`并发配置无效：${name} 必须是正整数，收到 ${String(value)}`);
  }
  return value;
}

function nonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw Error(`并发配置无效：${name} 必须是非负整数，收到 ${String(value)}`);
  }
  return value;
}

function stringList(value: readonly string[] | undefined, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error(`并发配置无效：${name} 必须是字符串数组`);
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 512) throw Error(`并发配置无效：${name} 含无效成员`);
    const trimmed = entry.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function normalizeSharedGroups(input: ConcurrencyPolicyInput['sharedGroups']): SharedConcurrencyGroup[] {
  if (input === undefined) return [];
  const entries: Array<[string, SharedConcurrencyGroupInput]> = Array.isArray(input)
    ? input.map((group, index) => [String(group?.name ?? `group-${index + 1}`), group])
    : Object.entries(input).map(([name, group]) => [name, {...group, name: group.name ?? name}]);
  const groups: SharedConcurrencyGroup[] = [];
  const names = new Set<string>();
  for (const [rawName, group] of entries) {
    const name = String(rawName ?? '').trim();
    if (!name || name.length > 128 || /[\u0000-\u001f]/.test(name)) throw Error('并发配置无效：共享配额组名称无效');
    if (names.has(name)) throw Error(`并发配置无效：共享配额组 ${name} 重复定义`);
    names.add(name);
    if (!group || typeof group !== 'object') throw Error(`并发配置无效：共享配额组 ${name} 定义无效`);
    groups.push({
      name,
      max: positiveInt(group.max, `sharedGroups[${name}].max`),
      models: stringList(group.models, `sharedGroups[${name}].models`),
      harnesses: stringList(group.harnesses, `sharedGroups[${name}].harnesses`).map(harness => harness.toLowerCase()),
      members: stringList(group.members, `sharedGroups[${name}].members`),
    });
  }
  return groups;
}

function parseEnvNumber(env: Record<string, string | undefined>, names: string[]): number | undefined {
  for (const name of names) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw Error(`并发环境变量无效：${name}=${raw}`);
    return value;
  }
  return undefined;
}

function parseEnvJson<T>(env: Record<string, string | undefined>, names: string[]): T | undefined {
  for (const name of names) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') continue;
    try { return JSON.parse(raw) as T; } catch { throw Error(`并发环境变量无效：${name} 不是合法 JSON`); }
  }
  return undefined;
}

/**
 * Environment overrides. Recognized names (CODEX_MOBILE_CONTROL_ prefix):
 * CONCURRENCY_POLICY (whole policy as JSON), CONCURRENCY_GLOBAL_MAX,
 * CONCURRENCY_PER_PARENT_MAX, CONCURRENCY_PER_HARNESS_DEFAULT,
 * CONCURRENCY_PER_HARNESS (JSON map), CONCURRENCY_PER_MODEL (JSON map),
 * CONCURRENCY_SHARED_GROUPS (JSON), CONCURRENCY_MAX_QUEUE.
 */
export function concurrencyPolicyFromEnv(env: Record<string, string | undefined> = process.env): ConcurrencyPolicyInput {
  const prefix = 'CODEX_MOBILE_CONTROL_';
  const jsonPolicy = parseEnvJson<ConcurrencyPolicyInput>(env, [`${prefix}CONCURRENCY_POLICY`]) ?? {};
  const fromEnv: ConcurrencyPolicyInput = {...jsonPolicy};
  const globalMax = parseEnvNumber(env, [`${prefix}CONCURRENCY_GLOBAL_MAX`]);
  if (globalMax !== undefined) fromEnv.globalMax = globalMax;
  const perParentMax = parseEnvNumber(env, [`${prefix}CONCURRENCY_PER_PARENT_MAX`]);
  if (perParentMax !== undefined) fromEnv.perParentMax = perParentMax;
  const defaultPerHarness = parseEnvNumber(env, [`${prefix}CONCURRENCY_PER_HARNESS_DEFAULT`]);
  if (defaultPerHarness !== undefined) fromEnv.defaultPerHarness = defaultPerHarness;
  const maxQueue = parseEnvNumber(env, [`${prefix}CONCURRENCY_MAX_QUEUE`]);
  if (maxQueue !== undefined) fromEnv.maxQueue = maxQueue;
  const perHarness = parseEnvJson<Record<string, number>>(env, [`${prefix}CONCURRENCY_PER_HARNESS`]);
  if (perHarness !== undefined) fromEnv.perHarness = {...perHarness, ...(fromEnv.perHarness ?? {})};
  const perModel = parseEnvJson<Record<string, number>>(env, [`${prefix}CONCURRENCY_PER_MODEL`]);
  if (perModel !== undefined) fromEnv.perModel = {...perModel, ...(fromEnv.perModel ?? {})};
  const sharedGroups = parseEnvJson<ConcurrencyPolicyInput['sharedGroups']>(env, [`${prefix}CONCURRENCY_SHARED_GROUPS`]);
  if (sharedGroups !== undefined) fromEnv.sharedGroups = sharedGroups;
  return fromEnv;
}

/**
 * Resolve a policy input into a complete, validated policy. Explicit input
 * fields win over environment values, which win over the defaults
 * (10 / 5 / 5 / queue 64). Nested maps merge over `base` when one is given, so
 * a runtime update({perHarness: {pi: 2}}) keeps every other current limit.
 */
export function normalizeConcurrencyPolicy(
  input: ConcurrencyPolicyInput = {},
  env: Record<string, string | undefined> = process.env,
  base?: ResolvedConcurrencyPolicy,
): ResolvedConcurrencyPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('并发配置无效：必须是配置对象');
  const fromEnv = env && Object.keys(env).length ? concurrencyPolicyFromEnv(env) : {};
  const pick = <K extends keyof ConcurrencyPolicyInput>(key: K): ConcurrencyPolicyInput[K] | undefined =>
    input[key] !== undefined ? input[key] : fromEnv[key] !== undefined ? fromEnv[key] : base?.[key as keyof ResolvedConcurrencyPolicy] as ConcurrencyPolicyInput[K] | undefined;

  const perHarness: Record<string, number> = {...(base?.perHarness ?? {}), ...(fromEnv.perHarness ?? {})};
  for (const [harness, limit] of Object.entries(input.perHarness ?? {})) {
    if (!harness.trim()) throw Error('并发配置无效：perHarness 键不能为空');
    perHarness[harness] = positiveInt(limit, `perHarness[${harness}]`);
  }
  for (const [harness, limit] of Object.entries(perHarness)) perHarness[harness] = positiveInt(limit, `perHarness[${harness}]`);

  const perModel: Record<string, number> = {...(base?.perModel ?? {}), ...(fromEnv.perModel ?? {})};
  for (const [key, limit] of Object.entries(input.perModel ?? {})) {
    if (!key.trim() || key.length > 512) throw Error('并发配置无效：perModel 键无效');
    perModel[key] = positiveInt(limit, `perModel[${key}]`);
  }
  for (const [key, limit] of Object.entries(perModel)) perModel[key] = positiveInt(limit, `perModel[${key}]`);

  const sharedInput = input.sharedGroups !== undefined ? input.sharedGroups : fromEnv.sharedGroups !== undefined ? fromEnv.sharedGroups : base?.sharedGroups;
  return {
    globalMax: positiveInt(pick('globalMax') ?? DEFAULT_GLOBAL_MAX, 'globalMax'),
    perParentMax: positiveInt(pick('perParentMax') ?? DEFAULT_PER_PARENT_MAX, 'perParentMax'),
    perHarness,
    defaultPerHarness: positiveInt(pick('defaultPerHarness') ?? DEFAULT_PER_HARNESS_MAX, 'defaultPerHarness'),
    perModel,
    sharedGroups: normalizeSharedGroups(sharedInput),
    maxQueue: nonNegativeInt(pick('maxQueue') ?? DEFAULT_MAX_QUEUE, 'maxQueue'),
  };
}

/** Every per-model limit applying to a model: full-id key, then bare-name key. */
export function perModelLimitsFor(policy: ResolvedConcurrencyPolicy, model: string): Array<{key: string; limit: number}> {
  const out: Array<{key: string; limit: number}> = [];
  const full = policy.perModel[model];
  if (full !== undefined) out.push({key: model, limit: full});
  const bare = bareModelName(model);
  if (bare !== model && policy.perModel[bare] !== undefined) out.push({key: bare, limit: policy.perModel[bare]});
  return out;
}

function matchesModelKey(key: string, model: string): boolean {
  if (key === model) return true;
  // A bare-name key matches the same bare model under any harness.
  if (!key.includes('::')) return bareModelName(model) === key;
  return false;
}

/** Does this task draw on the shared group's single slot budget? */
export function matchesSharedGroup(group: SharedConcurrencyGroup, harness: string, model: string): boolean {
  if (group.harnesses.includes(harness)) return true;
  for (const entry of group.models) if (matchesModelKey(entry, model)) return true;
  for (const entry of group.members) {
    if (entry === harness || matchesModelKey(entry, model)) return true;
    // A bare member matching a known harness name is a harness member.
    if (!entry.includes('::') && KNOWN_HARNESSES.has(entry.toLowerCase()) && entry.toLowerCase() === harness) return true;
  }
  return false;
}

export function sharedGroupsFor(policy: ResolvedConcurrencyPolicy, model: string): SharedConcurrencyGroup[] {
  const harness = harnessOfModel(model);
  return policy.sharedGroups.filter(group => matchesSharedGroup(group, harness, model));
}

function countWhere(active: readonly ActiveTaskRef[], predicate: (task: ActiveTaskRef) => boolean): number {
  let count = 0;
  for (const task of active) if (predicate(task)) count++;
  return count;
}

// Capacity shared by every candidate in this harness, before model discovery.
export function evaluateHarnessConcurrency(
  policy: ResolvedConcurrencyPolicy,
  active: readonly ActiveTaskRef[],
  parentId: string,
  harness: string,
) {
  const blocks: ConcurrencyBlock[] = [];
  const reasons: string[] = [];
  const perParent = countWhere(active, task => task.parentId === parentId);
  const parentPi = harness === 'pi'
    ? countWhere(active, task => task.parentId === parentId && (task.harness ?? harnessOfModel(task.model)) === 'pi')
    : 0;
  const perHarnessLimit = policy.perHarness[harness] ?? policy.defaultPerHarness;
  const perHarness = countWhere(active, task => (task.harness ?? harnessOfModel(task.model)) === harness);

  // Rust WASM evaluates all harness-level limits synchronously in one call.
  const mask = gatewayPolicy.concurrency_harness_gate(
    active.length,
    policy.globalMax,
    perParent,
    policy.perParentMax,
    harness === 'pi' ? 1 : 0,
    parentPi,
    PI_PER_PARENT_MAX,
    perHarness,
    perHarnessLimit,
  );
  if (mask & 1) {
    blocks.push({dimension: 'global', limit: policy.globalMax, active: active.length});
    reasons.push(`统一并发已达上限 globalMax=${policy.globalMax}`);
  }
  if (mask & 2) {
    blocks.push({dimension: 'perParent', limit: policy.perParentMax, active: perParent, key: parentId});
    reasons.push(`父会话并发已达上限 perParentMax=${policy.perParentMax}`);
  }
  if (mask & 4) {
    blocks.push({dimension: 'perParent', limit: PI_PER_PARENT_MAX, active: parentPi, key: parentId});
    reasons.push(`父会话 Pi 并发已达上限 ${PI_PER_PARENT_MAX}`);
  }
  if (mask & 8) {
    blocks.push({dimension: 'perHarness', limit: perHarnessLimit, active: perHarness, key: harness});
    reasons.push(`Harness 并发已达上限 perHarness[${harness}]=${perHarnessLimit}`);
  }
  return {blocks, reasons};
}

export function evaluateConcurrency(
  policy: ResolvedConcurrencyPolicy,
  active: readonly ActiveTaskRef[],
  candidate: {parentId: string; model: string},
): ConcurrencyDecision {
  const {blocks, reasons} = evaluateHarnessConcurrency(policy, active, candidate.parentId, harnessOfModel(candidate.model));
  for (const {key, limit} of perModelLimitsFor(policy, candidate.model)) {
    const perModel = countWhere(active, task => matchesModelKey(key, task.model));
    if (gatewayPolicy.concurrency_model_gate(perModel, limit) !== 0) {
      blocks.push({dimension: 'perModel', limit, active: perModel, key});
      reasons.push(`模型并发已达上限 perModel[${key}]=${limit}`);
    }
  }
  const groups = sharedGroupsFor(policy, candidate.model);
  for (const group of groups) {
    const inGroup = countWhere(active, task => matchesSharedGroup(group, task.harness ?? harnessOfModel(task.model), task.model));
    if (gatewayPolicy.concurrency_shared_group_gate(inGroup, group.max) !== 0) {
      blocks.push({dimension: 'sharedGroup', limit: group.max, active: inGroup, group: group.name});
      reasons.push(`共享配额组 ${group.name} 已达上限 max=${group.max}`);
    }
  }
  return {admitted: blocks.length === 0, reasons, blocks, sharedGroups: groups.map(group => group.name)};
}

/**
 * Greedy FIFO promotion scan: walk the queue in order, admit every task that
 * fits the capacity left by the running set plus the tasks admitted earlier
 * in this same scan, and keep scanning past tasks that still do not fit (a
 * pi-blocked head must not starve a codex task behind it).
 */
export function findPromotable(
  policy: ResolvedConcurrencyPolicy,
  active: readonly ActiveTaskRef[],
  queued: readonly QueuedTaskRef[],
): QueuedTaskRef[] {
  const virtual: ActiveTaskRef[] = [...active];
  const promotable: QueuedTaskRef[] = [];
  for (const candidate of queued) {
    if (evaluateConcurrency(policy, virtual, candidate).admitted) {
      promotable.push(candidate);
      virtual.push(candidate);
    }
  }
  return promotable;
}

function tally(refs: readonly ActiveTaskRef[], policy: ResolvedConcurrencyPolicy) {
  const byParent: Record<string, number> = {}, byHarness: Record<string, number> = {}, byModel: Record<string, number> = {}, bySharedGroup: Record<string, number> = {};
  for (const ref of refs) {
    byParent[ref.parentId] = (byParent[ref.parentId] ?? 0) + 1;
    const harness = ref.harness ?? harnessOfModel(ref.model);
    byHarness[harness] = (byHarness[harness] ?? 0) + 1;
    byModel[ref.model] = (byModel[ref.model] ?? 0) + 1;
    for (const group of sharedGroupsFor(policy, ref.model)) bySharedGroup[group.name] = (bySharedGroup[group.name] ?? 0) + 1;
  }
  return {byParent, byHarness, byModel, bySharedGroup};
}

/** Assemble the live pool snapshot exposed to catalogs and task routes. */
export function buildConcurrencyStatus(
  policy: ResolvedConcurrencyPolicy,
  active: readonly ActiveTaskRef[],
  queued: readonly QueuedTaskRef[],
  sampledAt = new Date().toISOString(),
): ConcurrencyStatus {
  const activeTally = tally(active, policy);
  const queuedTally = tally(queued, policy);
  return {
    policy,
    activeCount: active.length,
    queuedCount: queued.length,
    active: {total: active.length, ...activeTally},
    queued: {total: queued.length, ...queuedTally},
    queue: queued.map((ref, index) => ({
      ...(ref.taskId ? {taskId: ref.taskId} : {}),
      ...(ref.roundId ? {roundId: ref.roundId} : {}),
      parentId: ref.parentId,
      model: ref.model,
      harness: ref.harness ?? harnessOfModel(ref.model),
      queueReason: ref.queueReason ?? null,
      queuePosition: index + 1,
      queuedAt: ref.queuedAt ?? null,
    })),
    sampledAt,
  };
}

/** The slice of a live status that describes one concrete model id. */
export function concurrencyForModel(status: ConcurrencyStatus, model: string): ModelConcurrencyInfo {
  const harness = harnessOfModel(model);
  const limits = perModelLimitsFor(status.policy, model);
  return {
    harness,
    model,
    globalMax: status.policy.globalMax,
    perParentMax: harness === 'pi' ? Math.min(PI_PER_PARENT_MAX, status.policy.perParentMax) : status.policy.perParentMax,
    perHarnessMax: status.policy.perHarness[harness] ?? status.policy.defaultPerHarness,
    perModelMax: limits.length ? Math.min(...limits.map(entry => entry.limit)) : null,
    sharedGroups: sharedGroupsFor(status.policy, model).map(group => ({
      name: group.name,
      max: group.max,
      active: status.active.bySharedGroup[group.name] ?? 0,
      queued: status.queued.bySharedGroup[group.name] ?? 0,
    })),
    activeByHarness: status.active.byHarness[harness] ?? 0,
    queuedByHarness: status.queued.byHarness[harness] ?? 0,
    activeByModel: Object.entries(status.active.byModel).filter(([key]) => matchesModelKey(model, key) || key === model).reduce((sum, [, count]) => sum + count, 0),
    queuedByModel: Object.entries(status.queued.byModel).filter(([key]) => matchesModelKey(model, key) || key === model).reduce((sum, [, count]) => sum + count, 0),
  };
}

// ---------------------------------------------------------------------------
// Process-wide status provider.
// The task service registers its live status here; catalogs (which are built
// before/independently of the task service) read it at snapshot time. This
// keeps catalog -> scheduler -> tasks free of an import cycle, and a second
// registration simply replaces the first (the gateway runs one service).
type StatusProvider = () => ConcurrencyStatus | Promise<ConcurrencyStatus>;
let statusProvider: StatusProvider | undefined;

export function setConcurrencyStatusProvider(provider: StatusProvider | undefined): void {
  statusProvider = provider;
}

export function getConcurrencyStatusProvider(): StatusProvider | undefined {
  return statusProvider;
}

export async function registeredConcurrencyStatus(): Promise<ConcurrencyStatus | undefined> {
  if (!statusProvider) return undefined;
  try { return await statusProvider(); } catch { return undefined; }
}

/** Status synthesized from policy + env alone (no live tasks known). */
export function policyOnlyConcurrencyStatus(policy?: ResolvedConcurrencyPolicy): ConcurrencyStatus {
  return buildConcurrencyStatus(policy ?? normalizeConcurrencyPolicy(), [], []);
}

export const ecnuMaxModel = 'pi::ecnu/ecnu-max';
export const ecnuMaxSlots = 3;
export const deepseekModel='pi::opencode/deepseek-v4.1-flash';
export const museModel='pi::opencode/muse-ember-1.1';
export const isEcnuMax=(model?:string|null)=>!!model&&/(?:^|[:/])ecnu-max$/i.test(model);
// Different harnesses expose the same upstream under different provider IDs.
export function generalModelFamily(model:string){
  if(!/^(pi|zcode)::/.test(model))return;
  if(isEcnuMax(model))return ecnuMaxModel;
  if(model.endsWith('/deepseek-v4.1-flash'))return deepseekModel;
  if(model.endsWith('/muse-ember-1.1'))return museModel;
}

export function ecnuOffPeak(time:number){
  const day=new Date(time+8*3600000);
  return day.getUTCDay()===0||day.getUTCDay()===6||day.getUTCHours()<8||day.getUTCHours()>=22;
}

export type PiBackoff={model:string;kind:'capacity'|'rate'|'service'|'quota'|'auth';failedAt:number;untilMs:number;occupied:number};
export function piFailureKind(error:string):PiBackoff['kind']|undefined{
  if(/并发|concurren|simultaneous/i.test(error))return 'capacity';
  if(/\b402\b|quota|insufficient[ _-]?(balance|credits?)|额度|配额|余额不足|credits? (exhausted|depleted)/i.test(error))return 'quota';
  if(/\b429\b|rate.limit|请求过于频繁|限流/i.test(error))return 'rate';
  if(/\b401\b|invalid.api.key|authentication.error|密钥无效/i.test(error))return 'auth';
  if(/\b5\d\d\b|upstream|模型渠道暂不可用|fetch failed|ECONNRESET|ETIMEDOUT|service unavailable|network error|连接超时/i.test(error))return 'service';
}

// Snapshot the tariff once for a batch. Explicit tasks reserve their slots first.
export function defaultPiDispatch(time: number, ecnuSlots: number, ecnuBlock='ecnu_capacity') {
  const beijing = new Date(time + 8 * 3600000);
  const weekday = beijing.getUTCDay() >= 1 && beijing.getUTCDay() <= 5;
  const hour = beijing.getUTCHours();
  const date = beijing.toISOString().slice(0, 10);
  const holiday = date.startsWith('2026-') && [
    ['01-01','01-03'], ['02-15','02-23'], ['04-04','04-06'], ['05-01','05-05'],
    ['06-19','06-21'], ['09-25','09-27'], ['10-01','10-07'],
  ].some(([from, to]) => date.slice(5) >= from && date.slice(5) <= to);
  const schoolOffPeak = ecnuOffPeak(time);
  const deepseekPeak = weekday && !holiday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
  return () => {
    if (schoolOffPeak && ecnuSlots > 0) {
      ecnuSlots--;
      return {model:ecnuMaxModel,reason:'ecnu_off_peak'};
    }
    return deepseekPeak ? {model:museModel,reason:'deepseek_peak'}
      : {model:deepseekModel,reason:schoolOffPeak?ecnuBlock:'deepseek_off_peak'};
  };
}
