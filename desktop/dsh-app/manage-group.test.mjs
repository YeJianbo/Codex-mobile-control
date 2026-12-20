// CMC 快捷导航：样式、固定/隐藏/更多状态与菜单持久化在独立 TSX 模块
// plugins-src/@cmc/navigation/src/SidebarNav.tsx；patches/manage-group.mjs
// 只锚定锁定版（source-lock rc1 minified）侧栏 bundle，用 esbuild 把该
// 模块构建成 IIFE 注入侧栏工厂，并调用其 hook/组件、门控原生面板列表。
// 这里验 TSX 源、补丁的锚定/注入形状、临时副本上的原地注入（不跑全局
// 打包）、fork 源 SidebarRoot.tsx 的一致性与七插件触发行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyManageGroupPatch, buildSidebarNavModuleCode } from './patches/manage-group.mjs';

const here = import.meta.dirname;
const sidebarBundle = path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-sidebar', 'lib', 'client.js');
const navTsxPath = path.join(here, 'plugins-src', '@cmc', 'navigation', 'src', 'SidebarNav.tsx');
const PLUGIN_LABELS = [
  ['overview', '管理总览'],
  ['usage', '用量统计'],
  ['model-accounts', '模型账户'],
  ['assistant', 'Bot'],
  ['huddle', '协作台'],
  ['activity', '活动'],
  ['workflow-studio', '工作流'],
];
const NAV_IDS = ['cmc-assistant', 'cmc-huddle', 'cmc-workflow-studio', 'cmc-overview', 'cmc-statistics', 'cmc-model-accounts', 'cmc-activity'];

const count = (source, needle) => source.split(needle).length - 1;
const navTsx = fs.readFileSync(navTsxPath, 'utf8');
const NAV_CSS = navTsx.match(/export const NAV_CSS = `([\s\S]*?)`;/);
assert.ok(NAV_CSS, 'TSX 模块应导出 NAV_CSS');
const extractedNavCss = NAV_CSS[1];

test('TSX 模块：快捷导航标记、常显/固定/更多持久化键、默认三项', () => {
  for (const key of [
    'cmc.dsh.sidebar-nav-visible',
    'cmc.dsh.sidebar-native-more-visible',
    'cmc.dsh.sidebar-fixed-panel-visible',
    'cmc.dsh.sidebar-panels-unpinned',
  ]) assert.ok(navTsx.includes(`'${key}'`), `TSX 模块应定义存储键 ${key}`);
  assert.ok(navTsx.includes("localStorage.setItem(CMC_NAV_VISIBLE_KEY, JSON.stringify(next))"), '勾选变化应写常显集合');
  assert.ok(navTsx.includes("localStorage.setItem(CMC_PANELS_UNPINNED_KEY, serialized)"), '普通 panels unpinned 应回写同一键');
  for (const id of NAV_IDS) assert.ok(navTsx.includes(`'${id}'`), `导航入口应含 ${id}`);
  assert.ok(navTsx.includes("label: 'Bot'") && navTsx.includes("label: '自动化'"), '入口标签应为 Bot/自动化（id 与排序不变）');
  const defaultsAt = navTsx.indexOf('CMC_NAV_DEFAULT_VISIBLE');
  const defaults = navTsx.slice(defaultsAt, navTsx.indexOf(';', defaultsAt));
  for (const id of ['cmc-assistant', 'cmc-huddle', 'cmc-workflow-studio']) {
    assert.ok(defaults.includes(`'${id}'`), `默认常显应含 ${id}`);
  }
  assert.ok(!defaults.includes('cmc-overview'), '默认常显不应含管理总览（其余进浮层）');
  assert.ok(!navTsx.includes('cmc.dsh.manage-open'), '新状态不应再用折叠键');
  assert.ok(navTsx.includes('data-cmc-nav-more-popover'), '应有更多浮层标记');
  assert.ok(navTsx.includes('data-cmc-nav-row'), '应有导航行标记');
  assert.ok(navTsx.includes("renderSlot('sidebar.footer.action', { wide }, { only: entry.id"), '每项应经槽 only 过滤只渲染一份');
  assert.ok(navTsx.includes('data-cmc-nav-missing'), '未注册插件应有 fallback 标记行');
  assert.ok(navTsx.includes('自定义侧边栏'), '浮层应有自定义侧边栏入口');
  assert.ok(navTsx.includes("setAttribute('popover', 'auto')"), '浮层应为原生 popover');
  assert.ok(navTsx.includes('showPopover'), '更多行应通过原生 popover 打开浮层');
  assert.ok(navTsx.includes("window.addEventListener('cmc:settings-seeded', onSeeded)"), '镜像晚播种应经 seeded 事件重读 unpinned');
  assert.ok(navTsx.includes('if (!unpinnedRestored) return'), '回写应被还原门挡住（初始空数组不覆盖）');
  assert.ok(navTsx.includes('serialized === unpinnedPersistedRef.current'), '回写应与已还原值比对后才写');
  assert.ok(navTsx.includes('useLayoutEffect('), 'unpinned 还原应在布局效应中进行（首帧绘制前，无闪烞）');
  assert.ok(navTsx.includes("id === FIXED_PANEL_ID ? nav.fixedPanelVisible : !unpinned.includes(id)"), '自定义应按 fixed 单独/panels unpinned 反映显隐');
  assert.ok(navTsx.includes('nav.setPinned(id, event.currentTarget.checked)'), '普通原生 panels 勾选应复用 setPinned');
  assert.ok(navTsx.includes('nav.setFixedPanelVisible(event.currentTarget.checked)'), 'fixed 勾选应走单独 setter（不调用上游 setPinned）');
  assert.ok(navTsx.includes('checked={nav.nativeMoreVisible}'), '自定义应列原生更多开关');
  assert.ok(navTsx.includes('nav.setNativeMoreVisible(event.currentTarget.checked)'), '原生更多勾选应写独立键 setter');
  assert.ok(navTsx.includes('id === FIXED_PANEL_ID ? !nav.fixedPanelVisible : !nav.nativeMoreVisible && unpinned.includes(id)'), '浮层直开行应按 fixed 隐藏恒列/其它在原生更多关闭且已隐藏时列');
  assert.ok(navTsx.includes('openPanel(id)'), '直开行应复用 openPanel 只打开不固定');
  assert.ok(navTsx.includes('event.detail === 0') && navTsx.includes("el.querySelector<HTMLInputElement>('input')?.focus"), '键盘打开二级浮层应落焦首个勾选项');
});

test('NAV_CSS（TSX 源）：面板行几何、窄栏、浮层定位与未注册行隐藏', () => {
  for (const marker of [
    'div:has(>[data-cmc-nav]){grid-template-rows:8px max-content max-content max-content}',
    '[data-cmc-nav]{grid-area:3/2;display:flex;flex-direction:column',
    '[data-cmc-nav-panel-row]{display:flex;', '[data-cmc-nav-panel-row]:hover', '[data-cmc-nav-panel-row]:focus-visible', '[data-cmc-nav-panel-row]>span',
    '[data-cmc-nav-row]{position:relative',
    'min-height:36px', 'line-height:22px', 'var(--dsw-alias-interactive-bg-hover)',
    ':focus-visible', '[data-cmc-nav-icon]{position:absolute',
    '[data-cmc-nav-row]:has(>[data-slot] [data-cmc-nav-missing]){display:none}',
    '[data-cmc-nav-more-popover]{', 'position-area:block-end span-inline-end',
    'position-try-fallbacks:flip-inline',
    'max-height:max(160px,calc(100dvh - anchor(bottom) - 8px))', 'overflow-y:auto',
    '@supports not (position-area:block-end)',
    '[data-cmc-nav-rail]>[data-cmc-nav-row]{width:36px;height:36px',
    '[data-cmc-nav-rail]>[data-cmc-nav-row]>[data-slot] button',
    'min-height:36px!important',
    'padding:7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px)) 7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px) + 16px + var(--dsh-sidebar-label-gap,6px))!important',
    'border:none!important', 'font:inherit!important', 'line-height:22px!important',
    'background-color:var(--dsw-alias-interactive-bg-hover)!important',
    'padding:0!important', 'font-size:0!important', 'overflow:hidden!important',
    '[data-window-drag]>:is(button,span)>span{', 'gap:6px!important',
    '[data-window-drag]>:is(button,span)>span>span:first-child :is(svg,img){width:20px!important;height:20px!important}',
    '[data-window-drag]>:is(button,span)>span>span:last-child{font-size:15px!important;font-weight:500!important',
    '[data-sidebar-toggle]>span:first-child :is(svg,img){width:20px!important;height:20px!important}',
    '[data-cmc-nav-customize-popover]{', 'position-area:right;align-self:anchor-center;margin-inline:12px', 'position-try-fallbacks:flip-inline',
    'max-height:calc(100dvh - 32px)',
    '[data-cmc-nav-customize-toggle][aria-expanded="true"]',
  ]) assert.ok(extractedNavCss.includes(marker), `NAV_CSS 应含标记 ${marker}`);
  assert.ok(!extractedNavCss.includes('flip-block'), '浮层不得 flip-block 向上翻盖新会话与面板列表');
});

test('补丁源：仅锚定锁定版侧栏、esbuild IIFE 注入工厂内、无全局/无第二 owner、无历史兼容矩阵', () => {
  const patch = fs.readFileSync(path.join(here, 'patches', 'manage-group.mjs'), 'utf8');
  assert.ok(patch.includes("buildSync"), '补丁应以 esbuild buildSync 构建 TSX 模块');
  assert.ok(patch.includes("format: 'cjs'"), '模块产物应为 CJS（工厂内以 IIFE 包裹）');
  assert.ok(patch.includes("external: ['react', 'react-dom', 'react/jsx-runtime']"), 'external 应只用已有 react/react-dom/react/jsx-runtime');
  assert.ok(patch.includes("NAV_MODULE_NAME = 'cmcSidebarNavModule'"), '模块绑定名应为工厂作用域的 cmcSidebarNavModule');
  assert.ok(patch.includes('= (() => {'), '模块应以工厂内 IIFE 绑定注入（非全局）');
  assert.ok(patch.includes('function SidebarRoot({'), '补丁应锚定锁定版 SidebarRoot');
  assert.ok(patch.includes('const[copiedToast,setCopiedToast]=(0,react.useState)(null);'), '补丁应锚定锁定版状态锚点并调用 hook');
  assert.ok(patch.includes('cmcSidebarNavModule.useCmcSidebarNav({unpinned,setPinned})') || patch.includes('useCmcSidebarNav({unpinned,setPinned})'), 'SidebarRoot 应调用模块 hook');
  assert.ok(patch.includes('regionArea'), '补丁应锚定工作区区域并渲染模块组件');
  assert.ok(patch.includes('footArea') && patch.includes('sidebar.settings'), '补丁应只清页脚 footer.action、保留设置');
  assert.ok(patch.includes('cmcNav.fixedPanelVisible') && patch.includes('cmcNav.nativeMoreVisible'), '原生面板门应读 hook 的显隐状态');
  assert.ok(patch.includes('cmcNav.setFixedPanelVisible(pinned)'), '原生更多固定回应应路由 fixed 到单独 setter');
  assert.ok(!patch.includes('__ModuleLoader__'), '补丁不应新建 ModuleLoader owner（模块只注入侧栏工厂）');
  assert.ok(!/window\.[A-Za-z_$][\w$]*\s*=/.test(patch), '补丁不应向 window 写全局');
  for (const legacy of ['LEGACY', 'BEFORE_', 'PREVIOUS_', 'withRc1Primitives', 'cmc.dsh.manage-open', 'data-cmc-manage-group', 'MANAGE_GROUP_OLD']) {
    assert.ok(!patch.includes(legacy), `补丁不应保留历史兼容矩阵中的 ${legacy}`);
  }
  // 构建产物：保留全部存储键与标记，external 只经允许的 react 入口。
  const built = buildSidebarNavModuleCode();
  for (const key of ['cmc.dsh.sidebar-nav-visible', 'cmc.dsh.sidebar-native-more-visible', 'cmc.dsh.sidebar-fixed-panel-visible', 'cmc.dsh.sidebar-panels-unpinned']) {
    assert.ok(built.includes(key), `构建产物应含存储键 ${key}`);
  }
  assert.ok(built.includes('useCmcSidebarNav') && built.includes('CmcSidebarNav'), '构建产物应含 hook 与组件');
  assert.ok(built.includes('grid-area:3/2') && built.includes('data-cmc-nav-more-popover'), '构建产物应含导航样式与浮层标记');
  const requires = [...new Set([...built.matchAll(/require\("([^"]+)"\)/g)].map(m => m[1]))];
  assert.deepEqual(requires.sort(), ['react', 'react/jsx-runtime'], '构建产物 external 只应 require react 与 react/jsx-runtime');
  assert.ok(!/window\.[A-Za-z_$][\w$]*\s*=/.test(built), '构建产物不应向 window 写全局');
});

// 锁定版 rc1 形状的合成副本：只携带补丁所需的 minified 锚点（真实 bundle
// 由 prepare:dsh 从锁定包生成，这里在临时目录内验证注入，不跑全局打包）。
const PRISTINE_FIXTURE = [
  'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-sidebar`,factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});let react_jsx_runtime=require("react/jsx-runtime");let _deepseek_ai_dsh_client_ui_primitives_client=require("@deepseek-ai/dsh-client-ui-primitives/client");let react=require("react");const SidebarRoot_module_css_default={regionArea:`r`,footArea:`f`,settingsArea:`s`,footerActions:`fa`,panelList:`pl`};function PanelMoreMenu(){return null}function SidebarRoot({panels,unpinned,setPinned,t,renderSlot,renderFactorySlot}){const activePanelId=`plugins`;const hasEntryActions=true;const wide=true;const openPanel=id=>{};const[copiedToast,setCopiedToast]=(0,react.useState)(null);const filtered=panels.filter(({id})=>id===`plugins`||!hasEntryActions||!unpinned.includes(id));const rowProps={canUnpin:hasEntryActions&&id!==`plugins`};const more=hasEntryActions&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{entries:panels.filter(({id})=>id!==`plugins`).map(({id,label})=>({id,label,pinned:!unpinned.includes(id),active:id===activePanelId})),onOpen:openPanel,onPinnedChange:setPinned});const navGate=panels.length>0&&(0,react_jsx_runtime.jsxs)(`nav`,{className:SidebarRoot_module_css_default.panelList,children:[filtered,more]});const region=[(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.regionArea,children:renderSlot(`sidebar.workspaces`,{wide})})];const foot=(0,react_jsx_runtime.jsxs)(`div`,{className:SidebarRoot_module_css_default.footArea,children:[(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.footerActions,children:renderSlot(`sidebar.footer.action`,{wide})}),(0,react_jsx_runtime.jsx)(`div`,{className:SidebarRoot_module_css_default.settingsArea,children:renderSlot(`sidebar.settings`,{wide})})]});return[navGate,region,foot]}return{SidebarRoot}}});',
  '',
].join('\n');

test('临时副本：锁定版形状原地注入模块/hook/组件与三道门、幂等且语法合法', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-manage-group-'));
  try {
    const file = path.join(dir, 'client.js');
    fs.writeFileSync(file, PRISTINE_FIXTURE);
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    assert.equal(applyManageGroupPatch({ id: '@deepseek-ai/dsh-client-ui-sidebar' }, file), true, '锁定版形状应注入');
    const patched = fs.readFileSync(file, 'utf8');
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    assert.ok(patched.includes('const cmcSidebarNavModule ='), '工厂内应注入模块 IIFE 绑定');
    assert.ok(patched.indexOf('const cmcSidebarNavModule =') < patched.indexOf('function SidebarRoot({'), '模块应注入 SidebarRoot 之前（工厂作用域只执行一次）');
    assert.ok(patched.includes('const cmcNav=cmcSidebarNavModule.useCmcSidebarNav({unpinned,setPinned});'), 'SidebarRoot 应调用模块 hook');
    assert.ok(patched.includes('cmcSidebarNavModule.CmcSidebarNav,{wide,nav:cmcNav,panels,unpinned,activePanelId,openPanel'), '工作区前应渲染模块组件并传入原有回调');
    assert.ok(patched.indexOf('cmcSidebarNavModule.CmcSidebarNav') < patched.indexOf('renderSlot(`sidebar.workspaces`'), '快捷导航应在工作区之前');
    assert.ok(patched.includes('panels.some(({id})=>id===`plugins`?cmcNav.fixedPanelVisible:!unpinned.includes(id))'), '原生行全关时 nav 门应检查显隐状态');
    assert.ok(patched.includes('panels.filter(({id})=>id===`plugins`?cmcNav.fixedPanelVisible:!unpinned.includes(id))'), '主列表 fixed 应走单独显隐');
    assert.ok(patched.includes('hasEntryActions&&cmcNav.nativeMoreVisible&&(0,react_jsx_runtime.jsx)(PanelMoreMenu,{'), '原生更多应受显隐门控制');
    assert.ok(patched.includes('canUnpin:hasEntryActions&&cmcNav.nativeMoreVisible&&id!==`plugins`'), '取消固定按钮应只在原生更多可见时渲染');
    assert.ok(patched.includes('cmcNav.setFixedPanelVisible(pinned)'), '原生更多固定回应应路由 fixed 到单独 setter');
    assert.equal(count(patched, 'renderSlot(`sidebar.footer.action`'), 0, '页脚不应再横排渲染 footer.action');
    assert.equal(count(patched, 'renderSlot("sidebar.footer.action"'), 1, 'footer.action 应只在模块组件内按项渲染一处');
    assert.ok(patched.includes('label: "Bot"') || patched.includes('"cmc-assistant"'), '注入模块应含快捷导航入口');
    assert.equal(applyManageGroupPatch({ id: '@deepseek-ai/dsh-client-ui-sidebar' }, file), false, '重复应用应幂等跳过');
    assert.equal(fs.readFileSync(file, 'utf8'), patched, '幂等不改写');
    assert.equal(applyManageGroupPatch({ id: '@other/module' }, file), false, '其它模块不动');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真实已安装 sidebar bundle（新补丁格式时才校验，旧格式待下次 prepare）', { skip: !fs.existsSync(sidebarBundle) && 'prepared bundle 不存在（先跑 prepare:dsh）' }, (t) => {
  const bundle = fs.readFileSync(sidebarBundle, 'utf8');
  if (!bundle.includes('const cmcSidebarNavModule =')) {
    t.skip('plugins-lib 仍是上一版补丁格式；重新运行 prepare:dsh 后按新格式校验');
    return;
  }
  assert.ok(bundle.includes('"data-cmc-nav": true') || bundle.includes('data-cmc-nav'), 'plugins-lib sidebar bundle 应含快捷导航');
  assert.ok(bundle.includes('data-cmc-nav-more-popover'), 'plugins-lib sidebar bundle 应含更多浮层');
  assert.ok(bundle.includes('cmc.dsh.sidebar-nav-visible'), 'plugins-lib sidebar bundle 应含常显集合键');
  assert.ok(bundle.includes('cmc.dsh.sidebar-native-more-visible'), 'plugins-lib sidebar bundle 应含原生更多独立键');
  assert.ok(bundle.includes('cmc.dsh.sidebar-fixed-panel-visible'), 'plugins-lib sidebar bundle 应含 fixed 单独键');
  assert.ok(bundle.includes('cmc.dsh.sidebar-panels-unpinned'), 'plugins-lib sidebar bundle 应含 unpinned 持久化键');
  assert.ok(bundle.includes('useCmcSidebarNav({unpinned,setPinned})'), 'plugins-lib sidebar bundle 应调用模块 hook');
  assert.ok(bundle.includes('cmcNav.setFixedPanelVisible(pinned)'), 'plugins-lib sidebar bundle 原生更多固定回应应路由 fixed');
  assert.ok(bundle.includes('label: "Bot"'), '已同步的 sidebar bundle 左栏标签应为 Bot');
  assert.ok(bundle.includes('更多工具'), '已同步的 sidebar bundle 第二入口应为更多工具');
  assert.ok(bundle.includes('[data-cmc-nav]{grid-area:3/2;'), '已同步 bundle 快捷导航应落在滚动区第3行第2列');
  assert.ok(!bundle.includes('flip-block'), '已同步 bundle 浮层不应向上翻盖新会话');
  assert.ok(!bundle.includes('data-cmc-manage-group'), 'plugins-lib sidebar bundle 不应再含折叠组');
  assert.ok(!bundle.includes('cmc.dsh.manage-open'), 'plugins-lib sidebar bundle 不应再含折叠状态键');
  assert.ok(!bundle.includes('const cmcNavEntries ='), 'plugins-lib sidebar bundle 不应再含内联旧状态块');
  assert.equal(count(bundle, 'renderSlot(`sidebar.footer.action`'), 0, '已同步 bundle 页脚不应再横排渲染 footer.action');
  assert.equal(count(bundle, 'renderSlot("sidebar.footer.action"'), 1, '已同步 bundle footer.action 应只在模块组件内按项渲染一处');
});

test('fork 源 SidebarRoot.tsx：快捷导航在工作区前、页脚仅设置、常显键一致', () => {
  const source = fs.readFileSync(path.join(here, 'patches', 'SidebarRoot.tsx'), 'utf8');
  const navAt = source.indexOf('data-cmc-nav-more-popover');
  const workspacesAt = source.indexOf("renderSlot('sidebar.workspaces'");
  assert.ok(navAt > 0 && workspacesAt > navAt, 'fork 源快捷导航应在工作区前');
  assert.ok(source.includes("const CMC_NAV_VISIBLE_KEY = 'cmc.dsh.sidebar-nav-visible'"), 'fork 源应有常显集合键');
  assert.ok(source.includes('localStorage.getItem(CMC_NAV_VISIBLE_KEY)'), 'fork 源应读常显集合');
  assert.ok(source.includes("localStorage.setItem(CMC_NAV_VISIBLE_KEY, JSON.stringify(next))"), 'fork 源勾选应写常显集合');
  assert.ok(source.includes("const CMC_NATIVE_MORE_VISIBLE_KEY = 'cmc.dsh.sidebar-native-more-visible'"), 'fork 源应有原生更多独立键');
  assert.ok(source.includes("localStorage.getItem(CMC_NATIVE_MORE_VISIBLE_KEY) !== '0'"), 'fork 源应读原生更多独立键（默认显）');
  assert.ok(source.includes("localStorage.setItem(CMC_NATIVE_MORE_VISIBLE_KEY, visible ? '1' : '0')"), 'fork 源原生更多勾选应写独立键');
  assert.ok(source.includes('checked={id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)}'), 'fork 源自定义应按 fixed 单独/panels unpinned 反映显隐');
  assert.ok(source.includes('setPinned(id, event.currentTarget.checked)'), 'fork 源普通原生 panels 应复用 setPinned');
  assert.ok(source.includes("const CMC_FIXED_PANEL_VISIBLE_KEY = 'cmc.dsh.sidebar-fixed-panel-visible'"), 'fork 源应有 fixed 插件面板单独键');
  assert.ok(source.includes("localStorage.getItem(CMC_FIXED_PANEL_VISIBLE_KEY) !== '0'"), 'fork 源应读 fixed 单独键（默认显）');
  assert.ok(source.includes("localStorage.setItem(CMC_FIXED_PANEL_VISIBLE_KEY, visible ? '1' : '0')"), 'fork 源 fixed 勾选应写单独键');
  assert.ok(source.includes('setCmcFixedPanelVisibility(event.currentTarget.checked)'), 'fork 源 fixed 勾选应走单独 setter（不调用上游 setPinned）');
  assert.ok(source.includes('panels.map(({ id, label })'), 'fork 源自定义应列全部原生 panels（含 fixed 插件面板）');
  assert.ok(source.includes('checked={cmcNativeMoreVisible}'), 'fork 源自定义应列原生更多开关');
  assert.ok(source.includes('setCmcNativeMoreVisibility(event.currentTarget.checked)'), 'fork 源原生更多勾选应走独立 setter');
  assert.ok(source.includes("t('panels.more')"), 'fork 源原生更多勾选项应使用原生更多标签');
  assert.ok(source.includes('hasEntryActions && cmcNativeMoreVisible && ('), 'fork 源原生更多启动行应受显隐门控制');
  assert.ok(source.includes('pinned: id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)'), 'fork 源原生更多 entries 应列含 fixed（隐藏时 pinned=false 可打开）');
  assert.ok(source.includes('const openPanel = (id: string): void => {') && source.includes('onOpen={openPanel}'), 'fork 源应抽出 openPanel 供原生更多与浮层直开行复用同一激活逻辑');
  assert.ok(source.includes('data-cmc-nav-panel-row') && source.includes('id === FIXED_PANEL_ID ? !cmcFixedPanelVisible : !cmcNativeMoreVisible && unpinned.includes(id)'), 'fork 源浮层应含原生面板直开行（fixed 隐藏恒列、其它面板原生更多关闭时列）');
  assert.ok(source.includes('setCmcFixedPanelVisibility(pinned)'), 'fork 源原生更多固定回应应路由 fixed 到单独 setter');
  assert.ok(source.includes('id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)'), 'fork 源主列 fixed 应走单独显隐、其余按 unpinned 隐藏');
  assert.ok(source.includes('panels.some(({ id }) => id === FIXED_PANEL_ID ? cmcFixedPanelVisible : !unpinned.includes(id)) || (hasEntryActions && cmcNativeMoreVisible)'), 'fork 源原生行全关时 panelList nav 应不渲染（不留 margin 空白）');
  assert.ok(!source.includes('!hasEntryActions || !unpinned.includes(id)'), 'fork 源不应再以无 entry actions 为由忽略 unpinned（自定义列表已提供恢复路径）');
  assert.ok(source.includes('canUnpin={hasEntryActions && cmcNativeMoreVisible && id !== FIXED_PANEL_ID}'), 'fork 源取消固定按钮应只在原生更多可见时渲染');
  assert.ok(source.includes("const CMC_PANELS_UNPINNED_KEY = 'cmc.dsh.sidebar-panels-unpinned'"), 'fork 源应有普通 panels unpinned 持久化键');
  assert.ok(source.includes('localStorage.getItem(CMC_PANELS_UNPINNED_KEY)'), 'fork 源启动应读 unpinned 键');
  assert.ok(source.includes('localStorage.setItem(CMC_PANELS_UNPINNED_KEY, serialized)'), 'fork 源切换应回写 unpinned 键');
  assert.ok(source.includes('for (const id of ids) setPinned(id, false)'), 'fork 源应把持久化隐藏 ID 还原到原生 setPinned');
  assert.ok(source.includes('useLayoutEffect(() => {'), 'fork 源还原应在布局效应中进行（首帧绘制前，无闪烞）');
  assert.ok(source.includes("window.addEventListener('cmc:settings-seeded', onSeeded)"), 'fork 源镜像晚播种应经 seeded 事件重读');
  assert.ok(source.includes('if (!cmcUnpinnedRestored) return'), 'fork 源回写应被还原门挡住（初始空数组不覆盖）');
  assert.ok(source.includes('serialized === cmcUnpinnedPersistedRef.current'), 'fork 源回写应与已还原值比对后才写');
  assert.ok(source.includes('}, [unpinned, cmcUnpinnedRestored])'), 'fork 源回写应观察 unpinned 每次变化（任一入口同步）');
  assert.ok(!source.includes('cmcManageOpen'), 'fork 源不应再留折叠组状态');
  assert.ok(!source.includes('cmc.dsh.manage-open'), 'fork 源不应再用折叠键');
  assert.ok(!source.includes('<details'), 'fork 源不应再用 details 折叠组');
  assert.ok(source.includes("setAttribute('popover', 'auto')"), 'fork 源浮层应为原生 popover');
  assert.ok(source.includes('showPopover'), 'fork 源应通过原生 popover 打开浮层');
  assert.ok(source.includes('自定义侧边栏'), 'fork 源浮层应有自定义侧边栏');
  assert.ok(source.includes('data-cmc-nav-customize-popover') && source.includes("setAttribute('popover', 'auto')") && source.includes('positionAnchor: cmcNavCustomizeAnchorName'), 'fork 源自定义应为右侧二级 ?? auto popover');
  assert.ok(source.includes('closeCmcNavCustomize') && source.includes("document.addEventListener('pointerdown', onPointerDown, true)") && source.includes("event.key !== 'Escape'"), 'fork 源二级浮层应支持点外侧/Esc 收起');
  assert.ok(!source.includes('cmcNavCustomizeOpen && ('), 'fork 源不应再内联展开自定义勾选区');
  assert.ok(source.includes('data-cmc-nav-rail'), 'fork 源应支持窄栏图标行');
  assert.ok(source.includes('data-cmc-nav-missing'), 'fork 源应有未注册行标记');
  assert.ok(source.includes('更多工具'), 'fork 源第二入口应改名为更多工具');
  assert.ok(!source.includes('aria-label="更多"'), 'fork 源不应再以裸更多命名第二入口');
  assert.ok(source.includes('min-height:36px!important'), 'fork 源行按钮应以 !important 覆盖插件内联样式');
  const footAt = source.indexOf("renderSlot('sidebar.settings'");
  const footSlice = source.slice(source.lastIndexOf('footArea'));
  assert.ok(!footSlice.includes('sidebar.footer.action'), 'fork 源页脚不应再含 footer.action');
  assert.ok(footAt > workspacesAt, 'fork 源设置仍在页脚渲染');
  assert.equal(count(source, "renderSlot('sidebar.footer.action', { wide }, { only: entry.id"), 1, 'fork 源 footer.action 只按项渲染一处入口');
  for (const label of ['Bot', '协作台', '自动化', '管理总览', '用量统计', '模型账户', '活动']) {
    assert.ok(source.includes(`label: '${label}'`), `fork 源应含入口「${label}」`);
  }
  const tsxCss = source.match(/<style>\{`([\s\S]*?)`\}<\/style>/)?.[1];
  assert.equal(tsxCss, extractedNavCss, 'fork 源 <style> 应与 TSX 模块 NAV_CSS 逐字一致');
});

test('七插件触发行均为整行单行样式，且已安装副本与源一致', () => {
  for (const [name, label] of PLUGIN_LABELS) {
    const srcDir = path.join(here, 'plugins-src', '@cmc', name);
    const tsxPath = path.join(srcDir, 'src', 'client.tsx');
    const source = fs.existsSync(tsxPath)
      ? fs.readdirSync(path.dirname(tsxPath)).filter(file => /\.tsx?$/.test(file))
          .map(file => fs.readFileSync(path.join(srcDir, 'src', file), 'utf8')).join('\n')
      : fs.readFileSync(path.join(srcDir, 'lib', 'client.js'), 'utf8');
    assert.ok(source.includes(label), `${name} 应含入口标签「${label}」`);
    assert.ok(source.includes("width: '100%'") || source.includes('width: "100%"'), `${name} 触发行应整行`);
    assert.ok(source.includes("whiteSpace: 'nowrap'") || source.includes('whiteSpace: "nowrap"'), `${name} 触发行应不换行`);
    assert.ok(source.includes('sidebar.footer.action'), `${name} 应仍注册现有 footer.action 槽`);
    const srcLib = fs.readFileSync(path.join(srcDir, 'lib', 'client.js'), 'utf8');
    assert.equal(count(srcLib, 'whiteSpace:'), count(srcLib, 'whiteSpace:'), `${name} bundle 可读`);
    const installedPath = path.join(here, 'plugins-lib', `@cmc__${name}`, 'lib', 'client.js');
    if (fs.existsSync(installedPath)) {
      assert.equal(fs.readFileSync(installedPath, 'utf8'), srcLib, `${name} 已安装副本应与源 bundle 一致`);
    }
  }
});
