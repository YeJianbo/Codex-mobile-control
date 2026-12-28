import { randomUUID } from 'node:crypto';
import { gatewayPolicy } from './gatewayPolicy.js';
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { runSqliteWriteSync } from './sqliteWriteRetry.js';
import { rustRead } from './rustRead.js';
import { HuddleMailWriter } from './huddleSubagents.js';

// Structured collaboration artifacts, write leases and owned-change
// classification for multi-agent batches (see
// docs/multi-agent-repair-plan-20261212.md sections 4.2).
//
// ArtifactRegistry persists handoff artifacts in SQLite (the caller's
// cross-harness database or its own file). Two monotonic numbers are kept:
//   - `revision`       per (scopeKey, artifactId): the optimistic-concurrency
//                      version `expectedRevision` is checked against and
//                      `get(..., revision)` indexes.
//   - `scopeRevision`  per scopeKey: assigned at publish time across all
//                      artifacts in the scope. `listSince` pages on it and
//                      its high-water mark is returned as `latestRevision`,
//                      so a reader feeding `latestRevision` back in never
//                      misses another artifact's first revision (whose
//                      per-artifact revision restarts at 1).
//
// WriteLeaseRegistry is process-local coordination state (TTL leases are
// ephemeral by design): normalized paths, parent/child overlap detection,
// idempotent same-holder renewal, and exclusive `build_output` leases for
// shared build roots such as dist/.

export interface ArtifactVerification {
  build?: string;
  tests?: string;
  [key: string]: unknown;
}

export interface CollaborationArtifact {
  scopeKey: string;
  artifactId: string;
  /** Per-artifact version, starting at 1. */
  revision: number;
  /** Per-scope publish sequence; the `listSince` cursor / high-water mark. */
  scopeRevision: number;
  producerTaskId: string;
  summary: string;
  files: string[];
  contracts: string[];
  verification?: ArtifactVerification;
  remaining?: string[];
  breaking: boolean;
  createdAt: string;
  updatedAt: string;
}

export type Artifact = CollaborationArtifact;

export interface PublishArtifactInput {
  scopeKey: string;
  artifactId: string;
  producerTaskId: string;
  summary: string;
  files?: string[];
  contracts?: string[];
  verification?: ArtifactVerification;
  remaining?: string[];
  breaking?: boolean;
  /** Optimistic concurrency: must equal the current per-artifact revision (0 for a new artifact). */
  expectedRevision?: number;
  /** Optional per-artifact historical revision cap applied atomically on publish. */
  keepRevisions?: number;
}

export interface PublishArtifactResult {
  artifact: CollaborationArtifact;
  contractChanged: boolean;
  previousRevision: number;
}

export interface ListArtifactsSinceResult {
  artifacts: CollaborationArtifact[];
  /** High-water scopeRevision for the scope; feed back as the next `sinceRevision`. */
  latestRevision: number;
  sinceRevision: number;
}

/**
 * One relevance-scored location anchor from `SubagentContextBoard.match`,
 * filtered and scored in Rust (`collaboration_read` `match_locations`).
 * Rust verifies the source round before selecting the best anchor per file.
 */
export interface LocationMatchCandidate {
  file: string;
  line?: number;
  symbol?: string;
  stamp?: string;
  worktree?: string;
  score: number;
  check?: string;
}

export class ArtifactRevisionConflictError extends Error {
  readonly code = 'ARTIFACT_REVISION_CONFLICT';
  constructor(
    readonly scopeKey: string,
    readonly artifactId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Artifact revision conflict for ${scopeKey}/${artifactId}: ` +
      `expected revision ${expectedRevision}, actual revision ${actualRevision}`,
    );
    this.name = 'ArtifactRevisionConflictError';
  }
  get previousRevision(): number {
    return this.actualRevision;
  }
}

export type WriteLeaseKind = 'write' | 'build_output';

export interface WriteLease {
  leaseId: string;
  scopeKey: string;
  holderTaskId: string;
  holderLabel: string;
  /** Normalized path (see normalizeLeasePath). */
  path: string;
  kind: WriteLeaseKind;
  acquiredAt: string;
  expiresAt: string;
}

export interface WriteLeaseConflict {
  leaseId: string;
  holderTaskId: string;
  holderLabel: string;
  path: string;
  kind: WriteLeaseKind;
  expiresAt: string;
}

export interface AcquireWriteLeaseInput {
  scopeKey: string;
  holderTaskId: string;
  holderLabel?: string;
  path: string;
  kind?: WriteLeaseKind;
  ttlMs?: number;
  now?: number | Date | string;
}

export type AcquireWriteLeaseResult =
  | { acquired: true; lease: WriteLease; renewed: boolean }
  | { acquired: false; conflict: WriteLeaseConflict };

export type OwnedChangeClassification = 'verified' | 'outside_lease' | 'shared_dirty';
export type OwnedChangeConfidence = 'high' | 'medium' | 'low';
export type PathLike = string | { path: string } | { file: string };

export interface OwnedChangeEntry {
  /** Changed file as supplied by the caller. */
  file: string;
  /** Normalized path used for matching. */
  path: string;
  normalizedPath: string;
  classification: OwnedChangeClassification;
  /** Alias of `classification`. */
  status: OwnedChangeClassification;
  reasons: string[];
}

export interface OwnedChangeReport {
  entries: OwnedChangeEntry[];
  confidence: OwnedChangeConfidence;
  counts: { verified: number; outside_lease: number; shared_dirty: number; total: number };
  verifiedFiles: string[];
  outsideLeaseFiles: string[];
  sharedDirtyFiles: string[];
}

export interface ClassifyOwnedChangesInput {
  leasedPaths: PathLike[];
  changedFiles: PathLike[];
  /** Files already dirty at the baseline snapshot (e.g. user edits). */
  dirtyBeforeFiles?: PathLike[];
  baselineDirtyFiles?: PathLike[];
  /** Paths currently leased by other holders. */
  otherLeasedFiles?: PathLike[];
  otherLeasedPaths?: PathLike[];
}

type NowInput = number | Date | string | undefined;

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${field} must be an array of strings`);
  }
  return [...value];
}

function sameStringSet(a: string[], b: string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function toEpochMs(value: NowInput, clock: () => number): number {
  if (value === undefined) return clock();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('now must be a finite epoch-ms number');
    return value;
  }
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error(`now is not a valid timestamp: ${value}`);
  return parsed;
}

function positiveTtl(value: number | undefined, fallback: number, field = 'ttlMs'): number {
  const ttl = value ?? fallback;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
    throw new Error(`${field} must be a positive number`);
  }
  return ttl;
}

// --- Path normalization ----------------------------------------------------
// Extended-length prefixes (`\\?\`, `\\?\UNC\`, with either separator) are
// stripped, separators become `/`, `.`/`..` resolve lexically, relative paths
// resolve against the working directory, and the longest existing prefix is
// canonicalized with realpathSync.native so symlink/junction aliases cannot
// escape a lease. Windows paths (drive/UNC, or any path on win32) fold case.

function splitAbsolute(p: string): { prefix: string; segments: string[] } {
  const drive = p.match(/^[A-Za-z]:/);
  if (drive) {
    return { prefix: p.slice(0, 2).toLowerCase(), segments: p.slice(2).split('/').filter(Boolean) };
  }
  if (p.startsWith('//')) {
    const parts = p.split('/').filter(Boolean);
    if (parts.length >= 2) {
      return { prefix: `//${parts[0]}/${parts[1]}`, segments: parts.slice(2) };
    }
    return { prefix: `//${parts[0] ?? ''}`, segments: [] };
  }
  return { prefix: '', segments: p.split('/').filter(Boolean) };
}

function formatAbsolute(prefix: string, segments: string[]): string {
  if (prefix === '') return '/' + segments.join('/');
  if (segments.length === 0) return prefix.startsWith('//') ? prefix : `${prefix}/`;
  return `${prefix}/${segments.join('/')}`;
}

function resolveLexical(p: string): string {
  const { prefix, segments } = splitAbsolute(p);
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === '.') continue;
    if (segment === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return formatAbsolute(prefix, resolved);
}

function realpathExistingPrefix(absolutePosix: string): string {
  const { prefix, segments } = splitAbsolute(absolutePosix);
  for (let count = segments.length; count >= 0; count -= 1) {
    const candidate = formatAbsolute(prefix, segments.slice(0, count));
    try {
      if (!existsSync(candidate)) continue;
      const real = realpathSync.native(candidate).replace(/\\/g, '/');
      const realParts = splitAbsolute(resolveLexical(real.startsWith('/') || /^[A-Za-z]:/.test(real) || real.startsWith('//') ? real : `/${real}`));
      return formatAbsolute(realParts.prefix, [...realParts.segments, ...segments.slice(count)]);
    } catch {
      continue;
    }
  }
  return absolutePosix;
}

export function normalizeLeasePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('path must be a non-empty string');
  }
  let p = rawPath.trim().replace(/\\/g, '/');
  const lowerProbe = p.toLowerCase();
  if (lowerProbe.startsWith('//?/unc/')) {
    p = '//' + p.slice('//?/unc/'.length);
  } else if (lowerProbe.startsWith('//?/')) {
    p = p.slice('//?/'.length);
  }
  const isWindowsLike = /^[A-Za-z]:(\/|$)/.test(p) || p.startsWith('//');
  const isAbsolute = isWindowsLike || p.startsWith('/');
  const joined = isAbsolute ? p : `${process.cwd().replace(/\\/g, '/')}/${p}`;
  const resolved = realpathExistingPrefix(resolveLexical(joined));
  return process.platform === 'win32' || isWindowsLike ? resolved.toLowerCase() : resolved;
}

export const normalizeCollaborationPath = normalizeLeasePath;

function isAncestorPath(parent: string, child: string): boolean {
  if (parent === child) return false;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

function pathsOverlapNormalized(a: string, b: string): boolean {
  return a === b || isAncestorPath(a, b) || isAncestorPath(b, a);
}

export function leasePathsOverlap(a: string, b: string): boolean {
  return pathsOverlapNormalized(normalizeLeasePath(a), normalizeLeasePath(b));
}

export function batchScopeKey(batchId: string): string {
  return `batch:${requireNonEmptyString(batchId, 'batchId')}`;
}

export function projectScopeKey(projectPath: string): string {
  return `project:${normalizeLeasePath(projectPath)}`;
}

// --- ArtifactRegistry ------------------------------------------------------

interface ArtifactRow {
  scope_key: string;
  artifact_id: string;
  revision: number;
  scope_revision: number;
  producer_task_id: string;
  summary: string;
  files_json: string;
  contracts_json: string;
  verification_json: string | null;
  remaining_json: string | null;
  breaking: number;
  created_at: string;
  updated_at: string;
}

const ARTIFACT_COLUMNS =
  'scope_key, artifact_id, revision, scope_revision, producer_task_id, summary, ' +
  'files_json, contracts_json, verification_json, remaining_json, breaking, created_at, updated_at';

function parseStoredStringArray(json: string, field: string): string[] {
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`stored artifact field ${field} is not a string array`);
  }
  return value as string[];
}

function rowToArtifact(row: ArtifactRow): CollaborationArtifact {
  const artifact: CollaborationArtifact = {
    scopeKey: row.scope_key,
    artifactId: row.artifact_id,
    revision: Number(row.revision),
    scopeRevision: Number(row.scope_revision),
    producerTaskId: row.producer_task_id,
    summary: row.summary,
    files: parseStoredStringArray(row.files_json, 'files'),
    contracts: parseStoredStringArray(row.contracts_json, 'contracts'),
    breaking: Number(row.breaking) !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.verification_json !== null) {
    artifact.verification = JSON.parse(row.verification_json) as ArtifactVerification;
  }
  if (row.remaining_json !== null) {
    artifact.remaining = parseStoredStringArray(row.remaining_json, 'remaining');
  }
  return artifact;
}

/** Validate and normalize both local and Rust publish inputs identically. */
function parsePublishArtifactInput(input: PublishArtifactInput) {
  const scopeKey = requireNonEmptyString(input?.scopeKey, 'scopeKey');
  const artifactId = requireNonEmptyString(input?.artifactId, 'artifactId');
  const producerTaskId = requireNonEmptyString(input.producerTaskId, 'producerTaskId');
  const summary = requireNonEmptyString(input.summary, 'summary');
  const files = optionalStringArray(input.files, 'files');
  const contracts = optionalStringArray(input.contracts, 'contracts');
  const remaining = input.remaining === undefined ? undefined : optionalStringArray(input.remaining, 'remaining');
  if (input.verification !== undefined && (input.verification === null || typeof input.verification !== 'object' || Array.isArray(input.verification))) {
    throw new Error('verification must be an object');
  }
  const breaking = input.breaking === true;
  const expectedRevision = input.expectedRevision;
  if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw new Error('expectedRevision must be a non-negative integer');
  }
  const keepRevisions = input.keepRevisions;
  if (keepRevisions !== undefined && (!Number.isInteger(keepRevisions) || keepRevisions < 1)) {
    throw new Error('keepRevisions must be a positive integer');
  }
  return {
    scopeKey,
    artifactId,
    producerTaskId,
    summary,
    files,
    contracts,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(input.verification !== undefined ? { verification: input.verification } : {}),
    breaking,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(keepRevisions !== undefined ? { keepRevisions } : {}),
  };
}

export class ArtifactRegistry {
  private localDb?: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly filePath?: string;
  private writer?: HuddleMailWriter;
  private closed = false;
  private insertStmt?: StatementSync;
  private readonly now: () => string;

  constructor(
    dbOrPath?: DatabaseSync | string,
    options: { now?: () => string } = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.ownsDb = !(dbOrPath instanceof DatabaseSync);
    if (typeof dbOrPath === 'string' && dbOrPath !== ':memory:') {
      this.filePath = path.resolve(dbOrPath);
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      // The shared writer opens existing files without SQLITE_OPEN_CREATE.
      closeSync(openSync(this.filePath, 'a'));
      return;
    }
    this.localDb = this.openLocal(dbOrPath instanceof DatabaseSync ? dbOrPath : new DatabaseSync(':memory:'));
  }

  private get db(): DatabaseSync {
    this.assertOpen();
    return this.localDb ??= this.openLocal(new DatabaseSync(this.filePath!));
  }

  private openLocal(db: DatabaseSync): DatabaseSync {
    try {
      db.exec('PRAGMA busy_timeout=100');
      if (this.filePath) db.exec('PRAGMA journal_mode=WAL');
      runSqliteWriteSync('collaborationArtifacts.open', () => {
        db.exec(
          `CREATE TABLE IF NOT EXISTS collaboration_artifacts (
            scope_key TEXT NOT NULL,
            artifact_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            scope_revision INTEGER NOT NULL,
            producer_task_id TEXT NOT NULL,
            summary TEXT NOT NULL,
            files_json TEXT NOT NULL,
            contracts_json TEXT NOT NULL,
            verification_json TEXT,
            remaining_json TEXT,
            breaking INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (scope_key, artifact_id, revision)
          );
          CREATE INDEX IF NOT EXISTS collaboration_artifacts_scope_revision
            ON collaboration_artifacts(scope_key, scope_revision);
          CREATE INDEX IF NOT EXISTS collaboration_artifacts_scope_artifact
            ON collaboration_artifacts(scope_key, artifact_id, revision DESC);`,
        );
      });
      this.insertStmt = db.prepare(
        `INSERT INTO collaboration_artifacts (${ARTIFACT_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      return db;
    } catch (error) {
      if (this.ownsDb) {
        try { db.close(); } catch { /* already failing to open */ }
      }
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('ArtifactRegistry is closed');
  }

  private runLocalTransaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* no transaction to roll back */ }
      throw error;
    }
  }

  private latestRow(scopeKey: string, artifactId: string): ArtifactRow | undefined {
    return this.db
      .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM collaboration_artifacts
                WHERE scope_key=? AND artifact_id=? ORDER BY revision DESC LIMIT 1`)
      .get(scopeKey, artifactId) as ArtifactRow | undefined;
  }

  publish(input: PublishArtifactInput): PublishArtifactResult {
    this.assertOpen();
    return this.publishLocal(parsePublishArtifactInput(input));
  }

  /** Local SQLite publish used by the sync API and memory/injected registries. */
  private publishLocal(input: ReturnType<typeof parsePublishArtifactInput>): PublishArtifactResult {
    const timestamp = this.now();
    return runSqliteWriteSync('collaborationArtifacts.publish', () => {
      const { previous, previousRevision, revision, scopeRevision } = this.runLocalTransaction(() => {
        const previous = this.latestRow(input.scopeKey, input.artifactId);
        const previousRevision = previous ? Number(previous.revision) : 0;
        if (input.expectedRevision !== undefined && input.expectedRevision !== previousRevision) {
          throw new ArtifactRevisionConflictError(input.scopeKey, input.artifactId, input.expectedRevision, previousRevision);
        }
        const scopeRow = this.db
          .prepare('SELECT COALESCE(MAX(scope_revision), 0) AS max_scope_revision FROM collaboration_artifacts WHERE scope_key=?')
          .get(input.scopeKey) as { max_scope_revision: number };
        const scopeRevision = Number(scopeRow.max_scope_revision) + 1;
        const revision = previousRevision + 1;
        this.insertStmt!.run(
          input.scopeKey,
          input.artifactId,
          revision,
          scopeRevision,
          input.producerTaskId,
          input.summary,
          JSON.stringify(input.files),
          JSON.stringify(input.contracts),
          input.verification === undefined ? null : JSON.stringify(input.verification),
          input.remaining === undefined ? null : JSON.stringify(input.remaining),
          input.breaking ? 1 : 0,
          timestamp,
          timestamp,
        );
        if (input.keepRevisions !== undefined) {
          const cutoff = revision - input.keepRevisions;
          if (cutoff >= 1) {
            this.db.prepare(
              'DELETE FROM collaboration_artifacts WHERE scope_key=? AND artifact_id=? AND revision<=?',
            ).run(input.scopeKey, input.artifactId, cutoff);
          }
        }
        return { previous, previousRevision, revision, scopeRevision };
      });
      const artifact: CollaborationArtifact = {
        scopeKey: input.scopeKey,
        artifactId: input.artifactId,
        revision,
        scopeRevision,
        producerTaskId: input.producerTaskId,
        summary: input.summary,
        files: input.files,
        contracts: input.contracts,
        breaking: input.breaking,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      if (input.verification !== undefined) artifact.verification = input.verification;
      if (input.remaining !== undefined) artifact.remaining = input.remaining;
      const contractChanged =
        input.breaking ||
        (previous !== undefined &&
          !sameStringSet(parseStoredStringArray(previous.contracts_json, 'contracts'), input.contracts));
      return { artifact, contractChanged, previousRevision };
    });
  }

  get(scopeKey: string, artifactId: string, revision?: number): CollaborationArtifact | undefined {
    this.assertOpen();
    requireNonEmptyString(scopeKey, 'scopeKey');
    requireNonEmptyString(artifactId, 'artifactId');
    if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) {
      throw new Error('revision must be a positive integer');
    }
    if (revision === undefined) {
      const row = this.latestRow(scopeKey, artifactId);
      return row ? rowToArtifact(row) : undefined;
    }
    const row = this.db
      .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM collaboration_artifacts WHERE scope_key=? AND artifact_id=? AND revision=?`)
      .get(scopeKey, artifactId, revision) as ArtifactRow | undefined;
    return row ? rowToArtifact(row) : undefined;
  }

  listSince(
    scopeKey: string | { scopeKey: string; sinceRevision?: number },
    sinceRevision = 0,
  ): ListArtifactsSinceResult {
    this.assertOpen();
    let scope: string;
    let since = sinceRevision;
    if (typeof scopeKey === 'object') {
      scope = scopeKey.scopeKey;
      since = scopeKey.sinceRevision ?? 0;
    } else {
      scope = scopeKey;
    }
    requireNonEmptyString(scope, 'scopeKey');
    if (!Number.isInteger(since) || since < 0) {
      throw new Error('sinceRevision must be a non-negative integer');
    }
    const rows = this.db
      .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM collaboration_artifacts
                WHERE scope_key=? AND scope_revision>? ORDER BY scope_revision ASC`)
      .all(scope, since) as unknown as ArtifactRow[];
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(scope_revision), 0) AS max_scope_revision FROM collaboration_artifacts WHERE scope_key=?')
      .get(scope) as { max_scope_revision: number };
    return {
      artifacts: rows.map(rowToArtifact),
      latestRevision: Number(maxRow.max_scope_revision),
      sinceRevision: since,
    };
  }

  /** Bounded read in publication order, using the scope revision index. */
  recent(scopeKey: string, limit: number): CollaborationArtifact[] {
    this.assertOpen();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid artifact limit');
    const rows = this.db.prepare(`SELECT ${ARTIFACT_COLUMNS} FROM collaboration_artifacts a
      WHERE scope_key=? AND NOT EXISTS (SELECT 1 FROM collaboration_artifacts newer
        WHERE newer.scope_key=a.scope_key AND newer.artifact_id=a.artifact_id AND newer.revision>a.revision)
      ORDER BY scope_revision DESC LIMIT ?`).all(scopeKey, limit) as unknown as ArtifactRow[];
    return rows.map(rowToArtifact);
  }

  /** Latest revision of every artifact in the scope (current board state). */
  listLatest(scopeKey: string): CollaborationArtifact[] {
    this.assertOpen();
    requireNonEmptyString(scopeKey, 'scopeKey');
    const rows = this.db
      .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM collaboration_artifacts
                WHERE scope_key=? AND revision=(SELECT MAX(r2.revision) FROM collaboration_artifacts r2
                  WHERE r2.scope_key=collaboration_artifacts.scope_key AND r2.artifact_id=collaboration_artifacts.artifact_id)
                ORDER BY artifact_id ASC`)
      .all(scopeKey) as unknown as ArtifactRow[];
    return rows.map(rowToArtifact);
  }

  private canUseRustRead(): boolean {
    return !this.closed && Boolean(this.filePath);
  }

  private async readArtifacts<T>(query: { mode: string; [key: string]: unknown }, valid: (value: T) => boolean): Promise<T> {
    const primary = await rustRead<T>('collaboration_read', { file: this.filePath, ...query }).catch(() => undefined);
    if (primary && valid(primary)) return primary;
    this.assertOpen();
    const backup = await this.getWriter().artifactWrite<T>({ op: 'artifactWrite', action: 'read', ...query }).catch(() => undefined);
    if (backup && valid(backup)) return backup;
    throw Object.assign(new Error('协作工件读取失败，请重试'), { statusCode: 503 });
  }

  async getAsync(scopeKey: string, artifactId: string, revision?: number): Promise<CollaborationArtifact | undefined> {
    this.assertOpen();
    requireNonEmptyString(scopeKey, 'scopeKey');
    requireNonEmptyString(artifactId, 'artifactId');
    if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) {
      throw new Error('revision must be a positive integer');
    }
    if (this.canUseRustRead()) {
      const res = await this.readArtifacts<{ artifact: CollaborationArtifact | null }>({
        mode: 'get', scopeKey, artifactId, ...(revision !== undefined ? { revision } : {}),
      }, r => r.artifact === null || (r.artifact?.scopeKey === scopeKey && r.artifact?.artifactId === artifactId));
      return res.artifact ?? undefined;
    }
    return this.get(scopeKey, artifactId, revision);
  }

  /**
   * Latest revision for each exact (scopeKey, artifactId) key in one Rust
   * read (`collaboration_read` `get_many`), aligned with the input order:
   * missing keys and `undefined` entries yield `undefined`, duplicates are
   * repeated, and each key is resolved inside its own scope. `projection`
   * limits the returned fields to what the caller reads ("exists" for
   * presence checks, "locations" for files/contracts). Returns `undefined`
   * when the Rust path is unavailable (memory/injected DB, failed or
   * malformed reply); callers then fall back to per-key `getAsync`.
   */
  async getManyAsync(
    keys: readonly ({ scopeKey: string; artifactId: string } | undefined)[],
    options?: { projection?: 'full' | 'exists' | 'locations' },
  ): Promise<(CollaborationArtifact | undefined)[] | undefined> {
    this.assertOpen();
    const unique: { scopeKey: string; artifactId: string }[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      if (key === undefined) continue;
      requireNonEmptyString(key?.scopeKey, 'scopeKey');
      requireNonEmptyString(key?.artifactId, 'artifactId');
      const dedupKey = `${key.scopeKey}\0${key.artifactId}`;
      if (!seen.has(dedupKey)) {
        seen.add(dedupKey);
        unique.push({ scopeKey: key.scopeKey, artifactId: key.artifactId });
      }
    }
    if (!unique.length) return keys.map(() => undefined);
    if (!this.canUseRustRead()) return undefined;
    try {
      const res = await this.readArtifacts<{ artifacts?: unknown }>({
        mode: 'get_many',
        keys: unique,
        projection: options?.projection ?? 'full',
      }, r => Array.isArray(r.artifacts) && r.artifacts.length === unique.length);
      if (res && Array.isArray(res.artifacts) && res.artifacts.length === unique.length) {
        const byKey = new Map<string, CollaborationArtifact | undefined>();
        let valid = true;
        for (let i = 0; i < unique.length; i += 1) {
          const raw = res.artifacts[i] as Record<string, unknown> | null;
          if (raw === null) {
            byKey.set(`${unique[i].scopeKey}\0${unique[i].artifactId}`, undefined);
          } else if (raw && typeof raw === 'object'
            && raw.scopeKey === unique[i].scopeKey && raw.artifactId === unique[i].artifactId) {
            byKey.set(`${unique[i].scopeKey}\0${unique[i].artifactId}`, raw as unknown as CollaborationArtifact);
          } else {
            valid = false;
            break;
          }
        }
        if (valid) {
          return keys.map((key) => key === undefined
            ? undefined
            : byKey.get(`${key.scopeKey}\0${key.artifactId}`));
        }
      }
    } catch { /* fall back to per-key getAsync */ }
    return undefined;
  }

  async listSinceAsync(
    scopeKey: string | { scopeKey: string; sinceRevision?: number; limit?: number },
    sinceRevision = 0,
    limit?: number,
  ): Promise<ListArtifactsSinceResult> {
    this.assertOpen();
    const scope = typeof scopeKey === 'object' ? scopeKey.scopeKey : scopeKey;
    const since = typeof scopeKey === 'object' ? (scopeKey.sinceRevision ?? 0) : sinceRevision;
    const maxItems = typeof scopeKey === 'object' ? scopeKey.limit : limit;
    requireNonEmptyString(scope, 'scopeKey');
    if (!Number.isInteger(since) || since < 0) {
      throw new Error('sinceRevision must be a non-negative integer');
    }
    if (this.canUseRustRead()) {
      return this.readArtifacts<ListArtifactsSinceResult>({
        mode: 'list_since', scopeKey: scope, sinceRevision: since,
        ...(maxItems !== undefined && Number.isInteger(maxItems) && maxItems > 0 ? { limit: maxItems } : {}),
      }, r => Array.isArray(r.artifacts) && typeof r.latestRevision === 'number');
    }
    const local = this.listSince(scope, since);
    if (maxItems !== undefined && Number.isInteger(maxItems) && maxItems > 0 && local.artifacts.length > maxItems) {
      return { ...local, artifacts: local.artifacts.slice(0, maxItems) };
    }
    return local;
  }

  async recentAsync(scopeKey: string, limit: number): Promise<CollaborationArtifact[]> {
    this.assertOpen();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid artifact limit');
    if (this.canUseRustRead()) {
      const res = await this.readArtifacts<{ artifacts: CollaborationArtifact[] }>({
        mode: 'recent', scopeKey, limit,
      }, r => Array.isArray(r.artifacts));
      return res.artifacts;
    }
    return this.recent(scopeKey, limit);
  }

  /**
   * Scored `task_locations` candidates for one scope, filtered and ordered
   * by Rust so unrelated artifact bodies never cross the IPC boundary.
   * Returns `undefined` when the Rust path is unavailable (memory/injected
   * DB, failed or malformed reply); the caller then falls back to
   * `recentAsync` with local source verification.
   */
  async matchLocationsAsync(scopeKey: string, input: {
    source: {file: string; parentId: string; projectPath: string};
    maxFiles: number;
    excludeProducerTaskId: string;
    queryTokens: string[];
    goalLower: string;
    repo?: string;
    limit: number;
  }): Promise<LocationMatchCandidate[] | undefined> {
    this.assertOpen();
    requireNonEmptyString(scopeKey, 'scopeKey');
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) throw Error('Invalid artifact limit');
    if (!this.canUseRustRead()) return undefined;
    try {
      const res = await rustRead<{ verified?: boolean; candidates?: unknown }>('collaboration_read', {
        file: this.filePath,
        mode: 'match_locations',
        source: input.source,
        maxFiles: input.maxFiles,
        scopeKey,
        excludeProducerTaskId: input.excludeProducerTaskId,
        queryTokens: input.queryTokens,
        goalLower: input.goalLower,
        ...(input.repo ? { repo: input.repo } : {}),
        limit: input.limit,
      });
      if (res?.verified === true && Array.isArray(res.candidates)) {
        const candidates: LocationMatchCandidate[] = [];
        for (const raw of res.candidates as Record<string, unknown>[]) {
          if (!raw || typeof raw !== 'object' || typeof raw.file !== 'string'
            || typeof raw.score !== 'number' || !Number.isFinite(raw.score)) {
            return undefined;
          }
          candidates.push({
            file: raw.file,
            score: raw.score,
            ...(typeof raw.line === 'number' && Number.isFinite(raw.line) ? { line: raw.line } : {}),
            ...(typeof raw.symbol === 'string' && raw.symbol ? { symbol: raw.symbol } : {}),
            ...(typeof raw.stamp === 'string' ? { stamp: raw.stamp } : {}),
            ...(typeof raw.worktree === 'string' && raw.worktree ? { worktree: raw.worktree } : {}),
            ...(typeof raw.check === 'string' ? { check: raw.check } : {}),
          });
        }
        return candidates;
      }
    } catch { /* fall back to recentAsync */ }
    return undefined;
  }

  /** Batched latest artifact snapshot across many scopes in one Rust read transaction. */
  async listLatestScopesAsync(scopeKeys: readonly string[], summaryLimit?: number): Promise<Record<string, CollaborationArtifact[]>> {
    this.assertOpen();
    const unique = [...new Set(scopeKeys.filter((s) => typeof s === 'string' && s.trim() !== ''))];
    if (!unique.length) return {};
    if (this.canUseRustRead()) {
      const res = await this.readArtifacts<{ byScope: Record<string, CollaborationArtifact[]> }>({
        mode: 'latest_scopes', scopeKeys: unique, summaryLimit,
      }, r => Boolean(r.byScope) && typeof r.byScope === 'object' && !Array.isArray(r.byScope));
      return res.byScope;
    }
    const byScope: Record<string, CollaborationArtifact[]> = {};
    for (const scope of unique) byScope[scope] = this.listLatest(scope);
    return byScope;
  }

  private getWriter(): HuddleMailWriter {
    return (this.writer ??= new HuddleMailWriter(this.filePath!));
  }

  /**
   * Publish through Rust `cmc-write --huddle` (`artifactWrite`) on file-backed
   * registries; falls back to sync SQLite only for `:memory:` or injected DBs.
   * Unknown/timeout outcomes propagate directly and are never replayed.
   */
  async publishAsync(input: PublishArtifactInput): Promise<PublishArtifactResult> {
    this.assertOpen();
    const parsed = parsePublishArtifactInput(input);
    if (!this.filePath) {
      return this.publishLocal(parsed);
    }
    const timestamp = this.now();
    try {
      return await this.getWriter().artifactWrite<PublishArtifactResult>({
        op: 'artifactWrite',
        action: 'publish',
        ...parsed,
        timestamp,
      });
    } catch (error) {
      const e = error as { code?: unknown; scopeKey?: unknown; artifactId?: unknown; expectedRevision?: unknown; actualRevision?: unknown };
      if (e?.code === 'ARTIFACT_REVISION_CONFLICT') {
        throw new ArtifactRevisionConflictError(
          typeof e.scopeKey === 'string' ? e.scopeKey : parsed.scopeKey,
          typeof e.artifactId === 'string' ? e.artifactId : parsed.artifactId,
          typeof e.expectedRevision === 'number' ? e.expectedRevision : (parsed.expectedRevision ?? 0),
          typeof e.actualRevision === 'number' ? e.actualRevision : 0,
        );
      }
      throw error;
    }
  }

  /**
   * Prune superseded historical artifact revisions without ever removing the
   * latest revision of any `(scopeKey, artifactId)`.
   */
  async pruneAsync(options: { scopeKey?: string; keepRevisions?: number; before?: string } = {}): Promise<{ deleted: number }> {
    this.assertOpen();
    if (options.scopeKey !== undefined) requireNonEmptyString(options.scopeKey, 'scopeKey');
    if (options.keepRevisions !== undefined && (!Number.isInteger(options.keepRevisions) || options.keepRevisions < 1)) {
      throw new Error('keepRevisions must be a positive integer');
    }
    if (options.before !== undefined) requireNonEmptyString(options.before, 'before');
    if (options.keepRevisions === undefined && options.before === undefined) {
      return { deleted: 0 };
    }
    if (this.filePath) {
      return this.getWriter().artifactWrite<{ deleted: number }>({
        op: 'artifactWrite',
        action: 'prune',
        ...(options.scopeKey !== undefined ? { scopeKey: options.scopeKey } : {}),
        ...(options.keepRevisions !== undefined ? { keepRevisions: options.keepRevisions } : {}),
        ...(options.before !== undefined ? { before: options.before } : {}),
      });
    }
    const scopeArgs = options.scopeKey !== undefined ? [options.scopeKey] : [];
    const scopeWhere = options.scopeKey !== undefined ? ' WHERE scope_key=?' : '';
    const beforeScopeWhere = options.scopeKey !== undefined ? 'a.scope_key=? AND ' : '';
    return runSqliteWriteSync('collaborationArtifacts.prune', () => this.runLocalTransaction(() => {
      let deleted = 0;
      if (options.keepRevisions !== undefined) {
        const res = this.db.prepare(
          `WITH ranked AS (
             SELECT scope_key, artifact_id, revision,
                    ROW_NUMBER() OVER (PARTITION BY scope_key, artifact_id ORDER BY revision DESC) AS rn
             FROM collaboration_artifacts${scopeWhere}
           )
           DELETE FROM collaboration_artifacts
           WHERE (scope_key, artifact_id, revision) IN (SELECT scope_key, artifact_id, revision FROM ranked WHERE rn>?)`,
        ).run(...scopeArgs, options.keepRevisions);
        deleted += Number(res.changes ?? 0);
      }
      if (options.before !== undefined) {
        const res = this.db.prepare(
          `DELETE FROM collaboration_artifacts AS a
           WHERE ${beforeScopeWhere}a.updated_at<?
             AND EXISTS (SELECT 1 FROM collaboration_artifacts newer
               WHERE newer.scope_key=a.scope_key AND newer.artifact_id=a.artifact_id AND newer.revision>a.revision)`,
        ).run(...scopeArgs, options.before);
        deleted += Number(res.changes ?? 0);
      }
      return { deleted };
    }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.insertStmt = undefined;
    const stopped = this.writer?.close();
    this.writer = undefined;
    if (this.ownsDb) this.localDb?.close();
    await stopped;
  }
}

// --- WriteLeaseRegistry ----------------------------------------------------

interface InternalLease extends WriteLease {
  expiresAtMs: number;
  ttlMs: number;
}

function publicLease(lease: InternalLease): WriteLease {
  return {
    leaseId: lease.leaseId,
    scopeKey: lease.scopeKey,
    holderTaskId: lease.holderTaskId,
    holderLabel: lease.holderLabel,
    path: lease.path,
    kind: lease.kind,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
  };
}

function leaseConflict(lease: InternalLease): WriteLeaseConflict {
  return {
    leaseId: lease.leaseId,
    holderTaskId: lease.holderTaskId,
    holderLabel: lease.holderLabel,
    path: lease.path,
    kind: lease.kind,
    expiresAt: lease.expiresAt,
  };
}

export class WriteLeaseRegistry {
  private readonly leases = new Map<string, InternalLease>();
  private readonly clock: () => number;
  private readonly defaultTtlMs: number;

  constructor(options: { now?: () => number; defaultTtlMs?: number } = {}) {
    this.clock = options.now ?? Date.now;
    this.defaultTtlMs = positiveTtl(options.defaultTtlMs, 5 * 60_000, 'defaultTtlMs');
  }

  private prune(nowMs: number): void {
    for (const [leaseId, lease] of this.leases) {
      if (gatewayPolicy.lease_is_expired(lease.expiresAtMs, nowMs) !== 0) this.leases.delete(leaseId);
    }
  }

  private resolveNow(input?: NowInput): number {
    return toEpochMs(input, this.clock);
  }

  acquire(input: AcquireWriteLeaseInput): AcquireWriteLeaseResult {
    const scopeKey = requireNonEmptyString(input?.scopeKey, 'scopeKey');
    const holderTaskId = requireNonEmptyString(input.holderTaskId, 'holderTaskId');
    const holderLabel =
      typeof input.holderLabel === 'string' && input.holderLabel.trim() !== ''
        ? input.holderLabel
        : holderTaskId;
    const kind: WriteLeaseKind = input.kind ?? 'write';
    if (kind !== 'write' && kind !== 'build_output') {
      throw new Error("kind must be 'write' or 'build_output'");
    }
    const ttlMs = positiveTtl(input.ttlMs, this.defaultTtlMs);
    const nowMs = this.resolveNow(input.now);
    const normalizedPath = normalizeLeasePath(input.path);
    this.prune(nowMs);

    const overlapping = [...this.leases.values()].filter(
      (lease) => lease.scopeKey === scopeKey && pathsOverlapNormalized(lease.path, normalizedPath),
    );
    for (const lease of overlapping) {
      const covered = lease.path === normalizedPath || isAncestorPath(lease.path, normalizedPath);
      const action = gatewayPolicy.lease_overlap_action(
        gatewayPolicy.lease_is_expired(lease.expiresAtMs, nowMs),
        lease.holderTaskId === holderTaskId ? 1 : 0,
        lease.kind === kind ? 1 : 0,
        covered ? 1 : 0,
      );
      if (action === 0) continue;
      if (action === 1) {
        return { acquired: false, conflict: leaseConflict(lease) };
      }
      if (action === 2) {
        lease.expiresAtMs = nowMs + ttlMs;
        lease.ttlMs = ttlMs;
        lease.expiresAt = new Date(lease.expiresAtMs).toISOString();
        lease.holderLabel = holderLabel;
        return { acquired: true, lease: publicLease(lease), renewed: true };
      }
    }

    const lease: InternalLease = {
      leaseId: randomUUID(),
      scopeKey,
      holderTaskId,
      holderLabel,
      path: normalizedPath,
      kind,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      expiresAtMs: nowMs + ttlMs,
      ttlMs,
    };
    this.leases.set(lease.leaseId, lease);
    return { acquired: true, lease: publicLease(lease), renewed: false };
  }

  renew(
    leaseId: string,
    holderTaskId: string,
    ttlMsOrOptions?: number | { ttlMs?: number; now?: NowInput },
    nowInput?: NowInput,
  ): boolean {
    let ttlMs: number | undefined;
    let now: NowInput = nowInput;
    if (typeof ttlMsOrOptions === 'number') {
      ttlMs = ttlMsOrOptions;
    } else if (ttlMsOrOptions && typeof ttlMsOrOptions === 'object') {
      ttlMs = ttlMsOrOptions.ttlMs;
      now = nowInput ?? ttlMsOrOptions.now;
    }
    const nowMs = this.resolveNow(now);
    this.prune(nowMs);
    const lease = this.leases.get(leaseId);
    if (!lease || lease.holderTaskId !== holderTaskId) return false;
    const ttl = positiveTtl(ttlMs, lease.ttlMs);
    lease.expiresAtMs = nowMs + ttl;
    lease.ttlMs = ttl;
    lease.expiresAt = new Date(lease.expiresAtMs).toISOString();
    return true;
  }

  release(leaseId: string, holderTaskId: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.holderTaskId !== holderTaskId) return false;
    this.leases.delete(leaseId);
    return true;
  }

  releaseByHolder(holderTaskId: string, scopeKey?: string): number {
    requireNonEmptyString(holderTaskId, 'holderTaskId');
    let removed = 0;
    for (const [leaseId, lease] of this.leases) {
      if (lease.holderTaskId === holderTaskId && (scopeKey === undefined || lease.scopeKey === scopeKey)) {
        this.leases.delete(leaseId);
        removed += 1;
      }
    }
    return removed;
  }

  listActive(
    scopeKey?: string | { scopeKey?: string; now?: NowInput },
    nowInput?: NowInput,
  ): WriteLease[] {
    let scope: string | undefined;
    let now: NowInput = nowInput;
    if (typeof scopeKey === 'object') {
      scope = scopeKey.scopeKey;
      now = nowInput ?? scopeKey.now;
    } else {
      scope = scopeKey;
    }
    this.prune(this.resolveNow(now));
    return [...this.leases.values()]
      .filter((lease) => scope === undefined || lease.scopeKey === scope)
      .sort((a, b) => a.path.localeCompare(b.path) || a.acquiredAt.localeCompare(b.acquiredAt))
      .map(publicLease);
  }

  /** Single prune + single pass across multiple scopes for snapshot projection. */
  listActiveScopes(scopeKeys: readonly string[], nowInput?: NowInput): WriteLease[] {
    if (!scopeKeys.length) return [];
    const wanted = new Set(scopeKeys);
    this.prune(this.resolveNow(nowInput));
    return [...this.leases.values()]
      .filter((lease) => wanted.has(lease.scopeKey))
      .sort((a, b) => a.path.localeCompare(b.path) || a.acquiredAt.localeCompare(b.acquiredAt))
      .map(publicLease);
  }
}

// --- Owned-change classification -------------------------------------------

function pathLikeToString(value: PathLike): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof (value as { path?: unknown }).path === 'string') return (value as { path: string }).path;
    if (typeof (value as { file?: unknown }).file === 'string') return (value as { file: string }).file;
  }
  throw new Error('path entries must be strings or {path}/{file} objects');
}

function normalizedPathList(values: PathLike[] | undefined): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new Error('path lists must be arrays');
  return values.map((value) => normalizeLeasePath(pathLikeToString(value)));
}

export function classifyOwnedChanges(input: ClassifyOwnedChangesInput): OwnedChangeReport;
export function classifyOwnedChanges(
  leasedPaths: PathLike[],
  changedFiles: PathLike[],
  dirtyBeforeFiles?: PathLike[],
  otherLeasedFiles?: PathLike[],
): OwnedChangeReport;
export function classifyOwnedChanges(
  inputOrLeased: ClassifyOwnedChangesInput | PathLike[],
  changedFilesArg?: PathLike[],
  dirtyBeforeArg?: PathLike[],
  otherLeasedArg?: PathLike[],
): OwnedChangeReport {
  let parsed: ClassifyOwnedChangesInput;
  if (Array.isArray(inputOrLeased)) {
    parsed = {
      leasedPaths: inputOrLeased,
      changedFiles: changedFilesArg ?? [],
      dirtyBeforeFiles: dirtyBeforeArg,
      otherLeasedFiles: otherLeasedArg,
    };
  } else {
    if (!inputOrLeased || typeof inputOrLeased !== 'object') {
      throw new Error('classifyOwnedChanges requires leasedPaths and changedFiles');
    }
    parsed = inputOrLeased;
  }
  if (!Array.isArray(parsed.leasedPaths)) throw new Error('leasedPaths must be an array');
  if (!Array.isArray(parsed.changedFiles)) throw new Error('changedFiles must be an array');

  const leased = normalizedPathList(parsed.leasedPaths);
  const dirtyBefore = normalizedPathList([...(parsed.dirtyBeforeFiles ?? []), ...(parsed.baselineDirtyFiles ?? [])]);
  const otherLeased = normalizedPathList([...(parsed.otherLeasedFiles ?? []), ...(parsed.otherLeasedPaths ?? [])]);

  const entries: OwnedChangeEntry[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.changedFiles) {
    const file = pathLikeToString(raw);
    const normalized = normalizeLeasePath(file);
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    const reasons: string[] = [];
    let classification: OwnedChangeClassification;
    const inDirtyBefore = dirtyBefore.some((dirty) => pathsOverlapNormalized(dirty, normalized));
    const inOtherLease = otherLeased.some((other) => pathsOverlapNormalized(other, normalized));
    const inOwnLease = leased.some((own) => own === normalized || isAncestorPath(own, normalized));

    if (inDirtyBefore) reasons.push('baseline_dirty');
    if (inOtherLease) reasons.push('other_leased');
    if (inOwnLease) reasons.push('leased');

    const clsCode = gatewayPolicy.lease_change_class(
      inOwnLease ? 1 : 0,
      inOtherLease ? 1 : 0,
      inDirtyBefore ? 1 : 0,
    );
    if (clsCode === 1 || clsCode === 2) {
      classification = 'shared_dirty';
    } else if (clsCode === 0) {
      reasons.push('verified');
      classification = 'verified';
    } else {
      classification = 'outside_lease';
    }
    entries.push({ file, path: normalized, normalizedPath: normalized, classification, status: classification, reasons });
  }

  const verifiedFiles = entries.filter((e) => e.classification === 'verified').map((e) => e.path);
  const outsideLeaseFiles = entries.filter((e) => e.classification === 'outside_lease').map((e) => e.path);
  const sharedDirtyFiles = entries.filter((e) => e.classification === 'shared_dirty').map((e) => e.path);
  const confidence: OwnedChangeConfidence =
    sharedDirtyFiles.length > 0 ? 'low' : outsideLeaseFiles.length > 0 ? 'medium' : 'high';

  return {
    entries,
    confidence,
    counts: {
      verified: verifiedFiles.length,
      outside_lease: outsideLeaseFiles.length,
      shared_dirty: sharedDirtyFiles.length,
      total: entries.length,
    },
    verifiedFiles,
    outsideLeaseFiles,
    sharedDirtyFiles,
  };
}
