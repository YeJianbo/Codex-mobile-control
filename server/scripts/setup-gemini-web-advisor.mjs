import { access, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const revision = '864c555bfa682730914f2dda063c8ba450cbb188';
const home = process.env.CODEX_MOBILE_CONTROL_HOME || path.join(os.homedir(), '.codex-mobile-control');
const directory = path.join(home, 'integrations', 'gemini-web-bot');
const entry = path.join(directory, 'gemini-web.mjs');
const exists = await access(entry).then(() => true, () => false);
if (!exists) {
  const sources = await Promise.all(['LICENSE', 'cdp.mjs', 'context-packer.mjs', 'locks.mjs', 'gemini-web.mjs'].map(async file => {
    const response = await fetch(`https://raw.githubusercontent.com/M0tasy/gemini-web-bot/${revision}/${file}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw Error(`Gemini Web Bot ${file}: HTTP ${response.status}`);
    return [file, await response.text()];
  }));
  await mkdir(directory, { recursive: true });
  for (const [file, content] of sources) await writeFile(path.join(directory, file), content);
}

process.env.GEMINI_BOT_DATA_DIR = path.join(directory, 'data');
process.env.GEMINI_CDP_PORT = '39422';
const { getStatus, startChrome } = await import(pathToFileURL(entry).href);
if (process.argv[2] === '--open-login') await startChrome(39422);
const status = await getStatus(39422, process.env.GEMINI_BOT_DATA_DIR);
console.log(JSON.stringify({ directory, cdpReachable: status.cdpReachable, loggedIn: Boolean(status.loggedIn), authState: status.authState }));
