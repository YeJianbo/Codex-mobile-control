// User-level MCP entry for Claude Desktop's local Claude Code sessions.
// The gateway injects its own peer-only server into sessions it launches, so
// this entry exposes the peer tools only inside a desktop session that the
// gateway did not start. Elsewhere it is an empty stdio server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {createCrossHarnessMcpServer} from './cross-harness-mcp.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const env = process.env;

// Some hosts do not export CLAUDE_CODE_HOST_SESSION_ID to stdio MCP
// children; the Claude Code session id still maps to its local_<uuid> meta.
function hostFromSessionFile(sessionId) {
  if (!UUID.test(String(sessionId || ''))) return '';
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  for (const name of ['Claude', 'Claude-3p']) {
    const root = path.join(localAppData, name, 'claude-code-sessions');
    let accounts = [];
    try { accounts = fs.readdirSync(root); } catch { continue; }
    for (const account of accounts) {
      let scopes = [];
      try { scopes = fs.readdirSync(path.join(root, account)); } catch { continue; }
      for (const scope of scopes) {
        let files = [];
        try { files = fs.readdirSync(path.join(root, account, scope)); } catch { continue; }
        for (const file of files) {
          if (!/^local_[0-9a-f-]{36}\.json$/i.test(file)) continue;
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(root, account, scope, file), 'utf8'));
            if (meta?.cliSessionId === sessionId) return file.slice(0, -'.json'.length);
          } catch { /* unreadable metadata is not this server's concern */ }
        }
      }
    }
  }
  return '';
}

let hostSession = String(env.CLAUDE_CODE_HOST_SESSION_ID || '').trim();
if (!/^local_[0-9a-f-]{36}$/i.test(hostSession)) {
  hostSession = hostFromSessionFile(String(env.CLAUDE_CODE_SESSION_ID || '').trim());
  if (hostSession) env.CLAUDE_CODE_HOST_SESSION_ID = hostSession;
}
const host = /^local_[0-9a-f-]{36}$/i.test(hostSession);
const gatewayLaunched = env.CODEX_MOBILE_CONTROL_GATEWAY_LAUNCHED === '1' ||
  Boolean(String(env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID || '').trim());
const server = host && !gatewayLaunched
  ? createCrossHarnessMcpServer({peerOnly: true, desktopHost: true})
  : new McpServer({name: 'codex-mobile-control-peer', version: '0.6.0'}, {instructions: '当前会话不在 Claude Desktop 中，协作台工具未启用。'});
await server.connect(new StdioServerTransport());
