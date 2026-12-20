// Header subagent catalog meta verification: the installed ui-subagent
// bundle renders each row's adapter-reported harness/model/effort as one
// segment in the secondary line (harness · model · 思考强度 effort ·
// mode · activity), absent fields render nothing, and every locale
// carries the metaEffort label. No gateway, no Electron.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { applySubagentMetaPatch } from './patches/subagent-meta.mjs';

const here = import.meta.dirname;
const subagentBundle = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-subagent', 'lib', 'client.js');
const countOf = (source, needle) => source.split(needle).length - 1;

test('installed subagent bundle renders harness/model/effort meta on catalog rows', async (t) => {
  const source = fs.readFileSync(subagentBundle, 'utf8');
  // The bundle must at least parse as a classic script.
  new vm.Script(source, { filename: 'client.js' });
  for (const marker of [
    // rc1 minified meta construction: harness · model · effort
    // segment, absent fields filtered out before joining.
    'const metaText=[entry.harness,entry.model,entry.effort?t(`catalog.metaEffort`,{effort:entry.effort}):void 0].filter(value=>value!==void 0&&value!==``).join(` · `);',
    'const secondary=[secondaryLabel,metaText!==``?metaText:void 0,mode,',
    // The visible secondary span shows meta even without a summary
    // title, joining title and meta with the same separator.
    '(secondaryLabel!==void 0||metaText!==``)&&(0,react_jsx_runtime.jsx)(`span`,{className:SubagentCatalog_module_css_default.secondaryLabel,children:[secondaryLabel,metaText!==``?metaText:void 0].filter(value=>value!==void 0).join(` · `)})',
  ]) {
    assert.ok(source.includes(marker), marker);
  }
  // Meta segment sits between the summary title and the mode label in
  // the secondary line, ahead of the activity segment.
  const secondaryAt = source.indexOf('const secondary=[secondaryLabel,');
  const metaAt = source.indexOf('metaText!==``?metaText:void 0,mode,', secondaryAt);
  const startingAt = source.indexOf('entry.activity===`starting`&&!external', secondaryAt);
  assert.ok(secondaryAt >= 0 && metaAt > secondaryAt && startingAt > metaAt, 'meta segment precedes the mode and activity labels in the secondary line');
  // Every locale dictionary carries the effort label (rc1 backtick
  // dictionary format).
  assert.equal(countOf(source, '"catalog.metaEffort":'), 8);
  assert.ok(source.includes('"catalog.metaEffort":`思考强度 {effort}`'));
  assert.ok(source.includes('"catalog.metaEffort":`thinking effort {effort}`'));
  // Live-state behavior the meta patch builds on is untouched.
  assert.ok(source.includes('entry.activity===`starting`&&!external?t(`activity.starting`)'));
  // Re-running the patch on the already-patched bundle is a no-op
  // (prepare-assets reruns stay safe), and other modules are ignored.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-subagent-meta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, 'client.js');
  fs.copyFileSync(subagentBundle, copy);
  assert.equal(applySubagentMetaPatch({ id: '@deepseek-ai/dsh-client-ui-subagent' }, copy), false);
  assert.equal(fs.readFileSync(copy, 'utf8'), source);
  assert.equal(applySubagentMetaPatch({ id: '@deepseek-ai/dsh-client-ui-tool' }, copy), false);
  // prepare-assets registers the patch after live-state so a fresh
  // prepare reproduces the installed bundle.
  const prepare = fs.readFileSync(path.join(here, 'prepare-assets.mjs'), 'utf8');
  assert.ok(prepare.includes("from './patches/subagent-meta.mjs'"), 'prepare-assets imports the meta patch');
  const liveAt = prepare.indexOf('applySubagentLiveStatePatch(module');
  const metaAt2 = prepare.indexOf('applySubagentMetaPatch(module');
  assert.ok(liveAt >= 0 && metaAt2 > liveAt, 'meta patch runs after live-state in prepare-assets');
});
