// Package the shell and keep only the locales this UI actually uses. The
// Chromium locale packs are 49 MB unpacked; shipping two is enough for a
// Chinese/English desktop window and keeps the installer payload smaller.
import fs from 'node:fs';
import path from 'node:path';
import { packager } from '@electron/packager';
import './dsh-app/build-transport.mjs';

const root = import.meta.dirname;
const [appDir] = await packager({
  dir: root,
  name: 'CodexControlConsole',
  platform: 'win32',
  arch: 'x64',
  out: path.join(root, 'dist'),
  overwrite: true,
  asar: true,
  icon: path.join(root, 'assets', 'icon.ico'),
  ignore: [/^\/(dist|node_modules|\.tmp|chat)($|\/)/, /^\/build-chat\.mjs$/, /^\/dsh-app\/\.prepare-/, /^\/\.cmc-candidate-appdata($|\/)/],
});
const locales = path.join(appDir, 'locales');
for (const entry of fs.readdirSync(locales)) {
  if (!['zh-CN.pak', 'en-US.pak'].includes(entry))
    fs.rmSync(path.join(locales, entry), { force: true });
}
const bytes = (directory) =>
  fs.readdirSync(directory, { withFileTypes: true }).reduce((sum, entry) => {
    const target = path.join(directory, entry.name);
    return sum + (entry.isDirectory() ? bytes(target) : fs.statSync(target).size);
  }, 0);
console.log(JSON.stringify({ app: appDir, bytes: bytes(appDir) }));
