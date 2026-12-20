// Header subagent catalog live-state verification: the installed
// ui-subagent bundle preserves the adapter's "starting" activity and
// labels starting rows distinctly from running/finished rows. In
// 0.3.0-rc.1 upstream removed the header count variant entirely (no
// runningCount/displayCount badge lines and no count.* locales in this
// bundle), so there is no badge left to count starting children in;
// the test pins that removal instead of the old badge markers. No
// gateway, no Electron, no model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { applySubagentLiveStatePatch } from './patches/subagent-live-state.mjs';

const here = import.meta.dirname;
const subagentBundle = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-subagent', 'lib', 'client.js');
const countOf = (source, needle) => source.split(needle).length - 1;

test('installed subagent bundle distinguishes starting children in catalog rows', async (t) => {
  const source = fs.readFileSync(subagentBundle, 'utf8');
  // The bundle must at least parse as a classic script.
  new vm.Script(source, { filename: 'client.js' });
  for (const marker of [
    // Adapter activity is preserved instead of being overwritten by the status store.
    'activity:entry.activity===`starting`||entry.activity===`running`?entry.activity:isRunning(summaries,statuses,entry.id)?`running`:`inactive`',
    // Row label treats starting as its own state ahead of the shared
    // running/completed/inactive helper (external rows excluded).
    'entry.activity===`starting`&&!external?t(`activity.starting`):entryActivityLabel(external,entry.activity===`running`,completed,t)',
    // Dot and duration measure starting like running.
    'const dotState=entry.activity===`running`||entry.activity===`starting`?`ongoing`:completed?`done`:`idle`;',
    'const end=activity===`running`||activity===`starting`?now:timing.active.through;',
  ]) {
    assert.ok(source.includes(marker), marker);
  }
  // Every locale dictionary carries the starting label (rc1 backtick
  // dictionary format).
  assert.equal(countOf(source, '"activity.starting":'), 8);
  assert.ok(source.includes('"activity.starting":`正在启动`'));
  assert.ok(source.includes('"activity.starting":`starting`'));
  // 0.3.0-rc.1 upstream removed the header count variant from this
  // bundle: no badge counters and no count.* locales remain to count
  // starting children in. Pin the removal so reintroducing a count
  // surface forces the live-state badge extension to be revisited.
  for (const removed of ['runningCount', 'startingCount', 'displayCount', '"count.starting.one":', '"count.starting.other":', '"count.total.other":']) {
    assert.ok(!source.includes(removed), `header count surface stays removed upstream: ${removed}`);
  }
  // Re-running the patch on the already-patched bundle is a no-op
  // (prepare-assets reruns stay safe), and other modules are ignored.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-subagent-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, 'client.js');
  fs.copyFileSync(subagentBundle, copy);
  assert.equal(applySubagentLiveStatePatch({ id: '@deepseek-ai/dsh-client-ui-subagent' }, copy), false);
  assert.equal(fs.readFileSync(copy, 'utf8'), source);
  assert.equal(applySubagentLiveStatePatch({ id: '@deepseek-ai/dsh-client-ui-tool' }, copy), false);
});
