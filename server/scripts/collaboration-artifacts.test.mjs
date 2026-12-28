import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ArtifactRegistry,
  ArtifactRevisionConflictError,
  WriteLeaseRegistry,
  classifyOwnedChanges,
  normalizeLeasePath,
  leasePathsOverlap,
  projectScopeKey,
} from '../src/services/collaborationArtifacts.ts';

const T0 = Date.parse('2026-12-12T00:00:00.000Z');
const fixedNow = () => '2026-12-12T00:00:00.000Z';

function newArtifacts() {
  return new ArtifactRegistry(':memory:', { now: fixedNow });
}

function baseArtifact(overrides = {}) {
  return {
    scopeKey: 'batch:b1',
    artifactId: 'handoff-e',
    producerTaskId: 'task-e',
    summary: 'first handoff',
    files: ['server/src/services/collaborationArtifacts.ts'],
    contracts: ['ArtifactRegistry.publish'],
    ...overrides,
  };
}

// --- ArtifactRegistry ------------------------------------------------------

test('publish assigns per-artifact revision and per-scope sequence; get reads latest and specific revisions', () => {
  const registry = newArtifacts();
  const first = registry.publish(baseArtifact({ verification: { build: 'ok', extra: 1 }, remaining: [] }));
  assert.equal(first.previousRevision, 0);
  assert.equal(first.contractChanged, false);
  assert.equal(first.artifact.revision, 1);
  assert.equal(first.artifact.scopeRevision, 1);
  assert.equal(first.artifact.breaking, false);
  assert.deepEqual(first.artifact.verification, { build: 'ok', extra: 1 });
  assert.deepEqual(first.artifact.remaining, []);
  assert.equal(first.artifact.createdAt, '2026-12-12T00:00:00.000Z');

  const second = registry.publish(baseArtifact({ summary: 'second handoff', expectedRevision: 1 }));
  assert.equal(second.previousRevision, 1);
  assert.equal(second.artifact.revision, 2);
  assert.equal(second.artifact.scopeRevision, 2);

  assert.equal(registry.get('batch:b1', 'handoff-e').revision, 2);
  assert.equal(registry.get('batch:b1', 'handoff-e', 1).summary, 'first handoff');
  assert.equal(registry.get('batch:b1', 'handoff-e', 2).summary, 'second handoff');
  assert.equal(registry.get('batch:b1', 'handoff-e', 3), undefined);
  assert.equal(registry.get('batch:other', 'handoff-e'), undefined);
  registry.close();
});

test('expectedRevision mismatch throws a typed conflict and writes nothing', () => {
  const registry = newArtifacts();
  registry.publish(baseArtifact());
  let caught;
  try {
    registry.publish(baseArtifact({ summary: 'stale write', expectedRevision: 0 }));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ArtifactRevisionConflictError);
  assert.equal(caught.name, 'ArtifactRevisionConflictError');
  assert.equal(caught.code, 'ARTIFACT_REVISION_CONFLICT');
  assert.equal(caught.scopeKey, 'batch:b1');
  assert.equal(caught.artifactId, 'handoff-e');
  assert.equal(caught.expectedRevision, 0);
  assert.equal(caught.actualRevision, 1);
  assert.equal(caught.previousRevision, 1);
  assert.match(caught.message, /expected revision 0, actual revision 1/);
  assert.equal(registry.get('batch:b1', 'handoff-e').revision, 1);
  assert.equal(registry.listSince('batch:b1', 0).artifacts.length, 1);

  // expectedRevision 0 is the correct guard for a brand-new artifact.
  const created = registry.publish(baseArtifact({ artifactId: 'handoff-f', expectedRevision: 0 }));
  assert.equal(created.artifact.revision, 1);
  assert.throws(() => registry.publish(baseArtifact({ artifactId: 'x', expectedRevision: -1 })), /expectedRevision/);
  registry.close();
});

test('contractChanged tracks contract edits and breaking flags, not contract reordering', () => {
  const registry = newArtifacts();
  const first = registry.publish(baseArtifact({ contracts: ['A.publish', 'B.get'] }));
  assert.equal(first.contractChanged, false);

  const reordered = registry.publish(baseArtifact({ contracts: ['B.get', 'A.publish'], expectedRevision: 1 }));
  assert.equal(reordered.contractChanged, false);

  const edited = registry.publish(baseArtifact({ contracts: ['A.publish'], expectedRevision: 2 }));
  assert.equal(edited.contractChanged, true);

  const breaking = registry.publish(baseArtifact({ contracts: ['A.publish'], breaking: true, expectedRevision: 3 }));
  assert.equal(breaking.contractChanged, true);
  assert.equal(breaking.artifact.breaking, true);

  // First publish of a new artifact with breaking:true is still a change.
  const fresh = registry.publish(baseArtifact({ artifactId: 'handoff-g', contracts: ['X'], breaking: true }));
  assert.equal(fresh.contractChanged, true);
  assert.equal(fresh.previousRevision, 0);
  registry.close();
});

test('listSince pages on the scope high-water mark across artifacts', () => {
  const registry = newArtifacts();
  registry.publish(baseArtifact());
  const afterFirst = registry.listSince('batch:b1', 0);
  assert.equal(afterFirst.latestRevision, 1);
  assert.deepEqual(afterFirst.artifacts.map((a) => a.artifactId), ['handoff-e']);

  // A different artifact restarts its per-artifact revision at 1, but its
  // scopeRevision (2) is still past the cursor, so no update is missed.
  const other = registry.publish(baseArtifact({ artifactId: 'handoff-f', producerTaskId: 'task-f' }));
  assert.equal(other.artifact.revision, 1);
  assert.equal(other.artifact.scopeRevision, 2);
  registry.publish(baseArtifact({ summary: 'e again', expectedRevision: 1 }));

  const sinceFirst = registry.listSince('batch:b1', afterFirst.latestRevision);
  assert.deepEqual(
    sinceFirst.artifacts.map((a) => [a.artifactId, a.revision, a.scopeRevision]),
    [['handoff-f', 1, 2], ['handoff-e', 2, 3]],
  );
  assert.equal(sinceFirst.latestRevision, 3);

  const drained = registry.listSince('batch:b1', sinceFirst.latestRevision);
  assert.deepEqual(drained.artifacts, []);
  assert.equal(drained.latestRevision, 3);

  assert.deepEqual(registry.listSince('batch:nope', 0), { artifacts: [], latestRevision: 0, sinceRevision: 0 });
  assert.deepEqual(registry.listLatest('batch:b1').map((a) => [a.artifactId, a.revision]), [['handoff-e', 2], ['handoff-f', 1]]);
  registry.close();
});

test('ArtifactRegistry persists to a file path and reopens', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-artifacts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nested', 'artifacts.sqlite');
  const writer = new ArtifactRegistry(file, { now: fixedNow });
  writer.publish(baseArtifact({ summary: 'on disk' }));
  writer.close();

  const reader = new ArtifactRegistry(file, { now: fixedNow });
  assert.equal(reader.get('batch:b1', 'handoff-e').summary, 'on disk');
  assert.equal(reader.listSince('batch:b1').latestRevision, 1);
  reader.close();
});

test('a fresh file supports Rust reads and first publish without opening a local database', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-rust-'));
  const file = path.join(dir, 'artifacts.sqlite');
  const registry = new ArtifactRegistry(file, {now: fixedNow});
  t.after(async () => {
    await registry.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  assert.equal(await registry.getAsync('batch:b1', 'handoff-e'), undefined);
  await registry.publishAsync(baseArtifact());
  assert.equal((await registry.getAsync('batch:b1', 'handoff-e')).revision, 1);
  assert.equal(registry.localDb, undefined);
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='index' AND name LIKE 'collaboration_artifacts_scope_%'").get().n, 2);
  } finally { db.close(); }
  assert.equal(registry.get('batch:b1', 'handoff-e').revision, 1);
});

test('ArtifactRegistry accepts an externally owned DatabaseSync without closing it', () => {
  const external = new DatabaseSync(':memory:');
  const first = new ArtifactRegistry(external, { now: fixedNow });
  first.publish(baseArtifact({ summary: 'shared db' }));
  first.close();

  // The external connection is still usable and a second registry on it
  // sees the same rows.
  const second = new ArtifactRegistry(external, { now: fixedNow });
  assert.equal(second.get('batch:b1', 'handoff-e').summary, 'shared db');
  const count = external.prepare('SELECT COUNT(*) AS c FROM collaboration_artifacts').get().c;
  assert.equal(count, 1);
  second.close();
  external.close();
});

test('publish validates required fields and string arrays', () => {
  const registry = newArtifacts();
  assert.throws(() => registry.publish(baseArtifact({ scopeKey: '' })), /scopeKey/);
  assert.throws(() => registry.publish(baseArtifact({ artifactId: ' ' })), /artifactId/);
  assert.throws(() => registry.publish(baseArtifact({ files: 'nope' })), /files must be an array of strings/);
  assert.throws(() => registry.publish(baseArtifact({ contracts: [42] })), /contracts must be an array of strings/);
  assert.throws(() => registry.publish(baseArtifact({ verification: [] })), /verification must be an object/);
  registry.close();
});

// --- Path normalization ----------------------------------------------------

test('normalizeLeasePath strips extended prefixes, resolves dot segments and folds Windows case', () => {
  const extended = normalizeLeasePath('\\\\?\\F:\\Code\\Proj\\Server\\..\\Server\\Src\\');
  assert.equal(extended, 'f:/code/proj/server/src');
  const extendedSlash = normalizeLeasePath('//?/F:/Code/Proj/./Src');
  assert.equal(extendedSlash, 'f:/code/proj/src');
  const plain = normalizeLeasePath(String.raw`F:\Code\Proj\server\src\services\a.ts`);
  assert.equal(plain, 'f:/code/proj/server/src/services/a.ts');
  const relative = normalizeLeasePath('server/src/../src/services');
  assert.ok(relative.endsWith('/server/src/services'));
  const unc = normalizeLeasePath(String.raw`\\?\UNC\localhost\share\Proj\..\Proj\File.ts`);
  assert.equal(unc, '//localhost/share/proj/file.ts');
  assert.equal(projectScopeKey('\\\\?\\F:\\Code\\Proj\\'), 'project:f:/code/proj');
});

test('normalizeLeasePath resolves an existing symlink/junction prefix', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realDir = path.join(dir, 'real');
  const linkDir = path.join(dir, 'link');
  fs.mkdirSync(realDir);
  try {
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.diagnostic('symlink/junction creation unavailable; skipping realpath assertion');
    return;
  }
  const viaLink = normalizeLeasePath(path.join(linkDir, 'sub', 'file.ts'));
  const viaReal = normalizeLeasePath(path.join(realDir, 'sub', 'file.ts'));
  assert.equal(viaLink, viaReal);
});

// --- WriteLeaseRegistry ------------------------------------------------------

function leaseInput(overrides = {}) {
  return {
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'task-a',
    holderLabel: 'Task A',
    path: 'server/src',
    kind: 'write',
    ttlMs: 60_000,
    now: T0,
    ...overrides,
  };
}

test('lease conflicts on exact and parent/child overlaps but not on sibling prefixes', () => {
  const registry = new WriteLeaseRegistry();
  const held = registry.acquire(leaseInput());
  assert.equal(held.acquired, true);
  assert.equal(held.renewed, false);
  assert.equal(held.lease.kind, 'write');
  assert.ok(held.lease.path.endsWith('/server/src'));
  assert.equal(held.lease.expiresAt, new Date(T0 + 60_000).toISOString());

  const exact = registry.acquire(leaseInput({ holderTaskId: 'task-b', holderLabel: 'Task B' }));
  assert.equal(exact.acquired, false);
  assert.deepEqual(exact.conflict, {
    leaseId: held.lease.leaseId,
    holderTaskId: 'task-a',
    holderLabel: 'Task A',
    path: held.lease.path,
    kind: 'write',
    expiresAt: held.lease.expiresAt,
  });

  const child = registry.acquire(leaseInput({ holderTaskId: 'task-b', path: 'server/src/services/a.ts' }));
  assert.equal(child.acquired, false);
  assert.equal(child.conflict.holderTaskId, 'task-a');

  const parent = registry.acquire(leaseInput({ holderTaskId: 'task-b', path: 'server' }));
  assert.equal(parent.acquired, false);

  // Segment-boundary check: server/src must not block server/src-other.
  const sibling = registry.acquire(leaseInput({ holderTaskId: 'task-b', path: 'server/src-other/b.ts' }));
  assert.equal(sibling.acquired, true);

  // Different scopes never conflict.
  const otherScope = registry.acquire(leaseInput({ holderTaskId: 'task-b', scopeKey: 'project:f:/code/other' }));
  assert.equal(otherScope.acquired, true);
});

test('lease matching is case-insensitive for Windows paths', () => {
  const registry = new WriteLeaseRegistry();
  const held = registry.acquire({
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'task-a',
    holderLabel: 'Task A',
    path: String.raw`F:\Code\Proj\Server\Src`,
    ttlMs: 60_000,
    now: T0,
  });
  assert.equal(held.acquired, true);
  assert.equal(held.lease.path, 'f:/code/proj/server/src');

  const conflict = registry.acquire({
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'task-b',
    holderLabel: 'Task B',
    path: 'f:/CODE/PROJ/server/src/services/a.ts',
    ttlMs: 60_000,
    now: T0,
  });
  assert.equal(conflict.acquired, false);
  assert.equal(conflict.conflict.path, 'f:/code/proj/server/src');
});

test('same holder renews idempotently: exact path and covered narrower path reuse the lease', () => {
  const registry = new WriteLeaseRegistry();
  const held = registry.acquire(leaseInput({ ttlMs: 1_000 }));
  assert.equal(held.acquired, true);

  const renewed = registry.acquire(leaseInput({ ttlMs: 5_000, now: T0 + 500 }));
  assert.equal(renewed.acquired, true);
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease.leaseId, held.lease.leaseId);
  assert.equal(renewed.lease.expiresAt, new Date(T0 + 500 + 5_000).toISOString());

  const covered = registry.acquire(leaseInput({ path: 'server/src/services/a.ts', ttlMs: 5_000, now: T0 + 1_000 }));
  assert.equal(covered.acquired, true);
  assert.equal(covered.renewed, true);
  assert.equal(covered.lease.leaseId, held.lease.leaseId);
  assert.equal(registry.listActive('project:f:/code/proj', T0 + 1_000).length, 1);

  // Broader than the held lease is not covered, but is not a self-conflict.
  const broader = registry.acquire(leaseInput({ path: 'server', now: T0 + 1_500 }));
  assert.equal(broader.acquired, true);
  assert.equal(broader.renewed, false);
  assert.notEqual(broader.lease.leaseId, held.lease.leaseId);
  assert.equal(registry.listActive('project:f:/code/proj', T0 + 1_500).length, 2);
});

test('same holder with a different kind on an overlapping path conflicts', () => {
  const registry = new WriteLeaseRegistry();
  registry.acquire(leaseInput());
  const mismatch = registry.acquire(leaseInput({ kind: 'build_output' }));
  assert.equal(mismatch.acquired, false);
  assert.equal(mismatch.conflict.holderTaskId, 'task-a');
  assert.equal(mismatch.conflict.kind, 'write');
});

test('expired leases are pruned and can be re-acquired; renew and release honor the holder', () => {
  const registry = new WriteLeaseRegistry();
  const held = registry.acquire(leaseInput({ ttlMs: 1_000 }));
  assert.equal(held.acquired, true);

  const stillHeld = registry.acquire(leaseInput({ holderTaskId: 'task-b', now: T0 + 999 }));
  assert.equal(stillHeld.acquired, false);

  assert.equal(registry.renew(held.lease.leaseId, 'task-b', 1_000, T0 + 999), false);
  assert.equal(registry.renew(held.lease.leaseId, 'task-a', 2_000, T0 + 999), true);
  assert.equal(registry.listActive('project:f:/code/proj', T0 + 999)[0].expiresAt, new Date(T0 + 999 + 2_000).toISOString());

  assert.equal(registry.release(held.lease.leaseId, 'task-b'), false);
  assert.equal(registry.listActive('project:f:/code/proj', T0 + 1_000).length, 1);
  assert.equal(registry.release(held.lease.leaseId, 'task-a'), true);
  assert.equal(registry.listActive('project:f:/code/proj', T0 + 1_000).length, 0);

  // Once past expiry the lease no longer blocks anyone.
  const short = registry.acquire(leaseInput({ path: 'server/lib', ttlMs: 1_000, now: T0 }));
  assert.equal(short.acquired, true);
  const afterExpiry = registry.acquire(leaseInput({ holderTaskId: 'task-b', holderLabel: 'Task B', path: 'server/lib', now: T0 + 1_000 }));
  assert.equal(afterExpiry.acquired, true);
  assert.equal(registry.renew(short.lease.leaseId, 'task-a', 1_000, T0 + 1_001), false);
  assert.deepEqual(registry.listActive('project:f:/code/proj', T0 + 1_001).map((l) => l.holderTaskId), ['task-b']);
});

test('releaseByHolder removes only that holder leases', () => {
  const registry = new WriteLeaseRegistry();
  registry.acquire(leaseInput({ path: 'server/a' }));
  registry.acquire(leaseInput({ path: 'server/b' }));
  registry.acquire(leaseInput({ holderTaskId: 'task-b', path: 'server/c' }));
  assert.equal(registry.releaseByHolder('task-a'), 2);
  assert.deepEqual(registry.listActive('project:f:/code/proj', T0).map((l) => l.path.endsWith('/server/c')), [true]);
  assert.equal(registry.releaseByHolder('task-a'), 0);
});

test('build_output leases exclusively block overlapping writes and builds', () => {
  const registry = new WriteLeaseRegistry();
  const build = registry.acquire({
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'builder',
    holderLabel: 'Builder',
    path: 'dist',
    kind: 'build_output',
    ttlMs: 60_000,
    now: T0,
  });
  assert.equal(build.acquired, true);
  assert.equal(build.lease.kind, 'build_output');

  const writeInside = registry.acquire(leaseInput({ holderTaskId: 'task-b', path: 'dist/app.js' }));
  assert.equal(writeInside.acquired, false);
  assert.equal(writeInside.conflict.kind, 'build_output');
  assert.equal(writeInside.conflict.holderTaskId, 'builder');

  const secondBuild = registry.acquire({
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'task-b',
    holderLabel: 'Task B',
    path: 'dist',
    kind: 'build_output',
    ttlMs: 60_000,
    now: T0,
  });
  assert.equal(secondBuild.acquired, false);

  // The holder itself is covered for narrower build paths.
  const covered = registry.acquire({
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'builder',
    holderLabel: 'Builder',
    path: 'dist/chunk-1.js',
    kind: 'build_output',
    ttlMs: 60_000,
    now: T0 + 1_000,
  });
  assert.equal(covered.acquired, true);
  assert.equal(covered.renewed, true);
  assert.equal(covered.lease.leaseId, build.lease.leaseId);

  // Once released, another task may take the build lock.
  assert.equal(registry.release(build.lease.leaseId, 'builder'), true);
  const takeover = registry.acquire({
    scopeKey: 'project:f:/code/proj',
    holderTaskId: 'task-b',
    holderLabel: 'Task B',
    path: 'dist',
    kind: 'build_output',
    ttlMs: 60_000,
    now: T0 + 1_000,
  });
  assert.equal(takeover.acquired, true);
});

test('leasePathsOverlap uses segment boundaries', () => {
  assert.equal(leasePathsOverlap('server/src', 'server/src/services/a.ts'), true);
  assert.equal(leasePathsOverlap('server/src/services/a.ts', 'server/src'), true);
  assert.equal(leasePathsOverlap('server/src', 'server/src-other'), false);
  assert.equal(leasePathsOverlap(String.raw`F:\Code\Src`, 'f:/code/src'), true);
});

// --- classifyOwnedChanges ----------------------------------------------------

test('classifyOwnedChanges verifies files under own leases at high confidence', () => {
  const report = classifyOwnedChanges({
    leasedPaths: ['server/src/services'],
    changedFiles: ['server/src/services/agentBus.ts', './server/src/services/collaborationArtifacts.ts'],
  });
  assert.equal(report.confidence, 'high');
  assert.deepEqual(report.counts, { verified: 2, outside_lease: 0, shared_dirty: 0, total: 2 });
  assert.ok(report.entries.every((entry) => entry.classification === 'verified'));
  assert.ok(report.verifiedFiles[0].endsWith('/server/src/services/agentbus.ts') || report.verifiedFiles[0].endsWith('/agentBus.ts'));
});

test('classifyOwnedChanges marks files outside the lease at medium confidence', () => {
  const report = classifyOwnedChanges({
    leasedPaths: ['server/src/services/collaborationArtifacts.ts'],
    changedFiles: ['server/src/services/collaborationArtifacts.ts', 'server/src/services/agentBus.ts'],
  });
  assert.equal(report.confidence, 'medium');
  const byFile = new Map(report.entries.map((entry) => [entry.file, entry.classification]));
  assert.equal(byFile.get('server/src/services/collaborationArtifacts.ts'), 'verified');
  assert.equal(byFile.get('server/src/services/agentBus.ts'), 'outside_lease');
  assert.deepEqual(report.counts, { verified: 1, outside_lease: 1, shared_dirty: 0, total: 2 });
});

test('classifyOwnedChanges marks baseline-dirty and other-leased files shared_dirty at low confidence', () => {
  const report = classifyOwnedChanges({
    leasedPaths: ['server/src'],
    changedFiles: [
      'server/src/shared.ts',
      'server/src/peer-owned.ts',
      'server/src/ours.ts',
    ],
    dirtyBeforeFiles: ['SERVER/SRC/shared.ts'],
    otherLeasedFiles: ['server/src/peer-owned.ts'],
  });
  assert.equal(report.confidence, 'low');
  const byFile = new Map(report.entries.map((entry) => [entry.file, entry.classification]));
  assert.equal(byFile.get('server/src/shared.ts'), 'shared_dirty');
  assert.equal(byFile.get('server/src/peer-owned.ts'), 'shared_dirty');
  assert.equal(byFile.get('server/src/ours.ts'), 'verified');
  assert.deepEqual(report.counts, { verified: 1, outside_lease: 0, shared_dirty: 2, total: 3 });

  const shared = report.entries.find((entry) => entry.file === 'server/src/shared.ts');
  assert.deepEqual(shared.reasons, ['baseline_dirty', 'leased']);
  const peerOwned = report.entries.find((entry) => entry.file === 'server/src/peer-owned.ts');
  assert.deepEqual(peerOwned.reasons, ['other_leased', 'leased']);
});

test('classifyOwnedChanges treats other leases by directory coverage and empty input as high confidence', () => {
  const covered = classifyOwnedChanges({
    leasedPaths: [],
    changedFiles: ['server/dist/app.js'],
    otherLeasedFiles: ['server/dist'],
  });
  assert.equal(covered.entries[0].classification, 'shared_dirty');
  assert.equal(covered.confidence, 'low');

  const empty = classifyOwnedChanges({ leasedPaths: ['server/src'], changedFiles: [] });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.confidence, 'high');
  assert.deepEqual(empty.counts, { verified: 0, outside_lease: 0, shared_dirty: 0, total: 0 });

  // Positional form: (leasedPaths, changedFiles, dirtyBeforeFiles, otherLeasedFiles)
  const positional = classifyOwnedChanges(['server/src'], ['server/src/a.ts'], ['server/src/a.ts'], []);
  assert.equal(positional.entries[0].classification, 'shared_dirty');
});
