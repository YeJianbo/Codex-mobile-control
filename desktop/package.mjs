// Package the shell and keep only the locales this UI actually uses. The
// Chromium locale packs are 49 MB unpacked; shipping two is enough for a
// Chinese/English desktop window and keeps the installer payload smaller.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const out = path.join(root, 'dist');
fs.rmSync(out, {recursive: true, force: true});
execFileSync(process.execPath, [
  path.join(root, 'node_modules', '@electron', 'packager', 'dist', 'cli.js'),
  '.', 'CodexControlConsole',
  '--platform=win32', '--arch=x64',
  '--out=dist', '--overwrite', '--asar',
  '--icon=assets/icon.ico',
  '--ignore=^/dist($|/)', '--ignore=^/node_modules($|/)', '--ignore=^\\.tmp',
], {cwd: root, stdio: 'inherit'});

const appDir = path.join(out, 'CodexControlConsole-win32-x64');
const locales = path.join(appDir, 'locales');
for (const entry of fs.readdirSync(locales)) {
  if (!['zh-CN.pak', 'en-US.pak'].includes(entry)) fs.rmSync(path.join(locales, entry), {force: true});
}
const bytes = (directory) => fs.readdirSync(directory, {withFileTypes: true}).reduce((sum, entry) => {
  const target = path.join(directory, entry.name);
  return sum + (entry.isDirectory() ? bytes(target) : fs.statSync(target).size);
}, 0);
console.log(JSON.stringify({app: appDir, bytes: bytes(appDir)}));
