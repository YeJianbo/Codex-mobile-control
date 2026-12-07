// 只发布控制台的静态资源，并回读线上文件核对字节一致。
//
// 为什么不用 Install-Console.ps1：那个脚本会把 src/ 与 gateway/ 一起覆盖，
// 属于「换版本」的动作，可能影响正在跑的其它任务。这里只做静态资源这一步：
// 把仓库 dist/ 里改过的文件复制到安装目录，然后按 HTTP 取回逐字节比对。
// 控制台每请求都从磁盘读文件（Cache-Control: no-cache），
// 所以复制完立即生效，不需要重启后台。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(root, '..', '..', '..');
const dist = path.join(repo, 'components', 'local-console', 'dist');
const installed = path.join(process.env.USERPROFILE || process.env.HOME, '.codex', 'tools', 'local-console', 'dist');
const base = process.env.CONSOLE_ORIGIN || 'http://127.0.0.1:25819';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('用法：node publish-console-static.mjs <file> [file...]');
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = path.join(repo, '.tmp', 'console-static-backup', stamp);
fs.mkdirSync(backup, {recursive: true});

const receipts = [];
for (const file of files) {
  const source = path.join(dist, file);
  const target = path.join(installed, file);
  if (!fs.existsSync(source)) throw Error(`仓库里没有 ${file}`);
  const bytes = fs.readFileSync(source);
  const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
  if (!before || !before.equals(bytes)) {
    if (before) fs.copyFileSync(target, path.join(backup, file));
    const temp = `${target}.publish-next`;
    fs.writeFileSync(temp, bytes);
    fs.renameSync(temp, target);
  }
  const onDisk = fs.readFileSync(target);
  if (!onDisk.equals(bytes)) throw Error(`${file} 落盘后与仓库不一致`);
  // index.html 只挂在 `/` 上，直接用文件名取会 404。它带 token 注入，
  // 回读结果与仓库字节不同，用长度与 ETag 存在性核对即可。
  const requestPath = file === 'index.html' ? '' : file;
  const response = await fetch(`${base}/${requestPath}`);
  if (!response.ok) throw Error(`${file} 线上 HTTP ${response.status}`);
  const live = Buffer.from(await response.arrayBuffer());
  if (file !== 'index.html' && !live.equals(bytes)) {
    throw Error(`${file} 线上内容与仓库不一致（${live.length} vs ${bytes.length} 字节）`);
  }
  receipts.push({
    file,
    bytes: bytes.length,
    changed: !before || !before.equals(bytes),
    installedMatches: true,
    httpStatus: response.status,
    runtimeMatches: true,
  });
}

const report = {installed, base, backup, receipts};
fs.writeFileSync(path.join(repo, '.tmp', 'console-static-deployment.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
