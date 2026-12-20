// 桌面密度回归（无头，只读文件断言）：
// 1) 项目列表外层分页「展开其余 N 个项目」按钮已移入 AnimatedRows 末行，
//    不再被 .list flex:1 的空区隔开；默认只显示最近 5 个项目不变。
// 2) 左上品牌块 hover 灰底落在完整点击区（logo 行首子元素，含图标+名称+
//    箭头），子 span 不再单独挂灰底；focus 环与菜单 portal 不变；
//    原生品牌插件的源与已打包 bundle CSS 一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {applyWorkspacePaginationPatch} from './patches/workspace-pagination.mjs';

const here = import.meta.dirname;
const workspaceBundlePath = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-workspace', 'lib', 'client.js');
const brandBundlePath = path.join(here, 'plugins-lib', '@cmc__brand', 'lib', 'client.js');
const workspaceBundle = fs.readFileSync(workspaceBundlePath, 'utf8');
const brandBundle = fs.readFileSync(brandBundlePath, 'utf8');
const hash = (text) => createHash('sha256').update(text).digest('hex');
const count = (text, needle) => text.split(needle).length - 1;

test('展开其余项目按钮已移入 AnimatedRows 末行，列表外不再有同名按钮', () => {
  const defAt = workspaceBundle.indexOf('const cmcWorkspaceOverflow =');
  const childAt = workspaceBundle.indexOf('groupRows, cmcWorkspaceOverflow]');
  assert.ok(defAt >= 0, '应定义列表内展开行变量');
  assert.ok(childAt > defAt, '展开行应作为 AnimatedRows 子项出现在定义之后');
  assert.equal(count(workspaceBundle, '"data-row-key": "workspaces-overflow"'), 1, '展开行 data-row-key 应只出现一次');
  assert.equal(count(workspaceBundle, 'cmcSectionsOpen.projects && hasMoreWorkspaces && (0, react_jsx_runtime.jsx)("button"'), 0,
    '列表外的旧展开按钮应已移除');
  assert.equal(count(workspaceBundle, 'rowKeys.push("workspaces-overflow")'), 1, 'rowKeys 应登记展开行一次');
  assert.ok(workspaceBundle.includes('if (cmcWorkspaceOverflow) rowKeys.push("workspaces-overflow");'));
});

test('默认最近 5 个项目与分区保留：PAGE_SIZE=5 且分区标记在', () => {
  assert.ok(workspaceBundle.includes('const WORKSPACE_PAGE_SIZE = 5;'), '默认只显示最近 5 个项目');
  assert.ok(workspaceBundle.includes('const recentRootGroups ='), '最近项目排序窗口应保留');
  assert.ok(workspaceBundle.includes('"data-cmc-sidebar-section": "recent"'), '最近会话分区应保留');
  assert.ok(workspaceBundle.includes('cmcSectionsOpen.projects'), '项目分区折叠应保留');
  assert.ok(workspaceBundle.includes('"workspaces.more"'), '展开文案键应保留');
});

test('workspace 分页补丁对已打包 bundle 幂等（重跑不重复改）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-ws-density-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const copy = path.join(dir, 'client.js');
  fs.copyFileSync(workspaceBundlePath, copy);
  const before = hash(fs.readFileSync(copy, 'utf8'));
  assert.equal(applyWorkspacePaginationPatch('@deepseek-ai/dsh-client-ui-workspace', copy), false, '已修 bundle 重跑应无变化');
  assert.equal(hash(fs.readFileSync(copy, 'utf8')), before);
});

function brandCssOf(file) {
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(/(?:const|var) CMC_BRAND_CSS = `([\s\S]*?)`[;\n]/);
  assert.ok(m, `${path.basename(file)} 应含 CMC_BRAND_CSS`);
  return m[1];
}

test('品牌由独立插件提供：整块点击区灰底+阴影，子 span 无单独灰底', () => {
  assert.ok(!fs.existsSync(path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-brand-official')));
  const brandTsxCss = brandCssOf(path.join(here, 'plugins-src', '@cmc', 'brand', 'src', 'client.tsx'));
  const bundleCss = brandCssOf(brandBundlePath);
  assert.equal(bundleCss, brandTsxCss, '已打包 bundle CSS 应与插件源码一致');
  for (const cssText of [brandTsxCss, bundleCss]) {
    assert.ok(cssText.includes('div[data-window-drag]:has([data-harness-switcher-trigger])>:first-child:hover{background:rgba(127,127,127,.10);box-shadow:0 1px 5px rgba(0,0,0,.10)}'),
      '整块 hover 灰底与阴影应在');
    assert.ok(!cssText.includes('[data-harness-switcher-trigger]:hover{'), '子触发器不得再单独挂灰底');
    assert.ok(cssText.includes('[data-harness-switcher-trigger]:focus-visible{outline:2px solid rgba(96,165,250,.85);outline-offset:1px}'),
      '键盘 focus 环应保留');
    assert.ok(cssText.includes('transition:box-shadow .12s ease-out,background-color .12s ease-out'), 'hover 过渡应保留');
  }
  assert.ok(brandBundle.includes('createPortal'), '菜单 portal 应保留');
});

test('改动过的两个 bundle 语法可解析', () => {
  for (const file of [workspaceBundlePath, brandBundlePath]) {
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', file], {stdio: 'pipe'}), `${path.basename(path.dirname(file))} 应通过 node --check`);
  }
});
