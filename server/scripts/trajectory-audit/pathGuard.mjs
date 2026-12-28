import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'utf8');

/**
 * 解析路径为规范对比字符串：
 * - 已存在路径通过 realpathSync.native 展开符号链接、junction、8.3 短名与大小写。
 * - 尚不存在的路径向上回溯至最近存在的父目录展开后再拼接剩余段。
 * - Windows 下统一小写与 POSIX 分隔符。
 */
export function canonicalizePath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  const abs = path.resolve(inputPath);
  const missingParts = [];
  let current = abs;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missingParts.unshift(path.basename(current));
    current = parent;
  }
  let resolvedBase = current;
  try {
    resolvedBase = fs.realpathSync.native(current);
  } catch {
    resolvedBase = current;
  }
  const joined = missingParts.length ? path.join(resolvedBase, ...missingParts) : resolvedBase;
  const normalized = joined.replace(/\\/g, '/').replace(/\/+/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** SQLite 数据库主文件及配套 sidecar 文件路径 */
export function sqliteFamilyPaths(dbPath) {
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
}

/** 判断两个路径是否指向同一逻辑别名或同一物理 inode/文件（捕获软链、junction、硬链、大小写别名） */
export function isSameFileTarget(a, b) {
  if (!a || !b) return false;
  if (canonicalizePath(a) === canonicalizePath(b)) return true;
  if (fs.existsSync(a) && fs.existsSync(b)) {
    try {
      const sa = fs.statSync(a, { bigint: true });
      const sb = fs.statSync(b, { bigint: true });
      if (sa.ino !== 0n && sb.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino) {
        return true;
      }
      if (sa.isFile() && sb.isFile()) {
        // Windows 极少数文件系统 ino 可能为 0，fallback realpath 二次比对
        const ra = fs.realpathSync.native(a);
        const rb = fs.realpathSync.native(b);
        return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 写前路径冲突保护：禁止写入目标与任意受保护路径重合（含软/硬链接、别名及 SQLite sidecar）。
 */
export function assertWritableTargetSafe(targetPath, protectedEntries, options = {}) {
  if (!targetPath) throw new Error('写入目标路径不能为空');
  const label = options.label || '目标文件';
  const targetCandidates = options.isSqlite ? sqliteFamilyPaths(targetPath) : [targetPath];

  for (const entry of protectedEntries) {
    if (!entry?.path) continue;
    const protectedCandidates = entry.isSqlite ? sqliteFamilyPaths(entry.path) : [entry.path];
    for (const tc of targetCandidates) {
      for (const pc of protectedCandidates) {
        if (isSameFileTarget(tc, pc)) {
          throw new Error(`路径冲突保护：${label} (${targetPath}) 与受保护文件 ${entry.label || entry.path} (${entry.path}) 指向同一路径或物理文件，已拒绝写入。`);
        }
      }
    }
  }
}

/** 文本导出目标保护（--report / --out）：禁止覆盖任意受保护路径或已有 SQLite 数据库文件 */
export function assertSafeTextExportTarget(targetPath, protectedEntries, options = {}) {
  assertWritableTargetSafe(targetPath, protectedEntries, { ...options, isSqlite: false });
  if (fs.existsSync(targetPath)) {
    const st = fs.statSync(targetPath);
    if (st.isDirectory()) {
      throw new Error(`路径冲突保护：${options.label || '输出路径'} (${targetPath}) 是目录，已拒绝写入。`);
    }
    if (st.size >= 16) {
      const fd = fs.openSync(targetPath, 'r');
      try {
        const header = Buffer.alloc(16);
        const bytesRead = fs.readSync(fd, header, 0, 16, 0);
        if (bytesRead === 16 && header.equals(SQLITE_MAGIC)) {
          throw new Error(`路径冲突保护：${options.label || '输出路径'} (${targetPath}) 指向已有 SQLite 数据库文件，已拒绝覆盖写入。`);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  }
}

/**
 * 打开或创建 audit.sqlite 前校验：若文件已存在且非空，必须是仅含 audit_* / sqlite_* 表的 SQLite 数据库，
 * 严禁误打开或污染 state.sqlite、普通业务库或非 SQLite 文件。
 */
export function assertSafeAuditDbTarget(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') {
    throw new Error('audit-db 路径不能为空');
  }
  if (!fs.existsSync(dbPath)) return;
  const st = fs.statSync(dbPath);
  if (st.isDirectory()) {
    throw new Error(`路径冲突保护：audit-db (${dbPath}) 是目录，已拒绝写入。`);
  }
  if (st.size === 0) return;

  const fd = fs.openSync(dbPath, 'r');
  let header;
  try {
    header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 16 || !header.equals(SQLITE_MAGIC)) {
      throw new Error(`路径冲突保护：audit-db (${dbPath}) 已存在且不是 SQLite 数据库文件，已拒绝写入。`);
    }
  } finally {
    fs.closeSync(fd);
  }

  let checkDb;
  try {
    checkDb = new DatabaseSync(dbPath, { readOnly: true });
    const rows = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const foreign = rows
      .map((r) => String(r.name))
      .filter((name) => !name.startsWith('audit_') && !name.startsWith('sqlite_'));
    if (foreign.length > 0) {
      throw new Error(
        `路径冲突保护：audit-db (${dbPath}) 含非审计表 [${foreign.slice(0, 8).join(', ')}]，疑似源库或业务数据库，已拒绝写入。`,
      );
    }
  } finally {
    checkDb?.close();
  }
}

/** 根据 dataDir 与显式路径汇总全部已知源文件路径（供写前冲突校验） */
export function collectProtectedSourceEntries(options = {}) {
  const entries = [];
  const add = (filePath, label, isSqlite = true) => {
    if (filePath) entries.push({ path: filePath, label, isSqlite });
  };
  const dataDir = options.dataDir;
  add(options.stateDb || (dataDir ? path.join(dataDir, 'state.sqlite') : null), 'state.sqlite', true);
  add(options.crossHarnessDb || (dataDir ? path.join(dataDir, 'cross-harness.sqlite') : null), 'cross-harness.sqlite', true);
  add(options.artifactsDb || (dataDir ? path.join(dataDir, 'collaboration-artifacts.sqlite') : null), 'collaboration-artifacts.sqlite', true);
  add(options.receiptsDb || (dataDir ? path.join(dataDir, 'command-receipts.sqlite') : null), 'command-receipts.sqlite', true);
  add(options.workflowDagDb || (dataDir ? path.join(dataDir, 'workflow-dag.sqlite') : null), 'workflow-dag.sqlite', true);
  if (options.rustSamplesPath) add(options.rustSamplesPath, 'rust-samples', false);
  if (options.inputPath) add(options.inputPath, '输入文件', false);
  return entries;
}
