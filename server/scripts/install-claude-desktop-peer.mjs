// Installs (or removes) the peer MCP server and the peer-mail hooks for
// Claude Desktop's local Claude Code sessions:
//   ~/.claude.json   mcpServers["codex-mobile-control-peer"]
//   ~/.claude/settings.json   hooks.UserPromptSubmit / hooks.PostToolUse
// Both files are backed up before a change. CLAUDE_CONFIG_DIR is respected.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const mcpScript = path.join(scriptDir, 'claude-desktop-peer-mcp.mjs');
const hookScript = path.join(scriptDir, 'claude-peer-hook.mjs');
const MCP_NAME = 'codex-mobile-control-peer';
const quote = value => `"${String(value).replace(/"/g, '\\"')}"`;
const hookCommand = `${quote(process.execPath)} ${quote(hookScript)}`;

function configPaths(env = process.env, home = os.homedir()) {
  const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const isDefault = path.resolve(claudeHome) === path.resolve(path.join(home, '.claude'));
  return {
    settings: path.join(claudeHome, 'settings.json'),
    global: isDefault ? path.join(home, '.claude.json') : path.join(claudeHome, '.claude.json'),
  };
}
const read = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
function write(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.cmc-backup-${Date.now()}`);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(temp, file);
}

export function installClaudeDesktopPeer(env = process.env, home = os.homedir()) {
  const {settings: settingsFile, global: globalFile} = configPaths(env, home);
  const global = read(globalFile);
  const servers = global.mcpServers && typeof global.mcpServers === 'object' && !Array.isArray(global.mcpServers) ? global.mcpServers : {};
  servers[MCP_NAME] = {type: 'stdio', command: process.execPath, args: [mcpScript], env: {}};
  global.mcpServers = servers;
  write(globalFile, global);

  const settings = read(settingsFile);
  const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {};
  for (const event of ['UserPromptSubmit', 'PostToolUse']) {
    const entries = Array.isArray(hooks[event]) ? hooks[event] : [];
    if (!entries.some(entry => Array.isArray(entry?.hooks) && entry.hooks.some(hook => typeof hook?.command === 'string' && hook.command.includes('claude-peer-hook.mjs')))) {
      entries.push({hooks: [{type: 'command', command: hookCommand, timeout: 20}]});
    }
    hooks[event] = entries;
  }
  settings.hooks = hooks;
  write(settingsFile, settings);
  return {installed: true, mcpServer: MCP_NAME, hooks: ['UserPromptSubmit', 'PostToolUse'], settings: settingsFile, global: globalFile};
}

export function uninstallClaudeDesktopPeer(env = process.env, home = os.homedir()) {
  const {settings: settingsFile, global: globalFile} = configPaths(env, home);
  const global = read(globalFile);
  if (global.mcpServers && typeof global.mcpServers === 'object' && !Array.isArray(global.mcpServers) && global.mcpServers[MCP_NAME]) {
    delete global.mcpServers[MCP_NAME];
    write(globalFile, global);
  }
  const settings = read(settingsFile);
  const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {};
  for (const event of ['UserPromptSubmit', 'PostToolUse']) {
    if (!Array.isArray(hooks[event])) continue;
    const kept = hooks[event].filter(entry => !(Array.isArray(entry?.hooks) && entry.hooks.some(hook => typeof hook?.command === 'string' && hook.command.includes('claude-peer-hook.mjs'))));
    if (kept.length) hooks[event] = kept; else delete hooks[event];
  }
  if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;
  write(settingsFile, settings);
  return {installed: false, settings: settingsFile, global: globalFile};
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  const remove = process.argv.includes('--remove');
  try {
    const result = remove ? uninstallClaudeDesktopPeer() : installClaudeDesktopPeer();
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.message || error) + '\n');
    process.exitCode = 1;
  }
}
