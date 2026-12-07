// Adds the Workflow Studio page to the shipped console bundle.
//
// The vendor bundle has no source map and app.js is a single minified module,
// so the page is wired in at four stable anchors: the nav table, the sidebar
// order, the page renderer map, and the post-render binder. All markup and
// behavior live in ui/workflow-studio.js; this patch only names the page.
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
  if (text.includes(replacement)) return;
  const index = text.indexOf(search);
  if (index < 0) throw Error(`工作流页面补丁锚点缺失：${label}`);
  if (text.indexOf(search, index + 1) >= 0) throw Error(`工作流页面补丁锚点不唯一：${label}`);
  text = text.slice(0, index) + replacement + text.slice(index + search.length);
  applied.push(label);
}

replaceOnce('N3={subagents:', 'N3={workflows:["工作流","对话生成与执行"],subagents:', 'nav');
replaceOnce('F0=["overview","assistant",', 'F0=["overview","assistant","workflows",', 'sidebar');
replaceOnce('diagnostics:d1}[s]()', "diagnostics:d1,workflows:()=>'<section data-workflow-studio aria-busy=\"true\"></section>'}[s]()", 'renderer');
replaceOnce(
  's==="assistant"&&(g3=W0(B("#app"),{api:M,onError:u=>L(u.message,!0)})),a1(s),',
  's==="assistant"&&(g3=W0(B("#app"),{api:M,onError:u=>L(u.message,!0)})),s==="workflows"&&window.workflowStudioBind?.(B("#app")),a1(s),',
  'binder',
);
replaceOnce('h0={subagents:', 'h0={workflows:"M4 6h16 M4 12h16 M4 18h10 M18 15l3 3-3 3",subagents:', 'icon');

if (text !== before) fs.writeFileSync(appFile, text);

let html = fs.readFileSync(indexFile, 'utf8');
const htmlBefore = html;
if (!html.includes('href="/workflow-studio.css"') || !html.includes('src="/workflow-studio.js"')) {
  if (html.includes('href="/workflow-studio.css"') && !html.includes('src="/workflow-studio.js"')) {
    html = html.replace('</head>', '<script type="module" src="/workflow-studio.js"></script></head>');
  } else {
    if (!html.includes('</head>')) throw Error('工作流样式补丁锚点缺失：</head>');
    html = html.replace('</head>', '<link rel="stylesheet" href="/workflow-studio.css"><script type="module" src="/workflow-studio.js"></script></head>');
  }
}
if (html !== htmlBefore) fs.writeFileSync(indexFile, html);

console.log(JSON.stringify({file: 'dist/app.js', patch: 'workflow-studio', applied, html: html !== htmlBefore}));
