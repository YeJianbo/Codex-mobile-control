import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SessionListIndex, stateFingerprint} from '../src/session-list-index.mjs';

test('stateFingerprint follows the state database and its WAL', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-fingerprint-'));
  try {
    const db = path.join(home, 'state_5.sqlite');
    fs.writeFileSync(db, 'one');
    const first = stateFingerprint(home);
    fs.writeFileSync(path.join(home, 'state_5.sqlite-wal'), 'wal');
    const withWal = stateFingerprint(home);
    fs.writeFileSync(db, 'one plus more');
    const changed = stateFingerprint(home);
    assert.ok(first);
    assert.notEqual(withWal, first);
    assert.notEqual(changed, withWal);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('session list index restores a matching page and rejects stale sources', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-index-'));
  try {
    const file = path.join(home, 'index.json');
    const value = {threads: [{id: 'a'}], nextCursor: null};
    const index = new SessionListIndex(file);
    index.put('page', 'stamp-1', value);
    const restored = new SessionListIndex(file);
    assert.deepEqual(restored.get('page', 'stamp-1'), value);
    assert.equal(restored.get('page', 'stamp-2'), null);
    assert.equal(restored.get('page', 'stamp-1', Date.now() + 6 * 60 * 1000), null);
    restored.clear();
    assert.equal(new SessionListIndex(file).get('page', 'stamp-1'), null);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
