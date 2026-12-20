// Real-browser check for the Remote MCP page at desktop and phone width. It
// serves only the two page modules from ui/ and a fixture document, so it never
// reads or writes the shipped dist/ bundle or the running console's files.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
const require = createRequire('F:/Code/Codex-mobile-control/server/package.json');
const {chromium} = require('playwright');

const ui = path.resolve('ui');
const port = 25971;
const origin = 'http://127.0.0.1:' + port;
const fixture = {
  configured: true,
  publicUrl: 'https://gemini.example.com/mcp',
  workspaces: [
    {id: 'gateway', label: 'Codex 控制台', path: 'F:/Code/Codex-mobile-control', access: 'write'},
    {id: 'project-a1b2c3d4e5f60718', label: '很长的项目名称用于检查窄屏换行是否正常显示', path: 'F:/Code/a-very-long-directory-name-for-overflow-checking/documents', access: 'read'},
  ],
  availableProjects: [{id: '0123456789abcdef', name: '另一个项目', path: 'F:/Code/another-project-with-a-long-name'}],
};

const document = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="local-token" content="tok">
<style>
:root{--border:#d8ded6;--muted:#6c776f;--green:#255c45;--gray-100:#eef2ef;--gray-25:#fafbfa;--surface:#fff;--warn-600:#8a6330;--danger-600:#9c4038}
body{margin:0;background:#f4f6f2;font:15px/1.5 system-ui,sans-serif;color:#1f2822}
#app{max-width:960px;margin:0 auto;padding:16px}
</style>
<link rel="stylesheet" href="/remote-mcp.css">
<script type="module">
import '/remote-mcp.js';
window.remoteMcpBind?.(document.querySelector('#app'));
</script>
</head><body><div id="app"><section data-remote-mcp></section></div></body></html>`;

const server = http.createServer((request, response) => {
  const name = request.url.split('?')[0];
  if (name === '/') {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end(document);
    return;
  }
  if (name === '/fixture.json') {
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.end(JSON.stringify(fixture));
    return;
  }
  const file = path.join(ui, name);
  if (!fs.existsSync(file)) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, {'Content-Type': name.endsWith('.css') ? 'text/css' : 'text/javascript'});
  fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const browser = await chromium.launch({executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const results = [];
try {
  for (const [label, viewport] of [['desktop', {width: 1280, height: 900}], ['narrow', {width: 390, height: 900}]]) {
    const context = await browser.newContext({viewport});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/api/gemini-mcp/workspaces', async (route) => {
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(fixture)});
    });
    await page.goto(origin + '/', {waitUntil: 'networkidle'});
    await page.waitForSelector('[data-rmcp-form]');
    const metrics = await page.evaluate(() => {
      const doc = document.scrollingElement;
      const panel = document.querySelector('.rmcp-panel');
      const button = document.querySelector('[data-rmcp-copy]');
      const rect = (node) => node ? node.getBoundingClientRect() : null;
      return {
        scrollWidth: doc.scrollWidth,
        clientWidth: doc.clientWidth,
        bodyOverflowX: getComputedStyle(document.body).overflowX,
        panels: document.querySelectorAll('.rmcp-panel').length,
        items: document.querySelectorAll('.rmcp-item').length,
        codes: [...document.querySelectorAll('[data-rmcp-code]')].map((node) => node.dataset.rmcpCode),
        panelRight: Math.round(rect(panel)?.right ?? 0),
        copyRight: Math.round(rect(button)?.right ?? 0),
        copyWithinViewport: (rect(button)?.right ?? 0) <= doc.clientWidth + 1,
        urlVisible: Boolean(document.querySelector('.rmcp-url')),
        fieldVisible: Boolean(document.querySelector('[data-rmcp-form] select')),
        accessVisible: document.querySelectorAll('.rmcp-access input').length,
      };
    });
    await page.screenshot({path: path.resolve(`../../.tmp/remote-mcp-${label}.png`), fullPage: true});
    results.push({label, viewport, errors, ...metrics});
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}
console.log(JSON.stringify(results, null, 1));
const bad = results.filter((row) => row.errors.length || row.scrollWidth > row.clientWidth + 1 || !row.copyWithinViewport || row.items !== 2 || row.codes.length !== 2);
if (bad.length) {
  console.error('布局或渲染检查失败：' + JSON.stringify(bad));
  process.exitCode = 1;
}
