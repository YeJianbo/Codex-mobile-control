// Patch-level checks for conversation-history-scroll: applies only to the
// ui-chat bundle, is idempotent, and the patched bundle still parses.
// Behavioral scroll/anchor coverage lives in the isolated Electron fixture
// (TEMP cmc-history-scroll-accept), not here.
// Run: node --test desktop/dsh-app/conversation-history-scroll.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyConversationHistoryScrollPatch } from './patches/conversation-history-scroll.mjs';

const here = import.meta.dirname;
const sourceClient = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-chat', 'lib', 'client.js');

test('conversation history scroll patch appends once to ui-chat and stays parseable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-history-scroll-'));
  const file = path.join(dir, 'client.js');
  fs.copyFileSync(sourceClient, file);
  const prepared = fs.readFileSync(file, 'utf8');

  // prepare 已对 rc1 bundle 应用本补丁（append-only）：prepared 副本上
  // 再应用应为 no-op；剥掉末尾运行时即上游原包，重新应用必须逐字
  // 还原 prepared（append 语义的强断言，而非仅前缀包含）。
  const marker = '/* __cmcHistoryScrollRuntime */';
  const markerAt = prepared.indexOf(marker);
  assert.ok(markerAt > 0, 'prepared bundle 应已含运行时标记（prepare 已应用补丁）');
  assert.equal(prepared.split('__cmcHistoryScrollRuntime').length - 1, 1, 'prepared bundle 运行时标记仅一份');
  assert.equal(applyConversationHistoryScrollPatch({ id: '@deepseek-ai/dsh-client-ui-chat' }, file), false, '已打补丁的 prepared bundle 再应用为 no-op');
  assert.equal(fs.readFileSync(file, 'utf8'), prepared);

  const upstream = prepared.slice(0, markerAt);
  // 运行时依赖的上游挂载点在 rc1 原包部分仍在（不是运行时自带）。
  for (const hook of ['data-conversation-scroll', '加载更早', 'data-chat-paging-anchor', 'chatAnchorKey', 'chatNodeKey', 'loadEarlier']) {
    assert.ok(upstream.includes(hook), `上游原包应含运行时挂载点 ${hook}`);
  }
  fs.writeFileSync(file, upstream);
  assert.equal(applyConversationHistoryScrollPatch({ id: '@deepseek-ai/dsh-client-ui-chat' }, file), true);
  const once = fs.readFileSync(file, 'utf8');
  assert.equal(once, prepared, 'patch is append-only（剥离后重应用应逐字还原 prepared）');
  assert.equal(once.split('__cmcHistoryScrollRuntime').length - 1, 1, 'runtime marker appears once');
  assert.ok(once.includes('[data-conversation-scroll]'), 'runtime observes the conversation scrollport');
  assert.ok(once.slice(markerAt).includes('[data-chat-history="idle"] > button:enabled'), 'short pages use the scoped history control');
  new Function(once);

  assert.equal(applyConversationHistoryScrollPatch({ id: '@deepseek-ai/dsh-client-ui-chat' }, file), false, 'second apply is a no-op');
  assert.equal(fs.readFileSync(file, 'utf8'), once);
});

test('conversation history scroll patch leaves other modules untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-history-scroll-'));
  const file = path.join(dir, 'client.js');
  fs.copyFileSync(sourceClient, file);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(applyConversationHistoryScrollPatch({ id: '@deepseek-ai/dsh-client-ui-workspace' }, file), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
