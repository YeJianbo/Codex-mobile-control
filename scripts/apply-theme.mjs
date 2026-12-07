#!/usr/bin/env node
/**
 * apply-theme.mjs —— 把「交互修复」装进正在运行的部署。
 *
 * 范围（2026-11 修订，按用户要求「还是按照原来那样微调」）：
 *   ✅ 聊天端：5 个交互补丁（侧栏展开 / 消息操作条 / 焦点与粘底 / 最近会话置顶+项目折叠 / 会话限长+搜索露出）
 *   ✅ 后台：只做 5 处文字颜色微调（admin-tweaks.css），不动布局、圆角、字号、字体
 *   ❌ 不再注入任何重设计样式（chat.css / admin.css / admin-dark.css 已退出流水线）
 *   ❌ 不再注入后台外观切换按钮
 *
 * 为什么内联：两个服务都只服务白名单内的静态文件，新增文件要改源码+重启。
 *
 * 用法：
 *   node scripts/apply-theme.mjs                       # 只改仓库副本
 *   node scripts/apply-theme.mjs --deployed            # 仓库 + 正在运行的安装
 *   node scripts/apply-theme.mjs --deployed --revert   # 全部撤销
 */
import { readFile, writeFile, stat, copyFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const SRC = path.join(REPO, 'server', 'public', 'ui-theme');

const JS_BEGIN = '/* >>> UI-THEME-JS:begin v1 >>> */';
const JS_END = '/* <<< UI-THEME-JS:end <<< */';
const TWEAK_BEGIN = '/* >>> UI-TWEAK:admin:begin v1 >>> */';
const TWEAK_END = '/* <<< UI-TWEAK:admin:end <<< */';
const CHAT_TWEAK_BEGIN = '/* >>> UI-TWEAK:chat:begin v1 >>> */';
const CHAT_TWEAK_END = '/* <<< UI-TWEAK:chat:end <<< */';
// 旧标记：仍需能剥掉，避免历史注入残留
const LEGACY = [
  ['/* >>> UI-THEME:begin v1 >>> */', '/* <<< UI-THEME:end <<< */'],
  ['/* >>> UI-THEME:admin:begin v1 >>> */', '/* <<< UI-THEME:admin:end <<< */'],
  ['/* >>> UI-THEME:admin-js:begin v1 >>> */', '/* <<< UI-THEME:admin-js:end <<< */'],
];

const JS_FILES = [
  '01-sidebar-default.js',
  '02-message-actions.js',
  '03-focus-and-scroll.js',
  '06-recent-first.js',
  '07-recents-and-search.js',
];

const strip = (text, begin, end) => {
  const i = text.indexOf(begin);
  if (i === -1) return text;
  const j = text.indexOf(end, i);
  return j === -1 ? text.slice(0, i) : text.slice(0, i) + text.slice(j + end.length);
};
const stripAll = (text) => LEGACY.reduce((acc, [b, e]) => strip(acc, b, e), text);

async function exists(p) { try { await stat(p); return true; } catch { return false; } }

async function backup(p) {
  if (!(await exists(p + '.bak-theme'))) await copyFile(p, p + '.bak-theme');
}

/* ---------- 聊天端：只注入交互补丁，不碰样式 ---------- */
async function applyChat(publicDir, revert) {
  const cssPath = path.join(publicDir, 'console.css');
  const jsPath = path.join(publicDir, 'console.js');
  if (!(await exists(cssPath)) || !(await exists(jsPath))) {
    console.log(`  skip chat (missing): ${publicDir}`);
    return;
  }

  // 样式：剥掉历史注入；只保留一份极小的颜色微调（chat-tweaks.css）
  let css = stripAll(await readFile(cssPath, 'utf8'));
  css = strip(css, CHAT_TWEAK_BEGIN, CHAT_TWEAK_END);
  await backup(cssPath);
  if (!revert) {
    const tweaks = await readFile(path.join(SRC, 'chat-tweaks.css'), 'utf8');
    css = `${css.trimEnd()}\n\n${CHAT_TWEAK_BEGIN}\n${tweaks.trim()}\n${CHAT_TWEAK_END}\n`;
  }
  await writeFile(cssPath, css, 'utf8');

  let js = stripAll(await readFile(jsPath, 'utf8'));
  js = strip(js, JS_BEGIN, JS_END);
  await backup(jsPath);
  if (!revert) {
    const parts = [];
    for (const f of JS_FILES) {
      const code = await readFile(path.join(SRC, 'js', f), 'utf8');
      parts.push(`\n/* ---- ${f} ---- */\n${code.trim()}\n`);
    }
    js = `${js.trimEnd()}\n\n${JS_BEGIN}\n(() => {\n'use strict';\n${parts.join('\n')}\n})();\n${JS_END}\n`;
  }
  await writeFile(jsPath, js, 'utf8');
  console.log(`  chat ${revert ? 'reverted' : 'interaction patches applied'}: ${publicDir}`);
}

/* ---------- 后台：只做颜色微调 ---------- */
async function applyAdmin(distDir, revert) {
  const cssPath = path.join(distDir, 'console-management-ui.css');
  if (!(await exists(cssPath))) {
    console.log(`  skip admin (missing): ${distDir}`);
    return;
  }
  let css = stripAll(await readFile(cssPath, 'utf8'));
  css = strip(css, TWEAK_BEGIN, TWEAK_END);
  await backup(cssPath);
  if (!revert) {
    const tweaks = await readFile(path.join(SRC, 'admin-tweaks.css'), 'utf8');
    css = `${css.trimEnd()}\n\n${TWEAK_BEGIN}\n${tweaks.trim()}\n${TWEAK_END}\n`;
  }
  await writeFile(cssPath, css, 'utf8');
  console.log(`  admin ${revert ? 'reverted' : 'color tweaks applied'}: ${distDir}`);

  // 顺手剥掉历史上注入的外观切换按钮
  const jsPath = path.join(distDir, 'relay-management.js');
  if (await exists(jsPath)) {
    const clean = stripAll(await readFile(jsPath, 'utf8'));
    if (clean !== await readFile(jsPath, 'utf8')) {
      await backup(jsPath);
      await writeFile(jsPath, clean, 'utf8');
      console.log(`  admin js cleaned: ${jsPath}`);
    }
  }
}

const revert = process.argv.includes('--revert');
const deployed = process.argv.includes('--deployed');
const INSTALL = path.join(os.homedir(), '.codex', 'tools', 'local-console');

console.log(revert ? 'reverting…' : 'applying…');
await applyChat(path.join(REPO, 'server', 'public'), revert);
await applyAdmin(path.join(REPO, 'components', 'local-console', 'dist'), revert);
if (deployed) {
  await applyChat(path.join(INSTALL, 'gateway', 'public'), revert);
  await applyAdmin(path.join(INSTALL, 'dist'), revert);
}
console.log('done.');
