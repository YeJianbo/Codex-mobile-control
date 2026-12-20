import fs from 'node:fs';
import path from 'node:path';

// Windows refuses to rename a log file while an old handle or a concurrent
// reader holds it (EPERM/EBUSY), and renameSync onto an existing
// `.previous` file also fails with EPERM there. Log rotation must therefore
// never throw: degrade to a unique archive name, delete the stale
// `.previous` and retry, and finally keep appending to the original file
// (or to a unique fallback file when even opening the original fails) so
// startup is never blocked by rotation.

const LOCK_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST', 'ENOTEMPTY']);
let counter = 0;

export function isLockError(error) {
  return Boolean(error && LOCK_ERROR_CODES.has(error.code));
}

function resolveNow(options) {
  const now = options.now ?? Date.now();
  return typeof now === 'function' ? now() : now;
}

function splitName(file) {
  const base = path.basename(file);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return {stem: base, ext: ''};
  return {stem: base.slice(0, dot), ext: base.slice(dot)};
}

export function fallbackLogPath(file, {now, pid = process.pid} = {}) {
  const {stem, ext} = splitName(file);
  const stamp = now ?? Date.now();
  return path.join(path.dirname(file), `${stem}.${pid}.${stamp}.${counter++}${ext}`);
}

function uniqueArchivePath(file, stamp, pid) {
  return `${file}.${stamp}.${pid}.${counter++}.previous`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Best-effort pruning so degraded rotations cannot pile up archives or
// fallback logs forever. Locked files are skipped and retried next time.
export function pruneLogArchives(file, {fsImpl = fs, maxArchives = 3, maxFallbacks = 3} = {}) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const {stem, ext} = splitName(file);
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch {
    return;
  }
  const fallbackPattern = new RegExp(`^${escapeRegExp(stem)}\\.\\d+\\.\\d+(?:\\.\\d+)?${escapeRegExp(ext)}$`);
  const groups = [
    {keep: maxArchives, items: names.filter(name => name.startsWith(base + '.') && name.endsWith('.previous'))},
    {keep: maxFallbacks, items: names.filter(name => fallbackPattern.test(name))},
  ];
  for (const {keep, items} of groups) {
    if (items.length <= keep) continue;
    const stamped = [];
    for (const name of items) {
      try {
        stamped.push({full: path.join(dir, name), mtimeMs: fsImpl.statSync(path.join(dir, name)).mtimeMs, name});
      } catch {
        // Vanished between listing and stat; nothing to prune.
      }
    }
    stamped.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
    for (const excess of stamped.slice(keep)) {
      try {
        fsImpl.rmSync(excess.full, {force: true});
      } catch {
        // Still locked by a reader; a later rotation will retry.
      }
    }
  }
}

function removePrevious(f, previous) {
  try {
    f.rmSync(previous, {force: true});
    return true;
  } catch {
    return false;
  }
}

// Rotates `file` when it exceeds `maxBytes`. Never throws for lock
// failures: returns the path the caller should append to, which is `file`
// itself unless a rename succeeded.
export function rotateLogIfNeeded(file, maxBytes, options = {}) {
  const f = options.fsImpl ?? fs;
  const pid = options.pid ?? process.pid;
  let stat;
  try {
    stat = f.statSync(file);
  } catch {
    return {path: file, rotated: false, archive: null};
  }
  if (!stat.isFile() || stat.size <= maxBytes) return {path: file, rotated: false, archive: null};

  const previous = file + '.previous';
  // Delete the stale `.previous` first: on Windows renameSync onto an
  // existing destination fails with EPERM.
  removePrevious(f, previous);
  try {
    f.renameSync(file, previous);
    pruneLogArchives(file, {...options, fsImpl: f});
    return {path: file, rotated: true, archive: previous};
  } catch (firstError) {
    if (!isLockError(firstError)) {
      // Unexpected failure (e.g. source vanished in a race): only retry as a
      // unique archive when the source is still there to be moved.
      let stillThere = true;
      try {
        f.statSync(file);
      } catch {
        stillThere = false;
      }
      if (!stillThere) return {path: file, rotated: false, archive: null};
    }
  }
  // `.previous` is locked (or still exists): clear it once more and retry
  // the primary name before falling back to unique archive names.
  if (removePrevious(f, previous)) {
    try {
      f.renameSync(file, previous);
      pruneLogArchives(file, {...options, fsImpl: f});
      return {path: file, rotated: true, archive: previous};
    } catch {
      // Fall through to unique archive names.
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const archive = uniqueArchivePath(file, resolveNow(options), pid);
    try {
      f.renameSync(file, archive);
      pruneLogArchives(file, {...options, fsImpl: f});
      return {path: file, rotated: true, archive};
    } catch {
      // Try the next unique name.
    }
  }
  // The source itself is locked against renaming. Appending to it normally
  // still works under a shared reader lock, so keep using it rather than
  // blocking startup; the next oversize check retries rotation.
  return {path: file, rotated: false, archive: null};
}

// Rotates when oversize, then opens an append fd. When the original file
// cannot be opened at all (exclusive lock), falls back to a unique log file
// in the same directory so the caller always gets a usable fd.
export function openLogForAppend(file, maxBytes, options = {}) {
  const f = options.fsImpl ?? fs;
  try {
    f.mkdirSync(path.dirname(file), {recursive: true});
  } catch {
    // The open attempts below surface any real directory problem.
  }
  const rotation = rotateLogIfNeeded(file, maxBytes, options);
  try {
    return {path: rotation.path, fd: f.openSync(rotation.path, 'a'), rotated: rotation.rotated, archive: rotation.archive};
  } catch (openError) {
    let lastError = openError;
    for (let attempt = 0; attempt < 3; attempt++) {
      const fallback = fallbackLogPath(file, {now: resolveNow(options), pid: options.pid ?? process.pid});
      try {
        const fd = f.openSync(fallback, 'a');
        pruneLogArchives(file, {...options, fsImpl: f});
        return {path: fallback, fd, rotated: rotation.rotated, archive: rotation.archive};
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
}

// Appends one chunk, rotating first when oversize. Lock failures during
// rotation never throw; if appending to the original also fails, the chunk
// goes to a unique fallback file in the same directory.
export function appendLogSync(file, data, maxBytes, options = {}) {
  const f = options.fsImpl ?? fs;
  try {
    f.mkdirSync(path.dirname(file), {recursive: true});
  } catch {
    // The append attempts below surface any real directory problem.
  }
  const rotation = rotateLogIfNeeded(file, maxBytes, options);
  try {
    f.appendFileSync(rotation.path, data, options.appendOptions);
    return rotation.path;
  } catch (appendError) {
    let lastError = appendError;
    for (let attempt = 0; attempt < 3; attempt++) {
      const fallback = fallbackLogPath(file, {now: resolveNow(options), pid: options.pid ?? process.pid});
      try {
        f.appendFileSync(fallback, data, options.appendOptions);
        pruneLogArchives(file, {...options, fsImpl: f});
        return fallback;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
}
