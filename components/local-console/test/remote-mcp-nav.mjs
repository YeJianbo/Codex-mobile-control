// Entry wiring + mount check for the Remote MCP page.
//
// Booting the whole console needs a full gateway state payload, which is not
// what this fixture is for. Two things are checked instead, on a throwaway
// server that only reads dist/ and ui/:
//   1. the shipped bundle still names the page (nav entry, renderer, binder,
//      index.html module) — a vendor refresh that drops the patch fails here;
//   2. the real page module mounts and renders against a fixture API.
// Neither step writes dist/ or touches the installed console.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire('F:/Code/Codex-mobile-control/server/package.json');
const {chromium} = require('playwright');

const dist = path.resolve('dist');
const ui = path.resolve('ui');
const port = 25973;

const bundle = fs.readFileSync(path.join(dist, 'app.js'), 'utf8');
const index = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
const wired = {
  nav: bundle.includes('remoteMcp:["远程 MCP"'),
  renderer: bundle.includes('data-remote-mcp'),
  binder: bundle.includes('window.remoteMcpBind?.'),
  module: index.includes('src="/remote-mcp.js"'),
  style: index.includes('href="/remote-mcp.css"'),
  assets: fs.existsSync(path.join(dist, 'remote-mcp.js')) && fs.existsSync(path.join(dist, 'remote-mcp.css')),
};

const document = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="local-token" content="tok">
<style>:root{--border:#d8ded6;--muted:#6c776f;--green:#255c45;--gray-100:#eef2ef;--gray-25:#fafbfa;--surface:#fff;--warn-600:#8a6330;--danger-600:#9c4038}
body{margin:0;background:#f4f6f2;font:15px/1.5 system-ui,sans-serif}#app{max-width:960px;margin:0 auto;padding:16px}</style>
<link rel="stylesheet" href="/remote-mcp.css">
<script type="module">import '/remote-mcp.js';window.remoteMcpBind?.(document.querySelector('#app'));</script>
</head><body><div id="app"><section data-remote-mcp></section></div></body></html>`;

const fixture = {
  configured: true,
  publicUrl: 'https://gemini.example.com/mcp',
  workspaces: [{id: 'gateway', label: '控制台', path: 'F:/Code/Codex-mobile-control', access: 'write'}],
  availableProjects: [{id: '0123456789abcdef', name: '另一个项目', path: 'F:/Code/other'}],
};
const server = http.createServer((request, response) => {
  const name = request.url.split('?')[0];
  if (name === '/') { response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); response.end(document); return; }
  if (name === '/api/gemini-mcp/workspaces') {
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.end(JSON.stringify(fixture));
    return;
  }
  const file = path.join(ui, name.slice(1));
  if (!file.startsWith(ui) || !fs.existsSync(file)) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, {'Content-Type': name.endsWith('.css') ? 'text/css' : 'text/javascript'});
  fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const browser = await chromium.launch({executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const page = await browser.newPage({viewport: {width: 1280, height: 900}});
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const mounted = {};
try {
  await page.goto('http://127.0.0.1:' + port + '/', {waitUntil: 'networkidle'});
  await page.waitForSelector('[data-rmcp-form]', {timeout: 5000});
  Object.assign(mounted, await page.evaluate(() => ({
    heading: document.querySelector('[data-remote-mcp] h1')?.textContent || '',
    items: document.querySelectorAll('.rmcp-item').length,
    codes: [...document.querySelectorAll('[data-rmcp-code]')].map((node) => node.dataset.rmcpCode),
    address: document.querySelector('.rmcp-url')?.value || '',
    addForm: Boolean(document.querySelector('[data-rmcp-form]')),
  })));
} finally {
  await browser.close();
  server.close();
}
console.log(JSON.stringify({wired, mounted, errors}, null, 1));
const ok = Object.values(wired).every(Boolean) && !errors.length
  && mounted.items === 1 && mounted.codes?.length === 1 && mounted.addForm
  && mounted.address.includes('gemini.example.com');
if (!ok) {
  console.error('入口接线或页面挂载检查失败');
  process.exitCode = 1;
}
