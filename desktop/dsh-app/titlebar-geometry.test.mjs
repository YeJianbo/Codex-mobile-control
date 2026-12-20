// 桌面标题栏几何回归：Windows Electron 壳的自定义标题栏
// （desktop/main.js TITLEBAR_HEIGHT + desktop/assets/titlebar.css）
// 与 DSH 侧栏 logo 行（品牌切换器所在行）的像素对齐。
// 桌面模式下 html 不带 data-windows-titlebar（本壳从不设置），DSH 帧的
// windows-titlebar 预留区不生效，走 titlebar.css 的 fallback：
// #root padding-top = 栏高，logo 行由注入样式控制高度并居中。
// 本测试只读文件做级联与像素算术断言，不连窗口、不启浏览器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const desktop = path.join(here, '..');
const mainJs = fs.readFileSync(path.join(desktop, 'main.js'), 'utf8');
const titlebarCssRaw = fs.readFileSync(path.join(desktop, 'assets', 'titlebar.css'), 'utf8');
const titlebarJs = fs.readFileSync(path.join(desktop, 'assets', 'titlebar.js'), 'utf8');
const sidebarBundle = fs.readFileSync(
  path.join(here, 'plugins-lib', '@deepseek-ai__dsh-client-ui-sidebar', 'lib', 'client.js'), 'utf8');
const brandBundle = fs.readFileSync(
  path.join(here, 'plugins-lib', '@cmc__brand', 'lib', 'client.js'), 'utf8');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const css = stripComments(titlebarCssRaw);

// 极简规则解析：titlebar.css 无嵌套规则（无 @media），按 {selector}{body} 切分。
function rulesOf(text) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text)) !== null) rules.push({selector: m[1].trim(), body: m[2]});
  return rules;
}
const rules = rulesOf(css);
const ruleBySelector = (sel) => rules.find((r) => r.selector === sel);
const px = (body, prop) => {
  const m = body.match(new RegExp(`${prop}\\s*:\\s*(\\d+)px`));
  return m ? Number(m[1]) : null;
};
// 简化特异性：数元素选择器与 class/属性/伪类（含 :has 与其参数）。
function specificity(selector) {
  const noHasArg = selector.replace(/:has\([^)]*\)/g, ':has');
  const classLevel = (noHasArg.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) || []).length
    + ((selector.match(/:has\(\[[^\]]+\]\)/g) || []).length);
  const elementLevel = (noHasArg.match(/(^|[\s>+~])([a-zA-Z][\w-]*)/g) || []).length;
  return [0, classLevel, elementLevel];
}
const cmpSpec = (a, b) => {
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
  return 0;
};

test('标题栏三处高度一致：主进程 overlay = 栏 CSS = #root fallback 预留', () => {
  const m = mainJs.match(/const TITLEBAR_HEIGHT = (\d+);/);
  assert.ok(m, 'main.js 应定义 TITLEBAR_HEIGHT');
  const overlayHeight = Number(m[1]);
  assert.equal(overlayHeight, 32);
  const bar = ruleBySelector('#cmc-titlebar');
  assert.ok(bar, 'titlebar.css 应有 #cmc-titlebar 规则');
  assert.equal(px(bar.body, 'height'), overlayHeight, '自定义标题栏高度应等于 overlay 高度');
  const fallback = rules.find((r) => r.selector.includes(':not([data-windows-titlebar]) #root'));
  assert.ok(fallback, '应有桌面 fallback 预留规则');
  assert.equal(px(fallback.body, 'padding-top'), overlayHeight, '#root 预留应等于栏高，菜单行不被页面盖住');
  // 原生 overlay 按钮区右侧预留仍在，栏内容不与最小化/最大化/关闭重叠。
  assert.match(bar.body, /padding:\s*0 140px 0 12px/, '右侧 140px 仍留给原生窗口按钮');
});

test('logo 行在紧凑的 40px 区域内垂直居中', () => {
  const rule = rules.find((r) => r.selector.includes('div[data-window-drag]:has([data-harness-switcher-trigger])'));
  assert.ok(rule, '应有针对品牌切换器所在 logo 行的桌面覆盖规则');
  assert.ok(rule.selector.startsWith('html.cmc-desktop-titlebar'), '覆盖只在桌面壳作用域内（浏览器无此 class）');
  assert.equal(px(rule.body, 'height'), 40);
  assert.equal(px(rule.body, 'padding-block'), 2);
  assert.match(rule.body, /align-items:\s*center/);
});

test('覆盖规则特异性高于品牌 CSS 与 DSH 默认，注入顺序无关', () => {
  const override = 'html.cmc-desktop-titlebar div[data-window-drag]:has([data-harness-switcher-trigger])';
  const brand = 'div[data-window-drag]:has([data-harness-switcher])';
  assert.ok(cmpSpec(specificity(override), specificity(brand)) > 0,
    `覆盖规则应胜过品牌 CSS 规则: ${specificity(override)} vs ${specificity(brand)}`);
  assert.ok(brandBundle.includes('div[data-window-drag]:has([data-harness-switcher]){height:52px;padding-top:4px}'),
    '品牌 CSS 原规则应在已打包品牌插件中（52px 行高）');
});

test('logo 与标题栏之间保留紧凑留白', () => {
  // DSH 侧栏根块向 padding（非 windows-titlebar 分支，桌面壳实际走这条）。
  const rootPad = sidebarBundle.match(/padding:(\d+)px var\(--dsh-sidebar-inline-padding\)/);
  assert.ok(rootPad, '应能从打包 sidebar CSS 提取根 padding-top');
  const rootPadTop = Number(rootPad[1]);
  const identity = sidebarBundle.match(/brandIdentity\{[^}]*height:(\d+)px/);
  assert.ok(identity, '应能提取品牌标识高度');
  const brandHeight = Number(identity[1]);
  // 旧几何：品牌 CSS 52px 行 + padding-top 4 + 内容居中。
  const brandRule = brandBundle.match(/div\[data-window-drag\]:has\(\[data-harness-switcher\]\)\{height:(\d+)px;padding-top:(\d+)px\}/);
  assert.ok(brandRule, '应能提取旧品牌行高规则');
  const oldGap = rootPadTop + Number(brandRule[2]) + (Number(brandRule[1]) - Number(brandRule[2]) - brandHeight) / 2;
  const newGap = rootPadTop + (40 - brandHeight) / 2;
  assert.equal(oldGap, 22, `旧空白应为 22px，实测推算 ${oldGap}px`);
  assert.equal(newGap, 14);
  assert.ok(newGap < oldGap);
  assert.ok(40 - 2 * 2 >= Math.max(brandHeight, 28));
});

test('仅桌面作用域：页面规则全在 html.cmc-desktop-titlebar 下，浏览器不受影响', () => {
  assert.ok(titlebarJs.includes("classList.add('cmc-desktop-titlebar')"), '桌面脚本应加作用域 class');
  const inject = mainJs.slice(mainJs.indexOf('function injectDesktopTitlebar()'), mainJs.indexOf('function popupWindowMenu'));
  assert.ok(inject.includes('isDesktopTitlebar()'), '注入入口应受 win32 门控');
  assert.ok(mainJs.includes('process.platform === \'win32\''), '仅 Windows 桌面创建标题栏 overlay');
  for (const rule of rules) {
    if (rule.selector.includes('#cmc-titlebar')) continue; // 只存在于注入页面的栏自身
    assert.ok(rule.selector.includes('html.cmc-desktop-titlebar'),
      `页面规则必须带桌面作用域，浏览器预览不命中: ${rule.selector}`);
  }
});

test('Harness 选择器点击与 hover 阴影不丢：菜单走 portal，灰底在整块点击区，focus 保留', () => {
  // 菜单经 createPortal 挂出，logo 行 overflow:hidden 与行高缩短不会裁剪菜单。
  assert.ok(brandBundle.includes('data-harness-switcher-menu'), '打包品牌插件应含切换器菜单');
  assert.ok(brandBundle.includes('createPortal'), '切换器菜单应经 portal 渲染');
  assert.ok(brandBundle.includes('data-harness-switcher-trigger'), '切换器触发器标记应在');
  // hover 灰底 + 阴影落在完整品牌块（logo 行首子元素）而非仅子 span 触发器。
  assert.ok(brandBundle.includes('div[data-window-drag]:has([data-harness-switcher-trigger])>:first-child:hover{background:rgba(127,127,127,.10);box-shadow:0 1px 5px rgba(0,0,0,.10)}'),
    '整块 hover 灰底与阴影应保留');
  assert.ok(!brandBundle.includes('[data-harness-switcher-trigger]:hover{'), '子触发器不再单独挂灰底');
  assert.ok(brandBundle.includes('[data-harness-switcher-trigger]:focus-visible'), '键盘 focus 环应保留');
  const rule = rules.find((r) => r.selector.includes('div[data-window-drag]:has([data-harness-switcher-trigger])'));
  assert.ok(!/overflow|box-shadow|display\s*:\s*none/.test(rule.body), '覆盖规则不得裁剪或隐藏切换器');
});

test('菜单行位置稳定：标题栏菜单按钮仍在 32px 栏内居中，不与原生按钮重叠', () => {
  const menu = rules.find((r) => r.selector === '#cmc-titlebar .cmc-tb-menu');
  assert.ok(menu, '应有菜单按钮规则');
  assert.equal(px(menu.body, 'height'), 28);
  assert.ok(px(menu.body, 'height') <= 32, '菜单按钮高度（28）不超出标题栏（32）');
  // 菜单弹出位置由 titlebar.js 按按钮 rect.bottom 计算，与栏高变更无耦合常量。
  assert.ok(titlebarJs.includes('rect.bottom'), '菜单弹出锚点应为按钮底边');
});
