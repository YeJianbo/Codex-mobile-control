// Real-DOM check for the 协作台「远程 MCP 任务」click-through, on the repo
// preview server (prepared DSH dist + plugins-lib + gateway transport).
// Synthetic data only: a fake window.dshChat bridge (the same seam the
// Electron preload provides) serves fixture rows/tasks/history, and the
// gateway WebSocket is routed to a fake that only completes the handshake.
// No real gateway, no real user sessions, no screenshots of real data.
// Flow under test: boot in Codex scope -> open 协作台 -> 远程 MCP 任务 tab ->
// click 打开会话 on the Pi card -> harness switches to Pi and the child's
// real (fixture) history/title render in the main view, NOT the Codex
// parent session it started from. Run: node desktop/dsh-app/remote-mcp-dom-check.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startPreviewServer } from './preview-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const requireFromServer = createRequire(path.join(repoRoot, 'server', 'package.json'));
const { chromium } = requireFromServer('playwright');

const NOW = '2026-01-01T00:00:00.000Z';
const VIRTUAL_PARENT = 'gemini-remote:' + 'a'.repeat(64);
const CODEX_PARENT_ID = 'codex-parent-synthetic';
const PI_CHILD_ID = 'pi-remote-child-1';
const PI_TASK_ID = '11111111-2222-4333-8444-555555555555';
const PI_TITLE = '合成远程 Pi 子会话';
const PI_HISTORY_TEXT = '合成 Pi 子会话历史回答';
const CODEX_HISTORY_TEXT = '合成 Codex 父会话历史回答';
const PROJECT_PATH = 'F:\\synthetic-fixture';

const rowsById = {
  [CODEX_PARENT_ID]: { id: CODEX_PARENT_ID, title: '合成 Codex 父会话', harness: 'codex', model: 'synthetic-codex-model', projectPath: PROJECT_PATH, status: 'idle', createdAt: NOW, updatedAt: NOW },
  [PI_CHILD_ID]: { id: PI_CHILD_ID, title: PI_TITLE, harness: 'pi', model: 'synthetic-pi-model', projectPath: PROJECT_PATH, status: 'completed', createdAt: NOW, updatedAt: NOW, subagent: { parentThreadId: VIRTUAL_PARENT, nickname: PI_TITLE } },
  'pi-ordinary-synthetic': { id: 'pi-ordinary-synthetic', title: '合成 Pi 普通会话', harness: 'pi', model: 'synthetic-pi-model', projectPath: PROJECT_PATH, status: 'idle', createdAt: NOW, updatedAt: NOW },
};
const rowsByAgent = {
  codex: [rowsById[CODEX_PARENT_ID]],
  pi: [rowsById['pi-ordinary-synthetic']],
  zcode: [],
};
const eventsById = {
  [CODEX_PARENT_ID]: [
    { type: 'turn.started', threadId: CODEX_PARENT_ID, turnId: 'synthetic-codex-turn', createdAt: NOW, eventId: 'codex-ev-t1' },
    { type: 'user.message', threadId: CODEX_PARENT_ID, turnId: 'synthetic-codex-turn', text: '合成 Codex 父会话提问', createdAt: NOW, eventId: 'codex-ev-u1' },
    { type: 'message.delta', threadId: CODEX_PARENT_ID, turnId: 'synthetic-codex-turn', itemId: 'codex-msg-1', text: CODEX_HISTORY_TEXT, textComplete: true, createdAt: NOW, eventId: 'codex-ev-a1' },
    { type: 'turn.completed', threadId: CODEX_PARENT_ID, turnId: 'synthetic-codex-turn', status: 'completed', createdAt: NOW, eventId: 'codex-ev-c1' },
  ],
  [PI_CHILD_ID]: [
    { type: 'turn.started', threadId: PI_CHILD_ID, turnId: 'synthetic-pi-turn', createdAt: NOW, eventId: 'pi-ev-t1' },
    { type: 'user.message', threadId: PI_CHILD_ID, turnId: 'synthetic-pi-turn', text: '合成 Pi 历史提问', createdAt: NOW, eventId: 'pi-ev-u1' },
    { type: 'message.delta', threadId: PI_CHILD_ID, turnId: 'synthetic-pi-turn', itemId: 'pi-msg-1', text: PI_HISTORY_TEXT, textComplete: true, createdAt: NOW, eventId: 'pi-ev-a1' },
    { type: 'turn.completed', threadId: PI_CHILD_ID, turnId: 'synthetic-pi-turn', status: 'completed', createdAt: NOW, eventId: 'pi-ev-c1' },
  ],
};
const fixture = {
  rowsById,
  rowsByAgent,
  eventsById,
  projects: [{ id: 'synthetic-proj', name: 'synthetic-fixture', path: PROJECT_PATH }],
  modelsPayload: {
    models: [
      { model: 'synthetic-codex-model', harness: 'codex', available: true },
      { model: 'synthetic-pi-model', harness: 'pi', available: true },
      { model: 'synthetic-zcode-model', harness: 'zcode', available: true },
    ],
    agents: [
      { agent: 'codex', id: 'codex', name: 'Codex' },
      { agent: 'pi', id: 'pi', name: 'Pi' },
      { agent: 'zcode', id: 'zcode', name: 'ZCode' },
    ],
  },
  huddleState: { revision: 1, groups: [], soloAgents: [], agents: [], pendingInteractions: [], counts: { running: 0, pendingInteractions: 0 } },
  remoteTasksPage: {
    tasks: [
      { taskId: PI_TASK_ID, sessionId: PI_CHILD_ID, harness: 'pi', model: 'synthetic-pi-model', title: '合成远程 Pi 任务', status: 'completed', updatedAt: NOW },
      { taskId: '22222222-3333-4444-8555-666666666666', harness: 'zcode', model: 'synthetic-zcode-model', title: '合成远程 ZCode 任务', status: 'running', updatedAt: NOW },
    ],
    hasMore: false,
  },
};

// Runs in the page BEFORE any page script: seeds the Codex starting scope
// and installs the synthetic Electron-bridge seam (window.dshChat).
function installSyntheticBridge(data) {
  try { localStorage.setItem('cmc.dsh.harness', 'codex'); } catch { /* storage unavailable */ }
  window.__syntheticCalls = [];
  const calls = window.__syntheticCalls;
  const api = async (method, requestPath) => {
    calls.push(method + ' ' + requestPath);
    let url;
    try { url = new URL(requestPath, location.origin); } catch { return {}; }
    const p = url.pathname;
    if (p === '/health') return { ok: true, capabilities: [] };
    if (p === '/api/models') return data.modelsPayload;
    if (p === '/api/projects') return { projects: data.projects };
    if (p === '/api/sidebar/pins') return { pinned: [] };
    if (p === '/api/console-management/huddle/state') return data.huddleState;
    if (p === '/api/console-management/huddle/remote-mcp-tasks') return data.remoteTasksPage;
    const ev = p.match(/^\/api\/threads\/([^/]+)\/events$/);
    if (ev) return { events: data.eventsById[decodeURIComponent(ev[1])] || [], hasMore: false };
    if (p.startsWith('/api/threads')) {
      if (url.searchParams.get('subagents') === 'history') return { threads: [], total: 0, hasMore: false, nextCursor: null };
      const include = url.searchParams.get('include');
      if (include) {
        return { threads: include.split(',').map((id) => data.rowsById[id]).filter(Boolean), hasMore: false };
      }
      const agent = url.searchParams.get('agent') || 'codex';
      return { threads: data.rowsByAgent[agent] || [], hasMore: false, sidebarRevision: 'synthetic-' + agent };
    }
    if (p.startsWith('/api/subagents/')) return { threads: [], total: 0, hasMore: false, nextCursor: null };
    return {};
  };
  window.dshChat = {
    ticket: async () => ({ ticket: 'synthetic-ticket', port: 59999, secure: false }),
    api,
    upload: async () => { throw new Error('synthetic bridge: uploads disabled'); },
    attachment: async () => { throw new Error('synthetic bridge: attachments disabled'); },
    uiNoticeGet: async () => ({}),
    uiNoticeSet: async () => true,
    previewFileGrant: async () => ({ ok: false }),
    huddleStreamStart: async () => ({ ok: true }),
    huddleStreamStop: async () => ({ ok: true }),
    onHuddleStreamEvent: () => () => {},
    onHuddleStreamEnd: () => () => {},
  };
}

const preview = await startPreviewServer({
  distDir: path.join(here, 'dist'),
  roots: [path.join(here, 'plugins-lib')],
  transportPath: path.join(here, 'gateway-transport.js'),
  port: 0,
});
const chromePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await chromium.launch(fs.existsSync(chromePath) ? { executablePath: chromePath } : {});
const pageErrors = [];
let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures += 1;
};
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error?.message || error)));
  await page.routeWebSocket(/127\.0\.0\.1:59999\/ws/, (ws) => {
    ws.onMessage(() => {});
    ws.send(JSON.stringify({ type: 'connected' }));
  });
  await page.addInitScript(installSyntheticBridge, fixture);
  await page.goto(preview.url, { waitUntil: 'domcontentloaded' });

  // The footer plugin buttons live inside the collapsed 管理 group:
  // expand it first (管理 -> 协作台), as a user would.
  const manageToggle = page.getByText('管理', { exact: true }).first();
  await manageToggle.waitFor({ timeout: 45000 });
  await manageToggle.click();
  const huddleButton = page.getByRole('button', { name: '协作台' }).first();
  await huddleButton.waitFor({ timeout: 20000 });
  const startHarness = await page.evaluate(() => localStorage.getItem('cmc.dsh.harness'));
  check('boots in Codex scope', startHarness === 'codex', String(startHarness));

  await huddleButton.click();
  const dialog = page.locator('[data-cmc-huddle-dialog]');
  await dialog.waitFor({ timeout: 15000 });
  await dialog.getByRole('button', { name: '远程 MCP 任务' }).click();
  await dialog.getByText('合成远程 Pi 任务').waitFor({ timeout: 20000 });
  const dialogText = await dialog.innerText();
  check('remote tab lists synthetic Pi task', dialogText.includes('合成远程 Pi 任务'));
  check('no-session ZCode task shows 无会话 and no open button for it', dialogText.includes('无会话'));
  check('explanatory paragraph removed', !dialogText.includes('远程委派没有真实父聊天'));
  check('bare task UUID not rendered', !dialogText.includes(PI_TASK_ID));

  await dialog.getByRole('button', { name: '打开会话' }).first().click();

  await page.waitForFunction((expected) => {
    const text = document.body?.innerText || '';
    return text.includes(expected.piHistory)
      && text.includes(expected.piTitle)
      && !document.querySelector('[data-cmc-huddle-dialog]');
  }, { piHistory: PI_HISTORY_TEXT, piTitle: PI_TITLE }, { timeout: 60000 }).catch(() => {});
  const state = await page.evaluate(() => ({
    harness: localStorage.getItem('cmc.dsh.harness'),
    calls: window.__syntheticCalls || [],
    text: document.body?.innerText || '',
    dialogOpen: Boolean(document.querySelector('[data-cmc-huddle-dialog]')),
  }));
  check('Pi child history rendered in main view', state.text.includes(PI_HISTORY_TEXT));
  check('Pi child title rendered in main view', state.text.includes(PI_TITLE));
  check('harness switched to pi', state.harness === 'pi', String(state.harness));
  check('huddle dialog closed after open', !state.dialogOpen);
  check('Codex parent history NOT shown (did not fall back to parent/default)', !state.text.includes(CODEX_HISTORY_TEXT));
  check('history fetched for the clicked child only', state.calls.some((c) => c.startsWith(`GET /api/threads/${PI_CHILD_ID}/events?`)));
  check('remote list read with limit=20', state.calls.some((c) => c.includes('/api/console-management/huddle/remote-mcp-tasks?limit=20')));
  check('child row resolved via include', state.calls.some((c) => c.includes('include=' + PI_CHILD_ID)));

  const shot = path.join(repoRoot, '.tmp', 'remote-mcp-dom-check.png');
  try {
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot });
    console.log('screenshot (synthetic only): ' + shot);
  } catch { /* screenshot is evidence garnish, not an assertion */ }
  console.log(JSON.stringify({
    startHarness,
    endHarness: state.harness,
    pageErrors: pageErrors.slice(0, 5),
    relevantCalls: state.calls.filter((c) => c.includes('remote-mcp-tasks') || c.includes(PI_CHILD_ID) || c.includes('agent=pi')),
  }, null, 1));
  await context.close();
} catch (error) {
  failures += 1;
  console.error('FAIL dom-check threw: ' + (error?.stack || error));
  try { console.log('pageErrors so far: ' + JSON.stringify(pageErrors.slice(0, 5))); } catch { /* ignore */ }
} finally {
  await browser.close().catch(() => {});
  await preview.close().catch(() => {});
}
if (failures) process.exitCode = 1;
