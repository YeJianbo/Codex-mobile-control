// Shared write discipline for the gateway's synchronous SQLite connections.
//
// DatabaseSync writes block the calling thread natively while SQLite retries
// a busy lock (busy_timeout). The state connection caps that native wait at
// 100ms; every write that can block on cross-process contention must go
// through one of the two runners below so the event loop is never parked for
// seconds behind a lock held by the agent host (or vice versa):
//   - runSqliteWrite      async callers: retries SQLITE_BUSY/SQLITE_LOCKED
//                         with setImmediate + short backoff between attempts.
//                         The operation must be safe to replay after a throw
//                         (existing write bodies roll back their transaction
//                         before rethrowing, and their statements are
//                         idempotent under replay).
//   - runSqliteWriteSync  sync callers that cannot change signature: runs the
//                         attempt once (bounded by the connection's 100ms
//                         busy_timeout), logs slow/busy attempts, rethrows.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { gatewayPolicy } from './gatewayPolicy.js';

export type SqliteWriteLogRecord = {
  site: string;
  durationMs: number;
  retries: number;
  retried?: boolean;
  errorCode?: string;
  errorMessage?: string;
};

export type SqliteWriteLogger = (record: SqliteWriteLogRecord) => void;

const defaultLogger: SqliteWriteLogger = (record) => {
  try {
    process.stderr.write(JSON.stringify({ level: 'warn', time: new Date().toISOString(), pid: process.pid, event: 'sqlite-write', ...record }) + '\n');
  } catch { /* diagnostics must never break the write path */ }
};

export function sqliteErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { code?: unknown; errcode?: unknown };
  if (typeof candidate.code === 'string' && candidate.code) return candidate.code;
  if (typeof candidate.errcode === 'number') return `SQLITE_ERR_${candidate.errcode}`;
  return undefined;
}

export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; errcode?: unknown; message?: unknown };
  // Primary result codes: SQLITE_BUSY=5, SQLITE_LOCKED=6 (extended codes keep
  // the primary code in the low byte) — classified via Rust WASM policy.
  if (typeof candidate.errcode === 'number' && gatewayPolicy.sqlite_is_busy_code(candidate.errcode) === 1) return true;
  if (candidate.code === 'SQLITE_BUSY' || candidate.code === 'SQLITE_LOCKED') return true;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return /database is locked|database table is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/.test(message);
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface SqliteWriteOptions {
  /** Total wall budget across attempts (default 3000ms). Only busy/locked errors are retried. */
  budgetMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  log?: SqliteWriteLogger;
  /** When set, each attempt runs with busy_timeout=0 (restored synchronously afterwards) so retries yield the event loop instead of parking it. */
  db?: DatabaseSync;
  /** When set together with db, calls on the same connection+key run serially in call order. */
  orderKey?: string;
}

// Tail promise (resolve-only, never rejects) per connection+orderKey.
const writeTails = new WeakMap<object, Map<string, Promise<void>>>();

export function hasPendingSqliteWrite(db: DatabaseSync, orderKey: string): boolean {
  return writeTails.get(db)?.has(orderKey) ?? false;
}
// Cached read-only statement per connection; .get() still returns the live value.
const busyTimeoutStatements = new WeakMap<DatabaseSync, StatementSync>();

function tailMapFor(db: DatabaseSync): Map<string, Promise<void>> {
  let map = writeTails.get(db);
  if (!map) { map = new Map(); writeTails.set(db, map); }
  return map;
}

function runAttempt<T>(db: DatabaseSync | undefined, operation: () => T): T {
  if (!db) return operation();
  let statement = busyTimeoutStatements.get(db);
  if (!statement) { statement = db.prepare('PRAGMA busy_timeout'); busyTimeoutStatements.set(db, statement); }
  const original = (statement.get() as {timeout:number}).timeout;
  if (!original) return operation();
  db.exec('PRAGMA busy_timeout = 0');
  try {
    return operation();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${original}`);
  }
}

export async function runSqliteWrite<T>(
  site: string,
  operation: () => T,
  options: SqliteWriteOptions = {},
): Promise<T> {
  if (options.orderKey && options.db) {
    const orderKey = options.orderKey;
    const db = options.db;
    const tails = tailMapFor(db);
    const previous = tails.get(orderKey);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    tails.set(orderKey, tail);
    try {
      if (previous) await previous;
      return await runAttempts(site, operation, options);
    } finally {
      release();
      if (tails.get(orderKey) === tail) {
        tails.delete(orderKey);
        if (tails.size === 0) writeTails.delete(db);
      }
    }
  }
  return runAttempts(site, operation, options);
}

async function runAttempts<T>(
  site: string,
  operation: () => T,
  options: SqliteWriteOptions,
): Promise<T> {
  const budgetMs = options.budgetMs ?? 3000;
  const baseDelayMs = options.baseDelayMs ?? 5;
  const maxDelayMs = options.maxDelayMs ?? 100;
  const log = options.log ?? defaultLogger;
  const startedAt = performance.now();
  let retries = 0;
  for (;;) {
    try {
      const value = runAttempt(options.db, operation);
      const durationMs = performance.now() - startedAt;
      if (durationMs > 50 || retries > 0) log({ site, durationMs: Math.round(durationMs), retries, retried: retries > 0 });
      return value;
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      if (!isSqliteBusyError(error) || durationMs >= budgetMs) {
        if (durationMs > 50 || retries > 0) {
          log({ site, durationMs: Math.round(durationMs), retries, errorCode: sqliteErrorCode(error), errorMessage: error instanceof Error ? error.message : String(error) });
        }
        throw error;
      }
      retries += 1;
      const delayMs = gatewayPolicy.sqlite_retry_delay_ms(retries, durationMs, budgetMs, baseDelayMs, maxDelayMs);
      if (delayMs < 0) throw error;
      // Yield the event loop between attempts: a bare timer would still let
      // the loop breathe, setImmediate makes the scheduling point explicit
      // and keeps heartbeats ahead of the backoff timer.
      await yieldToEventLoop();
      await new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });
    }
  }
}

export function runSqliteWriteSync<T>(
  site: string,
  operation: () => T,
  log: SqliteWriteLogger = defaultLogger,
): T {
  const startedAt = performance.now();
  try {
    const value = operation();
    const durationMs = performance.now() - startedAt;
    if (durationMs > 50) log({ site, durationMs: Math.round(durationMs), retries: 0 });
    return value;
  } catch (error) {
    const durationMs = performance.now() - startedAt;
    if (durationMs > 50 || isSqliteBusyError(error)) {
      log({ site, durationMs: Math.round(durationMs), retries: 0, errorCode: sqliteErrorCode(error), errorMessage: error instanceof Error ? error.message : String(error) });
    }
    throw error;
  }
}
