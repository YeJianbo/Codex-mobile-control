// Adds the 活动 page to the shipped console bundle.
//
// Same pattern as the other standalone pages, but with one difference: this
// patch never inserts *inside* a span another patch owns. Each anchor below
// sits at the right edge of a neighbour's replacement, so replaying the build
// leaves both strings intact and every patch keeps recognizing itself.
//
// The page also mounts itself: ui/global-activity.js watches for its host
// section, so no binder call has to be spliced into the render chain.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appFile = path.join(root, 'dist', 'app.js');
const indexFile = path.join(root, 'dist', 'index.html');
let text = fs.readFileSync(appFile, 'utf8');
const before = text;
const applied = [];

function replaceOnce(search, replacement, label) {
  // Already applied: the replacement is a prefix/suffix of what we would write.
  if (text.includes(replacement)) return;
  const index = text.indexOf(search);
  if (index < 0) throw Error(`活动页面补丁锚点缺失：${label}`);
  if (text.indexOf(search, index + 1) >= 0) throw Error(`活动页面补丁锚点不唯一：${label}`);
  text = text.slice(0, index) + replacement + text.slice(index + search.length);
  applied.push(label);
}

// 导航表：紧接在「远程 MCP」条目之后，不触碰工作流条目。
replaceOnce(
  'remoteMcp:["远程 MCP","Gemini 应用接入"],',
  'remoteMcp:["远程 MCP","Gemini 应用接入"],activity:["活动","运行中的任务"],',
  'nav',
);
// 侧栏顺序：接在工作流之后。上面那段文本本身仍是完整前缀，所以工作流补丁
// 的「已应用」判断照旧成立。
replaceOnce(
  'F0=["overview","assistant","workflows",',
  'F0=["overview","assistant","workflows","activity",',
  'sidebar',
);
// 页面渲染表：插在 diagnostics 之前。workflow 补丁的替换文本仍是一段连续
// 前缀，所以二次构建时它能识别自己已应用。
replaceOnce(
  ',diagnostics:d1,workflows:',
  ',activity:()=>\'<section class="ga-page" data-global-activity aria-busy="true"></section>\',diagnostics:d1,workflows:',
  'renderer',
);
// 图标不在这里加：h0 对象已被 workflow 与 remote-mcp 两个补丁各占住尾巴，
// 插在哪都会切断它们的完整替换文本，二次构建随即失败。活动项先用 Qt 的
// 兜底图标，再由 ui/global-activity.js 在那个链接上补自己的路径。

if (text !== before) fs.writeFileSync(appFile, text);

let html = fs.readFileSync(indexFile, 'utf8');
const htmlBefore = html;
for (const [marker, tag] of [
  ['href="/global-activity.css"', '<link rel="stylesheet" href="/global-activity.css">'],
  ['src="/global-activity.js"', '<script type="module" src="/global-activity.js"></script>'],
]) {
  if (html.includes(marker)) continue;
  if (!html.includes('</head>')) throw Error('活动页面入口补丁锚点缺失：</head>');
  html = html.replace('</head>', tag + '</head>');
}
if (html !== htmlBefore) fs.writeFileSync(indexFile, html);

console.log(JSON.stringify({file: 'dist/app.js', patch: 'global-activity', applied, html: html !== htmlBefore}));
