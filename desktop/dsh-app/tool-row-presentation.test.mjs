// 工具行折叠显示验证：适配层把各 harness 壳命令拼写归一到 wire `command`，
// pinned ui-tool bundle 的 deriveSummary 按新策略派生折叠摘要。
// 不连网关、不启动 Electron、不发模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {toolCallWire} from './runtime-metrics-data.ts';
import {applyRuntimeMetricsPatch} from './patches/runtime-metrics.mjs';
import {
  activityName,
  canonicalToolName,
  crossHarnessReceiptOf,
  deriveSummary as moduleDeriveSummary,
  formatUsagePillTokens,
  routeLabel,
  subagentActionKind,
  subagentChildLinks,
} from './plugins-src/@cmc/runtime-metrics/src/index.mjs';

const here = import.meta.dirname;
const toolBundle = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-tool', 'lib', 'client.js');

const wire = (input) => toolCallWire({turn: 1, step: 1, callId: 'call-1', ...input});
const argsOf = (w) => JSON.parse(w.arguments);

test('适配层：壳命令各拼写归一为 command', () => {
  // Codex exec_command：detail 里的 cmd 键。
  let w = wire({name: 'exec_command', detail: '{"cmd":"npm run build"}'});
  assert.equal(w.name, 'bash');
  assert.equal(argsOf(w).command, 'npm run build');

  // AGY run_command：参数对象 CommandLine 键（detail 为参数 JSON）。
  w = wire({name: 'run_command', detail: '{"CommandLine":"Get-ChildItem -Name","Cwd":"F:/x"}'});
  assert.equal(w.name, 'bash');
  assert.equal(argsOf(w).command, 'Get-ChildItem -Name');
  assert.equal(argsOf(w).Cwd, 'F:/x', '原始字段保留在展开参数里');

  // Codex commandExecution：command 是 argv 数组。
  w = wire({name: 'exec_command', detail: '{"command":["powershell.exe","-Command","Get-Date"],"cwd":"F:/x"}'});
  assert.equal(argsOf(w).command, 'powershell.exe -Command Get-Date');

  // 事件自带 command 字段（无 args/detail）。
  w = wire({name: 'powershell', command: 'Set-Location F:/x; npm test'});
  assert.equal(w.name, 'pwsh');
  assert.equal(argsOf(w).command, 'Set-Location F:/x; npm test');

  // 纯文本 detail（Codex exec 历史形态）。
  w = wire({name: 'exec_command', detail: 'npm test'});
  assert.equal(argsOf(w).command, 'npm test');

  // 标准对象参数原样保留并补 command。
  w = wire({name: 'bash', args: {command: 'echo hi', timeout: 5}});
  assert.deepEqual(argsOf(w), {command: 'echo hi', timeout: 5});

  // 多行命令完整保留在参数里（折叠由行尾截断样式处理，展开不丢行）。
  w = wire({name: 'bash', detail: '\n\nSet-Location F:/x\nnpm test'});
  assert.equal(argsOf(w).command, '\n\nSet-Location F:/x\nnpm test');
});

test('适配层：非壳工具参数不变（展开保留完整）', () => {
  const uuid = '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
  let w = wire({name: 'cross_harness_status', detail: JSON.stringify({taskId: uuid})});
  assert.equal(w.name, 'cross_harness_status');
  assert.deepEqual(argsOf(w), {taskId: uuid});

  w = wire({name: 'sleep', args: {seconds: 5}});
  assert.equal(w.name, 'sleep');
  assert.deepEqual(argsOf(w), {seconds: 5});
});

test('适配层：文件工具各拼写归一为 path/file_path，摘要文件可打开', () => {
  // AGY edit_file：Path 键。
  let w = wire({name: 'edit_file', detail: JSON.stringify({Path: 'src/a.ts', OldString: 'x', NewString: 'y'})});
  assert.equal(w.name, 'edit');
  assert.equal(argsOf(w).path, 'src/a.ts');
  assert.equal(argsOf(w).file_path, 'src/a.ts');
  assert.equal(argsOf(w).Path, 'src/a.ts', '原始字段保留在展开参数里');

  // AGY view_file：AbsolutePath 键。
  w = wire({name: 'view_file', detail: JSON.stringify({AbsolutePath: 'F:/work/src/b.ts', StartLine: 3})});
  assert.equal(w.name, 'read');
  assert.equal(argsOf(w).path, 'F:/work/src/b.ts');

  // AGY replace/write_to_file：TargetFile 键与新别名。
  w = wire({name: 'replace_file_content', detail: JSON.stringify({TargetFile: 'src/c.ts'})});
  assert.equal(w.name, 'edit');
  assert.equal(argsOf(w).path, 'src/c.ts');
  w = wire({name: 'write_to_file', detail: JSON.stringify({TargetFile: 'src/d.ts', CodeContent: 'hi'})});
  assert.equal(w.name, 'write');
  assert.equal(argsOf(w).file_path, 'src/d.ts');
  w = wire({name: 'sed_file', args: {TargetFile: 'src/e.ts'}});
  assert.equal(w.name, 'edit');
  assert.equal(argsOf(w).path, 'src/e.ts');

  // Claude/Pi 原生键已存在时不改写原值。
  w = wire({name: 'Read', args: {file_path: 'src/f.ts'}});
  assert.equal(w.name, 'read');
  assert.equal(argsOf(w).path, 'src/f.ts');
  assert.equal(argsOf(w).file_path, 'src/f.ts');
  w = wire({name: 'edit', args: {path: 'src/g.ts', edits: []}});
  assert.equal(argsOf(w).path, 'src/g.ts');
  assert.equal(argsOf(w).file_path, 'src/g.ts');
});

test('适配层：历史摘要路径经 files 补齐参数，无文件信息正常回落', () => {
  // deferred 历史：参数被剥离，只剩摘要 files。
  let w = wire({name: 'read', files: ['src/h.ts']});
  assert.deepEqual(argsOf(w), {path: 'src/h.ts', file_path: 'src/h.ts'});
  // 已有参数时 files 不覆盖参数里的路径。
  w = wire({name: 'edit', detail: JSON.stringify({file_path: 'src/i.ts'}), files: ['src/other.ts']});
  assert.equal(argsOf(w).path, 'src/i.ts');
  // 无任何文件信息：参数原样，行标题回落（不编路径）。
  w = wire({name: 'read', detail: JSON.stringify({url: 'https://example.com/x'})});
  assert.deepEqual(argsOf(w), {url: 'https://example.com/x'});
  w = wire({name: 'edit'});
  assert.equal(w.arguments, '', '无参数无路径时保持空参数');
  // 非文件工具不吃 files。
  w = wire({name: 'grep', detail: JSON.stringify({pattern: 'TODO'}), files: ['src/j.ts']});
  assert.deepEqual(argsOf(w), {pattern: 'TODO'});
});

test('适配层：apply_patch 对象形态补首个变更文件，patch 文本不合成', () => {
  let w = wire({name: 'apply_patch', args: {changes: [{path: 'src/k.ts', diff: '@@ -1 +1 @@\n-a\n+b'}, {path: 'src/l.ts'}]}});
  assert.equal(argsOf(w).path, 'src/k.ts');
  // 真实 patch 文本保持原样（bundle patchSummary 解析出全部 targets）。
  const patch = '*** Begin Patch\n*** Update File: src/m.ts\n@@\n-a\n+b\n*** End Patch';
  w = wire({name: 'apply_patch', detail: patch});
  assert.equal(argsOf(w).input, patch);
  assert.equal(argsOf(w).path, undefined);
  // deferred 历史只带 files：补 path 首项，不合成 patch 文本（无真实 diff 不显示 +/-）。
  w = wire({name: 'apply_patch', files: ['src/n.ts', 'src/o.ts']});
  assert.deepEqual(argsOf(w), {path: 'src/n.ts'});
});

test('runtime-metrics 模块：工具名映射、格式化与 route label', () => {
  assert.equal(canonicalToolName('functions.exec_command'), 'bash');
  assert.equal(canonicalToolName('PowerShell'), 'pwsh');
  assert.equal(canonicalToolName('sed_file'), 'edit');
  assert.equal(canonicalToolName('applyPatch'), 'apply_patch');
  assert.equal(activityName('powershell'), 'bash');
  assert.equal(activityName('read_file'), 'read');
  assert.equal(formatUsagePillTokens(9999), '9999');
  assert.equal(formatUsagePillTokens(12345), '1.2万');
  assert.equal(formatUsagePillTokens(123456789), '1.2亿');
  assert.equal(routeLabel([{provider: 'gateway', model: 'h::m'}, {provider: 'p', model: 'p/x'}]), 'm, p/x');
  assert.equal(moduleDeriveSummary('others', '{"a":1}'), '');
  assert.equal(moduleDeriveSummary('bash', '{"command":"\\n\\nnpm test"}'), 'npm test');
});

test('runtime-metrics 模块：子代理 receipt 与子会话链接', () => {
  const receipt = crossHarnessReceiptOf(JSON.stringify({taskId: 't1', model: 'prov::gpt', state: 'running', childId: 'child1'}));
  assert.equal(receipt.taskId, 't1');
  assert.equal(receipt.childId, 'child1');
  assert.equal(crossHarnessReceiptOf('not json'), null);
  assert.equal(subagentActionKind('functions.spawn_agent'), 'spawn');
  const links = subagentChildLinks({
    toolName: 'cross_harness_start',
    argsRaw: JSON.stringify({agentLabel: 'worker', childId: 'child1'}),
    outputText: JSON.stringify({taskId: 't1', childId: 'child1'}),
  });
  assert.deepEqual(links, [{childId: 'child1', label: 'worker', mode: 'continuable'}]);
});

/** 把已安装的旧内联版 bundle 在临时副本上升级到模块注入形态后读回。 */
function migratedToolSource() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-tool-patch-'));
  const copy = path.join(dir, 'client.js');
  try {
    fs.copyFileSync(toolBundle, copy);
    applyRuntimeMetricsPatch({id: '@deepseek-ai/dsh-client-ui-tool'}, copy);
    return fs.readFileSync(copy, 'utf8');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

/** 从升级后的 ui-tool bundle 里抽出注入的模块与 deriveSummary 包装求值。 */
function loadDeriveSummary() {
  const source = migratedToolSource();
  const markerAt = source.indexOf('/* cmc-runtime-metrics */');
  const classifyAt = source.indexOf('function classifyTool(', markerAt);
  const deriveAt = source.indexOf('function deriveSummary(', classifyAt);
  const end = source.indexOf('const FILE_PATH_KEYS=', deriveAt);
  assert.ok(markerAt > 0 && classifyAt > markerAt && deriveAt > classifyAt && end > deriveAt, 'bundle 应含注入模块与 deriveSummary 包装');
  const region = source.slice(markerAt, classifyAt) + '\n' + source.slice(deriveAt, end);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(region + '\nglobalThis.__deriveSummary = deriveSummary;', sandbox);
  return sandbox.__deriveSummary;
}

test('bundle deriveSummary：generic 只剩工具名，shell 显示完整命令', () => {
  const deriveSummary = loadDeriveSummary();
  // 非命令工具：折叠摘要为空，行标题只剩「工具调用 · <工具名>」；参数/ID 留在展开里。
  assert.equal(deriveSummary('others', '{"taskId":"9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f"}'), '');
  assert.equal(deriveSummary('others', '{"seconds":5}'), '');
  assert.equal(deriveSummary('others', 'sleep'), '');
  // 壳工具：实际命令优先（压过 description），跳过前导空行，保留整行命令。
  assert.equal(deriveSummary('bash', '{"command":"npm test","description":"运行测试"}'), 'npm test');
  assert.equal(deriveSummary('bash', '{"command":"\\n\\nSet-Location F:/x\\nnpm test"}'), 'Set-Location F:/x\nnpm test');
  assert.equal(deriveSummary('bash', '{"description":"运行测试"}'), '运行测试');
  // 文件/搜索变体保持既有摘要来源。
  assert.equal(deriveSummary('read', '{"path":"src/index.ts"}'), 'src/index.ts');
  assert.equal(deriveSummary('search', '{"query":"TODO"}'), 'TODO');
});

test('已安装 bundle 使用统计模块且重跑 patch 内容不变', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-tool-patch-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const copy = path.join(dir, 'client.js');
  fs.copyFileSync(toolBundle, copy);
  const source = fs.readFileSync(copy, 'utf8');
  for (const marker of [
    '/* cmc-runtime-metrics */',
    'var __cmcRuntimeMetrics',
    '__cmcRuntimeMetrics.canonicalToolName(toolName)',
    '__cmcRuntimeMetrics.deriveSummary(',
    '__cmcRuntimeMetrics.toolRowState(',
    '__cmcRuntimeMetrics.toolRowSummary(',
    '__cmcRuntimeMetrics.bashNormalSummary(',
    '__cmcRuntimeMetrics.bashSettlementLine(',
    '__cmcRuntimeMetrics.appendPatchFallbackTarget(',
    '__cmcRuntimeMetrics.useToolDetail(',
    '__cmcRuntimeMetrics.crossHarnessStartDetails(',
    '__cmcRuntimeMetrics.renderSubagentChildLinks(',
  ]) {
    assert.ok(source.includes(marker), marker);
  }
  const start = source.indexOf('/* cmc-runtime-metrics */');
  const end = source.indexOf('function classifyTool(', start);
  const metrics = vm.runInNewContext(source.slice(start, end) + '\n__cmcRuntimeMetrics;');
  assert.equal(metrics.toolRowSummary({toolName: 'inspect', titleKey: 'tool.title.generic', variant: 'others',
    argsRaw: '{"taskId":"hidden"}', primarySummary: 'hidden'}), 'inspect');
  assert.equal(metrics.bashSettlementLine({exitLabel: null, state: 'error', normalSummary: 'npm test', errorSummary: 'error'}), null);
  const targets = [];
  metrics.appendPatchFallbackTarget(targets, {complete: key => key === 'path', text: () => 'src/one.ts'}, value => value);
  assert.equal(targets[0].filePath, 'src/one.ts');
  const compact = source.replace(/\s+/g, '');
  for (const title of ['title:filePath,', 'title:path,']) assert.ok(compact.includes(title), title);
  assert.ok(!source.includes('const canonical = tail ==='), '内联工具名映射已由模块取代');
  assert.ok(!source.includes('toolName + " · " + firstLine(output)'), '旧错误行不再拼进折叠摘要');
  // 模块形态上重跑 patch 为无操作且逐字不变（prepare 重跑安全）。
  assert.equal(applyRuntimeMetricsPatch({id: '@deepseek-ai/dsh-client-ui-tool'}, copy), false);
  assert.equal(fs.readFileSync(copy, 'utf8'), source);
});
