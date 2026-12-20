// 让 harness-rail.js 的图标来自 service-icons.js，不再自己维护一份。
//
// `dist/harness-rail.js` 是 vendor 产物，没有 ui/ 源码，重建或换版本时
// 这份文件会被整个替换。它原本内联了 8 个 harness 的 svg，和
// service-icons.js 里的同一批图标各写一遍：同一个 harness 在三处切换条上
// 描边、viewBox 都可能不同，改一处漏两处。
//
// 这个补丁把内联表删掉、改成引用 service-icons.js 的 serviceIcon()。
// 幂等：跑第二遍不做任何改动。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/harness-rail.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const IMPORT = "import {serviceIcon} from './service-icons.js';";
const CLIENT_IMPORT = "import {api, subscribeRouteMount} from './console-management-client.js';";

if (!text.includes(IMPORT)) {
  if (!text.includes(CLIENT_IMPORT)) throw Error('harness-rail.js 缺少 client 的 import，锚点已变');
  text = text.replace(CLIENT_IMPORT, CLIENT_IMPORT + '\n' + IMPORT);
}

// 整块内联图标表：从注释行到 SECTION_MAP 之前。
const TABLE_START = '// 每个 harness 一个几何图标';
const TABLE_END = 'const SECTION_MAP = [';
if (text.includes(TABLE_START)) {
  const start = text.indexOf(TABLE_START);
  const end = text.indexOf(TABLE_END, start);
  if (end < 0) throw Error('harness-rail.js 找不到内联图标表的结束位置');
  text = text.slice(0, start)
    + '// 图标统一来自 service-icons.js：统计页、账号页、供应商页共用一份，\n'
    + '// 这里不再各写一套，避免同一个 harness 在三个地方长得不一样。\n'
    + text.slice(end);
}

// 注入点一：供应商页的 chip 直接拼 svg。
const OLD_CHIP = 'chip.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${ICONS[option.value] || ICONS.codex}</svg><span class="harness-dot"></span>`;';
const NEW_CHIP = 'chip.innerHTML = `${serviceIcon(LABELS[option.value] || option.value) || serviceIcon(option.value)}<span class="harness-dot"></span>`;';
if (text.includes(OLD_CHIP)) text = text.replace(OLD_CHIP, NEW_CHIP);

// 注入点二：统计页的 IIFE 里还有一层 KEY + EXTRA + icon()。
// EXTRA 与 service-icons 的 SERVICE_MARKS 是同一批品牌标，KEY 的别名
// 也在那边归一了，所以整块替换成只做别名映射的薄封装。
// 正则同时兼容原始形态（icon 里查 EXTRA/ICONS）和被部分改过的形态
// （EXTRA 还在、icon 已改为调 serviceIcon），保证重放幂等。
const OLD_EXTRA = /  var EXTRA = \{.*?\};\n  var KEY = \{[^\n]*\};\n  function icon\(value\) \{.*?\n  \}/s;
const NEW_EXTRA = `  // 品牌标与别名都在 service-icons.js，这里只保留统计页自己的 KEY 归一。
  var KEY = {codex: 'codex', agy: 'antigravity', antigravity: 'antigravity', zcode: 'zcode', claude: 'claude', 'claude-desktop': 'claude-desktop', deepseek: 'deepseek', opencode: 'opencode', hermes: 'hermes', gemini: 'gemini', grok: 'grok', 'grok build': 'grok', grokbuild: 'grok', pi: 'pi', research: 'research'};
  function icon(value) {
    return serviceIcon(KEY[value] || value);
  }`;
if (OLD_EXTRA.test(text)) text = text.replace(OLD_EXTRA, NEW_EXTRA);

if (text.includes('ICONS[')) throw Error('harness-rail.js 仍有 ICONS 引用，补丁未覆盖全部用法');
if (!text.includes('serviceIcon(')) throw Error('harness-rail.js 没有用上 serviceIcon');

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/harness-rail.js', changed: text !== before}));
