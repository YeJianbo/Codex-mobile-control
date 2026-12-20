// Adds the Remote MCP page to the shipped console bundle.
//
// The vendor bundle has no source map and app.js is a single minified module,
// so the page is wired in at four stable anchors: the nav table, the sidebar
// order, the page renderer map, and the post-render binder. All markup and
// behavior live in ui/remote-mcp.js; this patch only names the page.
//
// add-workflow-studio.mjs owns its own keys and guards on its full replacement
// text. Every insertion here therefore lands outside those spans (after the
// subagents entry, after `a1(s),`, at the end of the icon table), so replaying
// the build in either direction keeps both patches able to recognize
// themselves.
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
  if (index < 0) throw Error(`远程 MCP 页面补丁锚点缺失：${label}`);
  if (text.indexOf(search, index + 1) >= 0) throw Error(`远程 MCP 页面补丁锚点不唯一：${label}`);
  text = text.slice(0, index) + replacement + text.slice(index + search.length);
  applied.push(label);
}

replaceOnce(
  'subagents:["子代理","模型与角色"],',
  'subagents:["子代理","模型与角色"],remoteMcp:["远程 MCP","Gemini 应用接入"],',
  'nav',
);
replaceOnce(
  '"extensions","diagnostics"]',
  '"extensions","remoteMcp","diagnostics"]',
  'sidebar',
);
replaceOnce(
  'requests:()=>"",accounts:Jt,',
  'requests:()=>"",remoteMcp:()=>\'<section data-remote-mcp aria-busy="true"></section>\',accounts:Jt,',
  'renderer',
);
replaceOnce(
  'a1(s),s==="overview"&&K9.push(',
  'a1(s),s==="remoteMcp"&&window.remoteMcpBind?.(B("#app")),s==="overview"&&K9.push(',
  'binder',
);
replaceOnce(
  'M10 7 3 14v7h7l7-7"}',
  'M10 7 3 14v7h7l7-7",remoteMcp:"M9 2v6 M15 2v6 M6 8h12v3a6 6 0 0 1-12 0z M12 17v5"}',
  'icon',
);

if (text !== before) fs.writeFileSync(appFile, text);

let html = fs.readFileSync(indexFile, 'utf8');
const htmlBefore = html;
if (!html.includes('href="/remote-mcp.css"')) {
  if (!html.includes('</head>')) throw Error('远程 MCP 样式补丁锚点缺失：</head>');
  html = html.replace('</head>', '<link rel="stylesheet" href="/remote-mcp.css"></head>');
}
if (!html.includes('src="/remote-mcp.js"')) {
  if (!html.includes('</head>')) throw Error('远程 MCP 脚本补丁锚点缺失：</head>');
  html = html.replace('</head>', '<script type="module" src="/remote-mcp.js"></script></head>');
}
if (html !== htmlBefore) fs.writeFileSync(indexFile, html);

console.log(JSON.stringify({file: 'dist/app.js', patch: 'remote-mcp', applied, html: html !== htmlBefore}));
