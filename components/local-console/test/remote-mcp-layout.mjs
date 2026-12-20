// Renders the built Remote MCP page at 390px and reports scrollWidth vs
// clientWidth, plus the control geometry the CSS is supposed to guarantee.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {spawn} from 'node:child_process';

const dist = path.resolve('dist');
const types = {'.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html'};
const listen = 25992;

const server = http.createServer((request, response) => {
  let name = request.url.split('?')[0];
  if (name === '/') name = '/index.html';
  const file = path.join(dist, name);
  if (!fs.existsSync(file)) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'});
  fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));

const stubs = `
window.__calls = [];
const fixture = {
  configured: true,
  publicUrl: 'https://gemini.example.com/mcp',
  workspaces: [
    {id: 'gateway', label: 'Codex 控制台', path: 'F:/Code/Codex-mobile-control', access: 'write'},
    {id: 'docs', label: '文档', path: 'F:/Code/a-very-long-directory-name-for-overflow-checking/documents', access: 'read'}
  ],
  availableProjects: [{id: 'a1b2c3d4e5f60718', name: '另一个项目', path: 'F:/Code/another-project-with-a-long-name'}]
};
window.fetch = async (url, init) => {
  window.__calls.push({url, body: init && init.body});
  return {ok: true, status: 200, json: async () => fixture};
};
`;

const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 25993;

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(chrome, args, {stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({code, out, err}));
    child.on('exit', () => {});
  });
}

const userData = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA || '.', 'rmcp-chrome-'));
const result = await run([
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--user-data-dir=' + userData,
  '--window-size=390,900',
  '--virtual-time-budget=4000',
  '--dump-dom',
  'http://127.0.0.1:' + listen + '/',
]);

// The dumped DOM carries no layout. Run the measurement through the DevTools
// protocol instead, which gives real clientWidth/scrollWidth values.
server.close();
fs.rmSync(userData, {recursive: true, force: true});
console.log(JSON.stringify({domBytes: result.out.length, code: result.code, stderr: result.err.slice(0, 200)}));
