// Measure the ZCode chat page the way a reader experiences it.
//
// The chat page is the surface a phone user actually stares at, so "does it work"
// is not the useful question — "does it feel right while reading a long answer"
// is. This opens the most recent real conversation in a phone-sized viewport and
// reports the numbers behind that feeling: message structure, whether scrolling
// holds its position, whether the composer keeps up, and whether anything spills
// sideways.
//
// Read-only: it never sends a message, so it cannot touch a live conversation.
//
//   node scripts/chat-probe.mjs [--harness zcode] [--thread <id>] [--json]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'server', 'package.json'));

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const jsonOnly = process.argv.includes('--json');
const harness = arg('harness', 'zcode');
const wantedThread = arg('thread', '');

function gatewayConfig() {
  const file = path.join(os.homedir(), '.codex-mobile-control', 'server.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const port = Number(config.port) || 38457;
  return {base: `https://127.0.0.1:${port}`, token: String(config.token || '')};
}

const {base, token} = gatewayConfig();
const {chromium} = require('playwright-core');

const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--ignore-certificate-errors']});
const context = await browser.newContext({viewport: {width: 412, height: 915}, ignoreHTTPSErrors: true});
await context.addInitScript(([t, h]) => {
  try {
    localStorage.setItem('cmc.token', t);
    localStorage.setItem('cmc.harness', h);
  } catch {}
}, [token, harness]);

const page = await context.newPage();
const errors = [];
const slow = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(String(message.text()).slice(0, 160));
});
page.on('requestfinished', (request) => {
  const timing = request.timing();
  if (timing && timing.responseEnd > 2000) {
    slow.push({path: request.url().replace(base, '').split('?')[0], ms: Math.round(timing.responseEnd)});
  }
});

const out = {harness, connected: false, errors, slow};

try {
  await page.goto(base + '/console', {waitUntil: 'domcontentloaded', timeout: 45000});
  await page.waitForTimeout(7000);

  out.connected = await page.evaluate(() => Boolean(document.querySelector('.thread-row')));
  out.threadCount = await page.evaluate(() => document.querySelectorAll('.thread-row').length);

  const opened = await page.evaluate((id) => {
    const rows = [...document.querySelectorAll('.thread-row')];
    const row = id ? rows.find((candidate) => candidate.dataset.threadId === id) : rows[0];
    if (!row) return null;
    const title = row.querySelector('.thread-title')?.textContent || '';
    const threadId = row.dataset.threadId;
    row.click();
    return {title, threadId};
  }, wantedThread);
  out.thread = opened;
  await page.waitForTimeout(6000);

  // ---- structure -----------------------------------------------------------
  out.structure = await page.evaluate(() => {
    const box = (node) => {
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {w: Math.round(rect.width), h: Math.round(rect.height)};
    };
    const events = document.querySelector('#events');
    const scroller = document.querySelector('#conversationScroll');
    const kids = events ? [...events.children] : [];
    const kinds = {};
    for (const kid of kids) {
      const key = String(kid.className || kid.tagName.toLowerCase()).trim();
      kinds[key] = (kinds[key] || 0) + 1;
    }
    return {
      messages: kids.length,
      kinds,
      scroller: box(scroller),
      documentHeight: events ? Math.round(events.getBoundingClientRect().height) : 0,
      scrollHeight: scroller?.scrollHeight ?? null,
      clientHeight: scroller?.clientHeight ?? null,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  // ---- long content --------------------------------------------------------
  out.content = await page.evaluate(() => {
    const events = document.querySelector('#events');
    if (!events) return null;
    const spill = [...events.querySelectorAll('pre, table, img, .code, .tool-output')]
      .filter((node) => node.scrollWidth - node.clientWidth > 1)
      .slice(0, 5)
      .map((node) => ({cls: String(node.className).slice(0, 40), over: node.scrollWidth - node.clientWidth}));
    const code = [...events.querySelectorAll('pre')].slice(0, 3).map((node) => ({
      w: Math.round(node.getBoundingClientRect().width),
      h: Math.round(node.getBoundingClientRect().height),
      overflowX: getComputedStyle(node).overflowX,
    }));
    // How much space is spent on collapsed tool blocks versus actual prose.
    const tools = [...events.querySelectorAll('.activity-block')];
    return {
      spill,
      pre: code,
      toolBlocks: tools.length,
      toolHeights: tools.slice(0, 6).map((node) => Math.round(node.getBoundingClientRect().height)),
      prose: events.innerText.length,
    };
  });

  // ---- scroll: does an upward scroll survive? ------------------------------
  out.scroll = await page.evaluate(async () => {
    const scroller = document.querySelector('#conversationScroll');
    if (!scroller) return null;
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = max;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pinned = scroller.scrollTop;
    // A reader scrolling back to re-read something lands 600px above the end.
    scroller.scrollTop = Math.max(0, max - 600);
    const requested = scroller.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 700));
    const settled = scroller.scrollTop;
    return {
      max,
      pinnedAtBottom: max - pinned <= 4,
      requested: Math.round(requested),
      settled: Math.round(settled),
      yankedBack: settled - requested > 60,
      jumpToLatest: Boolean(document.querySelector('[class*="jump"], [class*="latest"], #scrollDownBtn, #toBottom')),
    };
  });

  // ---- composer ------------------------------------------------------------
  out.composer = await page.evaluate(async () => {
    const textarea = document.querySelector('#prompt');
    if (!textarea) return {missing: true};
    const height = () => Math.round(textarea.getBoundingClientRect().height);
    const rest = textarea.value;
    const empty = height();
    textarea.focus();
    textarea.value = '一行';
    textarea.dispatchEvent(new Event('input', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const one = height();
    textarea.value = '多行输入\n'.repeat(8).trim();
    textarea.dispatchEvent(new Event('input', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const many = height();
    const sendEnabled = !document.querySelector('#composer button[type="submit"], #send, #sendBtn')?.disabled;
    textarea.value = rest;
    textarea.dispatchEvent(new Event('input', {bubbles: true}));
    return {empty, one, many, grows: many > one, unbounded: many > 240, sendEnabled};
  });

  // ---- what a reader sees first (reading order sanity) ---------------------
  out.readingOrder = await page.evaluate(() => {
    const events = document.querySelector('#events');
    if (!events) return null;
    const first = events.firstElementChild;
    const last = events.lastElementChild;
    return {
      firstClass: first ? String(first.className).slice(0, 60) : null,
      lastClass: last ? String(last.className).slice(0, 60) : null,
      firstText: first ? first.innerText.slice(0, 80).replace(/\n+/g, ' ') : null,
      lastText: last ? last.innerText.slice(0, 80).replace(/\n+/g, ' ') : null,
    };
  });

  await page.screenshot({path: path.join(repoRoot, '.tmp', 'chat-probe.png')});
} catch (error) {
  out.failed = String(error.message).slice(0, 240);
} finally {
  await browser.close();
}

if (jsonOnly) {
  process.stdout.write(JSON.stringify(out, null, 1) + '\n');
} else {
  const lines = [
    `连接: ${out.connected ? '已连接' : '未连接'}  会话数: ${out.threadCount ?? 0}`,
    out.thread ? `会话: ${out.thread.title}` : '会话: 未打开',
    out.structure ? `消息: ${out.structure.messages} 个节点  高度 ${out.structure.documentHeight}px  横向溢出 ${out.structure.pageOverflow}px` : '',
    out.content ? `工具块: ${out.content.toolBlocks} 个  溢出元素: ${out.content.spill.length} 个` : '',
    out.scroll ? `滚动: 上翻 600px 后位置 ${out.scroll.settled}（请求 ${out.scroll.requested}）${out.scroll.yankedBack ? '  ← 被拉回' : ''}` : '',
    out.composer ? `输入框: 空 ${out.composer.empty}px → 8 行 ${out.composer.many}px` : '',
    out.failed ? `失败: ${out.failed}` : '',
    out.errors.length ? `页面报错 ${out.errors.length} 条: ${out.errors[0]}` : '页面无报错',
  ];
  process.stdout.write(lines.filter(Boolean).join('\n') + '\n');
}

const broken = Boolean(out.failed) || !out.connected || out.errors.length > 0;
process.exitCode = broken ? 1 : 0;
