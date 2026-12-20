// DSH 侧栏分组排序（workspace-pagination.mjs 的 cmcSectionOrder）：
// 默认 projects/active/pinned/recent，标题可拖放、Alt+方向键可调序
// （无上下移动按钮），顺序存本机 localStorage；对已打过分组补丁的 prepared
// bundle 原地升级且幂等，展开状态与分页代码不被动。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyWorkspacePaginationPatch} from './patches/workspace-pagination.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const prepared = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-workspace', 'lib', 'client.js');
const patchSource = fs.readFileSync(path.join(here, 'patches', 'workspace-pagination.mjs'), 'utf8');

const count = (source, needle) => source.split(needle).length - 1;

test('补丁源：默认顺序、本机持久化、拖放、键盘与菜单式上移/下移齐备', () => {
  assert.ok(patchSource.includes('"projects", "active", "pinned", "recent"'), '默认顺序 projects/active/pinned/recent');
  assert.ok(patchSource.includes('localStorage.setItem("cmc.dsh.sidebar-section-order"'), '顺序写本机 localStorage');
  assert.ok(patchSource.includes('const cmcReadSectionOrder = () => {'), '顺序读取抽为 cmcReadSectionOrder（挂载与 seeded 重读共用）');
  assert.ok(patchSource.includes('window.addEventListener("cmc:settings-seeded", onSeeded)'), 'settings 镜像晚播种时重读顺序');
  assert.ok(patchSource.includes('if (!cmcSectionOrderDirtyRef.current) setCmcSectionOrder(cmcReadSectionOrder())'), '本会话已调序时 seeded 重读不覆盖用户顺序');
  assert.ok(patchSource.includes('cmcSectionOrderDirtyRef.current = true;'), '调序即标记 dirty');
  const settingsSource = fs.readFileSync(path.join(here, 'adapter', 'settings.ts'), 'utf8');
  assert.ok(settingsSource.includes("'cmc.dsh.sidebar-section-order',"), '顺序键须进持久化镜像列表（重启/换端口不丢）');
  assert.ok(patchSource.includes('const valid = Array.isArray(saved) ? saved.filter((key) => defaults.includes(key)) : [];'), '旧值规范化：过滤未知分组');
  assert.ok(patchSource.includes('...defaults.filter((key) => !valid.includes(key))'), '缺失分组按默认序补尾');
  for (const marker of ['draggable: true', 'onDragStart', 'onDragOver', 'onDrop', 'onDragEnd', '"data-cmc-section-heading"']) {
    assert.ok(patchSource.includes(marker), `拖放标题：${marker}`);
  }
  assert.ok(patchSource.includes('event.altKey') && patchSource.includes('"ArrowUp"') && patchSource.includes('"ArrowDown"'), '键盘 Alt+↑/↓ 调序');
  assert.ok(!patchSource.includes('"data-cmc-section-move-up": sectionKey') && !patchSource.includes('"data-cmc-section-move-down": sectionKey'), '分组标题不渲染上下移动按钮');
  assert.ok(!patchSource.includes('children: "↑"') && !patchSource.includes('children: "↓"'), '无箭头按钮占位');
  assert.equal(count(patchSource, '"cmc.section.moveUp": "'), 8, '八个语言字典都有 moveUp');
  assert.equal(count(patchSource, '"cmc.section.moveDown": "'), 8, '八个语言字典都有 moveDown');
  for (const key of ['active', 'pinned', 'recent']) {
    assert.ok(patchSource.includes(`style: { order: cmcSectionOrderValue("${key}") }`), `${key} 分组按保存顺序 signed flex order`);
  }
});

test('prepared bundle 副本：补丁可原地升级、幂等且语法合法', {skip: !fs.existsSync(prepared) && 'prepared bundle 不存在（先跑 prepare:dsh）'}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-section-order-'));
  try {
    const file = path.join(dir, 'client.js');
    fs.copyFileSync(prepared, file);
    applyWorkspacePaginationPatch({id: '@deepseek-ai/dsh-client-ui-workspace'}, file);
    const patched = fs.readFileSync(file, 'utf8');
    for (const marker of [
      'cmc.dsh.sidebar-section-order',
      'cmcReadSectionOrder',
      'cmc:settings-seeded',
      'cmcMoveSectionTo',
      'cmcSectionOrderValue',
      '"data-cmc-section-heading"',
      '"cmc.section.moveUp": "上移分组"',
      'style: { order: cmcSectionOrderValue("recent") }',
      // 分组展开/分页既有行为仍在
      'cmc.dsh.sidebar-sections',
      'cmcRecentWindow',
      'cmcWorkspaceOverflow',
    ]) {
      assert.ok(patched.includes(marker), `升级后 bundle 含 ${marker}`);
    }
    assert.ok(!patched.includes('data-cmc-section-move-up') && !patched.includes('data-cmc-section-move-down'), '已打补丁 bundle 升级后无上下移动按钮');
    assert.ok(!patched.includes('children: "↑"') && !patched.includes('children: "↓"'), '升级后 bundle 无箭头按钮占位');
    assert.equal(applyWorkspacePaginationPatch({id: '@deepseek-ai/dsh-client-ui-workspace'}, file), false, '重复应用幂等');
    assert.equal(fs.readFileSync(file, 'utf8'), patched, '幂等不改写');
    const checkFile = path.join(dir, 'client-check.mjs');
    fs.writeFileSync(checkFile, patched);
    execFileSync(process.execPath, ['--check', checkFile], {stdio: 'pipe'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('分组行 props：与 rc1 SessionNodeItem 签名一致，不引用未注入变量（真实运行时崩溃回归）', {skip: !fs.existsSync(prepared) && 'prepared bundle 不存在（先跑 prepare:dsh）'}, () => {
  // rc1 上游改名：renderFactorySlot 成为 SessionTree/SessionNodeItem 的
  // 真实注入 prop，旧 useContextMenuTarget 拆为 useContextMenuOpener +
  // useContextMenu，openSessionMenu 已移除（rc1 作用域内不存在该名）。
  // 分组行速记必须与上游 renderGroup/FlatList 调用点传同一组已注入
  // 标识符；引用不存在的变量曾在真实运行时抛 ReferenceError 并崩掉
  // 整个 sidebar.workspaces 槽位。
  const fixedSeq = 'renderSlot,\nrenderFactorySlot,\nuseContextMenuOpener,\nuseContextMenu,';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-section-row-'));
  try {
    const file = path.join(dir, 'client.js');
    fs.copyFileSync(prepared, file);
    applyWorkspacePaginationPatch({id: '@deepseek-ai/dsh-client-ui-workspace'}, file);
    const patched = fs.readFileSync(file, 'utf8');
    assert.equal(count(patched, 'openSessionMenu'), 0, 'rc1 bundle 不应再含已移除的 openSessionMenu（引用即自由变量）');
    assert.equal(count(patched, 'useContextMenuTarget'), 0, 'rc1 bundle 不应再含已移除的 useContextMenuTarget');
    assert.equal(count(patched, fixedSeq), 1, '分组行应与上游调用点一致传 rc1 的 renderFactorySlot/useContextMenuOpener/useContextMenu');
    assert.ok(patched.includes('renderSlot,renderFactorySlot,useContextMenu,useContextMenuOpener'), '上游调用点应传 rc1 四件套 prop');
    const rowStart = patched.indexOf('const cmcRenderSectionRow');
    const rowEnd = patched.indexOf('}, `${sectionKey}:${node.id}`);', rowStart);
    assert.ok(rowStart >= 0 && rowEnd > rowStart, '补丁后 bundle 应含分组行渲染');
    const rowBlock = patched.slice(rowStart, rowEnd);
    for (const prop of ['node,', 'currentId: current,', 'now,', 'onOpen: open,', 'onRenameRequest: onSessionRenameRequest,', 'renderSlot,', 'renderFactorySlot,', 'useContextMenuOpener,', 'useContextMenu,', 'home,', 'useSessionAccess,']) {
      assert.ok(rowBlock.includes(prop), `分组行应传 ${prop}`);
    }
    assert.ok(!rowBlock.includes('openSessionMenu') && !rowBlock.includes('useContextMenuTarget'), '分组行不得引用 rc1 已移除的 prop');
    const treeStart = patched.indexOf('function SessionTree({');
    const treeEnd = patched.indexOf('}){', treeStart);
    assert.ok(treeStart >= 0 && treeEnd > treeStart, 'SessionTree 签名应存在');
    const treeSignature = patched.slice(treeStart, treeEnd);
    for (const name of ['renderSlot', 'renderFactorySlot', 'useContextMenuOpener', 'useContextMenu', 'home', 'useSessionAccess', 'onSessionRenameRequest']) {
      assert.ok(treeSignature.includes(name), `SessionTree props 应含 ${name}（分组行速记作用域）`);
    }
    assert.ok(treeSignature.includes(',open,'), 'SessionTree props 应含 open（分组行 onOpen: open 的来源）');
    // now/current 不是 SessionTree props 而是其局部量（const now=Date.now()）。
    assert.ok(patched.slice(treeStart, rowStart).includes('const current=') && patched.slice(treeStart, rowStart).includes('const now=Date.now()'), 'SessionTree 局部量 current/now 应存在（分组行 currentId: current 与 now 的来源）');
    for (const name of ['SessionNodeItem', 'SessionTree']) {
      const start = patched.indexOf(`function ${name}({`);
      const end = patched.indexOf('}){', start);
      assert.ok(start >= 0 && end > start, `${name} 签名应存在`);
      const signature = patched.slice(start, end);
      for (const prop of ['renderFactorySlot', 'useContextMenuOpener', 'useContextMenu']) {
        assert.ok(signature.includes(prop), `${name} props 应含 ${prop}`);
      }
      assert.ok(!signature.includes('openSessionMenu') && !signature.includes('useContextMenuTarget'), `${name} props 不应再含已移除的 openSessionMenu/useContextMenuTarget`);
    }
    // 上一轮默认保留：项目按最近排序、默认窗口 5
    assert.ok(patched.includes('const WORKSPACE_PAGE_SIZE = 5;'), '默认只显示最近 5 个项目');
    assert.ok(patched.includes('const recentRootGroups ='), '最近项目排序窗口保留');
    assert.equal(applyWorkspacePaginationPatch({id: '@deepseek-ai/dsh-client-ui-workspace'}, file), false, '重复应用幂等');
    const checkFile = path.join(dir, 'row-check.mjs');
    fs.writeFileSync(checkFile, patched);
    execFileSync(process.execPath, ['--check', checkFile], {stdio: 'pipe'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
  // 新补丁直接发出与上游签名一致的 props（rc1：renderFactorySlot +
  // useContextMenuOpener/useContextMenu，不再传已移除的
  // openSessionMenu/useContextMenuTarget）。
  const rowAt = patchSource.indexOf('const cmcRenderSectionRow');
  assert.ok(rowAt >= 0, '补丁源含分组行渲染');
  const rowBlock = patchSource.slice(rowAt, rowAt + 700);
  assert.ok(rowBlock.includes("'renderFactorySlot,'"), '新发出的分组行传 renderFactorySlot');
  assert.ok(rowBlock.includes("'useContextMenuOpener,'"), '新发出的分组行传 useContextMenuOpener');
  assert.ok(rowBlock.includes("'useContextMenu,'"), '新发出的分组行传 useContextMenu');
  assert.ok(!rowBlock.includes('openSessionMenu') && !rowBlock.includes('useContextMenuTarget'), '新发出的分组行不得传 rc1 已移除的 prop');
});

test('既有展开状态键不被顺序键覆盖', () => {
  assert.ok(patchSource.includes('localStorage.getItem("cmc.dsh.sidebar-sections")'), '展开状态仍读旧键');
  assert.ok(patchSource.includes('localStorage.setItem("cmc.dsh.sidebar-sections", JSON.stringify(next))'), '展开切换仍写旧键');
});
