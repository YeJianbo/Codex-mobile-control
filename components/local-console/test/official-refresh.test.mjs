// Synthetic reproduction for the official catalog refresh failure:
// the probe app-server rewrites models_cache.json in place WITHOUT
// truncating (seek 0 + write). When the new catalog is shorter than the
// previous file, the old tail survives and JSON.parse fails with
// "Unexpected non-whitespace character after JSON". The probe must
// delete the probe-local cache before spawning, wait for the child to
// exit, and read back a stable file - while still surfacing a genuinely
// invalid stable file instead of swallowing it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeOfficialCatalog } from '../src/official-refresh.mjs';

// The probe spawns `codex app-server ...`; pointing CODEX_BINARY at the
// real node binary with the working directory containing an extensionless
// `app-server` entry file makes node load the fixture as the entry point
// (CJS, since the temp dir has no package.json).
function writeFakeAppServer(dir) {
  const main = path.join(dir, 'app-server');
  fs.writeFileSync(main, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const cache = {
  fetched_at: '2026-12-12T00:00:00.000Z',
  client_version: 'fixture-1',
  models: [
    { slug: 'gpt-fixture-a', display_name: 'Fixture A' },
    { slug: 'gpt-fixture-new', display_name: 'Fixture New' },
  ],
};
const text = JSON.stringify(cache, null, 2) + '\\n';
async function writeCache() {
  const file = path.join(process.env.CODEX_HOME, 'models_cache.json');
  let fd;
  try { fd = fs.openSync(file, 'r+'); } catch { fd = fs.openSync(file, 'wx'); }
  const half = Math.floor(text.length / 2);
  fs.writeSync(fd, text.slice(0, half), 0);
  await new Promise((r) => setTimeout(r, 200));
  fs.writeSync(fd, text.slice(half), half);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
}
const rl = readline.createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on('line', (line) => {
  chain = chain.then(async () => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
    } else if (msg.id === 2) {
      await writeCache();
      process.stdout.write(JSON.stringify({ id: 2, result: { data: [{ id: 'gpt-fixture-a' }, { id: 'gpt-fixture-new' }] } }) + '\\n');
    }
  });
});
setInterval(() => {}, 1000);
`);
  return { main };
}

test('probe refresh survives non-truncating cache rewrite and reads the new model', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-official-refresh-'));
  const dir = path.join(home, 'store');
  const probeDir = path.join(dir, 'official-refresh');
  fs.mkdirSync(probeDir, { recursive: true });
  fs.writeFileSync(path.join(home, 'auth.json'), '{}');
  // Previous generation: valid but LONGER than the new catalog, so a
  // non-truncating overwrite leaves a stale tail behind the new JSON.
  const previous = {
    fetched_at: '2026-12-11T00:00:00.000Z',
    models: [
      { slug: 'gpt-fixture-a', display_name: 'Fixture A', padding: 'x'.repeat(4000) },
      { slug: 'gpt-fixture-old', display_name: 'Fixture Old', padding: 'y'.repeat(4000) },
    ],
  };
  fs.writeFileSync(path.join(probeDir, 'models_cache.json'), JSON.stringify(previous, null, 2) + '\n');

  const { main } = writeFakeAppServer(home);
  const prevBinary = process.env.CODEX_BINARY;
  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevCwd = process.cwd();
  process.env.CODEX_BINARY = process.execPath;
  delete process.env.NODE_OPTIONS;
  process.chdir(home);
  try {
    const result = await probeOfficialCatalog(home, dir);
    const slugs = result.models.map((m) => m.slug);
    assert.ok(slugs.includes('gpt-fixture-new'), 'new model from the refreshed catalog is readable: ' + slugs.join(','));
    assert.ok(slugs.includes('gpt-fixture-a'));
    assert.ok(!slugs.includes('gpt-fixture-old'), 'only visible (listed) models are returned');
    assert.equal(result.fetchedAt, '2026-12-12T00:00:00.000Z');
    // Second probe regenerates the cache from scratch and still succeeds.
    const again = await probeOfficialCatalog(home, dir);
    assert.ok(again.models.some((m) => m.slug === 'gpt-fixture-new'));
  } finally {
    process.chdir(prevCwd);
    if (prevBinary === undefined) delete process.env.CODEX_BINARY; else process.env.CODEX_BINARY = prevBinary;
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOptions;
  }
});
