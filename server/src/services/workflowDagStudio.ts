import {execFile, spawn, type ChildProcess} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, statSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {buildContextInheritance, evaluateDagReadiness, validateDagGraph, type DagNodeInput, type DagNodeState} from './dagScheduler.js';
import {inspectGitDiff, observeCommandNode, observeDiffNode, observeHandoffNode, runDeterministicNode, type CommandExecutor, type CommandResult, type DeterministicNode, type GitInspector, type LeaseRegistryLike, type NodeResult} from './deterministicNodes.js';
import {batchScopeKey, normalizeLeasePath, projectScopeKey, type ArtifactRegistry, type CollaborationArtifact} from './collaborationArtifacts.js';
import {runSqliteWriteSync} from './sqliteWriteRetry.js';
import {rustRead} from './rustRead.js';
import {gatewayPolicy} from './gatewayPolicy.js';
import {HuddleMailWriter} from './huddleSubagents.js';
import type {CrossHarnessTasks, DagPollProjection} from './crossHarnessTasks.js';

// Workflow Studio DAG runs (/api/console-management/workflow-studio/dag/...).
// One persisted run drives a mixed graph: agent nodes are dispatched through
// CrossHarnessTasks batches (their scheduling, leases, cancellation and
// status), deterministic nodes run through runDeterministicNode, and
// readiness/context come from dagScheduler. The run record is the durable
// plan: a batch id is persisted before dispatch and task/round ids right
// after, so a gateway restart resumes polling/nodes instead of re-dispatching.

export type DagStudioNodeType = 'agent' | 'diff' | 'condition' | 'barrier' | 'handoff' | 'build' | 'test' | 'verify';
// Base types run without any client-supplied command. build/test/verify are
// command presets: the client only picks the type, and execution is the
// fixed server-side `npm run <same-name>` for the parent's trusted project
// (see deterministicCommandNode) — never client commands/args/cwd/env.
export const DAG_STUDIO_ENABLED_TYPES: readonly DagStudioNodeType[] = ['agent', 'diff', 'condition', 'barrier', 'handoff'];
export const DAG_STUDIO_COMMAND_TYPES = ['build', 'test', 'verify'] as const satisfies readonly DagStudioNodeType[];
/** Default acceptance chain appended to multi-agent runs (see withDefaultAcceptanceChain). */
export const DAG_ACCEPTANCE_NODE_IDS = {
  diff: 'acceptance-diff', build: 'acceptance-build', test: 'acceptance-test', handoff: 'acceptance-handoff',
} as const;
export const DAG_ACCEPTANCE_SUMMARY = '自动验收包：汇总 diff 与 npm build/test 的退出码、耗时和变更文件（见证据）';
const ALL_NODE_TYPES: readonly string[] = [...DAG_STUDIO_ENABLED_TYPES, ...DAG_STUDIO_COMMAND_TYPES];
export type DagStudioContextMode = 'none' | 'handoff' | 'selective';
export type DagStudioMode = 'all_success' | 'all_settled' | 'any_success';
export type DagStudioRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'blocked';
type DagStudioNodeStatus = DagStudioRunStatus | 'skipped';

export interface DagStudioCondition {
  field: 'success' | 'exitCode' | 'diffStat.filesChanged' | 'status';
  equals?: boolean | number | string;
  gt?: number;
}

export interface DagStudioNode {
  id: string;
  type: DagStudioNodeType;
  dependsOn: string[];
  label?: string;
  model?: string;
  effort?: string;
  text?: string;
  contextMode?: DagStudioContextMode;
  paths?: string[];
  mode?: DagStudioMode;
  condition?: DagStudioCondition;
  summary?: string;
  status?: DagStudioNodeStatus;
  taskId?: string;
  batchId?: string;
  error?: string;
  evidence?: Record<string, unknown>;
  waitingReason?: string;
  leasePaths?: string[];
  /** Server-generated default acceptance node (client input rejects this key). */
  autoAcceptance?: boolean;
}

export interface DagStudioRun {
  id: string;
  title: string;
  parentId: string;
  projectPath: string;
  wakeOn: 'each' | 'all';
  status: DagStudioRunStatus;
  createdAt: string;
  updatedAt: string;
  nodes: DagStudioNode[];
  batchId?: string;
  error?: string;
  /** False only when the submitter unchecked the default acceptance chain (omitted = enabled). */
  autoAccept?: boolean;
}

export interface DagStudioStartInput {
  parentId: string;
  requestId: string;
  title?: string;
  wakeOn?: 'each' | 'all';
  nodes: DagStudioNode[];
  /** Default true (also when omitted, for older clients): multi-agent runs get the acceptance chain. False keeps the submitted graph exact. */
  autoAccept?: boolean;
}

export interface DagStudioParentInfo {
  id: string; title: string; projectPath: string;
  /** Host-computed hint (saved full-access policy + trusted project); stripped from catalog output. */
  commandAccess?: boolean;
}
export interface DagStudioCatalogParent extends DagStudioParentInfo { commandTypes: string[] }
/** Host recheck for command presets: mirrors the delegation policy precedence. */
export interface DagCommandAccess { allowed: boolean; projectPath: string }
export interface DagCommandRuntime { nodeExe: string; npmCli: string }
export interface DagStudioModelInfo { model: string; name: string; reasoningEfforts: string[] }

type CommandScriptFlags = Partial<Record<typeof DAG_STUDIO_COMMAND_TYPES[number], '1'>>;

type CommandPlanRequest = {
  accessResolver: boolean;
  access: {allowed: boolean; projectPath: string | null} | null;
  projectPath: string;
  runtime: {nodeExe: string; npmCli: string} | null;
  scripts: CommandScriptFlags | null;
  requestedType?: DagStudioNodeType;
  nodeId?: string;
  runId?: string;
  leaseScopeKey?: string;
};

type CommandPlanResult = {
  types: string[];
  preset: DeterministicNode | null;
  error: string | null;
};

const COMMAND_TIMEOUT_MS = 600_000;
const BUILD_LEASE_TTL_MS = COMMAND_TIMEOUT_MS + 60_000;

export class DagStudioError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

class DagStudioReadError extends DagStudioError {
  constructor(mode: string, primary: unknown, fallback: unknown) {
    const text = (error: unknown) => boundedText(error instanceof Error ? error.message : String(error), 160);
    super(503, `DAG 运行读取失败（${mode}）：主读 ${text(primary)}；回退 ${text(fallback)}`);
    this.name = 'DagStudioReadError';
  }
}

function isRunListPayload(value: unknown): value is {runs: DagStudioRun[]} {
  return isRecord(value) && Array.isArray(value.runs);
}

function isInternalRunListPayload(value: unknown): value is {runs: InternalRun[]} {
  return isRecord(value) && Array.isArray(value.runs);
}

function isRunPayload(value: unknown): value is {run: DagStudioRun | null} {
  return isRecord(value) && 'run' in value && (value.run === null || isRecord(value.run));
}

function isInternalRunPayload(value: unknown): value is {run: InternalRun | null} {
  return isRecord(value) && 'run' in value && (value.run === null || isRecord(value.run));
}

type StudioStepPlan = {
  next: number;
  deterministic: number | null;
  agents: number[];
  updates: Array<{i:number; status:'queued' | 'blocked' | 'skipped'; reason:string}>;
};
/** Rust-computed execution bundle for the selected deterministic node. */
interface DeterministicBundle {
  nodeId?: string;
  type?: string;
  upstreamResults?: NodeResult[];
  leasedPaths?: string[];
  handoff?: {producerTaskId?: string; summary?: string; files?: string[]};
}
type InternalNode = DagStudioNode & { status: DagStudioNodeStatus; roundId?: string; dispatchText?: string };
interface InternalRun {
  id: string;
  requestId: string;
  fingerprint: string;
  title: string;
  parentId: string;
  projectPath: string;
  wakeOn: 'each' | 'all';
  status: DagStudioRunStatus;
  createdAt: string;
  updatedAt: string;
  nodes: InternalNode[];
  batchId?: string;
  error?: string;
  autoAccept?: boolean;
  waveSeq: number;
  stopRequested?: boolean;
}

type BatchBindingItem = {batchId: string; parentId: string; key: string; taskId?: string};
type BatchBindingOutcome =
  | {status: 'found'; taskId: string; roundId?: string}
  | {status: 'missing'}
  | {status: 'failed'};
type TaskPort = Pick<CrossHarnessTasks, 'batchStart' | 'batchBinding' | 'inspect' | 'stop' | 'cancelQueuedBatchRound'> & {
  linked?: CrossHarnessTasks['linked'];
  batchBindings?: (items: BatchBindingItem[]) => Promise<Array<{taskId: string; roundId: string} | null>>;
  dagPollProjections?: (items: Array<{taskId: string; roundId: string; parentId?: string}>) => Promise<Array<DagPollProjection | null>>;
};
type DispatchIntent = Parameters<TaskPort['batchStart']>[0];

export interface WorkflowDagStudioDeps {
  file: string;
  tasks: TaskPort;
  artifacts: ArtifactRegistry;
  resolveParent: (parentId: string) => Promise<DagStudioParentInfo>;
  listParents: () => Promise<DagStudioParentInfo[]> | DagStudioParentInfo[];
  listModels: () => Promise<DagStudioModelInfo[]>;
  deterministicExecutor?: CommandExecutor;
  gitInspector?: GitInspector;
  /** Rechecks saved full-access + unrestricted policy and trusted project path for one parent. */
  resolveCommandAccess?: (parentId: string, projectPath: string) => Promise<DagCommandAccess>;
  commandRuntime?: () => DagCommandRuntime | undefined;
  writeLeases?: LeaseRegistryLike;
  pollIntervalMs?: number;
}

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;
const NODE_KEYS = new Set(['id', 'type', 'dependsOn', 'label', 'model', 'effort', 'text', 'contextMode', 'paths', 'mode', 'condition', 'summary']);
const CONDITION_KEYS = new Set(['field', 'equals', 'gt']);
const TERMINAL_RUN = new Set<DagStudioRunStatus>(['succeeded', 'failed', 'cancelled', 'blocked']);
const TERMINAL_NODE = new Set<DagStudioNodeStatus>(['succeeded', 'failed', 'cancelled', 'blocked', 'skipped']);
const MAX_NODES = 64;
const SUMMARY_LIMIT = 4000;

export function dagRunScopeKey(runId: string): string { return `workflow-dag:${runId}`; }

function isSensitiveContextPath(segments: string[]): boolean {
  if (segments.includes('.git')) return true;
  const base = (segments.at(-1) ?? '').toLowerCase();
  return base.startsWith('.env') || base === 'auth.json' || base === 'credentials' || base === 'credentials.json'
    || base === 'id_rsa' || base === 'id_ed25519' || /\.(pem|key|p12|pfx)$/.test(base);
}

/** Preserve JS Object.entries order and JSON.stringify rendering across the Rust JSON bridge. */
function renderVerificationEntries(verification: Record<string, unknown>): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(verification)) {
    if (value === undefined) continue;
    entries.push([key, typeof value === 'string' ? value : String(JSON.stringify(value))]);
  }
  return entries;
}

/**
 * Realpath containment mirroring workspaceFiles.resolveWorkspacePath: the
 * nearest existing ancestor must resolve inside the real project root (so
 * junctions/symlinks cannot escape), and the full target must exist there.
 */
async function realpathInsideRoot(realRoot: string, lexical: string): Promise<string | undefined> {
  const outside = (target: string) => { const rel = path.relative(realRoot, target); return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); };
  let ancestor = lexical;
  for (;;) {
    try { ancestor = await fs.realpath(ancestor); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  if (outside(ancestor)) return undefined;
  const real = await fs.realpath(lexical).catch(() => undefined);
  return real && !outside(real) ? real : undefined;
}

/** Same-name npm scripts of the project root package.json, bounded and inside the project. */
export async function readPackageScripts(projectPath: string): Promise<Record<string, string> | undefined> {
  let realRoot: string;
  try { realRoot = await fs.realpath(projectPath); } catch { return undefined; }
  const target = await realpathInsideRoot(realRoot, path.join(projectPath, 'package.json')).catch(() => undefined);
  if (!target) return undefined;
  const info = await fs.stat(target).catch(() => undefined);
  if (!info?.isFile() || info.size > 256 * 1024) return undefined;
  let parsed: unknown;
  const handle = await fs.open(target, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(info.size);
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
    parsed = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch { return undefined; } finally { await handle.close(); }
  if (!isRecord(parsed) || !isRecord(parsed.scripts)) return undefined;
  const scripts: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.scripts)) if (typeof value === 'string' && value.trim()) scripts[name] = value;
  return scripts;
}

const CHILD_ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'SystemRoot', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'LC_ALL', 'TZ', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROGRAMFILES', 'ProgramW6432', 'ProgramData',
  // The gateway's own node locator for its PATH shim: a node executable
  // path chosen by the host, not a credential.
  'CODEX_MOBILE_CONTROL_PI_NODE',
]);
const CHILD_ENV_DENY = /SECRET|TOKEN|PASS(word)?|CREDENTIAL|AUTH|API_?KEY|PRIVATE/i;
/** Child-process environment for preset commands: allowlisted OS/tooling vars only, never host credentials. */
export function sanitizedChildEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  // Windows preserves the original spelling (e.g. ComSpec, Path) when
  // enumerating keys. Direct lookup respects its case-insensitive names.
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined && !CHILD_ENV_DENY.test(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) if (!CHILD_ENV_DENY.test(key)) env[key] = value;
  return env;
}

/** Runtime for one candidate node executable: bundled npm CLI layouts only. */
export function commandRuntimeFromNodeExe(nodeExe: string): DagCommandRuntime | undefined {
  if (!path.isAbsolute(nodeExe)) return undefined;
  try { if (!statSync(nodeExe).isFile()) return undefined; } catch { return undefined; }
  const dir = path.dirname(nodeExe);
  const candidates = [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) return {nodeExe: path.resolve(nodeExe), npmCli: path.resolve(candidate)}; } catch { /* try next layout */ }
  }
  return undefined;
}

export function parseNodeInstallPath(regQueryOutput: string): string | undefined {
  const match = /InstallPath\s+REG_SZ\s+(.+)/.exec(regQueryOutput);
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}

function execFileText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, {timeout: 3000, windowsHide: true, shell: false, encoding: 'utf8'}, (_error, stdout) => resolve(typeof stdout === 'string' ? stdout : ''));
  });
}

/** Windows Node.js InstallPath values, read via the System32 reg.exe only. */
async function windowsNodeInstallPaths(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  try { if (!statSync(regExe).isFile()) return []; } catch { return []; }
  const installPaths: string[] = [];
  for (const key of ['HKLM\\SOFTWARE\\Node.js', 'HKLM\\SOFTWARE\\WOW6432Node\\Node.js', 'HKCU\\SOFTWARE\\Node.js']) {
    const installPath = parseNodeInstallPath(await execFileText(regExe, ['query', key, '/v', 'InstallPath']));
    if (installPath) installPaths.push(installPath);
  }
  return installPaths;
}

/**
 * Trusted node/npm runtime discovery — never PATH or project-relative
 * lookup. Sources, in order: this process's own executable layouts, the
 * host-set CODEX_MOBILE_CONTROL_PI_NODE absolute path, then the locally
 * installed Node.js directory from the Windows registry InstallPath. The
 * installed gateway runs a bundled runtime node.exe with no npm beside
 * it, so the registry source is what makes presets available there.
 */
export async function resolveDefaultCommandRuntime(): Promise<DagCommandRuntime | undefined> {
  return commandRuntimeFromNodeExe(process.execPath)
    ?? commandRuntimeFromNodeExe(process.env.CODEX_MOBILE_CONTROL_PI_NODE ?? '')
    ?? (await windowsNodeInstallPaths()).map((installPath) => commandRuntimeFromNodeExe(path.join(installPath, 'node.exe'))).find(Boolean);
}

function killChildTree(child: ChildProcess): void {
  if (!child.pid) { child.kill(); return; }
  if (process.platform === 'win32') {
    try {
      const killer = spawn(path.join(process.env.SystemRoot!, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
      killer.on('error', () => child.kill());
      return;
    } catch { child.kill(); }
    return;
  }
  child.kill();
}

/** Real lease paths from a task's persisted writablePaths (JSON string or array). */
function parseLeasePaths(value: unknown): string[] | undefined {
  let parsed: unknown = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { return undefined; } }
  if (!Array.isArray(parsed)) return undefined;
  const paths = parsed.filter((item): item is string => typeof item === 'string' && Boolean(item));
  return paths.length ? paths : undefined;
}

// Rust counts Unicode scalars and adds its own truncation marker. Send
// one extra scalar so the writer can distinguish exact fits from overflow.
function pollText(value: string | undefined, limit: number) {
  if (!value || value.length <= limit) return value;
  return Array.from(value.slice(0, (limit + 1) * 2)).slice(0, limit + 1).join('');
}

type PollInspectionFields = {
  state?: string;
  writablePaths?: string | null;
  result?: string | null;
  error?: string | null;
  queueReason?: string | null;
};

function compactPollInspection(inspected: PollInspectionFields) {
  const {state, writablePaths, result} = inspected;
  const fields = {state, writablePaths};
  if (state === 'queued') {
    return {...fields, queueReason: pollText('queueReason' in inspected ? inspected.queueReason ?? undefined : undefined, 200)};
  }
  if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled') {
    return {...fields, result: pollText(result ?? undefined, SUMMARY_LIMIT), error: pollText('error' in inspected ? inspected.error ?? undefined : undefined, 1000)};
  }
  return fields;
}

function boundedText(value: unknown, limit = SUMMARY_LIMIT): string {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}…（已截断）`;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string, unknown>)[key]]))
    : item);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function commandScriptFlags(scripts: Record<string, string> | undefined): CommandScriptFlags | null {
  if (!scripts) return null;
  const flags: CommandScriptFlags = {};
  for (const type of DAG_STUDIO_COMMAND_TYPES) {
    const value = scripts[type];
    if (typeof value === 'string' && value.trim() !== '') flags[type] = '1';
  }
  return flags;
}

function planCommandLocal(request: CommandPlanRequest): CommandPlanResult {
  const runtime = request.runtime
    && typeof request.runtime.nodeExe === 'string' && request.runtime.nodeExe
    && typeof request.runtime.npmCli === 'string' && request.runtime.npmCli
    ? request.runtime : null;
  let setupFailure: string | undefined;
  if (!request.accessResolver) setupFailure = '命令预设不可用：未配置命令权限复核';
  else if (!request.access || request.access.allowed !== true) setupFailure = '命令预设不可用：父会话未保存完全访问权限或策略受限';
  else if (typeof request.access.projectPath !== 'string' || typeof request.projectPath !== 'string'
    || request.access.projectPath !== request.projectPath) setupFailure = '命令预设不可用：项目路径复核不一致';
  else if (!runtime) setupFailure = '命令预设不可用：未找到受信任的 node/npm CLI';
  const types: string[] = setupFailure ? [] : DAG_STUDIO_COMMAND_TYPES
    .filter((type) => Boolean(request.scripts?.[type]));
  let error: string | null = null;
  let preset: DeterministicNode | null = null;
  if (request.requestedType !== undefined) {
    const type = request.requestedType;
    if (!(DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(type)) {
      error = `命令预设不可用：不支持的节点类型 ${type}`;
    } else if (setupFailure) {
      error = setupFailure;
    } else if (!types.includes(type)) {
      error = `项目 package.json 缺少同名 script：npm run ${type}`;
    } else {
      const nodeId = typeof request.nodeId === 'string' && request.nodeId ? request.nodeId : undefined;
      if (!nodeId || !runtime) {
        error = '命令预设不可用：缺少节点标识';
      } else if (type === 'build') {
        const runId = typeof request.runId === 'string' && request.runId ? request.runId : undefined;
        const leaseScopeKey = typeof request.leaseScopeKey === 'string' && request.leaseScopeKey ? request.leaseScopeKey : undefined;
        if (!runId || !leaseScopeKey) {
          error = '命令预设不可用：缺少构建租约上下文';
        } else {
          preset = {
            id: nodeId, type: type as DeterministicNode['type'],
            command: runtime.nodeExe, args: [runtime.npmCli, 'run', type], timeoutMs: COMMAND_TIMEOUT_MS,
            leaseScopeKey, holderTaskId: `${runId}:${nodeId}`, leaseTtlMs: BUILD_LEASE_TTL_MS,
          };
        }
      } else {
        preset = {
          id: nodeId, type: type as DeterministicNode['type'],
          command: runtime.nodeExe, args: [runtime.npmCli, 'run', type], timeoutMs: COMMAND_TIMEOUT_MS,
        };
      }
    }
  }
  return {types, preset, error};
}

function parseCommandPlanResult(value: unknown, request: CommandPlanRequest): CommandPlanResult | undefined {
  if (!isRecord(value)) return undefined;
  if (!Array.isArray(value.types) || value.types.some((type) => typeof type !== 'string'
    || !(DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(type))) return undefined;
  const types = value.types as string[];
  const rawError = value.error;
  if (rawError !== null && rawError !== undefined && typeof rawError !== 'string') return undefined;
  const error = typeof rawError === 'string' ? rawError : null;
  const requestedType = request.requestedType;
  if (requestedType === undefined) return {types, preset: null, error};
  if (error !== null) return {types, preset: null, error};
  const rawPreset = value.preset;
  if (!isRecord(rawPreset)) return undefined;
  const id = rawPreset.id;
  const type = rawPreset.type;
  const command = rawPreset.command;
  const rawArgs = rawPreset.args;
  const timeoutMs = rawPreset.timeoutMs;
  if (typeof id !== 'string' || id !== request.nodeId
    || typeof type !== 'string' || type !== requestedType
    || !request.runtime || command !== request.runtime.nodeExe
    || !Array.isArray(rawArgs) || rawArgs.length !== 3 || rawArgs[0] !== request.runtime.npmCli
    || rawArgs[1] !== 'run' || rawArgs[2] !== type || timeoutMs !== COMMAND_TIMEOUT_MS
    || !types.includes(requestedType)) return undefined;
  const {leaseScopeKey, holderTaskId, leaseTtlMs} = rawPreset;
  if (requestedType === 'build' && (typeof leaseScopeKey !== 'string' || leaseScopeKey !== request.leaseScopeKey
    || holderTaskId !== request.runId + ':' + id || typeof leaseTtlMs !== 'number' || leaseTtlMs < timeoutMs)) return undefined;
  const preset: DeterministicNode = {
    id, type: type as DeterministicNode['type'], command,
    args: [...(rawArgs as string[])], timeoutMs,
    ...(typeof leaseScopeKey === 'string' ? {leaseScopeKey} : {}),
    ...(typeof holderTaskId === 'string' ? {holderTaskId} : {}),
    ...(typeof leaseTtlMs === 'number' ? {leaseTtlMs} : {}),
  };
  return {types, preset, error: null};
}

function optionalString(node: Record<string, unknown>, field: string, max: number, nodeId: string): string | undefined {
  const value = node[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new DagStudioError(400, `节点 ${nodeId} 的 ${field} 无效`);
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeDagStudioNodeFields(input: unknown): DagStudioNode[] {
  if (!Array.isArray(input) || !input.length) throw new DagStudioError(400, 'nodes 至少需要一个节点');
  if (input.length > MAX_NODES) throw new DagStudioError(400, `单个 DAG 最多 ${MAX_NODES} 个节点`);
  const nodes: DagStudioNode[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of input.entries()) {
    if (!isRecord(raw)) throw new DagStudioError(400, `节点 #${index + 1} 无效`);
    for (const key of Object.keys(raw)) if (!NODE_KEYS.has(key)) throw new DagStudioError(400, `节点包含不支持的字段：${key}`);
    const id = raw.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new DagStudioError(400, `节点 #${index + 1} 的 id 无效（仅字母、数字、下划线、短横线）`);
    if (seen.has(id)) throw new DagStudioError(400, `节点 id 重复：${id}`);
    seen.add(id);
    const type = raw.type;
    if (typeof type !== 'string' || !ALL_NODE_TYPES.includes(type)) {
      throw new DagStudioError(400, `节点 ${id} 的类型无效：${String(type)}`);
    }
    const nodeType = type as DagStudioNodeType;
    let dependsOn: string[] = [];
    if (raw.dependsOn !== undefined) {
      if (!Array.isArray(raw.dependsOn) || raw.dependsOn.length > MAX_NODES
        || raw.dependsOn.some((dep) => typeof dep !== 'string' || !ID_RE.test(dep))) {
        throw new DagStudioError(400, `节点 ${id} 的 dependsOn 无效`);
      }
      if ((raw.dependsOn as string[]).includes(id)) throw new DagStudioError(400, `节点 ${id} 不能依赖自身`);
      if (new Set(raw.dependsOn as string[]).size !== (raw.dependsOn as string[]).length) throw new DagStudioError(400, `节点 ${id} 的 dependsOn 重复`);
      dependsOn = [...(raw.dependsOn as string[])];
    }
    const label = optionalString(raw, 'label', 120, id);
    const model = optionalString(raw, 'model', 512, id);
    const effort = optionalString(raw, 'effort', 80, id);
    const text = typeof raw.text === 'string' ? raw.text : undefined;
    if (raw.text !== undefined && (typeof raw.text !== 'string' || raw.text.length > 200000)) throw new DagStudioError(400, `节点 ${id} 的 text 无效`);
    const summary = optionalString(raw, 'summary', 8000, id);
    let paths: string[] | undefined;
    if (raw.paths !== undefined) {
      if (!Array.isArray(raw.paths) || raw.paths.length > 32
        || raw.paths.some((p) => typeof p !== 'string' || !p.trim() || p.length > 1024 || /[\u0000-\u001f]/.test(p))) {
        throw new DagStudioError(400, `节点 ${id} 的 paths 无效`);
      }
      const trimmedPaths = (raw.paths as string[]).map((p) => p.trim());
      if (new Set(trimmedPaths).size !== trimmedPaths.length) throw new DagStudioError(400, `节点 ${id} 的 paths 重复`);
      paths = trimmedPaths;
    }
    let mode: DagStudioMode | undefined;
    if (raw.mode !== undefined) {
      if (raw.mode !== 'all_success' && raw.mode !== 'all_settled' && raw.mode !== 'any_success') throw new DagStudioError(400, `节点 ${id} 的 mode 无效`);
      mode = raw.mode;
    }
    let contextMode: DagStudioContextMode | undefined;
    if (raw.contextMode !== undefined) {
      if (raw.contextMode !== 'none' && raw.contextMode !== 'handoff' && raw.contextMode !== 'selective') throw new DagStudioError(400, `节点 ${id} 的 contextMode 无效`);
      contextMode = raw.contextMode;
    }
    let condition: DagStudioCondition | undefined;
    if (raw.condition !== undefined) {
      if (!isRecord(raw.condition)) throw new DagStudioError(400, `节点 ${id} 的 condition 无效`);
      for (const key of Object.keys(raw.condition)) if (!CONDITION_KEYS.has(key)) throw new DagStudioError(400, `节点 ${id} 的 condition 包含不支持的字段：${key}`);
      const field = raw.condition.field;
      if (field !== 'success' && field !== 'exitCode' && field !== 'diffStat.filesChanged' && field !== 'status') throw new DagStudioError(400, `节点 ${id} 的 condition.field 无效`);
      const hasEquals = 'equals' in raw.condition, hasGt = raw.condition.gt !== undefined;
      if (hasEquals === hasGt) throw new DagStudioError(400, `节点 ${id} 的 condition 必须恰好包含 equals 或 gt 之一`);
      if (hasGt && (typeof raw.condition.gt !== 'number' || !Number.isFinite(raw.condition.gt))) throw new DagStudioError(400, `节点 ${id} 的 condition.gt 无效`);
      if (hasEquals && !(typeof raw.condition.equals === 'boolean' || typeof raw.condition.equals === 'number' || (typeof raw.condition.equals === 'string' && raw.condition.equals.length <= 256))) throw new DagStudioError(400, `节点 ${id} 的 condition.equals 无效`);
      condition = { field, ...(hasEquals ? { equals: raw.condition.equals as DagStudioCondition['equals'] } : { gt: raw.condition.gt as number }) };
    }
    if (nodeType === 'agent') {
      if (!text?.trim()) throw new DagStudioError(400, `节点 ${id} 缺少任务内容 text`);
      if (/^\/goal\s/i.test(text.trim())) throw new DagStudioError(400, `节点 ${id} 的任务不能以 /goal 开头`);
      if (!model) throw new DagStudioError(400, `节点 ${id} 未选择模型`);
      if (/\s/.test(model)) throw new DagStudioError(400, `节点 ${id} 的模型无效`);
    }
    if (nodeType === 'handoff' && !summary && !text?.trim()) throw new DagStudioError(400, `节点 ${id} 缺少交接摘要 summary/text`);
    if (nodeType === 'condition' && !condition) throw new DagStudioError(400, `节点 ${id} 缺少 condition`);
    if (nodeType === 'condition' && dependsOn.length !== 1) throw new DagStudioError(400, `节点 ${id} 的 condition 必须恰好依赖一个前置节点`);
    if (nodeType === 'barrier' && !dependsOn.length) throw new DagStudioError(400, `节点 ${id} 的 barrier 必须依赖至少一个前置节点`);
    nodes.push({
      id, type: nodeType, dependsOn,
      ...(label ? { label } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      ...(text !== undefined ? { text: text.trim() } : {}),
      contextMode: contextMode ?? (dependsOn.length ? 'handoff' : 'none'),
      ...(paths?.length ? { paths } : {}), ...(mode ? { mode } : {}),
      ...(condition ? { condition } : {}), ...(summary ? { summary } : {}),
      // paths are context paths, never leases: leasePaths is only ever set
      // from the real batch lease paths reported by task inspect.
    });
  }
  return nodes;
}

function studioGraphInputs(nodes: DagStudioNode[]): DagNodeInput[] {
  return nodes.map((node) => ({
    nodeId: node.id,
    dependsOn: node.dependsOn,
    dependencyMode: node.mode ?? 'all_success',
    inherit: node.contextMode ?? 'none',
    ...((node.type === 'agent' || node.type === 'diff' || node.type === 'condition' || node.type === 'build' || node.type === 'test' || node.type === 'verify') ? { nodeKind: node.type } : {}),
    ...(node.contextMode === 'selective' ? { selectiveSource: { files: node.paths ?? [] } } : {}),
  }));
}

/** Validate and normalize client nodes. Unknown keys (command/cwd/env/…) are rejected. */
export function normalizeDagStudioNodes(input: unknown): DagStudioNode[] {
  const nodes = normalizeDagStudioNodeFields(input);
  const validation = validateDagGraph(studioGraphInputs(nodes));
  if (!validation.valid) throw new DagStudioError(400, `DAG 图无效：${validation.errors.map((error) => error.message).join('；')}`);
  return nodes;
}

/**
 * Default acceptance chain for multi-agent runs: diff -> npm build/test
 * (only when permitted and the same-name script exists, i.e. the type is
 * in availableCommandTypes) -> structured handoff pack. Types the client
 * already supplied are never duplicated or rewired. Every appended node
 * explicitly waits for every original leaf (chain predecessor plus all
 * leaves), so an early explicit diff/build/test can never let the chain
 * start while another leaf branch is still running; only the appended
 * nodes gain those edges, submitted nodes keep their exact dependsOn.
 * Single-agent runs keep their exact submitted shape, and the MAX_NODES
 * cap is honored by
 * appending only the fitting prefix of the chain. Appended nodes are
 * marked autoAcceptance so the UI can show them and execution can build
 * the structured pack; client input can never set that marker.
 */
export function withDefaultAcceptanceChain(nodes: DagStudioNode[], availableCommandTypes: readonly string[]): DagStudioNode[] {
  if (nodes.filter((node) => node.type === 'agent').length < 2) return [...nodes];
  const depended = new Set(nodes.flatMap((node) => node.dependsOn));
  const leaves = nodes.filter((node) => !depended.has(node.id));
  if (!leaves.length) return [...nodes];
  const result = [...nodes];
  const usedIds = new Set(nodes.map((node) => node.id));
  const freshId = (base: string): string => {
    let candidate = base;
    let seq = 2;
    while (usedIds.has(candidate)) { candidate = `${base}-${seq}`; seq += 1; }
    usedIds.add(candidate);
    return candidate;
  };
  const append = (type: DagStudioNodeType, baseId: string, label: string, dependsOn: string[], extra: Partial<DagStudioNode> = {}): string | undefined => {
    if (result.length >= MAX_NODES) return undefined;
    const id = freshId(baseId);
    result.push({ id, type, dependsOn: [...dependsOn], label, contextMode: 'none', autoAcceptance: true, ...extra });
    return id;
  };
  const existingByType = (type: DagStudioNodeType) => nodes.find((node) => node.type === type);
  const leafIds = leaves.map((node) => node.id);
  // Every appended node waits for its chain predecessor AND every
  // original leaf, in one explicit dependency set. Taking an existing
  // diff/build/test as the chain predecessor never drops the leaves:
  // an early explicit diff (depending on one agent only) must not let
  // build start while a sibling leaf agent is still running.
  const withLeaves = (chainDeps: string[]): string[] => [...new Set([...chainDeps, ...leafIds])];
  let prev: string[] = [...leafIds];
  const existingDiff = existingByType('diff');
  if (existingDiff) prev = [existingDiff.id];
  else { const id = append('diff', DAG_ACCEPTANCE_NODE_IDS.diff, '验收差异', withLeaves(prev)); if (id) prev = [id]; }
  const existingBuild = existingByType('build');
  if (existingBuild) prev = [...new Set([existingBuild.id, ...prev])];
  else if (availableCommandTypes.includes('build')) { const id = append('build', DAG_ACCEPTANCE_NODE_IDS.build, '验收构建', withLeaves(prev)); if (id) prev = [id]; }
  const existingTest = existingByType('test');
  if (existingTest) prev = [...new Set([existingTest.id, ...prev])];
  else if (availableCommandTypes.includes('test')) { const id = append('test', DAG_ACCEPTANCE_NODE_IDS.test, '验收测试', withLeaves(prev)); if (id) prev = [id]; }
  if (!existingByType('handoff') && prev.length) {
    append('handoff', DAG_ACCEPTANCE_NODE_IDS.handoff, '验收交接', withLeaves(prev), { summary: DAG_ACCEPTANCE_SUMMARY });
  }
  if (result.length === nodes.length) return [...nodes];
  const validation = validateDagGraph(studioGraphInputs(result));
  return validation.valid ? result : [...nodes];
}

export class WorkflowDagStudio {
  private db?: DatabaseSync;
  private writer?: HuddleMailWriter;
  private startPromise?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private readonly ticking = new Set<string>();
  // Consecutive-failure counters (memory only): a persistently failing
  // inspect or tick must surface as a failed node/run, never spin forever.
  private readonly inspectFailures = new Map<string, number>();
  private readonly tickFailures = new Map<string, number>();
  // In-flight preset child processes by `${runId}:${nodeId}`, plus nodes
  // whose stop landed before their child spawned (checked at spawn).
  private readonly commandChildren = new Map<string, ChildProcess>();
  private readonly abortedCommands = new Set<string>();
  // Singleflight: concurrent catalog/start/execution callers share one
  // discovery promise (the registry read is never repeated per call).
  private runtimePromise?: Promise<DagCommandRuntime | undefined>;
  private closed = false;
  private readonly pollIntervalMs: number;

  constructor(private readonly deps: WorkflowDagStudioDeps) {
    this.pollIntervalMs = deps.pollIntervalMs ?? 2000;
  }

  private database(): DatabaseSync {
    if (this.db) return this.db;
    // After close() an in-flight tick must fail visibly instead of
    // silently reopening the database behind the shutdown path.
    if (this.closed) throw new Error('WorkflowDagStudio is closed');
    mkdirSync(path.dirname(path.resolve(this.deps.file)), {recursive: true});
    const db = new DatabaseSync(this.deps.file);
    db.exec('PRAGMA busy_timeout=100');
    if (this.deps.file !== ':memory:') db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS workflow_dag_runs (
      id TEXT PRIMARY KEY, parentId TEXT NOT NULL, requestId TEXT NOT NULL,
      fingerprint TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS workflow_dag_runs_request ON workflow_dag_runs(parentId, requestId);
      CREATE INDEX IF NOT EXISTS workflow_dag_runs_status ON workflow_dag_runs(status, updatedAt);`);
    return this.db = db;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const key of [...this.commandChildren.keys()]) this.abortCommandChild(key);
    this.commandChildren.clear();
    const stopped = this.writer?.close();
    this.writer = undefined;
    try { this.db?.close(); } catch { /* already closed */ }
    this.db = undefined;
    await Promise.allSettled([stopped, this.startPromise, ...this.activeReads]);
  }

  private readonly activeReads = new Set<Promise<unknown>>();

  private async readRunData<T>(query: object): Promise<T | undefined> {
    if (this.closed) throw new Error('WorkflowDagStudio is closed');
    const pending = rustRead<T>('workflow_dag_read', {file: path.resolve(this.deps.file), ...query});
    this.activeReads.add(pending);
    try { return await pending; }
    finally { this.activeReads.delete(pending); }
  }

  // File-backed runs read through the read worker first; any read failure or
  // malformed reply retries the same projection on the writer connection via
  // dagWrite. A confirmed miss is only trusted from a valid reply, and a
  // double failure is explicit instead of falling back to Node SQLite.
  private async readRunWithFallback<T>(
    query: {mode: string; [key: string]: unknown},
    accept: (value: unknown) => value is T,
  ): Promise<T> {
    if (this.closed) throw new Error('WorkflowDagStudio is closed');
    let primaryError: unknown;
    try {
      const res = await this.readRunData<unknown>(query);
      if (this.closed) throw new Error('WorkflowDagStudio is closed');
      if (accept(res)) return res;
      primaryError = new Error('主读返回无效结果');
    } catch (error) {
      if (this.closed) throw new Error('WorkflowDagStudio is closed');
      primaryError = error;
    }
    let fallbackError: unknown;
    let pending: Promise<unknown> | undefined;
    try {
      pending = this.dagWriteRust<unknown>({action: 'read', ...query});
      this.activeReads.add(pending);
      const res = await pending;
      if (this.closed) throw new Error('WorkflowDagStudio is closed');
      if (accept(res)) return res;
      fallbackError = new Error('回退读返回无效结果');
    } catch (error) {
      if (this.closed) throw new Error('WorkflowDagStudio is closed');
      fallbackError = error;
    } finally {
      if (pending) this.activeReads.delete(pending);
    }
    throw new DagStudioReadError(query.mode, primaryError, fallbackError);
  }

  private get useRust(): boolean {
    return this.deps.file !== ':memory:';
  }

  private getWriter(): HuddleMailWriter {
    if (this.closed) throw new Error('WorkflowDagStudio is closed');
    return (this.writer ??= new HuddleMailWriter(path.resolve(this.deps.file)));
  }

  private dagWriteRust<T>(input: {action: string; [key: string]: unknown}): Promise<T> {
    const request = {op: 'dagWrite', ...input} as unknown as {op: 'dagWrite'; action: 'ensure'; [key: string]: unknown};
    return this.getWriter().dagWrite<T>(request);
  }

  private async normalizeDagStudioNodesRust(input: unknown): Promise<DagStudioNode[]> {
    const nodes = normalizeDagStudioNodeFields(input);
    const validation = await this.dagWriteRust<{valid: boolean; errors: Array<{message: string}>}>({
      action: 'validateGraph',
      nodes,
    });
    if (!validation.valid) throw new DagStudioError(400, `DAG 图无效：${validation.errors.map((error) => error.message).join('；')}`);
    return nodes;
  }

  private async acceptanceChainRust(nodes: DagStudioNode[], availableCommandTypes: readonly string[]): Promise<DagStudioNode[]> {
    const result = await this.dagWriteRust<{nodes: DagStudioNode[]}>({
      action: 'acceptanceChain',
      nodes,
      availableCommandTypes,
    });
    return result.nodes;
  }

  /** Recover non-terminal runs after a restart, then resume ticking. */
  start(): void {
    if (this.closed) return;
    if (!this.useRust) {
      const activeRuns = this.loadActive();
      for (const run of activeRuns) {
        let changed = false;
        for (const node of run.nodes) {
          // A deterministic node interrupted mid-run is failed, never re-run.
          if (node.status === 'running' && node.type !== 'agent') {
            node.status = 'failed';
            node.error = '网关重启时该确定性节点尚未完成，已停止以避免重复执行';
            node.waitingReason = undefined;
            changed = true;
          }
          if (node.status === 'running' && node.type === 'agent' && node.batchId && !node.taskId) {
            if (this.recoverDispatched(run, node)) changed = true;
            else { node.status = 'queued'; node.batchId = undefined; node.dispatchText = undefined; changed = true; }
          }
        }
        if (changed) this.persistIfActive(run);
      }
      // No recovered work: stay idle instead of polling the database.
      if (activeRuns.length) this.schedule(0);
      return;
    }
    this.startPromise = this.recoverStartupRust();
    void this.startPromise.catch((error) => {
      if (!this.closed) console.error('[dag-studio] 启动恢复失败', error);
    });
  }

  private async recoverStartupRust(): Promise<void> {
    if (this.closed) return;
    // The shared writer deliberately opens existing databases without CREATE.
    const file = path.resolve(this.deps.file);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await (await fs.open(file, 'a')).close();
    if (this.closed) return;
    const now = new Date().toISOString();
    const res = await this.getWriter().dagWrite<{
      activeCount: number;
      needsBatchRecovery: Array<{runId: string; parentId: string; nodeId: string; batchId: string}>;
    }>({op: 'dagWrite', action: 'recoverStartup', updatedAt: now});
    if (this.closed) return;
    const pending = res.needsBatchRecovery ?? [];
    const resolved = await this.resolveBatchBindings(pending.map((item) => ({
      batchId: item.batchId,
      parentId: item.parentId,
      key: item.nodeId,
      runId: item.runId,
      nodeId: item.nodeId,
    })));
    if (this.closed) return;
    const byRun = new Map<string, Array<{nodeId: string; batchId: string; taskId?: string; roundId?: string}>>();
    for (const [index, item] of pending.entries()) {
      const outcome = resolved[index];
      // A failed read must not requeue a possibly committed batch; retry later.
      if (!outcome || outcome.status === 'failed') continue;
      const list = byRun.get(item.runId) ?? [];
      list.push({
        nodeId: item.nodeId,
        batchId: item.batchId,
        ...(outcome.status === 'found'
          ? {taskId: outcome.taskId, ...(outcome.roundId ? {roundId: outcome.roundId} : {})}
          : {}),
      });
      byRun.set(item.runId, list);
    }
    for (const [runId, updates] of byRun) {
      if (this.closed) return;
      await this.applyBatchRecoveryAsync(runId, updates, {requeueMissing: true});
    }
    if (res.activeCount > 0 && !this.closed) this.schedule(0);
  }

  private resolveBatchBinding(
    batchId: string,
    parentId: string,
    nodeId: string,
    taskId?: string,
    runId?: string,
  ): {taskId: string; roundId?: string} | undefined {
    try {
      return this.deps.tasks.batchBinding(batchId, parentId, nodeId, taskId) ?? undefined;
    } catch (error) {
      console.error('[dag-studio] 批次恢复失败，节点回到排队', {runId, parentId, nodeId, batchId, taskId, error});
      return undefined;
    }
  }

  /**
   * Resolve batch bindings in one async lookup when the task service supports
   * it, falling back to the original synchronous lookup otherwise. A failed
   * read stays distinct from a confirmed miss so callers never re-dispatch a
   * committed batch or leave its children untracked.
   */
  private async resolveBatchBindings(
    items: Array<BatchBindingItem & {runId?: string; nodeId?: string}>,
  ): Promise<BatchBindingOutcome[]> {
    if (!items.length) return [];
    const lookup = this.deps.tasks.batchBindings;
    if (lookup) {
      try {
        const rows = await lookup.call(this.deps.tasks, items.map((item) => ({
          batchId: item.batchId,
          parentId: item.parentId,
          key: item.key,
          ...(item.taskId !== undefined ? {taskId: item.taskId} : {}),
        })));
        if (Array.isArray(rows) && rows.length === items.length) {
          return rows.map((row) => row
            ? {status: 'found' as const, taskId: row.taskId, ...(row.roundId ? {roundId: row.roundId} : {})}
            : {status: 'missing' as const});
        }
        console.error('[dag-studio] 批次绑定批量读取结果无效，回退逐项同步读取', {
          count: items.length,
          rows: Array.isArray(rows) ? rows.length : typeof rows,
        });
      } catch (error) {
        console.error('[dag-studio] 批次绑定批量读取失败，回退逐项同步读取', {count: items.length, error});
      }
    }
    return items.map((item) => {
      try {
        const binding = this.deps.tasks.batchBinding(item.batchId, item.parentId, item.key, item.taskId);
        if (!binding) return {status: 'missing' as const};
        return {status: 'found' as const, taskId: binding.taskId, ...(binding.roundId ? {roundId: binding.roundId} : {})};
      } catch (error) {
        // A failed read must keep the node unchanged (never requeue it); the
        // caller retries or aborts according to its own safety contract.
        console.error('[dag-studio] 批次绑定读取失败，保持节点现状', {
          runId: item.runId, parentId: item.parentId, nodeId: item.nodeId ?? item.key,
          batchId: item.batchId, taskId: item.taskId, error,
        });
        return {status: 'failed' as const};
      }
    });
  }

  private recoverDispatched(run: InternalRun, node: InternalNode): boolean {
    if (!node.batchId) return false;
    try {
      const binding = this.deps.tasks.batchBinding(node.batchId, run.parentId, node.id, node.taskId);
      if (!binding) return false;
      node.taskId = binding.taskId;
      node.roundId = binding.roundId;
      return true;
    } catch (error) {
      // Reads as "not dispatched", which re-queues the node; keep the reason
      // on record so a batch the host can no longer describe is diagnosable.
      console.error('[dag-studio] 批次恢复失败，节点回到排队', { runId: run.id, parentId: run.parentId, nodeId: node.id, batchId: node.batchId, taskId: node.taskId, error });
      return false;
    }
  }

  async catalog(): Promise<{ parents: DagStudioCatalogParent[]; models: DagStudioModelInfo[]; types: string[] }> {
    const [parents, models] = await Promise.all([this.deps.listParents(), this.deps.listModels()]);
    // Catalog uses the host's bulk flag (saved full access + trusted
    // project); startRun/execution recheck the full policy precedence.
    // Same-project package.json reads and Rust plans are singleflighted per
    // catalog call; parent checks run through a small bounded worker pool.
    const planCache = new Map<string, Promise<DagStudioNodeType[]>>();
    const enriched: DagStudioCatalogParent[] = new Array(parents.length);
    let cursor = 0;
    const workers = Array.from({length: Math.min(8, parents.length)}, async () => {
      while (cursor < parents.length) {
        const index = cursor++;
        const parent = parents[index];
        let commandTypes: DagStudioNodeType[];
        if (!parent.commandAccess) {
          commandTypes = [];
        } else {
          const projectKey = path.resolve(parent.projectPath);
          const existing = planCache.get(projectKey);
          const pending = existing ?? this.availableCommandTypes(parent, false);
          if (!existing) planCache.set(projectKey, pending);
          commandTypes = await pending;
        }
        enriched[index] = {id: parent.id, title: parent.title, projectPath: parent.projectPath, commandTypes};
      }
    });
    await Promise.all(workers);
    const union = DAG_STUDIO_COMMAND_TYPES.filter((type) => enriched.some((parent) => parent.commandTypes.includes(type)));
    return {parents: enriched, models, types: [...DAG_STUDIO_ENABLED_TYPES, ...union]};
  }

  private commandRuntime(): Promise<DagCommandRuntime | undefined> {
    if (!this.runtimePromise) {
      const injected = this.deps.commandRuntime?.();
      this.runtimePromise = injected ? Promise.resolve(injected) : resolveDefaultCommandRuntime();
    }
    return this.runtimePromise;
  }

  /**
   * Collect host observations (permission recheck, trusted runtime, safe
   * package.json read) and let the Rust DAG planner decide availability and
   * construct presets. Local evaluation exists only for the :memory: path;
   * production treats a missing/invalid Rust result as a hard failure.
   */
  private async planCommand(input: {
    parentId: string;
    projectPath: string;
    recheckAccess: boolean;
    catalogAllowed?: boolean;
    requestedType?: DagStudioNodeType;
    nodeId?: string;
    runId?: string;
    leaseScopeKey?: string;
  }): Promise<CommandPlanResult> {
    const projectPath = path.resolve(input.projectPath);
    const accessResolver = Boolean(this.deps.resolveCommandAccess);
    let access: CommandPlanRequest['access'] = null;
    if (accessResolver) {
      if (input.recheckAccess) {
        try {
          const recorded = await this.deps.resolveCommandAccess!(input.parentId, input.projectPath);
          const accessPath = recorded && typeof recorded.projectPath === 'string' ? path.resolve(recorded.projectPath) : null;
          access = {allowed: recorded?.allowed === true, projectPath: accessPath};
        } catch { access = null; }
      } else {
        access = {allowed: input.catalogAllowed === true, projectPath};
      }
    }
    let runtime: CommandPlanRequest['runtime'] = null;
    let scripts: CommandScriptFlags | null = null;
    // Denied or mismatched access must never read the project package.json.
    const accessUsable = accessResolver && access !== null && access.allowed === true
      && typeof access.projectPath === 'string' && access.projectPath === projectPath;
    if (accessUsable) {
      try {
        const found = await this.commandRuntime();
        if (found && typeof found.nodeExe === 'string' && found.nodeExe
          && typeof found.npmCli === 'string' && found.npmCli) {
          runtime = {nodeExe: found.nodeExe, npmCli: found.npmCli};
        }
      } catch { runtime = null; }
      if (runtime) {
        scripts = commandScriptFlags(await readPackageScripts(projectPath).catch(() => undefined));
      }
    }
    const request: CommandPlanRequest = {
      accessResolver,
      access,
      projectPath,
      runtime,
      scripts,
      ...(input.requestedType ? {requestedType: input.requestedType} : {}),
      ...(input.nodeId ? {nodeId: input.nodeId} : {}),
      ...(input.runId ? {runId: input.runId} : {}),
      ...(input.leaseScopeKey ? {leaseScopeKey: input.leaseScopeKey} : {}),
    };
    if (!this.useRust) return planCommandLocal(request);
    let result: unknown;
    try {
      result = await this.readRunData<unknown>({mode: 'plan', commandPlan: request});
    } catch (error) {
      throw new DagStudioError(503, `DAG 命令预设规划失败：${boundedText(error instanceof Error ? error.message : String(error), 300)}`);
    }
    const parsed = parseCommandPlanResult(result, request);
    if (!parsed) throw new DagStudioError(503, 'DAG 命令预设规划失败：Rust 规划结果无效');
    return parsed;
  }

  /** Command presets currently usable for one parent. */
  private async availableCommandTypes(
    parent: {id: string; projectPath: string; commandAccess?: boolean},
    recheckAccess: boolean,
  ): Promise<DagStudioNodeType[]> {
    const plan = await this.planCommand({
      parentId: parent.id,
      projectPath: parent.projectPath,
      recheckAccess,
      ...(recheckAccess ? {} : {catalogAllowed: parent.commandAccess === true}),
    });
    return plan.types as DagStudioNodeType[];
  }

  listRuns(): DagStudioRun[] {
    const rows = this.database().prepare('SELECT payload FROM workflow_dag_runs ORDER BY createdAt DESC LIMIT 100').all() as {payload: string}[];
    return rows.map((row) => this.toRun(JSON.parse(row.payload) as InternalRun));
  }

  async readyForDirectRead(): Promise<boolean> {
    if (this.startPromise) await this.startPromise;
    return this.useRust && !this.closed;
  }

  async listRunsAsync(limit = 100): Promise<DagStudioRun[]> {
    if (this.startPromise) await this.startPromise;
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (!this.useRust) {
      const rows = this.database().prepare('SELECT payload FROM workflow_dag_runs ORDER BY createdAt DESC LIMIT ?').all(bounded) as {payload: string}[];
      return rows.map((row) => this.toRun(JSON.parse(row.payload) as InternalRun));
    }
    const res = await this.readRunWithFallback({mode: 'list', limit: bounded}, isRunListPayload);
    return res.runs;
  }

  detailRun(runId: string): DagStudioRun {
    const run = this.load(runId);
    if (!run) throw new DagStudioError(404, 'DAG 运行不存在');
    return this.toRun(run);
  }

  async detailRunAsync(runId: string): Promise<DagStudioRun> {
    if (this.startPromise) await this.startPromise;
    if (!this.useRust) return this.detailRun(runId);
    const res = await this.readRunWithFallback({mode: 'detail', runId}, isRunPayload);
    if (!res.run) throw new DagStudioError(404, 'DAG 运行不存在');
    return res.run;
  }

  async startRun(input: DagStudioStartInput): Promise<{ run: DagStudioRun; duplicate: boolean }> {
    if (this.startPromise) await this.startPromise;
    if (!input || typeof input !== 'object') throw new DagStudioError(400, '请求参数无效');
    const parentId = String(input.parentId ?? '').trim();
    const requestId = String(input.requestId ?? '').trim();
    if (!parentId || parentId.length > 256) throw new DagStudioError(400, '父会话无效');
    if (!REQUEST_ID_RE.test(requestId)) throw new DagStudioError(400, 'requestId 无效（仅字母、数字、下划线、短横线）');
    const linkedTask = this.deps.tasks.linked?.(parentId);
    if (linkedTask) throw new DagStudioError(400, linkedTask.workflowRunId ? '工作流步骤会话不能作为 DAG 父会话' : '子会话不能作为 DAG 父会话');
    const parent = await this.deps.resolveParent(parentId);
    const wakeOn = input.wakeOn === 'each' ? 'each' : 'all';
    const title = String(input.title ?? '').trim().slice(0, 200) || 'DAG 工作流';
    const nodes = this.useRust
      ? await this.normalizeDagStudioNodesRust(input.nodes)
      : normalizeDagStudioNodes(input.nodes);
    const models = new Map((await this.deps.listModels()).map((model) => [model.model, model]));
    for (const node of nodes) {
      if (node.type !== 'agent') continue;
      const info = models.get(node.model!);
      if (!info) throw new DagStudioError(400, `节点 ${node.id} 的模型不可派发或不在目录中：${node.model}`);
      if (node.effort && info.reasoningEfforts.length && !info.reasoningEfforts.includes(node.effort)) {
        throw new DagStudioError(400, `节点 ${node.id} 的 effort 不被模型 ${node.model} 支持：${node.effort}`);
      }
    }
    const commandNodes = nodes.filter((node) => (DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(node.type));
    let availableCommandTypes: DagStudioNodeType[] | undefined;
    if (commandNodes.length) {
      availableCommandTypes = await this.availableCommandTypes(parent, true);
      for (const node of commandNodes) {
        if (!availableCommandTypes.includes(node.type)) {
          throw new DagStudioError(400, `节点 ${node.id} 的命令预设不可用：父会话需已保存完全访问权限且非受限策略、项目已受信，且 package.json 包含同名 script（npm run ${node.type}）`);
        }
      }
    }
    if (input.autoAccept !== undefined && typeof input.autoAccept !== 'boolean') throw new DagStudioError(400, 'autoAccept 无效');
    const autoAcceptDisabled = input.autoAccept === false;
    // The idempotency fingerprint covers the submitted nodes: a replay
    // returns the stored (already expanded) run even if command
    // availability changed since the first persist. autoAccept is only
    // fingerprinted when explicitly false, so omitted (older clients)
    // and explicit true share one fingerprint, staying compatible with
    // runs persisted before the option existed.
    const fingerprint = createHash('sha256').update(stableStringify({
      parentId, projectPath: parent.projectPath, title, wakeOn, nodes,
      ...(autoAcceptDisabled ? { autoAccept: false } : {}),
    })).digest('hex');
    const existing = await this.loadByRequestAsync(parentId, requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new DagStudioError(409, 'requestId 已用于其他 DAG 参数');
      if (!TERMINAL_RUN.has(existing.status)) this.schedule(0);
      return {run: this.toRun(existing), duplicate: true};
    }
    let runNodes = nodes;
    if (!autoAcceptDisabled && nodes.filter((node) => node.type === 'agent').length >= 2) {
      availableCommandTypes ??= await this.availableCommandTypes(parent, true);
      runNodes = this.useRust
        ? await this.acceptanceChainRust(nodes, availableCommandTypes)
        : withDefaultAcceptanceChain(nodes, availableCommandTypes);
    }
    const now = new Date().toISOString();
    const run: InternalRun = {
      id: `dag-${randomUUID()}`, requestId, fingerprint, title,
      parentId, projectPath: parent.projectPath, wakeOn,
      status: 'queued', createdAt: now, updatedAt: now, waveSeq: 0,
      ...(autoAcceptDisabled ? { autoAccept: false } : {}),
      nodes: runNodes.map((node) => ({...node, status: 'queued' as DagStudioNodeStatus})),
    };
    const created = await this.createRunAsync(run);
    if (created.duplicate) {
      if (!TERMINAL_RUN.has(created.run.status)) this.schedule(0);
      return {run: created.projected, duplicate: true};
    }
    this.schedule(0);
    return {run: created.projected, duplicate: false};
  }

  async stopRun(runId: string): Promise<DagStudioRun> {
    if (this.startPromise) await this.startPromise;
    const loaded = await this.loadAsync(runId);
    if (!loaded) throw new DagStudioError(404, 'DAG 运行不存在');
    if (TERMINAL_RUN.has(loaded.status)) return this.toRun(loaded);
    // Cancel intent must reach in-flight command setup before the durable
    // stop completes: a preset still awaiting access/runtime/script checks
    // must not spawn after cancellation.
    for (const node of loaded.nodes) {
      if (node.status === 'running' && (DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(node.type)) {
        this.abortCommandChild(`${runId}:${node.id}`);
      }
    }
    const unbound = loaded.nodes.filter((node) => node.status === 'running' && node.type === 'agent' && node.batchId && !node.taskId);
    const resolved = await this.resolveBatchBindings(unbound.map((node) => ({
      batchId: node.batchId!,
      parentId: loaded.parentId,
      key: node.id,
      runId: loaded.id,
      nodeId: node.id,
    })));
    const failed = unbound.filter((_, index) => resolved[index]?.status === 'failed');
    if (failed.length) {
      // Stopping without the task binding would strand the running child.
      throw new DagStudioError(503, `停止失败：无法读取批次绑定（${failed.map((node) => node.id).join(', ')}）`);
    }
    const recoveredBindings: Array<{nodeId: string; taskId: string; roundId?: string}> = [];
    for (const [index, node] of unbound.entries()) {
      const outcome = resolved[index];
      if (outcome?.status === 'found') {
        recoveredBindings.push({
          nodeId: node.id,
          taskId: outcome.taskId,
          ...(outcome.roundId ? {roundId: outcome.roundId} : {}),
        });
      }
    }
    const stopped = await this.stopRunAtomicAsync(runId, recoveredBindings);
    if (stopped.notFound) throw new DagStudioError(404, 'DAG 运行不存在');
    if (stopped.alreadyTerminal) return stopped.run;
    for (const nodeId of stopped.abortCommandNodeIds) {
      this.abortCommandChild(`${runId}:${nodeId}`);
    }
    // Cancelled state is durable before any stop attempt, so a concurrent
    // tick can never dispatch again; stops themselves are pinned to the
    // original batch round (see stopOriginalRound) and failures are
    // recorded on the node, never swallowed.
    await this.stopOriginalRounds(runId, stopped.stopNodes);
    return await this.detailRunAsync(runId).catch(() => stopped.run);
  }

  /**
   * Stop only the node's original batch round. A queued round is cancelled
   * through the batch-scoped atomic cancel; a running round is interrupted
   * via stop() only when it is still the task's latest round — otherwise a
   * newer round owns the session and stopping would mis-kill it. Returns an
   * error string for the caller to record on the node; nothing is swallowed.
   */
  private async stopOriginalRound(node: {taskId?: string; batchId?: string; roundId?: string}): Promise<string | undefined> {
    if (!node.taskId) return undefined;
    try {
      const inspected = await this.deps.tasks.inspect(node.taskId, {roundId: node.roundId, reusePersistedTerminal: true}) as {state?: unknown; rounds?: unknown};
      const state = String(inspected.state ?? 'unknown');
      if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled') return undefined;
      if (state === 'queued' && node.batchId && node.roundId) {
        await this.deps.tasks.cancelQueuedBatchRound(node.batchId, node.taskId);
        return undefined;
      }
      const rounds = Array.isArray(inspected.rounds) ? inspected.rounds as Array<{id?: unknown}> : [];
      const latestRoundId = typeof rounds.at(-1)?.id === 'string' ? rounds.at(-1)!.id as string : undefined;
      if (node.roundId && latestRoundId && latestRoundId !== node.roundId) {
        return '原轮次已被后续轮次取代，未停止以避免误杀新一轮';
      }
      await this.deps.tasks.stop(node.taskId);
      return undefined;
    } catch (error) {
      return boundedText(`停止失败：${error instanceof Error ? error.message : String(error)}`, 1000);
    }
  }

  private async stopOriginalRounds(runId: string, nodes: Array<{id: string; taskId?: string; batchId?: string; roundId?: string}>): Promise<void> {
    for (const node of nodes) {
      const failure = await this.stopOriginalRound(node);
      if (!failure) continue;
      await this.recordNodeErrorAsync(runId, node.id, failure);
    }
  }

  // --- persistence ---------------------------------------------------------

  private async createRunAsync(run: InternalRun): Promise<{duplicate: boolean; run: InternalRun; projected: DagStudioRun}> {
    if (this.useRust) {
      try {
        return await this.getWriter().dagWrite<{duplicate: boolean; run: InternalRun; projected: DagStudioRun}>({
          op: 'dagWrite',
          action: 'create',
          run,
        });
      } catch (error) {
        const e = error as {code?: unknown; statusCode?: unknown};
        if (e?.code === 'DAG_REQUEST_CONFLICT' || e?.statusCode === 409) {
          throw new DagStudioError(409, 'requestId 已用于其他 DAG 参数');
        }
        // Unknown write outcomes are never replayed or fallen back locally.
        throw error;
      }
    }
    try {
      this.persist(run, true);
      return {duplicate: false, run, projected: this.toRun(run)};
    } catch {
      const raced = this.loadByRequest(run.parentId, run.requestId);
      if (raced && raced.fingerprint === run.fingerprint) {
        return {duplicate: true, run: raced, projected: this.toRun(raced)};
      }
      if (raced) throw new DagStudioError(409, 'requestId 已用于其他 DAG 参数');
      throw new DagStudioError(400, 'DAG 运行创建失败');
    }
  }

  private async stopRunAtomicAsync(
    runId: string,
    recoveredBindings: Array<{nodeId: string; taskId: string; roundId?: string}>,
  ): Promise<
    | {notFound: true}
    | {notFound?: false; alreadyTerminal: boolean; run: DagStudioRun; stopNodes: Array<{id: string; taskId?: string; batchId?: string; roundId?: string}>; abortCommandNodeIds: string[]}
  > {
    const updatedAt = new Date().toISOString();
    if (this.useRust) {
      return this.getWriter().dagWrite({
        op: 'dagWrite',
        action: 'stop',
        runId,
        updatedAt,
        recoveredBindings,
      });
    }
    const run = this.load(runId);
    if (!run) return {notFound: true};
    if (TERMINAL_RUN.has(run.status)) {
      return {alreadyTerminal: true, run: this.toRun(run), stopNodes: [], abortCommandNodeIds: []};
    }
    run.stopRequested = true;
    run.status = 'cancelled';
    run.error = '已停止';
    const stopNodes: Array<{id: string; taskId?: string; batchId?: string; roundId?: string}> = [];
    const abortCommandNodeIds: string[] = [];
    for (const node of run.nodes) {
      if (node.status === 'running' && node.type === 'agent' && node.batchId && !node.taskId) {
        const hit = recoveredBindings.find((b) => b.nodeId === node.id);
        if (hit) {
          node.taskId = hit.taskId;
          if (hit.roundId) node.roundId = hit.roundId;
        }
      }
      if (TERMINAL_NODE.has(node.status)) continue;
      if (node.status === 'running' && (DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(node.type)) {
        abortCommandNodeIds.push(node.id);
      }
      if (node.status === 'running' && node.type === 'agent' && node.taskId) {
        stopNodes.push({id: node.id, taskId: node.taskId, batchId: node.batchId, roundId: node.roundId});
      }
      node.status = 'cancelled';
      node.waitingReason = '已停止';
    }
    this.persistIfActive(run);
    return {alreadyTerminal: false, run: this.toRun(run), stopNodes, abortCommandNodeIds};
  }

  private async recordNodeErrorAsync(runId: string, nodeId: string, error: string): Promise<void> {
    const updatedAt = new Date().toISOString();
    if (this.useRust) {
      await this.getWriter().dagWrite({
        op: 'dagWrite',
        action: 'recordNodeError',
        runId,
        nodeId,
        error,
        updatedAt,
      });
      return;
    }
    const fresh = this.load(runId);
    if (!fresh) return;
    const target = fresh.nodes.find((candidate) => candidate.id === nodeId);
    if (!target) return;
    target.error = error;
    this.persist(fresh);
  }

  private async applyBatchRecoveryAsync(
    runId: string,
    updates: Array<{nodeId: string; batchId: string; taskId?: string; roundId?: string}>,
    options: {allowStopped?: boolean; requeueMissing?: boolean} = {},
  ): Promise<boolean> {
    if (!updates.length) return false;
    const updatedAt = new Date().toISOString();
    if (this.useRust) {
      const res = await this.getWriter().dagWrite<{updated: boolean}>({
        op: 'dagWrite',
        action: 'applyBatchRecovery',
        runId,
        updatedAt,
        updates,
        ...(options.allowStopped ? {allowStopped: true} : {}),
        ...(options.requeueMissing ? {requeueMissing: true} : {}),
      });
      return res.updated === true;
    }
    const fresh = this.load(runId);
    if (!fresh) return false;
    if (!options.allowStopped && (fresh.stopRequested || TERMINAL_RUN.has(fresh.status))) return false;
    let changed = false;
    for (const upd of updates) {
      const node = fresh.nodes.find((candidate) => candidate.id === upd.nodeId);
      if (!node || node.type !== 'agent' || node.taskId || node.batchId !== upd.batchId) continue;
      if (!options.allowStopped && node.status !== 'running') continue;
      if (upd.taskId) {
        node.taskId = upd.taskId;
        if (upd.roundId) node.roundId = upd.roundId;
        if (!options.allowStopped && node.status === 'running') node.waitingReason = undefined;
        changed = true;
      } else if (options.requeueMissing && !options.allowStopped && node.status === 'running') {
        node.status = 'queued';
        node.batchId = undefined;
        node.dispatchText = undefined;
        changed = true;
      }
    }
    if (!changed) return false;
    if (options.allowStopped) {
      this.persist(fresh);
      return true;
    }
    return this.persistIfActive(fresh);
  }

  private async persistIfActiveAsync(run: InternalRun): Promise<boolean> {
    run.updatedAt = new Date().toISOString();
    if (this.useRust) {
      const res = await this.getWriter().dagWrite<{updated: boolean}>({
        op: 'dagWrite',
        action: 'updateIfActive',
        run,
      });
      return res.updated === true;
    }
    return this.persistIfActive(run);
  }

  private async clearTickErrorAsync(runId: string): Promise<void> {
    try {
      const updatedAt = new Date().toISOString();
      if (this.useRust) {
        await this.getWriter().dagWrite({
          op: 'dagWrite',
          action: 'clearTickError',
          runId,
          updatedAt,
        });
        return;
      }
      const run = this.load(runId);
      if (run && !run.stopRequested && !TERMINAL_RUN.has(run.status) && run.error?.startsWith('调度异常（重试中）')) {
        run.error = undefined;
        this.persistIfActive(run);
      }
    } catch { /* the next tick retries visibly */ }
  }

  private async recordTickFailureAsync(runId: string, error: unknown): Promise<void> {
    const failures = (this.tickFailures.get(runId) ?? 0) + 1;
    this.tickFailures.set(runId, failures);
    const message = boundedText(error instanceof Error ? error.message : String(error), 500);
    try {
      if (this.useRust) {
        const res = await this.getWriter().dagWrite<{terminal: boolean}>({
          op: 'dagWrite',
          action: 'recordTickFailure',
          runId,
          updatedAt: new Date().toISOString(),
          message,
          failures,
        });
        if (res.terminal) this.tickFailures.delete(runId);
        return;
      }
      const run = this.load(runId);
      if (!run || run.stopRequested || TERMINAL_RUN.has(run.status)) { this.tickFailures.delete(runId); return; }
      if (failures >= 5) {
        run.status = 'failed';
        run.error = `调度异常，运行已停止：${message}`;
        for (const node of run.nodes) {
          if (node.status === 'running') { node.status = 'failed'; node.error = `调度异常：${message}`; node.waitingReason = undefined; }
          else if (node.status === 'queued') { node.status = 'blocked'; node.waitingReason = '调度异常中止'; }
        }
        this.persistIfActive(run);
        this.tickFailures.delete(runId);
      } else {
        run.error = `调度异常（重试中 ${failures}/5）：${message}`;
        this.persistIfActive(run);
      }
    } catch { /* database unavailable: the failure count still applies next tick */ }
  }

  private async loadAsync(runId: string): Promise<InternalRun | undefined> {
    if (!this.useRust) return this.load(runId);
    const res = await this.readRunWithFallback({mode: 'get', runId}, isInternalRunPayload);
    return res.run ?? undefined;
  }

  private async loadByRequestAsync(parentId: string, requestId: string): Promise<InternalRun | undefined> {
    if (!this.useRust) return this.loadByRequest(parentId, requestId);
    const res = await this.readRunWithFallback({mode: 'by_request', parentId, requestId}, isInternalRunPayload);
    return res.run ?? undefined;
  }

  private async loadActiveAsync(): Promise<InternalRun[]> {
    if (!this.useRust) return this.loadActive();
    const res = await this.readRunWithFallback({mode: 'active'}, isInternalRunListPayload);
    return res.runs;
  }

  private persist(run: InternalRun, insert = false): void {
    run.updatedAt = new Date().toISOString();
    const payload = JSON.stringify(run);
    runSqliteWriteSync('workflowDagStudio.persist', () => {
      const db = this.database();
      if (insert) {
        db.prepare('INSERT INTO workflow_dag_runs(id,parentId,requestId,fingerprint,payload,status,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)')
          .run(run.id, run.parentId, run.requestId, run.fingerprint, payload, run.status, run.createdAt, run.updatedAt);
      } else {
        db.prepare('INSERT INTO workflow_dag_runs(id,parentId,requestId,fingerprint,payload,status,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?) '
          + 'ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,status=excluded.status,updatedAt=excluded.updatedAt')
          .run(run.id, run.parentId, run.requestId, run.fingerprint, payload, run.status, run.createdAt, run.updatedAt);
      }
    });
  }

  /** CAS write: never overwrite a run whose stored state is already terminal or stopRequested. */
  private persistIfActive(run: InternalRun): boolean {
    run.updatedAt = new Date().toISOString();
    const payload = JSON.stringify(run);
    let changed = false;
    runSqliteWriteSync('workflowDagStudio.persistIfActive', () => {
      const db = this.database();
      const current = db.prepare('SELECT status, payload FROM workflow_dag_runs WHERE id=?').get(run.id) as {status: string; payload: string} | undefined;
      if (!current || TERMINAL_RUN.has(current.status as DagStudioRunStatus)) return;
      try {
        if ((JSON.parse(current.payload) as {stopRequested?: unknown}).stopRequested === true) return;
      } catch { /* fall through to SQL status guard */ }
      const result = db.prepare(`UPDATE workflow_dag_runs SET payload=?,status=?,updatedAt=? WHERE id=? AND status IN ('queued','running')`)
        .run(payload, run.status, run.updatedAt, run.id);
      changed = Number(result.changes) > 0;
    });
    return changed;
  }

  private load(runId: string): InternalRun | undefined {
    const row = this.database().prepare('SELECT payload FROM workflow_dag_runs WHERE id=?').get(runId) as {payload: string} | undefined;
    return row ? JSON.parse(row.payload) as InternalRun : undefined;
  }

  private loadByRequest(parentId: string, requestId: string): InternalRun | undefined {
    const row = this.database().prepare('SELECT payload FROM workflow_dag_runs WHERE parentId=? AND requestId=?').get(parentId, requestId) as {payload: string} | undefined;
    return row ? JSON.parse(row.payload) as InternalRun : undefined;
  }

  private loadActive(): InternalRun[] {
    const rows = this.database().prepare("SELECT payload FROM workflow_dag_runs WHERE status IN ('queued','running') ORDER BY createdAt ASC").all() as {payload: string}[];
    return rows.map((row) => JSON.parse(row.payload) as InternalRun);
  }

  private toRun(run: InternalRun): DagStudioRun {
    return {
      id: run.id, title: run.title, parentId: run.parentId, projectPath: run.projectPath, wakeOn: run.wakeOn,
      status: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt,
      nodes: run.nodes.map((node) => ({
        id: node.id, type: node.type, dependsOn: [...node.dependsOn],
        ...(node.label ? {label: node.label} : {}), ...(node.model ? {model: node.model} : {}),
        ...(node.effort ? {effort: node.effort} : {}), ...(node.text !== undefined ? {text: node.text} : {}),
        ...(node.contextMode ? {contextMode: node.contextMode} : {}),
        ...(node.paths?.length ? {paths: [...node.paths]} : {}),
        ...(node.mode ? {mode: node.mode} : {}),
        ...(node.condition ? {condition: {...node.condition}} : {}),
        ...(node.summary ? {summary: node.summary} : {}),
        status: node.status,
        ...(node.taskId ? {taskId: node.taskId} : {}), ...(node.batchId ? {batchId: node.batchId} : {}),
        ...(node.error ? {error: node.error} : {}),
        ...(node.evidence ? {evidence: node.evidence} : {}),
        ...(node.waitingReason ? {waitingReason: node.waitingReason} : {}),
        ...(node.autoAcceptance ? {autoAcceptance: true} : {}),
        // Only agent nodes hold real batch leases; never project context
        // paths (or stale values from older records) as leasePaths.
        ...(node.type === 'agent' && node.leasePaths?.length ? {leasePaths: [...node.leasePaths]} : {}),
      })),
      ...(run.batchId ? {batchId: run.batchId} : {}),
      ...(run.error ? {error: run.error} : {}),
      ...(run.autoAccept === false ? {autoAccept: false} : {}),
    };
  }

  // --- engine --------------------------------------------------------------

  private schedule(delayMs: number): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tickAll().then((active) => { if (active) this.schedule(this.pollIntervalMs); }).catch(() => this.schedule(this.pollIntervalMs));
    }, delayMs);
    this.timer.unref?.();
  }

  // Returns false when no active runs exist: the engine then goes idle
  // (no timer, no database polling) until startRun wakes it via schedule(0).
  private async tickAll(): Promise<boolean> {
    if (this.closed) return false;
    if (this.startPromise) await this.startPromise;
    if (this.closed) return false;
    let activeRuns: InternalRun[];
    try {
      activeRuns = (await this.loadActiveAsync()).filter((run) => !run.stopRequested && !TERMINAL_RUN.has(run.status));
    } catch (error) {
      if (this.closed) return false;
      console.error('[dag-studio] 活跃运行读取失败，保留工作流并重试', error);
      return true;
    }
    for (const run of activeRuns) {
      await this.tickRun(run.id);
      if (this.closed) return true;
    }
    return activeRuns.length > 0;
  }

  private async tickRun(runId: string): Promise<void> {
    if (this.ticking.has(runId) || this.closed) return;
    this.ticking.add(runId);
    try {
      for (let guard = 0; guard < 256; guard += 1) {
        const run = await this.loadAsync(runId);
        if (!run || run.stopRequested || TERMINAL_RUN.has(run.status)) { this.tickFailures.delete(runId); return; }
        if (!(await this.step(run))) { this.tickFailures.delete(runId); await this.clearTickErrorAsync(runId); return; }
      }
      await this.recordTickFailureAsync(runId, new Error('调度步数超过上限，运行未收敛'));
    } catch (error) {
      if (this.closed) return;
      if (error instanceof DagStudioReadError) {
        console.error('[dag-studio] 运行读取失败，保留工作流等待重试', {runId, error});
        return;
      }
      await this.recordTickFailureAsync(runId, error);
    } finally { this.ticking.delete(runId); }
  }

  private async step(loaded: InternalRun): Promise<boolean> {
    if (this.useRust) return this.stepRust(loaded);
    return this.stepLocal(loaded);
  }

  /** Rust execution path: state transitions are decided and persisted by one write transaction. */
  private async stepRust(loaded: InternalRun): Promise<boolean> {
    let run = loaded;
    if (!run || run.stopRequested || TERMINAL_RUN.has(run.status)) return false;
    const unbound = run.nodes.filter((node) => node.status === 'running' && node.type === 'agent' && node.batchId && !node.taskId);
    const resolved = await this.resolveBatchBindings(unbound.map((node) => ({
      batchId: node.batchId!,
      parentId: run.parentId,
      key: node.id,
      runId: run.id,
      nodeId: node.id,
    })));
    const recoveredUpdates: Array<{nodeId: string; batchId: string; taskId?: string; roundId?: string}> = [];
    let requeueMissing = false;
    for (const [index, node] of unbound.entries()) {
      const outcome = resolved[index];
      if (!outcome || outcome.status === 'failed') continue;
      if (outcome.status === 'missing') {
        // Confirmed miss: the dispatch never committed; requeue instead of
        // leaving the node running without a task forever.
        recoveredUpdates.push({nodeId: node.id, batchId: node.batchId!});
        requeueMissing = true;
        node.status = 'queued';
        node.batchId = undefined;
        node.dispatchText = undefined;
        continue;
      }
      recoveredUpdates.push({nodeId: node.id, batchId: node.batchId!, taskId: outcome.taskId, ...(outcome.roundId ? {roundId: outcome.roundId} : {})});
      node.taskId = outcome.taskId;
      node.roundId = outcome.roundId;
    }
    if (recoveredUpdates.length) {
      const res = await this.getWriter().dagWrite<{updated?: boolean}>({
        op: 'dagWrite',
        action: 'applyBatchRecovery',
        runId: run.id,
        updatedAt: new Date().toISOString(),
        updates: recoveredUpdates,
        ...(requeueMissing ? {requeueMissing: true} : {}),
      });
      if (res.updated !== true) return false;
    }
    const pollNodes = run.nodes.filter((node) => node.status === 'running' && node.type === 'agent' && node.taskId);
    const directPolls = new Map<string, DagPollProjection>();
    const loadProjections = this.deps.tasks.dagPollProjections;
    if (pollNodes.length && loadProjections) {
      const frozen = pollNodes.filter((node) => node.roundId);
      if (frozen.length) {
        try {
          const rows = await loadProjections.call(this.deps.tasks, frozen.map((node) => ({
            taskId: node.taskId!, roundId: node.roundId!, parentId: run.parentId,
          })));
          if (Array.isArray(rows) && rows.length === frozen.length) {
            for (const [index, node] of frozen.entries()) {
              const row = rows[index];
              if (row && row.taskId === node.taskId && row.roundId === node.roundId
                && (row.state === 'queued' || row.state === 'cancelled'
                  || row.state === 'completed' || row.state === 'failed' || row.state === 'interrupted')) {
                directPolls.set(node.id, row);
              }
            }
          }
        } catch {
          // The projection only skips authoritative reads for unambiguous
          // persisted rounds; any read failure falls back to inspect below.
        }
      }
    }
    const pollOutcomes: Array<{nodeId: string; taskId: string; roundId?: string; inspected?: Record<string, unknown>; message?: string}> = [];
    for (const node of pollNodes) {
      const target: {nodeId: string; taskId: string; roundId?: string} = {nodeId: node.id, taskId: node.taskId!, ...(node.roundId ? {roundId: node.roundId} : {})};
      const projected = directPolls.get(node.id);
      if (projected) {
        this.inspectFailures.delete(`${run.id}:${node.id}`);
        pollOutcomes.push({...target, inspected: compactPollInspection(projected)});
        continue;
      }
      let inspected: Awaited<ReturnType<TaskPort['inspect']>>;
      try {
        inspected = await this.deps.tasks.inspect(node.taskId!, {roundId: node.roundId, reusePersistedTerminal: true});
        this.inspectFailures.delete(`${run.id}:${node.id}`);
      } catch (error) {
        const failures = (this.inspectFailures.get(`${run.id}:${node.id}`) ?? 0) + 1;
        this.inspectFailures.set(`${run.id}:${node.id}`, failures);
        if (failures < 5) continue;
        this.inspectFailures.delete(`${run.id}:${node.id}`);
        pollOutcomes.push({...target, message: error instanceof Error ? error.message : String(error)});
        continue;
      }
      pollOutcomes.push({...target, inspected: compactPollInspection(inspected)});
    }
    if (pollOutcomes.length) {
      const polled = await this.dagWriteRust<{stop?: boolean; updated?: boolean; finalized?: boolean}>({
        action: 'pollBatch',
        runId: run.id,
        outcomes: pollOutcomes,
        updatedAt: new Date().toISOString(),
      });
      if (!polled || polled.stop) return false;
      if (polled.finalized) return false;
      if (polled.updated) return true;
    }
    const nextStep = await this.dagWriteRust<{
      stop?: boolean;
      next?: number;
      deterministic?: string | null;
      agentBatches?: string[][];
      deterministicBundle?: DeterministicBundle | null;
      run?: InternalRun;
    }>({
      action: 'step',
      runId: run.id,
      updatedAt: new Date().toISOString(),
    });
    if (!nextStep || nextStep.stop) return false;
    if (nextStep.next === 1) {
      const fresh = nextStep.run;
      const deterministicId = nextStep.deterministic;
      if (!fresh || !deterministicId) return false;
      const target = fresh.nodes.find((candidate) => candidate.id === deterministicId);
      if (!target) return false;
      await this.executeDeterministic(fresh, target, true, nextStep.deterministicBundle ?? undefined);
      return true;
    }
    if (nextStep.next === 2) {
      if (!nextStep.run || !nextStep.agentBatches?.length) throw Error('DAG 调度缺少派发快照');
      await this.dispatchAgentsRust(nextStep.run, nextStep.agentBatches);
      return true;
    }
    if (nextStep.next === 3) return true;
    return false;
  }

  private async resolveDispatchBindings(
    runId: string,
    batchId: string,
    parentId: string,
    nodeIds: string[],
  ): Promise<{bindings: Array<{nodeId: string; taskId: string; roundId?: string}>; failedNodeIds: string[]}> {
    const resolved = await this.resolveBatchBindings(nodeIds.map((nodeId) => ({batchId, parentId, key: nodeId, runId, nodeId})));
    const bindings: Array<{nodeId: string; taskId: string; roundId?: string}> = [];
    const failedNodeIds: string[] = [];
    for (const [index, outcome] of resolved.entries()) {
      const nodeId = nodeIds[index];
      if (outcome.status === 'failed') {
        failedNodeIds.push(nodeId);
        continue;
      }
      if (outcome.status === 'found' && outcome.taskId) {
        bindings.push({nodeId, taskId: outcome.taskId, ...(outcome.roundId ? {roundId: outcome.roundId} : {})});
      }
    }
    return {bindings, failedNodeIds};
  }

  private async dispatchAgentsRust(fresh: InternalRun, batches: string[][]): Promise<void> {
    // Compose from the same snapshot that made the nodes ready. dispatchIntent
    // rechecks cancellation and each queued node before committing the batch.
    const runId = fresh.id;
    for (const chunkIds of batches) {
      const chunk = chunkIds
        .map((id) => fresh.nodes.find((node) => node.id === id))
        .filter((node): node is InternalNode => Boolean(node));
      if (!chunk.length) continue;
      const dispatchTexts: Record<string, string> = {};
      for (const node of chunk) dispatchTexts[node.id] = await this.composeAgentText(fresh, node);
      const intended = await this.dagWriteRust<{stop?: boolean; stale?: boolean; batchId?: string; intent?: DispatchIntent}>({
        action: 'dispatchIntent',
        runId,
        nodeIds: chunkIds,
        dispatchTexts,
        updatedAt: new Date().toISOString(),
      });
      if (!intended || intended.stop || intended.stale || !intended.intent) return;
      const intent = intended.intent;
      const batchId = intent.id;
      let failureMessage: string | undefined;
      let snapshot: Awaited<ReturnType<TaskPort['batchStart']>> | undefined;
      try {
        snapshot = await this.deps.tasks.batchStart(intent);
      } catch (error) {
        failureMessage = error instanceof Error ? error.message : String(error);
      }
      // The committed snapshot already pins each member's original round.
      // A lost reply needs one lookup, never another batchStart.
      const members = snapshot?.batchId === batchId && snapshot.parentId === intent.parentId
        ? new Map(snapshot.members.map(member => [member.key, member])) : undefined;
      const {bindings, failedNodeIds} = members && chunkIds.every(id => members.has(id))
        ? {bindings: chunkIds.map(nodeId => {
            const {taskId, roundId} = members.get(nodeId)!;
            return {nodeId, taskId, roundId};
          }), failedNodeIds: []}
        : await this.resolveDispatchBindings(runId, batchId, intent.parentId, chunkIds);
      if (failedNodeIds.length) {
        // A failed read cannot prove the batch was not dispatched: keep the
        // nodes running with their batchId and let the next tick recover.
        console.error('[dag-studio] 批次绑定读取失败，等待下次调度恢复', {runId, batchId, nodeIds: failedNodeIds});
        return;
      }
      const settled = await this.dagWriteRust<{
        stop?: boolean;
        terminal?: boolean;
        updated?: boolean;
        stopNodes?: Array<{id: string; taskId?: string; batchId?: string; roundId?: string}>;
      }>({
        action: 'dispatchComplete',
        runId,
        batchId,
        nodeIds: chunkIds,
        bindings,
        ...(failureMessage !== undefined ? {failure: failureMessage} : {}),
        updatedAt: new Date().toISOString(),
      });
      if (settled.stop) {
        await this.stopOriginalRounds(runId, settled.stopNodes ?? []);
        return;
      }
      if (settled.terminal) return;
    }
  }

  /** One engine pass over a freshly loaded run. Returns true to re-evaluate at once. */
  private async stepLocal(loaded: InternalRun): Promise<boolean> {
    let run = loaded;
    // Recover a dispatch interrupted between batch commit and task-id persist.
    let recovered = false;
    for (const node of run.nodes) {
      if (node.status === 'running' && node.type === 'agent' && node.batchId && !node.taskId && this.recoverDispatched(run, node)) recovered = true;
    }
    if (recovered && !(await this.persistIfActiveAsync(run))) return false;
    // Poll running agent nodes through the authoritative inspect read.
    // The whole run payload is persisted only when a field actually
    // changed — an unchanged poll must not rewrite SQLite every tick.
    let changed = false;
    for (const node of run.nodes) {
      if (node.status !== 'running' || node.type !== 'agent' || !node.taskId) continue;
      let inspected: Awaited<ReturnType<TaskPort['inspect']>>;
      try {
        inspected = await this.deps.tasks.inspect(node.taskId, {roundId: node.roundId, reusePersistedTerminal: true});
        this.inspectFailures.delete(`${run.id}:${node.id}`);
      } catch (error) {
        const failures = (this.inspectFailures.get(`${run.id}:${node.id}`) ?? 0) + 1;
        this.inspectFailures.set(`${run.id}:${node.id}`, failures);
        if (failures < 5) continue;
        this.inspectFailures.delete(`${run.id}:${node.id}`);
        const freshAfterFailure = await this.loadAsync(run.id);
        if (!freshAfterFailure || freshAfterFailure.stopRequested || TERMINAL_RUN.has(freshAfterFailure.status)) return false;
        run = freshAfterFailure;
        const failedTarget = run.nodes.find((candidate) => candidate.id === node.id);
        if (!failedTarget || failedTarget.status !== 'running') continue;
        failedTarget.status = 'failed';
        failedTarget.error = boundedText(`状态读取持续失败：${error instanceof Error ? error.message : String(error)}`, 1000);
        failedTarget.waitingReason = undefined;
        if (run.nodes.every(item => TERMINAL_NODE.has(item.status))) {
          await this.finalizeAsync(run);
          return false;
        }
        if (!(await this.persistIfActiveAsync(run))) return false;
        changed = true;
        continue;
      }
      const fresh = await this.loadAsync(run.id);
      if (!fresh || fresh.stopRequested || TERMINAL_RUN.has(fresh.status)) return false;
      run = fresh;
      const target = run.nodes.find((candidate) => candidate.id === node.id);
      if (!target || target.status !== 'running') continue;
      let nodeChanged = false;
      // Real batch leases: the task's persisted writablePaths are exactly
      // the paths CrossHarnessTasks took write leases on for this round.
      const inspectedLeases = parseLeasePaths((inspected as {writablePaths?: unknown}).writablePaths);
      if (inspectedLeases && JSON.stringify(inspectedLeases) !== JSON.stringify(target.leasePaths ?? [])) {
        target.leasePaths = inspectedLeases;
        nodeChanged = true;
      }
      const state = String((inspected as {state?: unknown}).state ?? 'unknown');
      const inspectedResult = (inspected as {result?: unknown}).result;
      const inspectedError = (inspected as {error?: unknown}).error;
      if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled') {
        target.status = state === 'completed' ? 'succeeded' : state === 'cancelled' ? 'cancelled' : 'failed';
        target.waitingReason = undefined;
        if (state === 'completed') {
          target.summary = boundedText(typeof inspectedResult === 'string' ? inspectedResult : '');
          target.error = undefined;
        } else {
          target.error = boundedText(typeof inspectedError === 'string' && inspectedError ? inspectedError : state === 'interrupted' ? '子任务被中断' : '子任务失败', 1000);
          if (typeof inspectedResult === 'string' && inspectedResult) target.summary = boundedText(inspectedResult);
        }
        target.evidence = {source: 'gateway', taskState: state};
        nodeChanged = true;
      } else {
        const reason = state === 'waiting_approval' ? '等待审批'
          : state === 'queued' ? (boundedText((inspected as {queueReason?: unknown}).queueReason, 200) || '排队中')
          : state === 'unknown' ? '状态暂时无法确认，继续等待'
          : undefined;
        if (target.waitingReason !== reason) { target.waitingReason = reason; nodeChanged = true; }
      }
      if (nodeChanged) {
        if (run.nodes.every(item => TERMINAL_NODE.has(item.status))) {
          await this.finalizeAsync(run);
          return false;
        }
        if (!(await this.persistIfActiveAsync(run))) return false;
        changed = true;
      }
    }
    if (changed) return true;
    const plan = await this.planStep(run);
    if (this.closed) return false;
    let readinessChanged = false;
    for (const {i, status, reason} of plan.updates) {
      const node = run.nodes[i];
      if (node.status === status && node.waitingReason === reason) continue;
      node.status = status;
      node.waitingReason = reason;
      readinessChanged = true;
    }
    if (readinessChanged && !(await this.persistIfActiveAsync(run))) return false;
    const {next} = plan;
    if (next === 1) {
      await this.executeDeterministic(run, run.nodes[plan.deterministic!]);
      return true;
    }
    if (next === 2) {
      await this.dispatchAgents(run, plan.agents.map(i => run.nodes[i]));
      return true;
    }
    if (next === 3) {
      for (const node of run.nodes) {
        if (node.status !== 'queued') continue;
        node.status = 'blocked';
        node.waitingReason ??= '无可运行的前置节点，运行无法继续';
      }
      if (!(await this.persistIfActiveAsync(run))) return false;
      return true;
    }
    if (next === 4) {
      await this.finalizeAsync(run);
      return false;
    }
    if (run.status === 'queued') {
      run.status = 'running';
      await this.persistIfActiveAsync(run);
    }
    return false;
  }

  private async planStep(run: InternalRun): Promise<StudioStepPlan> {
    if (this.useRust) {
      const plan = await this.readRunData<StudioStepPlan>({
        mode: 'plan',
        nodes: run.nodes.map(({id, status, type, mode, dependsOn}) => ({
          id, status, agent: type === 'agent', mode: mode ?? 'all_success', dependsOn,
        })),
      });
      if (plan) return plan;
    }
    // In-memory Studio and hosts without the reader share the existing evaluator.
    const readiness = evaluateDagReadiness(this.dagInputs(run), this.dagStates(run));
    const entries = new Map(readiness.nodes.map(entry => [entry.nodeId, entry]));
    const agents: number[] = [];
    const updates: StudioStepPlan['updates'] = [];
    let deterministic: number | null = null;
    let queued = 0, running = 0;
    for (const [i, node] of run.nodes.entries()) {
      if (node.status === 'running') running++;
      if (node.status !== 'queued') continue;
      const entry = entries.get(node.id)!;
      if (entry.status === 'ready') {
        if (node.type === 'agent') agents.push(i);
        else deterministic ??= i;
        continue;
      }
      const status = entry.status === 'blocked_failed' ? 'blocked' :
        entry.status === 'unreachable' ? 'skipped' : 'queued';
      if (status === 'queued') queued++;
      updates.push({i, status, reason: entry.waitingReason!});
    }
    return {next: gatewayPolicy.dag_next(+(deterministic !== null), agents.length, queued, running), agents, deterministic, updates};
  }

  private dagInputs(run: InternalRun): DagNodeInput[] {
    return run.nodes.map((node) => ({
      nodeId: node.id,
      ...(node.taskId ? {taskId: node.taskId} : {}),
      dependsOn: node.dependsOn,
      dependencyMode: node.mode ?? 'all_success',
      inherit: node.contextMode ?? 'none',
      ...((node.type === 'agent' || node.type === 'diff' || node.type === 'condition' || node.type === 'build' || node.type === 'test' || node.type === 'verify') ? {nodeKind: node.type} : {}),
      ...(node.contextMode === 'selective' ? {selectiveSource: {files: node.paths ?? []}} : {}),
    }));
  }

  private dagStates(run: InternalRun): Record<string, DagNodeState> {
    const states: Record<string, DagNodeState> = {};
    for (const node of run.nodes) {
      states[node.id] = {
        status: node.status === 'succeeded' ? 'completed'
          : node.status === 'failed' ? 'failed'
          : node.status === 'cancelled' ? 'cancelled'
          : node.status === 'running' ? 'running'
          : 'pending',
      };
    }
    return states;
  }

  private async finalizeAsync(run: InternalRun): Promise<void> {
    const failed = run.nodes.filter((node) => node.status === 'failed');
    if (failed.length) {
      run.status = 'failed';
      run.error = `${failed.length} 个节点失败：${failed.map((node) => node.id).join(', ')}`;
    } else if (run.nodes.every((node) => node.status === 'succeeded')) {
      run.status = 'succeeded';
      run.error = undefined;
    } else {
      run.status = 'blocked';
      run.error = '部分节点无法运行';
    }
    await this.persistIfActiveAsync(run);
  }

  private async dispatchAgents(run: InternalRun, ready: InternalNode[]): Promise<void> {
    for (let offset = 0; offset < ready.length; offset += 16) {
      const fresh = await this.loadAsync(run.id);
      if (!fresh || fresh.stopRequested || TERMINAL_RUN.has(fresh.status)) return;
      run = fresh;
      const chunk = ready.slice(offset, offset + 16).map((candidate) => run.nodes.find((node) => node.id === candidate.id)!)
        .filter((node) => node.status === 'queued');
      if (!chunk.length) continue;
      run.waveSeq += 1;
      const batchId = `${run.id}-w${run.waveSeq}`;
      run.batchId = batchId;
      run.status = 'running';
      for (const node of chunk) {
        node.batchId = batchId;
        node.status = 'running';
        node.waitingReason = '派发中';
        node.dispatchText = await this.composeAgentText(run, node);
      }
      // Prompt assembly is asynchronous: stopRun may have cancelled the run
      // or changed a target while awaiting. Re-read before the durable intent
      // write and refuse to resurrect a stopped run or non-queued node.
      const intended = await this.loadAsync(run.id);
      if (!intended || intended.stopRequested || TERMINAL_RUN.has(intended.status)) return;
      if (!chunk.every((node) => intended.nodes.find((candidate) => candidate.id === node.id)?.status === 'queued')) return;
      // Intent is durable before CrossHarnessTasks sees the batch: a crash
      // after its commit recovers task ids from the batch snapshot instead
      // of dispatching a second batch.
      if (!(await this.persistIfActiveAsync(run))) return;
      try {
        const snapshot = await this.deps.tasks.batchStart({
          id: batchId, parentId: run.parentId, projectPath: run.projectPath,
          wakeOn: run.wakeOn, delivery: 'callback',
          tasks: chunk.map((node) => ({
            model: node.model!, effort: node.effort, text: node.dispatchText!,
            name: (node.label ?? node.id).slice(0, 80), key: node.id,
          })),
        });
        void snapshot;
      } catch (error) {
        const afterError = await this.loadAsync(run.id);
        if (!afterError) return;
        if (afterError.stopRequested || TERMINAL_RUN.has(afterError.status)) {
          if (afterError.stopRequested) {
            const stopNodes: Array<{id: string; taskId?: string; batchId?: string; roundId?: string}> = [];
            const updates: Array<{nodeId: string; batchId: string; taskId: string; roundId?: string}> = [];
            for (const node of chunk) {
              const target = afterError.nodes.find((candidate) => candidate.id === node.id);
              if (!target || !target.batchId || target.taskId) continue;
              const binding = this.resolveBatchBinding(target.batchId, afterError.parentId, target.id, undefined, afterError.id);
              if (binding) {
                updates.push({nodeId: target.id, batchId: target.batchId, taskId: binding.taskId, roundId: binding.roundId});
                stopNodes.push({id: target.id, taskId: binding.taskId, batchId: target.batchId, roundId: binding.roundId});
              }
            }
            if (updates.length) await this.applyBatchRecoveryAsync(afterError.id, updates, {allowStopped: true});
            await this.stopOriginalRounds(run.id, stopNodes);
          }
          return;
        }
        run = afterError;
        for (const node of chunk) {
          const target = run.nodes.find((candidate) => candidate.id === node.id);
          if (!target || target.status !== 'running') continue;
          // The batch may have committed before the failure surfaced; a
          // binding hit means the member exists and polling should resume.
          if (this.recoverDispatched(run, target)) continue;
          target.status = 'failed';
          target.error = boundedText(`派发失败：${error instanceof Error ? error.message : String(error)}`, 1000);
          target.waitingReason = undefined;
          target.batchId = undefined;
          target.dispatchText = undefined;
        }
        if (!(await this.persistIfActiveAsync(run))) return;
        continue;
      }
      const after = await this.loadAsync(run.id);
      if (!after) return;
      run = after;
      const stopAfterDispatch: Array<{id: string; taskId?: string; batchId?: string; roundId?: string}> = [];
      const stoppedUpdates: Array<{nodeId: string; batchId: string; taskId: string; roundId?: string}> = [];
      for (const node of chunk) {
        const target = run.nodes.find((candidate) => candidate.id === node.id);
        if (!target) continue;
        this.recoverDispatched(run, target);
        if (target.taskId && target.status === 'running') target.waitingReason = undefined;
        if (run.stopRequested && target.taskId) {
          stopAfterDispatch.push({id: target.id, taskId: target.taskId, batchId: target.batchId, roundId: target.roundId});
          if (target.batchId) stoppedUpdates.push({nodeId: target.id, batchId: target.batchId, taskId: target.taskId, roundId: target.roundId});
        }
      }
      if (!run.stopRequested && !TERMINAL_RUN.has(run.status) && !(await this.persistIfActiveAsync(run))) return;
      if (run.stopRequested) {
        if (stoppedUpdates.length) await this.applyBatchRecoveryAsync(run.id, stoppedUpdates, {allowStopped: true});
        // stopRun may already have returned; the pinned-round stops (and
        // their recorded failures) still happen here before ticking ends.
        await this.stopOriginalRounds(run.id, stopAfterDispatch);
        return;
      }
    }
  }

  /**
   * Rust execution path observations: host effects only (permission-checked
   * preset resolution and executor/git/artifact seams). Status, summary and
   * evidence decisions happen in the Rust completeDeterministic transaction.
   */
  private async observeDeterministicRust(run: InternalRun, node: InternalNode, bundle: DeterministicBundle): Promise<Record<string, unknown>> {
    const scopeKey = dagRunScopeKey(run.id);
    const isCommand = (DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(node.type);
    try {
      if (isCommand) {
        const preset = await this.deterministicCommandNode(run, node);
        if (preset.error) return {kind: 'error', message: preset.error};
        const executor = this.commandExecutor(`${run.id}:${node.id}`);
        const observation = await observeCommandNode(preset.node!, {
          cwd: run.projectPath,
          scopeKey,
          executor,
          ...(this.deps.writeLeases ? {leaseRegistry: this.deps.writeLeases} : {}),
        });
        return {kind: 'command', ...observation} as Record<string, unknown>;
      }
      if (node.type === 'diff') {
        if (!this.deps.gitInspector) {
          const start = Date.now();
          const elapsed = () => Math.max(0, Date.now() - start);
          try {
            const leases = (bundle.leasedPaths ?? []).map(entry => normalizeLeasePath(path.resolve(run.projectPath, entry)));
            const diff = await inspectGitDiff(run.projectPath, 'HEAD', leases);
            if (typeof diff.outsideLease !== 'number') throw new Error('Git 差异缺少写入范围判定');
            return {kind: 'diff', durationMs: elapsed(), changedFiles: diff.files, outsideLease: diff.outsideLease, sharedDirty: 0};
          } catch (error) {
            return {kind: 'diff', durationMs: elapsed(), inspectionError: error instanceof Error ? error.message : String(error)};
          }
        }
        const observation = await observeDiffNode({id: node.id, type: 'diff'}, {
          cwd: run.projectPath,
          ...(bundle.leasedPaths?.length ? {leasedPaths: bundle.leasedPaths} : {}),
          gitInspector: this.deps.gitInspector,
        });
        const {ownership: _ownership, ...diffObservation} = observation;
        return {kind: 'diff', ...diffObservation} as Record<string, unknown>;
      }
      if (node.type === 'barrier' || node.type === 'condition') return {kind: node.type};
      if (node.type === 'handoff') {
        const existing = await this.deps.artifacts.getAsync(scopeKey, node.id);
        const handoff = bundle.handoff ?? {};
        const observation = await observeHandoffNode({
          id: node.id, type: 'handoff',
          handoff: {
            mode: existing ? 'read' : 'publish', scopeKey, artifactId: node.id,
            producerTaskId: handoff.producerTaskId ?? run.parentId,
            summary: handoff.summary ?? boundedText(node.summary ?? node.text ?? '', 8000),
            files: handoff.files ?? node.paths ?? [],
            ...(existing ? {} : {expectedRevision: 0}),
          },
        }, {artifactRegistry: this.deps.artifacts, holderTaskId: run.id});
        return {kind: 'handoff', ...observation} as Record<string, unknown>;
      }
      return {kind: 'error', message: boundedText(`确定性节点类型不支持：${node.type}`, 1000)};
    } catch (error) {
      return {kind: 'error', message: boundedText(error instanceof Error ? error.message : String(error), 1000)};
    }
  }

  private async executeDeterministic(run: InternalRun, readyNode: InternalNode, prepared = false, bundle?: DeterministicBundle): Promise<void> {
    const node = run.nodes.find((candidate) => candidate.id === readyNode.id)!;
    if (!prepared) {
      node.status = 'running';
      node.waitingReason = '执行中';
      if (run.status === 'queued') run.status = 'running';
      if (!(await this.persistIfActiveAsync(run))) return;
    }
    if (prepared && this.useRust) {
      if (!bundle) throw new Error('DAG 调度缺少确定性执行包');
      const observation = await this.observeDeterministicRust(run, node, bundle);
      this.abortedCommands.delete(`${run.id}:${node.id}`);
      await this.dagWriteRust<{stop?: boolean; skip?: boolean; updated?: boolean}>({
        action: 'completeDeterministic',
        runId: run.id,
        nodeId: node.id,
        observation,
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    const scopeKey = dagRunScopeKey(run.id);
    const upstreamResults = this.upstreamResults(run, node);
    // Ownership leases for a diff node are the real batch lease paths of
    // its agent predecessors, never the node's own context paths.
    const realLeases = node.type === 'diff'
      ? [...new Set(node.dependsOn.flatMap((depId) => run.nodes.find((candidate) => candidate.id === depId)?.leasePaths ?? []))]
      : [];
    const isCommand = (DAG_STUDIO_COMMAND_TYPES as readonly string[]).includes(node.type);
    const commandKey = `${run.id}:${node.id}`;
    let result: NodeResult;
    try {
      const preset = isCommand ? await this.deterministicCommandNode(run, node) : undefined;
      if (isCommand && preset?.error) {
        result = {
          nodeId: node.id, type: node.type as NodeResult['type'], status: 'failed', success: false, ok: false,
          measuredBy: 'gateway', durationMs: 0, error: preset.error,
        };
      } else {
        const executor = isCommand ? this.commandExecutor(commandKey) : this.deps.deterministicExecutor;
        result = await runDeterministicNode(isCommand ? preset!.node! : await this.deterministicNode(run, node, scopeKey), {
          cwd: run.projectPath,
          artifactRegistry: this.deps.artifacts,
          scopeKey,
          holderTaskId: run.id,
          upstreamResults,
          ...(realLeases.length ? {leasedPaths: realLeases} : {}),
          ...(executor ? {executor} : {}),
          ...(isCommand && this.deps.writeLeases ? {leaseRegistry: this.deps.writeLeases} : {}),
          ...(this.deps.gitInspector ? {gitInspector: this.deps.gitInspector} : {}),
        });
      }
    } catch (error) {
      result = {
        nodeId: node.id, type: node.type as NodeResult['type'], status: 'failed', success: false, ok: false,
        measuredBy: 'gateway', durationMs: 0, error: boundedText(error instanceof Error ? error.message : String(error), 1000),
      };
    }
    this.abortedCommands.delete(commandKey);
    const fresh = await this.loadAsync(run.id);
    if (!fresh || fresh.stopRequested || TERMINAL_RUN.has(fresh.status)) return;
    const target = fresh.nodes.find((candidate) => candidate.id === node.id);
    if (!target || target.status !== 'running') return;
    target.status = result.status === 'succeeded' ? 'succeeded' : 'failed';
    target.waitingReason = undefined;
    target.error = result.status === 'succeeded' ? undefined : boundedText(result.error ?? `${node.type} 节点失败`, 1000);
    target.summary = boundedText(this.deterministicSummary(node, result), SUMMARY_LIMIT) || undefined;
    target.evidence = this.deterministicEvidence(node, result);
    if (node.autoAcceptance && node.type === 'handoff' && result.status === 'succeeded') {
      target.evidence = {...target.evidence, acceptance: this.acceptancePack(fresh, target).data};
    }
    await this.persistIfActiveAsync(fresh);
  }

  /**
   * Fixed npm preset for build/test/verify, rechecked at execution time:
   * host-confirmed full-access unrestricted parent policy + trusted
   * canonical project path, a same-name script in the project package.json,
   * and the trusted node/npm CLI. The Rust DAG planner decides availability
   * and constructs the preset; the client supplied only the node type.
   */
  private async deterministicCommandNode(run: InternalRun, node: InternalNode): Promise<{node?: DeterministicNode; error?: string}> {
    const key = `${run.id}:${node.id}`;
    if (this.closed || this.abortedCommands.has(key)) return {error: '命令已取消'};
    let leaseScopeKey: string | undefined;
    if (node.type === 'build') {
      try { leaseScopeKey = projectScopeKey(run.projectPath); }
      catch (error) { return {error: boundedText(error instanceof Error ? error.message : String(error), 1000)}; }
    }
    const plan = await this.planCommand({
      parentId: run.parentId,
      projectPath: run.projectPath,
      recheckAccess: true,
      requestedType: node.type as DagStudioNodeType,
      nodeId: node.id,
      runId: run.id,
      ...(leaseScopeKey ? {leaseScopeKey} : {}),
    });
    if (this.closed || this.abortedCommands.has(key)) return {error: '命令已取消'};
    if (plan.error) return {error: plan.error};
    if (!plan.preset) return {error: '命令预设不可用：未生成命令预设'};
    return {node: plan.preset};
  }

  /** Cancellation/close guard applied to both default spawn and injected executors. */
  private commandExecutor(key: string): CommandExecutor {
    const executor = this.deps.deterministicExecutor ?? this.spawnCommandExecutor(key);
    return async (request) => {
      if (this.closed || this.abortedCommands.has(key)) {
        return {exitCode: null, stdout: '', stderr: '命令已取消', durationMs: 0};
      }
      return executor(request);
    };
  }

  private abortCommandChild(key: string): void {
    this.abortedCommands.add(key);
    const child = this.commandChildren.get(key);
    if (child) killChildTree(child);
  }

  /** Spawn executor for presets: no shell, sanitized child env, killable by stop. */
  private spawnCommandExecutor(key: string): CommandExecutor {
    return (request) => new Promise<CommandResult>((resolve) => {
      if (this.closed || this.abortedCommands.has(key)) {
        resolve({exitCode: null, stdout: '', stderr: '命令已取消', durationMs: 0});
        return;
      }
      const startedAt = Date.now();
      let stdout = '', stderr = '', timedOut = false, settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (result: CommandResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.commandChildren.delete(key);
        this.abortedCommands.delete(key);
        resolve({...result, durationMs: Date.now() - startedAt});
      };
      let child: ChildProcess;
      try {
        const env = sanitizedChildEnv(request.env);
        // The trusted node directory first, so preset scripts resolve the
        // same node/npm runtime instead of any PATH shim.
        const nodeDir = path.dirname(request.command);
        env.PATH = env.PATH ? `${nodeDir}${path.delimiter}${env.PATH}` : nodeDir;
        child = spawn(request.command, request.args, {
          cwd: request.cwd, env, shell: false, windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({exitCode: null, stdout, stderr: `${stderr}${error instanceof Error ? error.message : String(error)}`});
        return;
      }
      this.commandChildren.set(key, child);
      timer = request.timeoutMs ? setTimeout(() => { timedOut = true; killChildTree(child); }, request.timeoutMs) : undefined;
      timer?.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString('utf8')).slice(-262144); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-262144); });
      child.on('error', (error) => finish({exitCode: null, stdout, stderr: `${stderr}${error.message}`, timedOut, signal: null}));
      child.on('close', (code, signal) => finish({exitCode: code, stdout, stderr, timedOut, signal: signal ?? null}));
    });
  }

  private async deterministicNode(run: InternalRun, node: InternalNode, scopeKey: string): Promise<DeterministicNode> {
    switch (node.type) {
      case 'diff':
        return {id: node.id, type: 'diff'};
      case 'barrier':
        return {id: node.id, type: 'barrier', mode: node.mode ?? 'all_success', upstreamIds: [...node.dependsOn]};
      case 'condition':
        return {
          id: node.id, type: 'condition', upstreamIds: [...node.dependsOn],
          condition: {...node.condition!, ...(node.dependsOn[0] ? {upstreamId: node.dependsOn[0]} : {})},
        };
      case 'handoff': {
        const existing = await this.deps.artifacts.getAsync(scopeKey, node.id);
        const producer = node.dependsOn.map((dep) => run.nodes.find((candidate) => candidate.id === dep)?.taskId).find(Boolean) ?? run.parentId;
        const pack = node.autoAcceptance ? this.acceptancePack(run, node) : undefined;
        return {
          id: node.id, type: 'handoff',
          handoff: {
            mode: existing ? 'read' : 'publish', scopeKey, artifactId: node.id, producerTaskId: producer,
            summary: pack?.summary ?? boundedText(node.summary ?? node.text ?? '', 8000),
            files: pack?.files ?? node.paths ?? this.upstreamFiles(run, node),
            ...(existing ? {} : {expectedRevision: 0}),
          },
        };
      }
      default:
        throw new DagStudioError(400, `确定性节点类型不支持：${node.type}`);
    }
  }

  private deterministicSummary(node: InternalNode, result: NodeResult): string {
    if (node.type === 'diff' && result.diffStat) return `diff: ${result.diffStat.filesChanged} files (+${result.diffStat.insertions}/-${result.diffStat.deletions})`;
    if (node.type === 'condition') return `condition ${result.conditionField ?? ''}=${JSON.stringify(result.conditionActual)} matched=${result.conditionMatched === true}`;
    if (node.type === 'barrier') return result.error ?? 'barrier settled';
    if (node.type === 'handoff') return result.artifact?.summary ?? result.handoffContext?.summary ?? node.summary ?? '';
    return result.error ?? '';
  }

  private deterministicEvidence(node: InternalNode, result: NodeResult): Record<string, unknown> {
    const evidence: Record<string, unknown> = {
      source: 'gateway', type: node.type, detStatus: result.status, durationMs: result.durationMs,
    };
    if (result.exitCode !== undefined) evidence.exitCode = result.exitCode;
    if (result.leaseConflict) evidence.leaseConflict = {holderTaskId: result.leaseConflict.holderTaskId, path: result.leaseConflict.path, expiresAt: result.leaseConflict.expiresAt};
    if (result.lease) evidence.lease = {path: result.lease.path, kind: result.lease.kind, expiresAt: result.lease.expiresAt};
    if (result.stdoutTail) evidence.stdoutTail = boundedText(result.stdoutTail, 1000);
    if (result.stderrTail) evidence.stderrTail = boundedText(result.stderrTail, 1000);
    if (result.diffStat) {
      evidence.diffStat = result.diffStat;
      evidence.changedFiles = (result.changedFiles ?? []).slice(0, 100).map((file) => ({
        path: file.path, insertions: file.insertions, deletions: file.deletions, binary: file.binary,
        ...(file.classification ? {classification: file.classification} : {}),
      }));
    }
    if (result.conditionMatched !== undefined) {
      evidence.conditionMatched = result.conditionMatched;
      evidence.conditionField = result.conditionField;
      evidence.conditionActual = typeof result.conditionActual === 'number' || typeof result.conditionActual === 'boolean' || typeof result.conditionActual === 'string'
        ? result.conditionActual
        : boundedText(JSON.stringify(result.conditionActual ?? null), 500);
    }
    if (result.barrierMode) {
      evidence.barrierMode = result.barrierMode;
      evidence.upstreamNodeIds = result.upstreamNodeIds;
      if (result.missingUpstreamIds?.length) evidence.missingUpstreamIds = result.missingUpstreamIds;
    }
    if (result.artifact) {
      evidence.artifact = {
        scopeKey: result.artifact.scopeKey, artifactId: result.artifact.artifactId,
        revision: result.artifact.revision, producerTaskId: result.artifact.producerTaskId,
        summary: boundedText(result.artifact.summary, SUMMARY_LIMIT), files: result.artifact.files,
      };
    }
    void node;
    return evidence;
  }

  /**
   * Structured acceptance pack for an auto-generated handoff node, built
   * from the persisted evidence of its transitive ancestors only: diff
   * stat + changed files, each preset command's status/exit code/duration,
   * agent outcomes and the union of changed files. Bounded throughout.
   */
  private acceptancePack(run: InternalRun, node: InternalNode): { summary: string; files: string[]; data: Record<string, unknown> } {
    const ancestors = new Set<string>();
    const visit = (id: string): void => {
      if (ancestors.has(id)) return;
      ancestors.add(id);
      for (const depId of run.nodes.find((candidate) => candidate.id === id)?.dependsOn ?? []) visit(depId);
    };
    for (const depId of node.dependsOn) visit(depId);
    const entries = run.nodes.filter((candidate) => ancestors.has(candidate.id));
    const files: string[] = [];
    const seenFiles = new Set<string>();
    const addFile = (value: unknown): void => {
      if (typeof value === 'string' && value && !seenFiles.has(value) && files.length < 100) { seenFiles.add(value); files.push(value); }
    };
    for (const entry of entries) {
      for (const file of entry.paths ?? []) addFile(file);
      const evidence = (entry.evidence ?? {}) as { changedFiles?: Array<{ path: string }>; artifact?: { files?: unknown } };
      for (const file of evidence.changedFiles ?? []) addFile(file.path);
      if (Array.isArray(evidence.artifact?.files)) for (const file of evidence.artifact.files) addFile(file);
    }
    const lines: string[] = [DAG_ACCEPTANCE_SUMMARY];
    let diffData: Record<string, unknown> | undefined;
    const commands: Array<Record<string, unknown>> = [];
    const agents: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const evidence = (entry.evidence ?? {}) as Record<string, unknown>;
      const numberField = (field: string): number | undefined => typeof evidence[field] === 'number' ? evidence[field] as number : undefined;
      if (entry.type === 'diff') {
        const stat = isRecord(evidence.diffStat) ? evidence.diffStat : undefined;
        const changedPaths = (Array.isArray(evidence.changedFiles) ? evidence.changedFiles : [])
          .map((file) => isRecord(file) && typeof file.path === 'string' ? file.path : undefined)
          .filter((file): file is string => Boolean(file));
        const statNumber = (field: string): number | undefined => stat && typeof stat[field] === 'number' ? stat[field] as number : undefined;
        diffData = {
          nodeId: entry.id, status: entry.status,
          ...(statNumber('filesChanged') !== undefined ? { filesChanged: statNumber('filesChanged') } : {}),
          ...(statNumber('insertions') !== undefined ? { insertions: statNumber('insertions') } : {}),
          ...(statNumber('deletions') !== undefined ? { deletions: statNumber('deletions') } : {}),
          files: changedPaths,
        };
        lines.push(boundedText(`diff ${entry.id}: ${entry.status}${stat ? ` ${statNumber('filesChanged') ?? 0} files (+${statNumber('insertions') ?? 0}/-${statNumber('deletions') ?? 0})` : ''}${changedPaths.length ? ` ${changedPaths.join(', ')}` : ''}`, 1000));
      } else if (entry.type === 'build' || entry.type === 'test' || entry.type === 'verify') {
        const exitCode = numberField('exitCode');
        const durationMs = numberField('durationMs');
        commands.push({
          nodeId: entry.id, type: entry.type, status: entry.status,
          ...(exitCode !== undefined ? { exitCode } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
        });
        lines.push(`npm run ${entry.type} ${entry.id}: ${entry.status}${exitCode !== undefined ? ` exitCode=${exitCode}` : ''}${durationMs !== undefined ? ` ${durationMs}ms` : ''}`);
      } else if (entry.type === 'agent') {
        agents.push({ nodeId: entry.id, status: entry.status, ...(entry.taskId ? { taskId: entry.taskId } : {}) });
      }
    }
    if (agents.length) lines.push(`agents: ${agents.map((agent) => `${agent.nodeId as string}=${agent.status as string}`).join(', ')}`);
    if (files.length) lines.push(`files: ${files.join(', ')}`);
    return {
      summary: boundedText(lines.join('\n'), 8000), files,
      data: { version: 1, ...(diffData ? { diff: diffData } : {}), commands, agents, files },
    };
  }

  private upstreamResults(run: InternalRun, node: InternalNode): NodeResult[] {
    const results: NodeResult[] = [];
    for (const depId of node.dependsOn) {
      const dep = run.nodes.find((candidate) => candidate.id === depId);
      if (!dep) continue;
      const evidence = (dep.evidence ?? {}) as Record<string, unknown>;
      const detStatus = typeof evidence.detStatus === 'string' ? evidence.detStatus : dep.status === 'succeeded' ? 'succeeded' : 'failed';
      results.push({
        nodeId: dep.id,
        type: (dep.type === 'agent' ? 'diff' : dep.type) as NodeResult['type'],
        status: (['succeeded', 'failed', 'blocked', 'timed_out'].includes(detStatus) ? detStatus : 'failed') as NodeResult['status'],
        success: dep.status === 'succeeded',
        ok: dep.status === 'succeeded',
        measuredBy: 'gateway',
        durationMs: typeof evidence.durationMs === 'number' ? evidence.durationMs : 0,
        ...(typeof evidence.exitCode === 'number' ? {exitCode: evidence.exitCode} : {}),
        ...(evidence.diffStat ? {diffStat: evidence.diffStat as NodeResult['diffStat']} : {}),
        ...(dep.error ? {error: dep.error} : {}),
      } as NodeResult);
    }
    return results;
  }

  private upstreamFiles(run: InternalRun, node: InternalNode): string[] {
    const files = new Set<string>();
    for (const depId of node.dependsOn) {
      const dep = run.nodes.find((candidate) => candidate.id === depId);
      for (const file of dep?.paths ?? []) files.add(file);
      const changed = (dep?.evidence as {changedFiles?: Array<{path: string}>} | undefined)?.changedFiles;
      for (const file of changed ?? []) files.add(file.path);
    }
    return [...files];
  }

  private async composeAgentText(run: InternalRun, node: InternalNode): Promise<string> {
    const base = node.text!;
    const mode = node.contextMode ?? 'none';
    const hasSelectiveFiles = mode === 'selective' && (node.paths?.length ?? 0) > 0;
    if (mode === 'none' || (!node.dependsOn.length && !hasSelectiveFiles)) return base;
    const scopeKey = dagRunScopeKey(run.id);
    const artifacts: CollaborationArtifact[] = [];
    const changedFiles = new Set<string>(node.paths ?? []);
    const deps: InternalNode[] = [];
    const upstreamKeys: ({scopeKey: string; artifactId: string} | undefined)[] = [];
    for (const depId of node.dependsOn) {
      const dep = run.nodes.find((candidate) => candidate.id === depId);
      if (!dep) continue;
      deps.push(dep);
      upstreamKeys.push(
        dep.type === 'handoff' ? {scopeKey, artifactId: dep.id}
        : dep.type === 'agent' && dep.batchId && dep.roundId ? {scopeKey: batchScopeKey(dep.batchId), artifactId: `handoff:${dep.roundId}`}
        : undefined,
      );
    }
    // One batch read for all upstream artifacts, in dependsOn order
    // (duplicates repeated, each key resolved in its own scope). The
    // per-key read remains the fallback when no Rust path is available.
    const fetched = await this.deps.artifacts.getManyAsync(upstreamKeys).catch(() => undefined);
    for (let index = 0; index < deps.length; index += 1) {
      const dep = deps[index];
      let artifact: CollaborationArtifact | undefined = fetched ? fetched[index] : undefined;
      if (!fetched && upstreamKeys[index]) {
        const key = upstreamKeys[index]!;
        artifact = await this.deps.artifacts.getAsync(key.scopeKey, key.artifactId);
      }
      if (!artifact) {
        artifact = {
          scopeKey: dep.type === 'handoff' ? scopeKey : dep.batchId ? batchScopeKey(dep.batchId) : scopeKey,
          artifactId: dep.type === 'agent' && dep.roundId ? `handoff:${dep.roundId}` : dep.id,
          revision: 1, scopeRevision: 0,
          producerTaskId: dep.taskId ?? run.parentId,
          summary: boundedText(dep.summary ?? dep.error ?? `${dep.id} ${dep.status}`, 2000),
          files: dep.paths ?? [],
          contracts: [], breaking: false,
          createdAt: run.updatedAt, updatedAt: run.updatedAt,
        };
      }
      artifacts.push(artifact);
      for (const file of artifact.files) changedFiles.add(file);
      const changed = (dep.evidence as {changedFiles?: Array<{path: string}>} | undefined)?.changedFiles;
      for (const file of changed ?? []) changedFiles.add(file.path);
    }
    const contextInputs = {
      node: {nodeId: node.id, inherit: mode},
      selectiveSource: {files: node.paths ?? [], artifactIds: artifacts.map((artifact) => artifact.artifactId)},
      upstreamArtifacts: artifacts,
      changedFiles: [...changedFiles],
      fileExcerpts: mode === 'selective' ? await this.readSelectiveExcerpts(run.projectPath, node.paths ?? []) : undefined,
    };
    let contextText: string | undefined;
    if (this.useRust) {
      const result = await this.readRunData<{text?: unknown}>({
        mode: 'context',
        inherit: mode,
        selectiveSource: contextInputs.selectiveSource,
        upstreamArtifacts: artifacts.map((artifact) => ({
          scopeKey: artifact.scopeKey,
          artifactId: artifact.artifactId,
          revision: artifact.revision,
          producerTaskId: artifact.producerTaskId,
          summary: artifact.summary,
          files: artifact.files,
          contracts: artifact.contracts,
          remaining: artifact.remaining,
          breaking: artifact.breaking,
          ...(artifact.verification ? {verificationEntries: renderVerificationEntries(artifact.verification)} : {}),
        })),
        changedFiles: contextInputs.changedFiles,
        ...(contextInputs.fileExcerpts !== undefined ? {fileExcerpts: contextInputs.fileExcerpts} : {}),
      });
      if (result && typeof result.text === 'string') contextText = result.text;
    }
    if (contextText === undefined) contextText = buildContextInheritance(mode, contextInputs).text;
    return `${base}\n\n--- 工作流上游上下文（${mode}）---\n${contextText}`;
  }

  /**
   * Async bounded excerpt reads for selective context. The boundary logic
   * mirrors workspaceFiles.resolveWorkspacePath (realpath of the nearest
   * existing ancestor must stay inside the real project root, so junctions
   * and symlinks cannot escape), plus sensitive-name rejection and a total
   * byte budget. Only the bytes that will be quoted are read.
   */
  private async readSelectiveExcerpts(projectPath: string, paths: string[]): Promise<Record<string, string>> {
    const excerpts: Record<string, string> = {};
    let realRoot: string;
    try { realRoot = await fs.realpath(projectPath); } catch { return excerpts; }
    const outside = (target: string) => { const rel = path.relative(realRoot, target); return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); };
    let remainingBytes = 32 * 1024;
    for (const file of paths.slice(0, 32)) {
      if (remainingBytes <= 0) break;
      try {
        const segments = file.replaceAll('\\', '/').split('/').filter(Boolean);
        if (segments.some((segment) => segment.includes(':')) || isSensitiveContextPath(segments)) continue;
        const lexical = path.resolve(projectPath, file);
        let ancestor = lexical;
        for (;;) {
          try { ancestor = await fs.realpath(ancestor); break; } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            const parent = path.dirname(ancestor);
            if (parent === ancestor) throw error;
            ancestor = parent;
          }
        }
        if (outside(ancestor)) continue;
        const realTarget = await fs.realpath(lexical).catch(() => undefined);
        if (!realTarget || outside(realTarget)) continue;
        const info = await fs.stat(realTarget);
        if (!info.isFile() || info.size > 256 * 1024) continue;
        const toRead = Math.min(info.size, remainingBytes, 8192);
        if (toRead <= 0) continue;
        const handle = await fs.open(realTarget, 'r');
        try {
          const buffer = Buffer.alloc(toRead);
          const {bytesRead} = await handle.read(buffer, 0, toRead, 0);
          const text = buffer.subarray(0, bytesRead).toString('utf8');
          if (text.includes('\u0000')) continue;
          excerpts[file] = text;
          remainingBytes -= bytesRead;
        } finally { await handle.close(); }
      } catch { /* a missing or unsafe selective file stays an omitted source */ }
    }
    return excerpts;
  }
}
