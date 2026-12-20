import { gatewayPolicy } from './gatewayPolicy.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { rustRead } from './rustRead.js';
import {
  classifyOwnedChanges,
  leasePathsOverlap,
  normalizeLeasePath,
  type AcquireWriteLeaseResult,
  type CollaborationArtifact,
  type OwnedChangeReport,
  type PathLike,
  type PublishArtifactInput,
  type PublishArtifactResult,
  type WriteLease,
  type WriteLeaseConflict,
} from './collaborationArtifacts.js';

// Deterministic (non-model) DAG nodes, the five-stage delivery gate and the
// bounded fix loop (docs/multi-agent-repair-plan-20261212.md sections 6 / 8).
//
// Every result produced here is measured by the gateway itself: command exit
// codes and durations, `git diff --numstat` / `git ls-files` snapshots, and
// lease / artifact registry outcomes. Nothing accepts a subagent's verbal
// claim as measurement — see `measuredBy: 'gateway'` on NodeResult and the
// `subagent_self_report` vs `gateway` evidence split in DeliveryGateTracker.
//
// External effects sit behind injectable seams (CommandExecutor,
// GitInspector, artifact/lease registries) so DAG orchestration and tests
// never need a real shell or repository unless they ask for one.

export type DeterministicNodeType =
  | 'build'
  | 'test'
  | 'verify'
  | 'diff'
  | 'barrier'
  | 'condition'
  | 'handoff';

export type NodeStatus = 'succeeded' | 'failed' | 'blocked' | 'timed_out';
export type EvidenceSource = 'gateway' | 'subagent_self_report';

export type BarrierMode = 'all_success' | 'all_settled' | 'any_success';

export interface ConditionSpec {
  /** Upstream node to read; defaults to the node's first upstream / only result. */
  upstreamId?: string;
  sourceNodeId?: string;
  /** Dot path into the upstream NodeResult, e.g. `exitCode` or `diffStat.filesChanged`. */
  field?: string;
  equals?: unknown;
  in?: unknown[];
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  /** Shortcut for `{ field: 'exitCode', equals: <n> }`. */
  exitCode?: number;
  /** Shortcut for `{ field: 'status', equals: <s> }`. */
  status?: string;
  /** Shortcut for `{ field: 'success', equals: <b> }`. */
  success?: boolean;
}

export interface HandoffSpec {
  mode?: 'publish' | 'read';
  scopeKey?: string;
  artifactId?: string;
  producerTaskId?: string;
  summary?: string;
  files?: string[];
  contracts?: string[];
  remaining?: string[];
  breaking?: boolean;
  verification?: PublishArtifactInput['verification'];
  expectedRevision?: number;
  revision?: number;
}

export interface DeterministicNode {
  id: string;
  type: DeterministicNodeType;
  /** build/test/verify: executable name or path (no shell string). */
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** build: output tree to lease-lock (default `dist`); relative to cwd. */
  buildOutputPath?: string;
  leaseScopeKey?: string;
  holderTaskId?: string;
  holderLabel?: string;
  leaseTtlMs?: number;
  /** diff */
  baselineRef?: string;
  leasedPaths?: PathLike[];
  dirtyBeforeFiles?: PathLike[];
  otherLeasedFiles?: PathLike[];
  /** diff: fail when any change is outside the lease or shared-dirty. */
  expectVerified?: boolean;
  failOnOutsideLease?: boolean;
  /** barrier */
  mode?: BarrierMode;
  upstreamIds?: string[];
  /** condition */
  condition?: ConditionSpec;
  /** handoff (top-level fields or the nested `handoff` object) */
  handoff?: HandoffSpec;
  scopeKey?: string;
  artifactId?: string;
  producerTaskId?: string;
  summary?: string;
  files?: string[];
  contracts?: string[];
  remaining?: string[];
  breaking?: boolean;
  verification?: PublishArtifactInput['verification'];
  expectedRevision?: number;
  revision?: number;
  handoffMode?: 'publish' | 'read';
  /** Routing emitted on this result (`nextBranch` on match/success). */
  nextBranch?: string;
  onSuccessBranch?: string;
  elseBranch?: string;
  onFailureBranch?: string;
}

export interface CommandRequest {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs?: number;
  timedOut?: boolean;
  signal?: string | null;
}

export type CommandExecutor = (request: CommandRequest) => Promise<CommandResult>;

export interface DiffFileStat {
  path: string;
  insertions: number;
  deletions: number;
  binary: boolean;
}

export interface DiffFileEntry extends DiffFileStat {
  classification?: OwnedChangeReport['entries'][number]['classification'];
  normalizedPath?: string;
}

export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
  binaryFiles: number;
}

export interface GitChangeSnapshot {
  files: DiffFileStat[];
  dirtyBeforeFiles?: PathLike[];
  otherLeasedFiles?: PathLike[];
}

export type GitInspector = (request: {
  cwd: string;
  baselineRef?: string;
}) => Promise<GitChangeSnapshot> | GitChangeSnapshot;

export interface ArtifactStoreLike {
  publish(input: PublishArtifactInput): PublishArtifactResult;
  publishAsync?(input: PublishArtifactInput): Promise<PublishArtifactResult>;
  get(
    scopeKey: string,
    artifactId: string,
    revision?: number,
  ): CollaborationArtifact | undefined;
  getAsync?(
    scopeKey: string,
    artifactId: string,
    revision?: number,
  ): Promise<CollaborationArtifact | undefined>;
}

export interface LeaseRegistryLike {
  acquire(input: {
    scopeKey: string;
    holderTaskId: string;
    holderLabel?: string;
    path: string;
    kind?: 'write' | 'build_output';
    ttlMs?: number;
  }): AcquireWriteLeaseResult;
  release(leaseId: string, holderTaskId: string): boolean;
}

export interface NodeResult {
  nodeId: string;
  type: DeterministicNodeType;
  status: NodeStatus;
  success: boolean;
  /** Accessible alias of `success`. */
  ok: boolean;
  measuredBy: 'gateway';
  durationMs: number;
  exitCode?: number | null;
  timedOut?: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  holderTaskId?: string;
  /** Last <= 4000 chars of each stream. `stdout`/`stderr` alias the tails. */
  stdoutTail?: string;
  stderrTail?: string;
  stdout?: string;
  stderr?: string;
  nextBranch?: string;
  branch?: string;
  error?: string;
  /** build lease outcome */
  lease?: WriteLease;
  leaseConflict?: WriteLeaseConflict;
  /** diff */
  changedFiles?: DiffFileEntry[];
  diffStat?: DiffStat;
  ownership?: OwnedChangeReport;
  confidence?: OwnedChangeReport['confidence'];
  baselineRef?: string;
  /** barrier */
  barrierMode?: BarrierMode;
  upstreamNodeIds?: string[];
  missingUpstreamIds?: string[];
  /** condition */
  conditionMatched?: boolean;
  conditionField?: string;
  conditionActual?: unknown;
  /** handoff */
  artifact?: CollaborationArtifact;
  contractChanged?: boolean;
  handoffContext?: {
    scopeKey: string;
    artifactId: string;
    revision: number;
    summary: string;
    files: string[];
    contracts: string[];
  };
  producerTaskId?: string;
}

export type DeterministicNodeResult = NodeResult;

export interface DeterministicNodeContext {
  cwd?: string;
  executor?: CommandExecutor;
  gitInspector?: GitInspector;
  leaseRegistry?: LeaseRegistryLike;
  artifactRegistry?: ArtifactStoreLike;
  scopeKey?: string;
  holderTaskId?: string;
  holderLabel?: string;
  defaultTimeoutMs?: number;
  leasedPaths?: PathLike[];
  dirtyBeforeFiles?: PathLike[];
  otherLeasedFiles?: PathLike[];
  upstreamResults?: readonly NodeResult[] | ReadonlyMap<string, NodeResult> | Record<string, NodeResult>;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

const NODE_TYPES: ReadonlySet<string> = new Set([
  'build', 'test', 'verify', 'diff', 'barrier', 'condition', 'handoff',
]);

const COMMAND_TYPES: ReadonlySet<DeterministicNodeType> = new Set(['build', 'test', 'verify']);
// Commands run with shell:false, so spaces and backslashes in a Windows
// executable path (e.g. `D:\Program Files\nodejs\node.exe`) are legitimate.
// Shell syntax and control characters are not.
const SHELL_META = /[\t\n\r;&|<>`$'"*?~#()[\]{}!]/;

export function validateCommand(command: unknown, field = 'command'): string {
  const value = requireNonEmptyString(command, field);
  if (SHELL_META.test(value)) {
    throw new Error(
      `${field} must be a single executable (no shell syntax or metacharacters): ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** Keep only the tail of a command stream so results stay bounded. */
export function tailOutput(text: string, maxChars = 4000): string {
  if (typeof text !== 'string') return '';
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveAgainst(cwd: string, value: PathLike): string {
  const raw = typeof value === 'string' ? value : 'path' in value ? value.path : value.file;
  return path.resolve(cwd, raw);
}

function upstreamList(context: DeterministicNodeContext): NodeResult[] {
  const upstream = context.upstreamResults;
  if (!upstream) return [];
  if (Array.isArray(upstream)) return [...upstream];
  if (upstream instanceof Map) return [...upstream.values()];
  return Object.values(upstream);
}

function upstreamById(context: DeterministicNodeContext): Map<string, NodeResult> {
  return new Map(upstreamList(context).map((result) => [result.nodeId, result]));
}

// --- Default command executor (no shell) -------------------------------------

function killChild(child: ReturnType<typeof spawn>): void {
  if (!child.pid) {
    child.kill();
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => child.kill());
      return;
    } catch {
      child.kill();
    }
    return;
  }
  child.kill();
}

export const defaultCommandExecutor: CommandExecutor = (request) =>
  new Promise<CommandResult>((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, durationMs: Date.now() - started });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(request.command, request.args, {
        cwd: request.cwd,
        env: { ...process.env, ...(request.env ?? {}) },
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ exitCode: null, stdout, stderr: `${stderr}${toMessage(error)}` });
      return;
    }
    const timer = request.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killChild(child);
        }, request.timeoutMs)
      : undefined;
    timer?.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(-262144);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-262144);
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      finish({ exitCode: null, stdout, stderr: `${stderr}${toMessage(error)}`, timedOut, signal: null });
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      finish({ exitCode: code, stdout, stderr, timedOut, signal: signal ?? null });
    });
  });

// --- Default git inspector -----------------------------------------------------

export interface GitDiffInspection {
  files: DiffFileEntry[];
  outsideLease?: number;
}

type GitDiffRustResult = {
  files?: unknown;
  outsideLease?: unknown;
  error?: unknown;
  message?: unknown;
};

function gitDiffFailure(baselineRef: string, code: string, detail?: unknown): Error {
  const suffix = typeof detail === 'string' && detail.trim() ? `: ${detail}` : '';
  return new Error(`git diff --numstat ${baselineRef} failed: ${code}${suffix}`);
}

/** Rust `workspace_diff` dag_diff: real numstat plus per-file untracked stats. */
export async function inspectGitDiff(
  cwd: string,
  baselineRef: string,
  studioLeases?: string[],
): Promise<GitDiffInspection> {
  const result = await rustRead<GitDiffRustResult>('workspace_diff', {
    kind: 'dag_diff',
    root: path.resolve(cwd),
    baselineRef,
    ...(studioLeases !== undefined ? { studioLeases } : {}),
  });
  if (!result || typeof result !== 'object') throw gitDiffFailure(baselineRef, 'git_unavailable');
  if (typeof result.error === 'string') throw gitDiffFailure(baselineRef, result.error, result.message);
  if (!Array.isArray(result.files)) throw gitDiffFailure(baselineRef, 'invalid_response', 'missing files');
  const rawFiles: unknown[] = result.files;
  if (rawFiles.some((entry) => {
    if (!entry || typeof entry !== 'object') return true;
    const file = entry as Partial<DiffFileEntry>;
    return typeof file.path !== 'string'
      || typeof file.insertions !== 'number' || !Number.isFinite(file.insertions)
      || typeof file.deletions !== 'number' || !Number.isFinite(file.deletions)
      || typeof file.binary !== 'boolean';
  })) {
    throw gitDiffFailure(baselineRef, 'invalid_response', 'bad file entry');
  }
  const files = (rawFiles as DiffFileEntry[]).sort((a, b) => a.path.localeCompare(b.path));
  const inspection: GitDiffInspection = { files };
  if (result.outsideLease !== undefined) {
    if (typeof result.outsideLease !== 'number' || !Number.isFinite(result.outsideLease)) {
      throw gitDiffFailure(baselineRef, 'invalid_response', 'bad outsideLease');
    }
    inspection.outsideLease = result.outsideLease;
  }
  return inspection;
}

/** Real workspace snapshot: `git diff --numstat <ref>` plus untracked files. */
export const defaultGitInspector: GitInspector = async ({ cwd, baselineRef }) => {
  const ref = baselineRef ?? 'HEAD';
  const inspection = await inspectGitDiff(cwd, ref);
  return { files: inspection.files };
};

// --- Node execution --------------------------------------------------------------

function baseResult(
  node: DeterministicNode,
  startedAt: number,
  overrides: Partial<NodeResult> = {},
): NodeResult {
  const success = overrides.success ?? (overrides.status === 'succeeded');
  // success/ok always mirror each other, whatever overrides carried.
  const { success: _ignoredSuccess, ok: _ignoredOk, ...rest } = overrides;
  void _ignoredSuccess;
  void _ignoredOk;
  return {
    ...rest,
    nodeId: node.id,
    type: node.type,
    status: overrides.status ?? 'failed',
    success,
    ok: success,
    measuredBy: 'gateway',
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

/** Raw command observation: host effects only, no status decision. */
export interface CommandObservation {
  command: string;
  args: string[];
  cwd: string;
  holderTaskId: string;
  timeoutMs?: number;
  durationMs: number;
  lease?: WriteLease;
  leaseConflict?: WriteLeaseConflict;
  outputPath?: string;
  raceTimedOut?: boolean;
  timedOut: boolean;
  exitCode: number | null;
  stdoutTail: string;
  stderrTail: string;
}

export async function observeCommandNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt = Date.now(),
): Promise<CommandObservation> {
  const command = validateCommand(node.command, 'command');
  const args = node.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new Error('args must be an array of strings');
  }
  const cwd = context.cwd ?? node.cwd ?? process.cwd();
  const timeoutMs = node.timeoutMs ?? context.defaultTimeoutMs;
  const executor = context.executor ?? defaultCommandExecutor;
  const holderTaskId = node.holderTaskId ?? context.holderTaskId ?? node.id;

  // build nodes lease-lock their output tree (default `dist/`) so two
  // builders cannot stomp the same directory. Acquired synchronously before
  // any await, so a concurrent run observes the lock immediately.
  let lease: WriteLease | undefined;
  const wantsLock = node.type === 'build' && context.leaseRegistry !== undefined;
  if (wantsLock) {
    const outputPath = path.resolve(cwd, node.buildOutputPath ?? 'dist');
    const acquired = context.leaseRegistry!.acquire({
      scopeKey: node.leaseScopeKey ?? node.scopeKey ?? context.scopeKey ?? 'default',
      holderTaskId,
      holderLabel: node.holderLabel ?? context.holderLabel,
      path: outputPath,
      kind: 'build_output',
      ttlMs: node.leaseTtlMs,
    });
    if (!acquired.acquired) {
      return {
        command, args, cwd, holderTaskId, timeoutMs,
        durationMs: Math.max(0, Date.now() - startedAt),
        leaseConflict: acquired.conflict, outputPath,
        timedOut: false, exitCode: null, stdoutTail: '', stderrTail: '',
      };
    }
    lease = acquired.lease;
  }

  try {
    const request: CommandRequest = { command, args, cwd, timeoutMs, env: node.env };
    const executorPromise: Promise<CommandResult> = Promise.resolve()
      .then(() => executor(request))
      .catch((error: unknown) => ({
        exitCode: null,
        stdout: '',
        stderr: toMessage(error),
      }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = timeoutMs
      ? new Promise<'__timed_out'>((resolve) => {
          timer = setTimeout(() => resolve('__timed_out'), timeoutMs);
          timer.unref?.();
        })
      : undefined;
    const raced = timeoutPromise
      ? await Promise.race([executorPromise, timeoutPromise])
      : await executorPromise;
    if (timer) clearTimeout(timer);

    if (raced === '__timed_out') {
      return {
        command, args, cwd, holderTaskId, timeoutMs,
        durationMs: Math.max(0, Date.now() - startedAt),
        lease, raceTimedOut: true, timedOut: true,
        exitCode: null, stdoutTail: '', stderrTail: '',
      };
    }
    const result = raced;
    return {
      command, args, cwd, holderTaskId, timeoutMs,
      durationMs: Math.max(0, Date.now() - startedAt),
      lease, timedOut: result.timedOut === true,
      exitCode: result.exitCode,
      stdoutTail: tailOutput(result.stdout ?? ''),
      stderrTail: tailOutput(result.stderr ?? ''),
    };
  } finally {
    if (lease && context.leaseRegistry) {
      try {
        context.leaseRegistry.release(lease.leaseId, holderTaskId);
      } catch {
        // Lease expiry is the backstop; a failed release must not mask the result.
      }
    }
  }
}

async function runCommandNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt: number,
): Promise<NodeResult> {
  const observation = await observeCommandNode(node, context, startedAt);
  const {command, args, cwd, holderTaskId, lease} = observation;
  if (observation.leaseConflict) {
    const conflict = observation.leaseConflict;
    return baseResult(node, startedAt, {
      status: 'blocked',
      command, args, cwd, holderTaskId,
      exitCode: null,
      leaseConflict: conflict,
      error:
        `build output ${observation.outputPath} is leased by ${conflict.holderTaskId} ` +
        `(${conflict.kind}, until ${conflict.expiresAt}); command not run`,
    });
  }
  if (observation.raceTimedOut) {
    return baseResult(node, startedAt, {
      status: 'timed_out',
      timedOut: true,
      command, args, cwd, holderTaskId,
      exitCode: null, lease,
      error: `command timed out after ${observation.timeoutMs}ms: ${command} ${args.join(' ')}`.trim(),
    });
  }
  const status = (['succeeded', 'failed', 'timed_out'] as const)[gatewayPolicy.dag_command(+observation.timedOut, observation.exitCode ?? NaN)];
  const succeeded = status === 'succeeded';
  return baseResult(node, startedAt, {
    status,
    timedOut: observation.timedOut,
    exitCode: observation.exitCode,
    command, args, cwd, holderTaskId, lease,
    stdoutTail: observation.stdoutTail,
    stderrTail: observation.stderrTail,
    stdout: observation.stdoutTail,
    stderr: observation.stderrTail,
    nextBranch: succeeded ? node.nextBranch ?? node.onSuccessBranch : node.onFailureBranch,
    branch: succeeded ? node.nextBranch ?? node.onSuccessBranch : node.onFailureBranch,
  });
}

/** Raw diff observation: git snapshot + ownership classification, no pass/fail decision. */
export interface DiffObservation {
  cwd: string;
  baselineRef: string;
  durationMs: number;
  inspectionError?: string;
  changedFiles?: DiffFileEntry[];
  outsideLease?: number;
  sharedDirty?: number;
  ownership?: OwnedChangeReport;
}

export async function observeDiffNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt = Date.now(),
): Promise<DiffObservation> {
  const cwd = context.cwd ?? node.cwd ?? process.cwd();
  const inspector = context.gitInspector ?? defaultGitInspector;
  let snapshot: GitChangeSnapshot;
  try {
    snapshot = await inspector({ cwd, baselineRef: node.baselineRef });
  } catch (error) {
    return {
      cwd,
      baselineRef: node.baselineRef ?? 'HEAD',
      durationMs: Math.max(0, Date.now() - startedAt),
      inspectionError: toMessage(error),
    };
  }
  const take = (values?: PathLike[]) => (values ?? []).map((value) => resolveAgainst(cwd, value));
  const changedAbsolute = snapshot.files.map((file) => path.resolve(cwd, file.path));
  const ownership = classifyOwnedChanges({
    leasedPaths: take(node.leasedPaths ?? context.leasedPaths),
    changedFiles: changedAbsolute,
    dirtyBeforeFiles: take(node.dirtyBeforeFiles ?? context.dirtyBeforeFiles ?? snapshot.dirtyBeforeFiles),
    otherLeasedFiles: take(node.otherLeasedFiles ?? context.otherLeasedFiles ?? snapshot.otherLeasedFiles),
  });
  const byNormalized = new Map(ownership.entries.map((entry) => [entry.normalizedPath, entry]));
  const changedFiles: DiffFileEntry[] = snapshot.files.map((file) => {
    const normalizedPath = normalizeLeasePath(path.resolve(cwd, file.path));
    const entry = byNormalized.get(normalizedPath);
    return {
      ...file,
      classification: entry?.classification,
      normalizedPath,
    };
  });
  return {
    cwd,
    baselineRef: node.baselineRef ?? 'HEAD',
    durationMs: Math.max(0, Date.now() - startedAt),
    changedFiles,
    outsideLease: ownership.counts.outside_lease,
    sharedDirty: ownership.counts.shared_dirty,
    ownership,
  };
}

async function runDiffNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt: number,
): Promise<NodeResult> {
  const observation = await observeDiffNode(node, context, startedAt);
  if (observation.inspectionError !== undefined) {
    return baseResult(node, startedAt, {
      status: 'failed',
      cwd: observation.cwd,
      baselineRef: observation.baselineRef,
      error: `diff inspection failed: ${observation.inspectionError}`,
    });
  }
  const changedFiles = observation.changedFiles ?? [];
  const ownership = observation.ownership!;
  const diffStat: DiffStat = {
    filesChanged: changedFiles.length,
    insertions: changedFiles.reduce((sum, file) => sum + file.insertions, 0),
    deletions: changedFiles.reduce((sum, file) => sum + file.deletions, 0),
    binaryFiles: changedFiles.filter((file) => file.binary).length,
  };
  const unverified = ownership.counts.outside_lease + ownership.counts.shared_dirty;
  const succeeded = gatewayPolicy.dag_diff_passes(
    +(node.expectVerified === true), +(node.failOnOutsideLease === true),
    ownership.counts.outside_lease, ownership.counts.shared_dirty,
  ) === 1;
  return baseResult(node, startedAt, {
    status: succeeded ? 'succeeded' : 'failed',
    cwd: observation.cwd,
    baselineRef: observation.baselineRef,
    changedFiles,
    diffStat,
    ownership,
    confidence: ownership.confidence,
    nextBranch: succeeded ? node.nextBranch ?? node.onSuccessBranch : node.onFailureBranch,
    branch: succeeded ? node.nextBranch ?? node.onSuccessBranch : node.onFailureBranch,
    error: succeeded
      ? undefined
      : `${unverified} changed file(s) are not verified-owned (outside_lease=${ownership.counts.outside_lease}, shared_dirty=${ownership.counts.shared_dirty})`,
  });
}

const SETTLED_STATUSES: ReadonlySet<NodeStatus> = new Set(['succeeded', 'failed', 'timed_out']);

function runBarrierNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt: number,
): NodeResult {
  const mode: BarrierMode = node.mode ?? 'all_success';
  if (mode !== 'all_success' && mode !== 'all_settled' && mode !== 'any_success') {
    throw new Error(`barrier mode must be all_success | all_settled | any_success, got ${JSON.stringify(node.mode)}`);
  }
  const byId = upstreamById(context);
  const ids = node.upstreamIds ?? upstreamList(context).map((result) => result.nodeId);
  const present = ids.filter((id) => byId.has(id));
  const missing = ids.filter((id) => !byId.has(id));
  const results = present.map((id) => byId.get(id)!);
  const successes = results.filter((result) => result.success).length;
  const unsettled = results.filter((result) => !SETTLED_STATUSES.has(result.status));
  const outcome = gatewayPolicy.dag_barrier(
    mode === 'all_success' ? 0 : mode === 'all_settled' ? 1 : 2,
    ids.length, missing.length, successes, unsettled.length,
  );
  if (outcome === 1) {
    return baseResult(node, startedAt, {
      status: 'blocked', barrierMode: mode, upstreamNodeIds: ids, missingUpstreamIds: ids,
      error: 'barrier has no upstream results to evaluate',
    });
  }
  const status: NodeStatus = outcome === 0 ? 'succeeded' : outcome === 2 || outcome === 5 ? 'blocked' : 'failed';
  let reason: string;
  switch (outcome) {
    case 2:
      reason = (mode === 'any_success' ? 'no upstream success yet and ' : '') +
        `${missing.length} upstream result(s) missing: ${missing.join(',')}`;
      break;
    case 3: reason = 'no upstream succeeded'; break;
    case 4: reason = `upstream failed: ${results.filter((r) => !r.success).map((r) => r.nodeId).join(',')}`; break;
    case 5: reason = `upstream not settled: ${unsettled.map((r) => `${r.nodeId}:${r.status}`).join(',')}`; break;
    default:
      reason = mode === 'any_success'
        ? `at least one upstream succeeded (${successes}/${ids.length})`
        : `all ${ids.length} upstream node(s) ${mode === 'all_success' ? 'succeeded' : 'settled'}`;
  }
  const succeeded = status === 'succeeded';
  return baseResult(node, startedAt, {
    status,
    barrierMode: mode,
    upstreamNodeIds: ids,
    missingUpstreamIds: missing,
    nextBranch: succeeded ? node.nextBranch ?? node.onSuccessBranch : node.onFailureBranch,
    branch: succeeded ? node.nextBranch ?? node.onSuccessBranch : node.onFailureBranch,
    error: reason,
  });
}

function readField(source: unknown, field: string): unknown {
  let current: unknown = source;
  for (const segment of field.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function evaluateCondition(spec: ConditionSpec, actual: unknown): boolean {
  if (spec.in !== undefined) return Array.isArray(spec.in) && spec.in.some((value) => value === actual);
  if (typeof actual === 'number') {
    if (spec.gt !== undefined && !(actual > spec.gt)) return false;
    if (spec.gte !== undefined && !(actual >= spec.gte)) return false;
    if (spec.lt !== undefined && !(actual < spec.lt)) return false;
    if (spec.lte !== undefined && !(actual <= spec.lte)) return false;
    if (spec.gt !== undefined || spec.gte !== undefined || spec.lt !== undefined || spec.lte !== undefined) {
      return true;
    }
  }
  if ('equals' in spec) return actual === spec.equals;
  return false;
}

function runConditionNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt: number,
): NodeResult {
  const spec = node.condition;
  if (!spec || typeof spec !== 'object') {
    throw new Error('condition node requires a condition spec ({ field, equals } or { exitCode })');
  }
  const byId = upstreamById(context);
  const upstreamId =
    spec.upstreamId ?? spec.sourceNodeId ?? node.upstreamIds?.[0] ??
    (upstreamList(context).length === 1 ? upstreamList(context)[0].nodeId : undefined);
  const upstream = upstreamId !== undefined ? byId.get(upstreamId) : undefined;
  if (!upstream) {
    return baseResult(node, startedAt, {
      status: 'blocked',
      upstreamNodeIds: upstreamId !== undefined ? [upstreamId] : [],
      missingUpstreamIds: upstreamId !== undefined ? [upstreamId] : [],
      conditionMatched: false,
      error: upstreamId !== undefined
        ? `condition upstream result missing: ${upstreamId}`
        : 'condition node needs upstreamId or exactly one upstream result',
    });
  }
  let field = spec.field;
  let expected: Pick<ConditionSpec, 'equals' | 'in' | 'gt' | 'gte' | 'lt' | 'lte'> = spec;
  if (field === undefined && spec.exitCode !== undefined) {
    field = 'exitCode';
    expected = { equals: spec.exitCode };
  } else if (field === undefined && spec.status !== undefined) {
    field = 'status';
    expected = { equals: spec.status };
  } else if (field === undefined && spec.success !== undefined) {
    field = 'success';
    expected = { equals: spec.success };
  }
  if (field === undefined) {
    throw new Error('condition spec requires field, exitCode, status or success');
  }
  const actual = readField(upstream, field);
  const matched = evaluateCondition(expected, actual);
  const branch = matched
    ? node.nextBranch ?? node.onSuccessBranch ?? 'then'
    : node.elseBranch ?? node.onFailureBranch;
  return baseResult(node, startedAt, {
    status: matched ? 'succeeded' : 'failed',
    upstreamNodeIds: [upstream.nodeId],
    conditionMatched: matched,
    conditionField: field,
    conditionActual: actual,
    nextBranch: branch,
    branch,
    error: matched ? undefined : `condition ${field}=${JSON.stringify(actual)} did not match ${upstream.nodeId}`,
  });
}

/** Raw handoff observation: artifact publish/read effects only, no result projection. */
export interface HandoffObservation {
  mode: 'publish' | 'read';
  artifact?: CollaborationArtifact;
  contractChanged?: boolean;
  error?: string;
  producerTaskId?: string;
}

export async function observeHandoffNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
): Promise<HandoffObservation> {
  const registry = context.artifactRegistry;
  if (!registry) throw new Error('handoff node requires an artifactRegistry in the node context');
  const spec: HandoffSpec = {
    scopeKey: node.scopeKey,
    artifactId: node.artifactId,
    producerTaskId: node.producerTaskId,
    summary: node.summary,
    files: node.files,
    contracts: node.contracts,
    remaining: node.remaining,
    breaking: node.breaking,
    verification: node.verification,
    expectedRevision: node.expectedRevision,
    revision: node.revision,
    mode: node.handoffMode,
    ...(node.handoff ?? {}),
  };
  const scopeKey = spec.scopeKey ?? context.scopeKey;
  const artifactId = spec.artifactId;
  if (scopeKey === undefined || artifactId === undefined) {
    throw new Error('handoff node requires scopeKey and artifactId');
  }
  requireNonEmptyString(scopeKey, 'scopeKey');
  requireNonEmptyString(artifactId, 'artifactId');
  const mode = spec.mode ?? node.handoffMode ?? (spec.summary !== undefined ? 'publish' : 'read');
  if (mode !== 'publish' && mode !== 'read') {
    throw new Error(`handoff mode must be publish | read, got ${JSON.stringify(mode)}`);
  }
  try {
    if (mode === 'read') {
      const artifact = registry.getAsync
        ? await registry.getAsync(scopeKey, artifactId, spec.revision)
        : registry.get(scopeKey, artifactId, spec.revision);
      if (!artifact) {
        return {
          mode,
          error: `handoff artifact not found: ${scopeKey}/${artifactId}${spec.revision ? `@${spec.revision}` : ''}`,
          producerTaskId: spec.producerTaskId ?? context.holderTaskId,
        };
      }
      return {mode, artifact, producerTaskId: artifact.producerTaskId};
    }
    const publishInput: PublishArtifactInput = {
      scopeKey,
      artifactId,
      producerTaskId: spec.producerTaskId ?? context.holderTaskId ?? node.id,
      summary: spec.summary ?? '',
      files: spec.files,
      contracts: spec.contracts,
      verification: spec.verification,
      remaining: spec.remaining,
      breaking: spec.breaking,
      expectedRevision: spec.expectedRevision,
    };
    const published = registry.publishAsync
      ? await registry.publishAsync(publishInput)
      : registry.publish(publishInput);
    const artifact = published.artifact;
    return {
      mode,
      artifact,
      contractChanged: published.contractChanged,
      producerTaskId: artifact.producerTaskId,
    };
  } catch (error) {
    return {
      mode,
      producerTaskId: spec.producerTaskId ?? context.holderTaskId,
      error: `handoff ${mode} failed: ${toMessage(error)}`,
    };
  }
}

async function runHandoffNode(
  node: DeterministicNode,
  context: DeterministicNodeContext,
  startedAt: number,
): Promise<NodeResult> {
  if (!context.artifactRegistry) {
    return baseResult(node, startedAt, {
      status: 'blocked',
      error: 'handoff node requires an artifactRegistry in the node context',
    });
  }
  const observation = await observeHandoffNode(node, context);
  if (observation.error !== undefined || !observation.artifact) {
    return baseResult(node, startedAt, {
      status: 'failed',
      producerTaskId: observation.producerTaskId,
      error: observation.error,
    });
  }
  const artifact = observation.artifact;
  return baseResult(node, startedAt, {
    status: 'succeeded',
    artifact,
    ...(observation.mode === 'publish' ? {contractChanged: observation.contractChanged} : {}),
    producerTaskId: artifact.producerTaskId,
    nextBranch: node.nextBranch ?? node.onSuccessBranch,
    branch: node.nextBranch ?? node.onSuccessBranch,
    handoffContext: {
      scopeKey: artifact.scopeKey,
      artifactId: artifact.artifactId,
      revision: artifact.revision,
      summary: artifact.summary,
      files: artifact.files,
      contracts: artifact.contracts,
    },
  });
}

function validateNode(node: DeterministicNode): void {
  if (!node || typeof node !== 'object') throw new Error('node must be an object');
  requireNonEmptyString(node.id, 'node.id');
  if (!NODE_TYPES.has(node.type)) {
    throw new Error(`node.type must be one of ${[...NODE_TYPES].join(' | ')}, got ${JSON.stringify(node.type)}`);
  }
  if (COMMAND_TYPES.has(node.type)) validateCommand(node.command, 'command');
}

/**
 * Run one deterministic node. Malformed node specs throw (programmer error);
 * execution outcomes — including timeouts, lease blocks and failed commands —
 * are returned as NodeResult values, never thrown.
 */
export async function runDeterministicNode(
  node: DeterministicNode,
  context: DeterministicNodeContext = {},
): Promise<NodeResult> {
  validateNode(node);
  const startedAt = Date.now();
  switch (node.type) {
    case 'build':
    case 'test':
    case 'verify':
      return runCommandNode(node, context, startedAt);
    case 'diff':
      return runDiffNode(node, context, startedAt);
    case 'barrier':
      return runBarrierNode(node, context, startedAt);
    case 'condition':
      return runConditionNode(node, context, startedAt);
    case 'handoff':
      return await runHandoffNode(node, context, startedAt);
    default:
      throw new Error(`unsupported node type: ${JSON.stringify(node.type)}`);
  }
}

export class DeterministicRunner {
  private readonly defaults: DeterministicNodeContext;

  constructor(defaults: DeterministicNodeContext = {}) {
    this.defaults = { ...defaults };
  }

  async run(
    node: DeterministicNode,
    context: DeterministicNodeContext = {},
  ): Promise<NodeResult> {
    return runDeterministicNode(node, { ...this.defaults, ...context });
  }

  /** Run nodes in order, feeding each result forward as upstream. */
  async runAll(
    nodes: readonly DeterministicNode[],
    context: DeterministicNodeContext = {},
  ): Promise<NodeResult[]> {
    const results: NodeResult[] = [];
    for (const node of nodes) {
      const result = await this.run(node, {
        ...context,
        upstreamResults: [...upstreamList(context), ...results],
      });
      results.push(result);
    }
    return results;
  }
}

export function createDeterministicRunner(defaults: DeterministicNodeContext = {}): DeterministicRunner {
  return new DeterministicRunner(defaults);
}

// --- Five-stage delivery gate -----------------------------------------------------

export const DELIVERY_STAGES = [
  'code_completed',
  'build_passed',
  'integration_passed',
  'deployed',
  'runtime_verified',
] as const;

export const DELIVERY_GATE_STAGES = DELIVERY_STAGES;

export type DeliveryStage = (typeof DELIVERY_STAGES)[number];
export type DeliveryGateStage = DeliveryStage;

export interface GateEvidenceInput {
  stage: DeliveryStage | string;
  source?: EvidenceSource;
  /** Alias of `source` (matches NodeResult.measuredBy). */
  measuredBy?: EvidenceSource;
  nodeId?: string;
  taskId?: string;
  summary?: string;
  exitCode?: number | null;
  at?: string | number;
  [key: string]: unknown;
}

export interface GateEvidence extends GateEvidenceInput {
  stage: DeliveryStage;
  source: EvidenceSource;
}

export interface GateStageState {
  stage: DeliveryStage;
  status: 'passed' | 'pending';
  passed: boolean;
  passedBy: EvidenceSource | null;
  evidence: GateEvidence[];
  passedAt?: string;
}

export interface DeliveryGateSnapshot {
  stages: GateStageState[];
  /** Highest gateway-passed stage in the contiguous prefix (alias: currentStage). */
  highestPassedStage: DeliveryStage | null;
  currentStage: DeliveryStage | null;
  nextStage: DeliveryStage | null;
  passedStages: DeliveryStage[];
  pendingChecks: DeliveryStage[];
  pendingStages: DeliveryStage[];
  blockers: string[];
  isComplete: boolean;
  complete: boolean;
}

export interface GateRecordResult {
  accepted: boolean;
  passed: boolean;
  stage: DeliveryStage;
  source: EvidenceSource;
  code: 'PASSED' | 'SELF_REPORT_ONLY' | 'PREDECESSOR_NOT_PASSED' | 'NODE_NOT_SUCCEEDED';
  reason: string;
  snapshot: DeliveryGateSnapshot;
}

/**
 * Progressive delivery gate: code_completed → build_passed →
 * integration_passed → deployed → runtime_verified.
 *
 * Only `gateway`-measured evidence passes a stage, and only in order. A
 * `subagent_self_report` is recorded (so the snapshot can explain what is
 * missing) but never passes or unlocks a later stage.
 */
export class DeliveryGateTracker {
  private readonly order: DeliveryStage[];
  private readonly passedByStage = new Map<DeliveryStage, GateEvidence>();
  private readonly evidenceByStage = new Map<DeliveryStage, GateEvidence[]>();

  constructor(options: { stages?: readonly DeliveryStage[] } = {}) {
    const requested = options.stages ?? DELIVERY_STAGES;
    for (const stage of requested) {
      if (!(DELIVERY_STAGES as readonly string[]).includes(stage)) {
        throw new Error(`unknown delivery stage: ${JSON.stringify(stage)}`);
      }
    }
    // Canonical order regardless of caller ordering; duplicates removed.
    this.order = DELIVERY_STAGES.filter((stage) => requested.includes(stage));
  }

  private assertStage(stage: unknown): DeliveryStage {
    if (typeof stage !== 'string' || !this.order.includes(stage as DeliveryStage)) {
      throw new Error(
        `unknown delivery stage: ${JSON.stringify(stage)} (expected one of ${this.order.join(' | ')})`,
      );
    }
    return stage as DeliveryStage;
  }

  private missingPredecessors(stage: DeliveryStage): DeliveryStage[] {
    const index = this.order.indexOf(stage);
    return this.order.slice(0, index).filter((entry) => !this.passedByStage.has(entry));
  }

  canPass(stageInput: DeliveryStage | string, source: EvidenceSource = 'gateway'): boolean {
    const stage = this.assertStage(stageInput);
    if (source !== 'gateway') return false;
    return this.missingPredecessors(stage).length === 0;
  }

  isPassed(stageInput: DeliveryStage | string): boolean {
    return this.passedByStage.has(this.assertStage(stageInput));
  }

  recordEvidence(input: GateEvidenceInput): GateRecordResult {
    if (!input || typeof input !== 'object') throw new Error('gate evidence must be an object');
    const stage = this.assertStage(input.stage);
    const source = input.source ?? input.measuredBy;
    if (source !== 'gateway' && source !== 'subagent_self_report') {
      throw new Error(
        `gate evidence source must be 'gateway' | 'subagent_self_report', got ${JSON.stringify(source)}`,
      );
    }
    const evidence: GateEvidence = { ...input, stage, source };
    if (source === 'subagent_self_report') {
      this.pushEvidence(stage, evidence);
      return {
        accepted: true,
        passed: false,
        stage,
        source,
        code: 'SELF_REPORT_ONLY',
        reason:
          `${stage}: subagent self-report recorded but cannot pass the gate; ` +
          'gateway-measured evidence (build/test/deploy/runtime check) is required',
        snapshot: this.getSnapshot(),
      };
    }
    const missing = this.missingPredecessors(stage);
    if (missing.length > 0) {
      return {
        accepted: false,
        passed: false,
        stage,
        source,
        code: 'PREDECESSOR_NOT_PASSED',
        reason: `${stage} cannot be marked passed before ${missing.join(', ')} (gateway-measured); stages cannot be skipped`,
        snapshot: this.getSnapshot(),
      };
    }
    this.pushEvidence(stage, evidence);
    if (!this.passedByStage.has(stage)) this.passedByStage.set(stage, evidence);
    return {
      accepted: true,
      passed: true,
      stage,
      source,
      code: 'PASSED',
      reason: `${stage} passed on gateway-measured evidence`,
      snapshot: this.getSnapshot(),
    };
  }

  /** Alias kept for callers that think in `record`/`markPassed`. */
  record(input: GateEvidenceInput): GateRecordResult {
    return this.recordEvidence(input);
  }

  reportFromSubagent(
    stage: DeliveryStage | string,
    details: Omit<GateEvidenceInput, 'stage' | 'source' | 'measuredBy'> = {},
  ): GateRecordResult {
    return this.recordEvidence({ ...details, stage, source: 'subagent_self_report' });
  }

  /** Only a successful gateway-measured node result can pass through here. */
  recordFromNodeResult(
    result: {
      nodeId: string;
      success?: boolean;
      status?: string;
      measuredBy?: string;
      exitCode?: number | null;
    },
    stage: DeliveryStage | string,
    details: Omit<GateEvidenceInput, 'stage' | 'source' | 'measuredBy'> = {},
  ): GateRecordResult {
    const target = this.assertStage(stage);
    if (!result || result.success !== true) {
      return {
        accepted: false,
        passed: false,
        stage: target,
        source: 'gateway',
        code: 'NODE_NOT_SUCCEEDED',
        reason: `${target}: node ${result?.nodeId ?? '(unknown)'} did not succeed (status=${result?.status ?? 'unknown'}); gate evidence requires a passed gateway measurement`,
        snapshot: this.getSnapshot(),
      };
    }
    return this.recordEvidence({
      ...details,
      stage: target,
      source: 'gateway',
      nodeId: result.nodeId,
      exitCode: (result.exitCode ?? details.exitCode) as number | null | undefined,
    });
  }

  recordNodeResult(
    result: Parameters<DeliveryGateTracker['recordFromNodeResult']>[0],
    stage: DeliveryStage | string,
    details?: Omit<GateEvidenceInput, 'stage' | 'source' | 'measuredBy'>,
  ): GateRecordResult {
    return this.recordFromNodeResult(result, stage, details);
  }

  private pushEvidence(stage: DeliveryStage, evidence: GateEvidence): void {
    const list = this.evidenceByStage.get(stage) ?? [];
    list.push(evidence);
    this.evidenceByStage.set(stage, list);
  }

  getSnapshot(): DeliveryGateSnapshot {
    const stages: GateStageState[] = this.order.map((stage) => {
      const passedEvidence = this.passedByStage.get(stage);
      const evidence = [...(this.evidenceByStage.get(stage) ?? [])];
      return {
        stage,
        status: passedEvidence ? 'passed' : 'pending',
        passed: passedEvidence !== undefined,
        passedBy: passedEvidence ? 'gateway' : null,
        evidence,
        passedAt: passedEvidence
          ? typeof passedEvidence.at === 'string'
            ? passedEvidence.at
            : passedEvidence.at !== undefined
              ? new Date(passedEvidence.at).toISOString()
              : undefined
          : undefined,
      };
    });
    let highestPassedStage: DeliveryStage | null = null;
    for (const stageState of stages) {
      if (!stageState.passed) break;
      highestPassedStage = stageState.stage;
    }
    const passedStages = stages.filter((s) => s.passed).map((s) => s.stage);
    const pendingChecks = stages.filter((s) => !s.passed).map((s) => s.stage);
    const nextStage = pendingChecks[0] ?? null;
    const blockers = pendingChecks.map((stage) => {
      const selfReportedOnly = (this.evidenceByStage.get(stage) ?? []).some(
        (entry) => entry.source === 'subagent_self_report',
      );
      if (stage === nextStage) {
        return selfReportedOnly
          ? `${stage}: only subagent_self_report received; awaiting gateway-measured evidence`
          : `${stage}: awaiting gateway-measured evidence`;
      }
      return `${stage}: blocked by ${nextStage}`;
    });
    const isComplete = pendingChecks.length === 0;
    return {
      stages,
      highestPassedStage,
      currentStage: highestPassedStage,
      nextStage,
      passedStages,
      pendingChecks,
      pendingStages: [...pendingChecks],
      blockers,
      isComplete,
      complete: isComplete,
    };
  }

  snapshot(): DeliveryGateSnapshot {
    return this.getSnapshot();
  }
}

// --- Bounded fix loop -----------------------------------------------------------

export interface NodeResultLike {
  nodeId: string;
  type?: DeterministicNodeType | string;
  status?: NodeStatus | string;
  success?: boolean;
  measuredBy?: string;
  exitCode?: number | null;
  holderTaskId?: string;
  ownership?: OwnedChangeReport;
  confidence?: string;
  changedFiles?: readonly (DiffFileEntry | string)[];
  [key: string]: unknown;
}

export type TaskLeases = Record<string, PathLike[]> | ReadonlyMap<string, PathLike[]>;

export interface BoundedFixInput {
  nodeResult?: NodeResultLike;
  result?: NodeResultLike;
  nodeId?: string;
  responsibleTaskId?: string;
  taskId?: string;
  ownership?: OwnedChangeReport;
  ownershipReport?: OwnedChangeReport;
  changedFiles?: readonly (DiffFileEntry | string)[];
  leasedPaths?: PathLike[];
  dirtyBeforeFiles?: PathLike[];
  otherLeasedFiles?: PathLike[];
  taskLeases?: TaskLeases;
  /** Fix rounds already consumed (pure-decision callers). */
  round?: number;
  currentRound?: number;
  fixRound?: number;
  attempts?: number;
}

export interface BoundedFixOptions {
  maxFixRounds?: number;
  taskLeases?: TaskLeases;
  leasedPaths?: PathLike[];
  dirtyBeforeFiles?: PathLike[];
  otherLeasedFiles?: PathLike[];
  cwd?: string;
}

export interface FixDecision {
  action: 'retry_fix' | 'escalate' | 'none';
  reason: string;
  nodeId: string;
  responsibleTaskId?: string;
  /** Next fix round to run (retry_fix), or rounds consumed (escalate/none). */
  fixRound: number;
  /** Alias of fixRound. */
  round: number;
  nextRound?: number;
  maxFixRounds: number;
  escalate: boolean;
  ownershipConfidence?: OwnedChangeReport['confidence'];
  verifiedFiles?: string[];
  outsideLeaseFiles?: string[];
  sharedDirtyFiles?: string[];
}

function assertMaxFixRounds(value: number | undefined): number {
  const max = value ?? 2;
  if (!Number.isInteger(max) || max < 0) {
    throw new Error('maxFixRounds must be a non-negative integer');
  }
  return max;
}

function normalizeFixInput(
  input: BoundedFixInput | NodeResultLike,
  options: BoundedFixOptions,
): Required<Pick<BoundedFixInput, 'nodeId' | 'nodeResult'>> & BoundedFixInput {
  let wrapped: BoundedFixInput;
  if (
    input &&
    typeof input === 'object' &&
    !('nodeResult' in input) &&
    !('result' in input) &&
    !('responsibleTaskId' in input) &&
    !('ownership' in input) &&
    typeof (input as NodeResultLike).nodeId === 'string' &&
    (('status' in input) || ('success' in input))
  ) {
    wrapped = { nodeResult: input as NodeResultLike };
  } else {
    wrapped = input as BoundedFixInput;
  }
  const nodeResult = wrapped.nodeResult ?? wrapped.result;
  const nodeId = wrapped.nodeId ?? nodeResult?.nodeId ?? 'unknown-node';
  void options;
  return { ...wrapped, nodeId, nodeResult: (nodeResult ?? { nodeId }) as NodeResultLike };
}

function ownershipOf(input: BoundedFixInput, result: NodeResultLike): OwnedChangeReport | undefined {
  const direct = input.ownership ?? input.ownershipReport ?? result.ownership;
  if (direct) return direct;
  const changed = input.changedFiles ?? result.changedFiles;
  if (!changed || changed.length === 0) return undefined;
  const leasedPaths = input.leasedPaths;
  if (leasedPaths === undefined) return undefined;
  return classifyOwnedChanges({
    leasedPaths,
    changedFiles: changed.map((file) => (typeof file === 'string' ? file : file.path)),
    dirtyBeforeFiles: input.dirtyBeforeFiles,
    otherLeasedFiles: input.otherLeasedFiles,
  });
}

function taskLeaseEntries(taskLeases: TaskLeases | undefined): [string, PathLike[]][] {
  if (!taskLeases) return [];
  const entries = taskLeases instanceof Map ? [...taskLeases.entries()] : Object.entries(taskLeases);
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Locate the task responsible for a failure from change ownership:
 * explicit id first, then the lease owner of verified-owned changed files,
 * then the node holder (e.g. the build lease holder).
 */
export function findResponsibleTaskId(
  input: BoundedFixInput | NodeResultLike,
  options: BoundedFixOptions = {},
): string | undefined {
  const normalized = normalizeFixInput(input, options);
  const explicit = normalized.responsibleTaskId ?? normalized.taskId;
  if (explicit) return explicit;
  const result = normalized.nodeResult;
  const ownership = ownershipOf({ ...options, ...normalized }, result);
  const taskLeases = normalized.taskLeases ?? options.taskLeases;
  if (ownership && taskLeases) {
    const verified = ownership.entries.filter((entry) => entry.classification === 'verified');
    for (const [taskId, leasedPaths] of taskLeaseEntries(taskLeases)) {
      const matches = verified.some((entry) =>
        leasedPaths.some((leased) => {
          try {
            return leasePathsOverlap(leased as string, entry.path);
          } catch {
            return false;
          }
        }),
      );
      if (matches) return taskId;
    }
  }
  return result.holderTaskId;
}

export const locateResponsibleTaskId = findResponsibleTaskId;

function roundsConsumed(input: BoundedFixInput): number {
  const value = input.round ?? input.currentRound ?? input.fixRound ?? input.attempts ?? 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error('fix round counters must be non-negative integers');
  }
  return value;
}

function decideFromRounds(
  normalized: ReturnType<typeof normalizeFixInput>,
  options: BoundedFixOptions,
  consumed: number,
): FixDecision {
  const maxFixRounds = assertMaxFixRounds(options.maxFixRounds);
  const result = normalized.nodeResult;
  const ownership = ownershipOf({ ...options, ...normalized }, result);
  const responsibleTaskId = findResponsibleTaskId(normalized, options);
  const base: Omit<FixDecision, 'action' | 'reason' | 'fixRound' | 'round' | 'nextRound' | 'escalate'> = {
    nodeId: normalized.nodeId,
    responsibleTaskId,
    maxFixRounds,
    ownershipConfidence: ownership?.confidence ?? (result.confidence as OwnedChangeReport['confidence'] | undefined),
    verifiedFiles: ownership?.verifiedFiles,
    outsideLeaseFiles: ownership?.outsideLeaseFiles,
    sharedDirtyFiles: ownership?.sharedDirtyFiles,
  };
  const action = gatewayPolicy.dag_fix_action(
    +(result.status === 'blocked'), +(result.success ?? result.status === 'succeeded'), consumed, maxFixRounds,
  );
  if (action === 0) {
    return {
      ...base,
      action: 'none',
      reason: `node ${normalized.nodeId} is blocked (${result.status}); blocked nodes are not sent into the fix loop`,
      fixRound: consumed,
      round: consumed,
      escalate: false,
    };
  }
  if (action === 1) {
    return {
      ...base,
      action: 'none',
      reason: `node ${normalized.nodeId} succeeded; no fix round needed`,
      fixRound: consumed,
      round: consumed,
      escalate: false,
    };
  }
  const ownerNote = responsibleTaskId
    ? `responsible task ${responsibleTaskId}`
    : 'responsible task unattributed from change ownership';
  if (action === 2) {
    const nextRound = consumed + 1;
    return {
      ...base,
      action: 'retry_fix',
      reason:
        `node ${normalized.nodeId} failed; bounded fix round ${nextRound}/${maxFixRounds} ` +
        `(${ownerNote})`,
      fixRound: nextRound,
      round: nextRound,
      nextRound,
      escalate: false,
    };
  }
  return {
    ...base,
    action: 'escalate',
    reason:
      `node ${normalized.nodeId} still failing after ${consumed} fix round(s) ` +
      `(maxFixRounds=${maxFixRounds}); escalating to parent/human (${ownerNote}); no further automatic retries`,
    fixRound: consumed,
    round: consumed,
    escalate: true,
  };
}

/** Pure one-shot decision: the caller supplies the rounds already consumed. */
export function decideBoundedFix(
  input: BoundedFixInput | NodeResultLike,
  options: BoundedFixOptions = {},
): FixDecision {
  const normalized = normalizeFixInput(input, options);
  return decideFromRounds(normalized, options, roundsConsumed(normalized));
}

/**
 * Stateful bounded fix controller. Counts fix rounds per
 * (nodeId, responsibleTaskId), allows at most `maxFixRounds` (default 2)
 * `retry_fix` decisions, then escalates. Never loops unboundedly.
 */
export class BoundedFixController {
  private readonly maxFixRounds: number;
  private readonly options: BoundedFixOptions;
  private readonly rounds = new Map<string, number>();

  constructor(options: BoundedFixOptions = {}) {
    this.maxFixRounds = assertMaxFixRounds(options.maxFixRounds);
    this.options = { ...options, maxFixRounds: this.maxFixRounds };
  }

  private keyFor(nodeId: string, responsibleTaskId?: string): string {
    return `${nodeId}::${responsibleTaskId ?? 'unattributed'}`;
  }

  roundsFor(nodeId: string, responsibleTaskId?: string): number {
    if (responsibleTaskId !== undefined) return this.rounds.get(this.keyFor(nodeId, responsibleTaskId)) ?? 0;
    let total = 0;
    for (const [key, value] of this.rounds) {
      if (key.startsWith(`${nodeId}::`)) total += value;
    }
    return total;
  }

  decide(input: BoundedFixInput | NodeResultLike): FixDecision {
    const normalized = normalizeFixInput(input, this.options);
    const result = normalized.nodeResult;
    const responsibleTaskId = findResponsibleTaskId(normalized, this.options);
    const key = this.keyFor(normalized.nodeId, responsibleTaskId);
    const succeeded = result.success ?? result.status === 'succeeded';
    if (succeeded || result.status === 'blocked') {
      const consumed = this.rounds.get(key) ?? roundsConsumed(normalized);
      this.rounds.delete(key);
      return decideFromRounds(normalized, this.options, consumed);
    }
    const consumed = this.rounds.get(key) ?? roundsConsumed(normalized);
    const decision = decideFromRounds(normalized, this.options, consumed);
    this.rounds.set(key, decision.action === 'retry_fix' ? decision.fixRound : consumed);
    return decision;
  }

  nextAction(input: BoundedFixInput | NodeResultLike): FixDecision {
    return this.decide(input);
  }

  reset(nodeId?: string, responsibleTaskId?: string): void {
    if (nodeId === undefined) {
      this.rounds.clear();
      return;
    }
    if (responsibleTaskId !== undefined) {
      this.rounds.delete(this.keyFor(nodeId, responsibleTaskId));
      return;
    }
    for (const key of [...this.rounds.keys()]) {
      if (key.startsWith(`${nodeId}::`)) this.rounds.delete(key);
    }
  }
}
